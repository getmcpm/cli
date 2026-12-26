import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { relay, verify } from './run.mjs';

function freshHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'mcpm-demo-test-'));
  t.after(() => rmSync(home, { recursive: true }));
  return home;
}

test('without a saved pin the restart fixture is a first observation and reaches the client', async t => {
  const home = freshHome(t);
  const { emitted, wire, diagnostics } = await relay(home, 'restart');
  assert.equal(emitted.at(-1).result.tools[0].inputSchema.properties.units.type, 'string');
  assert.deepEqual(wire.at(-1).message, emitted.at(-1));
  assert.deepEqual(diagnostics, []);
  assert.equal(existsSync(join(home, '.mcpm/guard-events.jsonl')), false);
});

test('the built relay captures three independent changes and rejects misleading evidence', t => {
  const home = freshHome(t);
  const url = execFileSync(process.execPath, [join(import.meta.dirname, 'run.mjs')], {
    encoding: 'utf8', env: { HOME: home, CODEX_HOME: home, TMPDIR: home },
  }).trim();
  const file = fileURLToPath(url);
  const html = readFileSync(file, 'utf8');
  const { cases } = JSON.parse(html.match(/<script type="application\/json" id="capture">(.+)<\/script>/)[1]);
  assert.deepEqual(cases.map(c => c.event.action), ['warn', 'block', 'block']);
  assert.equal(new Set(cases.flatMap(c => c.sessions.map(s => s.pid))).size, 4);
  assert.equal(new Set(cases.map(c => c.pin.current_hash)).size, 1);
  const [wording, schema, restart] = cases;
  assert.match(restart.sessions[1].wire.at(-1).message.error.data.remediation, /mcpm guard accept-drift .*--yes/);
  for (const id of ['frame', 'raw']) {
    assert.match(html, new RegExp('Do not run captured commands\\. They target your own Guard store\\.</p>\\s*<pre id="' + id + '"'));
  }
  const rejected = (original, edit) => {
    const copy = structuredClone(original);
    edit(copy);
    assert.throws(() => verify(copy), assert.AssertionError);
  };
  rejected(wording, c => { c.event.action = 'block'; });
  rejected(wording, c => { c.sessions[0].wire.at(-1).message.result.tools[0].description = 'other'; });
  rejected(schema, c => { c.sessions[0].wire.splice(-3, 1); });
  rejected(schema, c => { c.sessions[0].wire.at(-1).message.id = 2; });
  rejected(schema, c => { c.sessions[0].wire.push({ direction: 'from-server', message: c.sessions[0].emitted.at(-1) }); });
  rejected(restart, c => { c.pin.current_hash = null; });
  rejected(restart, c => { c.sessions[1].wire.unshift(...c.sessions[0].wire); });
  rejected(restart, c => { c.sessions[1].wire.at(-1).message.error.data.remediation = 'retained session baseline'; });
});
