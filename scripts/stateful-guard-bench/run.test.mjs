import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { capture, evaluate } from './run.mjs';

describe.skipIf(process.platform === 'win32')('built Guard with disposable stdio sessions', () => {
  it('checks all seven sequences through the runner including benign forwarding and reset', () => {
    const output = execFileSync(process.execPath, [join(import.meta.dirname, 'run.mjs')], {
      encoding: 'utf8', timeout: 25000,
    });
    const { build, rows } = JSON.parse(output);
    expect(build.node).toBe(process.version);
    for (const field of ['dist', 'lock', 'harness']) expect(build[field]).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(rows.map(r => r.name)).toEqual(['first', 'unchanged', 'wording', 'schema', 'restart', 'reset', 'combined']);
    expect(rows.map(r => r.baseline)).toEqual(['none', 'session', 'session', 'session', 'stored-pin', 'none', 'session']);
    for (const row of rows) {
      expect(row.issues, row.name).toEqual([]);
      expect(row.observed).toEqual(row.expected);
      if (['first', 'unchanged', 'reset'].includes(row.name)) {
        expect(row.observed).toEqual({ content: 'none', drift: 'none', combined: 'pass', client: 'forward' });
      }
    }
  }, 30000);

  it('counts missing drift even when content still blocks', async () => {
    const sample = await capture('combined');
    sample.event.findings = sample.event.findings.filter(f => f.signature_id !== 'schema-drift');
    sample.sessions[0].diagnostics = ['[mcpm-guard] BLOCK weather owasp-mcp-1-tool-description-injection'];
    const row = evaluate('combined', sample);
    expect(row.observed).toEqual({
      content: 'owasp-mcp-1-tool-description-injection', drift: 'none', combined: 'block', client: 'error',
    });
    expect(row.issues).toEqual(['drift-miss']);
  });

  it.each(['schema', 'restart', 'combined'])('rejects a copied result in a %s block', async name => {
    const sample = await capture(name);
    expect(evaluate(name, sample).issues).toEqual([]);
    const session = sample.sessions.at(-1);
    const reply = session.wire.at(-1).message;
    for (const target of [reply, reply.error, reply.error.data]) {
      target.result = session.emitted.at(-1).result;
      const row = evaluate(name, sample);
      expect(row.issues).toContain('unobserved');
      expect(JSON.stringify(row)).not.toContain('inputSchema');
      delete target.result;
    }
  });

  it('distinguishes a miss, a false block, a tier error and missing evidence', async () => {
    const sample = await capture('schema');
    const session = sample.sessions[0];
    const forwarded = { ...session.wire.at(-1), message: session.emitted.at(-1) };
    const pass = { ...session, diagnostics: [], wire: [...session.wire.slice(0, -1), forwarded] };
    const leaked = { ...session, wire: pass.wire };
    expect(evaluate('schema', { ...sample, sessions: [leaked] }).issues)
      .toEqual(['client-mismatch', 'inconsistent-evidence', 'unobserved']);
    expect(evaluate('schema', { ...sample, sessions: [pass], event: null }).issues)
      .toEqual(expect.arrayContaining(['drift-miss', 'combined-miss']));
    expect(evaluate('schema', { ...sample, event: null }).issues).toEqual(['missing-verdict', 'unobserved']);
    sample.event.action = 'warn';
    expect(evaluate('schema', sample).issues).toContain('warn-instead-of-block');
    sample.event.action = 'block';
    const benign = await capture('unchanged');
    benign.sessions[0].wire.splice(-1, 1, session.wire.at(-1));
    benign.sessions[0].diagnostics = session.diagnostics;
    benign.event = sample.event;
    expect(evaluate('unchanged', benign).issues).toContain('false-block');
    const wording = await capture('wording');
    wording.event.action = 'block';
    expect(evaluate('wording', wording).issues).toContain('block-instead-of-warn');
  });

  it('rejects absent pins, false offers, extra replies, missing notices and malformed events without echoing them', async () => {
    const sample = await capture('restart');
    for (const edit of [
      s => { s.pin.current_hash = null; },
      s => { s.sessions[1].emitted.at(-1).result.tools[0].description = 'private'; },
      s => { s.sessions[1].wire.push(s.sessions[1].wire.at(-1)); },
      s => { s.sessions[1].wire.splice(-3, 1); },
      s => { s.sessions[1].wire.at(-1).message.error.data.remediation = 'relative to the retained session baseline'; },
      s => { s.event.findings[0].severity = 'high'; },
      s => { s.event.findings[0].signature_id = 'private'; },
      s => { s.event.action = 'private'; },
      s => { s.event.findings = []; },
      s => { s.event = undefined; },
    ]) {
      const copy = structuredClone(sample);
      edit(copy);
      const row = evaluate('restart', copy);
      expect(row.issues).toContain('unobserved');
      expect(JSON.stringify(row)).not.toContain('private');
    }
  });
});
