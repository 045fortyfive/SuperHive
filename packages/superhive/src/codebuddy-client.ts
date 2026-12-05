import {
  AcpResponder,
  isMcpHiveTool,
  isMcpHiveToolName,
  type AcpResponderDependencies,
  type AcpToolCall,
} from "./acp-responder.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";

/**
 * CodeBuddy Code（腾讯，npm 包 @tencent-ai/codebuddy-code，命令 codebuddy）走 ACP：`codebuddy --acp`。本机实测 2.189.0：
 * - 登录：要 CodeBuddy 账号（codebuddy 里 /login：国内版微信，国际版 Google / GitHub，另有 iOA、企业域名），
 *   或环境变量 CODEBUDDY_API_KEY。都没有时 session/new 报 -32000「Authentication required」（data.category auth）。
 *   第一次启动 initialize 要十几秒
 * - 权限：参数和 Claude Code 一样。--permission-mode 显式传，免得 settings.json 里的默认模式（acceptEdits、
 *   bypassPermissions）绕过裁决：只读、工作区 default（用到每个工具前来问，由 AcpResponder 按档位裁决），
 *   完全访问 bypassPermissions。开会话后再 session/set_mode：只读、工作区 default，完全访问 fullAccess
 *   （2.121.0 起的 ACP 模式；bypassPermissions 在高危命令前还会来问，fullAccess 什么都不问）
 * - 工具名在 _meta["codebuddy.ai/toolName"]，标题是参数（如 `ls`）；MCP 工具是 mcp__hive__hive_xxx
 * - 常驻指令照别的 ACP Agent 一样拼进新会话的第一条消息，不走 --append-system-prompt（只收内联文字，
 *   Hive 的规则长了会超过 Windows 命令行的长度上限），也不往工作目录写 CODEBUDDY.local.md
 * - 会话和终端里的 codebuddy 存在同一处，`codebuddy --resume <会话 ID>` 能接着
 */

/** 启动参数里的模式（--permission-mode 只认这几个，没有 fullAccess） */
export function codebuddyPermissionMode(access: AgentAccessMode): "default" | "bypassPermissions" {
  return access === "full" ? "bypassPermissions" : "default";
}

/** 开会话后切到的 ACP 模式：完全访问用 fullAccess，连高危命令也不再来问 */
export function codebuddySessionMode(access: AgentAccessMode): "default" | "fullAccess" {
  return access === "full" ? "fullAccess" : "default";
}

export function codebuddyArgs(access: AgentAccessMode, model?: string): string[] {
  return [
    "--acp",
    "--permission-mode",
    codebuddyPermissionMode(access),
    ...(model ? ["--model", model] : []),
  ];
}

export const CODEBUDDY_AUTH_HINT =
  "在这台电脑的终端运行 codebuddy，输入 /login 登录 CodeBuddy 账号（国内版用微信，国际版用 Google 或 GitHub），或在启动 Hive 的环境里设 CODEBUDDY_API_KEY，然后再 @ 它";

/** 认出 Hive 自己的工具：_meta["codebuddy.ai/toolName"] 是工具名；没有时按 name、标题看 */
export function isCodebuddyHiveTool(toolCall: AcpToolCall): boolean {
  const name = (toolCall._meta as Record<string, unknown> | undefined)?.["codebuddy.ai/toolName"];
  if (name !== undefined) return isMcpHiveToolName(name);
  return isMcpHiveTool(toolCall);
}

export function createCodebuddyResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** 模型 ID，如 default-model、glm-5.3、kimi-k3（见 hive models --provider codebuddy） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "CodeBuddy",
      command: options.command,
      args: codebuddyArgs(access, options.model),
      // 不让它跑着跑着在后台把自己换成新版（见 cli-self-update.ts）
      env: noSelfUpdateEnv("codebuddy"),
      cwd: options.cwd,
      hive: options.hive,
      access,
      isHiveTool: isCodebuddyHiveTool,
      sessionMode: codebuddySessionMode(access),
      auth: { hint: CODEBUDDY_AUTH_HINT },
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
