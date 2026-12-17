import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

function check(pkg: object, extra = "") {
  const root = mkdtempSync(path.join(tmpdir(), "release-deps-"));
  try {
    mkdirSync(path.join(root, "scripts"));
    mkdirSync(path.join(root, "dist/vendor/pi"), { recursive: true });
    const script = "scripts/check-release-deps.mjs";
    copyFileSync(path.join(import.meta.dirname, "..", script), path.join(root, script));
    writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg));
    writeFileSync(
      path.join(root, "dist/cli.js"),
      "if (isDevRuntime) import.meta.resolve('tsx'); require.resolve('cli-asset/file')",
    );
    writeFileSync(
      path.join(root, "dist/vendor/pi/index.js"),
      [
        'createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")',
        'require.resolve("@scope/asset/file")',
        'require3.resolve("typebox/compile")',
        'require("bufferutil")',
        'Promise.resolve("aborted")',
        'path.resolve("folder")',
        extra,
      ].join(";"),
    );
    return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("requires production dependencies for assets resolved by Bee, even if installed for development", () => {
  const result = check({
    dependencies: { "cli-asset": "1" },
    devDependencies: { "quickjs-wasi": "1" },
    optionalDependencies: { "@scope/asset": "1" },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("quickjs-wasi");
  expect(result.stderr).toContain("@scope/asset");
});

it("checks require.resolve in the CLI and ignores unrelated resolve calls and optional pi imports", () => {
  const deps = { "quickjs-wasi": "1", "@scope/asset": "1" };
  const missing = check({ dependencies: deps });
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("cli-asset");
  const complete = check({ dependencies: { ...deps, "cli-asset": "1" } });
  expect(complete.status, complete.stderr).toBe(0);
});

it("still rejects an undeclared typebox import outside pi's unbundled aliases", () => {
  const result = check(
    { dependencies: { "cli-asset": "1", "quickjs-wasi": "1", "@scope/asset": "1" } },
    'import("typebox")',
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("typebox");
});
