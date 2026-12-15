import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWhatsNew } from "./whats-new.js";

let dirs: string[] = [];
function userData(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "desktop-whats-new-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function store(dir: string, version: string) {
  return createWhatsNew({
    file: path.join(dir, "whats-new.json"),
    version,
    usedBefore: [path.join(dir, "window-state.json")],
  });
}

describe("桌面端自己更新了没有（更新后的「已更新到 x」卡片）", () => {
  it("第一次装：记下现在的版本，不出；以后版本变新了才出", () => {
    const dir = userData();
    expect(store(dir, "0.9.8").pending()).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(dir, "whats-new.json"), "utf8"))).toEqual({
      seen: "0.9.8",
    });
    expect(store(dir, "0.9.8").pending()).toBeUndefined();
    expect(store(dir, "0.9.9").pending()).toBe("0.9.9");
  });

  it("老用户从还没有这张卡片的版本升级上来（用过客户端、没记过）：出这一版", () => {
    const dir = userData();
    writeFileSync(path.join(dir, "window-state.json"), "{}");
    const whatsNew = store(dir, "0.9.8");
    expect(whatsNew.pending()).toBe("0.9.8");
    // 看过了：记下，之后不出
    expect(whatsNew.markSeen("0.9.8")).toBe(true);
    expect(whatsNew.pending()).toBeUndefined();
    expect(store(dir, "0.9.8").pending()).toBeUndefined();
  });

  it("降级不出；在旧版本上看过也不把记下的版本往回改", () => {
    const dir = userData();
    writeFileSync(path.join(dir, "whats-new.json"), JSON.stringify({ seen: "0.9.8" }));
    const downgraded = store(dir, "0.9.7");
    expect(downgraded.pending()).toBeUndefined();
    expect(downgraded.markSeen("0.9.7")).toBe(true);
    expect(store(dir, "0.9.8").pending()).toBeUndefined();
  });

  it("只认客户端现在的版本；网页传别的不记", () => {
    const dir = userData();
    writeFileSync(path.join(dir, "whats-new.json"), JSON.stringify({ seen: "0.9.7" }));
    const whatsNew = store(dir, "0.9.8");
    for (const value of ["0.9.9", "0.9.7", 1, null, { version: "0.9.8" }])
      expect(whatsNew.markSeen(value)).toBe(false);
    expect(whatsNew.pending()).toBe("0.9.8");
  });

  it("开发版这种不是版本号的不出", () => {
    const dir = userData();
    writeFileSync(path.join(dir, "window-state.json"), "{}");
    expect(store(dir, "dev").pending()).toBeUndefined();
  });
});
