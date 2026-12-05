import {
  AcpResponder,
  type AcpResponderDependencies,
} from "./acp-responder.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";

/**
 * Kiro CLI（AWS，命令 kiro-cli）走 ACP：`kiro-cli acp --agent-engine v3 --auth-method cli`。本机实测 3.8.2：
 * - 引擎：v2 讲的是另一套协议，固定用 v3；--auth-method cli 用 kiro-cli login 存下的登录
 * - 登录：kiro-cli login（Builder ID、Google、GitHub 或 IAM Identity Center），或环境变量 KIRO_API_KEY。
 *   没登录时 session/new 报 -32000「Authentication required. Not logged in…」
 * - 权限：v3 不认 v2 的 --trust-all-tools，三档都由 AcpResponder 逐次裁决（完全访问全放行）
 * - 常驻指令：随 session/new 的 _meta.kiro.steering 放进会话（inclusion always），不拼进消息
 * - 会话：不支持 session/load、resume，进程重启后开新会话（Bridge 带完整上下文重来）
 */

export const KIRO_AUTH_HINT =
  "在这台电脑的终端运行 kiro-cli login 登录（Builder ID、Google 或 GitHub 都行），或在启动 Hive 的环境里设 KIRO_API_KEY，然后再 @ 它";

export const KIRO_ARGS = ["acp", "--agent-engine", "v3", "--auth-method", "cli"];

/** 常驻指令放进 Kiro 会话的 steering：每次开会话都带上，不进会话历史 */
export function kiroSteeringMeta(instructions: string): Record<string, unknown> {
  return {
    kiro: { steering: [{ name: "superhive", inclusion: "always", content: instructions }] },
  };
}

export function createKiroResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** 模型 ID，如 auto、claude-sonnet-4.5（见 hive models --provider kiro） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "Kiro",
      command: options.command,
      args: KIRO_ARGS,
      env: noSelfUpdateEnv("kiro"),
      cwd: options.cwd,
      hive: options.hive,
      access,
      systemPromptMeta: kiroSteeringMeta,
      auth: { hint: KIRO_AUTH_HINT },
      ...(options.model ? { defaultModel: options.model } : {}),
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
