import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InstallPackage } from "./update-check.js";
import type { DownloadFetch } from "./update-download.js";
import { InstallError } from "./update-install.js";
import { createWindowsUpdater, findReleaseEntry, type SquirrelUpdater } from "./win-update.js";

const EXEC = "C:\\Users\\me\\AppData\\Local\\SuperHive\\app-0.4.7\\SuperHive.exe";
const UPDATE_EXE = "C:\\Users\\me\\AppData\\Local\\SuperHive\\Update.exe";
const FEED = "https://github.com/wangrongding/SuperHive/releases/download/v0.4.8";
const NUPKG = "SuperHive-0.4.8-full.nupkg";
const bytes = new TextEncoder().encode("fake nupkg bytes");
const sha1 = createHash("sha1").update(bytes).digest("hex");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const RELEASES = `\uFEFF${sha1.toUpperCase()} SuperHive-0.4.7-full.nupkg 100\r\n${sha1.toUpperCase()} ${NUPKG} ${bytes.length}\r\n${"0".repeat(40)} SuperHive-0.4.8-delta.nupkg 5\r\n`;

const squirrelPkg: InstallPackage = {
  kind: "squirrel",
  version: "0.4.8",
  feedUrl: FEED,
  releasesUrl: `${FEED}/RELEASES`,
  nupkgUrl: `${FEED}/${NUPKG}`,
  nupkgName: NUPKG,
  size: bytes.length,
  sha256,
};

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

class FakeUpdater extends EventEmitter implements SquirrelUpdater {
  setFeedURL = vi.fn();
  checkForUpdates = vi.fn();
  quitAndInstall = vi.fn();
}

function body(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

/** 假的下载：RELEASES 和 nupkg 各回各的；status 可以按地址改 */
function fakeFetch(
  files: Record<string, Uint8Array | string | number> = {
    [`${FEED}/RELEASES`]: RELEASES,
    [`${FEED}/${NUPKG}`]: bytes,
  },
) {
  const calls: string[] = [];
  const fetch: DownloadFetch = async (url) => {
    calls.push(url);
    const file = files[url];
    if (typeof file === "number")
      return {
        ok: false,
        status: file,
        headers: { get: () => null },
        body: body(new Uint8Array()),
      };
    if (file === undefined)
      return { ok: false, status: 404, headers: { get: () => null }, body: body(new Uint8Array()) };
    const data = typeof file === "string" ? new TextEncoder().encode(file) : file;
    return { ok: true, status: 200, headers: { get: () => null }, body: body(data) };
  };
  return { fetch, calls };
}

function setup(options: { installed?: boolean; fetch?: ReturnType<typeof fakeFetch> } = {}) {
  const updater = new FakeUpdater();
  const workDir = mkdtempSync(path.join(tmpdir(), "win-update-"));
  dirs.push(workDir);
  const exists = vi.fn((file: string) => (options.installed ?? true) && file === UPDATE_EXE);
  const net = options.fetch ?? fakeFetch();
  const backend = createWindowsUpdater({
    execPath: EXEC,
    updater: () => updater,
    exists,
    fetch: net.fetch,
    workDir,
  });
  const controller = new AbortController();
  const hooks = { progress: vi.fn(), verifying: vi.fn(), signal: controller.signal };
  return { updater, backend, hooks, exists, workDir, controller, net };
}

/** 等到 Squirrel 被叫起来（下载完成后） */
async function untilApplying(updater: FakeUpdater) {
  await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalled());
}

describe("findReleaseEntry", () => {
  it("在 RELEASES 里按文件名找那一行，认 BOM、CRLF、写成地址的文件名", () => {
    expect(findReleaseEntry(RELEASES, NUPKG)).toEqual({
      sha1,
      filename: NUPKG,
      size: bytes.length,
    });
    expect(
      findReleaseEntry(`${sha1} https://x.test/a/${NUPKG}?raw=1 12\n`, NUPKG.toLowerCase()),
    ).toEqual({ sha1, filename: NUPKG, size: 12 });
    expect(findReleaseEntry("garbage\n", NUPKG)).toBeUndefined();
  });
});

describe("createWindowsUpdater", () => {
  it("不是用安装包装的（旁边没有 Update.exe）时不可用", async () => {
    const { backend, hooks, updater, net } = setup({ installed: false });
    expect(backend.unavailableReason()).toBe("not-installed");
    await expect(backend.prepare(squirrelPkg, hooks)).rejects.toMatchObject({
      reason: "not-installed",
    });
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    expect(net.calls).toEqual([]);
  });

  it("自己下载 RELEASES 和 nupkg、核对 sha1 / sha256，再让 Squirrel 从本地目录装", async () => {
    const { backend, hooks, updater, workDir, net } = setup();
    expect(backend.unavailableReason()).toBeUndefined();
    const done = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    expect(net.calls).toEqual([`${FEED}/RELEASES`, `${FEED}/${NUPKG}`]);
    expect(hooks.progress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
    // Squirrel 在装时不能中断
    expect(hooks.verifying).toHaveBeenCalledWith({ cancelable: false });
    const feed = updater.setFeedURL.mock.calls[0]![0].url as string;
    expect(path.dirname(feed)).toBe(workDir);
    // 本地目录里只有这个完整包，RELEASES 只留它那一行
    expect(readdirSync(feed).sort()).toEqual([NUPKG, "RELEASES"].sort());
    expect(readFileSync(path.join(feed, "RELEASES"), "utf8")).toBe(
      `${sha1.toUpperCase()} ${NUPKG} ${bytes.length}\n`,
    );
    expect(readFileSync(path.join(feed, NUPKG))).toEqual(Buffer.from(bytes));
    updater.emit("update-available");
    updater.emit("update-downloaded", {}, "notes", "0.4.8");
    await expect(done).resolves.toBeUndefined();
    // 装完本地的下载就删掉；只剩那个兜底的 error 监听
    expect(existsSync(feed)).toBe(false);
    expect(updater.listenerCount("error")).toBe(1);
    expect(updater.listenerCount("update-downloaded")).toBe(0);
    expect(() => updater.emit("error", new Error("later"))).not.toThrow();
  });

  it("下载中取消：停下来、删掉下了一半的文件，不叫 Squirrel", async () => {
    const fetch: DownloadFetch = async (url, init) => {
      if (url.endsWith("/RELEASES"))
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: body(new TextEncoder().encode(RELEASES)),
        };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(bytes.subarray(0, 4));
            init.signal?.addEventListener("abort", () => stream.error(new Error("aborted")));
          },
        }),
      };
    };
    const { backend, hooks, updater, workDir, controller } = setup({
      fetch: { fetch, calls: [] },
    });
    hooks.progress.mockImplementation(() => controller.abort());
    await expect(backend.prepare(squirrelPkg, hooks)).rejects.toMatchObject({ reason: "canceled" });
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("RELEASES 里没有这个包、大小对不上、sha1 不对，都不交给 Squirrel", async () => {
    const missing = setup({
      fetch: fakeFetch({ [`${FEED}/RELEASES`]: `${sha1} Other-1.0.0-full.nupkg 3\n` }),
    });
    await expect(missing.backend.prepare(squirrelPkg, missing.hooks)).rejects.toMatchObject({
      reason: "bad-package",
    });
    const size = setup();
    await expect(
      size.backend.prepare({ ...squirrelPkg, size: bytes.length + 1 }, size.hooks),
    ).rejects.toMatchObject({ reason: "bad-package" });
    const corrupt = setup({
      fetch: fakeFetch({
        [`${FEED}/RELEASES`]: `${"1".repeat(40)} ${NUPKG} ${bytes.length}\n`,
        [`${FEED}/${NUPKG}`]: bytes,
      }),
    });
    await expect(corrupt.backend.prepare(squirrelPkg, corrupt.hooks)).rejects.toMatchObject({
      reason: "checksum",
    });
    for (const item of [missing, size, corrupt]) {
      expect(item.updater.setFeedURL).not.toHaveBeenCalled();
      expect(readdirSync(item.workDir)).toEqual([]);
    }
  });

  it("下载出错按网络问题，407 按代理问题", async () => {
    const offline = setup({ fetch: fakeFetch({ [`${FEED}/RELEASES`]: 503 }) });
    await expect(offline.backend.prepare(squirrelPkg, offline.hooks)).rejects.toMatchObject({
      reason: "network",
    });
    const proxy = setup({
      fetch: fakeFetch({ [`${FEED}/RELEASES`]: RELEASES, [`${FEED}/${NUPKG}`]: 407 }),
    });
    await expect(proxy.backend.prepare(squirrelPkg, proxy.hooks)).rejects.toMatchObject({
      reason: "proxy",
    });
  });

  it("Squirrel 装不上算更新包不对；RELEASES 里没有更新的包也是", async () => {
    const first = setup();
    const failing = first.backend.prepare(squirrelPkg, first.hooks);
    await untilApplying(first.updater);
    first.updater.emit("error", new Error("Checksum doesn't match"));
    await expect(failing).rejects.toBeInstanceOf(InstallError);
    await expect(failing).rejects.toMatchObject({ reason: "bad-package" });
    expect(readdirSync(first.workDir)).toEqual([]);

    const second = setup();
    const stale = second.backend.prepare(squirrelPkg, second.hooks);
    await untilApplying(second.updater);
    second.updater.emit("update-not-available");
    await expect(stale).rejects.toMatchObject({ reason: "bad-package" });
  });

  it("setFeedURL 抛错时按 unknown 失败，不会挂住", async () => {
    const { backend, hooks, updater } = setup();
    updater.setFeedURL.mockImplementation(() => {
      throw new Error("bad url");
    });
    await expect(backend.prepare(squirrelPkg, hooks)).rejects.toMatchObject({ reason: "unknown" });
    expect(updater.listenerCount("error")).toBe(1);
  });

  it("不是 Squirrel 的包不接", async () => {
    const { backend, hooks } = setup();
    await expect(
      backend.prepare({ kind: "mac-zip", version: "1.0.0", url: "x", size: 1, sha256: "a" }, hooks),
    ).rejects.toMatchObject({ reason: "no-package" });
  });

  it("重启以更新走 quitAndInstall；正常退出什么都不用做；启动时清掉上次没装完的下载", () => {
    const { backend, updater, workDir } = setup();
    backend.applyOnQuit();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    backend.restartNow();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    backend.cleanup?.();
    expect(existsSync(workDir)).toBe(false);
  });
});
