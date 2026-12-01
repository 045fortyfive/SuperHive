// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage, UploadedAttachment } from "@superhive/protocol";
import {
  PENDING_UNSENT_MS,
  confirmedClientIds,
  expirePending,
  usePendingMessages,
  visiblePending,
  type PendingMessage,
} from "./pending-messages";

function fakeSocket(open = true) {
  return {
    readyState: open ? WebSocket.OPEN : WebSocket.CONNECTING,
    sent: [] as string[],
    send(payload: string) {
      this.sent.push(payload);
    },
  };
}

const attachment: UploadedAttachment = {
  id: "00000000-0000-4000-8000-00000000a001",
  name: "截图.png",
  mime: "image/png",
  size: 1024,
  kind: "image",
  sha256: "a".repeat(64),
  roomId: "general",
  expiresAt: "2026-12-02T00:00:00.000Z",
};

const question = {
  id: "00000000-0000-4000-8000-00000000b001",
  roomId: "general",
  seq: 3,
  senderId: "00000000-0000-4000-8000-00000000c001",
  senderName: "helper",
  senderType: "agent",
  content: "选哪个？",
  mentions: [],
  traceId: "00000000-0000-4000-8000-0000000000f0",
  hopCount: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
  kind: "question",
} as ChatMessage;

function entry(clientMessageId: string, extra: Partial<PendingMessage> = {}) {
  return {
    clientMessageId,
    roomId: "general",
    payload: { type: "message.send" as const, clientMessageId, content: `正文 ${clientMessageId}` },
    attachments: [],
    ...extra,
  };
}

function confirmed(clientMessageId: string, senderName = "Alice"): ChatMessage {
  return {
    id: "00000000-0000-4000-8000-00000000d001",
    roomId: "general",
    seq: 9,
    senderId: "00000000-0000-4000-8000-00000000c002",
    senderName,
    senderType: "human",
    content: "x",
    mentions: [],
    traceId: "00000000-0000-4000-8000-0000000000f0",
    hopCount: 0,
    clientMessageId,
    createdAt: "2026-12-01T10:00:00.000Z",
  };
}

describe("pending messages", () => {
  it("只把自己发的、带 clientMessageId 的正式消息算确认", () => {
    const ids = confirmedClientIds(
      [confirmed("a"), confirmed("b", "bob"), { ...confirmed("c"), senderType: "agent" }],
      "alice",
    );
    expect([...ids]).toEqual(["a"]);
  });

  it("列表只显示这个房间、还没确认的", () => {
    const items = [
      { ...entry("a"), createdAt: "", state: "sending" },
      { ...entry("b"), roomId: "other", createdAt: "", state: "sending" },
      { ...entry("c"), createdAt: "", state: "failed" },
    ] as PendingMessage[];
    expect(
      visiblePending(items, "general", new Set(["c"])).map((item) => item.clientMessageId),
    ).toEqual(["a"]);
  });

  it("交出去超过时限才标还没送达；没到点时原样返回同一个数组", () => {
    const items = [
      { ...entry("a"), createdAt: "", state: "sending", sentAt: 1_000 },
      { ...entry("b"), createdAt: "", state: "failed", sentAt: 0 },
    ] as PendingMessage[];
    expect(expirePending(items, 1_000 + PENDING_UNSENT_MS - 1)).toBe(items);
    const expired = expirePending(items, 1_000 + PENDING_UNSENT_MS);
    expect(expired.map((item) => item.state)).toEqual(["unsent", "failed"]);
  });

  it("发出、被拒、重试、拿回：附件、引用和回答关系一路都在；确认后从列表去掉", () => {
    const socket = fakeSocket();
    const socketRef = { current: socket as unknown as WebSocket };
    const { result, rerender } = renderHook(
      ({ messages }: { messages: ChatMessage[] }) =>
        usePendingMessages({ socketRef, messages, username: "Alice", roomId: "general" }),
      { initialProps: { messages: [] as ChatMessage[] } },
    );
    act(() =>
      result.current.send(
        entry("a", {
          attachments: [attachment],
          answering: question,
          quoting: { messageId: question.id, seq: 3, roomId: "general" },
        }),
      ),
    );
    expect(socket.sent.map((raw) => JSON.parse(raw).clientMessageId)).toEqual(["a"]);
    expect(result.current.visible[0]).toMatchObject({
      state: "sending",
      attachments: [attachment],
    });

    // Server 拒了：标没发出去，记下原因；不认识的 clientMessageId 不算
    let matched = false;
    act(() => {
      matched = result.current.fail("a", "附件已过期");
    });
    expect(matched).toBe(true);
    expect(result.current.fail("not-mine", "x")).toBe(false);
    expect(result.current.visible[0]).toMatchObject({ state: "failed", error: "附件已过期" });

    // 重连后不自动重发被拒的；人点重试才发，用同一个 clientMessageId
    act(() => result.current.resend("general"));
    expect(socket.sent).toHaveLength(1);
    act(() => result.current.retry("a"));
    expect(socket.sent).toHaveLength(2);
    expect(JSON.parse(socket.sent[1]!)).toEqual(JSON.parse(socket.sent[0]!));
    expect(result.current.visible[0]!.state).toBe("sending");
    expect(result.current.visible[0]!.error).toBeUndefined();

    // 放回输入框：拿回完整的一条
    let taken: PendingMessage | undefined;
    act(() => {
      taken = result.current.take("a");
    });
    expect(taken).toMatchObject({
      attachments: [attachment],
      answering: question,
      quoting: { messageId: question.id, seq: 3 },
    });
    expect(result.current.pending).toHaveLength(0);

    // 正式消息到了：同一次渲染里就不再显示，之后从待确认里去掉
    act(() => result.current.send(entry("b")));
    rerender({ messages: [confirmed("b")] });
    expect(result.current.visible).toHaveLength(0);
    expect(result.current.pending).toHaveLength(0);
  });

  it("断线时先收下标还没送达，连上后按原 clientMessageId 重发，到点没确认再标还没送达", () => {
    vi.useFakeTimers();
    try {
      const socket = fakeSocket(false);
      const socketRef = { current: socket as unknown as WebSocket };
      const { result } = renderHook(() =>
        usePendingMessages({ socketRef, messages: [], username: "Alice", roomId: "general" }),
      );
      act(() => result.current.send(entry("a")));
      act(() => result.current.send({ ...entry("b"), roomId: "other" }));
      expect(socket.sent).toHaveLength(0);
      expect(result.current.visible[0]!.state).toBe("unsent");

      socket.readyState = WebSocket.OPEN;
      act(() => result.current.resend("general"));
      // 别的房间的等回到那个房间再发
      expect(socket.sent.map((raw) => JSON.parse(raw).clientMessageId)).toEqual(["a"]);
      expect(result.current.visible[0]!.state).toBe("sending");
      act(() => vi.advanceTimersByTime(PENDING_UNSENT_MS));
      expect(result.current.visible[0]!.state).toBe("unsent");
    } finally {
      vi.useRealTimers();
    }
  });
});
