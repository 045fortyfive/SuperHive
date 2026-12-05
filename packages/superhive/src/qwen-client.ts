import {
  AcpResponder,
  isMcpHiveTool,
  isMcpHiveToolName,
  type AcpModelIds,
  type AcpResponderDependencies,
  type AcpToolCall,
} from "./acp-responder.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";

/**
 * Qwen Code（npm 包 @qwen-code/qwen-code，命令 qwen）走 ACP：`qwen --acp`。本机实测 0.16.0、0.29.4：
 * - 登录：Qwen OAuth 的免费额度 2026-04-15 已停，要在 qwen 里 /auth 配一个服务商（阿里云百炼、ModelScope、
 *   OpenRouter 或任意 OpenAI / Anthropic 兼容接口），或在环境里设 OPENAI_API_KEY（再加 OPENAI_BASE_URL、
 *   OPENAI_MODEL）。都没有时 session/new 报 -32000「Authentication required: Use /auth to sign in or configure a
 *   model first.」
 * - 模式：会话有 plan / default / auto-edit / auto / yolo，新会话按 settings.json 的默认模式开（0.16 起的 auto 是
 *   LLM 自己判哪些放行）。--approval-mode 显式传，开会话后不是这个模式再 session/set_mode：只读、工作区 default
 *   （改文件、跑有副作用的命令、调 MCP 工具前来问，ls 这类只读命令直接跑），完全访问 yolo
 * - 权限请求：toolCall 带 kind（edit / execute / other）、locations、rawInput.file_path，_meta.toolName 是工具名；
 *   MCP 工具经内置的 tool_search / tool_call 调，权限请求里的 _meta.toolName 是 mcp__hive__hive_xxx，标题是参数的 JSON
 * - 扩展请求：每调完一个工具发 craft/drainMidTurnQueue 问有没有排队的消息（答「没有」），后台任务做完发
 *   _qwencode/start_turn 想自己开一轮（Hive 不让它自己开：答 accepted false）；答不上来它会提前结束这一轮
 * - 模型：configOptions 的 model，值带服务商后缀（`glm-4.7(openai)`，环境变量里配的是 `$runtime|openai|glm-4.7(openai)`），
 *   Hive 里只写模型名，见 QWEN_MODEL_IDS
 * - 用量：session/prompt 的结果里没有 token 数，只有 usage_update 报上下文占用，Hive 不记
 * - 文件工具只能碰工作区（和 --include-directories 放行的目录），跑命令不受限
 * - 会话和终端里的 qwen 存在同一处（~/.qwen/projects），`qwen --resume <会话 ID>` 能接着；只开会话、没说过话的不落盘
 */

/** Hive 的档位对应的模式：只读、工作区要它来问（default），完全访问全部放行（yolo） */
export function qwenApprovalMode(access: AgentAccessMode): "default" | "yolo" {
  return access === "full" ? "yolo" : "default";
}

export function qwenArgs(access: AgentAccessMode, attachmentDir?: string): string[] {
  return [
    "--acp",
    "--approval-mode",
    qwenApprovalMode(access),
    // 必须写成 = 的形式：这个参数是数组，分开写会把后面的参数也吞进去（和 Gemini CLI 一样）
    ...(attachmentDir ? [`--include-directories=${attachmentDir}`] : []),
  ];
}

export const QWEN_AUTH_HINT =
  "在这台电脑的终端运行 qwen，输入 /auth 选一个服务商并填好 API key（阿里云百炼、ModelScope、OpenRouter 或任意 OpenAI 兼容接口都行；Qwen OAuth 的免费额度已停），或在启动 Hive 的环境里设 OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL，然后再 @ 它";

/** 模型值末尾的服务商（`glm-4.7(openai)`），环境变量里配的前面还有 `$runtime|openai|` */
const QWEN_MODEL_VALUE = /^(?:\$runtime\|[^|]*\|)?(.+?)\(([^()]+)\)$/;

/**
 * Qwen Code 的模型值 ↔ Hive 里的模型名：去掉服务商后缀，换回去时在会话给的原值里找。
 * 两个服务商配了同名模型时只认第一个（Hive 里写原值也行，原样传过去）
 */
export const QWEN_MODEL_IDS: AcpModelIds = {
  fromAcp(value) {
    return QWEN_MODEL_VALUE.exec(value)?.[1] ?? value;
  },
  toAcp(id, values) {
    if (values.includes(id)) return id;
    return values.find((value) => QWEN_MODEL_VALUE.exec(value)?.[1] === id) ?? id;
  },
};

/** 认出 Hive 自己的工具：_meta.toolName 是真正的工具名（MCP 工具是 mcp__hive__hive_xxx）；没有时按 name、标题看 */
export function isQwenHiveTool(toolCall: AcpToolCall): boolean {
  const name = (toolCall._meta as { toolName?: unknown } | undefined)?.toolName;
  if (name !== undefined) return isMcpHiveToolName(name);
  return isMcpHiveTool(toolCall);
}

/** Qwen Code 自家的扩展请求：排队的消息一律没有，后台任务不让它自己开一轮 */
export function answerQwenRequest(method: string): unknown {
  if (method === "craft/drainMidTurnQueue") return { messages: [], hasQueuedPrompt: false };
  if (method === "_qwencode/start_turn") return { accepted: false };
  return undefined;
}

export function createQwenResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** 模型名，如 qwen3.5-plus、glm-4.7（见 hive models --provider qwen） */
    model?: string;
    /** Bridge 下载附件的缓存目录：Qwen Code 的文件工具只能碰工作区，要 --include-directories 放行才能看用户贴的图 */
    attachmentDir?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "Qwen Code",
      command: options.command,
      args: qwenArgs(access, options.attachmentDir),
      cwd: options.cwd,
      hive: options.hive,
      access,
      isHiveTool: isQwenHiveTool,
      sessionMode: qwenApprovalMode(access),
      answerRequest: answerQwenRequest,
      auth: { hint: QWEN_AUTH_HINT },
      modelIds: QWEN_MODEL_IDS,
      ...(options.model ? { defaultModel: options.model } : {}),
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
