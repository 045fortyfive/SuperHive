import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { packageRootOfCli } from "./code-version.js";

/**
 * 内置的 Agent「Bee」（跑在随包的开源 pi 上）在 Server 这边要知道的事：数据目录、随包带的 pi 版本、
 * 这台电脑的 Node 能不能跑它，以及网页上「服务商」能选哪些。pi 本身只在 Agent 进程里加载
 * （packages/superhive/src/pi-runtime.ts），Server 不加载它，只读文件。对外（provider id、界面、文档）都叫 Bee。
 */

/** 和 packages/superhive/src/pi-runtime.ts 的 PI_MIN_NODE 一致（pi 1.8.0 的 engines） */
export const BEE_MIN_NODE = "22.19.0";

/**
 * Bee 的数据目录：~/.superhive/bee（HIVE_BEE_HOME 可改），与 packages/superhive/src/pi-runtime.ts 的 beeHome 一致。
 * 不读写用户自己装的 pi 的 ~/.pi
 */
export function beeHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const override = env.HIVE_BEE_HOME?.trim();
  return override ? path.resolve(override) : path.join(home, ".superhive", "bee");
}

/**
 * 改名前（内置 Agent 还叫 Pi 时）的数据目录 ~/.superhive/pi：新目录还没有时整个挪过来，key、模型和会话接着用。
 * 只管默认位置（设了 HIVE_BEE_HOME 的不动）；挪不动就算了，照新目录来。
 * 与 packages/superhive/src/pi-runtime.ts 的 adoptLegacyBeeHome 一致；Server 启动时调一次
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

/** 自定义 OpenAI 兼容地址在 models.json 里用的 provider 名 */
export const BEE_CUSTOM_PROVIDER = "custom";

/**
 * 网页「服务商」下拉里列的：常用、只要一个 API key 的服务商（id 是 pi 1.8.0 里内置 provider 的名字），
 * 加上自定义地址。settings.json 里写了别的 provider 时照样显示、能用，只是不在常用列表里
 */
export const BEE_PROVIDER_CHOICES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "moonshotai-cn", label: "Kimi · Moonshot（国内）" },
  { id: "moonshotai", label: "Kimi · Moonshot（海外）" },
  { id: "kimi-coding", label: "Kimi For Coding" },
  { id: "zai-coding-cn", label: "GLM · 智谱 Coding Plan（国内）" },
  { id: "zai", label: "GLM · Z.ai Coding Plan（海外）" },
  { id: "google", label: "Gemini" },
  { id: "xai", label: "xAI" },
  { id: "mistral", label: "Mistral" },
  { id: "groq", label: "Groq" },
  { id: "minimax-cn", label: "MiniMax（国内）" },
  { id: "minimax", label: "MiniMax（海外）" },
  { id: BEE_CUSTOM_PROVIDER, label: "自定义（OpenAI 兼容地址）" },
];

function versionAt(file: string): string | null {
  try {
    const version = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/**
 * 随这份 superhive 带的 pi 版本：发布包里是 dist/vendor/pi/package.json；从源码跑时（还没 build）
 * 用 packages/superhive 的开发依赖。找不到为 null（包装坏了）
 */
export function bundledPiVersion(packageRoot: string | undefined): string | null {
  if (!packageRoot) return null;
  return (
    versionAt(path.join(packageRoot, "dist", "vendor", "pi", "package.json")) ??
    versionAt(
      path.join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
    )
  );
}

export function compareNodeVersions(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .replace(/^v/, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export type BeeStatus = {
  /** 随包带的 pi 版本；null 表示包里缺了它 */
  version: string | null;
  /** 跑 Agent 的那个 Node 的版本；查不到为 null */
  node: string | null;
  /** Node 太旧跑不了 */
  nodeGap?: { required: string; current: string };
};

/**
 * 跑 Agent 用的命令（和本机 Agent 管家一样）：npm 版、源码运行时 command 是 node，args 里有 superhive 的 cli 入口；
 * 桌面端是桌面端程序本身加 --superhive-cli，包目录和「Node 就是 Server 这个」由 Server 补上（见 index.ts）
 */
export type BeeAgentCli = {
  command: string;
  args: string[];
  packageRoot?: string;
  sameNodeAsServer?: boolean;
};

export type NodeVersionProbe = (command: string) => Promise<string | null>;

const defaultNodeProbe: NodeVersionProbe = (command) =>
  new Promise((resolve) => {
    execFile(
      command,
      ["--version"],
      { timeout: 5_000, encoding: "utf8", windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout.trim().replace(/^v/, "") || null),
    );
  });

/**
 * 内置 Bee 能不能用：版本读随包的 pi 的文件，Node 版本看跑 Agent 的那个 node（npm 版可能被指定成别的 node，
 * 不一定是 Server 自己这个进程；桌面端两者是同一个 Electron）。结果缓存：这两样只会随 Hive 升级变化
 */
export class BeeStatusProbe {
  private cached: Promise<BeeStatus> | undefined;

  constructor(
    private readonly cli: BeeAgentCli | undefined,
    private readonly probeNode: NodeVersionProbe = defaultNodeProbe,
  ) {}

  status(): Promise<BeeStatus> {
    this.cached ??= this.compute();
    return this.cached;
  }

  private async compute(): Promise<BeeStatus> {
    const version = bundledPiVersion(
      this.cli ? (this.cli.packageRoot ?? packageRootOfCli(this.cli.args)) : undefined,
    );
    // 桌面端不拿程序本身跑 --version：那是再起一个桌面端程序，不是 node，问不到版本
    const node = !this.cli
      ? null
      : this.cli.sameNodeAsServer || this.cli.command === process.execPath
        ? process.versions.node
        : await this.probeNode(this.cli.command);
    const gap =
      node && compareNodeVersions(node, BEE_MIN_NODE) < 0
        ? { required: BEE_MIN_NODE, current: node }
        : undefined;
    return { version, node, ...(gap ? { nodeGap: gap } : {}) };
  }
}
