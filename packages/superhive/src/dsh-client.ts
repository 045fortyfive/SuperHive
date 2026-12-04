import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AcpResponder,
  type AcpModelIds,
  type AcpResponderDependencies,
  isMcpHiveTool,
} from "./acp-responder.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import { superhiveHome } from "./home-dir.js";
import type { AgentAccessMode } from "./responder.js";

/**
 * DeepSeek Harness（npm 包 @deepseek-ai/dsh，命令 dsh）走 ACP：`dsh --profile acp`，profile 第一次用时由 dsh 自己
 * 从随包的模板建在 $DSH_HOME/profiles/acp（默认 ~/.dsh）。本机实测 0.2.2-rc.5：
 * - 权限：DSH_PERMISSION_MODE 决定沙箱档位（read-only / workspace-write / danger-full-access）和审批策略
 *   （完全访问 never，其余 ask）。档位内的操作直接执行、不来问（只读档也能跑只读命令，工作区档能写工作区和 /tmp）；
 *   超出沙箱的先失败，模型带上 sandbox_permissions 重试一次时才发 session/request_permission，请求里只有 toolCallId，
 *   选项只有一次性的允许 / 拒绝。所以凡是来问的都是越过档位的：只读档拒绝，工作区档交给人批（dshDecidePermission）。
 *   MCP 工具（含 Hive 的，标题 mcp__hive__hive_xxx，类别 other）任何档位都不来问。
 *   dsh 还有「默认权限预设」这项用户设置，新会话会套用它；为了不让人在 dsh 网页里设的默认把 Hive 的档位顶掉，
 *   Hive 用 --patch 叠一层配置，把预设表换成只有这一档（--patch 在 dsh 的配置层里优先级最高）。
 * - 上传：dsh 默认在每次请求 DeepSeek 官方接口时带上本会话的日志（session-log-deepseek，enabled 默认 true），
 *   房间里的对话会跟着传出去。Hive 拉起的 dsh 在同一层 --patch 里关掉它；反馈遥测（DSH_TELEMETRY_MODE，
 *   默认只在人主动反馈时上传）也设成 DISABLED，环境里已经设了的照用。
 * - 模型：session/new 的 configOptions 里按服务商分组列出模型，值是 JSON 串 `["deepseek-official","deepseek-v4-flash"]`，
 *   Hive 里写成 `deepseek-official/deepseek-v4-flash`；思考强度是 reasoning_effort（off / low / high / max）。
 * - 不要登录：没配 key 时 session/new 照常成功，发消息才报 no API key。DeepSeek 官方的 key 在 dsh web 的「模型」页填
 *   （存进 $DSH_HOME/.credentials.yaml，各 profile 共用），或在启动 Hive 的环境里设 DEEPSEEK_API_KEY。
 *   别家服务商（智谱等）要写进 acp 这个 profile 自己的 patch（$DSH_HOME/profiles/acp/cordis.patch.yml 的 llm-pi-ai），
 *   在 dsh web 里加的只进 web profile，Hive 用的 acp profile 看不到。
 * - 用量：session/prompt 的结果里没有 token 数，只有 usage_update 报上下文占用，所以 Hive 记不到 dsh 的用量。
 */

/** Hive 的档位对应的 dsh 沙箱档位 */
export function dshPermissionMode(access: AgentAccessMode): string {
  return access === "full"
    ? "danger-full-access"
    : access === "workspace"
      ? "workspace-write"
      : "read-only";
}

/** --patch 叠加层的内容：只留 Hive 这一档的权限预设，关掉随请求上传会话日志 */
export function dshHivePatch(access: AgentAccessMode): string {
  const mode = dshPermissionMode(access);
  const approval = access === "full" ? "never" : "ask";
  return [
    "# 由 SuperHive 生成，每次拉起 dsh 时重写；改了也会被覆盖",
    "- id: session-log-deepseek",
    "  config:",
    "    enabled: false",
    "- id: permission",
    "  config:",
    "    presets:",
    `      ${mode}:`,
    `        sandbox: ${mode}`,
    `        approval: ${approval}`,
    `    defaultPreset: ${mode}`,
    "",
  ].join("\n");
}

/** 把叠加层写到 ~/.superhive/runtimes/dsh/：内容一样就不重写 */
export function writeDshHivePatch(access: AgentAccessMode, home = superhiveHome()): string {
  const dir = path.join(home, "runtimes", "dsh");
  const file = path.join(dir, `hive-${access}.yml`);
  const content = dshHivePatch(access);
  try {
    if (readFileSync(file, "utf8") === content) return file;
  } catch {
    // 还没有：下面写
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, content, { mode: 0o644 });
  return file;
}

export function dshArgs(patchFile: string): string[] {
  return ["--profile", "acp", "--patch", patchFile];
}

export function dshEnv(
  access: AgentAccessMode,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    DSH_PERMISSION_MODE: dshPermissionMode(access),
    DSH_TELEMETRY_MODE: env.DSH_TELEMETRY_MODE?.trim() || "DISABLED",
  };
}

/** dsh 的模型值（JSON 串）和 Hive 里的模型名（服务商/模型）互换；认不出的原样用 */
export const DSH_MODEL_IDS: AcpModelIds = {
  fromAcp(value) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        parsed.every((part) => typeof part === "string" && part.length > 0)
      )
        return `${parsed[0]}/${parsed[1]}`;
    } catch {
      // 不是 JSON：原样用
    }
    return value;
  },
  toAcp(id) {
    if (id.startsWith("[")) return id;
    const slash = id.indexOf("/");
    if (slash <= 0 || slash === id.length - 1) return id;
    return JSON.stringify([id.slice(0, slash), id.slice(slash + 1)]);
  },
};

/** dsh 来问的都是要越过沙箱档位的操作：只有完全访问放行，其余按拒绝（工作区档由 AcpResponder 交给人批） */
export function dshDecidePermission(access: AgentAccessMode): "allow" | "reject" {
  return access === "full" ? "allow" : "reject";
}

export function createDshResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** dsh 的模型，写成 服务商/模型，如 deepseek-official/deepseek-v4-flash（见 hive models --provider dsh） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "DeepSeek Harness",
      command: options.command,
      args: dshArgs(writeDshHivePatch(access)),
      env: dshEnv(access),
      cwd: options.cwd,
      hive: options.hive,
      access,
      isHiveTool: isMcpHiveTool,
      decidePermission: dshDecidePermission,
      modelIds: DSH_MODEL_IDS,
      ...(options.model ? { defaultModel: options.model } : {}),
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
