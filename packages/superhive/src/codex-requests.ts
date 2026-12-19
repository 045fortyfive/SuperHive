import path from "node:path";
import { z } from "zod";
import { codexElicitation, codexUserInput } from "./codex-questions.js";
import type { AgentReplyInput, ApprovalRequest } from "./responder.js";
import { redactTrace } from "./trace.js";

function validText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    redactTrace(value, "") === value
  );
}

const commandText = (command: unknown): string =>
  Array.isArray(command)
    ? command.map(String).join(" ")
    : typeof command === "string"
      ? command
      : "";

/** 审批请求给人看的摘要；不是审批类请求（或无法问人的 MCP 表单）返回 undefined */
function codexApprovalRequest(method: string, params: any): ApprovalRequest | undefined {
  const reason =
    typeof params?.reason === "string" && params.reason.trim() ? params.reason : undefined;
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "execCommandApproval": {
      if (
        params?.availableDecisions != null &&
        (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes("accept"))
      )
        return;
      // 普通确认框没有展示额外权限的地方，不能连带批准。
      if (params?.additionalPermissions != null) return;
      const network = params?.networkApprovalContext;
      if (network != null) {
        if (!validText(network.host, 500) || !validText(network.protocol, 32)) return;
        return {
          tool: "network",
          summary: `连接 ${network.protocol}://${network.host}`,
          ...(reason ? { detail: reason } : {}),
        };
      }
      const command = commandText(params?.command);
      if (command && !validText(command, 1000)) return;
      return {
        tool: "command",
        summary: command || reason || "运行沙箱外的命令",
        ...(reason && command ? { detail: reason } : {}),
        ...(typeof params?.cwd === "string" && !reason ? { detail: `目录：${params.cwd}` } : {}),
      };
    }
    case "item/fileChange/requestApproval":
    case "applyPatchApproval": {
      if (params?.grantRoot != null && !validText(params.grantRoot, 3900)) return;
      const files =
        params?.fileChanges && typeof params.fileChanges === "object"
          ? Object.keys(params.fileChanges)
          : [];
      return {
        tool: "fileChange",
        summary:
          files.length > 0
            ? `修改 ${files.slice(0, 3).join("、")}${files.length > 3 ? ` 等 ${files.length} 个文件` : ""}`
            : reason || "修改沙箱外的文件",
        ...(reason && files.length > 0 ? { detail: reason } : {}),
        ...(typeof params?.grantRoot === "string"
          ? { detail: `申请可写目录：${params.grantRoot}` }
          : {}),
      };
    }
    default:
      return undefined;
  }
}

function codexApprovalResponse(method: string, allow: boolean): unknown {
  switch (method) {
    case "execCommandApproval":
    case "applyPatchApproval":
      return allow
        ? { decision: "approved" }
        : { decision: { denied: { rejection: "人没有批准这个操作（拒绝或超时）。" } } };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: allow ? "accept" : "decline" };
    default:
      return undefined;
  }
}

export const declinedRequest = (method: string) => codexApprovalResponse(method, false);

// 只转交可以向人完整展示的权限。拒绝未知字段、通配符和特殊路径，不能省略限制后再批准。
const absolutePath = z
  .string()
  .refine(
    (s) =>
      validText(s, 3900) &&
      !/[?*]/.test(s) &&
      (path.posix.isAbsolute(s) || path.win32.isAbsolute(s)),
  );
const permissionSchema = z
  .object({
    network: z
      .object({ enabled: z.literal(true) })
      .strict()
      .nullish(),
    fileSystem: z
      .object({
        read: z.array(absolutePath).max(100).nullish(),
        write: z.array(absolutePath).max(100).nullish(),
        entries: z
          .array(
            z
              .object({
                path: z.object({ type: z.literal("path"), path: absolutePath }).strict(),
                access: z.enum(["read", "write"]),
              })
              .strict(),
          )
          .max(100)
          .optional(),
      })
      .strict()
      .nullish(),
  })
  .strict();

async function requestPermissions(
  params: any,
  approve: NonNullable<AgentReplyInput["requestApproval"]>,
  signal: AbortSignal,
) {
  const parsed = permissionSchema.safeParse(params.permissions);
  if (!parsed.success) return;
  const { network, fileSystem } = parsed.data;
  const paths = new Set<string>();
  for (const file of fileSystem?.read ?? []) paths.add(`读取 ${file}`);
  for (const file of fileSystem?.write ?? []) paths.add(`写入 ${file}`);
  for (const entry of fileSystem?.entries ?? [])
    paths.add(`${entry.access === "read" ? "读取" : "写入"} ${entry.path.path}`);
  const actions = [network && "网络访问", paths.size && "文件访问"].filter(Boolean);
  if (!actions.length) return;
  const detail = [...paths];
  if (params.environmentId != null) {
    if (!validText(params.environmentId, 200)) return;
    detail.unshift(`环境 ${params.environmentId}`);
  }
  if (validText(params.reason, 1000)) detail.push(params.reason);
  if (detail.join("\n").length > 4000) return;
  const allowed = await approve({
    tool: "permissions",
    summary: `仅本轮允许${actions.join("和")}`,
    detail: detail.join("\n"),
    signal,
  });
  if (allowed !== true || signal.aborted) return;
  return {
    scope: "turn",
    permissions: {
      ...(network ? { network } : {}),
      ...(fileSystem && paths.size ? { fileSystem } : {}),
    },
  };
}

/** 一个实例只服务一个已确认的回合。resolved、停止、回合结束、断线都撤掉仍在等人的卡片。 */
export class CodexRequests {
  private readonly pending = new Map<string | number, AbortController>();
  constructor(
    private readonly workspace: boolean,
    private readonly approve: AgentReplyInput["requestApproval"],
    private readonly ask: AgentReplyInput["askHuman"],
  ) {}

  withdraw(id: string | number) {
    const controller = this.pending.get(id);
    this.pending.delete(id);
    controller?.abort();
  }

  clear() {
    for (const id of this.pending.keys()) this.withdraw(id);
  }

  handle(
    id: string | number,
    method: string,
    params: any,
    denied: unknown,
    respond: (value: unknown) => void,
  ) {
    if (this.pending.has(id)) return;
    const controller = new AbortController();
    this.pending.set(id, controller);
    const finish = (result?: unknown) => {
      if (this.pending.get(id) !== controller) return;
      this.withdraw(id);
      respond(result ?? denied);
    };
    if (method === "item/tool/requestUserInput" && params.autoResolutionMs != null) {
      const delay = params.autoResolutionMs;
      if (!Number.isSafeInteger(delay) || delay <= 0 || delay > 2147483647) return finish();
      const timer = setTimeout(() => finish(), delay);
      timer.unref();
      controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }
    void this.answer(method, params, controller.signal).then(finish, () => finish());
  }

  private async answer(method: string, params: any, signal: AbortSignal) {
    if (method === "item/tool/requestUserInput")
      return this.ask && codexUserInput(params.questions, this.ask, signal);
    if (!this.workspace) return;
    if (method === "mcpServer/elicitation/request")
      return codexElicitation(params, this.ask, this.approve, signal);
    if (!this.approve) return;
    if (method === "item/permissions/requestApproval")
      return requestPermissions(params, this.approve, signal);
    const request = codexApprovalRequest(method, params);
    if (
      !request ||
      !validText(request.summary, 1000) ||
      (request.detail && !validText(request.detail, 4000))
    )
      return;
    const allow = await this.approve({ ...request, signal });
    return codexApprovalResponse(method, allow === true && !signal.aborted);
  }
}
