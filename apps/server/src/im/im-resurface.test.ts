import { describe, expect, it } from "vitest";
import {
  RESURFACE_DEBOUNCE_MS,
  buriedForHint,
  countAfter,
  dueForResurface,
  groupWaiting,
  invocationWaitsForHuman,
  sentOrder,
  type WaitingCard,
} from "./im-resurface.js";
import type { SentDelivery, SentMark } from "./im-store.js";

const PRIVATE = "user:owner";
const GROUP = "oc_group";

function card(id: string, seq: number, extra: Partial<SentDelivery> = {}): SentDelivery {
  return {
    id,
    connectionId: "c1",
    eventKey: `msg:${id}`,
    chatId: PRIVATE,
    text: id,
    attempts: 0,
    status: "sent",
    externalId: `ext-${id}`,
    sentSeq: seq,
    createdAt: `2026-12-03T08:00:${String(seq).padStart(2, "0")}.000Z`,
    rich: { title: `问题 ${id}`, tone: "question", summary: id },
    check: { kind: "question", messageId: `m-${id}` },
    ...extra,
  };
}

const mark = (externalId: string, seq?: number, chatId = PRIVATE): SentMark => ({
  chatId,
  externalId,
  ...(seq !== undefined ? { sentSeq: seq } : {}),
  createdAt: `2026-12-03T08:00:${String(seq ?? 0).padStart(2, "0")}.000Z`,
});

/** 排着还没发出：没有平台 ID */
function unsent(row: SentDelivery): SentDelivery {
  const next = { ...row };
  delete next.externalId;
  return next;
}

const group = (rows: SentDelivery[], waiting: (root: SentDelivery) => boolean = () => true) =>
  groupWaiting({
    rows,
    root: () => undefined,
    inConversation: (chatId) => chatId.startsWith("user:"),
    waiting,
  });

describe("被冲上去的等人卡片", () => {
  it("先后：有序号的按序号；升级前没有序号的排在前面，彼此按入队时间", () => {
    expect(sentOrder({ sentSeq: 2 }, { sentSeq: 5 })).toBeLessThan(0);
    expect(sentOrder({ createdAt: "2026-12-03T09:00:00Z" }, { sentSeq: 1 })).toBeLessThan(0);
    expect(
      sentOrder({ createdAt: "2026-12-03T08:00:00Z" }, { createdAt: "2026-12-03T07:00:00Z" }),
    ).toBeGreaterThan(0);
  });

  it("同一件事的原卡片和副本归成一项，最新发出的那张算数；排着副本、群里的、处理过的分开看", () => {
    const rows = [
      card("q1", 1),
      card("q1-re", 6, { copyOf: "q1", externalId: "ext-q1-re" }),
      card("q2", 2),
      unsent(card("q2-re", 0, { copyOf: "q2", status: "pending" })),
      card("g1", 3, { chatId: GROUP }),
      card("q3", 4, {
        rich: { title: "x", tone: "danger", summary: "x", resolved: { text: "已重试", ok: true } },
      }),
    ];
    const items = group(rows);
    expect(items.map((item) => [item.id, item.live.id, item.queued])).toEqual([
      ["q2", "q2", true],
      ["q1", "q1-re", false],
    ]);
    // 不在等了的（答过、收回）不算
    expect(group(rows, (root) => root.id !== "q1").map((item) => item.id)).toEqual(["q2"]);
  });

  it("原卡片早于查询窗口：按 ID 找回来", () => {
    const root = card("old", 1);
    const items = groupWaiting({
      rows: [card("old-re", 3, { copyOf: "old" })],
      root: (id) => (id === "old" ? root : undefined),
      inConversation: () => true,
      waiting: () => true,
    });
    expect(items.map((item) => [item.root.id, item.live.id])).toEqual([["old", "old-re"]]);
  });

  it("之后又发了几条：只数这个会话的，同一张合并卡片算一条，不数自己", () => {
    const items = countAfter(
      group([card("q1", 2)]),
      [
        mark("ext-q1", 2),
        mark("ext-a", 1),
        mark("ext-b", 3),
        mark("ext-digest", 4),
        mark("ext-digest", 4),
        mark("ext-group", 5, GROUP),
        mark("ext-c", 6),
      ],
      (chatId) => chatId.startsWith("user:"),
    );
    expect(items[0]!.after).toBe(3);
  });

  const waiting = (id: string, after: number, queued = false): WaitingCard => ({
    id,
    root: card(id, 1),
    live: card(id, 1),
    queued,
    after,
  });

  it("底部提示：之后发了 3 条以上才算被冲上去；正在发的、排着副本的不算", () => {
    const items = [waiting("a", 2), waiting("b", 3), waiting("c", 9), waiting("d", 5, true)];
    expect(buriedForHint(items, new Set()).map((item) => item.id)).toEqual(["b", "c"]);
    expect(buriedForHint(items, new Set(["c"])).map((item) => item.id)).toEqual(["b"]);
  });

  it("点了放到下面：已经是最后一条的、排着的、一分钟内刚发过的不发，一次最多 3 件、最早的在前", () => {
    const items = [
      waiting("a", 0),
      waiting("b", 1),
      waiting("c", 4, true),
      waiting("d", 7),
      waiting("e", 8),
      waiting("f", 9),
      waiting("g", 10),
    ];
    const now = 1_000_000;
    const recent = new Map([["d", now - 10_000]]);
    expect(dueForResurface(items, (id) => recent.get(id), now).map((item) => item.id)).toEqual([
      "b",
      "e",
      "f",
    ]);
    // 过了一分钟可以再放
    expect(
      dueForResurface(items, (id) => recent.get(id), now + RESURFACE_DEBOUNCE_MS).map(
        (item) => item.id,
      ),
    ).toEqual(["b", "d", "e"]);
  });

  it("停着等人的调用：被拦下、能继续的结果未知、上游出错中断；普通失败和普通结果未知不算", () => {
    expect(invocationWaitsForHuman({ status: "blocked" })).toBe(true);
    expect(
      invocationWaitsForHuman({
        status: "timed_out",
        detailText: { key: "bridge.crashedMidTurn" },
      }),
    ).toBe(true);
    expect(
      invocationWaitsForHuman({
        status: "failed",
        detailText: { key: "bridge.upstreamFailed", params: {} },
      }),
    ).toBe(true);
    expect(invocationWaitsForHuman({ status: "failed", detail: "上游模型服务出错：529" })).toBe(
      true,
    );
    expect(invocationWaitsForHuman({ status: "failed", detail: "退出码 1" })).toBe(false);
    expect(invocationWaitsForHuman({ status: "timed_out" })).toBe(false);
    expect(invocationWaitsForHuman({ status: "completed" })).toBe(false);
  });
});
