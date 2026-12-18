import { vi, type Mock } from "vitest";

export const readFile: Mock = vi.fn();
export const writeFile: Mock = vi.fn();
export const rename: Mock = vi.fn();
export const mkdir: Mock = vi.fn();
export const lstat: Mock = vi.fn();
export const unlink: Mock = vi.fn();
export const realpath = async (file: string) => file;

// Keep staged writes in the same call log as backup writes.
export const open = vi.fn(async (file: string, flag: string, mode: number) => ({
  writeFile: (content: string, encoding: string) => writeFile(file, content, { flag, mode, encoding }),
  close: async () => {},
}));
