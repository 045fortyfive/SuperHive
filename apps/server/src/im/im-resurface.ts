/**
 * 飞书私聊里等人处理的卡片（等你回答、等你放行、等你决定）被后面的消息冲上去了：
 * 之后发的卡片底部提示「还有 N 件等你处理」，点「放到下面」（或发「待处理」）把它们重新发一张到底部，
 * 原来那张原地改成「已移到下方 ↓」。飞书没有接口能让客户端跳到某条消息，所以只能重新发。
 * 这里只放和中枢状态无关的判断：哪些卡片还停着、各自之后又发了几条、这次该提示 / 重发哪几件。
 */
import { isResumableUnknown, type Invocation } from "@superhive/protocol";
import type { SentDelivery, SentMark } from "./im-store.js";

/** 原卡片之后这个会话里又发了这么多条，才算被冲上去、开始在后面的卡片底部提示 */
export const RESURFACE_AFTER = 3;
/** 一次最多重新发几件：再多的由最后一张底部的提示接着放，或去网页看 */
export const RESURFACE_MAX = 3;
/** 同一件刚重新发过就不再发（连点两下、飞书重投同一回调） */
export const RESURFACE_DEBOUNCE_MS = 60_000;
/** 只看这么久以内推出去的卡片 */
export const RESURFACE_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** 数「之后又发了几条」时往前多取一点：合并推送攒几分钟才发，入队比发出早 */
export const RESURFACE_MARKS_MARGIN_MS = 60 * 60_000;

/** 一件还停着等人的事在这个会话里的卡片 */
export type WaitingCard = {
  /** 第一次推出去的那条推送的 ID：同一件事的原卡片和副本共用 */
  id: string;
  root: SentDelivery;
  /** 最近发出的那张（离会话底部最近；没重发过就是原卡片） */
  live: SentDelivery;
  /** 已经排了一张副本、还没发出 */
  queued: boolean;
  /** live 之后这个会话里又发了几条（合并推送算一条） */
  after: number;
};

type Ordered = { sentSeq?: number | undefined; createdAt?: string | undefined };

/** 发出的先后：有序号的按序号；升级前发出的没有序号，排在有序号的前面，彼此按入队时间 */
export function sentOrder(a: Ordered, b: Ordered): number {
  const seq = (a.sentSeq ?? 0) - (b.sentSeq ?? 0);
  if (seq !== 0) return seq;
  return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
}

/**
 * 停下来等人亲自动手才往下走的调用（与网页 attention.ts 的 waitsForHuman 同一口径）：
 * 被拦下等放行（blocked）、中途中断等人决定（结果未知且能继续、上游出错自动继续用完）。
 * 普通失败、普通结果未知这一轮已经结束了，不算；等人回答的走提问卡片，不在这里
 */
export function invocationWaitsForHuman(
  invocation: Pick<Invocation, "status" | "detail" | "detailText">,
): boolean {
  if (invocation.status === "blocked") return true;
  if (isResumableUnknown(invocation)) return true;
  return (
    invocation.status === "failed" &&
    (invocation.detailText
      ? invocation.detailText.key === "bridge.upstreamFailed"
      : Boolean(invocation.detail?.startsWith("上游模型服务出错")))
  );
}

/**
 * 把推送记录按「同一件事」归到一起，挑出还停着等人的：rows 是带复核条件的卡片（含排着没发的副本），
 * root 按 ID 找原卡片（原卡片早于查询窗口时），inConversation 判断是不是房主私聊，waiting 复核还在不在等。
 * 按 live 发出的先后排，最早的在前
 */
export function groupWaiting(input: {
  rows: SentDelivery[];
  root(id: string): SentDelivery | undefined;
  inConversation(chatId: string): boolean;
  waiting(root: SentDelivery): boolean;
}): Array<Omit<WaitingCard, "after">> {
  const subjects = new Map<
    string,
    { root?: SentDelivery; copies: SentDelivery[]; queued: boolean }
  >();
  for (const row of input.rows) {
    if (!input.inConversation(row.chatId)) continue;
    const id = row.copyOf ?? row.id;
    const entry = subjects.get(id) ?? { copies: [], queued: false };
    if (row.status === "pending") entry.queued = true;
    else if (row.copyOf) entry.copies.push(row);
    else entry.root = row;
    subjects.set(id, entry);
  }
  const items: Array<Omit<WaitingCard, "after">> = [];
  for (const [id, entry] of subjects) {
    const root = entry.root ?? input.root(id);
    if (!root || root.status !== "sent" || !root.externalId || !input.waiting(root)) continue;
    const live = [root, ...entry.copies].reduce((latest, item) =>
      sentOrder(item, latest) > 0 ? item : latest,
    );
    // 在卡片上处理过了（点了重试、忽略），调用状态还没跟上
    if (live.rich?.resolved) continue;
    items.push({ id, root, live, queued: entry.queued });
  }
  return items.sort((a, b) => sentOrder(a.live, b.live));
}

/** 每件之后这个会话里又发了几条：同一个平台消息 ID 只算一条（合并推送里的几项共用一张卡片） */
export function countAfter(
  items: Array<Omit<WaitingCard, "after">>,
  marks: SentMark[],
  inConversation: (chatId: string) => boolean,
): WaitingCard[] {
  const timeline = marks.filter((mark) => inConversation(mark.chatId));
  return items.map((item) => {
    const later = new Set<string>();
    for (const mark of timeline) {
      if (mark.externalId === item.live.externalId) continue;
      if (sentOrder(mark, item.live) > 0) later.add(mark.externalId);
    }
    return { ...item, after: later.size };
  });
}

/** 发一张新卡片时，底部要提示的几件：被冲上去了、没排着副本、不是这张卡片本身 */
export function buriedForHint(items: WaitingCard[], sending: ReadonlySet<string>): WaitingCard[] {
  return items.filter(
    (item) => !sending.has(item.id) && !item.queued && item.after >= RESURFACE_AFTER,
  );
}

/**
 * 人点了「放到下面」（或发了「待处理」）：要重新发的几件，最早的在前、最多 RESURFACE_MAX 件。
 * 已经是会话里最后一条的、排着副本的、一分钟内刚重发过的不发
 */
export function dueForResurface(
  items: WaitingCard[],
  lastResurfaced: (id: string) => number | undefined,
  now: number,
): WaitingCard[] {
  return items
    .filter((item) => {
      if (item.queued || item.after === 0) return false;
      const at = lastResurfaced(item.id);
      return at === undefined || now - at >= RESURFACE_DEBOUNCE_MS;
    })
    .slice(0, RESURFACE_MAX);
}
