import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { pickInbox } from "./inbox.js";

function message(seq: number, chatter = false): ChatMessage {
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    roomId: "zai",
    seq,
    senderId: "00000000-0000-4000-8000-000000000999",
    senderName: chatter ? "张三" : "rd",
    senderType: "human",
    content: chatter ? `闲聊 ${seq}` : `@helper 第 ${seq} 条`,
    mentions: [],
    traceId: "00000000-0000-4000-8000-000000000998",
    hopCount: 0,
    createdAt: "2026-12-05T06:00:00.000Z",
    ...(chatter ? { via: { channel: "feishu" as const, passive: true, chatter: true } } : {}),
  };
}

const seqs = (messages: ChatMessage[]) => messages.map((item) => item.seq);

describe("pickInbox", () => {
  it("没有新消息时不附", () => {
    expect(pickInbox([])).toBeUndefined();
  });

  it("群里刷屏：@ Agent 的消息排在闲聊前面，闲聊只附最近几条，其余只报个数", () => {
    // 1..40 里第 3、25、38 条是 @ Agent 的，其余都是闲聊
    const fresh = Array.from({ length: 40 }, (_, index) =>
      message(index + 1, ![3, 25, 38].includes(index + 1)),
    );
    const picked = pickInbox(fresh)!;
    expect(seqs(picked.messages)).toEqual([3, 25, 38, 35, 36, 37, 39, 40]);
    expect(picked.omittedChatter).toBe(32);
    expect(picked.cursorSeq).toBe(40);
    expect(picked.remaining).toBe(0);
  });

  it("没有闲聊时和原来一样：按 seq 附前 20 条，后面的下次再附", () => {
    const fresh = Array.from({ length: 25 }, (_, index) => message(index + 1));
    const picked = pickInbox(fresh)!;
    expect(seqs(picked.messages)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(picked.cursorSeq).toBe(20);
    expect(picked.remaining).toBe(5);
    expect(picked.omittedChatter).toBe(0);
  });

  it("不是闲聊的就超出了：装满不附闲聊，游标以内的闲聊只报个数，以后的下次再附", () => {
    const fresh = Array.from({ length: 30 }, (_, index) => message(index + 1, index % 3 === 0));
    const picked = pickInbox(fresh)!;
    // 不是闲聊的是 2、3、5、6……，第 20 条是 30
    expect(picked.messages).toHaveLength(20);
    expect(picked.messages.every((item) => !item.via?.chatter)).toBe(true);
    expect(picked.cursorSeq).toBe(30);
    expect(picked.omittedChatter).toBe(10);
    expect(picked.remaining).toBe(0);
    const more = [...fresh, ...Array.from({ length: 4 }, (_, index) => message(31 + index))];
    const next = pickInbox(more)!;
    expect(next.cursorSeq).toBe(30);
    expect(next.remaining).toBe(4);
  });

  it("只有几条闲聊：都附上", () => {
    const picked = pickInbox([message(1, true), message(2), message(3, true)])!;
    expect(seqs(picked.messages)).toEqual([2, 1, 3]);
    expect(picked.omittedChatter).toBe(0);
  });
});
