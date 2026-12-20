import {
  AcpResponder,
  type AcpPreToolHook,
  type AcpResponderDependencies,
  type AcpToolCall,
} from "./acp-responder.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";
import { grokQuota } from "./quota.js";

/**
 * Grok Build（xAI 的 grok CLI）走 ACP：`grok agent stdio`。本机实测 grok 1.0.98：
 * - 默认模式下只有跑命令会发 session/request_permission；写文件（write、search_replace）、调 MCP 工具都不问，
 *   连工作区外也直接写。拒绝权限请求还会让整轮结束（stopReason cancelled，PermissionRejected）。
 * - agent 模式不认 --sandbox、--permission-mode、--deny（放在 agent 前面也被忽略），环境变量 GROK_SANDBOX 也不管用。
 * 所以只读、工作区档用 grok 的 ACP 客户端钩子：打开会话时在 _meta["x.ai/hooks"] 登记 pre_tool_use，grok 每次执行
 * 工具前回调 _x.ai/hooks/run，由 Hive 按档位回 allow / deny（deny 只挡这一次调用，模型照常往下做）。
 * 钩子默认 30 秒没回就当没意见直接执行，登记时把 timeout 调长，等人批时在那之前回拒绝。
 */

/** 回调方法名（ACP 的扩展方法带 _ 前缀） */
export const GROK_HOOK_METHOD = "_x.ai/hooks/run";
/**
 * 登记的钩子超时（秒）：工作区档要等人批。600 是 grok 的上限：实测写 700 也是 600 秒一到就当没意见直接执行，
 * 所以等人批要在这之前回拒绝（Server 那边的审批是 10 分钟，这里比它早半分钟结束）
 */
export const GROK_HOOK_TIMEOUT_SECONDS = 600;
/** 等人批的上限：比钩子超时早半分钟回拒绝，免得 grok 超时后直接执行 */
const GROK_APPROVAL_TIMEOUT_MS = (GROK_HOOK_TIMEOUT_SECONDS - 30) * 1000;

/**
 * `grok agent` 的参数：--no-leader 让每个 Agent 用自己的进程（config 里开了 use_leader 时多个 Agent 会连到
 * 同一个共享进程上）；完全访问用 --always-approve 跳过所有权限确认。agent 的选项要写在 stdio 前面
 */
export function grokAgentArgs(access: AgentAccessMode): string[] {
  return ["agent", "--no-leader", ...(access === "full" ? ["--always-approve"] : []), "stdio"];
}

/** grok 自带工具按 ACP 的 kind 归类，交给 decideAcpPermission 按档位裁决 */
const GROK_TOOL_KINDS: Record<string, string> = {
  read_file: "read",
  list_dir: "read",
  lsp: "read",
  get_command_or_subagent_output: "read",
  get_task_output: "read",
  wait_commands_or_subagents: "read",
  wait_tasks: "read",
  scheduler_list: "read",
  grep: "search",
  glob: "search",
  search_tool: "search",
  web_search: "search",
  x_keyword_search: "search",
  x_semantic_search: "search",
  x_user_search: "search",
  x_thread_fetch: "search",
  web_fetch: "fetch",
  todo_write: "think",
  enter_plan_mode: "think",
  exit_plan_mode: "think",
  ask_user_question: "think",
  write: "edit",
  search_replace: "edit",
  hashline_edit: "edit",
  edit_notebook: "edit",
  delete: "delete",
  delete_file: "delete",
  run_terminal_command: "execute",
  run_terminal_cmd: "execute",
  monitor: "execute",
  kill_command_or_subagent: "execute",
  kill_task: "execute",
};

/** 工具参数里的路径字段 */
const PATH_KEYS = ["file_path", "path", "target_file", "notebook_path", "target_directory"];

/** grok 的 MCP 工具名是 <server>__<tool>（use_tool 调的也会换成这个名字）；Hive 的工具都以 hive_ 开头 */
export function isGrokHiveTool(toolCall: AcpToolCall): boolean {
  const meta = (toolCall._meta as { "x.ai/tool"?: { name?: unknown } } | undefined)?.["x.ai/tool"];
  const name = typeof toolCall.name === "string" ? toolCall.name : meta?.name;
  return typeof name === "string" && name.startsWith("hive__hive_");
}

/**
 * 钩子回调的参数换成要裁决的工具调用：不是 pre_tool_use 的事件返回 undefined（放行）。
 * 不认识的工具带着路径参数时按改文件算（工作区档只在路径都在工作区里才放行），免得新出的写文件工具漏过去
 */
export function grokHookToolCall(params: unknown): AcpToolCall | undefined {
  const record = (params ?? {}) as {
    hookEventName?: unknown;
    toolName?: unknown;
    toolInput?: unknown;
    toolUseId?: unknown;
  };
  if (record.hookEventName !== "pre_tool_use" || typeof record.toolName !== "string")
    return undefined;
  const name = record.toolName;
  const input =
    record.toolInput && typeof record.toolInput === "object" && !Array.isArray(record.toolInput)
      ? (record.toolInput as Record<string, unknown>)
      : {};
  const locations = PATH_KEYS.map((key) => input[key])
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((path) => ({ path }));
  const kind = GROK_TOOL_KINDS[name] ?? (locations.length > 0 ? "edit" : "other");
  const detail =
    typeof input.command === "string"
      ? input.command
      : (locations[0]?.path ?? (typeof input.query === "string" ? input.query : ""));
  return {
    name,
    kind,
    title: detail ? `${name}: ${detail}` : name,
    locations,
    rawInput: input,
    ...(typeof record.toolUseId === "string" ? { toolCallId: record.toolUseId } : {}),
  };
}

/**
 * initialize 的 agentCapabilities._meta["x.ai/hooks"] 写着支持哪些能拦截的事件和裁决（1.0.89、1.0.98 都是
 * blockingEvents [pre_tool_use, stop, subagent_stop]、decisions [deny, block]；0.1 版没有这一项）
 */
export function grokSupportsPreToolHook(initializeResult: unknown): boolean {
  const hooks = (
    initializeResult as
      | {
          agentCapabilities?: {
            _meta?: Record<string, { blockingEvents?: unknown; decisions?: unknown }>;
          };
        }
      | undefined
  )?.agentCapabilities?._meta?.["x.ai/hooks"];
  return (
    Array.isArray(hooks?.blockingEvents) &&
    hooks.blockingEvents.includes("pre_tool_use") &&
    Array.isArray(hooks.decisions) &&
    hooks.decisions.includes("deny")
  );
}

const GROK_HOOK_REMEDY = "请在这台电脑上运行 grok update 升级，或把这个 Agent 改成完全访问";

export const GROK_PRE_TOOL_HOOK: AcpPreToolHook = {
  sessionMeta: {
    "x.ai/hooks": {
      pre_tool_use: [{ hookCallbackIds: ["superhive-access"], timeout: GROK_HOOK_TIMEOUT_SECONDS }],
    },
  },
  method: GROK_HOOK_METHOD,
  toolCall: grokHookToolCall,
  reply: (allow, reason) =>
    allow ? { decision: "allow" } : { decision: "deny", reason: reason ?? "SuperHive 不允许" },
  approvalTimeoutMs: GROK_APPROVAL_TIMEOUT_MS,
  supported: grokSupportsPreToolHook,
  unsupported: `这个版本的 grok 不支持执行前钩子，只读、工作区权限拦不住写文件。${GROK_HOOK_REMEDY}`,
  remedy: GROK_HOOK_REMEDY,
};

export const GROK_AUTH_HINT =
  "请先在这台电脑的终端运行一次 grok login 登录 Grok 账号（没有浏览器时用 grok login --device-auth），也可以在环境变量里配置 XAI_API_KEY。然后再 @ 它";

export function createGrokResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** grok 的模型，如 grok-4.7（见 hive models --provider grok） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "Grok Build",
      readQuota: async (query) => grokQuota(await query("_x.ai/billing")),
      command: options.command,
      // 模型不放启动参数：按会话用 session/set_config_option 切，没有这个模型时能明说
      args: grokAgentArgs(access),
      // 不在后台下新版、改软链（见 cli-self-update.ts）
      env: noSelfUpdateEnv("grok"),
      cwd: options.cwd,
      hive: options.hive,
      access,
      isHiveTool: isGrokHiveTool,
      // 环境里有 XAI_API_KEY 时 grok 自己用它（initialize 的默认登录方式就是它），不用 authenticate
      auth: { hint: GROK_AUTH_HINT },
      ...(access === "full" ? {} : { preToolHook: GROK_PRE_TOOL_HOOK }),
      ...(options.model ? { defaultModel: options.model } : {}),
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
