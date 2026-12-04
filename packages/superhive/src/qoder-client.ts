import {
  AcpResponder,
  isMcpHiveTool,
  isMcpHiveToolName,
  type AcpResponderDependencies,
  type AcpToolCall,
} from "./acp-responder.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";

/**
 * Qoder CLI 走 ACP：`qodercli --acp`。国际版（qoder.com 账号，命令 qodercli）和国内版（qoder.cn 账号，命令 qoderclicn）
 * 是两个程序、两套账号，在 Hive 里是两个运行时 qoder / qodercn，接法一样。本机实测 1.1.106：
 * - 登录：必须有 Qoder 账号（qodercli login 走浏览器，或环境变量 QODER_PERSONAL_ACCESS_TOKEN /
 *   QODERCN_PERSONAL_ACCESS_TOKEN）。自带 key（BYOK）也要先登录账号才能在 /model 里加，没法绕开。
 *   没登录时 session/new 报 Authentication required，authMethods 只有浏览器登录（qodercli-login）
 * - 权限：--permission-mode 显式传，免得 settings.json 里的 defaultPermissionMode（accept_edits、yolo）绕过裁决：
 *   只读、工作区用 default（改文件、跑命令前来问，由 AcpResponder 按档位裁决），完全访问用 bypass_permissions
 *   （Qoder 只在受信任目录里认非 default 的模式，不受信任时退回 default，照样来问、Hive 照样全放行）
 * - 模型：--model 在启动时指定（auto / lite / performance 这类档位，或 BYOK 的模型）
 * - 权限请求的形状（1.1.106 两个版本的程序里读出来的，没登录、没实机录过）：
 *   toolCall: { toolCallId, title: 确认详情的标题 ?? 工具标题 ?? 工具名, kind, rawInput, _meta: { qoder: { toolName } } }。
 *   _meta 的 key 是 QODER_ 去掉下划线转小写，国内版也是 qoder；带确认详情的工具，标题是「Confirm …」这种确认框标题，
 *   不是工具名，所以 Hive 的工具按 _meta.qoder.toolName 认（MCP 工具名是 mcp__<服务器>__<工具>）
 */

export type QoderEdition = "qoder" | "qodercn";

export function qoderPermissionMode(access: AgentAccessMode): "default" | "bypass_permissions" {
  return access === "full" ? "bypass_permissions" : "default";
}

export function qoderArgs(access: AgentAccessMode, model?: string): string[] {
  return [
    "--acp",
    "--permission-mode",
    qoderPermissionMode(access),
    ...(model ? ["--model", model] : []),
  ];
}

export function qoderAuthHint(edition: QoderEdition): string {
  return edition === "qodercn"
    ? "在这台电脑的终端运行 qoderclicn login 用 qoder.cn 账号登录，或在启动 Hive 的环境里设 QODERCN_PERSONAL_ACCESS_TOKEN，然后再 @ 它"
    : "在这台电脑的终端运行 qodercli login 用 qoder.com 账号登录，或在启动 Hive 的环境里设 QODER_PERSONAL_ACCESS_TOKEN，然后再 @ 它";
}

/** 按 _meta.qoder.toolName 认 Hive 的工具；没有这一项（老版本、别的请求）才按 isMcpHiveTool 看 name 和标题 */
export function isQoderHiveTool(toolCall: AcpToolCall): boolean {
  const meta = (toolCall._meta as { qoder?: { toolName?: unknown } } | undefined)?.qoder;
  if (meta && meta.toolName !== undefined) return isMcpHiveToolName(meta.toolName);
  return isMcpHiveTool(toolCall);
}

export function createQoderResponder(
  options: {
    edition: QoderEdition;
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** 模型档位或 BYOK 的模型，如 auto、performance（见 hive models --provider qoder） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: options.edition === "qodercn" ? "Qoder 国内版" : "Qoder",
      command: options.command,
      args: qoderArgs(access, options.model),
      cwd: options.cwd,
      hive: options.hive,
      access,
      isHiveTool: isQoderHiveTool,
      auth: { hint: qoderAuthHint(options.edition) },
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
