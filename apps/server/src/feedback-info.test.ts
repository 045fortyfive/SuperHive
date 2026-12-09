import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { feedbackInfo, installKindFor } from "./feedback-info.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "hive-feedback-test-"));
  directories.push(root);
  return root;
}
const pkg = (file: string, version = "0.4.8") =>
  writeFileSync(file, JSON.stringify({ name: "superhive", version }));

describe("feedback build metadata", () => {
  it("exposes only the source package version, commit and distribution, not private package fields", async () => {
    const root = fixture();
    mkdirSync(path.join(root, "packages/superhive"), { recursive: true });
    writeFileSync(
      path.join(root, "packages/superhive/package.json"),
      JSON.stringify({ name: "superhive", version: "0.4.8", token: "secret", privatePath: root }),
    );
    expect(
      await feedbackInfo("abcdef0123456789", path.join(root, "apps/server/src"), false),
    ).toEqual({
      version: "0.4.8",
      commit: "abcdef0123456789",
      runMode: "source",
      install: "source",
    });
  });
  it("recognizes the bundled npm layout and omits unknown commits", async () => {
    const root = fixture();
    pkg(path.join(root, "package.json"));
    expect(await feedbackInfo(undefined, path.join(root, "dist/server"), false)).toEqual({
      version: "0.4.8",
      runMode: "npm",
      // 不在 node_modules 里：pnpm link 之类，当源码运行
      install: "source",
    });
    expect(await feedbackInfo("secret", path.join(root, "dist/server"), false)).not.toHaveProperty(
      "commit",
    );
  });
  it("does not guess from unrelated packages or missing metadata", async () => {
    const root = fixture();
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "another-app", version: "secret" }),
    );
    expect(await feedbackInfo(undefined, path.join(root, "dist/server"), false)).toBeUndefined();
  });
  it("says desktop when the desktop app launched this Server, whatever the package location", async () => {
    const root = fixture();
    mkdirSync(path.join(root, "superhive"));
    pkg(path.join(root, "superhive/package.json"));
    const directory = path.join(root, "superhive/dist/server");
    expect(await feedbackInfo(undefined, directory, true)).toMatchObject({
      runMode: "npm",
      install: "desktop",
    });
    expect(await feedbackInfo(undefined, directory, false)).toMatchObject({ install: "source" });
    // 入口没显式说时看环境变量（index.ts 删它之前读）
    const previous = process.env.HIVE_PUBLIC_URL_MANAGED;
    process.env.HIVE_PUBLIC_URL_MANAGED = "1";
    try {
      expect(await feedbackInfo(undefined, directory)).toMatchObject({ install: "desktop" });
    } finally {
      if (previous === undefined) delete process.env.HIVE_PUBLIC_URL_MANAGED;
      else process.env.HIVE_PUBLIC_URL_MANAGED = previous;
    }
  });
});

describe("installKindFor", () => {
  it("按包所在的位置认安装方式（同 update.ts 的 detectInstall）", () => {
    expect(installKindFor("/Users/rd/.npm/_npx/abc/node_modules/superhive")).toBe("npx");
    expect(installKindFor("/Users/rd/.bun/install/global/node_modules/superhive")).toBe("bun");
    expect(installKindFor("/Users/rd/Library/pnpm/global/5/node_modules/superhive")).toBe("pnpm");
    expect(installKindFor("/Users/rd/.config/yarn/global/node_modules/superhive")).toBe("yarn");
    expect(installKindFor("/opt/homebrew/lib/node_modules/superhive")).toBe("npm");
    expect(
      installKindFor("C:\\Users\\rd\\AppData\\Roaming\\npm\\node_modules\\superhive", "win32"),
    ).toBe("npm");
    expect(installKindFor("/Users/rd/Coding/SuperHive/packages/superhive")).toBe("source");
  });
});
