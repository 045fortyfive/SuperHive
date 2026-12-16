import { describe, expect, it } from "vitest";
import type { RoomSummary } from "@superhive/protocol";
import { sidebarEntries } from "./room-groups";
import { mergeSidebarEntries, remoteNameClashes } from "./sidebar-remote-rooms";
import type { RemoteGuestRoom } from "./remote-servers-model";

const at = (minutesAgo: number) =>
  new Date(Date.parse("2026-12-07T12:00:00Z") - minutesAgo * 60_000);

const local = (id: string, minutesAgo: number, extra: Partial<RoomSummary> = {}): RoomSummary =>
  ({
    id,
    name: id,
    createdAt: at(600).toISOString(),
    lastActivityAt: at(minutesAgo).toISOString(),
    ...extra,
  }) as RoomSummary;

const remote = (origin: string, id: string, minutesAgo?: number): RemoteGuestRoom => ({
  kind: "remote",
  id: `remote:${origin}#${id}`,
  origin,
  host: new URL(origin).host,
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
    ...(minutesAgo === undefined ? {} : { lastActivityAt: at(minutesAgo).toISOString() }),
  },
});

/** 只看每一项是谁：本机房间和飞书组写 ID，别人的房间写 remote:… */
const ids = (entries: readonly { id: string }[]) => entries.map((entry) => entry.id);

describe("mergeSidebarEntries：别人的房间并进房间列表", () => {
  it("和本机房间一起按最近活跃排：落在第一个比它旧的本机房间前面；没有别人的房间时和原来一样", () => {
    const rooms = { pinned: [], others: [local("a", 1), local("b", 30), local("c", 90)] };
    expect(ids(mergeSidebarEntries(sidebarEntries(rooms), [], undefined).others)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(
      ids(
        mergeSidebarEntries(
          sidebarEntries(rooms),
          [remote("http://x:1", "r1", 45), remote("http://x:1", "r0", 2)],
          undefined,
        ).others,
      ),
    ).toEqual(["a", "remote:http://x:1#r0", "b", "remote:http://x:1#r1", "c"]);
  });

  it("对方是旧版本网页、没报最近活跃时间的：排在本机房间后面、已归档的房间前面；互相按地址和房间 ID 排", () => {
    const rooms = {
      pinned: [],
      others: [local("a", 1), local("old", 5, { archivedAt: at(1).toISOString() })],
    };
    expect(
      ids(
        mergeSidebarEntries(
          sidebarEntries(rooms),
          [remote("http://y:1", "r9"), remote("http://x:1", "r1"), remote("http://x:1", "r2", 3)],
          undefined,
        ).others,
      ),
    ).toEqual(["a", "remote:http://x:1#r2", "remote:http://x:1#r1", "remote:http://y:1#r9", "old"]);
  });

  it("一样新的时候本机房间在前；飞书组当成一项，排在组里最活跃那个房间本来的位置", () => {
    const rooms = {
      pinned: [],
      others: [
        local("fs-a", 10, { imGroups: 1 }),
        local("fs-b", 50, { imGroups: 1 }),
        local("plain", 40),
      ],
    };
    expect(
      ids(
        mergeSidebarEntries(
          sidebarEntries(rooms),
          [
            remote("http://x:1", "r4", 5),
            remote("http://x:1", "r1", 10),
            remote("http://x:1", "r3", 20),
            remote("http://x:1", "r2", 39),
          ],
          undefined,
        ).others,
      ),
    ).toEqual([
      "remote:http://x:1#r4",
      "group:feishu",
      "remote:http://x:1#r1",
      "remote:http://x:1#r3",
      "remote:http://x:1#r2",
      "plain",
    ]);
  });

  it("鼠标停在列表上时按记下的先后排，别人的房间也一样不动；冻结以后才来的排在最后；置顶区里不放别人的房间", () => {
    const rooms = {
      pinned: [local("pin", 1, { pinned: 0 })],
      others: [local("a", 1), local("b", 30)],
    };
    const guest = [remote("http://x:1", "r1", 5)];
    const frozen = ["a", "remote:http://x:1#r1", "b"];
    // b 刚有新消息、r1 也是：顺序照记下的来
    const roomsLater = {
      pinned: rooms.pinned,
      others: [local("a", 1), local("b", 0)],
    };
    expect(
      ids(
        mergeSidebarEntries(sidebarEntries(roomsLater), [remote("http://x:1", "r1", 0)], frozen)
          .others,
      ),
    ).toEqual(["a", "remote:http://x:1#r1", "b"]);
    // 冻结期间新建的房间、新报上来的别人的房间排在最后
    expect(
      ids(
        mergeSidebarEntries(
          sidebarEntries({ pinned: rooms.pinned, others: [local("a", 1), local("new", 0)] }),
          [remote("http://x:1", "r1", 0), remote("http://x:1", "r2", 0)],
          frozen,
        ).others,
      ),
    ).toEqual(["a", "remote:http://x:1#r1", "new", "remote:http://x:1#r2"]);
    expect(mergeSidebarEntries(sidebarEntries(rooms), guest, frozen).pinned).toEqual([
      { kind: "room", id: "pin", room: rooms.pinned[0] },
    ]);
  });
});

describe("和别的房间撞名的别人的房间", () => {
  const named = (entry: RemoteGuestRoom, name: string): RemoteGuestRoom => ({
    ...entry,
    room: { ...entry.room, name },
  });

  it("本机的（飞书分组里的也算）、别的服务器上的同名房间都算；不分大小写、全半角，首尾空白不算", () => {
    const rooms = {
      pinned: [local("general", 1)],
      // ops 绑了飞书群，在「飞书」那一组里
      others: [local("ops", 2, { imGroups: 1 }), local("web", 3)],
    };
    const a = "http://10.0.0.2:8787";
    const b = "http://10.0.0.3:8787";
    const entries = mergeSidebarEntries(
      sidebarEntries(rooms),
      [
        named(remote(a, "build", 1), "Build"),
        named(remote(b, "build", 2), " ｂｕｉｌｄ "),
        named(remote(a, "general", 3), "General"),
        named(remote(a, "ops", 4), "OPS"),
        named(remote(a, "zwork", 5), "zwork"),
      ],
      undefined,
    );
    expect([...remoteNameClashes(entries)].sort()).toEqual([
      `remote:${a}#build`,
      `remote:${a}#general`,
      `remote:${a}#ops`,
      `remote:${b}#build`,
    ]);
  });

  it("谁都不撞：一个都不写", () => {
    const entries = mergeSidebarEntries(
      sidebarEntries({ pinned: [], others: [local("general", 1)] }),
      [remote("http://10.0.0.2:8787", "zwork", 1)],
      undefined,
    );
    expect(remoteNameClashes(entries).size).toBe(0);
  });
});
