import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

const OWNER = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

/** 别的房间里 @ 了你：Server 给你开在别的房间、又能进这个房间的网页推 mention，网页据此弹通知 */
describe("别的房间里的 @", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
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
    /** 访客兑换邀请；给了 currentToken 时是同一个访客再进一个房间 */
    const redeem = async (roomId: string, username: string, currentToken?: string) => {
      const created = await api("POST", `/api/rooms/${roomId}/invites`, {
        expiresInMinutes: 60,
        allowAgents: false,
      });
      const redeemed = await api(
        "POST",
        "/api/invites/redeem",
        { token: created.body.token, username, ...(currentToken ? { currentToken } : {}) },
        { "Content-Type": "application/json" },
      );
      expect(redeemed.status).toBe(200);
      return redeemed.body.token as string;
    };
    const say = async (peer: Peer, content: string) => {
      const clientMessageId = `m-${Math.random().toString(36).slice(2)}`;
      peer.send({ type: "message.send", content, clientMessageId });
      const created = await peer.next(
        (event) =>
          event.type === "message.created" && event.message.clientMessageId === clientMessageId,
      );
      if (created.type !== "message.created") throw new Error("unreachable");
      return created.message;
    };
    return { api, join, redeem, say };
  }

  const mentions = (peer: Peer) =>
    peer.events.filter(
      (event): event is Extract<ServerEvent, { type: "mention" }> => event.type === "mention",
    );

  it("只推给被 @ 的人开在别的房间、又能进这个房间的网页；房间里的、Agent、没被 @ 的都不推", async () => {
    const { api, join, redeem, say } = await start();
    for (const id of ["design", "secret"])
      expect((await api("POST", "/api/rooms", { id })).status).toBe(201);
    // alice 是访客，能进 general 和 design，进不了 secret
    const aliceToken = await redeem("general", "alice");
    await redeem("design", "alice", aliceToken);

    const aliceInDesign = await join("alice", "human", "design", aliceToken);
    const aliceInGeneral = await join("alice", "human", "general", aliceToken);
    const ownerInDesign = await join("rd", "human", "design");
    const bob = await join("bob", "human", "design", await redeem("design", "bob"));
    const agentNamedAlice = await join("helper", "agent", "design");
    const ownerInGeneral = await join("rd", "human", "general");

    const long = "很".repeat(400);
    const message = await say(ownerInGeneral, `@alice 看一下 ${long}`);
    expect(message.mentions).toEqual(["alice"]);

    const pushed = await aliceInDesign.next((event) => event.type === "mention");
    expect(pushed).toMatchObject({
      type: "mention",
      roomId: "general",
      messageId: message.id,
      seq: message.seq,
      senderName: "rd",
    });
    if (pushed.type !== "mention") throw new Error("unreachable");
    expect(Array.from(pushed.preview)).toHaveLength(180);
    expect(pushed.preview.startsWith("@alice 看一下")).toBe(true);
    expect(pushed).not.toHaveProperty("attachmentCount");

    // 同一个房间里的照常只收 message.created
    await aliceInGeneral.next(
      (event) => event.type === "message.created" && event.message.id === message.id,
    );
    // 分界：在 design 里再说一句，前面要推的早该到了（同一条连接上按顺序到）
    const marker = await say(ownerInDesign, "分界");
    for (const peer of [bob, agentNamedAlice])
      await peer.next(
        (event) => event.type === "message.created" && event.message.id === marker.id,
      );
    expect(mentions(aliceInGeneral)).toEqual([]);
    expect(mentions(ownerInDesign)).toEqual([]);
    expect(mentions(bob)).toEqual([]);
    expect(mentions(agentNamedAlice)).toEqual([]);
  });

  it("访客进不了的房间里 @ 他不推；房主不管开在哪个房间都收到", async () => {
    const { api, join, redeem, say } = await start();
    expect((await api("POST", "/api/rooms", { id: "secret" })).status).toBe(201);
    const aliceToken = await redeem("general", "alice");
    const alice = await join("alice", "human", "general", aliceToken);
    const ownerInGeneral = await join("rd", "human", "general");
    const ownerInSecret = await join("rd", "human", "secret");

    // secret 里 @ alice：alice 进不了 secret，不推
    await say(ownerInSecret, "@alice 这里你看不到");
    // general 里 alice @ 房主：房主开在 secret 的那一页收到
    const fromAlice = await say(alice, "@rd 帮我看看");
    const pushed = await ownerInSecret.next((event) => event.type === "mention");
    expect(pushed).toMatchObject({
      roomId: "general",
      messageId: fromAlice.id,
      senderName: "alice",
    });
    await ownerInGeneral.next(
      (event) => event.type === "message.created" && event.message.id === fromAlice.id,
    );
    expect(mentions(alice)).toEqual([]);
    expect(mentions(ownerInGeneral)).toEqual([]);
  });

  it("自己 @ 自己不推", async () => {
    const { api, join, say } = await start();
    expect((await api("POST", "/api/rooms", { id: "other" })).status).toBe(201);
    const here = await join("rd", "human", "general");
    const there = await join("rd", "human", "other");
    await say(here, "@rd 提醒自己");
    const marker = await say(there, "分界");
    expect(marker.roomId).toBe("other");
    expect(mentions(there)).toEqual([]);
  });
});
