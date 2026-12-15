import { describe, expect, it } from "vitest";
import type { GuestServer, RemoteMention } from "@superhive/protocol";
import {
  REMOTE_MENTIONS_PER_SERVER,
  hiveAllLinked,
  hiveLabel,
  mergeRemoteMentions,
  remoteMentionRoomIds,
  replaceGuestServer,
  roomsJustRead,
  withRemoteMentions,
} from "./remote-mentions-model";
import { buildRemoteGroups, remoteGuestRooms } from "./remote-servers-model";

const KEY = "6c67d0d5187e";
const OTHER = "0123456789ab";

let counter = 0;
function mention(
  roomId: string,
  minute: number,
  extra: Partial<RemoteMention> = {},
): RemoteMention {
  counter += 1;
  return {
    key: KEY,
    roomId,
    messageId: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    seq: minute,
    senderName: "小明",
    preview: `@alice 看一下 ${minute}`,
    createdAt: new Date(Date.UTC(2026, 11, 15, 8, minute)).toISOString(),
    ...extra,
  };
}

function server(extra: Partial<GuestServer> = {}): GuestServer {
  return {
    origin: "http://10.0.0.2:8787",
    key: KEY,
    host: "10.0.0.2:8787",
    name: "小明的 Hive",
    rooms: [
      { id: "design", name: "设计评审", unread: true },
      { id: "weekly", name: "周会", unread: true },
      { id: "ops", name: "运维", unread: false },
    ],
    status: "ok",
    addedAt: "2026-12-01T00:00:00Z",
    pushMentions: true,
    ...extra,
  };
}

describe("mergeRemoteMentions", () => {
  it("同一台的同一条只留一条，新的在前；不同台的同一个消息 ID 不算重复", () => {
    const a = mention("design", 1);
    const b = mention("weekly", 2);
    const merged = mergeRemoteMentions([a], [b, { ...a }, { ...a, key: OTHER }]);
    expect(merged.map((item) => [item.key, item.roomId])).toEqual([
      [KEY, "weekly"],
      [KEY, "design"],
      [OTHER, "design"],
    ]);
  });

  it("每台最多留 50 条，丢最旧的；没新的时原样回去", () => {
    const many = Array.from({ length: REMOTE_MENTIONS_PER_SERVER + 5 }, (_, index) =>
      mention("design", index),
    );
    const merged = mergeRemoteMentions([], many);
    expect(merged).toHaveLength(REMOTE_MENTIONS_PER_SERVER);
    expect(merged.at(-1)!.seq).toBe(5);
    expect(mergeRemoteMentions(merged, [])).toBe(merged);
  });
});

describe("remoteMentionRoomIds：侧栏哪几行标 @", () => {
  it("只标还有未读的房间；看完了的房间里的旧 @ 不标", () => {
    const list = [mention("design", 3), mention("ops", 2)];
    expect([...remoteMentionRoomIds(server({ mentions: 2 }), list)]).toEqual(["design"]);
  });

  it("还没看的条数比摘要少：只标最新那几条所在的房间", () => {
    const list = [mention("design", 1), mention("weekly", 5)];
    expect([...remoteMentionRoomIds(server({ mentions: 1 }), list)]).toEqual(["weekly"]);
    expect(remoteMentionRoomIds(server({ mentions: 2 }), list)).toEqual(
      new Set(["design", "weekly"]),
    );
  });

  it("这台没有还没看的、身份结束了、没有编号、别的台的摘要：都不标", () => {
    const list = [mention("design", 1)];
    expect(remoteMentionRoomIds(server({ mentions: 0 }), list).size).toBe(0);
    expect(remoteMentionRoomIds(server({ status: "ended" }), list).size).toBe(0);
    expect(remoteMentionRoomIds(server({ key: "" }), list).size).toBe(0);
    expect(remoteMentionRoomIds(server(), [mention("design", 1, { key: OTHER })]).size).toBe(0);
  });

  it("本机 Hive 说了是哪几个房间（mentionRooms）：照它标，不按最新的估", () => {
    // 估的话会标最新那条所在的 weekly；其实 weekly 那条看过了，之后又来了别的消息
    const list = [mention("design", 1), mention("weekly", 5)];
    expect([
      ...remoteMentionRoomIds(server({ mentions: 1, mentionRooms: ["design"] }), list),
    ]).toEqual(["design"]);
    expect(remoteMentionRoomIds(server({ mentions: 0, mentionRooms: [] }), list).size).toBe(0);
    expect(
      remoteMentionRoomIds(server({ status: "ended", mentions: 1, mentionRooms: ["design"] }), list)
        .size,
    ).toBe(0);
  });

  it("本机 Hive 没报条数（没连过）：有未读、有摘要的都标", () => {
    const list = [mention("design", 1), mention("weekly", 2)];
    expect(remoteMentionRoomIds(server(), list)).toEqual(new Set(["design", "weekly"]));
  });
});

describe("withRemoteMentions", () => {
  it("给侧栏那几行补上 @；没有摘要时原样回去", () => {
    const hive = [server({ mentions: 1 })];
    const groups = buildRemoteGroups([], [], hive, Date.now());
    expect(withRemoteMentions(groups, hive, [])).toBe(groups);
    const marked = remoteGuestRooms(withRemoteMentions(groups, hive, [mention("weekly", 4)]));
    expect(marked.map((entry) => [entry.room.id, entry.room.mention])).toEqual([
      ["design", false],
      ["weekly", true],
      ["ops", false],
    ]);
    // 本机 Hive 说了是哪几个房间：摘要还没取到也标
    const told = [server({ mentions: 1, mentionRooms: ["design"] })];
    const fromHive = remoteGuestRooms(
      withRemoteMentions(buildRemoteGroups([], [], told, Date.now()), told, []),
    );
    expect(fromHive.filter((entry) => entry.room.mention).map((entry) => entry.room.id)).toEqual([
      "design",
    ]);
  });
});

describe("replaceGuestServer", () => {
  it("按编号换掉那一台，新的一台加在最后；没有编号的按地址认", () => {
    const first = server();
    const second = server({ origin: "http://10.0.0.9:8787", key: OTHER, host: "10.0.0.9:8787" });
    const updated = server({ rooms: [], mentions: 3 });
    expect(replaceGuestServer([first, second], updated)).toEqual([updated, second]);
    const third = server({ origin: "https://hive.example.com", key: "abcdef012345" });
    expect(replaceGuestServer([first], third)).toEqual([first, third]);
    const legacy = server({ key: "" });
    expect(replaceGuestServer([legacy], { ...legacy, name: "改了名" })[0]!.name).toBe("改了名");
    expect(replaceGuestServer(undefined, first)).toEqual([first]);
  });
});

describe("hiveAllLinked：侧栏轮询能不能放宽", () => {
  it("每一台都是 full、basic 档且报了条数才算；身份结束的不管；太旧、太新、没报条数的不算", () => {
    expect(hiveAllLinked([])).toBe(true);
    expect(hiveAllLinked([server({ tier: "full", mentions: 0 })])).toBe(true);
    expect(
      hiveAllLinked([server({ tier: "basic", mentions: 2 }), server({ status: "ended" })]),
    ).toBe(true);
    expect(hiveAllLinked([server({ tier: "too-new", mentions: 0 })])).toBe(false);
    expect(hiveAllLinked([server({ tier: "legacy" })])).toBe(false);
    expect(hiveAllLinked([server({ tier: "full" })])).toBe(false);
  });
});

describe("hiveLabel", () => {
  it("没起过名字（默认的 SuperHive）、没名字的写地址", () => {
    expect(hiveLabel("小明的 Hive", "10.0.0.2:8787")).toBe("小明的 Hive");
    expect(hiveLabel("SuperHive", "10.0.0.2:8787")).toBe("10.0.0.2:8787");
    expect(hiveLabel(undefined, "10.0.0.2:8787")).toBe("10.0.0.2:8787");
  });
});

describe("roomsJustRead", () => {
  it("只认从有未读变成没有的房间", () => {
    const before = [server()];
    const after = [
      server({
        rooms: [
          { id: "design", name: "设计评审", unread: false },
          { id: "weekly", name: "周会", unread: true },
          { id: "ops", name: "运维", unread: false },
        ],
      }),
    ];
    expect(roomsJustRead(before, after)).toEqual(new Set([`${KEY}/design`]));
    expect(roomsJustRead(undefined, after).size).toBe(0);
  });
});
