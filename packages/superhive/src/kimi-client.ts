import { AcpResponder, isMcpHiveTool, type AcpResponderDependencies } from "./acp-responder.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";

/**
 * Kimi Code（npm 包 @moonshot-ai/kimi-code，命令 kimi）走 ACP：`kimi acp`。本机实测 2.9.0：
 * - 登录：用 kimi.com 账号（kimi login，设备码）或在 $KIMI_CODE_HOME/config.toml（默认 ~/.kimi-code）里配自己的
 *   服务商和 key（如智谱的 openai 兼容接口），两样都没有时 session/new 报 Authentication required
 * - 模式：会话有 default（手动审批）/ plan / auto（全部自动执行）/ yolo（常规操作自动）四种，新会话套用
 *   config.toml 的 default_permission_mode。default 模式下只读命令（ls、git status）、读文件直接执行，
 *   改文件、有副作用的命令、MCP 工具都发 session/request_permission，由 AcpResponder 按档位裁决；
 *   完全访问用 auto，不再来问
 * - Hive 的工具：标题是 mcp__hive__hive_xxx，权限请求里只有标题没有类别
 * - 模型：configOptions 的 model（值就是 config.toml 里的模型别名，如 kimi-code/k3），思考强度是 thinking
 *   （category thought_level：off 加上模型声明的 support_efforts）
 * - 用量：session/prompt 的结果里没有 token 数，只有 usage_update 报上下文占用
 */

/** Hive 的档位对应的会话模式：只读、工作区要 Kimi 来问（default），完全访问全部自动（auto） */
export function kimiSessionMode(access: AgentAccessMode): "default" | "auto" {
  return access === "full" ? "auto" : "default";
}

export const KIMI_AUTH_HINT =
  "在这台电脑的终端运行 kimi login 用 Kimi 账号登录（国内账号加 --region mainland-cn），或在 ~/.kimi-code/config.toml 里配好自己的服务商和 API key，然后再 @ 它";

export function createKimiResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** config.toml 里的模型别名，如 kimi-code/k3（见 hive models --provider kimi） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "Kimi Code",
      command: options.command,
      args: ["acp"],
      // 不让它启动时套用下好的更新、换掉自己（见 cli-self-update.ts）
      env: noSelfUpdateEnv("kimi"),
      cwd: options.cwd,
      hive: options.hive,
      access,
      isHiveTool: isMcpHiveTool,
      sessionMode: kimiSessionMode(access),
      auth: { hint: KIMI_AUTH_HINT },
      ...(options.model ? { defaultModel: options.model } : {}),
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
