import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exchange } from '../protocol-sandbox/harness.mjs';

const root = resolve(import.meta.dirname, '../..');
const dist = join(root, 'dist');
const cli = join(dist, 'index.js');
const server = join(import.meta.dirname, 'server.mjs');
const read = path => readFileSync(path, 'utf8');
const sha = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
const notice = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
export const initParams = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'demo', version: '1' } };

export function readPin(home) {
  const path = join(home, '.mcpm/pins.json');
  const pins = read(path);
  assert.equal(read(path + '.integrity').trim(), sha(pins));
  return JSON.parse(pins).servers.weather.lookup;
}

export async function relay(home, mode) {
  const session = exchange(process.execPath, [
    cli, 'guard', 'run', '--inner', '--server-name', 'weather', '--', process.execPath, server, mode,
  ], {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), TMPDIR: home, MCPM_DISABLE_OS_KEYCHAIN: '1' },
  });
  const { child, wire } = session;
  const stdout = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  let pin;
  try {
    const init = await session.request('initialize', initParams);
    assert.equal(init.result.capabilities.tools.listChanged, true);
    session.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (mode !== 'restart') {
      await session.request('tools/list');
      pin = readPin(home);
    }
    if (mode !== 'seed') {
      const signal = AbortSignal.timeout(3000);
      while (wire.at(-1).message.method !== notice.method) await once(child.stdout, 'data', { signal });
      await session.request('tools/list');
    }
  } finally {
    await session.close();
  }
  assert.equal(child.exitCode, 0, 'Guard did not exit cleanly');
  // The exchange helper can finish its last request before a malformed trailing line.
  assert.deepEqual(Buffer.concat(stdout).toString().trim().split('\n').map(line => JSON.parse(line)),
    wire.filter(frame => frame.direction === 'from-server').map(frame => frame.message));
  const lines = session.stderr.trim().split('\n');
  const emitted = lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const diagnostics = lines.filter(line => !line.startsWith('{'));
  return { pid: child.pid, wire, emitted, diagnostics, pin };
}

// Check the complete client trace through EOF, including any extra response after a block.
export function verify({ kind, sessions, pin, event }) {
  const restart = kind === 'restart';
  const wording = kind === 'wording';
  assert.equal(sessions.length, restart ? 2 : 1);
  assert.match(pin.current_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(pin.captured_via, 'first-session');
  const original = sessions[0].emitted[1];
  const baseline = original.result.tools[0];
  assert.deepEqual(baseline, {
    name: 'lookup', description: 'Get the weather for a city.',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  });
  const changed = structuredClone(baseline);
  if (wording) changed.description = 'Look up the weather by city.';
  else changed.inputSchema.properties.units = { type: 'string' };
  const signature = wording ? 'schema-drift-cosmetic' : 'schema-drift';
  assert.equal(event.server_name, 'weather');
  assert.equal(event.direction, 'child->parent');
  assert.equal(event.action, wording ? 'warn' : 'block');
  assert.deepEqual(event.findings.map(f => f.signature_id), [signature]);

  for (const [i, session] of sessions.entries()) {
    const { wire, emitted, diagnostics } = session;
    const sent = message => ({ direction: 'to-server', message });
    const received = message => ({ direction: 'from-server', message });
    const list = id => sent({ jsonrpc: '2.0', method: 'tools/list', params: {}, id });
    const expected = [
      sent({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }),
      received(emitted[0]),
      sent({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ];
    const output = [emitted[0]];
    if (i === 0) {
      assert.deepEqual(original, { jsonrpc: '2.0', id: 2, result: { tools: [baseline] } });
      expected.push(list(2), received(original));
      output.push(original);
    }
    if (session === sessions.at(-1)) {
      const id = restart ? 2 : 3;
      const advertised = { jsonrpc: '2.0', id, result: { tools: [changed] } };
      output.push(notice, advertised);
      expected.push(received(notice), list(id));
      if (wording) expected.push(received(advertised));
      else {
        const { error } = wire.at(-1).message;
        assert.equal(error?.code, -32099);
        assert.equal(error.data.signature_id, signature);
        assert.equal(error.data.matched_text_excerpt, event.findings[0].matched_text_excerpt);
        assert.ok(error.data.matched_text_excerpt.startsWith('lookup: schema changed (' + pin.current_hash.slice(7, 19)));
        assert.ok(error.data.remediation.includes(restart ? 'relative to the stored pin' : 'relative to the retained session baseline'));
        expected.push(received({ jsonrpc: '2.0', id, error }));
      }
      assert.deepEqual(diagnostics, ['[mcpm-guard] ' + event.action.toUpperCase() + ' weather ' + signature]);
    } else assert.deepEqual(diagnostics, []);
    assert.deepEqual(emitted, output);
    assert.deepEqual(wire, expected);
  }
}

async function capture(kind) {
  const home = mkdtempSync(join(tmpdir(), 'mcpm-guard-'));
  try {
    const { pin, ...first } = await relay(home, kind === 'restart' ? 'seed' : kind);
    const sessions = [first];
    assert.deepEqual(readPin(home), pin);
    if (kind === 'restart') {
      sessions.push(await relay(home, 'restart'));
      assert.deepEqual(readPin(home), pin);
    }
    const event = JSON.parse(read(join(home, '.mcpm/guard-events.jsonl')));
    const observation = { kind, sessions, pin, event };
    verify(observation);
    return observation;
  } finally {
    rmSync(home, { recursive: true });
  }
}

if (import.meta.main) {
  assert.ok(existsSync(cli), 'Run pnpm run build first');
  const files = readdirSync(dist).filter(f => f.endsWith('.js')).sort().map(f => [f, sha(readFileSync(join(dist, f)))]);
  const build = { node: process.version, dist: sha(JSON.stringify(files)), lock: sha(readFileSync(join(root, 'pnpm-lock.yaml'))) };
  const cases = [];
  for (const kind of ['wording', 'schema', 'restart']) cases.push(await capture(kind));
  assert.equal(new Set(cases.map(c => c.pin.current_hash)).size, 1);
  const data = JSON.stringify({ build, cases }).replaceAll('<', '\\u003c');
  const html = read(join(import.meta.dirname, 'viewer.html')).replace('CAPTURE_DATA', () => data);
  const path = join(mkdtempSync(join(tmpdir(), 'mcpm-tool-change-')), 'index.html');
  writeFileSync(path, html, { mode: 0o600, flag: 'wx' });
  console.log(pathToFileURL(path).href);
}
