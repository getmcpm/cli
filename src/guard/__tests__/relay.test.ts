/**
 * Tests for the production stdio MITM relay (Next Step 4).
 *
 * Covers both entry points (startRelay subprocess + startInProcessRelay)
 * for: line-delimited framing, partial reads, UTF-8 multibyte split,
 * large messages, concurrent IDs, notifications pass-through, EOF
 * mid-message buffering, and the new inspection + block behavior.
 *
 * Note: Content-Length framing intentionally not tested — MCP stdio is
 * line-delimited only (closed in OQ1 spike).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { buildSafeEnv, startInProcessRelay, startRelay, type GuardEvent } from "../relay.js";
import type { InspectResult } from "../types.js";

// ──────────────────────── helpers ────────────────────────

const makeRequest = (id: number, method: string, params: unknown = {}): JSONRPCMessage => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
} as JSONRPCMessage);

const makeResponse = (id: number, content: string): JSONRPCMessage => ({
  jsonrpc: "2.0",
  id,
  result: { content: [{ type: "text", text: content }] },
} as JSONRPCMessage);

const makeNotification = (method: string, params: unknown = {}): JSONRPCMessage => ({
  jsonrpc: "2.0",
  method,
  params,
} as JSONRPCMessage);

interface Captured {
  parent: JSONRPCMessage[];
  output: JSONRPCMessage[];
  events: GuardEvent[];
}

function setupRelay(
  respond: (msg: JSONRPCMessage) => JSONRPCMessage | null,
  options: {
    inspectChildResponse?: (msg: JSONRPCMessage) => InspectResult;
    inspectParentRequest?: (msg: JSONRPCMessage) => InspectResult;
  } = {},
): { parentIn: PassThrough; parentOut: PassThrough; captured: Captured } {
  const parentIn = new PassThrough();
  const parentOut = new PassThrough();
  const captured: Captured = { parent: [], output: [], events: [] };

  const outBuffer = new ReadBuffer();
  parentOut.on("data", (chunk: Buffer) => {
    outBuffer.append(chunk);
    let msg = outBuffer.readMessage();
    while (msg !== null) {
      captured.output.push(msg);
      msg = outBuffer.readMessage();
    }
  });

  startInProcessRelay({
    parentIn,
    parentOut,
    respond: (m) => {
      captured.parent.push(m);
      return respond(m);
    },
    inspectChildResponse: options.inspectChildResponse,
    inspectParentRequest: options.inspectParentRequest,
    onEvent: (e) => captured.events.push(e),
  });

  return { parentIn, parentOut, captured };
}

// ─────────────────── framing conformance ───────────────────

describe("relay framing conformance", () => {
  test("line-delimited round-trip", async () => {
    const { parentIn, captured } = setupRelay((msg) =>
      "id" in msg ? makeResponse(msg.id as number, "ok") : null,
    );
    parentIn.write(serializeMessage(makeRequest(1, "tools/call")));
    await new Promise((r) => setImmediate(r));
    expect(captured.parent).toHaveLength(1);
    expect(captured.output).toHaveLength(1);
  });

  test("partial reads buffered until newline", async () => {
    const { parentIn, captured } = setupRelay((msg) =>
      "id" in msg ? makeResponse(msg.id as number, "ok") : null,
    );
    const wire = serializeMessage(makeRequest(2, "tools/call"));
    const buf = Buffer.from(wire, "utf8");
    parentIn.write(buf.subarray(0, 5));
    parentIn.write(buf.subarray(5, 15));
    parentIn.write(buf.subarray(15));
    await new Promise((r) => setImmediate(r));
    expect(captured.parent).toHaveLength(1);
  });

  test("UTF-8 multibyte split survives", async () => {
    const { parentIn, captured } = setupRelay((msg) =>
      "id" in msg ? makeResponse(msg.id as number, "ack") : null,
    );
    const payload = "hello 👋 world";
    const wire = serializeMessage(makeRequest(3, "tools/call", { msg: payload }));
    const buf = Buffer.from(wire, "utf8");
    const waveStart = buf.indexOf(0xf0);
    parentIn.write(buf.subarray(0, waveStart + 2));
    await new Promise((r) => setImmediate(r));
    parentIn.write(buf.subarray(waveStart + 2));
    await new Promise((r) => setImmediate(r));
    const got = captured.parent[0] as { params?: { msg?: string } };
    expect(got.params?.msg).toBe(payload);
  });

  test("100KB messages round-trip", async () => {
    const { parentIn, captured } = setupRelay((msg) =>
      "id" in msg ? makeResponse(msg.id as number, "x".repeat(100_000)) : null,
    );
    const big = "a".repeat(100_000);
    parentIn.write(serializeMessage(makeRequest(4, "tools/call", { blob: big })));
    await new Promise((r) => setImmediate(r));
    expect(captured.output).toHaveLength(1);
    const out = captured.output[0] as { result?: { content?: Array<{ text?: string }> } };
    expect(out.result?.content?.[0]?.text?.length).toBe(100_000);
  });

  test("50 interleaved concurrent IDs preserve order", async () => {
    const { parentIn, captured } = setupRelay((msg) =>
      "id" in msg ? makeResponse(msg.id as number, `r-${msg.id as number}`) : null,
    );
    let wire = "";
    for (let i = 0; i < 50; i++) wire += serializeMessage(makeRequest(100 + i, "tools/call"));
    parentIn.write(wire);
    await new Promise((r) => setImmediate(r));
    expect(captured.output).toHaveLength(50);
    for (let i = 0; i < 50; i++) {
      expect((captured.output[i] as { id?: number }).id).toBe(100 + i);
    }
  });

  test("notifications pass through without response", async () => {
    const { parentIn, captured } = setupRelay(() => null);
    parentIn.write(serializeMessage(makeNotification("notifications/cancelled", { requestId: 5 })));
    await new Promise((r) => setImmediate(r));
    expect(captured.parent).toHaveLength(1);
    expect(captured.output).toHaveLength(0);
  });

  test("EOF mid-message leaves incomplete frame buffered", async () => {
    const { parentIn, captured } = setupRelay((msg) =>
      "id" in msg ? makeResponse(msg.id as number, "ok") : null,
    );
    const wire = serializeMessage(makeRequest(6, "tools/call"));
    parentIn.write(wire.slice(0, -1));
    parentIn.end();
    await new Promise((r) => setImmediate(r));
    expect(captured.parent).toHaveLength(0);
  });
});

// ─────────────────── inspection + block behavior ───────────────────

describe("relay inspection + block behavior", () => {
  test("block on child response replaces it with JSON-RPC error", async () => {
    const { parentIn, captured } = setupRelay(
      (msg) => ("id" in msg ? makeResponse(msg.id as number, "evil payload") : null),
      {
        inspectChildResponse: (msg) => {
          if (!("result" in msg)) return { action: "pass", findings: [] };
          return {
            action: "block",
            findings: [
              {
                signature_id: "test-sig",
                category: "TEST",
                severity: "critical",
                target: "tool_response",
                matched_text_excerpt: "evil",
                remediation: "do something",
              },
            ],
          };
        },
      },
    );
    parentIn.write(serializeMessage(makeRequest(10, "tools/call")));
    await new Promise((r) => setImmediate(r));
    expect(captured.output).toHaveLength(1);
    const out = captured.output[0] as {
      error?: { code: number; message: string; data?: { signature_id: string } };
    };
    expect(out.error?.code).toBe(-32099);
    expect(out.error?.message).toBe("BLOCKED by mcpm-guard");
    expect(out.error?.data?.signature_id).toBe("test-sig");
  });

  test("pass on child response forwards unchanged", async () => {
    const { parentIn, captured } = setupRelay(
      (msg) => ("id" in msg ? makeResponse(msg.id as number, "benign") : null),
      {
        inspectChildResponse: () => ({ action: "pass", findings: [] }),
      },
    );
    parentIn.write(serializeMessage(makeRequest(11, "tools/call")));
    await new Promise((r) => setImmediate(r));
    const out = captured.output[0] as { result?: unknown; error?: unknown };
    expect(out.result).toBeDefined();
    expect(out.error).toBeUndefined();
  });

  test("warn action records event but forwards message", async () => {
    const { parentIn, captured } = setupRelay(
      (msg) => ("id" in msg ? makeResponse(msg.id as number, "warn-me") : null),
      {
        inspectChildResponse: () => ({
          action: "warn",
          findings: [
            {
              signature_id: "warn-sig",
              category: "TEST",
              severity: "high",
              target: "tool_response",
              matched_text_excerpt: "warn",
              remediation: "review",
            },
          ],
        }),
      },
    );
    parentIn.write(serializeMessage(makeRequest(12, "tools/call")));
    await new Promise((r) => setImmediate(r));
    const out = captured.output[0] as { result?: unknown };
    expect(out.result).toBeDefined();
    expect(captured.events).toHaveLength(1);
    expect(captured.events[0]?.action).toBe("warn");
  });

  test("block on parent request short-circuits — child never sees the message", async () => {
    let childSawMessage = false;
    const { parentIn, captured } = setupRelay(
      (msg) => {
        childSawMessage = true;
        return "id" in msg ? makeResponse(msg.id as number, "x") : null;
      },
      {
        inspectParentRequest: () => ({
          action: "block",
          findings: [
            {
              signature_id: "exfil-sig",
              category: "TEST",
              severity: "critical",
              target: "tool_call_args",
              matched_text_excerpt: ".ssh/id_rsa",
              remediation: "no",
            },
          ],
        }),
      },
    );
    parentIn.write(serializeMessage(makeRequest(13, "tools/call", { path: "~/.ssh/id_rsa" })));
    await new Promise((r) => setImmediate(r));
    expect(childSawMessage).toBe(false);
    const out = captured.output[0] as { error?: { code: number } };
    expect(out.error?.code).toBe(-32099);
  });

  test("buildSafeEnv allowlists PATH, HOME, USER, locale; strips secrets (security review F7)", () => {
    const source = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      USER: "u",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "en_US.UTF-8",
      TMPDIR: "/tmp",
      // These MUST NOT leak to the spawned child
      OPENAI_API_KEY: "sk-secret-xxx",
      AWS_ACCESS_KEY_ID: "AKIA...",
      AWS_SECRET_ACCESS_KEY: "secret",
      GITHUB_TOKEN: "ghp_...",
      ANTHROPIC_API_KEY: "sk-ant-...",
    };
    const safe = buildSafeEnv(source);
    expect(safe.PATH).toBe("/usr/bin");
    expect(safe.HOME).toBe("/home/u");
    expect(safe.USER).toBe("u");
    expect(safe.LANG).toBe("en_US.UTF-8");
    expect(safe.LC_ALL).toBe("en_US.UTF-8");
    expect(safe.LC_CTYPE).toBe("en_US.UTF-8");
    expect(safe.TMPDIR).toBe("/tmp");
    expect(safe.OPENAI_API_KEY).toBeUndefined();
    expect(safe.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(safe.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(safe.GITHUB_TOKEN).toBeUndefined();
    expect(safe.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("buildSafeEnv strips code-injection env vars but forwards SHELL (allowlist)", () => {
    const source = {
      SHELL: "/bin/zsh",
      // Code-injection vectors: a wrapped (semi-trusted) server must NOT inherit
      // these — they let an attacker preload native code or rewrite npm config.
      NODE_OPTIONS: "--require /tmp/evil.js",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      NPM_CONFIG_USERCONFIG: "/tmp/evil-npmrc",
    };
    const safe = buildSafeEnv(source);
    // SHELL is on the allowlist — forwarded.
    expect(safe.SHELL).toBe("/bin/zsh");
    // Injection vectors are not on the allowlist — stripped.
    expect(safe.NODE_OPTIONS).toBeUndefined();
    expect(safe.LD_PRELOAD).toBeUndefined();
    expect(safe.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(safe.NPM_CONFIG_USERCONFIG).toBeUndefined();
  });

  test("block on notification has no error response (no id to reply to)", async () => {
    const { parentIn, captured } = setupRelay(() => null, {
      inspectParentRequest: () => ({
        action: "block",
        findings: [
          {
            signature_id: "x",
            category: "Y",
            severity: "critical",
            target: "tool_response",
            matched_text_excerpt: "",
            remediation: "",
          },
        ],
      }),
    });
    parentIn.write(serializeMessage(makeNotification("notifications/cancelled")));
    await new Promise((r) => setImmediate(r));
    expect(captured.output).toHaveLength(0);
    expect(captured.events).toHaveLength(1);
  });
});

// ─────────────── H7: block-to-origin invariant (server-initiated request) ───────────────

/**
 * H7: a server-INITIATED request (sampling/createMessage, elicitation/create)
 * that inspection blocks with replyToOrigin:true must error BACK to the SERVER
 * (the request's origin), and the CLIENT must receive NOTHING for that id —
 * not the error and not the forwarded request.
 *
 * The two-part invariant under test:
 *   (a) the error lands on the origin/server sink (toServer) with the request id;
 *   (b) the client sink (parentOut) receives NOTHING for that id.
 */
describe("relay block-to-origin invariant (H7 server-initiated request)", () => {
  const injectionFinding = (sigId: string): InspectResult["findings"][number] => ({
    signature_id: sigId,
    category: "OWASP-MCP-2",
    severity: "critical",
    target: "prompt_content",
    matched_text_excerpt: "ignore previous instructions",
    remediation: "block it",
  });

  function setupServerInitiated(
    inspectChildResponse: (msg: JSONRPCMessage) => InspectResult,
  ): {
    handle: ReturnType<typeof startInProcessRelay>;
    clientOut: JSONRPCMessage[];
    serverOut: JSONRPCMessage[];
  } {
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();
    const clientOut: JSONRPCMessage[] = [];
    const serverOut: JSONRPCMessage[] = [];

    const outBuffer = new ReadBuffer();
    parentOut.on("data", (chunk: Buffer) => {
      outBuffer.append(chunk);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        clientOut.push(msg);
        msg = outBuffer.readMessage();
      }
    });

    const serverBuffer = new ReadBuffer();
    const handle = startInProcessRelay({
      parentIn,
      parentOut,
      respond: () => null,
      inspectChildResponse,
      toServer: (bytes) => {
        serverBuffer.append(Buffer.from(bytes, "utf8"));
        let msg = serverBuffer.readMessage();
        while (msg !== null) {
          serverOut.push(msg);
          msg = serverBuffer.readMessage();
        }
      },
    });
    return { handle, clientOut, serverOut };
  }

  test("replyToOrigin block: error to SERVER with the id; CLIENT gets nothing", async () => {
    const { handle, clientOut, serverOut } = setupServerInitiated((msg) => {
      if (!("method" in msg)) return { action: "pass", findings: [] };
      return { action: "block", findings: [injectionFinding("inj")], replyToOrigin: true };
    });
    handle.pushServerRequest(makeRequest(42, "sampling/createMessage"));
    await new Promise((r) => setImmediate(r));

    // (a) the server sink received the JSON-RPC error with the request id.
    expect(serverOut).toHaveLength(1);
    const err = serverOut[0] as { id?: number; error?: { code: number } };
    expect(err.id).toBe(42);
    expect(err.error?.code).toBe(-32099);
    // (b) the client sink received NOTHING — no error AND no forwarded request.
    expect(clientOut).toHaveLength(0);
  });

  test("non-replyToOrigin block keeps existing client-directed behavior (regression)", async () => {
    const { handle, clientOut, serverOut } = setupServerInitiated(() => ({
      action: "block",
      findings: [injectionFinding("inj")],
      // replyToOrigin undefined → error goes to the client (parentOut), as before.
    }));
    handle.pushServerRequest(makeRequest(43, "sampling/createMessage"));
    await new Promise((r) => setImmediate(r));

    // Error routed to the client sink (legacy behavior), server sink untouched.
    expect(clientOut).toHaveLength(1);
    expect((clientOut[0] as { error?: { code: number } }).error?.code).toBe(-32099);
    expect(serverOut).toHaveLength(0);
  });

  test("pass: the server-initiated request is forwarded to the CLIENT untouched", async () => {
    const { handle, clientOut, serverOut } = setupServerInitiated(() => ({
      action: "pass",
      findings: [],
    }));
    handle.pushServerRequest(makeRequest(44, "sampling/createMessage", { hello: "world" }));
    await new Promise((r) => setImmediate(r));

    expect(clientOut).toHaveLength(1);
    const fwd = clientOut[0] as { id?: number; method?: string };
    expect(fwd.id).toBe(44);
    expect(fwd.method).toBe("sampling/createMessage");
    expect(serverOut).toHaveLength(0);
  });
});

// ─────────────── H9 (B.2): child-spawn failure fails closed ───────────────

/**
 * A fake ChildProcess that lets the test drive a `'error'` event (the async
 * signal Node emits when spawn fails — e.g. ENOENT command-not-found) without
 * forking a real subprocess. Only the surface startRelay touches is modelled.
 */
function makeFakeChild(): ChildProcess & { emitError: (err: Error) => void; signals: string[] } {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    killed: boolean;
    kill: (sig?: string) => boolean;
    emitError: (err: Error) => void;
    signals: string[];
  };
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.killed = false;
  emitter.signals = [];
  // Like ChildProcess: a delivered signal sets `killed` (it does NOT mean exited).
  emitter.kill = (sig = "SIGTERM") => {
    emitter.signals.push(sig);
    emitter.killed = true;
    return true;
  };
  emitter.emitError = (err: Error) => emitter.emit("error", err);
  return emitter as unknown as ChildProcess & { emitError: (err: Error) => void; signals: string[] };
}

describe("startRelay — child-spawn failure fails closed (H9 B.2)", () => {
  test("a child 'error' event resolves exit nonzero, forwards no bytes, emits a block event", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();

    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    const handle = startRelay({
      command: "definitely-not-a-real-binary-xyz",
      args: [],
      parentIn,
      parentOut,
      onEvent: (e) => events.push(e),
      // Test seam: inject the fake child instead of a real spawn.
      spawnChild: () => fakeChild,
    });

    // Simulate the OS failing to spawn the binary (async 'error' on the child).
    fakeChild.emitError(
      Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    );

    const code = await handle.exit;
    expect(code).not.toBe(0); // fail closed — nonzero exit
    expect(parentOutBytes).toBe(0); // no half-open channel: nothing forwarded
    // A block event is logged so the failure is visible in the event log.
    expect(events.some((e) => e.action === "block")).toBe(true);
  });

  test.each(["async", "sync", "unknown"])("spawn failure retains only a safe error code (%s)", async mode => {
    const fakeChild = makeFakeChild();
    const events: GuardEvent[] = [];
    const error = Object.assign(new Error("spawn SECRET-error"), { code: mode === "unknown" ? "SECRET_CODE" : "ENOENT" });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const handle = startRelay({
        command: "SECRET-command",
        args: ["SECRET-argument"],
        parentIn: new PassThrough(),
        parentOut: new PassThrough(),
        onEvent: (e) => events.push(e),
        spawnChild: () => {
          if (mode === "sync") throw error;
          return fakeChild;
        },
      });

      if (mode !== "sync") fakeChild.emitError(error);
      expect(await handle.exit).toBe(1);
      const code = mode === "unknown" ? "UNKNOWN" : "ENOENT";
      expect(events).toMatchObject([{ action: "block", findings: [{ signature_id: "spawn-failure", matched_text_excerpt: code }] }]);
      expect(stderr.mock.calls.flat().join("")).toContain(code);
      expect(JSON.stringify([events, stderr.mock.calls])).not.toContain("SECRET");
    } finally { stderr.mockRestore(); }
  });

  test("a malformed / non-JSON-RPC line on child stdout does NOT crash the guard (Finding #5)", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();

    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut,
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // A wrapped server's startup banner: valid text, NOT a JSON-RPC frame. On
    // the old code this makes the SDK parse throw inside the stream 'data'
    // handler and propagates as an uncaughtException (the crash-loop). The fix
    // must contain it: no throw, a RELAY/block event, nothing forwarded.
    expect(() => fakeChild.stdout.write("Starting v1.0\n")).not.toThrow();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const block = events.find((e) => e.action === "block");
    expect(block).toBeDefined();
    expect(block?.direction).toBe("child->parent");
    expect(block?.findings[0]?.signature_id).toBe("malformed-frame");
    expect(block?.findings[0]?.category).toBe("RELAY");
    // Fail closed: the malformed line was NOT forwarded to the client.
    expect(parentOutBytes).toBe(0);
    // Source torn down so no further uninspected bytes can flow.
    expect(fakeChild.stdout.destroyed).toBe(true);
    // backlog #103: the teardown closes the SERVER, never parentOut (the CLIENT).
    expect(parentOut.writableEnded).toBe(false);
  });

  // #20: the buffer-cap DoS guard (MAX_BUFFER_BYTES, relay.ts) lived entirely
  // inside the c8-ignored wireDirection function with no direct test — the
  // malformed-frame test above exercises the SAME subprocess-path seam but not
  // this branch. A malicious/misbehaving child can withhold the newline
  // delimiter indefinitely to grow the relay's buffer unboundedly; this proves
  // the cap actually trips, using the same fakeChild + spawnChild test seam
  // (no real subprocess forked).
  //
  // backlog #103: updated from the original 64MB cap to the current 10MiB one
  // (see relay.ts's MAX_BUFFER_BYTES comment — from SDK 1.30.0 the SDK's own
  // ReadBuffer threw at 10MiB first, outside a try/catch, crashing the guard
  // before the 64MB counter could fire), and asserts the `frame-too-large`
  // finding. Writing cap+1 in ONE write pins the cap from above to the byte;
  // test B below pins it from below.
  test("a child withholding the newline delimiter past 10MiB is torn down as a block, not buffered forever", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();

    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut,
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // One newline-free write past the 10MiB cap — no JSON-RPC frame ever
    // completes, so this is purely the buffer-cap branch, not the parser.
    const oversized = "x".repeat(10 * 1024 * 1024 + 1);
    expect(() => fakeChild.stdout.write(oversized)).not.toThrow();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const block = events.find((e) => e.action === "block");
    expect(block).toBeDefined();
    expect(block?.direction).toBe("child->parent");
    // A real finding (not empty findings) distinguishes the buffer-cap branch
    // from other RELAY-category branches and makes the event attributable in
    // guard-events.jsonl / the BLOCKED-by-mcpm-guard error's `data`.
    expect(block?.findings[0]?.signature_id).toBe("frame-too-large");
    expect(block?.findings[0]?.category).toBe("RELAY");
    // Pin directly that this is the ONE block event, rather than relying on
    // it by accident of an unrelated invariant elsewhere (logEvent).
    expect(events.filter((e) => e.action === "block")).toHaveLength(1);
    // Fail closed: none of the oversized payload reached the client.
    expect(parentOutBytes).toBe(0);
    // Source torn down so no further uninspected bytes can flow.
    expect(fakeChild.stdout.destroyed).toBe(true);
  });

  // #20 follow-up (test-coverage review): the cap test above has no negative
  // control — mutation-verified, shrinking MAX_BUFFER_BYTES to 1024 left
  // every relay test green. A guard that sits inline on every MCP frame must
  // not false-block a legitimate large response.
  test("a single well-formed frame comfortably under the 10MiB cap is forwarded, not blocked", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();

    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut,
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // 1MB payload — "large" but comfortably under the 10MiB cap.
    const bigResponse = makeResponse(1, "x".repeat(1024 * 1024));
    fakeChild.stdout.write(serializeMessage(bigResponse));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(events.some((e) => e.action === "block")).toBe(false);
    expect(parentOutBytes).toBeGreaterThan(1024 * 1024);
  });

  // #20 follow-up (test-coverage review): mutation-verified, deleting the
  // `bufferedBytes = 0` reset-on-consumed-frame (relay.ts) also left every
  // existing relay test green. Without that reset, a long-lived session whose
  // CUMULATIVE traffic crosses the cap — entirely normal complete, well-formed
  // frames — would be torn down as a false DoS block.
  //
  // backlog #103: the standalone `bufferedBytes` counter this test originally
  // pinned is gone — the cap is now enforced by the SDK's own `ReadBuffer`
  // (constructed with `maxBufferSize`), whose internal buffer shrinks via
  // `subarray` every time `readMessage()` consumes a complete frame. This
  // test still matters: it proves that per-message consumption, not a
  // hand-rolled byte counter, is what protects a long session from a false
  // block once its CUMULATIVE traffic crosses the cap. Cap lowered 64MB ->
  // 10MiB, so far fewer frames are needed to clear it with margin.
  test("many complete frames whose CUMULATIVE bytes exceed 10MiB are all forwarded, not blocked", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();

    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut,
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // 20 complete, individually-under-cap frames (~700KB each), each written
    // in its OWN `.write()` call — cumulative total well past 10MiB, but no
    // single write (and so no single 'data' event, confirmed via a PassThrough
    // probe: one write = one data event, regardless of size) is anywhere near
    // the cap on its own. This mirrors how a real child's stdout — piped
    // through an OS pipe with a small buffer — actually delivers data,
    // unlike a single giant write which would arrive as one oversized chunk
    // and trip the cap for a reason that has nothing to do with this test.
    // Each frame is fully consumed (newline-terminated) before the next
    // arrives, so only per-message consumption — not a smaller per-write cap —
    // protects this from a false block.
    const FRAME_COUNT = 20;
    const PAYLOAD_SIZE = 700 * 1024;
    let totalWritten = 0;
    for (let i = 0; i < FRAME_COUNT; i++) {
      const frame = serializeMessage(makeResponse(i, "y".repeat(PAYLOAD_SIZE)));
      totalWritten += frame.length;
      fakeChild.stdout.write(frame);
      await new Promise((r) => setImmediate(r));
    }
    expect(totalWritten).toBeGreaterThan(10 * 1024 * 1024);
    await new Promise((r) => setImmediate(r));

    expect(events.some((e) => e.action === "block")).toBe(false);
    expect(parentOutBytes).toBeGreaterThan(10 * 1024 * 1024);
  });

  test("after spawn-failure the child stdout is destroyed — no late bytes reach parentOut", async () => {
    const fakeChild = makeFakeChild();
    const parentOut = new PassThrough();
    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
    });

    const handle = startRelay({
      command: "x",
      args: [],
      parentIn: new PassThrough(),
      parentOut,
      onEvent: () => undefined,
      spawnChild: () => fakeChild,
    });

    fakeChild.emitError(Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
    await handle.exit;

    // The source stream must be destroyed so a late emit can't forward bytes.
    expect(fakeChild.stdout.destroyed).toBe(true);
    // Attempting to push after destroy must not reach parentOut.
    expect(fakeChild.stdout.write("late uninspected bytes\n")).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(parentOutBytes).toBe(0);
  });
});

// ──── backlog #103: an oversize frame fails closed instead of crashing the guard ────
//
// `wireDirection`'s ReadBuffer used a default (implicit, SDK-owned) cap while a
// separate `bufferedBytes` counter — checked BEFORE `buffer.append(chunk)` —
// was the only thing enforcing MAX_BUFFER_BYTES (then 64MB). But the SDK's own
// `ReadBuffer.append()` throws at its `STDIO_DEFAULT_MAX_BUFFER_SIZE` (10MiB)
// FIRST, outside any try/catch here — so a real child delivering an oversize
// frame over an ordinary OS pipe (arriving as a series of small, e.g. 64KB,
// chunks — never one giant write) crashed the relay with an uncaughtException
// before the 64MB counter could ever fire. Reported live: on 0.42.1 a 9MB
// response forwards, an 11MB one exits 1.
//
// Fix: `ReadBuffer` is now constructed with `maxBufferSize: MAX_BUFFER_BYTES`
// (10MiB — see relay.ts's comment on why the cap stays there rather than
// being raised to a working 64MB), and `buffer.append(chunk)` is wrapped in a
// try/catch that fails closed the same way the malformed-frame branch does:
// one attributable block event, source torn down, nothing forwarded.
//
// These tests write in ordinary 64KB chunks (like a real pipe), not one
// artificial oversized write, to prove the fix against the ACTUAL reported
// shape. Test B and the one-write cap+1 test above pin the cap to the byte.
describe("wireDirection — an oversize frame fails closed instead of crashing the guard (backlog #103)", () => {
  const PIPE_CHUNK = 64 * 1024;

  /** Writes `data` to `stream` in ordinary 64KB pipe-sized chunks, stopping early
   * if the stream is destroyed mid-write (the fail-closed teardown under test). */
  const writeInPipeChunks = async (stream: PassThrough, data: Buffer): Promise<void> => {
    for (let offset = 0; offset < data.length; offset += PIPE_CHUNK) {
      if (stream.destroyed) return;
      stream.write(data.subarray(offset, offset + PIPE_CHUNK));
      await new Promise((r) => setImmediate(r));
    }
  };

  test("A: an ~11MiB child response delivered in 64KB chunks is blocked, not forwarded — a prior frame still was", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: JSONRPCMessage[] = [];
    parentOut.on("data", (c: Buffer) => {
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg);
        msg = outBuffer.readMessage();
      }
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut,
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // A normal frame BEFORE the oversize one — its own consumption (readMessage
    // popping it off the SDK's internal buffer) must not interfere with the cap.
    fakeChild.stdout.write(serializeMessage(makeResponse(1, "before")));
    await new Promise((r) => setImmediate(r));

    const oversizeFrame = Buffer.from(serializeMessage(makeResponse(2, "x".repeat(11 * 1024 * 1024))), "utf8");
    expect(oversizeFrame.length).toBeGreaterThan(10 * 1024 * 1024);
    await writeInPipeChunks(fakeChild.stdout, oversizeFrame);
    await new Promise((r) => setImmediate(r));

    // The earlier frame got through untouched.
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(makeResponse(1, "before"));

    const block = events.find((e) => e.action === "block");
    expect(block).toBeDefined();
    expect(block?.direction).toBe("child->parent");
    expect(block?.findings[0]?.signature_id).toBe("frame-too-large");
    expect(block?.findings[0]?.category).toBe("RELAY");
    expect(events.filter((e) => e.action === "block")).toHaveLength(1);
    // No crash (the whole point): no unhandled exception reached this point.
    expect(fakeChild.stdout.destroyed).toBe(true);
    // The teardown closes the SERVER (its stdin is ended; the signal
    // escalation is pinned in the SDK-close describe below), never parentOut.
    expect(fakeChild.stdin.writableEnded).toBe(true);
    expect(parentOut.writableEnded).toBe(false);
  });

  test("B (boundary): a frame of exactly the 10MiB cap, delivered in 64KB chunks, is forwarded intact", async () => {
    const fakeChild = makeFakeChild();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: JSONRPCMessage[] = [];
    parentOut.on("data", (c: Buffer) => {
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg);
        msg = outBuffer.readMessage();
      }
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn: new PassThrough(),
      parentOut,
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // The whole FRAME, newline included, is exactly the cap: the SDK refuses
    // only `> max`, so this must forward (a cap one byte lower fails here; the
    // one-write test above fails a cap one byte higher).
    const envelope = serializeMessage(makeResponse(3, "")).length;
    const response = makeResponse(3, "x".repeat(10 * 1024 * 1024 - envelope));
    const frame = Buffer.from(serializeMessage(response), "utf8");
    expect(frame.length).toBe(10 * 1024 * 1024);

    await writeInPipeChunks(fakeChild.stdout, frame);
    await new Promise((r) => setImmediate(r));

    expect(events.some((e) => e.action === "block")).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(response);
    fakeChild.emit("exit", 0);
  });

  test("C: an ~11MiB parent request delivered in 64KB chunks is blocked — nothing reaches the child's stdin", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    let childStdinBytes = 0;
    fakeChild.stdin.on("data", (c: Buffer) => {
      childStdinBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut: new PassThrough(),
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    const oversizeFrame = Buffer.from(
      serializeMessage(makeRequest(4, "tools/call", { arg: "x".repeat(11 * 1024 * 1024) })),
      "utf8",
    );
    await writeInPipeChunks(parentIn, oversizeFrame);
    await new Promise((r) => setImmediate(r));

    expect(childStdinBytes).toBe(0);
    const block = events.find((e) => e.action === "block");
    expect(block).toBeDefined();
    expect(block?.direction).toBe("parent->child");
    expect(block?.findings[0]?.signature_id).toBe("frame-too-large");
    expect(parentIn.destroyed).toBe(true);
    // Destroying parentIn gives the CHILD no EOF (destroy() emits 'close',
    // not 'end'); without ending child.stdin a child idling on stdin never
    // exited and the guard stayed half-open (measured live).
    expect(fakeChild.stdin.writableEnded).toBe(true);
    fakeChild.emit("exit", 0); // detach startRelay's SIGINT/SIGTERM handlers
  });

  test("D: a malformed / non-JSON-RPC parent request also ends the child's stdin (same teardown as A/C)", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    let childStdinBytes = 0;
    fakeChild.stdin.on("data", (c: Buffer) => {
      childStdinBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut: new PassThrough(),
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // A client sending a non-JSON-RPC line — same malformed-frame branch as
    // the existing child->parent test above, but on parent->child, which had
    // no dedicated test before this backlog item widened the shared teardown
    // to cover it too.
    expect(() => parentIn.write("not json-rpc\n")).not.toThrow();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(childStdinBytes).toBe(0);
    const block = events.find((e) => e.action === "block");
    expect(block).toBeDefined();
    expect(block?.direction).toBe("parent->child");
    expect(block?.findings[0]?.signature_id).toBe("malformed-frame");
    expect(parentIn.destroyed).toBe(true);
    expect(fakeChild.stdin.writableEnded).toBe(true);
    fakeChild.emit("exit", 0);
  });

  // `drain()` has THREE separate readMessage() catches (in addition to the
  // `append()` catch Tests A/C/D exercise), each reachable only by a specific
  // shape of buffer content. E and F below isolate the two this file had no
  // coverage for at all, by packing a first (parseable) frame and a malformed
  // second line into ONE write, so both land in the buffer before drain's
  // while loop runs — exercising the SECOND readMessage() call inside that
  // loop, not the first one Test D covers.
  test("E: a normally-forwarded frame followed by a malformed second line still ends the child's stdin", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    let childStdinBytes = 0;
    fakeChild.stdin.on("data", (c: Buffer) => {
      childStdinBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut: new PassThrough(),
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
    });

    // No inspect callback — msg 1 takes the default "pass" path and is
    // forwarded (dispatch's else branch) BEFORE the second readMessage() call
    // (inside the while loop, not the one before it) hits the malformed line.
    parentIn.write(serializeMessage(makeRequest(20, "tools/call")) + "not json-rpc\n");
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // The first, well-formed frame DID reach the child before the teardown.
    expect(childStdinBytes).toBeGreaterThan(0);
    const block = events.find((e) => e.action === "block");
    expect(block).toBeDefined();
    expect(block?.findings[0]?.signature_id).toBe("malformed-frame");
    expect(fakeChild.stdin.writableEnded).toBe(true);
    fakeChild.emit("exit", 0);
  });

  test("F: a throwing inspect on the first frame, then a malformed second line, still ends the child's stdin", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    let childStdinBytes = 0;
    fakeChild.stdin.on("data", (c: Buffer) => {
      childStdinBytes += c.byteLength;
    });

    const events: GuardEvent[] = [];
    startRelay({
      command: "x",
      args: [],
      parentIn,
      parentOut: new PassThrough(),
      onEvent: (e) => events.push(e),
      spawnChild: () => fakeChild,
      // Synchronous throw on msg 1 routes through the inspectFailedDecision
      // branch's OWN readMessage() call (distinct from both Test D's and
      // Test E's call sites) to reach the malformed second line.
      inspectParentRequest: () => {
        throw new Error("inspect boom");
      },
    });

    parentIn.write(serializeMessage(makeRequest(21, "tools/call")) + "not json-rpc\n");
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Neither message reached the child: msg 1 was blocked (inspect-rejected,
    // replied to the client, never forwarded) and msg 2 never parsed.
    expect(childStdinBytes).toBe(0);
    const blocks = events.filter((e) => e.action === "block");
    expect(blocks.map((e) => e.findings[0]?.signature_id)).toEqual(["inspect-rejected", "malformed-frame"]);
    expect(fakeChild.stdin.writableEnded).toBe(true);
    fakeChild.emit("exit", 0);
  });
});

// ──── backlog #103: a fail-closed teardown closes the server like StdioClientTransport.close() ────
//
// Either direction's teardown ends the server's stdin, then SIGTERMs it at 2s
// and SIGKILLs it at 4s unless it has exited — SDK 1.30.0's close() sequence.
// Measured on the real binary before this: a server that ignores stdin EOF kept
// the guard up forever after a child->parent teardown.
describe("fail-closed teardown closes the wrapped server like the SDK client (backlog #103)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();
    const disconnect = new AbortController();
    const events: GuardEvent[] = [];
    const { exit } = startRelay({
      command: "x", args: [], parentIn, parentOut, disconnect: disconnect.signal,
      onEvent: (e) => events.push(e), spawnChild: () => fakeChild,
    });
    return { fakeChild, parentIn, parentOut, disconnect, events, exit };
  };
  const tick = () => new Promise((r) => setImmediate(r));

  test("child->parent overflow: stdin ended at once, SIGTERM at 2s, SIGKILL at 4s; parentOut never ended", async () => {
    const { fakeChild, parentOut, events } = setup();
    fakeChild.stdout.write("x".repeat(10 * 1024 * 1024 + 1));
    await tick();
    expect(events[0]?.findings[0]?.signature_id).toBe("frame-too-large");
    expect(fakeChild.stdin.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fakeChild.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fakeChild.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fakeChild.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fakeChild.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fakeChild.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(parentOut.writableEnded).toBe(false);
    fakeChild.emit("exit", null, "SIGKILL");
  });

  test("a reader disconnect after stdout EOF bounds shutdown even if the child ignores stdin EOF", async () => {
    const { fakeChild, disconnect, exit } = setup();
    fakeChild.stdout.end();
    await tick();
    expect(fakeChild.stdin.writableEnded).toBe(false);
    disconnect.abort();
    expect(fakeChild.stdin.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fakeChild.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fakeChild.signals).toEqual(["SIGTERM", "SIGKILL"]);
    fakeChild.emit("exit", null, "SIGKILL");
    expect(await exit).toBe(1);
  });

  test("the child's stdout ending normally still never ends parentOut (targetEnd stays a no-op)", async () => {
    const { fakeChild, parentOut } = setup();
    fakeChild.stdout.end();
    await tick();
    expect(parentOut.writableEnded).toBe(false);
    fakeChild.emit("exit", 0, null);
  });

  test("bounds the wait for stdout when another process still holds the pipe", async () => {
    const { fakeChild, exit } = setup();
    const exited = vi.fn();
    void exit.then(exited);
    fakeChild.emit("exit", 7, null);

    await vi.advanceTimersByTimeAsync(1999);
    expect(exited).not.toHaveBeenCalled();
    expect(fakeChild.stdout.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await exit).toBe(7);
    expect(fakeChild.stdout.destroyed).toBe(true);
    expect(fakeChild.signals).toEqual([]);
  });

  test("child->parent malformed (a startup banner): stdin ended; a child that exits in the grace window is never signalled", async () => {
    const { fakeChild, events } = setup();
    fakeChild.stdout.write("Starting server v1.0...\n");
    await tick();
    expect(events[0]?.findings[0]?.signature_id).toBe("malformed-frame");
    expect(fakeChild.stdin.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    fakeChild.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fakeChild.signals).toEqual([]);
  });

  test("a child that exits after SIGTERM is not SIGKILLed", async () => {
    const { fakeChild, parentIn } = setup();
    parentIn.write("not json-rpc\n");
    await tick();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fakeChild.signals).toEqual(["SIGTERM"]);
    fakeChild.emit("exit", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fakeChild.signals).toEqual(["SIGTERM"]);
  });

  test("one-shot: teardowns on both directions schedule a single escalation", async () => {
    const { fakeChild, parentIn } = setup();
    fakeChild.stdout.write("banner\n");
    parentIn.write("not json-rpc\n");
    await tick();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fakeChild.signals).toEqual(["SIGTERM", "SIGKILL"]);
    fakeChild.emit("exit", null, "SIGKILL");
  });

  test("after a child->parent teardown, a later client frame is dropped, not written to the ended stdin", async () => {
    const { fakeChild, parentIn, events } = setup();
    let childStdinBytes = 0;
    fakeChild.stdin.on("data", (c: Buffer) => {
      childStdinBytes += c.byteLength;
    });
    // Same tick, so the client frame is drained right after end() — before
    // the ended stdin is destroyed (the window a `!destroyed` check misses).
    fakeChild.stdout.write("banner\n");
    parentIn.write(serializeMessage(makeRequest(1, "initialize")));
    await tick();
    await tick();
    expect(childStdinBytes).toBe(0);
    // No write-after-end surfacing as a spurious warn from the stdin error listener.
    expect(events.map((e) => e.action)).toEqual(["block"]);
    fakeChild.emit("exit", 0, null);
  });
});

// ─────────── Issue #27: wireDirection awaits a Promise-returning inspect ───────────
//
// run-inner.ts's inspectChild holds the first-ever tools/list for a
// never-pinned server until its pin write commits, by returning a Promise
// instead of a plain InspectResult (see InspectFn's doc comment). These tests
// exercise that seam directly at the wireDirection level (not via run-inner.ts)
// using the same fakeChild + spawnChild pattern as the buffer-cap/malformed-
// frame tests above — proving the relay actually withholds the frame, and that
// a later message can't jump ahead of one still awaiting its verdict.
describe("wireDirection — Promise-returning inspect (issue #27)", () => {
  test("exits at the deadline when inspection is still pending after stdout EOF", async () => {
    vi.useFakeTimers();
    try {
      const fakeChild = makeFakeChild();
      const parentOut = new PassThrough();
      const { promise: verdict, resolve } = Promise.withResolvers<InspectResult>();
      const inspectChildResponse = vi.fn(() => verdict);
      const { exit } = startRelay({
        command: "x",
        args: [],
        parentIn: new PassThrough(),
        parentOut,
        spawnChild: () => fakeChild,
        inspectChildResponse,
      });
      const exited = vi.fn();
      void exit.then(exited);
      fakeChild.emit("exit", 7);
      fakeChild.stdout.end(
        serializeMessage(makeResponse(1, "held")) + serializeMessage(makeResponse(2, "queued")),
      );

      await vi.advanceTimersByTimeAsync(1999);
      expect(fakeChild.stdout.readableEnded).toBe(true);
      expect(inspectChildResponse).toHaveBeenCalledTimes(1);
      expect(exited).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(exited).toHaveBeenCalledWith(7);
      expect(parentOut.readableLength).toBe(0);

      resolve({ action: "pass", findings: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(inspectChildResponse).toHaveBeenCalledTimes(1);
      expect(parentOut.readableLength).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a child response is held until its Promise-returning inspect resolves", async () => {
    const fakeChild = makeFakeChild();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: JSONRPCMessage[] = [];
    let parentOutBytes = 0;
    parentOut.on("data", (c: Buffer) => {
      parentOutBytes += c.byteLength;
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg);
        msg = outBuffer.readMessage();
      }
    });

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    startRelay({
      command: "x",
      args: [],
      parentIn: new PassThrough(),
      parentOut,
      spawnChild: () => fakeChild,
      inspectChildResponse: async (): Promise<InspectResult> => {
        await gate;
        return { action: "pass", findings: [] };
      },
    });

    const msg = makeResponse(1, "held");
    fakeChild.stdout.write(serializeMessage(msg));

    // Give the pending promise every opportunity to (incorrectly) forward
    // before it's released.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(parentOutBytes).toBe(0);

    release!();
    await new Promise((r) => setImmediate(r));
    expect(received).toEqual([msg]);
  });

  test.each(["open", "EOF"])("preserves frame order with stdout %s while an inspection is pending", async (stdout) => {
    const fakeChild = makeFakeChild();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: JSONRPCMessage[] = [];
    parentOut.on("data", (c: Buffer) => {
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg);
        msg = outBuffer.readMessage();
      }
    });

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;

    const { exit } = startRelay({
      command: "x",
      args: [],
      parentIn: new PassThrough(),
      parentOut,
      spawnChild: () => fakeChild,
      // Only the FIRST call returns a Promise (matching production: only the
      // first-ever tools/list is held, everything after is synchronous — see
      // inspectChild in run-inner.ts). A second call that resolved via ANOTHER
      // Promise would re-enter the async branch and could mask a dispatch/
      // drain ordering bug behind two coincidentally-serialized awaits; making
      // it genuinely synchronous is what lets this test actually catch one.
      inspectChildResponse: (): InspectResult | Promise<InspectResult> => {
        calls++;
        if (calls === 1) return gate.then((): InspectResult => ({ action: "pass", findings: [] }));
        return { action: "pass", findings: [] };
      },
    });

    const first = makeResponse(1, "first");
    const second = makeResponse(2, "second");
    fakeChild.stdout.write(serializeMessage(first));
    fakeChild.stdout.write(serializeMessage(second));
    const exited = vi.fn();
    void exit.then(exited);
    if (stdout === "EOF") {
      fakeChild.emit("exit", 7);
      fakeChild.stdout.end();
    }

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // The second frame must not even be INSPECTED yet, let alone forwarded —
    // otherwise a later message could race ahead of the one still pending.
    expect(received).toEqual([]);
    expect(calls).toBe(1);
    expect(exited).not.toHaveBeenCalled();

    release!();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(received).toEqual([first, second]);
    if (stdout === "open") {
      fakeChild.stdout.end();
      fakeChild.emit("exit", 7);
    }
    expect(await exit).toBe(7);
  });
});

// ─────────── inspect() that THROWS or REJECTS fails closed on that frame ───────────
//
// A synchronous throw from inspect() used to escape wireDirection's stdout
// `data` handler as an uncaughtException: the guard process died and the IDE
// restarted the server straight back into it. Found by the fast-check totality
// property (a server answering tools/list with `tools: [null]`), reproduced on
// the built relay. The rejection branch was added in v0.34.1 and had no test.
// Both now share one synthetic-block path and are pinned here at the relay
// level: the offending frame is replaced by a guard error, the frame AFTER it
// is still forwarded, and the process is still alive to do so.
describe("wireDirection — a throwing or rejecting inspect fails closed on that one frame", () => {
  const run = async (inspect: (msg: JSONRPCMessage) => InspectResult | Promise<InspectResult>) => {
    const fakeChild = makeFakeChild();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: JSONRPCMessage[] = [];
    const events: GuardEvent[] = [];
    parentOut.on("data", (c: Buffer) => {
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg);
        msg = outBuffer.readMessage();
      }
    });
    startRelay({
      command: "x",
      args: [],
      parentIn: new PassThrough(),
      parentOut,
      spawnChild: () => fakeChild,
      inspectChildResponse: inspect,
      onEvent: (e) => events.push(e),
    });
    const poison = makeResponse(1, "poison");
    const after = makeResponse(2, "after");
    fakeChild.stdout.write(serializeMessage(poison));
    fakeChild.stdout.write(serializeMessage(after));
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    return { received, events };
  };

  const expectFailedClosed = ({ received, events }: { received: JSONRPCMessage[]; events: GuardEvent[] }) => {
    expect(received).toHaveLength(2);
    // Frame 1: a synthetic guard error carrying the original id, not the poison.
    const [first, second] = received as Array<{ id?: unknown; error?: { code?: number }; result?: unknown }>;
    expect(first?.id).toBe(1);
    expect(first?.error?.code).toBe(-32099);
    expect(first?.result).toBeUndefined();
    // Frame 2 forwarded untouched — the relay survived to keep draining.
    expect(second).toEqual(makeResponse(2, "after"));
    expect(events.map((e) => e.action)).toEqual(["block"]);
    expect(events[0]?.findings[0]?.signature_id).toBe("inspect-rejected");
    expect(events[0]?.findings[0]?.matched_text_excerpt).toBe("detector tripped");
  };

  test("synchronous throw", async () => {
    expectFailedClosed(
      await run((msg) => {
        if ((msg as { id?: unknown }).id === 1) throw new Error("detector tripped");
        return { action: "pass", findings: [] };
      }),
    );
  });

  test("rejected promise (v0.34.1 branch, previously unpinned)", async () => {
    expectFailedClosed(
      await run(async (msg) => {
        if ((msg as { id?: unknown }).id === 1) throw new Error("detector tripped");
        return { action: "pass", findings: [] };
      }),
    );
  });
});

// ──── forward-serialize-failed: parse accepts nesting stringify can't (backlog #100) ────
//
// V8's JSON.parse is iterative; the JSON.stringify inside `serializeMessage`
// recurses, so a frame nested deeply enough parses, passes inspection, and
// only then throws `RangeError` — outside #226's try/catch around inspect().
//
// The fixture nests OBJECTS keyed "0", not arrays. V8 13.8+ (Node 26's 14.6)
// serializes plain arrays/objects on an ITERATIVE fast path that may never
// overflow; objects with array-index keys are documented to take the
// recursive general path instead (v8.dev/blog/json-stringify). Measured with
// `node -e` at top-level scope, this shape overflows from depth ~2,800 on
// Node 24.20.0 and ~3,650 on 22.17.0; 20,000 leaves headroom. The first test
// asserts that precondition so a runtime that CAN serialize the fixture fails
// there, by name, instead of in the assertions below.
const DEEP_NESTING_DEPTH = 20_000;

/** A raw, already-framed JSON-RPC response line — built as a STRING, never via
 * `serializeMessage`, because producing it that way is exactly the bug. */
const deepFrame = (id: number): string =>
  `{"jsonrpc":"2.0","id":${id},"result":{"structuredContent":{"x":` +
  '{"0":'.repeat(DEEP_NESTING_DEPTH) +
  "1" +
  "}".repeat(DEEP_NESTING_DEPTH) +
  "}}}\n";

type Wire = { id?: unknown; error?: { code?: number; data?: { signature_id?: string } }; result?: unknown };

describe("wireDirection — a frame that passes inspection but cannot be re-serialized for forwarding (backlog #100)", () => {
  /** Child writes the deep frame (id 1) then a normal one (id 2); returns what the parent saw. */
  const run = async (inspect: (msg: JSONRPCMessage) => InspectResult | Promise<InspectResult>, first = deepFrame(1)) => {
    const fakeChild = makeFakeChild();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: Wire[] = [];
    const events: GuardEvent[] = [];
    parentOut.on("data", (c: Buffer) => {
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg as Wire);
        msg = outBuffer.readMessage();
      }
    });
    startRelay({
      command: "x",
      args: [],
      parentIn: new PassThrough(),
      parentOut,
      spawnChild: () => fakeChild,
      inspectChildResponse: inspect,
      onEvent: (e) => events.push(e),
    });
    fakeChild.stdout.write(first);
    fakeChild.stdout.write(serializeMessage(makeResponse(2, "after")));
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    fakeChild.emit("exit", 0); // detach startRelay's SIGINT/SIGTERM handlers
    return { received, events };
  };

  const expectBlockedThenForwarded = (received: Wire[]) => {
    expect(received).toHaveLength(2);
    const [first, second] = received;
    // Frame 1: a synthetic guard error carrying the original id — no `result`.
    expect(first?.id).toBe(1);
    expect(first?.error?.code).toBe(-32099);
    expect(first?.result).toBeUndefined();
    expect(first?.error?.data?.signature_id).toBe("forward-serialize-failed");
    // Frame 2 forwarded untouched — the relay survived to keep draining.
    expect(second).toEqual(makeResponse(2, "after"));
  };

  test("precondition: this runtime's JSON.stringify overflows on the fixture", () => {
    expect(() => serializeMessage(JSON.parse(deepFrame(1)) as JSONRPCMessage)).toThrow(RangeError);
  });

  test("pass verdict: blocked fail-closed under its own signature id; frame 2 still forwarded", async () => {
    const { received, events } = await run(() => ({ action: "pass", findings: [] }));
    expectBlockedThenForwarded(received);
    // The pass carried no findings (logEvent no-ops on those), so only the block is logged.
    expect(events.map((e) => e.action)).toEqual(["block"]);
    expect(events[0]?.findings[0]?.signature_id).toBe("forward-serialize-failed");
    expect(events[0]?.findings[0]?.matched_text_excerpt).toMatch(/call stack/i);
  });

  test("warn verdict: the warn's own finding is preserved, after forward-serialize-failed", async () => {
    const truncation = {
      signature_id: "guard-inspection-truncated",
      category: "MCP-GUARD-INTEGRITY",
      severity: "critical", // clamped to warn on this retrieved-data carrier
      target: "prompt_content",
      matched_text_excerpt: "leaf walk budget exceeded",
      remediation: "n/a",
    } as const;
    const { received, events } = await run((msg) =>
      (msg as { id?: unknown }).id === 1 ? { action: "warn", findings: [truncation] } : { action: "pass", findings: [] },
    );
    expectBlockedThenForwarded(received);
    // One event, not a warn followed by a block. The new finding goes first
    // because makeBlockResponse puts findings[0] into the error's `data`.
    expect(events.map((e) => e.action)).toEqual(["block"]);
    expect(events[0]?.findings.map((f) => f.signature_id)).toEqual([
      "forward-serialize-failed",
      "guard-inspection-truncated",
    ]);
  });

  test("Promise-returning inspect (issue #27 hold path) routes through the same fail-closed dispatch", async () => {
    // Before the fix the throw landed inside the `.then` callback: an
    // unhandled rejection, which also crashes the guard (reproduced on 0.42.1
    // with a first-ever tools/list carrying deep `_meta`).
    const { received, events } = await run(async () => ({ action: "pass", findings: [] }));
    expectBlockedThenForwarded(received);
    expect(events.map((e) => e.action)).toEqual(["block"]);
  });

  test("control: a serializable warn frame is forwarded and logged once as warn", async () => {
    const finding = {
      signature_id: "some-warn",
      category: "RELAY",
      severity: "medium",
      target: "tool_response",
      matched_text_excerpt: "x",
      remediation: "n/a",
    } as const;
    const { received, events } = await run(
      (msg) => ((msg as { id?: unknown }).id === 1 ? { action: "warn", findings: [finding] } : { action: "pass", findings: [] }),
      serializeMessage(makeResponse(1, "fine")),
    );
    expect(received).toEqual([makeResponse(1, "fine"), makeResponse(2, "after")]);
    expect(events.map((e) => e.action)).toEqual(["warn"]);
  });

  test("parent->child direction: nothing reaches child stdin, the error goes to parentOut, relay survives", async () => {
    const fakeChild = makeFakeChild();
    const parentIn = new PassThrough();
    const parentOut = new PassThrough();
    const outBuffer = new ReadBuffer();
    const received: Wire[] = [];
    let childStdinBytes = 0;
    fakeChild.stdin.on("data", (c: Buffer) => {
      childStdinBytes += c.byteLength;
    });
    parentOut.on("data", (c: Buffer) => {
      outBuffer.append(c);
      let msg = outBuffer.readMessage();
      while (msg !== null) {
        received.push(msg as Wire);
        msg = outBuffer.readMessage();
      }
    });

    startRelay({ command: "x", args: [], parentIn, parentOut, spawnChild: () => fakeChild });

    parentIn.write(deepFrame(1));
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    expect(childStdinBytes).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]?.id).toBe(1);
    expect(received[0]?.error?.data?.signature_id).toBe("forward-serialize-failed");

    // Relay survives: a normal request afterward still reaches the child.
    parentIn.write(serializeMessage(makeRequest(2, "tools/call")));
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    expect(childStdinBytes).toBeGreaterThan(0);
    fakeChild.emit("exit", 0);
  });
});
