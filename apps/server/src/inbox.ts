import { isGroupChatter, type ChatMessage } from "@superhive/protocol";

/** 工具结果附带的新消息最多几条 */
export const INBOX_LIMIT = 20;
/** 其中群闲聊最多几条（取最近的），其余只报个数：飞书群一热闹，每次工具调用都附一长串闲聊没有用 */
export const INBOX_CHATTER_LIMIT = 5;

export type InboxPick = {
  /** 要附上的：不是闲聊的在前，闲聊在后，各自按 seq */
  messages: ChatMessage[];
  /** 游标推进到这里：之后的下次再附 */
  cursorSeq: number;
  /** 游标以内、没附上的群闲聊（不再补发，只报个数） */
  omittedChatter: number;
  /** 游标以后、下次再附的 */
  remaining: number;
};

/**
 * 从游标之后的新消息（按 seq 升序）里挑这次附带的：不是群闲聊的一律先列，最多 INBOX_LIMIT 条；
 * 还有空位时附上游标以内最近的几条闲聊，其余闲聊只报个数。群里刷屏时，@ 了 Agent 的那条不会被挤掉
 */
export function pickInbox(
  fresh: readonly ChatMessage[],
  limit = INBOX_LIMIT,
  chatterLimit = INBOX_CHATTER_LIMIT,
): InboxPick | undefined {
  if (fresh.length === 0) return undefined;
  const important = fresh.filter((message) => !isGroupChatter(message));
  // 不是闲聊的超出条数：游标停在附上的最后一条，后面的下次再附；装满之后就不附闲聊了
  const overflow = important.length > limit;
  const kept = overflow ? important.slice(0, limit) : important;
  const cursorSeq = overflow ? kept.at(-1)!.seq : fresh.at(-1)!.seq;
  const chatter = fresh.filter((message) => message.seq <= cursorSeq && isGroupChatter(message));
  const room = Math.max(0, Math.min(chatterLimit, limit - kept.length));
  const shownChatter = room > 0 ? chatter.slice(-room) : [];
  return {
    messages: [...kept, ...shownChatter],
    cursorSeq,
    omittedChatter: chatter.length - shownChatter.length,
    remaining: fresh.filter((message) => message.seq > cursorSeq).length,
  };
}
