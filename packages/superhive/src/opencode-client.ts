import { AcpResponder, type AcpResponderDependencies } from "./acp-responder.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentAccessMode } from "./responder.js";

type PermissionAction = "allow" | "deny";

/**
 * opencode 的权限基线：被 deny 的工具会直接从工具集里移除，模型根本看不到；
 * 剩下需要询问的操作经 ACP session/request_permission 交给 AcpResponder 按档位裁决。
 * external_directory 管所有文件工具能否触及 cwd 以外的路径。
 */
export function openCodePermission(
  access: AgentAccessMode,
  attachmentDir?: string,
): PermissionAction | Record<string, unknown> {
  if (access === "full") return "allow";
  const externalDirectory = openCodeExternalDirectory(attachmentDir);
  if (access === "workspace") {
    return {
      edit: "allow",
      bash: "allow",
      webfetch: "allow",
      websearch: "allow",
      external_directory: externalDirectory,
      // 无人值守时反复执行同一调用多半是死循环，直接终止
      doom_loop: "deny",
    };
  }
  return {
    edit: "deny",
    bash: "deny",
    webfetch: "deny",
    websearch: "deny",
    task: "deny",
    external_directory: externalDirectory,
    doom_loop: "deny",
  };
}

/**
 * cwd 以外一律拒绝，只放行 Bridge 下载附件的缓存目录（读图要用）。按 glob 匹配，后写的规则优先；
 * Windows 上两种斜杠都写上
 */
export function openCodeExternalDirectory(
  attachmentDir: string | undefined,
): PermissionAction | Record<string, PermissionAction> {
  if (!attachmentDir) return "deny";
  const rules: Record<string, PermissionAction> = { "*": "deny" };
  const base = attachmentDir.replace(/[\\/]+$/, "");
  for (const dir of new Set([base, base.replace(/\\/g, "/")])) rules[`${dir}/*`] = "allow";
  return rules;
}

/**
 * 通过 OPENCODE_CONFIG_CONTENT 注入的配置，会叠加在用户与项目的 opencode 配置之上，
 * 仅作用于这一个 Agent 进程；模型与 provider 仍沿用用户自己的配置。
 */
export function openCodeConfigContent(
  access: AgentAccessMode,
  model?: string,
  inherited?: string,
  attachmentDir?: string,
): string {
  let base: Record<string, unknown> = {};
  if (inherited) {
    try {
      const parsed: unknown = JSON.parse(inherited);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      // 环境里已有的内容不是合法 JSON 时不再继承，避免整段配置失效
    }
  }
  return JSON.stringify({
    ...base,
    permission: openCodePermission(access, attachmentDir),
    ...(model ? { model } : {}),
  });
}

export function createOpenCodeResponder(
  options: {
    command: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** provider/model，如 zhipu-coding/glm-5.3 */
    model?: string;
    /** Bridge 下载附件的缓存目录：在 external_directory 里单独放行 */
    attachmentDir?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies,
): AcpResponder {
  const access = options.access ?? "read-only";
  return new AcpResponder(
    {
      label: "OpenCode",
      command: options.command,
      // 工作目录只靠子进程的 cwd 传（opencode acp 的 --cwd 默认就是进程 cwd）：
      // 老版本 OpenCode 的 acp 不认 --cwd，传了直接报 Unrecognized flag 退出（用户反馈 rd #9053）
      args: ["acp"],
      env: {
        OPENCODE_CONFIG_CONTENT: openCodeConfigContent(
          access,
          options.model,
          process.env.OPENCODE_CONFIG_CONTENT,
          options.attachmentDir,
        ),
      },
      cwd: options.cwd,
      hive: options.hive,
      access,
      ...(options.log ? { log: options.log } : {}),
    },
    dependencies,
  );
}
