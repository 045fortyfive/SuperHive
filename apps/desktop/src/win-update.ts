/**
 * Windows 应用内更新：桌面端自己下载，Electron 自带的 autoUpdater（Squirrel.Windows）只管装，不需要签名。
 *
 * 1. 从新版 Release 的下载目录拿 `RELEASES`，找到 `SuperHive-<版本>-full.nupkg` 那一行（sha1、大小）；
 * 2. 下载 nupkg：走底栏「网络代理」设好的专用 session（Squirrel 的 Update.exe 只认 IE / 系统代理，
 *    套不上手动代理），有进度、能取消；边下边核对 RELEASES 里的 sha1，GitHub 给了 sha256 也一起核对；
 *    断线、卡住（30 秒没数据）时用 Range 从已下的位置接着下，重试几次（间隔递增），见 update-download.ts；
 * 3. 把这一行写成本地目录里的 RELEASES，feed 设成这个目录交给 Squirrel：Update.exe 从本地复制、再核对一遍 sha1，
 *    解到 `%LOCALAPPDATA%\SuperHive\app-<新版本>`。这一步不能中断（停在一半会留下装了一半的 app-x.y.z，
 *    启动壳可能去打开它），所以界面上校验 / 安装中不给「取消」。
 * 4. 兜底：上面哪一步没走通（重试用完还是下不下来、连不上代理、本地目录装不上……），退回原来的做法——feed 设成 Release 的
 *    下载目录，Update.exe 自己联网下载（只认系统代理、没有进度、不能取消），界面和日志都写明改用了它，保证不比
 *    自己下载之前差。人点了「取消」、sha1 / sha256 / 大小对不上时不退回：前者是人不要了，后者 Squirrel 下到的
 *    也是同一个文件。
 * - 下好以后：点「重启以更新」调 quitAndInstall()；不点的话，下次从开始菜单 / 桌面快捷方式打开就是新版本
 *   （快捷方式指向 Squirrel 的启动壳，它总是运行最新的 app-x.y.z）。
 * - 不是用安装包装的（开发版、解压版，旁边没有 Update.exe）时不可用，退回打开下载页。
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { InstallPackage } from "./update-check.js";
import { updateExePath } from "./squirrel.js";
import {
  downloadText,
  downloadVerified,
  retryLogLine,
  type DownloadFetch,
  type DownloadOptions,
  type DownloadPolicy,
  type NetworkErrorClassifier,
} from "./update-download.js";
import { InstallError, type InstallBackend, type InstallFailure } from "./update-install.js";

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

/** 这几种失败不退回 Squirrel 联网下载：人不要了、文件对不上（Squirrel 下到的也是它）、本来就不能更新 */
const NO_FALLBACK: ReadonlySet<InstallFailure> = new Set([
  "canceled",
  "checksum",
  "no-package",
  "not-installed",
]);

/** 自己下载、本地安装没走通时要不要退回 Squirrel 联网下载 */
export function shouldFallBack(error: unknown): boolean {
  return !(error instanceof InstallError && NO_FALLBACK.has(error.reason));
}

/** 写进日志的错误：原因 + 一段说明（Squirrel 的报错会带一长串 stderr，截短） */
function describe(error: unknown): string {
  const reason = error instanceof InstallError ? error.reason : "unknown";
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
  const detail = message && message !== reason ? `: ${message}` : "";
  return `${reason}${detail}`.slice(0, 500);
}

/** 日志文件超过这么大就从头写，免得越攒越大 */
const MAX_LOG_BYTES = 512 * 1024;

/** 往更新日志里追加一行（带时间）；写不进去不影响更新 */
export function appendLogLine(file: string, line: string, now: Date = new Date()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      /* 还没有这个文件 */
    }
    const text = `${now.toISOString()} ${line}\n`;
    if (size > MAX_LOG_BYTES) writeFileSync(file, text);
    else appendFileSync(file, text);
  } catch {
    /* 日志写不进去也照样更新 */
  }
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
  /** 走了哪条路、为什么退回、断线重试，写进主进程日志和更新日志 */
  log?: (line: string) => void;
  /** 断线重试的间隔、空闲超时（测试里调短） */
  download?: DownloadPolicy;
  /**
   * 「重启以更新」、调 quitAndInstall 之前：标成「为了更新退出」（不问「退出后 Hive 会停止」）。
   * 直接在这里标，不靠 before-quit-for-update 事件和关窗口、before-quit 的先后顺序。
   * 返回的函数在 quitAndInstall 当场出错时调，把标记撤回
   */
  beforeRestart?: () => () => void;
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

  const log = options.log ?? (() => undefined);

  /**
   * 交给 Squirrel：feed 是本地目录时从本地复制，是 Release 的下载目录时它自己联网下载（只认系统代理）。
   * 它自己再核对一遍 sha1，解到 app-<版本>
   */
  const apply = (feed: string, source: "local" | "remote") => {
    const squirrel = updater();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        squirrel.removeListener("error", onError);
        squirrel.removeListener("update-not-available", onNotAvailable);
        squirrel.removeListener("update-downloaded", onDownloaded);
      };
      const onError = (error: unknown) => {
        cleanup();
        // 本地目录里的包装不上：多半是包本身的问题（网络这时已经不参与了）；联网下载出错多半是网络问题
        reject(
          new InstallError(
            source === "local" ? "bad-package" : "network",
            error instanceof Error ? error.message : String(error),
          ),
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
        squirrel.setFeedURL({ url: feed });
        squirrel.checkForUpdates();
      } catch (error) {
        cleanup();
        reject(new InstallError("unknown", String(error)));
      }
    });
  };

  /** 自己下载（走底栏代理、能取消、有进度），核对后让 Squirrel 从本地目录装 */
  const downloadAndApply = async (
    pkg: Extract<InstallPackage, { kind: "squirrel" }>,
    hooks: Parameters<InstallBackend["prepare"]>[1],
  ) => {
    const { signal } = hooks;
    const download = (file: string): DownloadOptions => ({
      ...options.download,
      signal,
      ...(options.classify ? { classify: options.classify } : {}),
      onRetry: (info) => {
        log(`Windows 更新：${retryLogLine(file, info)}`);
        hooks.retrying?.(info);
      },
    });
    // 每次一个新目录：取消后马上重新下载时，上一次的收尾不会删到这一次的文件
    const feedDir = path.join(options.workDir, `${pkg.version}-${randomUUID().slice(0, 8)}`);
    try {
      mkdirSync(feedDir, { recursive: true });
      const releases = await downloadText(
        options.fetch,
        pkg.releasesUrl,
        MAX_RELEASES_BYTES,
        download("RELEASES"),
      );
      const entry = findReleaseEntry(releases, pkg.nupkgName);
      // RELEASES 里找不到这个包（也可能是我们没认出它的写法）：交给兜底，Squirrel 自己读 RELEASES
      if (!entry) throw new InstallError("bad-package", "not in RELEASES");
      // RELEASES 里写的大小和 Release 上的对不上：传错了文件，Squirrel 下到的也是它，不退回
      if (entry.size !== pkg.size)
        throw new InstallError("checksum", "size mismatch with RELEASES");
      await downloadVerified(
        options.fetch,
        pkg.nupkgUrl,
        path.join(feedDir, entry.filename),
        { size: entry.size, sha1: entry.sha1, ...(pkg.sha256 ? { sha256: pkg.sha256 } : {}) },
        hooks.progress,
        download(entry.filename),
      );
      if (signal.aborted) throw new InstallError("canceled");
      // 只留这一个完整包：原来的 RELEASES 里要是还列着增量包，本地目录里没有，Squirrel 会装失败
      writeFileSync(
        path.join(feedDir, "RELEASES"),
        `${entry.sha1.toUpperCase()} ${entry.filename} ${entry.size}\n`,
      );
      hooks.verifying({ cancelable: false });
      await apply(feedDir, "local");
    } catch (error) {
      // 建目录、写 RELEASES 出错（磁盘满、没权限）也算没走通，交给兜底
      if (error instanceof InstallError) throw error;
      throw new InstallError("unknown", String(error));
    } finally {
      // 删不掉（文件还被占着）不能把「装好了」变成失败：下次启动 cleanup() 再删
      try {
        rmSync(feedDir, { recursive: true, force: true });
      } catch {
        /* 下次启动再删 */
      }
    }
  };

  return {
    unavailableReason: () => (installed() ? undefined : "not-installed"),

    async prepare(pkg: InstallPackage, hooks) {
      if (pkg.kind !== "squirrel") throw new InstallError("no-package");
      if (!installed()) throw new InstallError("not-installed");
      try {
        await downloadAndApply(pkg, hooks);
        log(`Windows 更新：自己下载的 ${pkg.nupkgName} 已从本地目录装好`);
        return;
      } catch (error) {
        // 人点了取消（哪怕是刚好在出错的同时）、文件对不上：照原样失败
        if (hooks.signal.aborted) throw new InstallError("canceled");
        if (!shouldFallBack(error)) throw error;
        log(
          `Windows 更新：自己下载 / 从本地目录装没走通（${describe(error)}），` +
            `改用系统自带的下载方式（Squirrel 从 ${pkg.feedUrl} 联网下载，只认系统代理）`,
        );
        hooks.fallback?.();
        try {
          await apply(pkg.feedUrl, "remote");
        } catch (fallbackError) {
          log(`Windows 更新：系统自带的下载方式也没成功（${describe(fallbackError)}）`);
          // 报自己下载那一次的原因：代理、网络问题按设置去改更有用；网页另外写明也试过系统自带的方式
          throw error;
        }
        log(`Windows 更新：已改用系统自带的下载方式装好 ${pkg.version}`);
      }
    },

    restartNow() {
      // 先启动 Update.exe --processStartAndWait（等本进程退出再打开新版本），再走正常的退出流程
      const undo = options.beforeRestart?.();
      try {
        updater().quitAndInstall();
      } catch (error) {
        undo?.();
        throw error;
      }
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
