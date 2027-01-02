import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname } from 'node:path';
import { origins, nativeFiles } from './check.mjs';
import { cases, checkCli, checkEcho, echoName } from './migration.mjs';

const [id, mode] = process.argv.slice(2);
const spec = cases.find(row => row.id === id);
assert.ok(spec && ['cli', 'seed'].includes(mode));
const project = '/work/native-project';
const home = '/home/node';
const env = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' };
const read = file => readFileSync(file, 'utf8');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const status = read('/proc/self/status');
assert.deepEqual([process.platform, process.arch, process.version], ['linux', 'x64', 'v26.15.1']);
assert.deepEqual([process.getuid(), process.getgid(), process.env.HOME], [1000, 1000, home]);
assert.match(status, /^CapEff:\s+0+$/m);
assert.match(status, /^NoNewPrivs:\s+1$/m);
assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
assert.throws(() => writeFileSync('/app/probe', '', { flag: 'wx' }), { code: 'EROFS' });
for (const dir of [home, '/work', '/tmp']) {
  assert.ok(read('/proc/self/mountinfo').split('\n').some(line =>
    line.split(' ')[4] === dir && line.includes(' - tmpfs ') && line.includes('noexec')));
  assert.deepEqual(readdirSync(dir), []);
}

const files = [nativeFiles[1], nativeFiles[2], nativeFiles[0], nativeFiles[3]];
const stack = project + '/mcpm.yaml';
function put(file, bytes) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes, { flag: 'wx' });
}
put(stack, '{"version":"1","servers":{}}');
// Deliberately independent of the expected inventory in migration.mjs.
const layouts = {
  editor: [0], portable: [1], 'editor-user': [2], 'portable-user': [3],
  migration: [0, 1], collision: [0, 1, 2, 3], interactive: [0], disabled: [0], malformed: [1],
};
for (const i of layouts[id]) {
  const entry = { command: process.execPath, args: ['/app/start.mjs', '1.0.0', origins[i]] };
  const config = { [i % 2 ? 'mcpServers' : 'servers']: { same: entry } };
  if (id === 'disabled') entry.disabled = true;
  if (id === 'interactive') {
    entry.env = { SYNTHETIC: '${input:fixture}' };
    config.inputs = [{ id: 'fixture', type: 'promptString', description: 'Synthetic fixture only' }];
  }
  put(files[i], JSON.stringify(config));
}
if (id === 'malformed') put(files[0], '{"servers":');
const starts = '/work/starts.jsonl', wire = '/work/wire.jsonl';
put(starts, ''); put(wire, '');
const lines = file => read(file).split('\n').filter(Boolean).map(line => JSON.parse(line));

function snapshot() {
  return hash(JSON.stringify([...files, stack].map(file => {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [file, null];
    assert.ok(stat.isFile());
    return [file, stat.mode, hash(readFileSync(file))];
  })));
}
const before = snapshot();
console.log(JSON.stringify({ expected: spec, mode, before }));
const binding = randomUUID().replaceAll('-', '');
put('/work/fixture.json', JSON.stringify({ id, binding, nonce: randomUUID(), before }));
if (mode === 'seed') process.exit(0);

const dist = '/app/node_modules/@getmcpm/cli/dist';
const runtime = readdirSync(dist).filter(file => file.endsWith('.js')).sort()
  .map(file => hash(readFileSync(dist + '/' + file)) + '  ' + file + '\n').join('');
assert.equal(runtime, read('/app/runtime.sha256'));
const archive = readFileSync('/app/candidate.tgz');
const lock = JSON.parse(read('/app/package-lock.json'));
assert.equal(lock.packages['node_modules/@getmcpm/cli'].integrity,
  'sha512-' + createHash('sha512').update(archive).digest('base64'));
const bindings = { archive: hash(archive), runtime: hash(runtime), lock: hash(read('/app/package-lock.json')) };

function run(args, input) {
  const result = spawnSync(process.execPath, args, { cwd: project, env, input, encoding: 'utf8',
    timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  return result;
}
function inspect(command, ...args) {
  const result = run([dist + '/index.js', command, project, ...args, '--json']);
  assert.equal(snapshot(), before);
  assert.equal(read(starts), ''); assert.equal(read(wire), '');
  assert.doesNotMatch(result.stdout, /start\.mjs|SYNTHETIC|input:fixture|\/usr\/local\/bin\/node/);
  const model = JSON.parse(result.stdout);
  assert.equal(model.schemaVersion, 1);
  return { model, exit: result.status, digest: hash(result.stdout) };
}
const scope = inspect('scope', '--client', 'vscode');
const preview = inspect('preview-vscode');
const model = scope.model;
assert.equal(model.client, 'vscode');
assert.equal(model.inventoryComplete, !spec.invalidEditor);
assert.deepEqual(model.sources.map(s => [s.origin, s.path]), origins.map((origin, i) => [origin, files[i]]));
for (const server of model.servers) {
  assert.equal(server.name, 'same');
  assert.equal(server.configured, true);
  assert.equal(server.declaration, 'object');
  assert.equal(server.source, files[origins.indexOf(server.origin)]);
  assert.equal(server.effective, 'unknown');
  assert.deepEqual(server.sameNameIn, spec.sources.filter(s => s !== server.origin)
    .map(origin => ({ origin, source: files[origins.indexOf(origin)] })));
}
assert.equal(preview.model.status, spec.invalidEditor ? 'blocked' : 'clean');
assert.equal(preview.model.coverage.complete, !spec.invalidEditor);
assert.equal(preview.model.coverage.target, model.sources[0].state);
assert.deepEqual(preview.model.blockers, spec.invalidEditor ? ['target-unresolved'] : []);
assert.deepEqual(preview.model.entries.map(e => e.name), spec.preview.map(() => 'same'));
const row = {
  before, after: snapshot(), starts: lines(starts), scopeExit: scope.exit, previewExit: preview.exit,
  states: model.sources.map(s => s.state), origins: model.servers.map(s => s.origin),
  unknown: ['effective', 'loaded', 'enforced', 'hostVersion'].every(k => model[k] === 'unknown'),
  preview: preview.model.entries.map(e => e.reason), controls: [],
};

// Only after both CLI observations, exercise the actual configured commands
// directly. No client, input resolution, forwarding or permission inference.
const controls = [];
for (const i of layouts[id]) {
  const config = JSON.parse(read(files[i]));
  const { command, args } = (config.servers ?? config.mcpServers).same;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, ['/app/start.mjs', '1.0.0', origins[i]]);
  const nonce = randomUUID();
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'direct-control', version: '1' } } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/list', params: {} },
    { id: 3, method: 'tools/call', params: { name: echoName(origins[i], binding), arguments: { text: nonce } } },
  ];
  const offset = lines(wire).length;
  const result = run(args, requests.map(r => JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n').join(''));
  assert.equal(result.status, 0);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const trace = { binding, starts: lines(starts).slice(controls.length), wire: lines(wire).slice(offset),
    text: replies[2].result.content[0].text, nonce };
  assert.deepEqual(replies, trace.wire.filter(r => r.direction === 'from-server').map(r => r.message));
  row.controls.push(checkEcho([origins[i]], trace));
  controls.push(trace);
}
checkCli(spec, row);
console.log(JSON.stringify({ id, bindings, observed: row, reports: [scope.digest, preview.digest], directOnly: controls }));
