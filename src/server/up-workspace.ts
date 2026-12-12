import { fork } from "node:child_process";
import { on } from "node:events";
import { fileURLToPath } from "node:url";
import { lockPathFor } from "../stack/paths.js";
import type { WorkspaceReply } from "./up-workspace-worker.js";

export class UnsafeWorkspacePathError extends Error {}

interface WorkspaceFiles {
  stack: string | null;
  lock: string | null;
  publishLock: (content: string) => Promise<string | null>;
}

/** Use a private child cwd as the anchor for stack/lock I/O on POSIX. */
export async function withUpWorkspace<T>(
  stackPath: string,
  use: (files: WorkspaceFiles) => Promise<T>
): Promise<T> {
  if (process.platform === "win32") {
    throw new Error("mcpm_up requires directory-relative I/O unavailable on Windows. Use the mcpm up CLI.");
  }
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = fileURLToPath(new URL(`./up-workspace-worker.${extension}`, import.meta.url));
  const child = fork(worker, [stackPath, lockPathFor(stackPath)], { execArgv: [], stdio: "ignore" });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const messages = on(child, "message", { close: ["exit", "disconnect"] });

  async function receive(): Promise<Exclude<WorkspaceReply, { error: string }>> {
    const message: WorkspaceReply | undefined = (await messages.next()).value?.[0];
    if (!message) throw new Error("mcpm_up workspace helper exited before completing I/O");
    if ("error" in message) {
      if (message.unsafePath) throw new UnsafeWorkspacePathError(message.error);
      throw new Error(message.error);
    }
    return message;
  }

  try {
    const initial = await receive();
    if (!("stack" in initial)) throw new Error("mcpm_up workspace helper did not read the stack");
    return await use({
      ...initial,
      publishLock: async (content) => {
        await new Promise<void>((resolve, reject) => {
          child.send(content, (error) => error ? reject(error) : resolve());
        });
        return (await receive()).lock;
      },
    });
  } finally {
    if (child.connected) child.disconnect();
    await exited;
    await messages.return?.();
  }
}
