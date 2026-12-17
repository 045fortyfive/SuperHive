// 只在仓库以外安装成品。既检查普通安装，也让每个包只看得见自己声明的依赖。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const archive = path.resolve(process.argv[2]);
assert.ok(existsSync(archive), "请传入 npm pack 打出的 .tgz");
for (const strategy of ["hoisted", "nested"]) {
  const cwd = mkdtempSync(path.join(tmpdir(), "superhive-package-"));
  try {
    writeFileSync(path.join(cwd, "package.json"), '{"private":true}');
    const env = { ...process.env, HIVE_BEE_HOME: path.join(cwd, "bee"), SUPERHIVE_TELEMETRY: "0" };
    delete env.NODE_PATH;
    delete env.NODE_OPTIONS;
    const options = { cwd, env, stdio: "inherit", timeout: 180_000 };
    execFileSync(
      "npm",
      [
        "install",
        "--omit=dev",
        "--omit=optional",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--install-strategy=" + strategy,
        archive,
      ],
      options,
    );
    const installed = path.join(cwd, "node_modules", "superhive");
    assert.ok(existsSync(path.join(installed, "web/index.html")), "缺少网页");
    assert.ok(existsSync(path.join(installed, "dist/server/index.js")), "缺少 Server");
    execFileSync(
      process.execPath,
      [path.join(import.meta.dirname, "check-bee-codemode.mjs"), installed],
      { ...options, timeout: 30_000 },
    );
    console.info(`[check-packed] ${strategy} Bee codemode = 42`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
