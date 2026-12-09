import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InstallKind } from "@superhive/protocol";

export async function feedbackInfo(
  commit?: string,
  directory = import.meta.dirname,
  env: NodeJS.ProcessEnv = process.env,
) {
  // 桌面端自带的 Server 由桌面端起（utilityProcess），包不在 node_modules 里，按路径会认成源码；
  // 桌面端起它时带着这个变量（apps/desktop/src/hive-server.ts 的 startServer）
  const desktop = env.HIVE_PUBLIC_URL_MANAGED === "1";
  const candidates = [
    { root: path.resolve(directory, "../../../packages/superhive"), runMode: "source" as const },
    { root: path.resolve(directory, "../.."), runMode: "npm" as const },
  ];
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(await readFile(path.join(candidate.root, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (pkg.name === "superhive" && typeof pkg.version === "string") {
        return {
          version: pkg.version,
          runMode: candidate.runMode,
          install: (desktop
            ? "desktop"
            : candidate.runMode === "source"
              ? "source"
              : installKindFor(candidate.root)) satisfies InstallKind,
          ...(commit && /^[\da-f]{7,64}$/i.test(commit) ? { commit } : {}),
        };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * npm 包布局下这份 superhive 是怎么装的（规则同 packages/superhive/src/update.ts 的 detectInstall，
 * 那边多算一个 npm 全局目录的 prefix；Server 不依赖 superhive 包，各留一份）：
 * npx 缓存、bun / pnpm / yarn 的全局目录；<prefix>/lib/node_modules/superhive（Windows 是
 * <prefix>/node_modules/superhive）是 npm 全局；别的位置当源码运行（pnpm link 之类）
 */
export function installKindFor(
  packageRoot: string,
  platform: NodeJS.Platform = process.platform,
): Exclude<InstallKind, "desktop"> {
  const p = packageRoot.replace(/\\/g, "/");
  const lower = p.toLowerCase();
  if (lower.includes("/_npx/")) return "npx";
  if (!lower.endsWith("/node_modules/superhive")) return "source";
  if (lower.includes("/.bun/install/global/")) return "bun";
  if (lower.includes("/pnpm/global/") || lower.includes("/.pnpm/")) return "pnpm";
  if (lower.includes("/yarn/global/")) return "yarn";
  const paths = platform === "win32" ? path.win32 : path.posix;
  const parent = paths.dirname(paths.dirname(packageRoot));
  if (platform === "win32") return "npm";
  return paths.basename(parent) === "lib" ? "npm" : "source";
}

/** 反馈诊断里 Server 所在电脑的环境：系统、架构、内核版本、Node 版本（不含主机名、用户名） */
export function hostDiagnostics() {
  return {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    node: process.version,
  };
}
