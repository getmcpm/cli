import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, test } from "vitest";

test("the root-only workspace supplies all required lockfile overrides", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const workspace = parse(readFileSync(new URL("../../pnpm-workspace.yaml", import.meta.url), "utf8"));
  const lock = parse(readFileSync(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8"));
  expect(manifest.pnpm?.overrides).toBeUndefined();
  expect(workspace.packages).toEqual(["."]);
  expect(Object.keys(lock.importers)).toEqual(["."]);
  expect(Object.keys(workspace.overrides)).toEqual(expect.arrayContaining([
    "vite", "hono", "@hono/node-server", "fast-uri", "qs", "postcss", "ip-address", "esbuild", "body-parser",
  ]));
  expect(lock.overrides).toEqual(workspace.overrides);
});
