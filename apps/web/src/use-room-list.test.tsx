// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MetaResponse, RoomSummary } from "@superhive/protocol";
import type { ReadStateApi } from "./read-state";
import type { RemoteGuestRoom } from "./remote-servers-model";
import { useRoomList } from "./use-room-list";

const at = (minutesAgo: number) =>
  new Date(Date.parse("2026-12-07T12:00:00Z") - minutesAgo * 60_000).toISOString();

const room = (id: string, minutesAgo: number): RoomSummary =>
  ({
    id,
    name: id,
    createdAt: at(600),
    lastActivityAt: at(minutesAgo),
    onlineCount: 0,
    latestSeq: 0,
  }) as RoomSummary;

const guest = (id: string, minutesAgo: number): RemoteGuestRoom => ({
  kind: "remote",
  id: `remote:http://x:1#${id}`,
  origin: "http://x:1",
  host: "x:1",
  serverName: "小明的 Hive",
  open: true,
  window: true,
  reportedAt: undefined,
  stale: undefined,
  room: {
    id,
    name: id,
    unread: false,
    mention: false,
    attention: 0,
    running: 0,
    current: false,
    lastActivityAt: at(minutesAgo),
  },
});

const meta = { name: "Hive" } as MetaResponse;
const setError = vi.fn();
const readState = {
  readSeqs: {},
  advance: vi.fn(),
  sync: vi.fn(async () => undefined),
} as unknown as ReadStateApi;

type Props = { remote?: readonly RemoteGuestRoom[]; remoteReady?: boolean };

/** 拉房间接口回什么：一组房间，或者一个由用例决定什么时候到的 Promise */
function installRooms(response: RoomSummary[] | Promise<RoomSummary[]> | Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/rooms?includeArchived")) {
        if (response instanceof Response) return response;
        return new Response(JSON.stringify({ rooms: await response }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${String(input)}`);
    }),
  );
}

function renderList(initial: Props) {
  return renderHook(
    (props: Props) =>
      useRoomList({
        base: "http://hive",
        authToken: "token",
        meta,
        isOwner: true,
        username: "rd",
        latestSeqRef: { current: 0 },
        readState,
        setError,
        ...props,
      }),
    { initialProps: initial },
  );
}

const ids = (list: readonly { id: string }[]) => list.map((entry) => entry.id);
/** 不在悬停、里面也没有焦点的列表元素 */
const detached = () => document.createElement("div");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setError.mockClear();
});

describe("useRoomList 冻结顺序：数据没到齐时鼠标已经在列表里", () => {
  it("本机房间还没到、别人的房间先到了：不把别人的那一半记成冻结顺序；本机房间到了再冻，先后是合在一起按活跃排的", async () => {
    let arrive: (rooms: RoomSummary[]) => void = () => undefined;
    installRooms(new Promise<RoomSummary[]>((resolve) => (arrive = resolve)));
    const r1 = "remote:http://x:1#r1";
    const r2 = "remote:http://x:1#r2";
    const { result, rerender } = renderList({
      remote: [guest("r1", 40), guest("r2", 50)],
      remoteReady: true,
    });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual([r1, r2]));
    act(() => result.current.freezeRoomList());
    // 没冻：别人的房间新来了消息照样按活跃重排
    rerender({ remote: [guest("r1", 40), guest("r2", 1)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r2, r1]);

    // 本机房间到了（a、b 都比 r2 旧、比 r1 新）：这时鼠标还在列表里，按合在一起的先后冻住
    act(() => arrive([room("a", 3), room("b", 30)]));
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual([r2, "a", "b", r1]),
    );
    rerender({ remote: [guest("r1", 0), guest("r2", 1)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r2, "a", "b", r1]);
    // 移开以后按活跃重排
    act(() => result.current.thawRoomList(detached()));
    expect(ids(result.current.sidebarRooms.others)).toEqual([r1, r2, "a", "b"]);
  });

  it("整份还没到，先来了一条零星事件（room.activity 这类函数式更新）：不算到，仍然不冻", async () => {
    let arrive: (rooms: RoomSummary[]) => void = () => undefined;
    installRooms(new Promise<RoomSummary[]>((resolve) => (arrive = resolve)));
    const r1 = "remote:http://x:1#r1";
    const { result, rerender } = renderList({ remote: [guest("r1", 40)], remoteReady: true });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual([r1]));
    act(() => result.current.freezeRoomList());
    // 页面一连上，自己的在线状态就换来一条 room.activity（函数式更新）：这时整份还没到
    act(() => result.current.setRooms((current) => [...current, room("c", 2)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["c", r1]);
    // 没冻：别人的房间新来了消息照样排到最前
    rerender({ remote: [guest("r1", 1)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r1, "c"]);

    // 整份到了（把零星那条换掉）：这时鼠标还在列表里，按合在一起的先后冻住
    act(() => arrive([room("a", 3), room("b", 30)]));
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual([r1, "a", "b"]));
    rerender({ remote: [guest("r1", 90)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r1, "a", "b"]);
  });

  it("本机房间先到、别人的服务器那份还没到：也不冻；那份到了再冻", async () => {
    installRooms([room("a", 3), room("b", 30)]);
    const { result, rerender } = renderList({ remote: [], remoteReady: false });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]));
    act(() => result.current.freezeRoomList());
    // 没冻：b 来了新消息排到最前
    act(() => result.current.setRooms([room("a", 3), room("b", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a"]);

    rerender({ remote: [guest("r1", 5)], remoteReady: true });
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a", "remote:http://x:1#r1"]),
    );
    act(() => result.current.setRooms([room("a", 0), room("b", 30)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a", "remote:http://x:1#r1"]);
  });

  it("数据到齐前鼠标就移开了：不冻，到齐以后也不会突然冻住", async () => {
    installRooms([room("a", 3), room("b", 30)]);
    const { result, rerender } = renderList({ remote: [], remoteReady: false });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]));
    act(() => result.current.freezeRoomList());
    act(() => result.current.thawRoomList(detached()));
    rerender({ remote: [guest("r1", 5)], remoteReady: true });
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "remote:http://x:1#r1", "b"]),
    );
    act(() => result.current.setRooms([room("a", 3), room("b", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a", "remote:http://x:1#r1"]);
  });

  it("数据本来就齐（平时把鼠标移进列表）：马上冻，后来的排最后，移开再按活跃排", async () => {
    installRooms([room("a", 3), room("b", 30)]);
    const { result } = renderList({ remote: [guest("r1", 5)], remoteReady: true });
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "remote:http://x:1#r1", "b"]),
    );
    act(() => result.current.freezeRoomList());
    // b 来了新消息、又新建了 c：冻结期间顺序不动，新来的排在最后
    act(() => result.current.setRooms([room("a", 3), room("b", 0), room("c", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual([
      "a",
      "remote:http://x:1#r1",
      "b",
      "c",
    ]);
    act(() => result.current.thawRoomList(detached()));
    expect(ids(result.current.sidebarRooms.others)).toEqual([
      "b",
      "c",
      "a",
      "remote:http://x:1#r1",
    ]);
  });

  it("房间拉取失败、后来服务端推来了：推来的那一刻才算到，这时鼠标还在列表里就冻", async () => {
    installRooms(new Response("nope", { status: 500 }));
    const { result } = renderList({ remote: [], remoteReady: true });
    await waitFor(() => expect(setError).toHaveBeenCalled());
    act(() => result.current.freezeRoomList());
    act(() => result.current.setRooms([room("a", 3), room("b", 30)]));
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]));
    act(() => result.current.setRooms([room("a", 3), room("b", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]);
    act(() => result.current.thawRoomList(detached()));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a"]);
  });
});
