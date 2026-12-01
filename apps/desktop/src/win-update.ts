/**
 * Windows 应用内更新：桌面端自己下载，Electron 自带的 autoUpdater（Squirrel.Windows）只管装，不需要签名。
 *
 * 1. 从新版 Release 的下载目录拿 `RELEASES`，找到 `SuperHive-<版本>-full.nupkg` 那一行（sha1、大小）；
 * 2. 下载 nupkg：走底栏「网络代理」设好的专用 session（Squirrel 的 Update.exe 只认 IE / 系统代理，
 *    套不上手动代理），有进度、能取消；边下边核对 RELEASES 里的 sha1，GitHub 给了 sha256 也一起核对；
 * 3. 把这一行写成本地目录里的 RELEASES，feed 设成这个目录交给 Squirrel：Update.exe 从本地复制、再核对一遍 sha1，
 *    解到 `%LOCALAPPDATA%\SuperHive\app-<新版本>`。这一步不能中断（停在一半会留下装了一半的 app-x.y.z，
 *    启动壳可能去打开它），所以界面上校验 / 安装中不给「取消」。
 * - 下好以后：点「重启以更新」调 quitAndInstall()；不点的话，下次从开始菜单 / 桌面快捷方式打开就是新版本
 *   （快捷方式指向 Squirrel 的启动壳，它总是运行最新的 app-x.y.z）。
 * - 不是用安装包装的（开发版、解压版，旁边没有 Update.exe）时不可用，退回打开下载页。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { InstallPackage } from "./update-check.js";
import { updateExePath } from "./squirrel.js";
import {
  downloadText,
  downloadVerified,
  type DownloadFetch,
  type NetworkErrorClassifier,
} from "./update-download.js";
import { InstallError, type InstallBackend } from "./update-install.js";

/** 用到的 Electron autoUpdater 的那一部分（测试里换成假的） */
export interface SquirrelUpdater {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "update-available" | "update-not-available" | "update-downloaded",
    listener: (...args: unknown[]) => void,
  ): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** RELEASES 最多这么大：一行一个包，正常只有几百字节 */
const MAX_RELEASES_BYTES = 64 * 1024;

export type ReleaseEntry = { sha1: string; filename: string; size: number };

/**
 * 解析 Squirrel 的 RELEASES（每行「sha1 文件名 大小」，可能带 BOM、CRLF），找到指定文件名那一行。
 * 文件名可能写成地址或带查询参数，只比最后一段
 */
export function findReleaseEntry(text: string, filename: string): ReleaseEntry | undefined {
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*([0-9a-fA-F]{40})\s+(\S+)\s+(\d+)\s*$/.exec(raw);
    if (!match) continue;
    const name = match[2]!.split(/[?#]/)[0]!.split(/[\\/]/).pop();
    if (name?.toLowerCase() !== filename.toLowerCase()) continue;
    return { sha1: match[1]!.toLowerCase(), filename: name, size: Number(match[3]) };
  }
  return undefined;
}

export type WindowsUpdaterOptions = {
  execPath: string;
  updater: () => SquirrelUpdater;
  /** 下载用的请求（按底栏代理设好的 session） */
  fetch: DownloadFetch;
  classify?: NetworkErrorClassifier;
  /** 下载的临时目录（Electron 用户目录下）；装完、取消、失败都删掉 */
  workDir: string;
  exists?: (file: string) => boolean;
};

export function createWindowsUpdater(options: WindowsUpdaterOptions): InstallBackend {
  const exists = options.exists ?? existsSync;
  const installed = () => exists(updateExePath(options.execPath));
  let guarded = false;
  const updater = () => {
    const value = options.updater();
    // EventEmitter 的 error 事件没人听会直接抛出、弄崩主进程；下载流程外的错误只是忽略
    if (!guarded) {
      guarded = true;
      value.on("error", () => undefined);
    }
    return value;
  };

  /** 让 Squirrel 从本地目录装：它自己再核对一遍 sha1，解到 app-<版本> */
  const apply = (feedDir: string) => {
    const squirrel = updater();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        squirrel.removeListener("error", onError);
        squirrel.removeListener("update-not-available", onNotAvailable);
        squirrel.removeListener("update-downloaded", onDownloaded);
      };
      const onError = (error: unknown) => {
        cleanup();
        // 本地目录里的包装不上：多半是包本身的问题（网络这时已经不参与了）
        reject(
          new InstallError("bad-package", error instanceof Error ? error.message : String(error)),
        );
      };
      // RELEASES 里没有比当前新的包：Release 传错了文件
      const onNotAvailable = () => {
        cleanup();
        reject(new InstallError("bad-package", "update-not-available"));
      };
      const onDownloaded = () => {
        cleanup();
        resolve();
      };
      squirrel.on("error", onError);
      squirrel.on("update-not-available", onNotAvailable);
      squirrel.on("update-downloaded", onDownloaded);
      try {
        squirrel.setFeedURL({ url: feedDir });
        squirrel.checkForUpdates();
      } catch (error) {
        cleanup();
        reject(new InstallError("unknown", String(error)));
      }
    });
  };

  return {
    unavailableReason: () => (installed() ? undefined : "not-installed"),

    async prepare(pkg: InstallPackage, hooks) {
      if (pkg.kind !== "squirrel") throw new InstallError("no-package");
      if (!installed()) throw new InstallError("not-installed");
      const { signal } = hooks;
      // 每次一个新目录：取消后马上重新下载时，上一次的收尾不会删到这一次的文件
      const feedDir = path.join(options.workDir, `${pkg.version}-${randomUUID().slice(0, 8)}`);
      mkdirSync(feedDir, { recursive: true });
      try {
        const releases = await downloadText(
          options.fetch,
          pkg.releasesUrl,
          MAX_RELEASES_BYTES,
          signal,
          options.classify,
        );
        const entry = findReleaseEntry(releases, pkg.nupkgName);
        // RELEASES 里没有这个包，或者写的大小和 Release 上的对不上：传错了文件
        if (!entry || entry.size !== pkg.size) {
          throw new InstallError("bad-package", entry ? "size mismatch" : "not in RELEASES");
        }
        await downloadVerified(
          options.fetch,
          pkg.nupkgUrl,
          path.join(feedDir, entry.filename),
          { size: entry.size, sha1: entry.sha1, ...(pkg.sha256 ? { sha256: pkg.sha256 } : {}) },
          hooks.progress,
          signal,
          options.classify,
        );
        if (signal.aborted) throw new InstallError("canceled");
        // 只留这一个完整包：原来的 RELEASES 里要是还列着增量包，本地目录里没有，Squirrel 会装失败
        writeFileSync(
          path.join(feedDir, "RELEASES"),
          `${entry.sha1.toUpperCase()} ${entry.filename} ${entry.size}\n`,
        );
        hooks.verifying({ cancelable: false });
        await apply(feedDir);
      } finally {
        rmSync(feedDir, { recursive: true, force: true });
      }
    },

    restartNow() {
      // 先启动 Update.exe --processStartAndWait（等本进程退出再打开新版本），再走正常的退出流程
      updater().quitAndInstall();
    },

    applyOnQuit() {
      // 不用做什么：下次打开时 Squirrel 的启动壳直接运行最新的 app-x.y.z
    },

    cleanup() {
      // 上次没装完（退出了、崩了）留下的下载
      rmSync(options.workDir, { recursive: true, force: true });
    },
  };
}
