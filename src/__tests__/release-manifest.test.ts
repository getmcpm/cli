import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, test } from "vitest";

test("the tracked release placeholder and resolved override policy agree with the release inputs", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const lock = parse(readFileSync(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8"));
  expect(manifest.version).toBe("0.15.0");
  expect(Object.keys(manifest.pnpm.overrides)).toEqual(expect.arrayContaining([
    "vite", "hono", "@hono/node-server", "fast-uri", "qs", "postcss", "ip-address", "esbuild", "body-parser",
  ]));
  expect(lock.overrides).toEqual(manifest.pnpm.overrides);
});
