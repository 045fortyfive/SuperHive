import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import type { AddressInfo } from "node:net";
import { Peer } from "./test-peer.js";
import type { HiveDatabase } from "./database.js";

describe("message ID anchors", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let peer: Peer | undefined;
  afterEach(async () => {
    peer?.socket.close();
    await app?.close();
  });

  it("loads sequence context by ID and does not expose messages outside the authorized room", async () => {
    app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/nope",
      sandbox: true,
    });
    const headers = { Authorization: "Bearer test-token" };
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    peer.send({
      type: "participant.join",
      roomId: "general",
      username: "rd",
      participantType: "human",
      token: "test-token",
    });
    await peer.next((event) => event.type === "room.snapshot");
    peer.send({ type: "message.send", content: "原问题", clientMessageId: "anchor" });
    const created = await peer.next((event) => event.type === "message.created");
    if (created.type !== "message.created") throw new Error("Message missing");
    const message = created.message;
    const anchored = await app.inject({
      url: `/api/rooms/general/messages?messageId=${message.id}&limit=1`,
      headers,
    });
    expect(anchored.json().messages).toEqual([message]);
    expect(
      (await app.inject({ url: "/api/rooms/general/messages?messageId=not-a-uuid", headers }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          url: `/api/rooms/general/messages?messageId=${crypto.randomUUID()}`,
          headers,
        })
      ).statusCode,
    ).toBe(404);
    const room = await app.inject({
      method: "POST",
      url: "/api/rooms",
      headers,
      payload: { id: "other", name: "other" },
    });
    expect(room.statusCode).toBe(201);
    expect(
      (await app.inject({ url: `/api/rooms/other/messages?messageId=${message.id}`, headers }))
        .statusCode,
    ).toBe(404);
    const invite = await app.inject({
      method: "POST",
      url: "/api/rooms/general/invites",
      headers,
      payload: { expiresInMinutes: 60 },
    });
    const guest = await app.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token: invite.json().token, username: "alice" },
    });
    const guestHeaders = { Authorization: `Bearer ${guest.json().token}` };
    expect(
      (
        await app.inject({
          url: `/api/rooms/other/messages?messageId=${message.id}`,
          headers: guestHeaders,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: `/api/rooms/general/messages?messageId=${message.id}`,
          headers: guestHeaders,
        })
      ).statusCode,
    ).toBe(200);
  });

  it("pages backwards with beforeSeq inside the authorized room only", async () => {
    app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/nope",
      sandbox: true,
    });
    const headers = { Authorization: "Bearer test-token" };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/rooms",
          headers,
          payload: { id: "other", name: "other" },
        })
      ).statusCode,
    ).toBe(201);
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const here = database.upsertParticipant({ roomId: "general", username: "rd", type: "human" });
    const there = database.upsertParticipant({ roomId: "other", username: "rd", type: "human" });
    // seq 全库递增：两个房间交替写，翻页不能串到别的房间
    const general: Array<{ id: string; seq: number }> = [];
    for (let index = 1; index <= 5; index += 1) {
      general.push(
        database.createMessage(here, { content: `g${index}`, clientMessageId: `g${index}` })
          .message,
      );
      database.createMessage(there, { content: `o${index}`, clientMessageId: `o${index}` });
    }
    const page = async (query: string, auth = headers) => {
      const response = await app.inject({
        url: `/api/rooms/general/messages?${query}`,
        headers: auth,
      });
      return {
        status: response.statusCode,
        body: response.json() as {
          messages: Array<{ content: string }>;
          firstSeq?: number;
          latestSeq: number;
        },
      };
    };
    const contents = (body: { messages: Array<{ content: string }> }) =>
      body.messages.map((message) => message.content);

    const newest = await page(`beforeSeq=${general[4]!.seq}&limit=2`);
    expect(newest.status).toBe(200);
    expect(contents(newest.body)).toEqual(["g3", "g4"]);
    expect(newest.body).toMatchObject({ firstSeq: general[0]!.seq, latestSeq: general[4]!.seq });
    expect(contents((await page(`beforeSeq=${general[2]!.seq}&limit=2`)).body)).toEqual([
      "g1",
      "g2",
    ]);
    // 只剩一条时照样给，翻到最早返回空
    expect(contents((await page(`beforeSeq=${general[1]!.seq}&limit=2`)).body)).toEqual(["g1"]);
    expect(contents((await page(`beforeSeq=${general[0]!.seq}`)).body)).toEqual([]);
    // 游标比最新还大：就是最近的几条
    expect(contents((await page(`beforeSeq=${general[4]!.seq + 100}&limit=2`)).body)).toEqual([
      "g4",
      "g5",
    ]);
    // 往后补拉照旧，也带上 firstSeq
    const forward = await page("afterSeq=0");
    expect(contents(forward.body)).toEqual(["g1", "g2", "g3", "g4", "g5"]);
    expect(forward.body.firstSeq).toBe(general[0]!.seq);
    // 游标只能给一种；beforeSeq 至少是 1，limit 上限 500
    for (const query of [
      `beforeSeq=5&afterSeq=1`,
      `beforeSeq=5&messageId=${general[0]!.id}`,
      "beforeSeq=0",
      "beforeSeq=-1",
      "beforeSeq=abc",
      "beforeSeq=5&limit=501",
    ])
      expect((await page(query)).status, query).toBe(400);

    // 访客：只能翻被邀请的房间，别的房间 403、不漏消息
    const invite = await app.inject({
      method: "POST",
      url: "/api/rooms/general/invites",
      headers,
      payload: { expiresInMinutes: 60 },
    });
    const guest = await app.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token: invite.json().token, username: "alice" },
    });
    const guestHeaders = { Authorization: `Bearer ${guest.json().token}` };
    expect(
      contents((await page(`beforeSeq=${general[4]!.seq}&limit=1`, guestHeaders)).body),
    ).toEqual(["g4"]);
    const forbidden = await app.inject({
      url: `/api/rooms/other/messages?beforeSeq=${general[4]!.seq}`,
      headers: guestHeaders,
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.body).not.toContain("o4");
    expect((await app.inject({ url: `/api/rooms/general/messages?beforeSeq=10` })).statusCode).toBe(
      401,
    );
  });
});
