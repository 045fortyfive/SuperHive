import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { headerQuota, quotaReporter } from "./quota.js";
import { independentProcessEnv } from "./agent-session-env.js";
import { classifyText } from "./failure.js";
import { hiveMcpHeaders, hiveMcpUrl, type HiveMcpConnection } from "./hive-mcp-config.js";
import { superhiveHome } from "./home-dir.js";
import type { AgentUsage, TraceStep } from "./hive-protocol.js";
import { ensurePiCliExtension, PI_CLI_HIVE_ENV, PI_CLI_MARK } from "./pi-cli-extension.js";
import {
  decidePiToolCall,
  piCompactionTokens,
  piDenyReason,
  piModelEfforts,
  piOtherTool,
  piOtherToolDetail,
  piToolKind,
  pickOption,
  piToolTargetPath,
  PI_WRITE_TOOLS,
  type PiToolKind,
  type PiToolSource,
} from "./pi-client.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  AgentTransientError,
  classifiedFailure,
  type AgentAccessMode,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";
import { appendTail, stderrHeadline } from "./runtime-stderr.js";
import { trackRuntimeProcess } from "./runtime-processes.js";
import { claudeToolSummary, ThinkingTrace } from "./trace.js";
import { UsageAccumulator } from "./usage.js";
import { commandFor } from "./windows-command.js";
import type { ModelEntry } from "./models-command.js";

/**
 * 用户自己装的 pi（provider picli，npm 包 @earendil-works/pi-coding-agent）：跑他 PATH 上的 `pi`，
 * 用他自己的版本和 ~/.pi 配置（模型、key、settings、扩展、skills、packages、AGENTS.md、提示词模板都照他的来）。
 * 和内置的 Bee 反过来：Bee 在 Bridge 进程里用随包的 pi SDK、数据在 ~/.superhive/bee；这里另起一个 pi 进程，
 * 不读写 Hive 给 Bee 的目录。
 *
 * 接法：`pi --mode rpc` 常驻（pi 官方给外部程序用的协议，JSONL 收发命令和事件），每轮一个 prompt，等 agent_settled。
 * - Hive 的工具和档位判断：启动时 `-e` 挂上 pi-cli-extension.ts 生成的扩展（只在这个进程里，不写进 ~/.pi），
 *   它把 Hive MCP 交给 pi 内置的 MCP 支持，每次调工具前借 RPC 的扩展对话框问 Bridge 放不放行（decidePiToolCall，
 *   和 Bee 同一套规则）。
 * - 只读档另外在命令行上去掉改文件、跑命令的内置工具（模型直接看不到），补上 grep、find、ls 搜索。
 * - 用户自己扩展弹的确认框、选择框、输入框接到 Hive 的审批和提问上，和 Bee 一样。
 * - 会话照 pi 自己的规矩存在他的 ~/.pi/agent/sessions 下，threadId 是 pi 的会话 ID；重启后用 --session-id 接着，
 *   终端里 `pi --session <id>` 也能接着看。
 */

/** 能接的最低版本：--tools 的 +name 写法、--tools 不再去掉 MCP 工具、agent_settled 带 aborted 都是 1.1.0 起 */
export const PI_CLI_MIN_VERSION = "1.1.0";

/** pi 的内置只读工具（只读档补上搜索：bash 被去掉了，没有它们就只能一个个读文件） */
const PI_SEARCH_TOOLS = ["grep", "find", "ls"] as const;

/**
 * 档位在命令行上的部分（权限判断本身在扩展的 tool_call 里，见 decidePiToolCall）：
 * - read-only：去掉 edit、write、bash、powershell（模型看不到），补上 grep、find、ls
 * - workspace、full：照用户自己的工具设置（defaultTools），不加不减
 */
export function piCliToolArgs(access: AgentAccessMode): string[] {
  if (access !== "read-only") return [];
  return [
    "--tools",
    PI_SEARCH_TOOLS.map((tool) => `+${tool}`).join(","),
    "--exclude-tools",
    PI_WRITE_TOOLS.join(","),
  ];
}

/** pi 认的会话 ID：字母、数字、.、_、-，首尾是字母或数字（pi 的 --session-id 规则） */
export function validPiSessionId(id: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/.test(id);
}

export function piCliArgs(options: {
  extension: string;
  access: AgentAccessMode;
  sessionId?: string;
  model?: string;
}): string[] {
  return [
    "--mode",
    "rpc",
    "-e",
    options.extension,
    ...(options.sessionId ? ["--session-id", options.sessionId] : []),
    ...(options.model ? ["--model", options.model] : []),
    ...piCliToolArgs(options.access),
  ];
}

/** 和 pi 进程通信的最小传输（测试注入假实现） */
export type PiRpcTransport = {
  write(line: string): void;
  onRecord(listener: (record: Record<string, unknown>) => void): void;
  onExit(
    listener: (exit: { code: number | null; signal: string | null; error?: Error }) => void,
  ): void;
  /** 最近的 stderr（找退出原因用） */
  stderr(): string;
  /** 关 stdin 请 pi 收尾退出，过一会儿还没退就 SIGTERM，再不退就 SIGKILL */
  close(): void;
};

export type PiRpcSpawn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    /** close() 以后等多久 SIGTERM、SIGTERM 以后再等多久 SIGKILL（毫秒，测试调短） */
    exitGraceMs?: { term: number; kill: number };
  },
) => PiRpcTransport;

/** 关掉 stdin 后等 pi 自己退出多久再 SIGTERM，SIGTERM 后再等多久 SIGKILL */
const PI_EXIT_GRACE_MS = { term: 5_000, kill: 3_000 };

/**
 * 默认传输：按 LF 切 JSONL（pi 的文档特意说明不要用 readline：它把 U+2028/U+2029 也当换行，而它们可以出现在
 * JSON 字符串里）。stderr 原样进这个 Agent 的日志，再留一段尾巴
 */
export const spawnPiRpc: PiRpcSpawn = (command, args, options) => {
  const resolved = commandFor(command, args);
  const child = spawn(resolved.command, resolved.args, {
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: independentProcessEnv(options.env),
  });
  trackRuntimeProcess(child);
  const recordListeners: Array<(record: Record<string, unknown>) => void> = [];
  const exitListeners: Array<
    (exit: { code: number | null; signal: string | null; error?: Error }) => void
  > = [];
  let tail = "";
  let exited = false;
  let closing = false;
  const grace = options.exitGraceMs ?? PI_EXIT_GRACE_MS;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (line: string) => {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!text.trim()) return;
    let record: unknown;
    try {
      record = JSON.parse(text);
    } catch {
      return;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) return;
    for (const listener of recordListeners) listener(record as Record<string, unknown>);
  };
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      emit(line);
    }
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
    tail = appendTail(tail, chunk.toString("utf8"));
  });
  child.stdin!.on("error", () => undefined);
  const finish = (exit: { code: number | null; signal: string | null; error?: Error }) => {
    if (exited) return;
    exited = true;
    buffer += decoder.end();
    if (buffer) emit(buffer);
    buffer = "";
    for (const listener of exitListeners) listener(exit);
  };
  child.on("error", (error) => finish({ code: null, signal: null, error }));
  child.on("close", (code, signal) => finish({ code, signal }));
  return {
    write(line) {
      if (!exited && child.stdin!.writable) child.stdin!.write(`${line}\n`);
    },
    onRecord(listener) {
      recordListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    stderr: () => tail,
    close() {
      if (exited || closing) return;
      closing = true;
      child.stdin!.end();
      // pi 收到 EOF 后要等 agent 空闲才退；开始收尾以后第一个 SIGTERM 它不理（进程管理器常把关 stdin 和
      // SIGTERM 一起发），扩展的 handler 卡住时也退不掉：先 SIGTERM，再不退就 SIGKILL，不留下进程
      const term = setTimeout(() => {
        if (exited) return;
        child.kill("SIGTERM");
        const kill = setTimeout(() => {
          if (!exited) child.kill("SIGKILL");
        }, grace.kill);
        kill.unref?.();
      }, grace.term);
      term.unref?.();
    },
  };
};

type PiModelInfo = {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<string, unknown>>;
  contextWindow?: number;
};

function modelInfo(value: unknown): PiModelInfo | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.provider !== "string") return undefined;
  return {
    id: record.id,
    provider: record.provider,
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(typeof record.reasoning === "boolean" ? { reasoning: record.reasoning } : {}),
    ...(record.thinkingLevelMap && typeof record.thinkingLevelMap === "object"
      ? { thinkingLevelMap: record.thinkingLevelMap as Partial<Record<string, unknown>> }
      : {}),
    ...(typeof record.contextWindow === "number" ? { contextWindow: record.contextWindow } : {}),
  };
}

/** get_available_models 的结果换成模型列表（provider/model-id，和 pi 的 --model 写法一样），默认模型排最前 */
export function parsePiCliModels(models: unknown, current?: unknown): ModelEntry[] {
  const list = Array.isArray(models) ? models.map(modelInfo).filter(Boolean) : [];
  const selected = modelInfo(current);
  const defaultId = selected ? `${selected.provider}/${selected.id}` : undefined;
  const entries: ModelEntry[] = [];
  const seen = new Set<string>();
  for (const model of list as PiModelInfo[]) {
    const id = `${model.provider}/${model.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      ...(model.name && model.name !== model.id ? { label: model.name } : {}),
      ...(id === defaultId ? { isDefault: true } : {}),
      efforts: piModelEfforts(model),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    });
  }
  return entries.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
}

/** 一来一回的 RPC 命令（按 id 对上回复） */
class PiRpc {
  private next = 0;
  private readonly pending = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private closedError: Error | undefined;

  constructor(private readonly transport: PiRpcTransport) {}

  /** 收到 response 时调用；不是对得上的回复返回 false */
  handleResponse(record: Record<string, unknown>): boolean {
    if (record.type !== "response" || typeof record.id !== "string") return false;
    const waiting = this.pending.get(record.id);
    if (!waiting) return true;
    this.pending.delete(record.id);
    clearTimeout(waiting.timer);
    if (record.success === false) {
      waiting.reject(
        new Error(
          typeof record.error === "string" ? record.error : `pi 拒绝了 ${String(record.command)}`,
        ),
      );
    } else waiting.resolve(record.data);
    return true;
  }

  request(command: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = `hive-${++this.next}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`pi 在 ${Math.round(timeoutMs / 1000)} 秒内没有回应 ${String(command.type)}`),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.transport.write(JSON.stringify({ ...command, id }));
    });
  }

  send(record: Record<string, unknown>) {
    this.transport.write(JSON.stringify(record));
  }

  fail(error: Error) {
    this.closedError = error;
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
      this.pending.delete(id);
    }
  }
}

type PiState = {
  sessionId?: string;
  messageCount?: number;
  model?: PiModelInfo;
  thinkingLevel?: string;
};

function stateOf(data: unknown): PiState {
  if (!data || typeof data !== "object") return {};
  const record = data as Record<string, unknown>;
  const model = modelInfo(record.model);
  return {
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(typeof record.messageCount === "number" ? { messageCount: record.messageCount } : {}),
    ...(model ? { model } : {}),
    ...(typeof record.thinkingLevel === "string" ? { thinkingLevel: record.thinkingLevel } : {}),
  };
}

/** pi 还在等答复的扩展对话框（Hive 扩展问的工具调用，或用户扩展问人的） */
type PendingUi = {
  method: string;
  toolCall: boolean;
  /** 关掉进程、pi 那边超时放弃时收回房间里的提问 */
  controller: AbortController;
  timer?: NodeJS.Timeout;
};

type Running = {
  transport: PiRpcTransport;
  rpc: PiRpc;
  sessionId: string | undefined;
  exited: boolean;
  exitReason?: string;
  /** 这个进程是这一轮新起的（开新会话时要把 Hive 的规则写进第一条消息） */
  fresh: boolean;
  pendingUi: Map<string, PendingUi>;
};

type ActiveTurn = {
  /** 这一轮跑在哪个 pi 进程上：旧进程晚退出、旧进程的对话框都不能算到这一轮头上 */
  running: Running;
  input: AgentReplyInput;
  usage: UsageAccumulator;
  quota: ReturnType<typeof quotaReporter>;
  cost: number;
  cancelled: boolean;
  executed: boolean;
  compacted: boolean;
  thinking: ThinkingTrace;
  thinkingStep: string | undefined;
  tools: Map<string, TraceStep>;
  toolKinds: Map<string, PiToolKind>;
  lastAssistant: Record<string, unknown> | undefined;
  firstOutputAt?: number;
  startedAt: number;
  settle: (error?: Error) => void;
};

export type PiCliResponderOptions = {
  command: string;
  cwd: string;
  hive: HiveMcpConnection;
  access: AgentAccessMode;
  /** 启动时指定的模型（provider/model-id 或 pi 能模糊匹配的名字）；每轮的 input.model 优先 */
  model?: string;
  log?: (line: string) => void;
};

export type PiCliResponderDependencies = {
  spawn?: PiRpcSpawn;
  /** 扩展文件放哪（默认 ~/.superhive/picli） */
  extensionDir?: string;
  /** 等 pi 回应控制命令的时限（毫秒），测试调短 */
  requestTimeoutMs?: number;
  /** 第一条命令要等 pi 启动完（加载扩展、包），给长一点 */
  startupTimeoutMs?: number;
  /** 找 pi 的 mcp.json 里叫 hive 的服务（默认读这台电脑上的，测试换掉） */
  hiveConflicts?: (cwd: string) => PiCliHiveConflict[];
};

const EXTENSION_TOOL = "pi 扩展";
/** 点了停止以后等 pi 自己停下多久，过了就关掉进程 */
const ABORT_GRACE_MS = 15_000;

function truncate(text: string, max: number): string {
  // 上游字段偶尔是 undefined：这里一律当空串，别让进度显示把整轮对话崩掉
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function splitTitle(title: string): { summary: string; rest?: string } {
  const lines = title.split("\n");
  const summary = lines[0]!.trim() || title.trim();
  const rest = lines.slice(1).join("\n").trim();
  return rest ? { summary, rest } : { summary };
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

const MCP_ATTENTION = "MCP servers need attention:";

/** pi 报的「MCP servers need attention」：每个服务一行「  名字: 状态」；不是这种通知返回 undefined */
export function piMcpAttention(
  message: string,
): Array<{ name: string; state: string }> | undefined {
  if (!message.startsWith(MCP_ATTENTION)) return undefined;
  const items: Array<{ name: string; state: string }> = [];
  for (const line of message.split("\n").slice(1)) {
    const item = /^\s{2}(.+?): (.+)$/.exec(line);
    if (item) items.push({ name: item[1]!, state: item[2]! });
  }
  return items;
}

function piMcpProgress(item: { name: string; state: string }): string {
  if (item.name === "config") return `pi 的 MCP 配置有问题：${item.state}`;
  if (item.state === "needs sign-in")
    return `MCP 服务「${item.name}」要登录：在这台电脑的终端里运行 pi mcp login ${item.name}`;
  return `MCP 服务「${item.name}」${item.state}`;
}

/**
 * pi 的 MCP 配置里占了 hive 这个名字的文件：pi 的 MCP 扩展按 mcp.json 优先，同名（- 和 _ 算一样）的条目会悄悄顶替
 * 扩展登记的 Hive MCP，停用的条目也算。读 $PI_CODING_AGENT_DIR（默认 ~/.pi/agent）/mcp.json 和项目的 .pi/mcp.json
 * （项目要受信任 pi 才读，这里读不出信没信，都算上：只用来说明原因，认不认 Hive 的工具看扩展核对的结果）。
 * 只算 pi 真会用的条目：写了 url 或 command 的；项目里只改开关、档位的条目（pi 的 override）要全局也有才算。
 * 写错了的条目 pi 报错跳过、顶替不了，不算，免得把真的 Hive 工具也当成第三方
 */
export type PiCliHiveConflict = { file: string; scope: "global" | "project" };

/** mcp.json 里叫 hive 的条目：server（写了 url 或 command）、override（只改开关这类，项目里用）、没有 */
function piCliHiveEntry(file: string): "server" | "override" | undefined {
  try {
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as {
      mcpServers?: unknown;
    };
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return undefined;
    let found: "server" | "override" | undefined;
    for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
      if (name.replace(/-/g, "_") !== "hive" || !value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.url === "string" || typeof entry.command === "string") return "server";
      if (entry.url === undefined && entry.command === undefined && entry.type === undefined)
        found = "override";
    }
    return found;
  } catch {
    return undefined;
  }
}

export function piCliHiveConflicts(
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; home?: string } = {},
): PiCliHiveConflict[] {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configured
    ? path.resolve(configured.replace(/^~(?=$|[/\\])/, home))
    : path.join(home, ".pi", "agent");
  const global = path.join(agentDir, "mcp.json");
  const project = path.join(cwd, ".pi", "mcp.json");
  const conflicts: PiCliHiveConflict[] = [];
  const inGlobal = piCliHiveEntry(global) === "server";
  if (inGlobal) conflicts.push({ file: global, scope: "global" });
  const inProject = piCliHiveEntry(project);
  if (inProject === "server" || (inProject === "override" && inGlobal))
    conflicts.push({ file: project, scope: "project" });
  return conflicts;
}

function toolPathsOf(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  return ["path", "file_path", "filePath"]
    .map((key) => record[key])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

export class PiCliResponder implements AgentResponder {
  private running: Running | undefined;
  private turn: ActiveTurn | undefined;
  private hiveToolsReported = false;
  /** pi 报的 Hive MCP 连不上的原因（MCP servers need attention 里 hive 那一行） */
  private hiveProblem: string | undefined;
  /** pi 的 mcp.json 里也有叫 hive 的服务的文件（会顶替 Hive 的） */
  private hiveConflicts: PiCliHiveConflict[] = [];
  private readonly log: (line: string) => void;
  private readonly spawnRpc: PiRpcSpawn;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;

  constructor(
    private readonly options: PiCliResponderOptions,
    private readonly dependencies: PiCliResponderDependencies = {},
  ) {
    this.log = options.log ?? ((line) => console.log(line));
    this.spawnRpc = dependencies.spawn ?? spawnPiRpc;
    this.requestTimeoutMs = dependencies.requestTimeoutMs ?? 30_000;
    this.startupTimeoutMs = dependencies.startupTimeoutMs ?? 180_000;
  }

  private extensionFile(): string {
    return ensurePiCliExtension(
      this.dependencies.extensionDir ?? path.join(superhiveHome(), "picli"),
    );
  }

  private start(sessionId: string | undefined, model: string | undefined): Running {
    const args = piCliArgs({
      extension: this.extensionFile(),
      access: this.options.access,
      ...(sessionId ? { sessionId } : {}),
      ...(model ? { model } : {}),
    });
    const transport = this.spawnRpc(this.options.command, args, {
      cwd: this.options.cwd,
      env: {
        [PI_CLI_HIVE_ENV]: JSON.stringify({
          url: hiveMcpUrl(this.options.hive),
          headers: hiveMcpHeaders(this.options.hive),
        }),
      },
    });
    const rpc = new PiRpc(transport);
    const running: Running = {
      transport,
      rpc,
      sessionId,
      exited: false,
      fresh: true,
      pendingUi: new Map(),
    };
    // 新进程里扩展会在第一轮开头再报一次 Hive 的工具连上没有
    this.resetHiveTools();
    transport.onRecord((record) => {
      if (rpc.handleResponse(record)) return;
      this.onRecord(running, record);
    });
    transport.onExit((exit) => {
      running.exited = true;
      const headline = stderrHeadline(transport.stderr());
      const reason = exit.error
        ? (exit.error as NodeJS.ErrnoException).code === "ENOENT"
          ? `找不到 pi 命令「${this.options.command}」：先装好 pi（npm i -g @earendil-works/pi-coding-agent）`
          : `pi 启动失败：${exit.error.message}`
        : `pi 进程退出了（${exit.signal ? `信号 ${exit.signal}` : `退出码 ${exit.code}`}）${headline ? `：${headline}` : ""}`;
      running.exitReason = reason;
      rpc.fail(new Error(reason));
      this.dropPendingUi(running);
      if (this.running === running) this.running = undefined;
      // 只结算跑在这个进程上的一轮：换会话、停不下来时关掉的旧进程晚退出，不能把新进程上的下一轮判成失败
      const turn = this.turn;
      if (turn && turn.running === running) {
        if (turn.cancelled) turn.settle(new AgentCancelledError());
        else if (turn.executed)
          turn.settle(
            new AgentExecutionUncertainError(`${reason}。这一轮已经执行过工具，结果不确定`),
          );
        else turn.settle(new AgentExecutionUncertainError(reason, { settled: true }));
      }
    });
    return running;
  }

  /** 开新进程、新会话时：扩展会重新加载、在第一轮开头再报一次 Hive 的工具，mcp.json 也会重读 */
  private resetHiveTools() {
    this.hiveToolsReported = false;
    this.hiveProblem = undefined;
    try {
      this.hiveConflicts = (this.dependencies.hiveConflicts ?? piCliHiveConflicts)(
        this.options.cwd,
      );
    } catch {
      this.hiveConflicts = [];
    }
  }

  private async stop(running: Running | undefined) {
    if (!running) return;
    if (this.running === running) this.running = undefined;
    // 关 stdin 之前先把 pi 还在等的对话框都答掉：pi 收尾时要等 agent 空闲，等着答复的 tool_call 不结束就永远退不掉
    this.answerPendingUi(running);
    running.rpc.fail(new Error("pi 进程已关闭"));
    running.transport.close();
  }

  /** 按「不放行 / 取消」答掉这个进程还开着的对话框，收回房间里对应的提问 */
  private answerPendingUi(running: Running) {
    for (const [id, pending] of [...running.pendingUi]) {
      this.answerUi(
        running,
        id,
        pending.toolCall
          ? { value: "deny:SuperHive 关掉了这个 pi 进程，这次调用没有执行" }
          : pending.method === "confirm"
            ? { confirmed: false }
            : { cancelled: true },
      );
      pending.controller.abort();
    }
  }

  /** 进程已经退了：不用再答，收回房间里的提问 */
  private dropPendingUi(running: Running) {
    for (const [id, pending] of [...running.pendingUi]) {
      running.pendingUi.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.controller.abort();
    }
  }

  /** 让 pi 进程落在 threadId 这个会话上（没有 threadId 就开新会话），返回会话状态 */
  private async openSession(input: AgentReplyInput): Promise<{ running: Running; state: PiState }> {
    const threadId = input.threadId;
    if (threadId && !validPiSessionId(threadId))
      throw new AgentSessionInvalidError(`会话 ID「${truncate(threadId, 60)}」不是 pi 的会话 ID`);
    let running = this.running;
    if (running && !running.exited && threadId && running.sessionId === threadId) {
      running.fresh = false;
      const state = stateOf(
        await running.rpc.request({ type: "get_state" }, this.requestTimeoutMs),
      );
      return { running, state };
    }
    if (running && !running.exited && !threadId) {
      // 已经在跑：开新会话不用重起进程
      const result = (await running.rpc.request({ type: "new_session" }, this.requestTimeoutMs)) as
        { cancelled?: boolean } | undefined;
      if (result?.cancelled) {
        this.log("[hive] pi 的扩展拦下了开新会话，重起 pi 进程");
        await this.stop(running);
      } else {
        // pi 开新会话会重建运行时、重新加载所有扩展（Hive 的也是），第一轮开头会再报一次 Hive 的工具
        this.resetHiveTools();
        const state = stateOf(
          await running.rpc.request({ type: "get_state" }, this.requestTimeoutMs),
        );
        running.sessionId = state.sessionId;
        running.fresh = true;
        return { running, state };
      }
    } else if (running) {
      await this.stop(running);
    }
    running = this.start(threadId, this.options.model);
    this.running = running;
    let state: PiState;
    try {
      state = stateOf(await running.rpc.request({ type: "get_state" }, this.startupTimeoutMs));
    } catch (error) {
      const exitReason = running.exitReason;
      await this.stop(running);
      // 启动时就退出（命令找不到、参数不认、配置写错）：重试也一样，直接说原因；没回应（卡住）才等一会儿再试
      if (exitReason) throw new AgentNonRetryableError(exitReason, { cause: error });
      throw new AgentTransientError(`pi 没能启动：${(error as Error).message}`, { cause: error });
    }
    if (threadId && (state.messageCount ?? 0) === 0) {
      // pi 找不到这个会话时会照这个 ID 新建一个空的：当成会话丢了，开新会话
      await this.stop(running);
      throw new AgentSessionInvalidError(`pi 里找不到会话 ${threadId}`);
    }
    running.sessionId = state.sessionId ?? threadId;
    return { running, state };
  }

  /** 这一轮要用的模型：provider/model-id 直接切；只写了 id 的在 pi 能用的模型里找 */
  private async applyModel(
    running: Running,
    requested: string,
    state: PiState,
  ): Promise<PiModelInfo | undefined> {
    const value = requested.trim();
    if (!value) return state.model;
    const current = state.model ? `${state.model.provider}/${state.model.id}` : undefined;
    if (value === current || value === state.model?.id) return state.model;
    let provider: string | undefined;
    let id: string | undefined;
    const slash = value.indexOf("/");
    if (slash > 0) {
      provider = value.slice(0, slash);
      id = value.slice(slash + 1);
    } else {
      const data = (await running.rpc.request(
        { type: "get_available_models" },
        this.requestTimeoutMs,
      )) as { models?: unknown } | undefined;
      const models = (Array.isArray(data?.models) ? data.models : [])
        .map(modelInfo)
        .filter((model): model is PiModelInfo => Boolean(model));
      const found =
        models.find((model) => model.id === value && model.provider === state.model?.provider) ??
        models.find((model) => model.id === value);
      if (!found)
        throw new AgentNonRetryableError(
          `pi 里没有模型「${value}」：在终端里跑 pi --list-models 看能用哪些，或者在 Agent 设置里换一个`,
        );
      provider = found.provider;
      id = found.id;
    }
    try {
      return modelInfo(
        await running.rpc.request(
          { type: "set_model", provider, modelId: id },
          this.requestTimeoutMs,
        ),
      );
    } catch (error) {
      throw new AgentNonRetryableError(`pi 换不到模型「${value}」：${(error as Error).message}`, {
        cause: error,
      });
    }
  }

  private async applyEffort(running: Running, input: AgentReplyInput) {
    const effort = input.effort;
    if (!effort) return;
    let levels: string[] | undefined;
    try {
      const data = (await running.rpc.request(
        { type: "get_available_thinking_levels" },
        this.requestTimeoutMs,
      )) as { levels?: unknown } | undefined;
      levels = Array.isArray(data?.levels)
        ? data.levels.filter((level): level is string => typeof level === "string")
        : undefined;
    } catch {
      levels = undefined;
    }
    if (levels && !levels.includes(effort)) {
      input.onEffortIgnored?.(effort, levels);
      return;
    }
    try {
      await running.rpc.request(
        { type: "set_thinking_level", level: effort },
        this.requestTimeoutMs,
      );
    } catch (error) {
      this.log(`[hive] pi 没能切到思考强度 ${effort}：${(error as Error).message}`);
      input.onEffortIgnored?.(effort, levels ?? []);
    }
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    if (this.turn) throw new Error("pi 已有进行中的回合，请等它结束后再发起新回合。");
    if (input.signal?.aborted) throw new AgentCancelledError();
    const startedAt = Date.now();
    input.onRuntimeEvent?.({ kind: "capabilities", observability: "full", usage: true });
    input.onRuntimeEvent?.({ kind: "activity", phase: "starting" });
    const { running, state: opened } = await this.openSession(input);
    let state = opened;
    if (state.sessionId) input.onSession?.(state.sessionId);
    if (input.signal?.aborted) throw new AgentCancelledError();
    const model = input.model ? await this.applyModel(running, input.model, state) : state.model;
    if (!model)
      throw new AgentNonRetryableError(
        "pi 还没有可用的模型：在终端里跑 pi，用 /login 登录或配好 API key，再选一个模型",
      );
    await this.applyEffort(running, input);
    if (input.effort) {
      try {
        state = {
          ...state,
          ...stateOf(await running.rpc.request({ type: "get_state" }, this.requestTimeoutMs)),
        };
      } catch {
        // 只是为了记下思考强度
      }
    }

    let settle!: (error?: Error) => void;
    const settled = new Promise<void>((resolve, reject) => {
      settle = (error) => (error ? reject(error) : resolve());
    });
    // 还没等到 settled 之前进程就退了：先接住，免得成为未处理的 rejection（下面 await 时照样拿到）
    settled.catch(() => undefined);
    const turn: ActiveTurn = {
      running,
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
      toolKinds: new Map(),
      lastAssistant: undefined,
      startedAt,
      settle: (error) => settle(error),
    };
    turn.usage.setModel(`${model.provider}/${model.id}`);
    if (model.contextWindow) turn.usage.setContextWindow(model.contextWindow);
    if (state.thinkingLevel) turn.usage.setEffort(state.thinkingLevel);
    this.turn = turn;
    let abortTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      turn.cancelled = true;
      running.rpc.request({ type: "abort" }, this.requestTimeoutMs).catch(() => undefined);
      // 停不下来（扩展卡住、老版本不报 agent_settled）：等一会儿就关掉这个 pi 进程，按已停止结束
      abortTimer = setTimeout(() => {
        void this.stop(running);
        turn.settle(new AgentCancelledError());
      }, ABORT_GRACE_MS);
      abortTimer.unref?.();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    // 新会话（或人要求重发规则）时把 Hive 的规则放在这条消息最前面，和其它只能写进用户消息的运行时一样
    const message =
      (running.fresh && (state.messageCount ?? 0) === 0) || input.refreshInstructions
        ? `${input.instructions}\n\n---\n\n${input.prompt}`
        : input.prompt;
    try {
      let disposition: unknown;
      try {
        const data = (await running.rpc.request(
          { type: "prompt", message },
          this.startupTimeoutMs,
        )) as { disposition?: unknown } | undefined;
        disposition = data?.disposition;
      } catch (error) {
        if (turn.cancelled) throw new AgentCancelledError();
        const reason = (error as Error).message;
        const failure = classifiedFailure(classifyText(reason), reason, running.sessionId, false);
        throw failure ?? new AgentTransientError(`pi 没能开始这一轮：${reason}`, { cause: error });
      }
      if (disposition === "handled")
        throw new AgentNonRetryableError("pi 的扩展把这条消息当成命令处理掉了，没有开始这一轮");
      await settled;
      return this.finish(turn, running);
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
      turn.thinking.endAll();
      input.signal?.removeEventListener("abort", onAbort);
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

  private finish(turn: ActiveTurn, running: Running): AgentReply {
    const last = turn.lastAssistant as
      | {
          stopReason?: string;
          errorMessage?: string;
          content?: Array<{ type?: string; text?: string }>;
        }
      | undefined;
    if (turn.cancelled || last?.stopReason === "aborted") throw new AgentCancelledError();
    if (last?.stopReason === "error") {
      const reason = truncate(last.errorMessage ?? "模型服务返回了错误", 500);
      const failure = classifiedFailure(
        classifyText(reason),
        reason,
        running.sessionId,
        turn.executed,
      );
      if (failure) throw failure;
      if (turn.executed)
        throw new AgentExecutionUncertainError(`pi 这一轮中途出错：${reason}`, { settled: true });
      throw new Error(`pi 这一轮出错：${reason}`);
    }
    const text = (last?.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text!)
      .join("")
      .trim();
    if (!text) throw new Error("pi 没有返回可发送的文本。");
    return {
      text,
      ...(running.sessionId ? { threadId: running.sessionId } : {}),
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

  private progress(turn: ActiveTurn | undefined, text: string | undefined) {
    if (!text || !turn) return;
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

  private onRecord(running: Running, record: Record<string, unknown>) {
    if (record.type === "extension_ui_request") {
      this.onUiRequest(running, record).catch((error: unknown) => {
        this.log(`[hive] 处理 pi 扩展的请求出错：${(error as Error).message}`);
      });
      return;
    }
    const turn = this.turn;
    if (!turn || this.running !== running || turn.running !== running) return;
    this.onEvent(turn, record);
  }

  /** 跑在这个进程上的一轮（别的进程上的轮次、没有轮次都返回 undefined） */
  private turnOf(running: Running): ActiveTurn | undefined {
    const turn = this.turn;
    return turn && turn.running === running ? turn : undefined;
  }

  private respond(running: Running, id: unknown, payload: Record<string, unknown>) {
    if (typeof id !== "string") return;
    running.rpc.send({ type: "extension_ui_response", id, ...payload });
  }

  /** 答一个还在等的对话框（已经答过、关进程时答掉了、pi 那边超时放弃了的不再答） */
  private answerUi(running: Running, id: string, payload: Record<string, unknown>) {
    const pending = running.pendingUi.get(id);
    if (!pending) return;
    running.pendingUi.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    this.respond(running, id, payload);
  }

  private async onUiRequest(running: Running, request: Record<string, unknown>) {
    const method = typeof request.method === "string" ? request.method : "";
    const title = typeof request.title === "string" ? request.title : "";
    if (method === "notify") {
      this.onNotify(running, request);
      return;
    }
    if (method === "setStatus") {
      if (typeof request.statusText === "string" && request.statusText)
        this.log(
          `[hive] pi 扩展状态 ${String(request.statusKey)}：${truncate(request.statusText, 200)}`,
        );
      return;
    }
    if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor")
      return;
    if (typeof request.id !== "string") return;
    const id = request.id;
    const toolCall = method === "input" && title === `${PI_CLI_MARK}tool_call`;
    const pending: PendingUi = { method, toolCall, controller: new AbortController() };
    running.pendingUi.set(id, pending);
    // pi 那边设了时限的对话框：到点 pi 自己按默认值收起，这边跟着收回房间里的提问
    const timeout =
      typeof request.timeout === "number" && request.timeout > 0 ? request.timeout : 0;
    if (timeout) {
      pending.timer = setTimeout(() => {
        if (running.pendingUi.get(id) !== pending) return;
        running.pendingUi.delete(id);
        pending.controller.abort();
        this.log(`[hive] pi 的扩展对话框「${truncate(title, 80)}」到时限收起了，收回房间里的提问`);
      }, timeout);
      pending.timer.unref?.();
    }
    const turn = this.turnOf(running);
    const signals = [pending.controller.signal, ...(turn?.input.signal ? [turn.input.signal] : [])];
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]!;
    if (toolCall) {
      const answer = await this.decideToolCall(
        running,
        typeof request.placeholder === "string" ? request.placeholder : "",
        signal,
      ).catch((error: Error) => `deny:SuperHive 判断权限时出错：${error.message}`);
      this.answerUi(running, id, { value: answer });
      return;
    }
    try {
      this.answerUi(running, id, await this.askForExtension(turn, method, title, request, signal));
    } catch (error) {
      this.log(`[hive] 转交 pi 扩展的提问失败：${(error as Error).message}`);
      this.answerUi(running, id, method === "confirm" ? { confirmed: false } : { cancelled: true });
    }
  }

  private onNotify(running: Running, request: Record<string, unknown>) {
    const message = typeof request.message === "string" ? request.message : "";
    if (message.startsWith(`${PI_CLI_MARK}quota `)) {
      const turn = this.turnOf(running);
      if (turn?.input.onQuota) {
        try {
          const headers: unknown = JSON.parse(message.slice(`${PI_CLI_MARK}quota `.length));
          turn.quota(headerQuota(headers));
        } catch {
          // 非法扩展消息不影响本轮，也不把原文写入日志。
        }
      }
      return;
    }
    if (message.startsWith(`${PI_CLI_MARK}hive-tools `)) {
      this.onHiveTools(running, message.slice(`${PI_CLI_MARK}hive-tools `.length));
      return;
    }
    const type =
      request.notifyType === "error" || request.notifyType === "warning"
        ? request.notifyType
        : "info";
    this.log(
      `[hive] pi ${type === "error" ? "报错" : type === "warning" ? "提醒" : "消息"}：${message}`,
    );
    const turn = this.turnOf(running);
    const mcp = piMcpAttention(message);
    if (mcp) {
      for (const item of mcp) {
        if (item.name === "hive") {
          if (this.running === running) this.hiveProblem = item.state;
        } else this.progress(turn, truncate(piMcpProgress(item), 160));
      }
      return;
    }
    if (type !== "info") this.progress(turn, truncate(message, 160));
  }

  /** 用户扩展弹的确认框、选择框、输入框：确认框变成审批，其余变成房间里的提问。返回给 pi 的答复 */
  private async askForExtension(
    turn: ActiveTurn | undefined,
    method: string,
    title: string,
    request: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const input = turn?.input;
    if (method === "confirm") {
      const approve = input?.requestApproval;
      if (!approve) {
        this.log(`[hive] pi 的扩展要人确认「${truncate(title, 80)}」，现在没法问，按否`);
        return { confirmed: false };
      }
      const { summary, rest } = splitTitle(title);
      const detail = [rest, typeof request.message === "string" ? request.message : ""]
        .filter(Boolean)
        .join("\n\n");
      const confirmed = await approve({
        tool: EXTENSION_TOOL,
        summary,
        ...(detail ? { detail } : {}),
        signal,
      }).catch(() => false);
      return { confirmed: confirmed && !signal.aborted };
    }
    const ask = input?.askHuman;
    if (!ask) {
      this.log(`[hive] pi 的扩展要问人「${truncate(title, 80)}」，现在没法问，当没人回答`);
      return { cancelled: true };
    }
    const { summary, rest } = splitTitle(title);
    const base = { tool: EXTENSION_TOOL, summary, signal };
    let answer: string | undefined;
    if (method === "select") {
      const options = Array.isArray(request.options)
        ? request.options.filter((option): option is string => typeof option === "string")
        : [];
      if (options.length === 0) answer = undefined;
      else if (options.length <= 10 && options.length >= 2)
        answer = await ask({ ...base, ...(rest ? { detail: rest } : {}), choices: options });
      else if (options.length === 1) {
        const none = "都不选";
        const picked = await ask({
          ...base,
          ...(rest ? { detail: rest } : {}),
          choices: [options[0]!, none],
        });
        answer = picked === options[0] ? picked : undefined;
      } else {
        const list = options.map((option, index) => `${index + 1}. ${option}`).join("\n");
        answer = pickOption(
          options,
          await ask({
            ...base,
            detail: [rest, `回复编号或选项原文：\n${list}`].filter(Boolean).join("\n\n"),
          }),
        );
      }
    } else {
      const hint =
        method === "editor"
          ? typeof request.prefill === "string" && request.prefill
            ? `原来的内容：\n${request.prefill}`
            : undefined
          : typeof request.placeholder === "string" && request.placeholder
            ? `格式参考：${request.placeholder}`
            : undefined;
      const detail = [rest, hint].filter(Boolean).join("\n\n");
      answer = await ask({ ...base, ...(detail ? { detail } : {}) });
    }
    return answer === undefined || signal.aborted ? { cancelled: true } : { value: answer };
  }

  private onHiveTools(running: Running, payload: string) {
    if (this.hiveToolsReported || this.running !== running) return;
    const turn = this.turnOf(running);
    if (!turn) return;
    this.hiveToolsReported = true;
    let status: { connected?: unknown; problem?: unknown; replaced?: unknown } = {};
    try {
      status = JSON.parse(payload) as typeof status;
    } catch {
      // 读不懂按没连上
    }
    const connected = status.connected === true;
    const conflict = this.hiveConflicts[0]?.file;
    try {
      turn.input.onHiveTools?.(
        connected ? "connected" : "unavailable",
        connected
          ? undefined
          : typeof status.problem === "string" && status.problem
            ? `pi 没有连上 Hive MCP：${status.problem}`
            : status.replaced === true || conflict
              ? `pi 的 MCP 配置${conflict ? `（${conflict}）` : ""}里也有一个叫 hive 的服务，顶替了 Hive 的协作工具：把那个服务改个名字，这个 Agent 才能用 Hive 的工具`
              : this.hiveProblem
                ? `pi 没有连上 Hive MCP：${this.hiveProblem}`
                : "pi 没有连上 Hive MCP（pi 里可能装了替换内置 MCP 的扩展）",
      );
    } catch (error) {
      this.log(`[hive] 报告 Hive 工具状态出错：${(error as Error).message}`);
    }
  }

  /** 扩展转来的一次工具调用：按档位裁决，要人批的在房间里问。返回 "allow" 或 "deny:<原因>" */
  private async decideToolCall(
    running: Running,
    payload: string,
    signal: AbortSignal,
  ): Promise<string> {
    let call: {
      toolName?: unknown;
      input?: unknown;
      sourceInfo?: { path?: unknown };
      namespace?: { name?: unknown; aliases?: unknown };
      hive?: unknown;
    };
    try {
      call = JSON.parse(payload) as typeof call;
    } catch {
      return "deny:SuperHive 读不懂这次工具调用";
    }
    if (!call || typeof call.toolName !== "string") return "deny:SuperHive 读不懂这次工具调用";
    const source: PiToolSource = {
      name: call.toolName,
      ...(typeof call.sourceInfo?.path === "string"
        ? { sourceInfo: { path: call.sourceInfo.path } }
        : {}),
      ...(typeof call.namespace?.name === "string"
        ? {
            namespace: {
              name: call.namespace.name,
              ...(Array.isArray(call.namespace.aliases)
                ? {
                    aliases: call.namespace.aliases.filter(
                      (alias): alias is string => typeof alias === "string",
                    ),
                  }
                : {}),
            },
          }
        : {}),
    };
    const kind = this.toolKind(source, call.hive === true);
    const { access, cwd } = this.options;
    const decision = decidePiToolCall(access, cwd, call.toolName, call.input, { kind });
    if (decision === "allow") return "allow";
    const other = piOtherTool(source, kind);
    if (decision === "deny") return `deny:${piDenyReason(access, cwd, false, other)}`;
    const turn = this.turnOf(running);
    const approve = turn && !turn.cancelled ? turn.input.requestApproval : undefined;
    if (!turn || !approve || signal.aborted) {
      this.log(`[hive] pi 请求的操作超出 --access ${access}，已拒绝：${call.toolName}`);
      return `deny:${piDenyReason(access, cwd, false, other)}`;
    }
    const args = (call.input && typeof call.input === "object" ? call.input : {}) as Record<
      string,
      unknown
    >;
    const summary = truncate(claudeToolSummary(call.toolName, args), 300) || call.toolName;
    let detail: string | undefined;
    if (other) {
      detail = piOtherToolDetail(other, truncate(JSON.stringify(call.input ?? {}), 600));
    } else {
      // 批准单上写 pi 实际要写的位置（"~/.zshrc" 写成主目录下的完整路径），算不出来的照原样
      const paths = toolPathsOf(call.input).map(
        (target) => piToolTargetPath(target, cwd) ?? target,
      );
      if (paths.length) detail = `涉及：${paths.slice(0, 5).join("、")}`;
    }
    const approved = await approve({
      tool: call.toolName,
      summary,
      ...(detail ? { detail } : {}),
      signal,
    }).catch(() => false);
    if (turn.cancelled || signal.aborted) return `deny:${piDenyReason(access, cwd, true, other)}`;
    return approved ? "allow" : `deny:${piDenyReason(access, cwd, true, other)}`;
  }

  /**
   * 这次调用的工具是谁的。比 Bee 多两道：
   * - 拿不到来源（扩展在 pi 里找不到这个工具）时不按名字猜，当不认识的工具交人批
   * - mcp__hive 命名空间、来源 builtin:mcp 的，还要扩展核对过确实是我们登记的那个 Hive MCP（mcp.json 里同名的
   *   hive 会顶替它，命名空间和来源都一样），pi 的全局 mcp.json 里也没有叫 hive 的服务；不然按第三方算
   */
  private toolKind(source: PiToolSource, verifiedHive: boolean): PiToolKind {
    if (!source.sourceInfo) return "unknown";
    const kind = piToolKind(source);
    if (kind !== "hive") return kind;
    // 项目的 .pi/mcp.json 要项目受信任 pi 才读，读没读这边不知道，只看扩展核对的结果
    const globalConflict = this.hiveConflicts.some((conflict) => conflict.scope === "global");
    return verifiedHive && !globalConflict ? "hive" : "third-party";
  }

  private onEvent(turn: ActiveTurn, event: Record<string, unknown>) {
    const input = turn.input;
    switch (event.type) {
      case "message_update": {
        const update = (event.assistantMessageEvent ?? {}) as { type?: string; delta?: string };
        turn.firstOutputAt ??= Date.now();
        if (update.type === "thinking_start" || update.type === "thinking_delta") {
          if (!turn.thinkingStep) {
            turn.thinkingStep = `thinking:${turn.tools.size}:${Date.now()}`;
            input.onRuntimeEvent?.({ kind: "activity", phase: "thinking" });
            this.progress(turn, "思考中");
          }
          turn.thinking.start(turn.thinkingStep);
          if (update.type === "thinking_delta" && typeof update.delta === "string")
            turn.thinking.append(turn.thinkingStep, update.delta);
        } else if (update.type === "thinking_end") {
          this.endThinking(turn);
        }
        return;
      }
      case "message_end": {
        const message = (event.message ?? {}) as {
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
        turn.lastAssistant = message as Record<string, unknown>;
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
        const content = Array.isArray(message.content) ? message.content : [];
        const hasTool = content.some((block) => block.type === "toolCall");
        const said = content
          .filter((block) => block.type === "text" && block.text?.trim())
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
        const name = typeof event.toolName === "string" ? event.toolName : "tool";
        const callId =
          typeof event.toolCallId === "string" ? event.toolCallId : `${name}:${Date.now()}`;
        const args = (event.args && typeof event.args === "object" ? event.args : {}) as Record<
          string,
          unknown
        >;
        const summary = claudeToolSummary(name, args);
        // RPC 事件里没有工具的来源：按名字认（mcp__hive__ 开头算 Hive 的，只用来分类显示，权限另有扩展按来源判断）
        const kind = piToolKind({ name });
        turn.toolKinds.set(callId, kind);
        const category = toolCategory(name, kind);
        if (category !== "read" && category !== "search") turn.executed = true;
        if (turn.tools.size < 1024) {
          const step: TraceStep = {
            id: callId,
            kind: "tool",
            tool: category,
            name,
            ...(kind === "hive" && name === "mcp__hive__hive_message_send" && args.progress === true
              ? { hiveProgress: true as const }
              : {}),
            summary,
            status: "running",
            startedAt: new Date().toISOString(),
          };
          turn.tools.set(callId, step);
          this.trace(turn, step);
        }
        input.onRuntimeEvent?.({ kind: "activity", phase: "tool_running", tool: category });
        this.progress(turn, toolProgress(name, kind, summary));
        return;
      }
      case "tool_execution_end": {
        const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
        const step = turn.tools.get(callId);
        if (step)
          this.trace(turn, {
            ...step,
            status: event.isError ? "error" : "ok",
            endedAt: new Date().toISOString(),
          });
        const name = typeof event.toolName === "string" ? event.toolName : "tool";
        input.onRuntimeEvent?.({
          kind: "activity",
          phase: "tool_completed",
          tool:
            step?.tool ?? toolCategory(name, turn.toolKinds.get(callId) ?? piToolKind({ name })),
        });
        return;
      }
      case "auto_retry_start": {
        const attempt = typeof event.attempt === "number" ? event.attempt : 1;
        const delayMs = typeof event.delayMs === "number" ? event.delayMs : 0;
        input.onRuntimeEvent?.({
          kind: "provider_error",
          retryAttempt: attempt,
          retryInMs: delayMs,
        });
        this.progress(
          turn,
          `模型服务出错，${Math.max(1, Math.round(delayMs / 1000))} 秒后第 ${attempt} 次重试：${truncate(String(event.errorMessage ?? ""), 120)}`,
        );
        return;
      }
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
      case "agent_settled":
        turn.settle();
        return;
      default:
        return;
    }
  }

  async steer(prompt: string): Promise<boolean> {
    const running = this.running;
    const turn = this.turn;
    if (!running || running.exited || !turn || turn.cancelled) return false;
    try {
      const data = (await running.rpc.request(
        { type: "steer", message: prompt },
        this.requestTimeoutMs,
      )) as { disposition?: unknown } | undefined;
      // 老版本没有 disposition：成功就算排上了
      return data?.disposition === undefined || data.disposition === "queued";
    } catch (error) {
      this.log(`[hive] pi 注入消息失败：${(error as Error).message}`);
      return false;
    }
  }

  async close(): Promise<void> {
    await this.stop(this.running);
  }
}

export function createPiCliResponder(
  options: PiCliResponderOptions,
  dependencies?: PiCliResponderDependencies,
): PiCliResponder {
  return new PiCliResponder(options, dependencies);
}

/**
 * hive models --provider picli：起一个不存会话、不连 MCP 的 pi（照样加载他的扩展，扩展登记的服务商也算），
 * 问 get_available_models 和当前默认模型
 */
export async function listPiCliModels(options: {
  command: string;
  cwd: string;
  spawn?: PiRpcSpawn;
  timeoutMs?: number;
}): Promise<ModelEntry[]> {
  const transport = (options.spawn ?? spawnPiRpc)(
    options.command,
    ["--mode", "rpc", "--no-session", "--no-mcp"],
    { cwd: options.cwd, env: {} },
  );
  const rpc = new PiRpc(transport);
  let exitReason: string | undefined;
  transport.onRecord((record) => {
    rpc.handleResponse(record);
  });
  transport.onExit((exit) => {
    const headline = stderrHeadline(transport.stderr());
    exitReason = exit.error
      ? (exit.error as NodeJS.ErrnoException).code === "ENOENT"
        ? `找不到 pi 命令「${options.command}」`
        : exit.error.message
      : `pi 退出了（退出码 ${exit.code}）${headline ? `：${headline}` : ""}`;
    rpc.fail(new Error(exitReason));
  });
  const timeout = options.timeoutMs ?? 60_000;
  try {
    const state = (await rpc.request({ type: "get_state" }, timeout)) as
      { model?: unknown } | undefined;
    const data = (await rpc.request({ type: "get_available_models" }, timeout)) as
      { models?: unknown } | undefined;
    return parsePiCliModels(data?.models, state?.model);
  } catch (error) {
    throw new Error(exitReason ?? (error as Error).message, { cause: error });
  } finally {
    transport.close();
  }
}
