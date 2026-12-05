import { useMemo } from "react";
import type { ChatMessage, Invocation } from "@superhive/protocol";
import { cardAttention, groupLiveCards, showsLiveCard, sortCards } from "./thinking-card";

export type LiveCard = { invocation: Invocation; batch: Invocation[] };

export type LiveCards = {
  /** 对话流里的「思考中」过程卡：执行中的每人一张（合批的几条算一张），这一轮还没结束的等你回答各一张 */
  liveCards: LiveCard[];
  /**
   * 调用 → 对话流里展示它过程的那张卡：合批的几条指向同一张；排队中的还没开工，
   * 指向同一个 Agent 正在做的那张，看看它在忙什么
   */
  processCardOf: ReadonlyMap<string, string>;
  /** 消息 → 挂在它下面的过程卡 */
  cardsUnder: ReadonlyMap<string, LiveCard[]>;
  /** 过程卡 → 它挂在哪条消息下面 */
  cardHostOf: ReadonlyMap<string, string>;
};

/**
 * 过程卡挂在哪里、每次调用对应哪张卡。对话流（画卡片）和输入框上方的胶囊（点了跳到卡片）都用它，
 * 两边的口径一致。
 * 卡片挂在它在处理的那条消息下面（合批的挂在最早一条下面）；触发消息没载入时没有位置，只在胶囊里露面，点了先补拉再跳。
 * 等你决定的不单独出卡：触发消息下的状态条有继续、忽略，过程回顾也在那里
 */
export function useLiveCards(
  invocations: ReadonlyMap<string, Invocation>,
  messages: readonly ChatMessage[],
  roomId: string,
): LiveCards {
  const recalledMessageIds = useMemo(
    () => new Set(messages.filter((message) => message.deletedAt).map((message) => message.id)),
    [messages],
  );
  const liveCards = useMemo(
    () =>
      groupLiveCards(
        sortCards(
          [...invocations.values()].filter(
            (invocation) =>
              invocation.roomId === roomId &&
              !invocation.messageRecalled &&
              !recalledMessageIds.has(invocation.messageId) &&
              showsLiveCard(invocation),
          ),
        ),
      ),
    [invocations, roomId, recalledMessageIds],
  );
  const processCardOf = useMemo(() => {
    const cardOf = new Map<string, string>();
    const liveByAgent = new Map<string, string>();
    for (const { invocation, batch } of liveCards) {
      for (const item of batch) cardOf.set(item.id, invocation.id);
      if (!cardAttention(invocation) && !liveByAgent.has(invocation.agentId))
        liveByAgent.set(invocation.agentId, invocation.id);
    }
    for (const invocation of invocations.values()) {
      if (invocation.status !== "queued" || cardOf.has(invocation.id)) continue;
      const card = liveByAgent.get(invocation.agentId);
      if (card) cardOf.set(invocation.id, card);
    }
    return cardOf;
  }, [liveCards, invocations]);
  const { cardsUnder, cardHostOf } = useMemo(() => {
    const messageById = new Map(messages.map((message) => [message.id, message]));
    const under = new Map<string, LiveCard[]>();
    const hostOf = new Map<string, string>();
    for (const group of liveCards) {
      const host = group.batch
        .map((item) => messageById.get(item.messageId))
        .filter((message): message is ChatMessage => Boolean(message && !message.deletedAt))
        .sort((a, b) => a.seq - b.seq)[0];
      if (!host) continue;
      hostOf.set(group.invocation.id, host.id);
      const list = under.get(host.id);
      if (list) list.push(group);
      else under.set(host.id, [group]);
    }
    return { cardsUnder: under, cardHostOf: hostOf };
  }, [liveCards, messages]);
  return { liveCards, processCardOf, cardsUnder, cardHostOf };
}
