// 这个文件在 packages/protocol/src 和 packages/superhive/src 各有一份，两份必须逐字节相同（Bridge 不依赖
// @superhive/protocol；packages/superhive 的 cli-min-versions.test.ts 会比对）。改了一份就把另一份也改了。

/**
 * Hive 能接的最低版本：更旧的要到起 Agent、跑一轮时才以看不懂的协议错误失败，所以检测时就标出来
 * （接入向导、设置里「Agent 运行时」写明要升级，不当成正常可选），Bridge 每一轮也先看（Codex 在 codex-responder.ts，
 * 其余在 cli-version-gate.ts），太旧就在房间里说清楚。
 * - codex：app-server 里 Hive 用到的 thread/resume、turn/steer、turn/interrupt、codexErrorInfo、用量通知和
 *   default_tools_approval_mode 都齐了的那一版
 * - kimi：更早的版本启动期间收到请求，initialize 会失败
 * - qwen：0.16.0 起有现在这套会话模式（default / auto-edit / auto / yolo）；0.16.0、0.29.4 实测能跑
 * - codebuddy：2.121.0 起 ACP 有完全访问（fullAccess）模式，Hive 的完全访问档用它
 * - kiro：v3 引擎（--agent-engine v3）实测能跑的最早版本（更早的 v3 不认 KIRO_HOME）
 * - picli（用户自己装的 pi）：--tools 的 +name 写法、--tools 不再去掉 MCP 工具、agent_settled 带 aborted 都是 1.1.0 起；
 *   1.1.0、1.10.0 实测能跑（更早的 @mariozechner/pi-coding-agent 用 pi update 能直接升到新包名）
 */
export const AGENT_CLI_MIN_VERSIONS = {
  codex: "0.105.0",
  kimi: "2.5.0",
  qwen: "0.16.0",
  codebuddy: "2.121.0",
  kiro: "3.1.0",
  picli: "1.1.0",
} as const;

/** 版本号的数字部分：从 --version 的原样输出里取第一段（「kiro-cli 3.8.2」「2026.12.04-3564be9」），后缀不看 */
function versionNumbers(raw: string): number[] | undefined {
  const match = /\d+(?:\.\d+)+/.exec(raw);
  return match ? match[0].split(".").map((part) => Number.parseInt(part, 10)) : undefined;
}

/**
 * 这个版本低于 Hive 能接的最低版本：返回要求的和现在的（现在的是版本号本身）。没有门槛、
 * 认不出版本号的不算（拿不准就不拦）；只比数字部分，预发布、构建号后缀不看
 */
export function agentCliVersionGap(
  tool: string,
  version: string | null | undefined,
): { required: string; current: string } | undefined {
  const required = Object.hasOwn(AGENT_CLI_MIN_VERSIONS, tool)
    ? AGENT_CLI_MIN_VERSIONS[tool as keyof typeof AGENT_CLI_MIN_VERSIONS]
    : undefined;
  if (!required || !version) return undefined;
  const current = versionNumbers(version);
  const floor = versionNumbers(required);
  if (!current || !floor) return undefined;
  for (let i = 0; i < Math.max(current.length, floor.length); i += 1) {
    const diff = (current[i] ?? 0) - (floor[i] ?? 0);
    if (diff > 0) return undefined;
    if (diff < 0) return { required, current: /\d+(?:\.\d+)+/.exec(version)![0] };
  }
  return undefined;
}

/** 太旧时在终端里升级用的命令（Bridge 在房间里说明时写上；网页上走 Server 的一键升级） */
export const AGENT_CLI_UPGRADE_COMMANDS = {
  codex: "codex update",
  kimi: "kimi upgrade --yes",
  qwen: "qwen update",
  codebuddy: "codebuddy update",
  kiro: "kiro-cli update",
  picli: "pi update",
} as const satisfies Record<keyof typeof AGENT_CLI_MIN_VERSIONS, string>;
