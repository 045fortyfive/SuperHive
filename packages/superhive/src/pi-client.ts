import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  ExtensionUIContext,
  ExtensionUIDialogOptions,
  LoadExtensionsResult,
  McpServerEntry,
  McpTransportFactory,
  ModelRuntime,
  ProjectTrustContext,
  ProjectTrustEventResult,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { isInside } from "./acp-responder.js";
import { classifyText } from "./failure.js";
import { hiveMcpHeaders, hiveMcpUrl, type HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentUsage, TraceStep } from "./hive-protocol.js";
import {
  beeHome,
  loadPi,
  loadPiInternals,
  piPaths,
  type PiInternals,
  type PiMcpConfig,
  type PiSdk,
  type PiTrustOption,
} from "./pi-runtime.js";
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
import { headerQuota, quotaReporter } from "./quota.js";
import { UsageAccumulator } from "./usage.js";

type PiModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
type ThinkingLevel = AgentSession["thinkingLevel"];

/** pi 的思考档位（由低到高），与 @superhive/protocol 的 RUNTIME_REASONING_EFFORTS.bee 一致 */
export const PI_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** pi 的只读内置工具：read 读文件和图片，grep / find / ls 搜索、列目录（各档都放行） */
export const PI_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
/** pi 的其它内置工具：改文件、跑命令（只读档拒绝） */
export const PI_WRITE_TOOLS = ["edit", "write", "bash", "powershell"] as const;
const PI_BUILTIN_TOOLS: readonly string[] = [...PI_READ_TOOLS, ...PI_WRITE_TOOLS];

/**
 * pi 的 compaction_end 里压缩前后的大小。pi 1.8 报的是 estimatedTokensAfter（压缩后是估算），
 * 老版本叫 tokensAfter，两个都认；没有压缩前的大小就不报。
 */
export function piCompactionTokens(
  result: unknown,
): { preTokens: number; postTokens?: number } | undefined {
  if (!result || typeof result !== "object") return undefined;
  const { tokensBefore, estimatedTokensAfter, tokensAfter } = result as Record<string, unknown>;
  if (typeof tokensBefore !== "number") return undefined;
  const after =
    typeof estimatedTokensAfter === "number"
      ? estimatedTokensAfter
      : typeof tokensAfter === "number"
        ? tokensAfter
        : undefined;
  return { preTokens: tokensBefore, ...(after !== undefined ? { postTokens: after } : {}) };
}

/**
 * 交给 pi 的工具选择（createAgentSession 的 tools / excludeTools）：照人在 settings.json 里写的 defaultTools
 * （没写就是 pi 默认的 read、bash、edit、write），只补上 grep、find、ls；只读档再把改文件、跑命令的内置工具去掉。
 * 扩展和 MCP 的工具不在这里管，照 pi 自己的规则全给
 */
export function piToolOptions(access: AgentAccessMode): {
  tools: string[];
  excludeTools?: string[];
} {
  const tools = ["+grep", "+find", "+ls"];
  return access === "read-only" ? { tools, excludeTools: [...PI_WRITE_TOOLS] } : { tools };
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
/** pi 的 expandTildePath（config.js）：环境变量里写的目录照样认 ~ 和 file:// */
function piExpandPath(value: string): string {
  return piNormalizePath(
    value,
    { toolPath: false },
    { home: homedir(), platform: process.platform },
  );
}
// ↑ 照抄 pi 1.8.0 到此为止

/**
 * 一个工具是谁的（按 pi 记下的来源 sourceInfo 和 MCP 命名空间，不按名字猜：用户的 MCP 服务叫「hive.」
 * 工具名一样以 mcp__hive__ 开头，扩展也能注册和内置工具同名的工具顶替它）：
 * - hive：Hive 自己的 MCP（pi 内置的 MCP 扩展连的、命名空间 mcp__hive 的那个服务）
 * - builtin：pi 内置工具本身（来源 builtin:<工具名>）
 * - dispatcher：pi 内置的 codemode、tool_search（只是转发，里面再调的工具照样一个个过 tool_call）
 * - third-party：用户 mcp.json 里的 MCP 服务、扩展注册的工具（含顶替内置工具的）
 * - unknown：来源是 pi 内置（builtin:<名字>）但不是上面认识的这些。pi 以后的版本新加的内置工具、内置扩展的工具，
 *   不知道它会做什么：除了完全访问，每次都交人批。Bee 锁在随包的那一版不会遇到；接用户自己装的 pi（picli）时会
 * 不知道来源时（单测、Bee 的会话里找不到这个工具）按名字推断；picli 拿不到来源时按 unknown（见 pi-cli-client.ts）
 */
export type PiToolKind = "hive" | "builtin" | "dispatcher" | "third-party" | "unknown";

const HIVE_MCP_NAME = "hive";
/** pi 给 MCP 服务的命名空间（pi-mcp 的 mcpNamespace：- 换成 _） */
export function piMcpNamespace(server: string): string {
  return `mcp__${server.replace(/-/g, "_")}`;
}
const HIVE_NAMESPACE = piMcpNamespace(HIVE_MCP_NAME);
const BUILTIN_PREFIX = "builtin:";

export type PiToolSource = {
  name: string;
  namespace?: { name: string; aliases?: readonly string[] | undefined } | undefined;
  sourceInfo?: { path: string } | undefined;
};

export function piToolKind(tool: PiToolSource): PiToolKind {
  const source = tool.sourceInfo?.path;
  if (source === undefined) {
    if (tool.name.startsWith(HIVE_TOOL_PREFIX)) return "hive";
    return PI_BUILTIN_TOOLS.includes(tool.name) ? "builtin" : "third-party";
  }
  if (source === `${BUILTIN_PREFIX}mcp`)
    return tool.namespace?.name === HIVE_NAMESPACE ? "hive" : "third-party";
  if (source === `${BUILTIN_PREFIX}${tool.name}` && PI_BUILTIN_TOOLS.includes(tool.name))
    return "builtin";
  if (source === `${BUILTIN_PREFIX}codemode` || source === `${BUILTIN_PREFIX}tool-search`)
    return "dispatcher";
  if (source.startsWith(BUILTIN_PREFIX)) return "unknown";
  return "third-party";
}

/** 第三方（或不认识的）工具是哪来的，写在批准单和拒绝原因里 */
export function piToolOrigin(tool: PiToolSource): string {
  const source = tool.sourceInfo?.path;
  if (tool.namespace?.name.startsWith("mcp__")) {
    const server = tool.namespace.aliases?.[0] ?? tool.namespace.name.slice("mcp__".length);
    return `MCP 服务「${server}」`;
  }
  if (source === `${BUILTIN_PREFIX}mcp`) return "MCP 服务";
  if (!source)
    return tool.name.startsWith("mcp__") ? `MCP 服务「${tool.name.split("__")[1]}」` : "扩展";
  if (source.startsWith(BUILTIN_PREFIX)) return `pi 内置的 ${source.slice(BUILTIN_PREFIX.length)}`;
  return `扩展 ${source}`;
}

/** 不是 pi 内置工具、也不是 Hive 的：批准单和拒绝原因里写它从哪来、是不是不认识的 */
export type PiOtherTool = { origin: string; unknown?: boolean };

export function piOtherTool(tool: PiToolSource, kind: PiToolKind): PiOtherTool | undefined {
  if (kind === "third-party") return { origin: piToolOrigin(tool) };
  if (kind === "unknown")
    return { origin: tool.sourceInfo ? piToolOrigin(tool) : "来源不明", unknown: true };
  return undefined;
}

/** 批准单上第三方 / 不认识的工具的说明 */
export function piOtherToolDetail(other: PiOtherTool, args: string): string {
  return other.unknown
    ? `SuperHive 不认识这个工具（${other.origin}），每次调用都要人批准。参数：${args}`
    : `第三方工具，来自${other.origin}。只读档调用第三方工具每次都要人批准。参数：${args}`;
}

/**
 * 按 --access 档位裁决 pi 的一次工具调用（pi 不做任何审批，权限全靠这里，见 pi 的 docs/security.md）：
 * - Hive 自己的 MCP 工具、codemode / tool_search（里面的调用另外再判）各档都放行
 * - full：全部放行
 * - 第三方工具（用户的 MCP 服务、扩展的工具）：只读档每次交人批（ask），工作区档和 bash 一样放行
 * - 不认识的 pi 内置工具（unknown）：只读档、工作区档都交人批
 * - pi 内置工具：read、grep、find、ls 各档放行；只读档其它都拒绝；工作区档 bash 放行，
 *   edit / write 先按 pi 自己的规则算出实际要写的文件（piToolTargetPath），再按真实路径（解开软链）
 *   落在工作目录里才放行，落在外面或算不出来交给人批（ask）。bash 和其它运行时一样没有操作系统级的目录隔离
 */
export function decidePiToolCall(
  access: AgentAccessMode,
  cwd: string,
  toolName: string,
  input: unknown,
  context: PiPathContext & { kind?: PiToolKind } = {},
): PiToolDecision {
  const kind = context.kind ?? piToolKind({ name: toolName });
  if (kind === "hive" || kind === "dispatcher" || access === "full") return "allow";
  if (kind === "unknown") return "ask";
  if (kind === "third-party") return access === "read-only" ? "ask" : "allow";
  if ((PI_READ_TOOLS as readonly string[]).includes(toolName)) return "allow";
  if (access === "read-only") return "deny";
  if (toolName === "edit" || toolName === "write") {
    const paths = toolPaths(input);
    const inside = (target: string) => {
      const real = piToolTargetPath(target, cwd, context);
      return real !== undefined && isInside(cwd, real);
    };
    return paths.length > 0 && paths.every(inside) ? "allow" : "ask";
  }
  return "allow";
}

export function piDenyReason(
  access: AgentAccessMode,
  cwd: string,
  asked: boolean,
  other?: PiOtherTool,
): string {
  if (other?.unknown)
    return asked
      ? `SuperHive 不认识这个工具（${other.origin}），要人批准才能用，人没有批准这次调用`
      : `SuperHive 不认识这个工具（${other.origin}），要人批准才能用，现在没法问人`;
  if (other)
    return asked
      ? `SuperHive 只读权限：调用第三方工具（${other.origin}）要人批准，人没有批准这次调用`
      : `SuperHive 只读权限：调用第三方工具（${other.origin}）要人批准，现在没法问人`;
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

function toolCategory(name: string, kind: PiToolKind): NonNullable<TraceStep["tool"]> {
  if (kind === "hive") return "collaboration";
  if (kind !== "builtin") return "other";
  if (name === "read") return "read";
  if (name === "grep" || name === "find" || name === "ls") return "search";
  if (name === "edit" || name === "write") return "write";
  if (name === "bash" || name === "powershell") return "command";
  return "other";
}

function toolProgress(name: string, kind: PiToolKind, summary: string): string | undefined {
  const brief = truncate(summary, 80);
  switch (toolCategory(name, kind)) {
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
  /** pi 没从入口导出的函数（测试换掉，看找不到时的退路） */
  loadInternals?: () => Promise<PiInternals>;
  /** 建好 ModelRuntime 之后调用（测试在这里注册 faux provider） */
  prepareRuntime?: (runtime: ModelRuntime) => void | Promise<void>;
  /** MCP 的传输（测试注入，所有 MCP 服务都走它）；默认照 pi 自己的（stdio、streamable HTTP） */
  mcpTransport?: McpTransportFactory;
  /** 第一轮等 direct 工具的 MCP（含 Hive 的）连上最多多久（毫秒），默认 10 秒 */
  mcpStartupWaitMs?: number;
};

type ActiveTurn = {
  input: AgentReplyInput;
  usage: UsageAccumulator;
  quota: ReturnType<typeof quotaReporter>;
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

/** pi 的 isTruthyEnvFlag（main.js）：PI_OFFLINE=1 / true / yes 才算离线 */
function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

/** 文件或目录的修改时间和大小（目录里加删了文件，它的修改时间会变）；不存在记 - */
function fingerprintOf(files: string[]): string {
  return files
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

const SUPERHIVE_EXTENSION = "superhive";
const GUARD_EXTENSION = "superhive-guard";

/**
 * 扩展的顺序：Hive 的第一道（档位判断）排最前，第二道（参数被改过就重判、Bee 的系统提示）排最后，
 * 用户和项目的扩展、pi 内置的 codemode / tool-search / mcp 夹在中间，各自原来的顺序不变。
 * pi 的 tool_call 按这个顺序一个个调、谁拦下就到此为止，所以被 Hive 拒掉的调用后面的扩展看不到
 */
export function hiveExtensionsFirst(result: LoadExtensionsResult): LoadExtensionsResult {
  const first = `<inline:${SUPERHIVE_EXTENSION}>`;
  const last = `<inline:${GUARD_EXTENSION}>`;
  return {
    ...result,
    extensions: [
      ...result.extensions.filter((extension) => extension.path === first),
      ...result.extensions.filter(
        (extension) => extension.path !== first && extension.path !== last,
      ),
      ...result.extensions.filter((extension) => extension.path === last),
    ],
  };
}

/** 工具参数的快照：比对后面的扩展有没有改过 */
function snapshot(input: unknown): string {
  try {
    return JSON.stringify(input) ?? "undefined";
  } catch {
    return `unserializable:${Math.random()}`;
  }
}

/** 扩展弹框的标题第一行当摘要，其余放进说明（pi 自己的提示常常是多行的） */
function splitTitle(title: string): { summary: string; rest?: string } {
  const lines = title.split("\n");
  const summary = lines[0]!.trim() || title.trim();
  const rest = lines.slice(1).join("\n").trim();
  return rest ? { summary, rest } : { summary };
}

/** 弹框自己的 signal 和 timeout 合成一个：到了就收回提问 */
function dialogSignal(opts?: ExtensionUIDialogOptions): AbortSignal | undefined {
  const signals = [
    opts?.signal,
    opts?.timeout && opts.timeout > 0 ? AbortSignal.timeout(opts.timeout) : undefined,
  ].filter((signal): signal is AbortSignal => signal !== undefined);
  if (signals.length <= 1) return signals[0];
  return AbortSignal.any(signals);
}

/** 人回的编号或原文对应哪一项 */
export function pickOption(options: string[], answer: string | undefined): string | undefined {
  const text = answer?.trim();
  if (!text) return undefined;
  const number = /^(\d+)[.、)）]?$/.exec(text);
  if (number) return options[Number(number[1]) - 1];
  return (
    options.find((option) => option === text) ??
    options.find((option) => option.toLowerCase() === text.toLowerCase())
  );
}

/** 等到 signal（例如浏览器那边登录完了）或最多 ms 毫秒 */
function waitFor(signal: AbortSignal | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** 人在 Hive 里没贴跳转地址时，接着等浏览器那边完成登录多久 */
const MCP_SIGN_IN_WAIT_MS = 10 * 60_000;
const EXTENSION_TOOL = "Bee 扩展";
const TRUST_TOOL = "Bee 项目信任";

/** pi 问「信不信这个项目」的选项，换成中文（意思照 pi 的：记住的写进 trust.json，「这次」的不写） */
export function piTrustLabel(label: string): string {
  if (label === "Trust") return "信任（记住）";
  if (label === "Trust (this session only)") return "只这次信任";
  if (label === "Do not trust") return "不信任（记住）";
  if (label === "Do not trust (this session only)") return "这次不信任";
  const parent = /^Trust parent folder \((.+)\)$/.exec(label);
  if (parent) return `信任上级目录（记住，里面的项目都信任）：${parent[1]}`;
  return label;
}

/** 找不到 pi 的 getProjectTrustOptions 时的退路：照 pi 1.8.0 的选项（不含「信任上级目录」） */
function fallbackTrustOptions(cwd: string): PiTrustOption[] {
  const target = path.resolve(cwd);
  return [
    { label: "Trust", trusted: true, updates: [{ path: target, decision: true }] },
    { label: "Trust (this session only)", trusted: true, updates: [] },
    { label: "Do not trust", trusted: false, updates: [{ path: target, decision: false }] },
    { label: "Do not trust (this session only)", trusted: false, updates: [] },
  ];
}

const MCP_ATTENTION = "MCP servers need attention:";

/**
 * 内置的 Bee：在 Bridge 进程里用 pi 的 SDK 跑（每个本机 Agent 本来就是单独一个 hive run 进程），
 * 能力照 pi 自己的命令行来，Hive 只加档位判断和协作：
 * - 数据都在 ~/.superhive/bee（pi 原生格式：auth.json、models.json、settings.json、mcp.json、trust.json、
 *   extensions/、skills/ ……），不读写 ~/.pi；设置、工具、扩展、技能、提示词、MCP 都照 pi 的规则读
 * - 项目的 .pi（设置、扩展、技能、MCP 配置）照 pi 的项目信任规则：人存过的决定、defaultProjectTrust 优先；
 *   pi 本来要弹框问的时候，完全访问档直接信，其它档在 Hive 里问人（resolveProjectTrust）
 * - 扩展弹的确认框、选择框、输入框（ctx.ui）和 MCP 服务的登录都接到 Hive 的提问和审批上（hiveUi）
 * - Hive MCP 由 pi 内置的 MCP 扩展连（工具直接给模型，名字 mcp__hive__*），hive 这个名字留给它
 * - 权限：Hive 的 tool_call 钩子排在所有扩展最前按档位裁决（decidePiToolCall），最后再核一遍参数有没有被
 *   后面的扩展改过；系统提示在最后一道里改成 Bee 的自我介绍（beeSystemPrompt），Hive 的规则接在后面
 * - 会话按 pi 的 JSONL 存，threadId 是 pi 的会话 ID，重启后按 ID 找回文件接着聊
 */
export class PiResponder implements AgentResponder {
  private sdk: PiSdk | undefined;
  private runtime: ModelRuntime | undefined;
  private runtimeFingerprint: string | undefined;
  private session: AgentSession | undefined;
  private sessionFingerprint: string | undefined;
  private turn: ActiveTurn | undefined;
  /** 正在处理的这一轮（开会话、问项目信任时还没有 turn） */
  private current: AgentReplyInput | undefined;
  private instructions = "";
  private hiveToolsReported = false;
  private themed = false;
  /** 这个进程里定下来的项目信任（和 pi 一样按工作目录记；没人回答的不记，下次开会话再问） */
  private readonly projectTrust = new Map<string, boolean>();
  /** 已经说明过的、占用了 hive 这个名字的 mcp.json 条目 */
  private readonly reservedNoted = new Set<string>();
  /** 这个进程里已经请人登录过的 MCP 服务（不反复问） */
  private readonly signInsAsked = new Set<string>();
  private pendingSignIns: string[] = [];
  private readonly signInUrls = new Map<string, string>();
  private readonly signedIn = new Set<string>();
  private signInInput: AgentReplyInput | undefined;
  /** 第一道放行的调用：toolCallId → 当时的参数（第二道比对） */
  private readonly checkedCalls = new Map<string, string>();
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

  /**
   * 开会话时读的配置：设置、MCP、扩展目录（用户的和项目 .pi 里的）。变了就在下一轮重开会话
   * （按 threadId 从会话文件接着聊），mcp.json、扩展改了不用重启 Agent
   */
  private sessionConfigFingerprint(): string {
    const { dir, settings, mcp } = this.paths();
    const project = path.join(this.options.cwd, ".pi");
    return fingerprintOf([
      settings,
      mcp,
      path.join(dir, "extensions"),
      project,
      path.join(project, "settings.json"),
      path.join(project, "mcp.json"),
      path.join(project, "extensions"),
    ]);
  }

  /**
   * pi 的 ModelRuntime 建好后不再读 auth.json、models.json：这两个变了就新建一个，并放掉当前会话，
   * 下一轮按 threadId 从会话文件接着聊（和 Claude 按凭据指纹换进程一样，改 key 不用重启 Agent）。
   * 没设 PI_OFFLINE 时和 pi 的 RPC 模式一样在后台联网刷新一次模型表（最多 15 秒）
   */
  private async ensureRuntime(): Promise<{ sdk: PiSdk; runtime: ModelRuntime }> {
    const { auth, models } = this.paths();
    const fingerprint = fingerprintOf([auth, models]);
    if (this.sdk && this.runtime && this.runtimeFingerprint === fingerprint)
      return { sdk: this.sdk, runtime: this.runtime };
    const sdk = this.sdk ?? (await (this.dependencies.loadPi ?? loadPi)());
    const runtime = await sdk.ModelRuntime.create({ authPath: auth, modelsPath: models });
    await this.dependencies.prepareRuntime?.(runtime);
    if (this.session) await this.disposeSession("reload");
    this.sdk = sdk;
    this.runtime = runtime;
    this.runtimeFingerprint = fingerprint;
    if (!isTruthyEnvFlag(process.env.PI_OFFLINE) && typeof runtime.refresh === "function") {
      void runtime.refresh({ signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    }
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

  /** 第一道：排在所有扩展最前，按档位裁决每次工具调用；pi 读不了 mcp.json 时在这里把 Hive MCP 登记给它 */
  private hiveExtension(registerHive: McpServerEntry | undefined): ExtensionFactory {
    return (pi: ExtensionAPI) => {
      if (registerHive) {
        try {
          pi.registerMcpServer(registerHive.name, registerHive.config);
        } catch (error) {
          this.log(`[hive] Bee 没能登记 Hive MCP：${(error as Error).message}`);
        }
      }
      pi.on("after_provider_response", (event) => {
        if (this.turn?.input.onQuota) this.turn.quota(headerQuota(event.headers));
      });
      pi.on("tool_call", async (event) => {
        const result = await this.decideToolCall(event);
        if (!result) this.checkedCalls.set(event.toolCallId, snapshot(event.input));
        return result;
      });
    };
  }

  /**
   * 第二道：排在所有扩展最后。中间的扩展改过参数（pi 让它们直接改 event.input）就按改过的重新判；
   * Bee 的自我介绍和 Hive 的规则也在这里接到系统提示上（前面的扩展改过的、MCP 加的那节都保留）
   */
  private guardExtension(): ExtensionFactory {
    return (pi: ExtensionAPI) => {
      pi.on("before_agent_start", (event) => ({
        systemPrompt: beeSystemPrompt(event.systemPrompt, this.instructions),
      }));
      pi.on("tool_call", (event) => {
        const checked = this.checkedCalls.get(event.toolCallId);
        this.checkedCalls.delete(event.toolCallId);
        if (checked !== undefined && checked === snapshot(event.input)) return undefined;
        return this.decideToolCall(event);
      });
    };
  }

  /** 这个工具的来源（pi 记的 sourceInfo、MCP 命名空间）；会话里找不到就只有名字 */
  private toolSource(name: string): PiToolSource {
    try {
      return this.session?.getAllTools().find((tool) => tool.name === name) ?? { name };
    } catch {
      return { name };
    }
  }

  private async decideToolCall(
    event: ToolCallEvent,
  ): Promise<{ block: true; reason: string } | undefined> {
    const { access, cwd } = this.options;
    const tool = this.toolSource(event.toolName);
    const kind = piToolKind(tool);
    const decision = decidePiToolCall(access, cwd, event.toolName, event.input, { kind });
    if (decision === "allow") return undefined;
    const other = piOtherTool(tool, kind);
    const turn = this.turn;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const summary = truncate(claudeToolSummary(event.toolName, input), 300);
    const ask =
      decision === "ask" && turn && !turn.cancelled ? turn.input.requestApproval : undefined;
    if (!ask) {
      this.log(
        `[hive] Bee 请求的操作超出 --access ${access}，已拒绝：${truncate(summary || event.toolName, 120)}`,
      );
      return { block: true, reason: piDenyReason(access, cwd, false, other) };
    }
    let detail: string | undefined;
    if (other) {
      detail = piOtherToolDetail(other, truncate(snapshot(event.input), 600));
    } else {
      // 批准单上写 pi 实际要写的位置（"~/.zshrc" 写成主目录下的完整路径），算不出来的照原样
      const paths = toolPaths(event.input).map((target) => piToolTargetPath(target, cwd) ?? target);
      if (paths.length) detail = `涉及：${paths.slice(0, 5).join("、")}`;
    }
    let allowed = false;
    try {
      allowed = await ask({
        tool: event.toolName,
        summary: summary || event.toolName,
        ...(detail ? { detail } : {}),
      });
    } catch {
      allowed = false;
    }
    if (allowed && !turn?.cancelled) return undefined;
    return { block: true, reason: piDenyReason(access, cwd, true, other) };
  }

  /**
   * Bee 读的 MCP 配置：pi 自己读 mcp.json 的那套（用户级 + 信任的项目的 .pi/mcp.json），
   * 去掉占用 hive 这个名字的条目（写进日志和 mcp.log），Hive 自己的排在最前
   */
  private mcpServers(
    load: NonNullable<PiInternals["loadMcpConfig"]>,
    ctx: ExtensionContext,
    hiveEntry: McpServerEntry,
  ): PiMcpConfig {
    const loaded = load({
      agentDir: this.paths().dir,
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    const reserved = loaded.servers.filter(
      (server) => piMcpNamespace(server.name) === HIVE_NAMESPACE,
    );
    for (const server of reserved) {
      const key = `${server.source}\0${server.name}`;
      if (this.reservedNoted.has(key)) continue;
      this.reservedNoted.add(key);
      const why = `${server.source} 里的 MCP 服务「${server.name}」没有加载：hive 这个名字留给 Hive 自己的协作工具，换个名字就能用`;
      this.log(`[hive] ${why}`);
      this.appendMcpLog(server.name, "warning", why);
    }
    return {
      ...loaded,
      servers: [hiveEntry, ...loaded.servers.filter((server) => !reserved.includes(server))],
    };
  }

  /** 照 pi 的 mcp.log 格式（时间 [服务] 级别 来源: 内容）追加一行；写不了就算了 */
  private appendMcpLog(server: string, level: string, text: string) {
    const file = this.paths().mcpLog;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(
        file,
        `${new Date().toISOString()} [${server}] ${level} superhive: ${text.replace(/\r?\n/g, "\n    ")}\n`,
      );
    } catch {
      // 日志尽力而为
    }
  }

  /**
   * 照抄 pi 1.8.0 dist/core/project-trust.js 的 resolveProjectTrusted（没导出）：项目里没有要信任的资源就信；
   * 扩展的 project_trust 先说话；再看 trust.json 里存过的决定、settings.json 的 defaultProjectTrust
   * （always / never）。pi 在这之后弹框问人，Bee 改成：完全访问档直接信（只这一次，不写 trust.json），
   * 其它档在 Hive 里问人，选项照 pi 的（记住的写进 trust.json）。没人回答按不信，下次开会话再问
   */
  private async resolveProjectTrust(
    sdk: PiSdk,
    internals: PiInternals,
    options: {
      cwd: string;
      store: InstanceType<PiSdk["ProjectTrustStore"]>;
      extensionsResult: LoadExtensionsResult;
      defaultProjectTrust: string | undefined;
    },
  ): Promise<{ trusted: boolean; answered: boolean }> {
    const { cwd, store } = options;
    if (!sdk.hasTrustRequiringProjectResources(cwd))
      return { trusted: store.get(cwd) ?? true, answered: true };
    const context: ProjectTrustContext = { cwd, mode: "rpc", hasUI: true, ui: this.dialogs() };
    for (const extension of options.extensionsResult.extensions) {
      for (const handler of extension.handlers.get("project_trust")?.slice() ?? []) {
        try {
          const result = (await handler({ type: "project_trust", cwd }, context)) as
            ProjectTrustEventResult | undefined;
          if (!result || result.trusted === "undecided") continue;
          const trusted = result.trusted === "yes";
          if (result.remember === true) store.set(cwd, trusted);
          return { trusted, answered: true };
        } catch (error) {
          this.log(
            `[hive] Bee 扩展 ${extension.path} 的 project_trust 出错：${(error as Error).message}`,
          );
        }
      }
    }
    const decision = store.get(cwd);
    if (decision !== null) return { trusted: decision, answered: true };
    switch (options.defaultProjectTrust ?? "ask") {
      case "always":
        return { trusted: true, answered: true };
      case "never":
        return { trusted: false, answered: true };
    }
    if (this.options.access === "full") {
      this.log(`[hive] Bee 完全访问权限：信任项目 ${cwd}（只这一次，不写进 trust.json）`);
      return { trusted: true, answered: true };
    }
    return this.askProjectTrust(internals, cwd, store);
  }

  private async askProjectTrust(
    internals: PiInternals,
    cwd: string,
    store: InstanceType<PiSdk["ProjectTrustStore"]>,
  ): Promise<{ trusted: boolean; answered: boolean }> {
    const summary = `要信任这个项目吗：${cwd}`;
    const detail =
      "信任后 Bee 会加载这个项目 .pi 目录里的设置、扩展、技能、提示词和 MCP 配置（.pi/mcp.json），缺的项目包会自动安装；项目扩展的代码在 Bee 的进程里执行，不受权限档位管。不信任就只用 Bee 自己目录里的配置。";
    const input = this.current;
    if (input?.askHuman) {
      const options =
        internals.getProjectTrustOptions?.(cwd, { includeSessionOnly: true }) ??
        fallbackTrustOptions(cwd);
      const labels = options.map((option) => piTrustLabel(option.label));
      const picked = await input.askHuman({ tool: TRUST_TOOL, summary, detail, choices: labels });
      const option = picked === undefined ? undefined : options[labels.indexOf(picked)];
      if (!option) {
        this.log(`[hive] 没人回答要不要信任项目 ${cwd}，这次按不信任，下次开会话再问`);
        return { trusted: false, answered: false };
      }
      if (option.updates.length > 0) store.setMany(option.updates);
      this.log(`[hive] 项目 ${cwd}：${picked}`);
      return { trusted: option.trusted, answered: true };
    }
    if (input?.requestApproval) {
      const allowed = await input
        .requestApproval({ tool: TRUST_TOOL, summary, detail })
        .catch(() => false);
      if (allowed) {
        store.set(cwd, true);
        return { trusted: true, answered: true };
      }
      return { trusted: false, answered: false };
    }
    this.log(`[hive] 没法问人要不要信任项目 ${cwd}，这次按不信任`);
    return { trusted: false, answered: false };
  }

  /** 扩展的确认框、选择框、输入框、通知：接到 Hive 的审批和提问上（pi 的 RPC 模式交给宿主的那几样） */
  private dialogs(): Pick<ExtensionUIContext, "select" | "confirm" | "input" | "notify"> {
    return {
      select: (title, options, opts) => this.askSelect(title, options, opts),
      confirm: (title, message, opts) => this.askConfirm(title, message, opts),
      input: (title, placeholder, opts) => this.askInput(title, placeholder, opts),
      notify: (message, type) => this.onNotify(message, type),
    };
  }

  /**
   * 交给扩展的 ctx.ui：对话框接到 Hive 上（见 dialogs），进度提示转成这一轮的进度；
   * 终端专用的（自定义组件、页眉页脚、编辑器、主题切换）Hive 没有，照 pi 的 RPC 模式不做（pi 默认的空实现）
   */
  private hiveUi(base: ExtensionUIContext): ExtensionUIContext {
    const ui = Object.defineProperties(
      {},
      Object.getOwnPropertyDescriptors(base),
    ) as ExtensionUIContext;
    Object.assign(ui, this.dialogs(), {
      editor: async (title: string, prefill?: string) =>
        this.askText(title, prefill ? `原来的内容：\n${prefill}` : undefined),
      setStatus: (key: string, text: string | undefined) => {
        if (text) this.log(`[hive] Bee 扩展状态 ${key}：${truncate(text, 200)}`);
      },
      setWorkingMessage: (message?: string) => {
        if (message && this.turn) this.progress(this.turn, truncate(message, 120));
      },
      custom: async () => {
        this.log("[hive] Bee 的扩展要显示终端里的自定义界面，Hive 里没有终端界面，按取消处理");
        return undefined;
      },
    });
    return ui;
  }

  private async askText(
    title: string,
    detail: string | undefined,
    signal?: AbortSignal,
    input = this.current,
  ): Promise<string | undefined> {
    if (!input?.askHuman) {
      this.log(`[hive] Bee 的扩展要问人「${truncate(title, 80)}」，现在没法问，当没人回答`);
      return undefined;
    }
    const { summary, rest } = splitTitle(title);
    const text = [rest, detail].filter(Boolean).join("\n\n");
    return input.askHuman({
      tool: EXTENSION_TOOL,
      summary,
      ...(text ? { detail: text } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private async askSelect(
    title: string,
    options: string[],
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined> {
    const input = this.current;
    if (options.length === 0) return undefined;
    if (!input?.askHuman) {
      this.log(`[hive] Bee 的扩展要人选「${truncate(title, 80)}」，现在没法问，当没选`);
      return undefined;
    }
    const signal = dialogSignal(opts);
    const { summary, rest } = splitTitle(title);
    const base = { tool: EXTENSION_TOOL, summary, ...(signal ? { signal } : {}) };
    if (options.length >= 2 && options.length <= 10)
      return input.askHuman({ ...base, ...(rest ? { detail: rest } : {}), choices: options });
    if (options.length === 1) {
      const none = "都不选";
      const picked = await input.askHuman({
        ...base,
        ...(rest ? { detail: rest } : {}),
        choices: [options[0]!, none],
      });
      return picked === options[0] ? picked : undefined;
    }
    // 十项以上：列出来请人回编号或原文
    const list = options.map((option, index) => `${index + 1}. ${option}`).join("\n");
    const answer = await input.askHuman({
      ...base,
      detail: [rest, `回复编号或选项原文：\n${list}`].filter(Boolean).join("\n\n"),
    });
    return pickOption(options, answer);
  }

  private async askConfirm(
    title: string,
    message: string,
    opts?: ExtensionUIDialogOptions,
  ): Promise<boolean> {
    const approve = this.current?.requestApproval;
    if (!approve) {
      this.log(`[hive] Bee 的扩展要人确认「${truncate(title, 80)}」，现在没法问，按否`);
      return false;
    }
    const signal = dialogSignal(opts);
    const { summary, rest } = splitTitle(title);
    const detail = [rest, message].filter(Boolean).join("\n\n");
    return approve({
      tool: EXTENSION_TOOL,
      summary,
      ...(detail ? { detail } : {}),
      ...(signal ? { signal } : {}),
    }).catch(() => false);
  }

  private async askInput(
    title: string,
    placeholder?: string,
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined> {
    const signIn = /^Waiting for sign-in to "(.+?)"\./.exec(title);
    if (signIn) return this.askSignInRedirect(signIn[1]!, opts?.signal);
    return this.askText(
      title,
      placeholder ? `格式参考：${placeholder}` : undefined,
      dialogSignal(opts),
    );
  }

  /**
   * 扩展和 pi 的通知：写进日志；扩展的警告和报错也报成这一轮的进度。
   * pi 报的 MCP 问题（连不上、配置写错、要登录）换成中文进度，要登录的在这里接上 Hive 的提问
   */
  private onNotify(message: string, type: "info" | "warning" | "error" = "info") {
    const label = type === "error" ? "报错" : type === "warning" ? "提醒" : "消息";
    this.log(`[hive] Bee ${label}：${message}`);
    const signIn = /^Sign in to MCP server "(.+?)" in your browser:\n(\S+)/.exec(message);
    if (signIn) {
      this.signInUrls.set(signIn[1]!, signIn[2]!);
      return;
    }
    const signedIn = /^Signed in to MCP server "(.+?)"/.exec(message);
    if (signedIn) {
      this.signedIn.add(signedIn[1]!);
      if (this.turn) this.progress(this.turn, `MCP 服务「${signedIn[1]}」登录好了`);
      return;
    }
    if (!message.startsWith(MCP_ATTENTION)) {
      if (type !== "info" && this.turn) this.progress(this.turn, truncate(message, 160));
      return;
    }
    for (const line of message.split("\n").slice(1)) {
      const item = /^\s{2}(.+?): (.+)$/.exec(line);
      if (!item) continue;
      const [, name, state] = item;
      if (name === "config") {
        this.appendMcpLog("superhive", "error", `mcp.json 有问题：${state}`);
        if (this.turn) this.progress(this.turn, truncate(`Bee 的 MCP 配置有问题：${state}`, 160));
      } else if (state === "needs sign-in") {
        if (this.turn)
          this.progress(this.turn, `MCP 服务「${name}」要登录才能用，登录链接发在房间里了`);
        this.startSignIn(name!);
      } else if (this.turn) {
        this.progress(this.turn, truncate(`MCP 服务「${name}」${state}（详情见 mcp.log）`, 160));
      }
    }
  }

  /** 要登录的 MCP 服务：这个进程里每个服务问一次，没在处理的一轮就等下一轮开头再问 */
  private startSignIn(name: string) {
    if (this.signInsAsked.has(name)) return;
    this.signInsAsked.add(name);
    if (!this.current) {
      this.pendingSignIns.push(name);
      return;
    }
    void this.runSignIn(name);
  }

  /** 照人在终端里敲 /mcp login <name>：pi 的登录流程，链接和贴跳转地址都经 Hive 问人（askSignInRedirect） */
  private async runSignIn(name: string) {
    const session = this.session;
    if (!session) return;
    const command = session.extensionRunner.getCommand("mcp");
    if (!command) {
      this.log(
        `[hive] MCP 服务「${name}」要登录，但 /mcp 命令不在（内置的 MCP 扩展被关掉或顶替了）`,
      );
      return;
    }
    this.signInInput = this.current;
    this.signedIn.delete(name);
    this.log(`[hive] MCP 服务「${name}」要登录，在 Hive 里请人登录`);
    try {
      await command.handler(`login ${name}`, session.extensionRunner.createCommandContext());
    } catch (error) {
      this.log(`[hive] MCP 服务「${name}」登录出错：${(error as Error).message}`);
    }
    // 没登成（没人理、取消、出错）：下次开会话 pi 再报要登录时再问
    if (!this.signedIn.has(name)) this.signInsAsked.delete(name);
  }

  /**
   * pi 登录 MCP 时等的那一步：浏览器跳回本机的回调地址，或人把跳转后的地址贴进来，谁先到算谁。
   * 链接和说明发到 Hive 里问人；人没贴（超时、没人在）就接着等浏览器那边（最多 10 分钟），
   * 不当成取消——pi 拿到空答案会直接放弃登录
   */
  private async askSignInRedirect(name: string, signal?: AbortSignal): Promise<string | undefined> {
    const input = this.current ?? this.signInInput;
    const url = this.signInUrls.get(name);
    if (input?.askHuman) {
      const answer = await input.askHuman({
        tool: `mcp:${name}`.slice(0, 64),
        summary: `MCP 服务「${name}」要登录才能用`,
        detail: [
          url ? `在浏览器里打开这个链接登录：\n${url}` : "没拿到登录链接，详情见 Bee 的日志。",
          "登录完浏览器会跳到 http://127.0.0.1:…/callback?code=… 这样的地址：浏览器和 Bee 在同一台电脑上会自动完成，不用回这条；不在同一台电脑上就把浏览器地址栏里的完整地址贴在这里。",
        ].join("\n\n"),
        ...(signal ? { signal } : {}),
      });
      if (answer?.trim()) return answer.trim();
    } else {
      this.log(`[hive] MCP 服务「${name}」要登录，现在没法问人；登录链接：${url ?? "（没有）"}`);
    }
    await waitFor(signal, MCP_SIGN_IN_WAIT_MS);
    return undefined;
  }

  private async disposeSession(reason: "quit" | "reload" | "new" = "quit") {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    this.sessionFingerprint = undefined;
    // pi 的 AgentSession.dispose 不发 session_shutdown：MCP 扩展要靠它关掉 stdio 子进程和连接
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason });
    } catch (error) {
      this.log(`[hive] Bee 关会话时扩展出错：${(error as Error).message}`);
    }
    session.dispose();
  }

  private async openSession(threadId: string | undefined): Promise<AgentSession> {
    const fingerprint = this.sessionConfigFingerprint();
    if (this.session) {
      if (
        threadId &&
        this.session.sessionId === threadId &&
        this.sessionFingerprint === fingerprint
      )
        return this.session;
      // Bridge 要新会话（第一次、或会话失效后），或配置变了：换掉旧的（配置变了的按 threadId 接着聊）
      await this.disposeSession(threadId ? "reload" : "new");
    }
    const { sdk, runtime } = await this.ensureRuntime();
    const internals = await (this.dependencies.loadInternals ?? loadPiInternals)();
    const { cwd, access, hive } = this.options;
    const paths = this.paths();
    const agentDir = paths.dir;
    // 只看人自己的设置（项目的 .pi/settings.json 不能替自己决定信不信、会话放哪）：和 pi 的 startupSettingsManager 一样
    const userSettings = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    if (!this.themed) {
      this.themed = true;
      try {
        sdk.initTheme(userSettings.getTheme(), false);
      } catch {
        // 扩展用不上主题也能跑
      }
    }
    // 会话目录照 pi：PI_CODING_AGENT_SESSION_DIR > settings.json 的 sessionDir > 按工作目录分的默认目录
    const envSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
    const sessionDir =
      (envSessionDir ? piExpandPath(envSessionDir) : undefined) ??
      userSettings.getSessionDir() ??
      piSessionDir(paths.sessions, cwd);
    let sessionManager;
    if (threadId) {
      const file = sdk.SessionManager.findById(cwd, threadId, sessionDir);
      if (!file || !existsSync(file))
        throw new AgentSessionInvalidError(`找不到 Bee 的会话 ${threadId}（${sessionDir}）`);
      sessionManager = sdk.SessionManager.open(file, sessionDir, cwd);
    } else {
      sessionManager = sdk.SessionManager.create(cwd, sessionDir);
    }

    // 项目信任照 pi 的命令行：这个进程里定过的、trust.json 里存的、项目里没有要信任的资源就信；
    // 都没有才在加载时问（resolveProjectTrust）
    const store = new sdk.ProjectTrustStore(agentDir);
    const needsTrust = sdk.hasTrustRequiringProjectResources(cwd);
    const cached = this.projectTrust.get(cwd);
    const resolveTrust = needsTrust && cached === undefined;
    const projectTrusted = resolveTrust ? false : (cached ?? store.get(cwd) ?? !needsTrust);
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted });

    const hiveEntry: McpServerEntry = {
      name: HIVE_MCP_NAME,
      source: "superhive",
      scope: "extension",
      config: {
        url: hiveMcpUrl(hive),
        headers: hiveMcpHeaders(hive),
        // 直接把工具声明给模型（不经 codemode / tool_search），第一轮会等它连上
        exposure: "direct",
        description: "SuperHive 房间协作：读消息和附件、委派、白板、提问、定时",
      },
    };
    const load = internals.loadMcpConfig;
    if (!load)
      this.log(
        "[hive] 这个 pi 版本里找不到 loadMcpConfig：mcp.json 交给 pi 自己读，Hive MCP 改用登记的方式连",
      );
    const mcp = sdk.createMcpExtension({
      ...(load ? { loadConfig: (ctx) => this.mcpServers(load, ctx, hiveEntry) } : {}),
      logPath: paths.mcpLog,
      // 不替人开浏览器（Bee 多半在后台跑，人不一定在这台电脑前）：登录链接发到 Hive 里（askSignInRedirect）
      openUrl: () => undefined,
      ...(this.dependencies.mcpTransport
        ? { createTransport: this.dependencies.mcpTransport }
        : {}),
      startupWaitMs: this.dependencies.mcpStartupWaitMs ?? 10_000,
    });
    const services = await sdk.createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager,
      modelRuntime: runtime,
      resourceLoaderOptions: {
        // pi 命令行自带的扩展（llama.cpp 那个 SDK 没导出，见文档）：可以在 settings.json 里用 -builtin:<名字> 关掉，
        // 别的扩展注册了同名的工具或命令就让位，和 pi 一样
        extensionFactories: [
          {
            name: SUPERHIVE_EXTENSION,
            factory: this.hiveExtension(load ? undefined : hiveEntry),
            hidden: true,
          },
          { name: GUARD_EXTENSION, factory: this.guardExtension(), hidden: true },
          {
            name: "codemode",
            factory: sdk.createCodemodeExtension(),
            replaceable: true,
            builtin: true,
          },
          {
            name: "tool-search",
            factory: sdk.createToolSearchExtension(),
            replaceable: true,
            builtin: true,
          },
          { name: "mcp", factory: mcp, replaceable: true, builtin: true },
        ],
        extensionsOverride: hiveExtensionsFirst,
        // 装缺的 pi 包时 npm / git 的输出不直接打到 Bridge 的输出里，进度写进日志
        packageCommandOutput: "capture",
        onPackageProgress: (event) => {
          if (event.type === "start" && event.message) this.log(`[hive] Bee：${event.message}`);
        },
      },
      ...(resolveTrust
        ? {
            resourceLoaderReloadOptions: {
              resolveProjectTrust: async ({ extensionsResult }) => {
                const { trusted, answered } = await this.resolveProjectTrust(sdk, internals, {
                  cwd,
                  store,
                  extensionsResult,
                  defaultProjectTrust: userSettings.getDefaultProjectTrust(),
                });
                if (answered) this.projectTrust.set(cwd, trusted);
                return trusted;
              },
            },
          }
        : {}),
    });
    for (const diagnostic of services.diagnostics)
      this.log(`[hive] Bee ${diagnostic.type}：${diagnostic.message}`);
    for (const error of settingsManager.drainErrors())
      this.log(`[hive] Bee 的设置读不了（${error.path ?? error.scope}）：${error.error.message}`);
    const extensions = services.resourceLoader.getExtensions();
    for (const { path: where, error } of extensions.errors)
      this.log(`[hive] Bee 扩展 ${where} 加载失败：${error}`);
    for (const { path: where, warning } of extensions.warnings ?? [])
      this.log(`[hive] Bee 扩展 ${where}：${warning}`);
    if (!extensions.extensions.some((extension) => extension.path === `${BUILTIN_PREFIX}mcp`))
      this.log(
        "[hive] 内置的 MCP 扩展被关掉或顶替了：mcp.json 和 Hive MCP 交给替代它的扩展（或者都连不上）",
      );

    const { session } = await sdk.createAgentSessionFromServices({
      services,
      sessionManager,
      ...piToolOptions(access),
    });
    const base = session.extensionRunner.getUIContext();
    this.session = session;
    this.sessionFingerprint = fingerprint;
    this.hiveToolsReported = false;
    try {
      await session.bindExtensions({
        uiContext: this.hiveUi(base),
        mode: "rpc",
        onError: (error) =>
          this.log(
            `[hive] Bee 扩展 ${error.extensionPath} 处理 ${error.event} 出错：${error.error}`,
          ),
      });
    } catch (error) {
      await this.disposeSession("quit");
      throw error;
    }
    return session;
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    if (this.turn || this.current)
      throw new Error("Bee 已有进行中的回合，请等它结束后再发起新回合。");
    if (input.signal?.aborted) throw new AgentCancelledError();
    this.current = input;
    try {
      return await this.runTurn(input);
    } finally {
      this.current = undefined;
      this.checkedCalls.clear();
    }
  }

  private async runTurn(input: AgentReplyInput): Promise<AgentReply> {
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
    // 上一轮结束后才报要登录的 MCP 服务：这一轮接着问
    for (const name of this.pendingSignIns.splice(0)) void this.runSignIn(name);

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
      quota: quotaReporter(input.onQuota),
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
        // Hive 发来的是整理过的房间上下文，不是终端输入框里的一行：不当斜杠命令和提示模板展开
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
          // 按来源认 Hive 的工具：用户的 MCP 服务名字像 hive 的，工具名也会以 mcp__hive__ 开头
          const active = new Set(this.session.getActiveToolNames());
          const connected = this.session
            .getAllTools()
            .some((tool) => active.has(tool.name) && piToolKind(tool) === "hive");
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
        const kind = piToolKind(this.toolSource(event.toolName));
        const category = toolCategory(event.toolName, kind);
        if (category !== "read" && category !== "search") turn.executed = true;
        if (turn.tools.size < 1024) {
          const step: TraceStep = {
            id: event.toolCallId,
            kind: "tool",
            tool: category,
            name: event.toolName,
            ...(kind === "hive" &&
            event.toolName === `${HIVE_TOOL_PREFIX}hive_message_send` &&
            args.progress === true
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
        this.progress(turn, toolProgress(event.toolName, kind, summary));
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
          tool:
            step?.tool ?? toolCategory(event.toolName, piToolKind(this.toolSource(event.toolName))),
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
          const compaction = piCompactionTokens(event.result);
          if (compaction) input.onCompacted?.(compaction);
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
    await this.disposeSession("quit");
  }
}

export function createPiResponder(
  options: PiResponderOptions,
  dependencies?: PiResponderDependencies,
): PiResponder {
  return new PiResponder(options, dependencies);
}
