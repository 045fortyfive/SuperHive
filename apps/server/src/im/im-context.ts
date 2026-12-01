import type { ImTextKey, ImTextParams } from "./im-texts.js";
import type { ImContext, ImContextItem } from "./types.js";

/**
 * IM 消息带进房间的上下文：被回复的那条、话题开头和话题里最近几条、转发的聊天记录。
 * 这些都是别人说过的话，写进房间时只当参考：@ 一律换成全角 ＠（不再叫醒原文里 @ 到的人），
 * 按字数预算截断，并在开头写明不是新指令。
 */

type Translate = (key: ImTextKey, params?: ImTextParams) => string;

/** 引用别人的话不该再把原文里 @ 到的人叫醒一遍：@ 换成全角 ＠（和网页引用回复同一条规则） */
export function neutralizeMentions(text: string): string {
  return text.replace(/(?<![A-Za-z0-9_.])@(?=[\p{L}\p{N}_.-])/gu, "＠");
}

/** 按字符（不拆代理对）截到 max，超出时末尾加「…」 */
export function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join("")}…` : text;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 发送时间：今天的只写时分，今年的写月日时分，更早的带年份（按这台电脑的时区） */
export function formatSentAt(value: string | number | undefined, now = Date.now()): string {
  if (value === undefined || value === "") return "";
  const date = new Date(typeof value === "number" ? value : value);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return time;
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return date.getFullYear() === today.getFullYear()
    ? `${day} ${time}`
    : `${date.getFullYear()}-${day} ${time}`;
}

/** Markdown 粗体里的名字：* 和 _ 转义，免得把格式搅乱 */
export function boldName(name: string): string {
  return `**${name.replace(/([*_`\\])/g, "\\$1")}**`;
}

/** 写进引用块：每行前加「> 」，空行写成「>」 */
export function quoteLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * 房间里一条消息的摘要（引用它时用）：去掉开头的引用块、代码块缩成「[代码]」、去掉 Markdown 记号，
 * 取前 3 行、每行最多 120 字，@ 换成全角。和网页「引用回复」的摘要一样长
 */
export function roomExcerpt(content: string, codeLabel = "[代码]", maxLines = 3): string[] {
  const lines = content.split("\n");
  let start = 0;
  if (/^> #\d+ · /.test(lines[0] ?? "")) {
    start = 1;
    while (start < lines.length && /^>/.test(lines[start]!)) start += 1;
  }
  const body = lines
    .slice(start)
    .join("\n")
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|$)|$)/gm, codeLabel)
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>+)\s+/, "")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__|~~|`)/g, "")
        .trim(),
    )
    .filter(Boolean);
  const picked = body.slice(0, maxLines).map((line) => neutralizeMentions(clip(line, 120)));
  if (body.length > maxLines && picked.length) picked[picked.length - 1] += "…";
  return picked;
}

/**
 * 引用房间里已有的那条消息：和网页「引用回复」同一个格式（第一行固定是「> #序号 · 发送者」），
 * 网页据此显示成引用卡片、点了能跳过去，Agent 读到的就是这段 Markdown
 */
export function roomQuote(
  seq: number,
  senderName: string,
  content: string,
  options: { codeLabel?: string; maxLines?: number; empty?: string } = {},
): string {
  const excerpt = roomExcerpt(content, options.codeLabel, options.maxLines);
  if (!excerpt.length && options.empty) excerpt.push(options.empty);
  return [`> #${seq} · ${senderName}`, ...excerpt.map((line) => `> ${line}`)].join("\n");
}

/** 上下文的字数预算（UTF-16 字符）：总共、被回复那条、最开始那条、话题里每条 */
export const CONTEXT_BUDGET = { total: 2400, parent: 1200, root: 600, thread: 300 } as const;

/** 被回复的是一段转发的聊天记录时，这一条最多多少字（不占上面的总预算） */
export const LONG_ITEM_CHARS = 12_000;

/** 话题里最多带几条（不含话题开头那条） */
export const CONTEXT_THREAD_ITEMS = 6;

/** 上下文里已经在房间里的那条：写成「#序号」指过去，不再重复正文 */
export type RoomRef = { seq: number; senderName: string };

/**
 * 上下文写成一段引用块，放在人发的话后面。顺序：最开始那条 → 话题里的回复（从早到晚）→ 被回复的那条；
 * 被回复的优先，其次是开头，话题里的回复从新往旧塞到预算用完为止，塞不下的计入「没带上」
 */
export function formatContext(
  context: ImContext | undefined,
  t: Translate,
  options: {
    inThread?: boolean;
    roomRef?: (externalId: string) => RoomRef | undefined;
    now?: number;
  } = {},
): string {
  if (!context) return "";
  const seen = new Set<string>();
  const items = context.items.filter((item) => {
    if (seen.has(item.externalId)) return false;
    seen.add(item.externalId);
    return true;
  });
  const parent = items.find((item) => item.relation === "parent");
  const root = items.find((item) => item.relation === "root");
  const thread = items
    .filter((item) => item.relation === "thread")
    .sort((a, b) => (a.sentAt ?? "").localeCompare(b.sentAt ?? ""));
  let left: number = CONTEXT_BUDGET.total;
  const render = (item: ImContextItem, limit: number, label?: string): string => {
    const ref = options.roomRef?.(item.externalId);
    const when = formatSentAt(item.sentAt, options.now);
    const head = [
      label,
      `${boldName(ref?.senderName ?? item.sender)}${ref ? ` #${ref.seq}` : ""}`,
      when,
    ]
      .filter(Boolean)
      .join(" · ");
    // 已经在房间里的那条写个开头就够了，Agent 按 #序号 能找到全文；转发的聊天记录整段都是材料，单独算预算
    const max = item.long ? LONG_ITEM_CHARS : Math.max(20, Math.min(ref ? 80 : limit, left));
    const body = neutralizeMentions(clip(item.text.trim(), max));
    if (!item.long) left -= body.length;
    return `${head}：${body}`;
  };
  // 被回复那条就是话题开头时（话题里的回复都这样）只写一次，标成「话题」排最前
  const parentIsRoot =
    Boolean(parent && options.inThread) && (!root || root.externalId === parent!.externalId);
  // 先算被回复那条（最要紧），再算开头那条，最后话题里的回复从新往旧塞
  const parentLine = parent
    ? render(
        parent,
        CONTEXT_BUDGET.parent,
        t(parentIsRoot ? "im.context.threadRoot" : "im.context.parent"),
      )
    : undefined;
  const rootLine =
    root && root.externalId !== parent?.externalId
      ? render(
          root,
          CONTEXT_BUDGET.root,
          t(options.inThread ? "im.context.threadRoot" : "im.context.root"),
        )
      : undefined;
  let omitted = context.omitted ?? 0;
  const threadLines: string[] = [];
  for (const item of [...thread].reverse()) {
    if (left < 40) {
      omitted += 1;
      continue;
    }
    threadLines.unshift(render(item, CONTEXT_BUDGET.thread));
  }
  const ordered = parentIsRoot
    ? [parentLine!, ...threadLines]
    : [rootLine, ...threadLines, parentLine].filter((line): line is string => Boolean(line));
  const notes: string[] = [];
  if (omitted > 0) notes.push(t("im.context.omitted", { count: omitted }));
  if (context.unavailable) notes.push(t(`im.context.${context.unavailable}`));
  if (!ordered.length && !notes.length) return "";
  return quoteLines([t("im.context.header"), ...ordered, ...notes].join("\n"));
}

/** 被动同步的群消息回复了别人：后面跟一行「回复 某人：摘要」（不派活，只给看的人和 Agent 一点上下文） */
export function formatReplyLine(context: ImContext | undefined, t: Translate): string {
  const parent = context?.items.find((item) => item.relation === "parent");
  if (!parent) return "";
  const excerpt = neutralizeMentions(clip(parent.text.replace(/\s+/g, " ").trim(), 80));
  return `> ${t("im.context.replyTo")} ${boldName(parent.sender)}：${excerpt}`;
}
