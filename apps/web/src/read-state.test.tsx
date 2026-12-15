// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { MetaResponse } from "@superhive/protocol";
import {
  countsAsNewMessage,
  mergeReadSeqs,
  mergeReadStateUpdates,
  readSeqsAhead,
  roomHasUnread,
  schedulesSeenKey,
  useReadState,
} from "./read-state";

const meta = { joinToken: "token" } as MetaResponse;

function stubServer(initial: {
  rooms: Record<string, number>;
  schedulesSeenAt?: string;
  seenInvocations?: string[];
}) {
  const server = { state: initial, writes: [] as unknown[], failWrites: false };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        if (server.failWrites) return new Response("{}", { status: 503 });
        const body = JSON.parse(String(init.body)) as {
          rooms?: Record<string, number>;
          schedulesSeenAt?: string;
          seenInvocations?: string[];
        };
        server.writes.push(body);
        server.state = {
          ...server.state,
          rooms: mergeReadSeqs(server.state.rooms, body.rooms ?? {}),
          ...(body.schedulesSeenAt ? { schedulesSeenAt: body.schedulesSeenAt } : {}),
          ...(server.state.seenInvocations || body.seenInvocations
            ? {
                seenInvocations: [
                  ...new Set([
                    ...(server.state.seenInvocations ?? []),
                    ...(body.seenInvocations ?? []),
                  ]),
                ],
              }
            : {}),
        };
        return new Response(JSON.stringify(body));
      }
      return new Response(JSON.stringify(server.state));
    }),
  );
  return server;
}

const render = () => renderHook(() => useReadState({ base: "", authToken: "token", meta }));

describe("合并已读位置", () => {
  it("逐个房间取较大值，没变时返回原对象", () => {
    const current = { a: 3, b: 5 };
    expect(mergeReadSeqs(current, { a: 2, b: 5 })).toBe(current);
    expect(mergeReadSeqs(current, { a: 4, c: 1 })).toEqual({ a: 4, b: 5, c: 1 });
    expect(readSeqsAhead({ a: 4, b: 5, c: 0 }, { a: 3, b: 6 })).toEqual({ a: 4 });
    expect(
      mergeReadStateUpdates(
        { rooms: { a: 2 }, schedulesSeenAt: "2026-11-28T00:00:01.000Z" },
        { rooms: { a: 1, b: 1 }, schedulesSeenAt: "2026-11-28T00:00:00.000Z" },
      ),
    ).toEqual({ rooms: { a: 2, b: 1 }, schedulesSeenAt: "2026-11-28T00:00:01.000Z" });
    // 看过的任务提醒取并集，没有就不带
    expect(
      mergeReadStateUpdates({ seenInvocations: ["x", "y"] }, { seenInvocations: ["y", "z"] }),
    ).toEqual({ seenInvocations: ["x", "y", "z"] });
    expect(mergeReadStateUpdates({ rooms: { a: 1 } }, {})).toEqual({ rooms: { a: 1 } });
  });
});

describe("未读只看算未读的消息", () => {
  it("后面只有系统提示时不算未读，再来普通消息照常算；旧 Server 没有 unreadSeq 时退回 latestSeq", () => {
    const read = { general: 6 };
    expect(roomHasUnread({ id: "general", latestSeq: 8, unreadSeq: 6 }, read)).toBe(false);
    expect(roomHasUnread({ id: "general", latestSeq: 9, unreadSeq: 9 }, read)).toBe(true);
    expect(roomHasUnread({ id: "general", latestSeq: 8 }, read)).toBe(true);
    expect(roomHasUnread({ id: "general", latestSeq: 6 }, read)).toBe(false);
    // 只有系统提示的房间，从没读过也不亮
    expect(roomHasUnread({ id: "quiet", latestSeq: 3, unreadSeq: 0 }, read)).toBe(false);
  });

  it("系统提示不算新消息，其它种类都算", () => {
    expect(countsAsNewMessage({ kind: "notice" })).toBe(false);
    expect(countsAsNewMessage({})).toBe(true);
    expect(countsAsNewMessage({ kind: "receipt" })).toBe(true);
    expect(countsAsNewMessage({ kind: "progress" })).toBe(true);
  });

  it("飞书群闲聊不算新消息，@ 了房主、房主自己在群里说的照常算", () => {
    expect(countsAsNewMessage({ via: { passive: true, chatter: true } })).toBe(false);
    expect(countsAsNewMessage({ via: { passive: true } })).toBe(true);
  });
});

describe("useReadState", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("首次对齐：两边取较大值，本地更新的写回 Server", async () => {
    localStorage.setItem("superhive.read-seq.a", "7");
    localStorage.setItem("superhive.read-seq.b", "1");
    localStorage.setItem(schedulesSeenKey, "2026-11-28T00:00:05.000Z");
    const server = stubServer({
      rooms: { b: 9, c: 3 },
      schedulesSeenAt: "2026-11-28T00:00:01.000Z",
    });
    const { result } = render();
    await act(() => result.current.sync(["a", "b", "c"]));
    expect(result.current.readSeqs).toEqual({ a: 7, b: 9, c: 3 });
    expect(server.writes).toEqual([
      { rooms: { a: 7 }, schedulesSeenAt: "2026-11-28T00:00:05.000Z" },
    ]);
    // Server 上更大的也写进本地缓存，离线时照样显示已读
    expect(localStorage.getItem("superhive.read-seq.b")).toBe("9");
    expect(localStorage.getItem("superhive.read-seq.c")).toBe("3");
  });

  it("这台设备读了：只进不退，攒一下再写，一次写完", async () => {
    const server = stubServer({ rooms: {} });
    const { result } = render();
    act(() => result.current.advance({ a: 3 }));
    act(() => result.current.advance({ a: 5 }));
    act(() => result.current.advance({ a: 4 }));
    act(() => result.current.advance({ b: 2 }));
    expect(result.current.readSeqs).toEqual({ a: 5, b: 2 });
    expect(server.writes).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toEqual([{ rooms: { a: 5, b: 2 } }]);
    // 没往前走的不再写
    act(() => result.current.advance({ a: 5 }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toHaveLength(1);
  });

  it("其他设备推过来的并进来、不写回；旧的不会把已读倒回去", async () => {
    const server = stubServer({ rooms: {} });
    const { result } = render();
    act(() => result.current.advance({ a: 8 }));
    act(() => result.current.apply({ rooms: { a: 6, b: 4 } }));
    expect(result.current.readSeqs).toEqual({ a: 8, b: 4 });
    expect(localStorage.getItem("superhive.read-seq.b")).toBe("4");
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toEqual([{ rooms: { a: 8 } }]);
  });

  it("没写上的留着，下次对齐时补上", async () => {
    const server = stubServer({ rooms: {} });
    server.failWrites = true;
    const { result } = render();
    act(() => result.current.advance({ a: 2 }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toEqual([]);
    server.failWrites = false;
    await act(() => result.current.sync(["a"]));
    await waitFor(() => expect(server.writes).toEqual([{ rooms: { a: 2 } }]));
  });

  it("看过的任务提醒：本地马上记下、攒一下写回；推来的、对齐时读回来的并进来、不写回；没写上的留着", async () => {
    const server = stubServer({ rooms: {}, seenInvocations: ["old:unseen:1"] });
    server.failWrites = true;
    const { result } = render();
    act(() => result.current.markInvocationsSeen(["a:unseen:1"]));
    act(() => result.current.markInvocationsSeen(["b:failed:2"]));
    expect([...result.current.seenInvocations]).toEqual(["a:unseen:1", "b:failed:2"]);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toEqual([]);
    // 别的设备推来的：并进来，已经有的不重复，同一份不变
    const before = result.current.seenInvocations;
    act(() => result.current.apply({ rooms: {}, seenInvocations: ["a:unseen:1"] }));
    expect(result.current.seenInvocations).toBe(before);
    act(() => result.current.apply({ rooms: {}, seenInvocations: ["c:unknown:1"] }));
    expect([...result.current.seenInvocations]).toEqual([
      "a:unseen:1",
      "b:failed:2",
      "c:unknown:1",
    ]);
    // 重连对齐：Server 上记着的读回来，刚才没写上的这次补上，推来的不写回
    server.failWrites = false;
    await act(() => result.current.sync([]));
    await waitFor(() =>
      expect(server.writes).toEqual([{ seenInvocations: ["a:unseen:1", "b:failed:2"] }]),
    );
    expect(result.current.seenInvocations.has("old:unseen:1")).toBe(true);
  });

  it("房间「标为已看」的时间：本地马上记下、攒一下写回，同一个房间取较晚的；推来的、对齐时读回来的并进来、不写回", async () => {
    const server = stubServer({ rooms: {} });
    (server.state as Record<string, unknown>).unseenClearedAt = {
      old: "2026-11-28T00:00:00.000Z",
    };
    const { result } = render();
    act(() => result.current.markRoomsUnseenCleared({ a: "2026-12-16T03:00:00.000Z" }));
    act(() =>
      result.current.markRoomsUnseenCleared({
        a: "2026-12-16T02:00:00.000Z",
        b: "2026-12-16T03:01:00.000Z",
      }),
    );
    expect(result.current.unseenClearedAt).toEqual({
      a: "2026-12-16T03:00:00.000Z",
      b: "2026-12-16T03:01:00.000Z",
    });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toEqual([
      { unseenClearedAt: { a: "2026-12-16T03:00:00.000Z", b: "2026-12-16T03:01:00.000Z" } },
    ]);
    // 别的设备推来的：更早的不动（还是原来那一份），更晚的跟着走
    const before = result.current.unseenClearedAt;
    act(() =>
      result.current.apply({ rooms: {}, unseenClearedAt: { a: "2026-12-16T01:00:00.000Z" } }),
    );
    expect(result.current.unseenClearedAt).toBe(before);
    act(() =>
      result.current.apply({ rooms: {}, unseenClearedAt: { a: "2026-12-16T03:05:00.000Z" } }),
    );
    expect(result.current.unseenClearedAt.a).toBe("2026-12-16T03:05:00.000Z");
    // 重连对齐：Server 上记着的读回来，不写回
    await act(() => result.current.sync([]));
    expect(result.current.unseenClearedAt.old).toBe("2026-11-28T00:00:00.000Z");
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toHaveLength(1);
  });

  it("合并两次要写的：各房间「标为已看」取较晚的", () => {
    expect(
      mergeReadStateUpdates(
        { unseenClearedAt: { a: "2026-12-16T03:00:00.000Z" } },
        { unseenClearedAt: { a: "2026-12-16T02:00:00.000Z", b: "2026-12-16T01:00:00.000Z" } },
      ),
    ).toEqual({
      unseenClearedAt: { a: "2026-12-16T03:00:00.000Z", b: "2026-12-16T01:00:00.000Z" },
    });
  });

  it("打开定时任务面板的时间也写回 Server，推来更晚的跟着更新", async () => {
    const server = stubServer({ rooms: {} });
    const { result } = render();
    act(() => result.current.markSchedulesSeen());
    const seenAt = result.current.schedulesSeenAt;
    expect(seenAt).not.toBe("");
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(server.writes).toEqual([{ schedulesSeenAt: seenAt }]);
    act(() => result.current.apply({ rooms: {}, schedulesSeenAt: "2000-01-01T00:00:00.000Z" }));
    expect(result.current.schedulesSeenAt).toBe(seenAt);
    act(() => result.current.apply({ rooms: {}, schedulesSeenAt: "2999-01-01T00:00:00.000Z" }));
    expect(result.current.schedulesSeenAt).toBe("2999-01-01T00:00:00.000Z");
    expect(localStorage.getItem(schedulesSeenKey)).toBe("2999-01-01T00:00:00.000Z");
  });
});
