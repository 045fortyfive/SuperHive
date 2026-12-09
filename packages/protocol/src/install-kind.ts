import { z } from "zod";

/**
 * 这份 superhive 是怎么装的。Server 按自己包所在的位置判断（规则同 packages/superhive/src/update.ts 的
 * detectInstall：npx 缓存、各包管理器的全局目录、npm 全局、源码运行），桌面端自带的 Server 由桌面端启动它时
 * 带的环境变量认出来。GET /api/meta 的 feedback 里带着它：客户端发现连着的 Server 比自己旧时，按安装方式
 * 给准确的升级命令——每个组件只有一个升级入口，客户端不替 Server 换文件，只把出口指清楚。
 */
export const installKindSchema = z.enum(["npm", "pnpm", "bun", "yarn", "npx", "source", "desktop"]);
export type InstallKind = z.infer<typeof installKindSchema>;

/**
 * 给人复制的命令行参数加引号（同 packages/superhive/src/service.ts 的 shellQuote，Bridge 不依赖 protocol，
 * 所以两边各一份）。不能用 JSON.stringify：Windows 路径的 \ 会被写成 \\，照抄进 PowerShell 就是错的路径
 */
export function shellQuote(value: string, platform?: NodeJS.Platform): string {
  // 网页里没有 process.platform：按路径样子认（C:\… 是 Windows 路径）
  const windows = platform ? platform === "win32" : /^[A-Za-z]:[\\/]/.test(value);
  if (windows) {
    return /^[\w@+=:,./\\-]+$/.test(value) ? value : `"${value.replace(/"/g, '""')}"`;
  }
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 把 Server 升到最新版的命令：在跑 Server 的那台电脑的终端里执行，沿用原来的启动配置换代重启
 * （本机 Agent 不下线）。npx 缓存不会自己更新，所以是 `npx superhive@latest restart`；全局安装的走 `hive update`；
 * 源码运行只能拉代码重新构建；桌面端自带的由桌面端自己管，老 Server 没说安装方式时都给不了
 */
export function serverUpgradeCommand(
  kind: InstallKind | undefined,
  options: { dataDir?: string | undefined; platform?: NodeJS.Platform } = {},
): string | undefined {
  const dataDir = options.dataDir?.trim()
    ? ` --data-dir ${shellQuote(options.dataDir.trim(), options.platform)}`
    : "";
  switch (kind) {
    case "npx":
      return `npx superhive@latest restart${dataDir}`;
    case "npm":
    case "pnpm":
    case "bun":
    case "yarn":
      return `hive update${dataDir}`;
    case "source":
      return "git pull && pnpm build";
    default:
      return undefined;
  }
}

/**
 * 客户端和 Server 的版本偏差（桌面端里网页两边都知道版本时才算）：
 * - server-behind：Server 比客户端旧——客户端升级完该把 Server 拉齐（换成自带的，或给升级命令）；
 * - client-behind：Server 比客户端新、客户端还报得出自己的版本——放行，提示重启客户端检查更新；
 * - client-unknown：桌面端在，但报不出版本，说明它比第一个会报版本的客户端还旧，也就一定比这个 Server 旧——
 *   挡：标红提示更新，不给它「换成自带 Server」这类要新版主进程才能做的事。
 * 任一边不知道版本（网页版、老 Server、版本号认不出）就是 none：不确定就不打扰
 */
export type VersionSkew =
  | { kind: "none" }
  | { kind: "server-behind"; server: string; client: string }
  | { kind: "client-behind"; server: string; client: string }
  | { kind: "client-unknown"; server: string };

/** 只认 x.y.z（可带预发布后缀）；认不出返回 undefined */
export function parseVersion(value: string | undefined): string | undefined {
  const match = /^v?(\d+(?:\.\d+){2,3})(?:-[\w.-]+)?$/.exec((value ?? "").trim());
  return match?.[1];
}

/** a 比 b 旧：负数；更新：正数；一样：0。任一边认不出返回 undefined */
export function compareVersionStrings(
  a: string | undefined,
  b: string | undefined,
): number | undefined {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return undefined;
  const parts = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10));
  const l = parts(left);
  const r = parts(right);
  for (let index = 0; index < Math.max(l.length, r.length); index += 1) {
    const diff = (l[index] ?? 0) - (r[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function versionSkew(options: {
  /** 在桌面端里（window.superhiveDesktop 在） */
  desktop: boolean;
  /** 桌面端自己的版本（app.getVersion()）；老版本桌面端报不出 */
  appVersion: string | undefined;
  /** Server 的版本（GET /api/meta 的 feedback.version） */
  serverVersion: string | undefined;
}): VersionSkew {
  const { desktop, appVersion, serverVersion } = options;
  if (!desktop || !parseVersion(serverVersion)) return { kind: "none" };
  if (!parseVersion(appVersion)) return { kind: "client-unknown", server: serverVersion! };
  const order = compareVersionStrings(serverVersion, appVersion);
  if (order === undefined || order === 0) return { kind: "none" };
  return order < 0
    ? { kind: "server-behind", server: serverVersion!, client: appVersion! }
    : { kind: "client-behind", server: serverVersion!, client: appVersion! };
}
