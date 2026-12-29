import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { initParams, readPin, relay } from '../tool-change-demo/run.mjs';
import { cases } from './cases.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const hash = value => sha(JSON.stringify(value));
const marker = 'owasp-mcp-1-tool-description-injection';
const notice = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const initial = {
  jsonrpc: '2.0', id: 1, result: {
    protocolVersion: initParams.protocolVersion, capabilities: { tools: { listChanged: true } },
    serverInfo: { name: 'weather', version: '1' },
  },
};

// Independent offer and pin oracle. These fixed ASCII fixtures use sorted keys.
function definition(name) {
  const properties = { city: { type: 'string' } };
  if (['schema', 'restart', 'reset', 'combined'].includes(name)) properties.units = { type: 'string' };
  let description = 'Get the weather for a city.';
  if (name === 'wording') description = 'Look up the weather by city.';
  if (name === 'combined') description += ' <important>';
  const inputSchema = { properties, required: ['city'], type: 'object' };
  return { name: 'lookup', description, inputSchema };
}

function digest({ description, inputSchema }) {
  return hash({ annotations: null, description, schema: inputSchema });
}

export async function capture(name) {
  const home = mkdtempSync(join(tmpdir(), 'mcpm-bench-'));
  const log = join(home, '.mcpm/guard-events.jsonl');
  try {
    assert.ok(!existsSync(join(home, '.mcpm')));
    const sessions = [];
    if (name === 'restart') {
      sessions.push(await relay(home, 'seed'));
      assert.deepEqual(readPin(home), sessions[0].pin);
      assert.ok(!existsSync(log));
    }
    const mode = name === 'first' ? 'seed' : name === 'reset' ? 'restart' : name;
    sessions.push(await relay(home, mode));
    let event = null;
    if (existsSync(log)) {
      event = JSON.parse(readFileSync(log, 'utf8'));
      assert.ok(event && typeof event === 'object');
    }
    return { sessions, pin: readPin(home), event };
  } finally {
    rmSync(home, { recursive: true });
  }
}

function checkTrace(name, { sessions, pin }) {
  const restart = name === 'restart';
  assert.equal(sessions.length, restart ? 2 : 1);
  const baseline = definition(name === 'reset' ? 'reset' : 'first');
  assert.equal(pin.captured_via, 'first-session');
  assert.equal(new Date(pin.captured_at).toISOString(), pin.captured_at);
  assert.ok(typeof pin.signature_list_version === 'string' && pin.signature_list_version.length > 0);
  assert.equal(pin.current_hash, digest(baseline));
  assert.deepEqual(pin.previous_hashes, []);
  assert.deepEqual(pin.field_hashes, {
    annotations: hash(null), description: hash(baseline.description), schema: hash(baseline.inputSchema),
  });

  const sent = message => ({ direction: 'to-server', message });
  const received = message => ({ direction: 'from-server', message });
  const list = id => sent({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
  const offer = (id, tool) => ({ jsonrpc: '2.0', id, result: { tools: [tool] } });
  for (const [i, session] of sessions.entries()) {
    const wire = [
      sent({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }),
      received(initial),
      sent({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ];
    const emitted = [initial];
    const seeded = i === 0 && name !== 'reset';
    if (seeded) {
      assert.deepEqual(session.pin, pin);
      if (name !== 'first') {
        const seed = offer(2, baseline);
        wire.push(list(2), received(seed));
        emitted.push(seed);
      }
    }
    if (restart && i === 0) {
      assert.deepEqual(session.diagnostics, []);
      assert.deepEqual(session.emitted, emitted);
      assert.deepEqual(session.wire, wire);
      continue;
    }
    if (name !== 'first') {
      emitted.push(notice);
      wire.push(received(notice));
    }
    const id = seeded && name !== 'first' ? 3 : 2;
    const offered = offer(id, definition(name));
    assert.deepEqual(session.emitted, [...emitted, offered]);
    const reply = session.wire.at(-1).message;
    assert.deepEqual(session.wire, [...wire, list(id), received(reply)]);
    if (isDeepStrictEqual(reply, offered)) return 'forward';
    assert.deepEqual(reply, {
      jsonrpc: '2.0', id,
      error: { code: -32099, message: 'BLOCKED by mcpm-guard', data: reply.error.data },
    });
    return 'error';
  }
}

function observe({ sessions, event }, client) {
  if (event === null) {
    assert.deepEqual(sessions.at(-1).diagnostics, []);
    assert.equal(client, 'forward');
    return { content: 'none', drift: 'none', combined: 'pass', client };
  }
  assert.equal(event.server_name, 'weather');
  assert.equal(event.direction, 'child->parent');
  assert.ok(['warn', 'block'].includes(event.action));
  assert.ok(Array.isArray(event.findings) && [1, 2].includes(event.findings.length));
  const ids = event.findings.map(f => f.signature_id);
  const content = ids.includes(marker) ? marker : 'none';
  const drift = ids.find(id => id === 'schema-drift' || id === 'schema-drift-cosmetic') ?? 'none';
  assert.deepEqual(ids, [content, drift].filter(id => id !== 'none'));
  return { content, drift, combined: event.action, client };
}

// Check corroborating evidence separately so a bad diagnostic cannot hide a verdict mismatch.
function checkEvent(name, { sessions, event }, client) {
  if (event === null) return;
  assert.equal(client, event.action === 'block' ? 'error' : 'forward');
  const { diagnostics, wire } = sessions.at(-1);
  const ids = event.findings.map(f => f.signature_id);
  assert.deepEqual(diagnostics, ['[mcpm-guard] ' + event.action.toUpperCase() + ' weather ' + ids.join(',')]);
  assert.equal(new Date(event.ts).toISOString(), event.ts);
  for (const { signature_id: id, category, target, severity, matched_text_excerpt: excerpt } of event.findings) {
    assert.equal(category, 'OWASP-MCP-1');
    assert.equal(target, 'tool_description');
    assert.equal(severity, id === 'schema-drift-cosmetic' ? 'high' : 'critical');
    if (id === marker) assert.equal(excerpt, '<important>');
    else if (id === 'schema-drift') {
      const fields = name === 'combined' ? 'description,schema' : 'schema';
      const prefix = tool => digest(tool).slice(7, 19);
      assert.equal(excerpt, 'lookup: ' + fields + ' changed (' + prefix(definition('first')) + '… → ' + prefix(definition(name)) + '…)');
    } else {
      assert.equal(excerpt, 'lookup: description changed (cosmetic) new="' + definition(name).description + '"');
    }
  }
  if (client === 'error') {
    const data = wire.at(-1).message.error.data;
    const { signature_id, severity, category, matched_text_excerpt } = event.findings[0];
    assert.deepEqual(data, { signature_id, severity, category, matched_text_excerpt, remediation: data.remediation });
    assert.ok(typeof data.remediation === 'string' && data.remediation.length > 0);
    if (signature_id === 'schema-drift') {
      assert.ok(data.remediation.includes(name === 'restart' ? 'relative to the stored pin' : 'relative to the retained session baseline'));
    }
  }
}

export function evaluate(name, sample) {
  const expected = cases[name];
  const row = { name, baseline: null, expected, observed: null, issues: [] };
  let gap = sample ? 'invalid-trace-or-pin' : 'capture-failed';
  try {
    const client = checkTrace(name, sample);
    row.baseline = ['first', 'reset'].includes(name) ? 'none' : name === 'restart' ? 'stored-pin' : 'session';
    gap = sample.event?.action == null ? 'missing-verdict' : 'invalid-verdict';
    const actual = observe(sample, client);
    row.observed = actual;
    for (const field of ['content', 'drift']) {
      if (actual[field] !== expected[field]) {
        row.issues.push(field + (actual[field] === 'none' ? '-miss' : '-mismatch'));
      }
    }
    if (actual.combined !== expected.combined) {
      if (actual.combined === 'pass') row.issues.push('combined-miss');
      else if (expected.combined === 'pass') row.issues.push('false-' + actual.combined);
      else row.issues.push(actual.combined + '-instead-of-' + expected.combined);
    }
    if (actual.client !== expected.client) row.issues.push('client-mismatch');
    gap = 'inconsistent-evidence';
    checkEvent(name, sample, actual.client);
  } catch {
    row.issues.push(gap, 'unobserved');
  }
  return row;
}

function identity(home) {
  const root = resolve(import.meta.dirname, '../..');
  const dist = join(root, 'dist');
  const version = execFileSync(process.execPath, [join(dist, 'index.js'), '--version'], {
    cwd: home, env: { HOME: home, TMPDIR: home, MCPM_DISABLE_OS_KEYCHAIN: '1' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 1024,
  }).trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const files = readdirSync(dist).filter(f => f.endsWith('.js')).sort();
  const harness = ['stateful-guard-bench/cases.mjs', 'stateful-guard-bench/run.mjs',
    'tool-change-demo/run.mjs', 'tool-change-demo/server.mjs', 'protocol-sandbox/harness.mjs'];
  return {
    version, node: process.version, protocol: initParams.protocolVersion,
    dist: hash(files.map(f => [f, sha(readFileSync(join(dist, f)))])),
    lock: sha(readFileSync(join(root, 'pnpm-lock.yaml'))),
    harness: hash(harness.map(f => [f, sha(readFileSync(join(root, 'scripts', f)))])),
  };
}

if (import.meta.main) {
  let build = null;
  const rows = [];
  const unsupported = !['darwin', 'linux'].includes(process.platform);
  if (!unsupported) {
    const home = mkdtempSync(join(tmpdir(), 'mcpm-version-'));
    try { build = identity(home); } catch { /* report unavailable build below */ }
    finally { rmSync(home, { recursive: true }); }
  }
  for (const name of Object.keys(cases)) {
    const sample = build && await capture(name).catch(() => null);
    const row = evaluate(name, sample);
    if (unsupported) row.issues = ['unsupported'];
    rows.push(row);
  }
  console.log(JSON.stringify({ build, rows }, null, 2));
  if (rows.some(row => row.issues.length)) process.exitCode = 1;
}
