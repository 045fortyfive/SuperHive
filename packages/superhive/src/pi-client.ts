import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ExtensionFactory,
  McpTransportFactory,
  ModelRuntime,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { isInside } from "./acp-responder.js";
import { classifyText } from "./failure.js";
import { hiveMcpHeaders, hiveMcpUrl, type HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentUsage, TraceStep } from "./hive-protocol.js";
import { beeHome, loadPi, piPaths, type PiSdk } from "./pi-runtime.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  classifiedFailure,
  type AgentAccessMode,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";
import { claudeToolSummary, ThinkingTrace } from "./trace.js";
import { UsageAccumulator } from "./usage.js";

type PiModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
type ThinkingLevel = AgentSession["thinkingLevel"];

/** pi 的思考档位（由低到高），与 @superhive/protocol 的 RUNTIME_REASONING_EFFORTS.bee 一致 */
export const PI_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 只读档开的 pi 内置工具（都只读：read 读文件和图片，grep / find / ls 搜索、列目录） */
export const PI_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
/** 工作区、完全访问档再加上改文件和跑命令 */
export const PI_WRITE_TOOLS = ["edit", "write", "bash"] as const;

export function piToolNames(access: AgentAccessMode): string[] {
  return access === "read-only" ? [...PI_READ_TOOLS] : [...PI_READ_TOOLS, ...PI_WRITE_TOOLS];
}

const HIVE_TOOL_PREFIX = "mcp__hive__";

/**
 * 一个模型能选的思考档位（照抄 pi 1.8.0 的 getSupportedThinkingLevels：不推理的只有 off；
 * thinkingLevelMap 里标了 null 的不能选；xhigh、max 要模型明确映射了才有）
 */
export function piModelEfforts(model: {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<string, unknown>>;
}): string[] {
  if (!model.reasoning) return ["off"];
  return PI_EFFORTS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

/** 模型写法 provider/model-id（和 pi 的 --model 一样）；只有 id 时用配置的默认 provider */
export function parsePiModelRef(
  value: string,
  defaultProvider?: string,
): { provider: string; id: string } | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0) return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
  return defaultProvider ? { provider: defaultProvider, id: trimmed } : undefined;
}

export type PiToolDecision = "allow" | "deny" | "ask";

/**
 * models.json 里自定义地址上没登记过的模型：按 pi 对 models.json 条目的默认值配一个
 * （OpenAI 兼容接口、只收文字、不推理、128K 上下文、最多输出 16384），网关上有这个模型就能跑
 */
export function customPiModel(
  provider: string,
  id: string,
  baseUrl: string,
  api: unknown,
): PiModel {
  return {
    id,
    name: id,
    api: typeof api === "string" && api ? api : "openai-completions",
    provider,
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 16_384,
  } as PiModel;
}

/** 工具调用涉及的文件路径（edit / write 的 path） */
function toolPaths(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  return ["path", "file_path", "filePath"]
    .map((key) => record[key])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

/** 测试里换掉主目录和平台用；平时就是这台电脑的（pi 自己用 os.homedir() 和 process.platform） */
export interface PiPathContext {
  home?: string;
  platform?: NodeJS.Platform;
}

// ↓ 照抄 pi 1.8.0 的 dist/utils/paths.js（UNICODE_SPACES、normalizeWindowsShellPath、normalizePath）
//   和 dist/core/tools/path-utils.js（resolveToCwd）。SDK 和随包的 bundle 都没导出它们，只能照抄；
//   升级 pi 时要核对：pi-client.test.ts 拿开发依赖里 pi 自己的 resolveToCwd 对拍，规则变了测试会挂。

const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Git Bash、MSYS、Cygwin、WSL 写法的盘符路径（/c/x、/mnt/c/x、/cygdrive/c/x）换成 C:\x，只在 Windows 上 */
function piWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\"))
    return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

function piNormalizePath(
  input: string,
  options: { toolPath: boolean },
  { home, platform }: Required<PiPathContext>,
): string {
  let normalized = input;
  if (options.toolPath) {
    normalized = normalized.replace(PI_UNICODE_SPACES, " ");
    if (normalized.startsWith("@")) normalized = normalized.slice(1);
  }
  if (platform === "win32") normalized = piWindowsShellPath(normalized);
  if (normalized === "~") return home;
  if (normalized.startsWith("~/") || (platform === "win32" && normalized.startsWith("~\\")))
    return path.join(home, normalized.slice(2));
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

/**
 * pi 的 edit / write 实际写哪个文件（pi 的 resolveToCwd）：Unicode 空格换成普通空格、去掉开头的 @、
 * Windows 上换掉 Git Bash 式的盘符路径、展开 ~ 和 ~/（Windows 还有 ~\）、file:// 网址转成路径，
 * 再按工作目录解析成绝对路径（.. 按字面折叠，和 pi 交给 fs 的一样）。不先这样规范化，
 * "~/.zshrc"、"@/etc/hosts"、"file:///etc/hosts" 按字面看都像工作目录里的相对路径。
 * 解析不了的（不合法的 file:// 网址等，pi 自己也会报错）返回 undefined
 */
export function piToolTargetPath(
  filePath: string,
  cwd: string,
  context: PiPathContext = {},
): string | undefined {
  const resolved = {
    home: context.home ?? homedir(),
    platform: context.platform ?? process.platform,
  };
  try {
    const normalized = piNormalizePath(filePath, { toolPath: true }, resolved);
    if (path.isAbsolute(normalized)) return path.resolve(normalized);
    return path.resolve(piNormalizePath(cwd, { toolPath: false }, resolved), normalized);
  } catch {
    return undefined;
  }
}
// ↑ 照抄 pi 1.8.0 到此为止

/**
 * 按 --access 档位裁决 pi 的一次工具调用（pi 不做任何审批，权限全靠这里，见 pi 的 docs/security.md）：
 * - Hive 自己的 MCP 工具（mcp__hive__*）各档都放行
 * - read-only：只放行 read、grep、find、ls
 * - workspace：读、搜、bash 放行；edit / write 先按 pi 自己的规则算出实际要写的文件（piToolTargetPath），
 *   再按真实路径（解开软链）落在工作目录里才放行，落在外面或算不出来交给人批（ask）。
 *   bash 和其它运行时一样没有操作系统级的目录隔离
 * - full：全部放行
 */
export function decidePiToolCall(
  access: AgentAccessMode,
  cwd: string,
  toolName: string,
  input: unknown,
  context: PiPathContext = {},
): PiToolDecision {
  if (access === "full" || toolName.startsWith(HIVE_TOOL_PREFIX)) return "allow";
  if ((PI_READ_TOOLS as readonly string[]).includes(toolName)) return "allow";
  if (access === "read-only") return "deny";
  if (toolName === "bash") return "allow";
  if (toolName === "edit" || toolName === "write") {
    const paths = toolPaths(input);
    const inside = (target: string) => {
      const real = piToolTargetPath(target, cwd, context);
      return real !== undefined && isInside(cwd, real);
    };
    return paths.length > 0 && paths.every(inside) ? "allow" : "ask";
  }
  // 内置之外的工具（目前只有 Hive MCP，上面已放行）：工作区档照其它 ACP 运行时的做法放行
  return "allow";
}

function denyReason(access: AgentAccessMode, cwd: string, asked: boolean): string {
  if (access === "read-only")
    return "SuperHive 只读权限：只能读文件和搜索，不能改文件、跑命令。需要的话在回复里说明，请人调高这个 Agent 的权限";
  return asked
    ? `超出 SuperHive 工作区权限（只能改 ${cwd} 里的文件），人没有批准这次操作`
    : `超出 SuperHive 工作区权限：只能改 ${cwd} 里的文件`;
}

function truncate(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function toolCategory(name: string): NonNullable<TraceStep["tool"]> {
  if (name.startsWith(HIVE_TOOL_PREFIX)) return "collaboration";
  if (name === "read") return "read";
  if (name === "grep" || name === "find" || name === "ls") return "search";
  if (name === "edit" || name === "write") return "write";
  if (name === "bash") return "command";
  return "other";
}

function toolProgress(name: string, summary: string): string | undefined {
  const brief = truncate(summary, 80);
  switch (toolCategory(name)) {
    case "command":
      return `执行命令：${brief}`;
    case "write":
      return `修改文件：${brief}`;
    case "read":
      return `读取：${brief}`;
    case "search":
      return `搜索：${brief}`;
    case "collaboration":
      return undefined;
    default:
      return `调用工具：${name}`;
  }
}

/** pi 的会话目录：和 pi 自己的默认规则一样按工作目录分（agentDir/sessions/--<cwd>--/），终端里的 pi 也认 */
export function piSessionDir(sessionsRoot: string, cwd: string): string {
  const resolved = path.resolve(cwd);
  return path.join(sessionsRoot, `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

/** ~/.superhive/bee/settings.json（pi 的原生格式）；读不了按空设置 */
export function readPiSettings(file: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * 配置的默认模型：settings.json 的 defaultProvider + defaultModel（和 pi 自己一样，defaultModel 只是模型 id，
 * OpenRouter 这类 id 里本身带斜杠，所以有 defaultProvider 时总是拼上它）
 */
export function piConfiguredModel(settings: Record<string, unknown>): string | undefined {
  const provider =
    typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel.trim() : "";
  if (!model) return undefined;
  return provider ? `${provider}/${model}` : model;
}

/**
 * pi 1.8.0 默认系统提示的开头（preamble）说自己是「running inside pi」，后面还有一节 <docs> 指向 pi 自己的
 * README、docs/、examples/（随包只带 dist/bundle，这些文件都不在），对外这个 Agent 叫 Bee：
 * 开头换成 Bee 的自我介绍、去掉那一节，工具、规则、技能、项目上下文这些 pi 自带的说明原样保留。
 * 再接一句身份说明（pi 升级后开头的措辞变了、没换上时也管用），最后是 Hive 的规则。
 */
const PI_PREAMBLE = "You are a coding assistant running inside pi, a coding agent harness.";
export const BEE_PREAMBLE = "You are Bee, the coding agent built into SuperHive (Hive).";
const PI_DOCS_SECTION = /\n*<docs>\nPi documentation[\s\S]*?\n<\/docs>/;
export const BEE_IDENTITY =
  "Your name is Bee, the agent built into SuperHive (Hive). When someone asks who or what you are, introduce yourself as Bee, SuperHive's built-in agent; don't call yourself pi.";

export function beeSystemPrompt(piPrompt: string, instructions: string): string {
  const prompt = (
    piPrompt.startsWith(PI_PREAMBLE)
      ? `${BEE_PREAMBLE}${piPrompt.slice(PI_PREAMBLE.length)}`
      : piPrompt
  ).replace(PI_DOCS_SECTION, "");
  return [prompt, BEE_IDENTITY, instructions].filter(Boolean).join("\n\n");
}

export type PiResponderOptions = {
  cwd: string;
  hive: HiveMcpConnection;
  access: AgentAccessMode;
  /** 启动时指定的模型（provider/model-id）；每轮的 input.model 优先 */
  model?: string;
  /** Bee 的数据目录，默认 ~/.superhive/bee */
  home?: string;
  log?: (line: string) => void;
};

export type PiResponderDependencies = {
  loadPi?: () => Promise<PiSdk>;
  /** 建好 ModelRuntime 之后调用（测试在这里注册 faux provider） */
  prepareRuntime?: (runtime: ModelRuntime) => void | Promise<void>;
  /** Hive MCP 的传输（测试注入）；默认按地址走 streamable HTTP */
  mcpTransport?: McpTransportFactory;
  /** 第一轮等 Hive MCP 连上最多多久（毫秒），默认 10 秒 */
  mcpStartupWaitMs?: number;
};

type ActiveTurn = {
  input: AgentReplyInput;
  usage: UsageAccumulator;
  cost: number;
  cancelled: boolean;
  /** 这一轮执行过有副作用的工具（失败时决定能不能自动重来） */
  executed: boolean;
  compacted: boolean;
  thinking: ThinkingTrace;
  thinkingStep: string | undefined;
  tools: Map<string, TraceStep>;
  firstOutputAt?: number;
  startedAt: number;
};

/**
 * 内置的 Bee：在 Bridge 进程里用 pi 的 SDK 跑（每个本机 Agent 本来就是单独一个 hive run 进程）。
 * - 数据都在 ~/.superhive/bee（pi 原生格式），不读写 ~/.pi；不加载用户和项目的 pi 扩展、项目的 .pi/mcp.json
 *   （扩展会在这个进程里执行任意代码），AGENTS.md / CLAUDE.md 这类上下文文件照常读
 * - 系统提示每轮经 before_agent_start 改成 Bee 的自我介绍（beeSystemPrompt），Hive 的规则接在后面，不写进消息历史
 * - Hive MCP 用 pi 自带的 MCP 扩展连（工具直接给模型，名字 mcp__hive__*）
 * - 权限：tool_call 钩子按档位裁决（decidePiToolCall），工作区档越界改动交人批
 * - 会话按 pi 的 JSONL 存，threadId 是 pi 的会话 ID，重启后按 ID 找回文件接着聊
 */
export class PiResponder implements AgentResponder {
  private sdk: PiSdk | undefined;
  private runtime: ModelRuntime | undefined;
  private runtimeFingerprint: string | undefined;
  private session: AgentSession | undefined;
  private turn: ActiveTurn | undefined;
  private instructions = "";
  private hiveToolsReported = false;
  private readonly home: string;
  private readonly log: (line: string) => void;

  constructor(
    private readonly options: PiResponderOptions,
    private readonly dependencies: PiResponderDependencies = {},
  ) {
    this.home = options.home ?? beeHome();
    this.log = options.log ?? ((line) => console.log(line));
  }

  private paths() {
    return piPaths(this.home);
  }

  /** auth.json、models.json、settings.json 的修改时间和大小：网页上改了 key、地址或默认模型就会变 */
  private configFingerprint(): string {
    const { auth, models, settings } = this.paths();
    return [auth, models, settings]
      .map((file) => {
        try {
          const stat = statSync(file);
          return `${stat.mtimeMs}:${stat.size}`;
        } catch {
          return "-";
        }
      })
      .join("|");
  }

  /**
   * pi 的 ModelRuntime 建好后不再读 auth.json、models.json：配置文件变了就新建一个，并放掉当前会话，
   * 下一轮按 threadId 从会话文件接着聊（和 Claude 按凭据指纹换进程一样，改 key 不用重启 Agent）
   */
  private async ensureRuntime(): Promise<{ sdk: PiSdk; runtime: ModelRuntime }> {
    const fingerprint = this.configFingerprint();
    if (this.sdk && this.runtime && this.runtimeFingerprint === fingerprint)
      return { sdk: this.sdk, runtime: this.runtime };
    const sdk = this.sdk ?? (await (this.dependencies.loadPi ?? loadPi)());
    const paths = this.paths();
    const runtime = await sdk.ModelRuntime.create({
      authPath: paths.auth,
      modelsPath: paths.models,
    });
    await this.dependencies.prepareRuntime?.(runtime);
    if (this.runtime && this.session) {
      this.session.dispose();
      this.session = undefined;
    }
    this.sdk = sdk;
    this.runtime = runtime;
    this.runtimeFingerprint = fingerprint;
    return { sdk, runtime };
  }

  /** 这一轮用的模型：input.model > 启动时的 --model > settings.json 的默认模型 */
  private resolveModel(runtime: ModelRuntime, requested: string | undefined): PiModel {
    const settings = readPiSettings(this.paths().settings);
    const defaultProvider =
      typeof settings.defaultProvider === "string" ? settings.defaultProvider : undefined;
    const value = requested ?? this.options.model ?? piConfiguredModel(settings);
    if (!value)
      throw new AgentNonRetryableError(
        "Bee 还没有选模型：到 设置 → Agent 运行时 → Bee 选好服务商、填好 API key 并选一个模型。",
      );
    const ref = parsePiModelRef(value, defaultProvider);
    if (!ref)
      throw new AgentNonRetryableError(
        `Bee 的模型「${value}」要写成 服务商/模型（例如 anthropic/claude-sonnet-4-6）。`,
      );
    const found = runtime.getModel(ref.provider, ref.id);
    if (found) return found;
    // 自定义地址（models.json 里的 provider）上没登记的模型：照这个 provider 已有的模型换个 id 用，
    // 网关有这个模型就能跑；内置 provider 不这样猜，免得拼错名字时报一堆看不懂的错
    const template = runtime.getModels(ref.provider)[0];
    const custom = (
      readPiSettings(this.paths().models).providers as
        Record<string, { models?: unknown; baseUrl?: unknown; api?: unknown }> | undefined
    )?.[ref.provider];
    if (template && Array.isArray(custom?.models)) {
      return { ...template, id: ref.id, name: ref.id };
    }
    // 自定义地址还一个模型都没登记：按 models.json 的默认值（OpenAI 兼容、128K 上下文）现配一个
    if (
      custom &&
      typeof custom.baseUrl === "string" &&
      custom.baseUrl &&
      runtime.getProvider(ref.provider)
    ) {
      return customPiModel(ref.provider, ref.id, custom.baseUrl, custom.api);
    }
    if (!runtime.getProvider(ref.provider) && !template)
      throw new AgentNonRetryableError(
        `Bee 不认识服务商「${ref.provider}」：到 设置 → Agent 运行时 → Bee 里重新选服务商。`,
      );
    throw new AgentNonRetryableError(
      `Bee 的服务商「${ref.provider}」里没有模型「${ref.id}」：换一个模型，或在 设置 → Agent 运行时 → Bee 里刷新模型列表。`,
    );
  }

  private hiveExtension(): ExtensionFactory {
    return (pi: ExtensionAPI) => {
      // 项目里的 .pi 扩展、技能、MCP 配置一律不加载（扩展会在 Bridge 进程里执行任意代码）
      pi.on("project_trust", () => ({ trusted: "no" as const }));
      // 自我介绍换成 Bee，Hive 的规则接在后面：每轮都用最新的一份，不进消息历史
      pi.on("before_agent_start", (event) => ({
        systemPrompt: beeSystemPrompt(event.systemPrompt, this.instructions),
      }));
      pi.on("tool_call", (event) => this.decideToolCall(event));
    };
  }

  private async decideToolCall(
    event: ToolCallEvent,
  ): Promise<{ block: true; reason: string } | undefined> {
    const { access, cwd } = this.options;
    const decision = decidePiToolCall(access, cwd, event.toolName, event.input);
    if (decision === "allow") return undefined;
    const turn = this.turn;
    const summary = truncate(claudeToolSummary(event.toolName, event.input), 300);
    const ask =
      decision === "ask" && turn && !turn.cancelled ? turn.input.requestApproval : undefined;
    if (!ask) {
      this.log(`[hive] Bee 请求的操作超出 --access ${access}，已拒绝：${truncate(summary, 120)}`);
      return { block: true, reason: denyReason(access, cwd, false) };
    }
    // 批准单上写 pi 实际要写的位置（"~/.zshrc" 写成主目录下的完整路径），算不出来的照原样
    const paths = toolPaths(event.input).map((target) => piToolTargetPath(target, cwd) ?? target);
    let allowed = false;
    try {
      allowed = await ask({
        tool: event.toolName,
        summary: summary || event.toolName,
        ...(paths.length ? { detail: `涉及：${paths.slice(0, 5).join("、")}` } : {}),
      });
    } catch {
      allowed = false;
    }
    if (allowed && !turn?.cancelled) return undefined;
    return { block: true, reason: denyReason(access, cwd, true) };
  }

  private async openSession(threadId: string | undefined): Promise<AgentSession> {
    if (this.session && (!threadId || this.session.sessionId === threadId)) {
      if (!threadId) {
        // Bridge 要新会话（第一次、或会话失效后）：换掉旧的
        this.session.dispose();
        this.session = undefined;
      } else return this.session;
    }
    if (this.session) {
      this.session.dispose();
      this.session = undefined;
    }
    const { sdk, runtime } = await this.ensureRuntime();
    const { cwd, access, hive } = this.options;
    const paths = this.paths();
    const sessionDir = piSessionDir(paths.sessions, cwd);
    let sessionManager;
    if (threadId) {
      const file = sdk.SessionManager.findById(cwd, threadId, sessionDir);
      if (!file || !existsSync(file))
        throw new AgentSessionInvalidError(`找不到 Bee 的会话 ${threadId}（${sessionDir}）`);
      sessionManager = sdk.SessionManager.open(file, sessionDir, cwd);
    } else {
      sessionManager = sdk.SessionManager.create(cwd, sessionDir);
    }
    // 设置只读一份到内存：Agent 跑起来不会改写 settings.json；工具按档位给，项目信任一律不给
    const settingsManager = sdk.SettingsManager.inMemory({
      ...readPiSettings(paths.settings),
      defaultTools: piToolNames(access),
      defaultProjectTrust: "never",
      quietStartup: true,
    } as Parameters<PiSdk["SettingsManager"]["inMemory"]>[0]);
    const hiveServer = {
      name: "hive",
      source: "superhive",
      scope: "extension" as const,
      config: {
        url: hiveMcpUrl(hive),
        headers: hiveMcpHeaders(hive),
        // 直接把工具声明给模型（不经 codemode / tool_search），第一轮会等它连上
        exposure: "direct" as const,
        description: "SuperHive 房间协作：读消息和附件、委派、白板、提问、定时",
      },
    };
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: paths.dir,
      settingsManager,
      noExtensions: true,
      noThemes: true,
      extensionFactories: [
        { name: "superhive", factory: this.hiveExtension() },
        {
          name: "superhive-mcp",
          factory: sdk.createMcpExtension({
            loadConfig: () => ({ servers: [hiveServer], errors: [], autoEnableCodemode: false }),
            logPath: path.join(paths.dir, "mcp.log"),
            ...(this.dependencies.mcpTransport
              ? { createTransport: this.dependencies.mcpTransport }
              : {}),
            startupWaitMs: this.dependencies.mcpStartupWaitMs ?? 10_000,
          }),
        },
      ],
    });
    await resourceLoader.reload();
    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir: paths.dir,
      modelRuntime: runtime,
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    await session.bindExtensions({});
    this.session = session;
    this.hiveToolsReported = false;
    return session;
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    if (this.turn) throw new Error("Bee 已有进行中的回合，请等它结束后再发起新回合。");
    if (input.signal?.aborted) throw new AgentCancelledError();
    const startedAt = Date.now();
    input.onRuntimeEvent?.({ kind: "capabilities", observability: "full", usage: true });
    input.onRuntimeEvent?.({ kind: "activity", phase: "starting" });
    const { runtime } = await this.ensureRuntime();
    let session: AgentSession;
    try {
      session = await this.openSession(input.threadId);
    } catch (error) {
      if (error instanceof AgentSessionInvalidError || error instanceof AgentNonRetryableError)
        throw error;
      throw new AgentNonRetryableError(`Bee 打开会话失败：${(error as Error).message}`, {
        cause: error,
      });
    }
    input.onSession?.(session.sessionId);
    if (input.signal?.aborted) throw new AgentCancelledError();

    const model = this.resolveModel(runtime, input.model);
    if (!runtime.hasConfiguredAuth(model.provider))
      throw new AgentNonRetryableError(
        `Bee 的服务商「${model.provider}」还没有 API key：到 设置 → Agent 运行时 → Bee 填好 key。`,
      );
    if (session.model?.provider !== model.provider || session.model?.id !== model.id)
      await session.setModel(model);
    if (input.effort) {
      const levels = session.getAvailableThinkingLevels() as string[];
      if (levels.includes(input.effort)) session.setThinkingLevel(input.effort as ThinkingLevel);
      else input.onEffortIgnored?.(input.effort, levels);
    }
    this.instructions = input.instructions;

    const turn: ActiveTurn = {
      input,
      usage: new UsageAccumulator(),
      cost: 0,
      cancelled: false,
      executed: false,
      compacted: false,
      thinking: new ThinkingTrace((step) => this.trace(turn, step)),
      thinkingStep: undefined,
      tools: new Map(),
      startedAt,
    };
    turn.usage.setModel(`${model.provider}/${model.id}`);
    turn.usage.setContextWindow(model.contextWindow);
    turn.usage.setEffort(session.thinkingLevel);
    this.turn = turn;
    const unsubscribe = session.subscribe((event) => this.onEvent(turn, event));
    const onAbort = () => {
      turn.cancelled = true;
      void session.abort().catch(() => undefined);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      try {
        await session.prompt(input.prompt, { expandPromptTemplates: false });
      } catch (error) {
        if (turn.cancelled) throw new AgentCancelledError();
        const reason = (error as Error).message;
        const failure = classifiedFailure(
          classifyText(reason),
          reason,
          session.sessionId,
          turn.executed,
        );
        throw (
          failure ?? new AgentNonRetryableError(`Bee 没能开始这一轮：${reason}`, { cause: error })
        );
      }
      return this.finish(turn, session);
    } finally {
      turn.thinking.endAll();
      input.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      this.turn = undefined;
      input.onUsage?.(this.usage(turn));
    }
  }

  private usage(turn: ActiveTurn): AgentUsage {
    const usage = turn.usage.finish();
    return {
      ...usage,
      ...(turn.cost > 0 ? { reportedCostUsd: Number(turn.cost.toFixed(6)) } : {}),
      ...(turn.firstOutputAt ? { firstOutputMs: turn.firstOutputAt - turn.startedAt } : {}),
      turnMs: Date.now() - turn.startedAt,
    };
  }

  private finish(turn: ActiveTurn, session: AgentSession): AgentReply {
    const last = [...session.messages].reverse().find((message) => message.role === "assistant") as
      { stopReason?: string; errorMessage?: string } | undefined;
    if (turn.cancelled || last?.stopReason === "aborted") throw new AgentCancelledError();
    if (last?.stopReason === "error") {
      const reason = truncate(last.errorMessage ?? "模型服务返回了错误", 500);
      const failure = classifiedFailure(
        classifyText(reason),
        reason,
        session.sessionId,
        turn.executed,
      );
      if (failure) throw failure;
      if (turn.executed)
        throw new AgentExecutionUncertainError(`Bee 这一轮中途出错：${reason}`, { settled: true });
      throw new Error(`Bee 这一轮出错：${reason}`);
    }
    const text = session.getLastAssistantText()?.trim() ?? "";
    if (!text) throw new Error("Bee 没有返回可发送的文本。");
    return {
      text,
      threadId: session.sessionId,
      usage: this.usage(turn),
      ...(turn.compacted ? { compacted: true } : {}),
    };
  }

  private trace(turn: ActiveTurn, step: TraceStep) {
    try {
      turn.input.onTrace?.(step);
    } catch {
      // 进度回调出错不影响这一轮
    }
  }

  private progress(turn: ActiveTurn, text: string | undefined) {
    if (!text) return;
    try {
      turn.input.onProgress?.(text);
    } catch {
      // 同上
    }
  }

  private endThinking(turn: ActiveTurn) {
    if (!turn.thinkingStep) return;
    turn.thinking.end(turn.thinkingStep);
    turn.thinkingStep = undefined;
  }

  private onEvent(turn: ActiveTurn, event: AgentSessionEvent) {
    const input = turn.input;
    switch (event.type) {
      case "turn_start":
        if (!this.hiveToolsReported && this.session) {
          this.hiveToolsReported = true;
          const connected = this.session
            .getActiveToolNames()
            .some((name) => name.startsWith(HIVE_TOOL_PREFIX));
          input.onHiveTools?.(
            connected ? "connected" : "unavailable",
            connected
              ? undefined
              : `Bee 没有连上 Hive MCP（详情见 ${path.join(this.home, "mcp.log")}）`,
          );
        }
        return;
      case "message_update": {
        const update = event.assistantMessageEvent;
        turn.firstOutputAt ??= Date.now();
        if (update.type === "thinking_start" || update.type === "thinking_delta") {
          if (!turn.thinkingStep) {
            turn.thinkingStep = `thinking:${turn.tools.size}:${Date.now()}`;
            input.onRuntimeEvent?.({ kind: "activity", phase: "thinking" });
            this.progress(turn, "思考中");
          }
          turn.thinking.start(turn.thinkingStep);
          if (update.type === "thinking_delta")
            turn.thinking.append(turn.thinkingStep, update.delta);
        } else if (update.type === "thinking_end") {
          this.endThinking(turn);
        }
        return;
      }
      case "message_end": {
        const message = event.message as {
          role?: string;
          content?: Array<{ type?: string; text?: string }>;
          usage?: {
            input?: number;
            output?: number;
            cacheRead?: number;
            cacheWrite?: number;
            cost?: { total?: number };
          };
          responseId?: string;
          timestamp?: number;
          provider?: string;
          model?: string;
        };
        if (message.role !== "assistant") return;
        this.endThinking(turn);
        const usage = message.usage;
        if (usage) {
          turn.usage.request(
            message.responseId ?? `${message.timestamp ?? Date.now()}:${turn.tools.size}`,
            {
              inputTokens: usage.input ?? 0,
              outputTokens: usage.output ?? 0,
              cacheReadTokens: usage.cacheRead ?? 0,
              cacheWriteTokens: usage.cacheWrite ?? 0,
            },
          );
          turn.cost += usage.cost?.total ?? 0;
        }
        if (message.provider && message.model)
          turn.usage.setModel(`${message.provider}/${message.model}`);
        // 调工具之前说的那段话是中途的话，放进执行过程（最后一段是回复本身，不放）
        const hasTool = message.content?.some((block) => block.type === "toolCall");
        const said = message.content
          ?.filter((block) => block.type === "text" && block.text?.trim())
          .map((block) => block.text!.trim())
          .join("\n\n");
        if (hasTool && said) {
          const at = new Date().toISOString();
          this.trace(turn, {
            id: `text:${turn.tools.size}:${Date.now()}`,
            kind: "text",
            text: said,
            startedAt: at,
            endedAt: at,
          });
        }
        return;
      }
      case "tool_execution_start": {
        this.endThinking(turn);
        const args = (event.args ?? {}) as Record<string, unknown>;
        const summary = claudeToolSummary(event.toolName, args);
        const category = toolCategory(event.toolName);
        if (category !== "read" && category !== "search") turn.executed = true;
        if (turn.tools.size < 1024) {
          const step: TraceStep = {
            id: event.toolCallId,
            kind: "tool",
            tool: category,
            name: event.toolName,
            ...(event.toolName === `${HIVE_TOOL_PREFIX}hive_message_send` && args.progress === true
              ? { hiveProgress: true as const }
              : {}),
            summary,
            status: "running",
            startedAt: new Date().toISOString(),
          };
          turn.tools.set(event.toolCallId, step);
          this.trace(turn, step);
        }
        input.onRuntimeEvent?.({ kind: "activity", phase: "tool_running", tool: category });
        this.progress(turn, toolProgress(event.toolName, summary));
        return;
      }
      case "tool_execution_end": {
        const step = turn.tools.get(event.toolCallId);
        if (step)
          this.trace(turn, {
            ...step,
            status: event.isError ? "error" : "ok",
            endedAt: new Date().toISOString(),
          });
        input.onRuntimeEvent?.({
          kind: "activity",
          phase: "tool_completed",
          tool: toolCategory(event.toolName),
        });
        return;
      }
      case "auto_retry_start":
        input.onRuntimeEvent?.({
          kind: "provider_error",
          retryAttempt: event.attempt,
          retryInMs: event.delayMs,
        });
        this.progress(
          turn,
          `模型服务出错，${Math.max(1, Math.round(event.delayMs / 1000))} 秒后第 ${event.attempt} 次重试：${truncate(event.errorMessage, 120)}`,
        );
        return;
      case "auto_retry_end":
        if (event.success) input.onRuntimeEvent?.({ kind: "recovered" });
        return;
      case "compaction_start":
        this.progress(turn, "压缩上下文");
        return;
      case "compaction_end":
        if (event.result) {
          turn.compacted = true;
          const result = event.result as { tokensBefore?: number; tokensAfter?: number };
          if (typeof result.tokensBefore === "number")
            input.onCompacted?.({
              preTokens: result.tokensBefore,
              ...(typeof result.tokensAfter === "number" ? { postTokens: result.tokensAfter } : {}),
            });
        }
        return;
      default:
        return;
    }
  }

  async steer(prompt: string): Promise<boolean> {
    const session = this.session;
    const turn = this.turn;
    if (!session || !turn || turn.cancelled || !session.isStreaming) return false;
    try {
      return (await session.steer(prompt)) === "queued";
    } catch (error) {
      this.log(`[hive] Bee 注入消息失败：${(error as Error).message}`);
      return false;
    }
  }

  async close(): Promise<void> {
    this.session?.dispose();
    this.session = undefined;
  }
}

export function createPiResponder(
  options: PiResponderOptions,
  dependencies?: PiResponderDependencies,
): PiResponder {
  return new PiResponder(options, dependencies);
}
