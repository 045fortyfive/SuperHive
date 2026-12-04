import { describe, expect, it } from "vitest";
import type { RemoteJoin } from "@superhive/protocol";
import type { DesktopRemoteRoom, DesktopRemoteServer } from "./desktop-bridge";
import {
  buildRemoteGroups,
  remoteJoinOrigin,
  remoteRoomUrl,
  reportedTimeText,
} from "./remote-servers-model";
import { setLocalePreference } from "./i18n";

const room = (id: string, extra: Partial<DesktopRemoteRoom> = {}) => ({
  id,
  name: `房间 ${id}`,
  unread: false,
  mention: false,
  attention: 0,
  running: 0,
  current: false,
  ...extra,
});

function server(origin: string, extra: Partial<DesktopRemoteServer> = {}): DesktopRemoteServer {
  return {
    origin,
    host: new URL(origin).host,
    url: `${origin}/`,
    lastOpenedAt: "",
    open: false,
    ...extra,
  };
}

function join(
  id: string,
  serverUrl: string,
  roomId: string | null,
  name: string,
  status: RemoteJoin["status"] = "online",
): RemoteJoin {
  return {
    id,
    server: serverUrl,
    roomId,
    name,
    runtime: "claude",
    access: "read-only",
    cwd: null,
    model: null,
    pid: 100,
    background: true,
    status,
    rooms: [],
    startedAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    stoppedAt: null,
    logFile: null,
    canRestart: true,
    lastError: null,
  };
}

const now = Date.parse("2026-12-04T10:00:00Z");

describe("buildRemoteGroups", () => {
  it("按服务器分组：你去过的房间在前，只有 Agent 在的房间跟在后面、同一房间的几个 Agent 并成一行", () => {
    const groups = buildRemoteGroups(
      [
        server("http://a:8787", {
          name: "小明的 Hive",
          open: true,
          reportedAt: new Date(now - 5_000).toISOString(),
          rooms: [
            room("kx001", { unread: true, mention: true, attention: 2 }),
            room("general", { current: true }),
          ],
        }),
        server("http://b:8787", { reportedAt: new Date(now - 10 * 60_000).toISOString() }),
      ],
      [
        join("1", "http://a:8787", "kx002", "bee-1"),
        join("2", "http://a:8787/", "kx002", "bee-2", "stopped"),
        join("3", "http://a:8787", null, "all-seeing"),
        join("4", "http://c:8787", "design", "guest-bot", "connecting"),
        join("5", "file:///tmp", "x", "bad"),
      ],
    );
    expect(
      groups.map((group) => [group.origin, group.name, group.known, group.open, group.stale]),
    ).toEqual([
      ["http://a:8787", "小明的 Hive", true, true, undefined],
      ["http://b:8787", "b:8787", true, false, "closed"],
      ["http://c:8787", "c:8787", false, false, undefined],
    ]);
    expect(groups[0]?.rooms).toEqual([
      {
        kind: "room",
        key: "http://a:8787#kx001",
        room: room("kx001", { unread: true, mention: true, attention: 2 }),
      },
      { kind: "room", key: "http://a:8787#general", room: room("general", { current: true }) },
      {
        kind: "agent",
        key: "http://a:8787#",
        roomId: null,
        agents: [join("3", "http://a:8787", null, "all-seeing")],
      },
      {
        kind: "agent",
        key: "http://a:8787#kx002",
        roomId: "kx002",
        agents: [
          join("1", "http://a:8787", "kx002", "bee-1"),
          join("2", "http://a:8787/", "kx002", "bee-2", "stopped"),
        ],
      },
    ]);
    expect(groups[0]?.summary).toEqual({ unread: 1, mention: 1, attention: 2 });
    expect(groups[2]?.rooms).toEqual([
      {
        kind: "agent",
        key: "http://c:8787#design",
        roomId: "design",
        agents: [join("4", "http://c:8787", "design", "guest-bot", "connecting")],
      },
    ]);
    expect(groups[2]?.summary).toEqual({ unread: 0, mention: 0, attention: 0 });
  });

  it("对方 Hive 没起名字（默认都叫 SuperHive）时组头写地址，起过名字的写名字", () => {
    const groups = buildRemoteGroups(
      [
        server("http://a:8787", { name: "SuperHive" }),
        server("http://b:8787", { name: "小明的 Hive" }),
        server("http://c:8787"),
      ],
      [],
    );
    expect(groups.map((group) => [group.name, group.host])).toEqual([
      ["a:8787", "a:8787"],
      ["小明的 Hive", "b:8787"],
      ["c:8787", "c:8787"],
    ]);
  });

  it("你的 Agent 也在你去过的房间里：并到那一行上，不另列一行；进不去的房间才单列", () => {
    const groups = buildRemoteGroups(
      [server("http://a:8787", { rooms: [room("kx001"), room("kx002")] })],
      [join("1", "http://a:8787", "kx002", "bee-1"), join("2", "http://a:8787", "kx009", "bee-2")],
    );
    expect(groups[0]?.rooms).toEqual([
      { kind: "room", key: "http://a:8787#kx001", room: room("kx001") },
      {
        kind: "room",
        key: "http://a:8787#kx002",
        room: room("kx002"),
        agents: [join("1", "http://a:8787", "kx002", "bee-1")],
      },
      {
        kind: "agent",
        key: "http://a:8787#kx009",
        roomId: "kx009",
        agents: [join("2", "http://a:8787", "kx009", "bee-2")],
      },
    ]);
    expect(groups[0]?.summary).toEqual({ unread: 0, mention: 0, attention: 0 });
  });

  it("旧的数只有两种：窗口没开着；开着但这次页面载入后还没汇报（登录页、老版本网页）。安静多久都不算旧", () => {
    // 窗口开着、70 分钟前汇报过、内容没变：不标旧
    const quiet = buildRemoteGroups(
      [
        server("http://a:8787", {
          open: true,
          reportedAt: new Date(now - 70 * 60_000).toISOString(),
        }),
      ],
      [],
    );
    expect(quiet[0]?.stale).toBeUndefined();
    // 窗口开着、桌面端说这次载入后还没汇报过：标旧
    expect(buildRemoteGroups([server("http://a:8787", { open: true })], [])[0]?.stale).toBe(
      "silent",
    );
    // 关着的：标旧，哪怕从来没汇报过
    expect(buildRemoteGroups([server("http://a:8787")], [])[0]?.stale).toBe("closed");
    expect(buildRemoteGroups([], undefined)).toEqual([]);
  });

  it("接入命令里的地址只认 http(s)，点房间的地址是对方的网页加 # 房间", () => {
    expect(remoteJoinOrigin("http://a:8787/#x?invite=1")).toBe("http://a:8787");
    expect(remoteJoinOrigin("https://hive.example.com:443/")).toBe("https://hive.example.com");
    expect(remoteJoinOrigin("file:///x")).toBeUndefined();
    expect(remoteJoinOrigin("不是地址")).toBeUndefined();
    expect(remoteRoomUrl("http://a:8787", "kx001")).toBe("http://a:8787/#kx001");
  });

  it("旧数据的时间说明：写短，组头一行放得下", () => {
    setLocalePreference("zh-CN");
    expect(reportedTimeText(undefined, now)).toBe("没汇报过");
    expect(reportedTimeText("不是时间", now)).toBe("没汇报过");
    expect(reportedTimeText(new Date(now - 20_000).toISOString(), now)).toBe("刚刚");
    expect(reportedTimeText(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 分钟前");
    const sameDay = new Date(now);
    sameDay.setHours(8, 5, 0, 0);
    expect(reportedTimeText(sameDay.toISOString(), now)).toBe("08:05");
    const yesterday = new Date(sameDay);
    yesterday.setDate(yesterday.getDate() - 1);
    expect(reportedTimeText(yesterday.toISOString(), now)).toMatch(/^昨天 .*05$/);
    const older = new Date(sameDay);
    older.setDate(older.getDate() - 9);
    // 日期的写法交给系统（Node 和 Chrome 的 ICU 数据可能不一样），只核对带了月、日
    expect(reportedTimeText(older.toISOString(), now)).toMatch(/11.*25|25.*11/);
    setLocalePreference("en");
    expect(reportedTimeText(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 minutes ago");
    setLocalePreference("system");
  });
});
