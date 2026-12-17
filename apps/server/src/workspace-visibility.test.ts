import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Participant, RoomSummary, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";
import {
  eventWithoutWorkspace,
  participantWithoutWorkspace,
  roomWithoutWorkspace,
} from "./workspace-visibility.js";

const OWNER = { authorization: "Bearer t" };

const agent: Participant = {
  id: "11111111-1111-4111-8111-111111111111",
  roomId: "general",
  username: "reader",
  type: "agent",
  status: "online",
  joinedAt: "2026-12-17T00:00:00.000Z",
  lastSeenAt: "2026-12-17T00:00:00.000Z",
  workspace: { cwd: "/Users/owner/proj", roomWorkspace: "/Users/owner/proj", note: "说明" },
};
const room: RoomSummary = {
  id: "general",
  name: "general",
  createdAt: "2026-12-17T00:00:00.000Z",
  workspace: "/Users/owner/proj",
  branch: "main",
  onlineCount: 1,
  latestSeq: 0,
};

describe("房主电脑上的路径去掉以后的那一份", () => {
  it("Agent 的工作目录整个拿掉，别的字段不动；没有时原样返回", () => {
    const hidden = participantWithoutWorkspace(agent);
    expect(hidden).not.toHaveProperty("workspace");
    expect({ ...hidden, workspace: agent.workspace }).toEqual(agent);
    // 原来那份没被改
    expect(agent.workspace?.cwd).toBe("/Users/owner/proj");
    const plain = { ...agent };
    delete plain.workspace;
    expect(participantWithoutWorkspace(plain)).toBe(plain);
  });

  it("房间工作区拿掉，分支照给", () => {
    const hidden = roomWithoutWorkspace(room);
    expect(hidden).not.toHaveProperty("workspace");
    expect(hidden.branch).toBe("main");
    expect(room.workspace).toBe("/Users/owner/proj");
  });

  it("只有带着路径的成员、房间事件才要另一份；别的事件照原样发", () => {
    const presence: ServerEvent = { type: "presence.changed", participant: agent };
    expect(eventWithoutWorkspace(presence)).toEqual({
      type: "presence.changed",
      participant: participantWithoutWorkspace(agent),
    });
    const rooms: ServerEvent = { type: "rooms.changed", room };
    expect(eventWithoutWorkspace(rooms)).toEqual({
      type: "rooms.changed",
      room: roomWithoutWorkspace(room),
    });
    expect(
      eventWithoutWorkspace({
        type: "presence.changed",
        participant: participantWithoutWorkspace(agent),
      }),
    ).toBeUndefined();
    expect(
      eventWithoutWorkspace({ type: "rooms.changed", room: roomWithoutWorkspace(room) }),
    ).toBeUndefined();
    expect(
      eventWithoutWorkspace({
        type: "room.activity",
        roomId: "general",
        latestSeq: 1,
      } as ServerEvent),
    ).toBeUndefined();
  });
});

describe("访客看不了工作区时不给房主电脑上的路径（mac-book #1782）", () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  async function start() {
    // 房间工作区存的是解析过符号链接的路径（macOS 的临时目录在 /private 下）
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-ws-visibility-")));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const app = await buildApp({ databasePath: ":memory:", token: "t", staticDir: "/nope" });
    cleanup.push(() => app.close());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const peers: Peer[] = [];
    cleanup.push(() => {
      for (const peer of peers) peer.socket.close();
    });
    const connect = async () => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      return peer;
    };
    const setWorkspace = async (workspace: string | null) => {
      const response = await app.inject({
        method: "PATCH",
        url: "/api/rooms/general",
        headers: OWNER,
        payload: { workspace },
      });
      expect(response.statusCode).toBe(200);
    };
    await setWorkspace(dir);
    const sessions = new Map<string, string>();
    /** 邀请一位访客进 general，showFiles 是这次邀请里「看工作区文件」的开关 */
    const invite = async (username: string, showFiles: boolean) => {
      const created = await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: OWNER,
        payload: { expiresInMinutes: 60, showFiles },
      });
      const redeemed = await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: created.json().token, username },
      });
      sessions.set(username, redeemed.json().sessionId as string);
      return redeemed.json().token as string;
    };
    /** 人用这个令牌进 general，等到快照 */
    const join = async (token: string, username: string) => {
      const peer = await connect();
      peer.send({
        type: "participant.join",
        roomId: "general",
        token,
        username,
        participantType: "human",
      });
      const snapshot = (await peer.next((event) => event.type === "room.snapshot")) as {
        participants: Participant[];
      };
      return { peer, snapshot };
    };
    const joinAgent = async (username: string) => {
      const peer = await connect();
      peer.send({
        type: "participant.join",
        roomId: "general",
        token: "t",
        username,
        participantType: "agent",
        workspace: { cwd: dir, roomWorkspace: dir },
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const setGuestFiles = (username: string, showFiles: boolean) =>
      app.inject({
        method: "PATCH",
        url: `/api/guests/${sessions.get(username)}`,
        headers: OWNER,
        payload: { showFiles },
      });
    return { app, dir, setWorkspace, invite, join, joinAgent, setGuestFiles };
  }

  const memberNamed = (participants: Participant[], name: string) =>
    participants.find((item) => item.username === name);
  const presenceOf = (name: string) => (event: ServerEvent) =>
    event.type === "presence.changed" && event.participant.username === name;
  const roomsChanged = (event: ServerEvent) =>
    event.type === "rooms.changed" && event.room.id === "general";

  it("房间列表、成员列表、快照、上线广播、房间变化：看不了的访客收不到路径，能看的访客和房主照常", async () => {
    const { app, dir, setWorkspace, invite, join, joinAgent } = await start();
    const closedToken = await invite("bob", false);
    const openToken = await invite("carol", true);
    const closed = await join(closedToken, "bob");
    const open = await join(openToken, "carol");
    const owner = await join("t", "rd");

    // 上线广播
    await joinAgent("reader");
    const closedPresence = (await closed.peer.next(presenceOf("reader"))) as {
      participant: Participant;
    };
    expect(closedPresence.participant).not.toHaveProperty("workspace");
    const openPresence = (await open.peer.next(presenceOf("reader"))) as {
      participant: Participant;
    };
    expect(openPresence.participant.workspace?.cwd).toBe(dir);
    const ownerPresence = (await owner.peer.next(presenceOf("reader"))) as {
      participant: Participant;
    };
    expect(ownerPresence.participant.workspace?.cwd).toBe(dir);

    // 快照：后进来的看不了工作区的访客
    const late = await join(await invite("dave", false), "dave");
    expect(memberNamed(late.snapshot.participants, "reader")).not.toHaveProperty("workspace");
    const lateOpen = await join(await invite("erin", true), "erin");
    expect(memberNamed(lateOpen.snapshot.participants, "reader")?.workspace?.cwd).toBe(dir);

    // 成员列表、房间列表
    const members = async (authorization: string) =>
      (
        await app.inject({
          url: "/api/rooms/general/participants",
          headers: { authorization },
        })
      ).json() as { participants: Participant[] };
    expect(
      memberNamed((await members(`Bearer ${closedToken}`)).participants, "reader"),
    ).not.toHaveProperty("workspace");
    expect(
      memberNamed((await members(`Bearer ${openToken}`)).participants, "reader")?.workspace?.cwd,
    ).toBe(dir);
    expect(memberNamed((await members("Bearer t")).participants, "reader")?.workspace?.cwd).toBe(
      dir,
    );
    const rooms = async (authorization: string) =>
      (
        (await app.inject({ url: "/api/rooms", headers: { authorization } })).json() as {
          rooms: RoomSummary[];
        }
      ).rooms.find((item) => item.id === "general");
    expect(await rooms(`Bearer ${closedToken}`)).not.toHaveProperty("workspace");
    expect((await rooms(`Bearer ${openToken}`))?.workspace).toBe(dir);
    expect((await rooms("Bearer t"))?.workspace).toBe(dir);

    // 房主换了房间工作区：广播的房间摘要也一样
    const other = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-ws-visibility-next-")));
    try {
      await setWorkspace(other);
      const closedRoom = (await closed.peer.next(roomsChanged)) as { room: RoomSummary };
      expect(closedRoom.room).not.toHaveProperty("workspace");
      const openRoom = (await open.peer.next(roomsChanged)) as { room: RoomSummary };
      expect(openRoom.room.workspace).toBe(other);
      const ownerRoom = (await owner.peer.next(roomsChanged)) as { room: RoomSummary };
      expect(ownerRoom.room.workspace).toBe(other);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("房主在「改权限…」里打开、关掉「看工作区文件」：开着的页面马上按新权限收到房间工作区和 Agent 的工作目录", async () => {
    const { dir, invite, join, joinAgent, setGuestFiles } = await start();
    await joinAgent("reader");
    const bob = await join(await invite("bob", false), "bob");
    expect(memberNamed(bob.snapshot.participants, "reader")).not.toHaveProperty("workspace");
    // 只看这之后推来的
    bob.peer.events.length = 0;

    expect((await setGuestFiles("bob", true)).statusCode).toBe(200);
    const opened = (await bob.peer.next(roomsChanged)) as { room: RoomSummary };
    expect(opened.room.workspace).toBe(dir);
    const shown = (await bob.peer.next(presenceOf("reader"))) as { participant: Participant };
    expect(shown.participant.workspace?.cwd).toBe(dir);

    bob.peer.events.length = 0;
    expect((await setGuestFiles("bob", false)).statusCode).toBe(200);
    const closed = (await bob.peer.next(roomsChanged)) as { room: RoomSummary };
    expect(closed.room).not.toHaveProperty("workspace");
    const hidden = (await bob.peer.next(presenceOf("reader"))) as { participant: Participant };
    expect(hidden.participant).not.toHaveProperty("workspace");
  });
});
