import { z } from "zod";

/**
 * 要在浏览器里登录的远程 MCP（Notion、Linear 这类，OAuth）：Hive 照常把地址写进各 CLI 的配置，
 * 登录由人在各 CLI 里自己完成，token 也由 CLI 自己保存，Hive 不经手。
 * 之后 Hive 只问 CLI 自己「登录了没有」，按 CLI 分别记。
 *
 * 各 CLI 怎么登录、Hive 能不能读回状态（2026-12 按本机实际版本核对）：
 * - Claude Code 2.1.332：终端 `claude mcp login <名字>`；`claude mcp get <名字>` 读状态
 * - Codex 0.173.0：终端 `codex mcp login <名字>`；`codex mcp list --json` 的 auth_status 读状态
 * - opencode 1.19.6：终端 `opencode mcp auth <名字>`；`opencode mcp list` 读状态
 * - omp 19.4.1：只能在 omp 里输入 `/mcp reauth <名字>`；没有不进界面就能查状态的命令
 * - Copilot 1.0.118：只能在 copilot 里输入 `/mcp auth <名字>`；`copilot mcp list/get` 不显示登录状态
 * - OpenClaw：不支持全局 MCP
 * - 内置的 Bee（pi 1.8.0）：不用人去哪儿输命令——下一轮 Bee 自己在房间里发登录链接，人在浏览器里登录完
 *   把跳转后的地址贴回来；token 存在 Bee 数据目录的 mcp-auth.json（pi 自己的格式），Hive 看有没有就知道登录了没有
 */

/**
 * 一个 CLI 里的登录状态：ok 已登录；needed 还没登录或登录过期；
 * failed 这个 CLI 登不上（例如认不出这个服务的登录方式），reason 写原因；
 * unknown 这个 CLI 不告诉别人（omp、Copilot 只能在它们自己的界面里看），不算问题
 */
export const mcpSignInStateSchema = z.enum(["ok", "needed", "failed", "unknown"]);
export type McpSignInState = z.infer<typeof mcpSignInStateSchema>;

/** CLI 名字和 runtimeCredentialProviderSchema 一致；这里单独写一份，免得和 index.ts 互相引用 */
const providerSchema = z.enum(["claude", "codex", "opencode", "omp", "openclaw", "copilot", "bee"]);

export const mcpSignInSchema = z.object({
  /** 最近一次去问各 CLI 的时间 */
  checkedAt: z.number(),
  /** 装了这个 MCP（且启用）的每个 CLI 各一条 */
  providers: z.array(
    z.object({
      provider: providerSchema,
      state: mcpSignInStateSchema,
      reason: z.string().optional(),
    }),
  ),
});
export type McpSignIn = z.infer<typeof mcpSignInSchema>;

/** 在「已安装」表或安装抽屉里点「在终端登录」：Server 按名字拼好命令再开终端，不收网页传来的命令 */
export const openMcpSignInRequestSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_.-]+$/),
  provider: providerSchema,
});
export type OpenMcpSignInRequest = z.infer<typeof openMcpSignInRequestSchema>;

/**
 * 在某个 CLI 里登录这个 MCP 要做什么：terminal 在终端里运行这条命令（会打开浏览器）；
 * app 要先打开这个 CLI，在它的输入框里输入。不支持的 CLI、以 - 开头的名字（会被当成选项）返回 undefined。
 * Bee 不用输命令（它在房间里发登录链接），也返回 undefined
 */
export function mcpSignInCommand(
  provider: z.infer<typeof providerSchema>,
  name: string,
): { where: "terminal" | "app"; command: string } | undefined {
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(name)) return undefined;
  switch (provider) {
    case "claude":
      return { where: "terminal", command: `claude mcp login ${name}` };
    case "codex":
      return { where: "terminal", command: `codex mcp login ${name}` };
    case "opencode":
      return { where: "terminal", command: `opencode mcp auth ${name}` };
    case "omp":
      return { where: "app", command: `/mcp reauth ${name}` };
    case "copilot":
      return { where: "app", command: `/mcp auth ${name}` };
    case "openclaw":
    case "bee":
      return undefined;
  }
}

/** Hive 能不能不进界面读回这个 CLI 的登录状态（能读的才会算进「需要登录」的角标） */
export function mcpSignInReadable(provider: z.infer<typeof providerSchema>): boolean {
  return (
    provider === "claude" || provider === "codex" || provider === "opencode" || provider === "bee"
  );
}
