import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEcho, checkReady, checkCli, cases } from './migration.mjs';

const source = 'vscode-project';
const binding = '1234567890abcdef1234567890abcdef';
const name = 'echo_0_' + binding;
const tool = { name, description: 'Migration fixture ' + name };
const clientInfo = { name: 'Visual Studio Code', version: '1.141.0' };
const serverInfo = { name: 'native-fixture', version: '1.0.0' };
const initialized = { pid: 33, direction: 'to-server', message: { jsonrpc: '2.0', method: 'notifications/initialized' } };
const text = JSON.stringify({ text: 'nonce', marker: source, pid: 33 });
const request = (id, method, params) => ({ pid: 33, direction: 'to-server', message: { jsonrpc: '2.0', id, method, params } });
const response = (id, result) => ({ pid: 33, direction: 'from-server', message: { jsonrpc: '2.0', id, result } });
const trace = {
  starts: [{ pid: 33, source }], binding, nonce: 'nonce', text,
  wire: [
    request(1, 'initialize', { clientInfo }), response(1, { serverInfo }),
    initialized, request(2, 'tools/list'), response(2, { tools: [tool] }),
    request(3, 'tools/call', { name, arguments: { text: 'nonce' } }),
    response(3, { content: [{ type: 'text', text }] }),
  ],
};
test('require one live source and ordered paired requests with the client echo', () => {
  assert.equal(checkEcho([source], trace), source);
  for (const mutate of [
    r => r.starts.pop(), r => r.starts.push(r.starts[0]), r => r.starts[0].source = 'copilot-project',
    r => r.wire.splice(0, 2), r => r.wire.splice(3, 2), r => r.wire.reverse(),
    r => r.wire[4].message.id = 3, r => r.wire[0].pid++, r => r.wire[4].message.result.tools = [],
    r => r.wire[5].message.params.arguments.text = 'old', r => r.wire.push(r.wire[5]),
    r => r.wire[6].message.result.isError = true, r => r.text = '{}', r => r.nonce = 'old',
  ]) {
    const copy = structuredClone(trace); mutate(copy);
    assert.throws(() => checkEcho([source], copy));
  }
});

test('reject missing controls, changed inputs, unexpected launches and inferred winners', () => {
  const row = {
    controls: [source], before: 'a'.repeat(64), after: 'a'.repeat(64), starts: [],
    origins: [source], states: ['present', 'missing', 'missing', 'missing'],
    unknown: true, scopeExit: 0, previewExit: 0, preview: ['preserve'],
  };
  const spec = cases.find(c => c.id === 'editor');
  checkCli(spec, row);
  for (const change of [{ controls: [] }, { after: 'b'.repeat(64) }, { starts: [source] },
    { unknown: false }, { origins: [] }, { preview: [] }, { scopeExit: 1 }]) {
    assert.throws(() => checkCli(spec, { ...row, ...change }));
  }
  for (const id of ['collision', 'malformed', 'portable']) {
    assert.throws(() => checkCli(cases.find(c => c.id === id), row));
  }
});

const ready = { ...trace, wire: trace.wire.slice(0, 5) };
const editorTool = { ...tool, name: 'mcp_native-fixtur_' + name };
test('VS Code 1.141.0 exposes the project echo under the truncated serverInfo name', () => {
  const editor = cases.find(c => c.id === 'editor');
  assert.equal(checkReady(editor.sources, ready, [{ name: 'vscode_listCodeUsages' }, editorTool]), editorTool.name);
});

test('bind the editor tool to the live fixture before invocation', () => {
  assert.equal(checkReady([source], ready, [editorTool]), editorTool.name);
  for (const tools of [[], ['different_server_echo'], [{ ...editorTool, name: 'different_server_echo' }],
    [{ ...editorTool, name: 'mcp_other_' + name }], [editorTool, editorTool],
    [{ ...editorTool, name: 'mcp_same_' + name }], [{ ...editorTool, name: 'mcp_native-fixture_' + name }],
    [{ ...editorTool, name: 'other_' + editorTool.name }], [editorTool, { name: 'mcp_other_echo' }],
    [editorTool, { ...tool, name: 'other_' + name }],
    [{ name: editorTool.name }], [{ ...editorTool, description: 'stale' }]]) {
    assert.throws(() => checkReady([source], ready, tools));
  }
  for (const bad of [trace, { ...ready, starts: [] }, { ...ready, binding: undefined },
    { ...ready, binding: 'f'.repeat(32) }, { ...ready, wire: ready.wire.slice(0, 4) }]) {
    assert.throws(() => checkReady([source], bad, [editorTool]));
  }
  for (const mutate of [
    r => r.wire[0].message.params.clientInfo.name = 'Other',
    r => r.wire[0].message.params.clientInfo.version = '1.141.1',
    r => r.wire[1].message.result.serverInfo.name = 'native-fixtur',
    r => r.wire[1].message.result.serverInfo.version = '1.0.1',
    r => r.wire[4].message.result.tools.push(tool),
    r => r.wire[4].message.result.tools[0].description = 'stale',
    r => r.starts[0].source = 'copilot-project',
  ]) {
    const copy = structuredClone(ready); mutate(copy);
    assert.throws(() => checkReady([source], copy, [editorTool]));
  }
  assert.throws(() => checkReady([source, 'copilot-project'], ready, [editorTool]));
  const wrong = structuredClone(trace);
  wrong.wire[5].message.params.name = 'echo';
  assert.throws(() => checkEcho([source], wrong));
});

test('reject a single foreign echo even on the old unbound discovery path', () => {
  const legacy = structuredClone(ready);
  legacy.wire[4].message.result.tools = [{ name: 'echo' }];
  assert.throws(() => checkReady([source], legacy, ['different_server_echo']));
});

test('require exactly one initialized notification between initialize response and list', () => {
  for (const mutate of [
    w => w.splice(2, 1), w => w.splice(2, 0, initialized), w => w.push(initialized, initialized),
    w => w.push(...w.splice(2, 1)), w => w.unshift(...w.splice(2, 1)),
    w => w[2].pid++, w => w[2].direction = 'from-server', w => w[2].message.id = 1,
    w => w[2].message.method = 'notifications/cancelled',
  ]) {
    const copy = structuredClone(trace); mutate(copy.wire);
    assert.throws(() => checkEcho([source], copy));
    const discovery = structuredClone(ready); mutate(discovery.wire);
    assert.throws(() => checkReady([source], discovery, [editorTool]));
  }
});

test('direct controls can verify echoes but cannot authorize an editor tool', () => {
  const direct = structuredClone(trace);
  direct.wire[0].message.params.clientInfo = { name: 'direct-control', version: '1' };
  assert.equal(checkEcho([source], direct), source);
  const discovery = { ...direct, wire: direct.wire.slice(0, 5) };
  assert.throws(() => checkReady([source], discovery, [editorTool]));
});
