import { existsSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentNonRetryableError } from "./responder.js";

/**
 * 内置的 Agent「Bee」跑在开源的 pi（@earendil-works/pi-coding-agent，MIT）上：对外（provider id、界面、文档、
 * 数据目录）都叫 Bee，只有直接对接 pi 的这几个文件（pi-runtime、pi-client、pi-models、pi-mcp、scripts/vendor-pi.mjs）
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
    /** 人自己配的 MCP（pi 原生的 mcpServers 格式，和 pi 的 <agentDir>/mcp.json 一样） */
    mcp: path.join(dir, "mcp.json"),
    /** pi 记下的 MCP 日志：每个服务连上没有、为什么连不上 */
    mcpLog: path.join(dir, "mcp.log"),
    /** pi 记下的项目信任决定（ProjectTrustStore） */
    trust: path.join(dir, "trust.json"),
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

type PiMcpLoadConfig = NonNullable<
  import("@earendil-works/pi-coding-agent").McpExtensionOptions["loadConfig"]
>;
/** pi 读出来的 MCP 配置（createMcpExtension 的 loadConfig 要返回的那种） */
export type PiMcpConfig = ReturnType<PiMcpLoadConfig>;
/** pi 问「信不信这个项目」时的一个选项：选了它就照 updates 记进 trust.json */
export type PiTrustOption = {
  label: string;
  trusted: boolean;
  updates: Array<{ path: string; decision: boolean | null }>;
};

/**
 * pi 没从 SDK 入口导出、只在随包 bundle 的公共分块里按原名导出的函数（Bee 要和 pi 自己的行为一模一样，不照抄）：
 * - loadMcpConfig：pi 读 mcp.json（用户级 <agentDir>/mcp.json、信任的项目的 .pi/mcp.json，校验、项目覆盖、
 *   autoEnableCodemode 都在里面）
 * - getProjectTrustOptions：pi 问「信不信这个项目」时给的选项（信任、信任上级目录、只信这一次、不信任……）
 * - runMcpCommand：pi 自己的 `pi mcp` 命令（设置页「检查连接」用它的 list --json，和 pi 判断连没连上一模一样）
 * 分块的文件名带哈希、每个版本都变：按入口 import 的分块（和它们里面按需 import() 的分块）逐个找导出了这个名字的那个，
 * 和入口共用同一个模块实例。
 * 版本锁在 PI_VERSION，pi-client.test.ts 核对都找得到；找不到的不给（调用方各有退路）
 */
export type PiInternals = {
  loadMcpConfig?: (options: {
    agentDir: string;
    cwd: string;
    projectTrusted: boolean;
  }) => PiMcpConfig;
  getProjectTrustOptions?: (
    cwd: string,
    options?: { includeSessionOnly?: boolean },
  ) => PiTrustOption[];
  runMcpCommand?: (
    args: string[],
    options: {
      agentDir: string;
      cwd: string;
      log?: (line: string) => void;
      error?: (line: string) => void;
    },
  ) => Promise<number>;
};

const INTERNAL_NAMES = ["loadMcpConfig", "getProjectTrustOptions", "runMcpCommand"] as const;
let internals: Promise<PiInternals> | undefined;

export function loadPiInternals(entry = piEntry()): Promise<PiInternals> {
  internals ??= (async () => {
    const found: Record<string, unknown> = {};
    if (!entry) return found;
    const dir = path.dirname(entry);
    let chunks: string[];
    try {
      chunks = [
        ...new Set(
          [...readFileSync(entry, "utf8").matchAll(/from\s*"\.\/(chunks\/[^"]+\.js)"/g)].map(
            (match) => match[1]!,
          ),
        ),
      ];
    } catch {
      return found;
    }
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      const missing = INTERNAL_NAMES.filter((name) => !(name in found));
      if (missing.length === 0) break;
      let source: string;
      try {
        source = readFileSync(path.join(dir, chunk), "utf8");
      } catch {
        continue;
      }
      // 按需加载的分块（import("./cli-xxx.js")，例如 pi mcp 命令）排在后面找
      for (const match of source.matchAll(/import\(\s*"\.\/([^"]+\.js)"\s*\)/g)) {
        const next = path.posix.join(path.posix.dirname(chunk), match[1]!);
        if (!chunks.includes(next)) chunks.push(next);
      }
      // 分块最后一行是 export{a,b as c,...}：只认按原名导出的
      const exported = source.match(/export\s*\{([^}]*)\}\s*;?\s*(?:\/\/[^\n]*)?\s*$/)?.[1];
      if (!exported) continue;
      const names = new Set(
        exported.split(",").map((item) =>
          item
            .trim()
            .split(/\s+as\s+/)
            .pop()!
            .trim(),
        ),
      );
      const wanted = missing.filter((name) => names.has(name));
      if (wanted.length === 0) continue;
      const module = (await import(pathToFileURL(path.join(dir, chunk)).href)) as Record<
        string,
        unknown
      >;
      for (const name of wanted) if (typeof module[name] === "function") found[name] = module[name];
    }
    return found as PiInternals;
  })();
  return internals;
}

let loading: Promise<PiSdk> | undefined;

/**
 * 加载 pi 之前把 PI_CODING_AGENT_DIR 指到 Hive 的数据目录（只在这个 Bridge 进程里，不改别处）：
 * SDK 里我们没显式传 agentDir 的地方（MCP 的凭据、扩展里的 getAgentDir()）也不会落回 ~/.pi/agent，
 * Bee 跑的命令里调 pi 自己的命令行（例如 pi mcp login）也找得到同一个目录。
 * 不设 PI_OFFLINE：和 pi 自己一样，缺的 pi 包会装、模型表会联网刷新；人自己设了就照人的
 */
export function pinPiEnv(env: NodeJS.ProcessEnv = process.env, dir = beeHome(env)): void {
  env.PI_CODING_AGENT_DIR = dir;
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
