import {
  AcpResponder,
  isMcpHiveTool,
  isMcpHiveToolName,
  type AcpPermissionRequestMeta,
  type AcpResponderDependencies,
  type AcpToolCall,
} from "./acp-responder.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";

/**
 * Kiro CLI（AWS，命令 kiro-cli）走 ACP：`kiro-cli acp --agent-engine v3 --auth-method cli`。本机 3.8.2 登录后实测：
 * - 引擎：v2 讲的是另一套协议，固定用 v3；--auth-method cli 用 kiro-cli login 存下的登录
 * - 登录：kiro-cli login（Builder ID、Google、GitHub 或 IAM Identity Center），或环境变量 KIRO_API_KEY。
 *   登录信息在 Kiro 自己的凭据库里，不在 ~/.kiro（KIRO_HOME）下。没登录时 session/new 报 -32000
 *   「Authentication required. Not logged in…」
 * - 权限：v3 不认 v2 的 --trust-all-tools、--agent。它按 deny > ask > allow 合并各处的规则、不分来源，用户在
 *   ~/.kiro/settings/permissions.yaml、工作区规则里放行的工具直接执行，不来问。所以只读、工作区档的会话改用
 *   Hive 的自定义 agent（kiroHiveAgentMeta），它的规则把所有操作都设成「来问」，压过用户的放行，由 AcpResponder
 *   逐次裁决；完全访问照旧用默认的 vibe，全放行
 * - Hive 工具：权限请求的标题是「@hive/hive_xxx」，工具名在权限请求的 _meta.kiro.mcpTool.identity（isKiroHiveTool）
 * - 常驻指令：随 session/new、session/load 的 _meta.kiro.steering 放进会话（inclusion always），不拼进消息
 * - 模型：session/new 返回时常常还没有模型列表（之后用 config_option_update 推来），所以开会话时用
 *   _meta.kiro.modelId 直接定这一轮的模型；之后的回合按推来的列表 session/set_config_option 切
 * - 会话：支持 session/load，进程重启后接着原会话（自定义 agent 随 load 重新登记）；终端里 kiro-cli chat --resume-id
 */

export const KIRO_AUTH_HINT =
  "在这台电脑的终端运行 kiro-cli login 登录（Builder ID、Google 或 GitHub 都行），或在启动 Hive 的环境里设 KIRO_API_KEY，然后再 @ 它";

export const KIRO_ARGS = ["acp", "--agent-engine", "v3", "--auth-method", "cli"];

/** Hive 给只读、工作区档 Kiro 会话用的自定义 agent，按会话登记，不写进 ~/.kiro/agents */
export const KIRO_HIVE_AGENT_ID = "superhive";

/**
 * 开会话时就定模型（_meta.kiro.modelId）：Kiro 的模型列表在 session/new 返回之后才推来，
 * 新进程第一轮来不及按列表用 session/set_config_option 切
 */
export function kiroModelMeta(model: string): Record<string, unknown> {
  return { kiro: { modelId: model } };
}

/** 常驻指令放进 Kiro 会话的 steering：每次开会话都带上，不进会话历史 */
export function kiroSteeringMeta(instructions: string): Record<string, unknown> {
  return {
    kiro: { steering: [{ name: "superhive", inclusion: "always", content: instructions }] },
  };
}

/**
 * 只读、工作区档打开会话时带的自定义 agent（_meta.kiro.customAgents + modeId）：工具和默认 agent 一样全给，
 * 权限规则只有一条「所有能力都来问」。Kiro 的规则取最严的那条（deny > ask > allow），所以用户在
 * permissions.yaml、工作区规则、自己的 agent 里写的 allow 都压不过它，每个工具调用都发权限请求，由 Hive 按档位裁决；
 * 用户写的 deny 照样生效（只会更严）。这个 agent 不进会话列表以外的任何地方，Kiro 冷启动后 load 会话时要重新带上
 */
export function kiroHiveAgentMeta(): Record<string, unknown> {
  return {
    kiro: {
      modeId: KIRO_HIVE_AGENT_ID,
      customAgents: [
        {
          id: KIRO_HIVE_AGENT_ID,
          description: "SuperHive：每个工具调用都由 Hive 按权限档位裁决",
          prompt: "",
          tools: "*",
          permissions: { rules: [{ capability: "all", effect: "ask" }] },
        },
      ],
    },
  };
}

/**
 * 认出 Hive 自己的工具：Kiro 的权限请求标题是给人看的「@hive/hive_board_read」（跑命令时标题就是命令原文，不能信），
 * 结构化的工具名在权限请求本身的 _meta.kiro.mcpTool.identity（serverName、toolName），不在 toolCall 里。
 * 都没有时按通用规则看 name、标题
 */
export function isKiroHiveTool(toolCall: AcpToolCall, request?: AcpPermissionRequestMeta): boolean {
  const metaOf = (value: unknown) => (value as { kiro?: any } | undefined)?.kiro?.mcpTool?.identity;
  const identity = metaOf(request?._meta) ?? metaOf(toolCall._meta);
  if (identity && typeof identity === "object") {
    return (
      identity.serverName === "hive" &&
      typeof identity.toolName === "string" &&
      isMcpHiveToolName(`mcp__hive__${identity.toolName}`)
    );
  }
  return isMcpHiveTool(toolCall);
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
  const guarded = access !== "full";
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
      modelMeta: kiroModelMeta,
      isHiveTool: isKiroHiveTool,
      // 自定义 agent 字段不对时 Kiro 不报错、悄悄退回 vibe：会话不在这个模式就切，切不过去这一轮不执行
      ...(guarded ? { sessionMeta: kiroHiveAgentMeta(), sessionMode: KIRO_HIVE_AGENT_ID } : {}),
      auth: { hint: KIRO_AUTH_HINT },
      ...(options.model ? { defaultModel: options.model } : {}),
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
