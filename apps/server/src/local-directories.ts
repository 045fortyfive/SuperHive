import { serverText } from "@superhive/protocol";
import { userFs } from "./user-fs.js";
import { homedir } from "node:os";
import path from "node:path";
import type { LocalDirectoryListing } from "@superhive/protocol";
import { HiveError } from "./database.js";

const { readdirSync, realpathSync, statSync } = userFs;
const { access } = userFs.promises;

/**
 * 本机目录浏览：浏览器的文件选择器拿不到真实路径（File System Access API 只给目录名），
 * 所以"点击选择工作目录"由本机 Server 列目录，前端只负责展示。
 * 仅对通过本机校验和房主凭证的请求开放（见 local-routes.ts）。
 */

/** 单次最多返回的子目录数量，避免 node_modules 这类巨大目录拖垮响应 */
const MAX_ENTRIES = 500;

/** 把 ~ 或 ~/foo 展开成绝对路径，方便手输 */
export function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homedir();
  // Windows 上也认 ~\
  if (/^~[\\/]/.test(trimmed)) return path.join(homedir(), trimmed.slice(2));
  return trimmed;
}

/**
 * 是不是桌面端的安装目录（或在它里面）。这种目录不能拿来当工作目录：
 * - Windows（Squirrel）：%LOCALAPPDATA%\SuperHive\app-<版本>，每次升级换一个新目录，旧的过一两个版本被删掉；
 * - Mac：*.app/Contents/...，应用包里的东西，升级时整个替换。
 * 只看路径形状，不看目录在不在：升级后旧版本目录已经没了也要认得出来。
 */
export function isDesktopInstallDirectory(target: string): boolean {
  const segments = target.split(/[\\/]+/).filter(Boolean);
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const next = segments[index + 1]!;
    if (/\.app$/i.test(segment) && next.toLowerCase() === "contents") return true;
    if (segment.toLowerCase() === "superhive" && /^app-\d/i.test(next)) return true;
  }
  return false;
}

/** 当不了默认工作目录的：文件系统根（Mac 上双击打开的 .app，cwd 就是 /）和桌面端安装目录 */
export function isUnfitWorkingDirectory(target: string): boolean {
  return path.parse(target).root === target || isDesktopInstallDirectory(target);
}

/**
 * 启动 Hive 服务时所在的目录：工作目录的默认值。
 * 开发模式下 pnpm 会把 cwd 设到 apps/server，由 index.ts 用 HIVE_LAUNCH_DIR 指回仓库根目录；
 * 桌面端把 HIVE_LAUNCH_DIR 设成主目录。万一还是落在根目录或安装目录（老桌面端、被别的程序拉起），退回主目录。
 */
export function launchDirectory(): string {
  const launch = realpathSyncSafe(process.env.HIVE_LAUNCH_DIR?.trim() || process.cwd());
  return isUnfitWorkingDirectory(launch) ? homeDirectory() : launch;
}

/** 主目录（解析软链后的真实路径） */
export function homeDirectory(): string {
  return realpathSyncSafe(homedir());
}

/**
 * Windows 盘根目录下那些系统自己用的文件夹（回收站、系统还原、安装残留……）：不是放项目的地方，列出来只会让人看不懂。
 * 需要时仍可在输入框里手输完整路径。
 */
const WINDOWS_SYSTEM_FOLDERS = new Set([
  "system volume information",
  "recovery",
  "config.msi",
  "documents and settings",
  "perflogs",
]);

export function isWindowsSystemFolder(name: string): boolean {
  return name.startsWith("$") || WINDOWS_SYSTEM_FOLDERS.has(name.toLowerCase());
}

/** 一个目录在不在（解析软链）；在就给真实路径 */
function existingDirectory(target: string): string | undefined {
  try {
    const resolved = realpathSync(target);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 选择器顶上的快捷位置：主目录下的桌面、文档、下载。Windows 上开了 OneDrive 备份时，
 * 桌面和文档在 OneDrive 文件夹里，主目录下的那个不在就去那里找：企业版叫「OneDrive - 公司名」，
 * 先用 OneDrive 自己设的环境变量（OneDriveCommercial、OneDriveConsumer、OneDrive），没有再试主目录下的 OneDrive。
 */
export function commonPlaces(
  home: string = homeDirectory(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<LocalDirectoryListing["places"]> {
  const oneDrive =
    platform === "win32"
      ? [
          ...new Set(
            [
              env.OneDriveCommercial,
              env.OneDriveConsumer,
              env.OneDrive,
              path.join(home, "OneDrive"),
            ]
              .map((value) => value?.trim())
              .filter((value): value is string => Boolean(value && path.isAbsolute(value))),
          ),
        ]
      : [];
  // 查的是本机真实的目录，用本机的分隔符拼；platform 只决定要不要再去 OneDrive 里找
  const find = (name: string) => {
    for (const base of [home, ...oneDrive]) {
      const found = existingDirectory(path.join(base, name));
      if (found) return found;
    }
    return undefined;
  };
  const places: NonNullable<LocalDirectoryListing["places"]> = {};
  const desktop = find("Desktop");
  const documents = find("Documents");
  const downloads = find("Downloads");
  if (desktop) places.desktop = desktop;
  if (documents) places.documents = documents;
  if (downloads) places.downloads = downloads;
  return places;
}

export function listDirectories(
  target?: string,
  platform: NodeJS.Platform = process.platform,
): LocalDirectoryListing {
  const launch = launchDirectory();
  const requested = target?.trim() ? expandHome(target) : launch;
  if (!path.isAbsolute(requested)) {
    throw new HiveError("LOCAL_DIRECTORY_INVALID", serverText("error.directory.absolute"));
  }
  let resolved: string;
  try {
    resolved = realpathSync(requested);
    if (!statSync(resolved).isDirectory()) {
      throw new HiveError(
        "LOCAL_DIRECTORY_INVALID",
        serverText("error.directory.notDirectory", { path: requested }),
      );
    }
  } catch (error) {
    if (error instanceof HiveError) throw error;
    throw new HiveError(
      "LOCAL_DIRECTORY_NOT_FOUND",
      serverText("error.directory.missing", { path: requested }),
    );
  }

  let entries: LocalDirectoryListing["entries"] = [];
  let truncated = false;
  try {
    // Windows 的系统文件夹只在盘的根目录（C:\、D:\）下面才是系统的；项目里叫 recovery、$build 的照常列出
    const driveRoot = platform === "win32" && path.dirname(resolved) === resolved;
    const children = readdirSync(resolved, { withFileTypes: true })
      // 隐藏目录（.git、.cache 等）和盘根下的系统文件夹不列出；需要时仍可手输完整路径
      .filter(
        (entry) =>
          !entry.name.startsWith(".") &&
          !(driveRoot && isWindowsSystemFolder(entry.name)) &&
          isDirectoryEntry(resolved, entry),
      )
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
    truncated = children.length > MAX_ENTRIES;
    entries = children
      .slice(0, MAX_ENTRIES)
      .map((name) => ({ name, path: path.join(resolved, name) }));
  } catch {
    // 没有读取权限：仍然返回当前目录本身，让调用方可以选中它或往上走
    truncated = false;
  }

  const parent = path.dirname(resolved);
  const home = homeDirectory();
  return {
    path: resolved,
    parent: parent === resolved ? null : parent,
    entries,
    truncated,
    defaults: { launch, home },
    places: commonPlaces(home, platform),
    // Windows 每个盘各有一个根（C:\、D:\），走到根以后还得能换盘：往上一级是「此电脑」
    ...(platform === "win32" && parent === resolved ? { drivesAbove: true } : {}),
  };
}

/** 查一个盘最多等多久：断开的网络映射盘可能卡很久，等不到的不列（点进去也会卡住 Server） */
const DRIVE_PROBE_MS = 1500;

/** 默认怎么查一个盘在不在：能访问就算在（没插盘的光驱、锁着的盘报错，不算） */
const probeDrive = (root: string): Promise<boolean> =>
  access(root).then(
    () => true,
    () => false,
  );

/**
 * 还没回来的查询，按查法和盘分开记：断开的网络盘一查就要卡几十秒，占着 libuv 线程池里的一个线程（默认只有 4 个）。
 * 同一个盘还在查时再进「此电脑」就复用那一次，不再排一个新的，免得连点几次就把线程池占满。
 */
const pendingProbes = new WeakMap<
  (root: string) => Promise<boolean>,
  Map<string, Promise<boolean>>
>();

function probeOnce(exists: (root: string) => Promise<boolean>, root: string): Promise<boolean> {
  const pending = pendingProbes.get(exists) ?? new Map<string, Promise<boolean>>();
  pendingProbes.set(exists, pending);
  const running = pending.get(root);
  if (running) return running;
  const probe = exists(root)
    .catch(() => false)
    .finally(() => pending.delete(root));
  pending.set(root, probe);
  return probe;
}

/**
 * Windows 的「此电脑」：列出这台电脑上能打开的盘（C:\、D:\…），从盘符根目录往上一级到这里。
 * 只列查得到的：没插光盘的光驱、断开又等不到的网络盘不列；需要时仍可在输入框里手输完整路径。
 * 别的系统只有一个根目录，直接列根目录。
 */
export async function listDrives(
  options: {
    platform?: NodeJS.Platform;
    exists?: (root: string) => Promise<boolean>;
    timeoutMs?: number;
  } = {},
): Promise<LocalDirectoryListing> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return listDirectories(path.parse(launchDirectory()).root, platform);
  const exists = options.exists ?? probeDrive;
  const timeoutMs = options.timeoutMs ?? DRIVE_PROBE_MS;
  const letters = Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index));
  const found = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      try {
        return (await Promise.race([probeOnce(exists, root), late])) ? root : undefined;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return {
    path: "",
    parent: null,
    entries: found
      .filter((root): root is string => root !== undefined)
      .map((root) => ({ name: root.slice(0, 2), path: root })),
    truncated: false,
    defaults: { launch: launchDirectory(), home: homeDirectory() },
    places: commonPlaces(homeDirectory(), platform),
    drives: true,
  };
}

function isDirectoryEntry(
  parent: string,
  entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean },
): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(path.join(parent, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

function realpathSyncSafe(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}
