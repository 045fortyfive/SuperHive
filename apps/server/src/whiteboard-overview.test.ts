import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ServerEvent, WhiteboardEntry } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

const OWNER = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

/** 左侧「所有房间的进展」：GET /api/whiteboard 和白板变化跨房间推给网页 */
describe("所有房间的进展", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  const clients: Client[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined);
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
  });

  async function start() {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: unknown, headers: object = OWNER) => {
      const plain = { ...(headers as Record<string, string>) };
      if (body === undefined) delete plain["Content-Type"];
      const response = await fetch(`${base}${url}`, {
        method,
        headers: plain,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const join = async (
      username: string,
      participantType: "human" | "agent",
      roomId: string,
      token = "test-token",
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({ type: "participant.join", username, participantType, roomId, token });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    /** Agent 用 hive_board_update 登记一条：和真实 Agent 走同一条路 */
    const board = async (
      agent: string,
      roomId: string,
      input: { key: string; slot: string; summary: string },
    ) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: {
          headers: {
            Authorization: "Bearer test-token",
            "X-Hive-Room": roomId,
            "X-Hive-Agent-Name": agent,
          },
        },
      });
      const client = new Client({ name: "overview-test", version: "0.1.0" });
      clients.push(client);
      await client.connect(transport as unknown as Transport);
      const result = await client.callTool({ name: "hive_board_update", arguments: input });
      expect(result.isError).toBeFalsy();
      return (result.structuredContent as { entry: WhiteboardEntry }).entry;
    };
    const guestToken = async (roomId: string, username: string) => {
      const created = await api("POST", `/api/rooms/${roomId}/invites`, {
        expiresInMinutes: 60,
        allowAgents: false,
      });
      const redeemed = await api(
        "POST",
        "/api/invites/redeem",
        { token: created.body.token, username },
        { "Content-Type": "application/json" },
      );
      return redeemed.body.token as string;
    };
    return { api, join, board, guestToken };
  }

  const overview = (entries: WhiteboardEntry[]) =>
    entries.map((entry) => `${entry.roomId}/${entry.key}`).sort();

  it("房主看到所有没归档房间的当前事项；访客只看到自己的房间，要别的房间是 403", async () => {
    const { api, join, board, guestToken } = await start();
    for (const id of ["other", "old"])
      expect((await api("POST", "/api/rooms", { id })).status).toBe(201);
    await join("helper", "agent", "general");
    await join("helper", "agent", "other");
    await join("helper", "agent", "old");
    await board("helper", "general", { key: "g-blocked", slot: "blocked", summary: "等人拍板" });
    await board("helper", "other", { key: "o-doing", slot: "in_progress", summary: "做到一半" });
    await board("helper", "old", { key: "old-ready", slot: "ready", summary: "早就做完" });
    // 任务目录登记、历史归档、归档房间里的都不进总览
    await board("helper", "other", { key: "worktree:abc", slot: "ready", summary: "任务目录" });
    const archived = await board("helper", "other", {
      key: "o-archived",
      slot: "ready",
      summary: "归档了",
    });
    expect(
      (
        await api("POST", "/api/rooms/other/whiteboard/archive", {
          entries: [{ id: archived.id, updatedAt: archived.updatedAt }],
        })
      ).status,
    ).toBe(200);
    expect((await api("PATCH", "/api/rooms/old", { archived: true })).status).toBe(200);

    const owner = await api("GET", "/api/whiteboard");
    expect(owner.status).toBe(200);
    expect(overview(owner.body.entries)).toEqual(["general/g-blocked", "other/o-doing"]);
    // 指定房间：只看这一个，归档的房间也能单独看
    expect(overview((await api("GET", "/api/whiteboard?roomId=other")).body.entries)).toEqual([
      "other/o-doing",
    ]);
    expect(overview((await api("GET", "/api/whiteboard?roomId=old")).body.entries)).toEqual([
      "old/old-ready",
    ]);

    const token = await guestToken("general", "alice");
    const guest = { Authorization: `Bearer ${token}` };
    const mine = await api("GET", "/api/whiteboard", undefined, guest);
    expect(mine.status).toBe(200);
    expect(overview(mine.body.entries)).toEqual(["general/g-blocked"]);
    const foreign = await api("GET", "/api/whiteboard?roomId=other", undefined, guest);
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe("ROOM_FORBIDDEN");
    expect((await api("GET", "/api/whiteboard", undefined, {})).status).toBe(401);
    expect((await api("GET", "/api/whiteboard?roomId=bad%20id")).status).toBe(400);
  });

  it("每个房间的里程碑只带最近 10 条", async () => {
    const { api, join, board } = await start();
    await join("helper", "agent", "general");
    for (let index = 1; index <= 12; index += 1)
      await board("helper", "general", {
        key: `m-${index}`,
        slot: "milestone",
        summary: `第 ${index} 个里程碑`,
      });
    await board("helper", "general", { key: "r", slot: "ready", summary: "做完了" });
    const { entries } = (await api("GET", "/api/whiteboard")).body as {
      entries: WhiteboardEntry[];
    };
    const milestones = entries.filter((entry) => entry.slot === "milestone");
    expect(milestones).toHaveLength(10);
    expect(milestones.map((entry) => entry.key)).not.toContain("m-1");
    expect(milestones.map((entry) => entry.key)).not.toContain("m-2");
    expect(entries.some((entry) => entry.key === "r")).toBe(true);
  });

  it("别的房间的白板变化推给开着别的房间的房主网页；访客和 Agent 收不到别的房间的", async () => {
    const { api, join, board, guestToken } = await start();
    expect((await api("POST", "/api/rooms", { id: "other" })).status).toBe(201);
    const ownerPage = await join("rd", "human", "general");
    const guestPage = await join("alice", "human", "general", await guestToken("general", "alice"));
    const agentHere = await join("helper", "agent", "general");
    const agentThere = await join("helper", "agent", "other");

    const entry = await board("helper", "other", {
      key: "o-blocked",
      slot: "blocked",
      summary: "卡在外部审批",
    });
    const pushed = await ownerPage.next(
      (event) => event.type === "whiteboard.updated" && event.entry.id === entry.id,
    );
    expect(pushed).toMatchObject({ entry: { roomId: "other", slot: "blocked" } });
    // 房间里的 Agent 照常收到自己房间的
    await agentThere.next(
      (event) => event.type === "whiteboard.updated" && event.entry.id === entry.id,
    );

    // 归档：别的房间的网页也收到移除
    expect(
      (
        await api("POST", "/api/rooms/other/whiteboard/archive", {
          entries: [{ id: entry.id, updatedAt: entry.updatedAt }],
        })
      ).status,
    ).toBe(200);
    await ownerPage.next(
      (event) => event.type === "whiteboard.removed" && event.entryId === entry.id,
    );

    // 任务目录登记不往别的房间推
    const directory = await board("helper", "other", {
      key: "worktree:abc",
      slot: "ready",
      summary: "任务目录",
    });
    // 同一房间里的登记一条作分界：它到了，前面那几条要到早该到了
    const marker = await board("helper", "general", {
      key: "here",
      slot: "ready",
      summary: "本房间",
    });
    await ownerPage.next(
      (event) => event.type === "whiteboard.updated" && event.entry.id === marker.id,
    );
    await guestPage.next(
      (event) => event.type === "whiteboard.updated" && event.entry.id === marker.id,
    );
    await agentHere.next(
      (event) => event.type === "whiteboard.updated" && event.entry.id === marker.id,
    );
    const foreign = (event: ServerEvent) =>
      (event.type === "whiteboard.updated" && event.entry.roomId === "other") ||
      (event.type === "whiteboard.removed" && event.roomId === "other");
    expect(guestPage.events.filter(foreign)).toEqual([]);
    expect(agentHere.events.filter(foreign)).toEqual([]);
    expect(
      ownerPage.events.filter(
        (event) => event.type === "whiteboard.updated" && event.entry.id === directory.id,
      ),
    ).toEqual([]);
  });
});
