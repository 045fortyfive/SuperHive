import { existsSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentNonRetryableError } from "./responder.js";

/**
 * 内置的 Agent「Bee」跑在开源的 pi（@earendil-works/pi-coding-agent，MIT）上：对外（provider id、界面、文档、
 * 数据目录）都叫 Bee，只有直接对接 pi 的这几个文件（pi-runtime、pi-client、pi-models、scripts/vendor-pi.mjs）
 * 和随包的许可文件里写 pi。不装它的 npm 依赖树（130 个包、解包 168MB），
 * 只随包带 pi 官方预打包的 dist/bundle（官方 CLI 实际跑的就是它，SDK 入口和各家 provider 都在里面，按需分块）：
 * 构建时 scripts/vendor-pi.mjs 把它拷进 dist/vendor/pi；开发时（tsx 跑 src）从开发依赖里找同一份。
 * 版本锁在 package.json 的 devDependencies（精确版本），升级时连同 PI_VERSION 一起改。
 */
export const PI_VERSION = "1.8.0";
/** pi 1.8.0 的 engines（低于它加载 bundle 会报语法或缺 API 的错，不如先说清楚） */
export const PI_MIN_NODE = "22.19.0";

/** 类型只来自开发依赖；运行时加载的是随包带的 bundle，两者是同一个版本 */
export type PiSdk = typeof import("@earendil-works/pi-coding-agent");

/** 内置 Agent 改名前的 provider 名（pi）：旧的启动命令、库里和设置里留下的照样认成 bee */
export function canonicalProvider(value: string): string {
  return value === "pi" ? "bee" : value;
}

/** 包里缺了 pi 的 bundle（dist/vendor/pi）时的说明 */
export const BEE_MISSING =
  "这个 superhive 包里缺少内置的 Bee。重新安装 superhive，或从源码运行 pnpm build。";

/**
 * Bee 的数据目录：Hive 自己的 ~/.superhive/bee，不读写用户自己装的 pi（~/.pi）。里面是 pi 原生格式的
 * auth.json（各 provider 的 key）、models.json（自定义地址）、settings.json（默认 provider 和模型）和 sessions/。
 * HIVE_BEE_HOME 只给测试和隔离用。与 apps/server/src/bee-config.ts 的 beeHome 保持一致
 */
export function beeHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const override = env.HIVE_BEE_HOME?.trim();
  return override ? path.resolve(override) : path.join(home, ".superhive", "bee");
}

/**
 * 改名前（内置 Agent 还叫 Pi 时）的数据目录 ~/.superhive/pi：新目录还没有时整个挪过来，key、模型和会话接着用。
 * 只管默认位置（设了 HIVE_BEE_HOME 的不动）；挪不动（权限不够、另一个进程刚挪完）就算了，照新目录来。
 * 与 apps/server/src/bee-config.ts 的 adoptLegacyBeeHome 一致
 */
export function adoptLegacyBeeHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): void {
  if (env.HIVE_BEE_HOME?.trim()) return;
  const legacy = path.join(home, ".superhive", "pi");
  const target = path.join(home, ".superhive", "bee");
  if (existsSync(target) || !existsSync(legacy)) return;
  try {
    renameSync(legacy, target);
  } catch {
    // 挪不动就从新目录开始
  }
}

export function piPaths(dir = beeHome()) {
  return {
    dir,
    auth: path.join(dir, "auth.json"),
    models: path.join(dir, "models.json"),
    settings: path.join(dir, "settings.json"),
    sessions: path.join(dir, "sessions"),
  };
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < 3; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 当前 Node 能不能跑 Bee（pi 的 engines）；不能时给出原因（不重试：换 Node 之前怎么试都一样） */
export function piNodeProblem(version = process.versions.node): string | undefined {
  if (compareVersions(version, PI_MIN_NODE) >= 0) return undefined;
  return `内置的 Bee 需要 Node ${PI_MIN_NODE} 或更新，当前是 ${version}。升级 Node 后重启 Hive，或改用桌面版（自带新版 Node）。`;
}

/** 随包带的 bundle 入口：dist/vendor/pi/dist/bundle/index.js（本文件编译后在 dist/ 下） */
export function vendoredPiEntry(here = path.dirname(fileURLToPath(import.meta.url))): string {
  return path.join(here, "vendor", "pi", "dist", "bundle", "index.js");
}

/**
 * 开发时（src 下直接跑）用开发依赖里的同一份 bundle：按 Node 的查找规则从这里往上找 node_modules
 * （vitest 等环境里没有 import.meta.resolve，不靠它）
 */
function devPiEntry(here = path.dirname(fileURLToPath(import.meta.url))): string | undefined {
  for (let dir = here; ;) {
    const entry = path.join(
      dir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "index.js",
    );
    if (existsSync(entry)) return entry;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function piEntry(): string | undefined {
  const vendored = vendoredPiEntry();
  if (existsSync(vendored)) return vendored;
  return devPiEntry();
}

/** 随包带的 pi 的版本（读 bundle 旁边的 package.json）；找不到 bundle 时返回 undefined */
export function bundledPiVersion(entry = piEntry()): string | undefined {
  if (!entry) return undefined;
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(path.dirname(entry), "..", "..", "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

let loading: Promise<PiSdk> | undefined;

/**
 * 加载 pi 之前定好它自己读的两个环境变量（只在这个 Bridge 进程里，不改别处）：
 * - PI_CODING_AGENT_DIR 指到 Hive 的数据目录：SDK 里我们没显式传 agentDir 的地方也不会落回 ~/.pi/agent；
 * - PI_OFFLINE=1：不在启动时请求 pi.dev（查新版、刷新模型表）。模型表用随包锁定版本自带的那份，
 *   除了人选的模型服务商，Bee 不连别的第三方；人自己设了 PI_OFFLINE 时照它的。
 */
export function pinPiEnv(env: NodeJS.ProcessEnv = process.env, dir = beeHome(env)): void {
  env.PI_CODING_AGENT_DIR = dir;
  env.PI_OFFLINE ??= "1";
}

/**
 * 加载 pi 的 SDK。只在用到 Bee 时动态 import，别的运行时的 Agent 不会多占内存。
 * Node 太旧、包里缺 bundle 都按不能重试的错误报。
 */
export function loadPi(): Promise<PiSdk> {
  const problem = piNodeProblem();
  if (problem) return Promise.reject(new AgentNonRetryableError(problem));
  loading ??= (async () => {
    pinPiEnv();
    const entry = piEntry();
    if (!entry) throw new AgentNonRetryableError(BEE_MISSING);
    return (await import(pathToFileURL(entry).href)) as PiSdk;
  })();
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
}
