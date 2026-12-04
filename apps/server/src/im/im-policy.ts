import type { ChatMessage } from "@superhive/protocol";
import type { StoredConnection } from "./im-store.js";

export type ImMessageContext = {
  ownerId: string | undefined;
  mentionsOwner: boolean;
  ownersTask: boolean;
  fromIm: boolean;
  mentionsAgent: boolean;
  parentSenderType: ChatMessage["senderType"] | undefined;
  /**
   * 上一条是子任务回执，但这是被人直接派活的那个 Agent 在回执唤醒后交给这位人的汇报：
   * 按直接回复处理，不算 Agent 之间的往来
   */
  reportsBack: boolean;
};

export function decideImDelivery(
  connection: Pick<StoredConnection, "level" | "roomId" | "config">,
  message: ChatMessage,
  context: ImMessageContext,
): "now" | "batch" | "skip" {
  if (message.kind === "schedule") return "skip";
  // 新邮件提醒由邮箱连接器自己推给房主（开头带房间名），这里再推就重复了
  if (message.kind === "mail") return "skip";
  if (message.senderType === "human" && message.senderId === context.ownerId) return "skip";
  const level =
    connection.level === "all" &&
    message.roomId !== connection.roomId &&
    connection.config.crossRoomAll !== "true"
      ? "mine"
      : connection.level;
  // 房间里的系统提示（例如自动设了主 Agent）只给网页看，不推到 IM
  if (message.kind === "notice") return "skip";
  if (message.kind === "delegation" || message.kind === "receipt") {
    return context.mentionsOwner ? "now" : "skip";
  }
  if (message.kind === "progress") {
    if (!context.ownersTask) return "skip";
    if (level === "im") return context.fromIm ? "now" : "skip";
    return context.mentionsOwner || level === "mine" ? "now" : "batch";
  }
  if (context.mentionsOwner) return "now";
  // 权限申请（含访客、飞书群里发起的任务）只有房主能批：不管档位都推房主
  if (message.kind === "question" && message.approval && context.ownerId) return "now";
  if (message.senderType !== "agent") return level === "all" ? "batch" : "skip";
  if (message.via || message.kind === "topic") return "skip";
  if (
    message.kind !== "question" &&
    (context.mentionsAgent || (context.parentSenderType === "agent" && !context.reportsBack))
  ) {
    return "skip";
  }
  if (level === "im") return context.fromIm ? "now" : "skip";
  if (message.kind === "question" && (level === "all" || context.ownersTask)) return "now";
  if (level === "agents" || level === "all") return "batch";
  return "skip";
}
