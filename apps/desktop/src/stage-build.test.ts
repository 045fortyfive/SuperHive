import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const desktopDir = path.join(import.meta.dirname, "..");

describe("stage.mjs 什么时候重新构建 superhive", () => {
  it("按构建记录判断（源码变了才重新构建），不再只看 dist 里的文件在不在", () => {
    const stage = readFileSync(path.join(desktopDir, "scripts/stage.mjs"), "utf8");
    expect(stage).toContain(
      'import { ensureBuild } from "../../../packages/superhive/scripts/build-inputs.mjs";',
    );
    expect(stage).toMatch(
      /ensureBuild\(repoRoot, \{\s*force: forceRebuild,\s*build: \(\) => run\("pnpm", \["--filter", "superhive", "build"\], \{ cwd: repoRoot \}\),\s*\}\);/,
    );
    // 以前只看这几个文件在不在，几天前构建的 dist 也照用（开发版客户端带着旧 Server 跑）
    expect(stage).not.toContain("distReady");
  });

  it("开发时按需构建，打包、发版一律重新构建", () => {
    const pkg = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.dev).toBe("node scripts/stage.mjs && electron .stage/app");
    expect(pkg.scripts.package).toMatch(/^node scripts\/stage\.mjs --rebuild && /);
    expect(pkg.scripts.make).toMatch(/^node scripts\/stage\.mjs --rebuild && /);
    const release = readFileSync(
      path.join(desktopDir, "../../.github/workflows/desktop-release.yml"),
      "utf8",
    );
    for (const line of release.split("\n").filter((l) => l.includes("scripts/stage.mjs")))
      expect(line).toContain("--rebuild");
  });
});
