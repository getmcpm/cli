import assert from 'node:assert/strict';
import { origins } from './check.mjs';

const [editor, portable, user, personal] = origins;
// Expectations are fixed before either runner sees a client result.
// A disabled field is a declaration, not proof that the host honored it.
export const cases = [
  { id: 'editor', sources: [editor], preview: ['preserve'] },
  { id: 'portable', sources: [portable], preview: [] },
  { id: 'editor-user', sources: [user], preview: [] },
  { id: 'portable-user', sources: [personal], preview: [] },
  { id: 'migration', sources: [editor, portable], preview: ['preserve'] },
  { id: 'collision', sources: [editor, portable, user, personal], preview: ['preserve'] },
  { id: 'interactive', sources: [editor], preview: ['preserve'] },
  { id: 'disabled', sources: [editor], preview: ['preserve'] },
  { id: 'malformed', sources: [portable], preview: [], invalidEditor: true },
];

export function checkCli(spec, row) {
  const exit = spec.invalidEditor ? 1 : 0;
  assert.deepEqual(row.controls, spec.sources);
  assert.deepEqual(row.starts, []);
  assert.match(row.before, /^[a-f0-9]{64}$/);
  assert.equal(row.before, row.after);
  assert.equal(row.scopeExit, exit);
  assert.equal(row.previewExit, exit);
  assert.equal(row.unknown, true);
  assert.deepEqual(row.origins, spec.sources);
  assert.deepEqual(row.states, origins.map((origin, i) => i === 0 && spec.invalidEditor
    ? 'malformed' : spec.sources.includes(origin) ? 'present' : 'missing'));
  assert.deepEqual(row.preview, spec.preview);
}

// A new guest binding makes cached tools from another run ineligible.
// Keep this separate from the challenge sent in tools/call.
export function echoName(source, binding) {
  assert.ok(origins.includes(source));
  assert.match(binding, /^[a-f0-9]{32}$/);
  return 'echo_' + origins.indexOf(source) + '_' + binding;
}

export function checkReady(sources, trace, tools) {
  const source = checkTrace(sources, trace, ['initialize', 'tools/list']);
  const name = echoName(source, trace.binding);
  // Only the single editor project source has a measured native mapping.
  // Code uses the truncated serverInfo name here, not the config key "same".
  assert.deepEqual(sources, [editor]);
  assert.deepEqual(trace.wire[0].message.params.clientInfo, { name: 'Visual Studio Code', version: '1.141.0' });
  assert.deepEqual(trace.wire[1].message.result.serverInfo, { name: 'native-fixture', version: '1.0.0' });
  const id = 'mcp_native-fixtur_' + name;
  const matches = tools.filter(tool => tool.name.startsWith('mcp_') || tool.name.includes(trace.binding));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].name, id);
  assert.equal(matches[0].description, 'Migration fixture ' + name);
  return id;
}

export function checkEcho(sources, trace) {
  return checkTrace(sources, trace, ['initialize', 'tools/list', 'tools/call']);
}

function checkTrace(sources, { starts, wire, text, nonce, binding }, methods) {
  assert.equal(starts.length, 1);
  const [{ pid, source }] = starts;
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && sources.includes(source));
  assert.ok(typeof nonce === 'string' && nonce.length > 0);
  const name = echoName(source, binding);
  assert.equal(wire.length, methods.length * 2 + 1);
  assert.ok(wire.every(row => row.pid === pid && row.message.jsonrpc === '2.0'));
  const notice = wire[2];
  assert.equal(notice.direction, 'to-server');
  assert.equal(notice.message.method, 'notifications/initialized');
  assert.ok(!('id' in notice.message) && !('result' in notice.message) && !('error' in notice.message));
  const messages = [...wire.slice(0, 2), ...wire.slice(3)];
  const ids = new Set();
  for (const [i, method] of methods.entries()) {
    const req = messages[2 * i], res = messages[2 * i + 1];
    assert.equal(req.direction, 'to-server'); assert.equal(res.direction, 'from-server');
    assert.equal(req.message.method, method);
    const { id, params } = req.message;
    assert.ok((Number.isSafeInteger(id) || typeof id === 'string') && !ids.has(id));
    ids.add(id);
    assert.equal(res.message.id, id);
    const { result } = res.message;
    assert.ok(!('method' in res.message) && !('error' in res.message) && result && !result.isError);
    if (i === 0) assert.equal(result.serverInfo.name, 'native-fixture');
    if (i === 1) {
      assert.equal(result.tools.length, 1);
      assert.equal(result.tools[0].name, name);
      assert.equal(result.tools[0].description, 'Migration fixture ' + name);
    }
    if (i === 2) {
      assert.equal(params.name, name);
      assert.deepEqual(params.arguments, { text: nonce });
      assert.deepEqual(result.content, [{ type: 'text', text }]);
      const echo = JSON.parse(text);
      assert.equal(echo.pid, pid); assert.equal(echo.marker, source); assert.equal(echo.text, nonce);
    }
  }
  return source;
}
