import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Participant, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

/**
 * 访客也能邀请别人（rd-mini #884 选 A）：房主邀请时打开「允许对方再邀请别人」的访客，
 * 能给自己在的房间发链接，期限和权限不超过他自己的，只往下传一层；他被移出、到期或链接被撤销时，
 * 凭他的链接进来的人一起断开。
 */

const OWNER = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
const errorCode = (event: ServerEvent) => (event.type === "error" ? event.code : undefined);

describe("访客发邀请", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
  });

  async function start() {
    let now = Date.now();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      accessSweepMs: 20,
      now: () => now,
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
    const as = (token: string) => ({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    });
    const join = async (username: string, token = "test-token", roomId = "general") => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({ type: "participant.join", username, participantType: "human", roomId, token });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const invite = async (body: Record<string, unknown>, headers: object = OWNER) =>
      api("POST", "/api/rooms/general/invites", body, headers);
    const redeem = async (token: string, username: string) =>
      api(
        "POST",
        "/api/invites/redeem",
        { token, username },
        { "Content-Type": "application/json" },
      );
    /** 房主发一条打开了「允许对方再邀请别人」的链接，alice 凭它进来 */
    const inviterAlice = async (minutes = 60, extra: Record<string, unknown> = {}) => {
      const created = await invite({ expiresInMinutes: minutes, allowInvite: true, ...extra });
      expect(created.status).toBe(201);
      expect(created.body.invite.allowInvite).toBe(true);
      const redeemed = await redeem(created.body.token, "alice");
      expect(redeemed.status).toBe(200);
      return redeemed.body as { token: string; sessionId: string; expiresAt: string | null };
    };
    return {
      api,
      as,
      join,
      invite,
      redeem,
      inviterAlice,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("房主没打开开关的访客、访客带入的 Agent 都不能发；打开了的访客能发，期限和权限不超过他自己的", async () => {
    const { api, as, invite, redeem, inviterAlice } = await start();
    // 没打开开关：发、看都不行
    const plain = (await redeem((await invite({ expiresInMinutes: 60 })).body.token, "plain")).body;
    expect(plain.allowInvite).toBe(false);
    expect((await invite({ expiresInMinutes: 30 }, as(plain.token))).status).toBe(403);
    expect(
      (await api("GET", "/api/rooms/general/invites", undefined, as(plain.token))).status,
    ).toBe(403);

    const alice = await inviterAlice(60, { showTrace: false, showFiles: false });
    const access = (await api("GET", "/api/access", undefined, as(alice.token))).body;
    expect(access).toMatchObject({ role: "guest", allowInvite: true, allowAgents: false });
    expect(access.rooms[0]).toMatchObject({
      roomId: "general",
      allowInvite: true,
      showFiles: false,
    });

    // 要永久、要让对方直接调 Agent、看执行过程、看工作区文件、再邀请别人：都按 alice 自己的来
    const created = await invite(
      {
        expiresInMinutes: null,
        allowAgents: true,
        showTrace: true,
        showFiles: true,
        allowInvite: true,
      },
      as(alice.token),
    );
    expect(created.status).toBe(201);
    expect(created.body.invite).toMatchObject({
      expiresAt: alice.expiresAt,
      allowAgents: false,
      showTrace: false,
      showFiles: false,
      allowInvite: false,
      createdBy: { sessionId: alice.sessionId, name: "alice" },
    });
    // 要的比他短就按要的
    const short = await invite({ expiresInMinutes: 10 }, as(alice.token));
    expect(Date.parse(short.body.invite.expiresAt)).toBeLessThan(Date.parse(alice.expiresAt!));

    // 只能发自己在的房间
    await api("POST", "/api/rooms", { id: "secret" });
    expect(
      (await api("POST", "/api/rooms/secret/invites", { expiresInMinutes: 10 }, as(alice.token)))
        .status,
    ).toBe(403);

    // 他带入的 Agent 不能发
    const agent = await api(
      "POST",
      "/api/guest-agents",
      { username: "alice-bot" },
      as(alice.token),
    );
    expect(agent.status).toBe(201);
    expect((await invite({ expiresInMinutes: 10 }, as(agent.body.token))).status).toBe(403);

    // 凭 alice 的链接进来的 bob：不能再邀请别人
    const bob = (await redeem(created.body.token, "bob")).body;
    expect(bob).toMatchObject({
      allowInvite: false,
      allowAgents: false,
      showTrace: false,
      showFiles: false,
    });
    expect(bob.expiresAt).toBe(alice.expiresAt);
    const denied = await invite({ expiresInMinutes: 10 }, as(bob.token));
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("INVITE_NOT_ALLOWED");
  });

  it("房主看得到全部链接、标着谁发的；访客只看得到、只撤得了自己发的", async () => {
    const { api, as, invite, redeem, inviterAlice } = await start();
    const alice = await inviterAlice();
    const ownerLink = (await invite({ expiresInMinutes: 60 })).body;
    const aliceLink = (await invite({ expiresInMinutes: 30 }, as(alice.token))).body;

    const ownerList = (await api("GET", "/api/rooms/general/invites")).body.invites as Array<
      Record<string, any>
    >;
    expect(ownerList.find((item) => item.id === aliceLink.invite.id)?.createdBy).toEqual({
      sessionId: alice.sessionId,
      name: "alice",
    });
    expect(ownerList.find((item) => item.id === ownerLink.invite.id)?.createdBy).toBeUndefined();

    const aliceList = (await api("GET", "/api/rooms/general/invites", undefined, as(alice.token)))
      .body.invites as Array<Record<string, any>>;
    expect(aliceList.map((item) => item.id)).toEqual([aliceLink.invite.id]);
    // 自己的链接能再复制
    expect(aliceList[0]!.token).toBe(aliceLink.token);

    // 撤不了房主的，也不能续期
    const notMine = await api(
      "DELETE",
      `/api/invites/${ownerLink.invite.id}`,
      undefined,
      as(alice.token),
    );
    expect(notMine.status).toBe(403);
    expect(notMine.body.code).toBe("INVITE_NOT_YOURS");
    expect(
      (
        await api(
          "POST",
          `/api/invites/${aliceLink.invite.id}/renew`,
          { expiresInMinutes: 60 },
          as(alice.token),
        )
      ).status,
    ).toBe(403);

    // 凭 alice 的链接进来的 bob 撤不了 alice 的
    const bob = (await redeem(aliceLink.token, "bob")).body;
    expect(
      (await api("DELETE", `/api/invites/${aliceLink.invite.id}`, undefined, as(bob.token))).status,
    ).toBe(403);
    // alice 撤自己的：bob 一起被移除
    expect(
      (await api("DELETE", `/api/invites/${aliceLink.invite.id}`, undefined, as(alice.token)))
        .status,
    ).toBe(200);
    expect((await api("GET", "/api/access", undefined, as(bob.token))).body).toMatchObject({
      role: "none",
      reason: "revoked",
    });
    expect((await redeem(aliceLink.token, "carol")).body.code).toBe("INVITE_REVOKED");
  });

  it("房主把发链接的人移出：他的链接一起撤销，凭它进来的人和他们的 Agent 一起断开", async () => {
    const { api, as, invite, redeem, join, inviterAlice } = await start();
    const owner = await join("rd");
    const alice = await inviterAlice();
    const link = (await invite({ expiresInMinutes: 30 }, as(alice.token))).body;
    const bob = (await redeem(link.token, "bob")).body;
    const bobSocket = await join("bob", bob.token);
    const bobAgent = (
      await api("POST", "/api/guest-agents", { username: "bob-bot" }, as(bob.token))
    ).body;

    // 成员列表里标着 bob 是 alice 邀请的
    const bobMember = (
      (await api("GET", "/api/rooms/general/participants")).body.participants as Participant[]
    ).find((member) => member.username === "bob");
    expect(bobMember?.access?.inviterName).toBe("alice");

    expect((await api("DELETE", `/api/guests/${alice.sessionId}`)).status).toBe(200);
    expect(errorCode(await bobSocket.next((event) => event.type === "error"))).toBe(
      "SESSION_REVOKED",
    );
    for (const token of [bob.token, bobAgent.token]) {
      expect((await api("GET", "/api/access", undefined, as(token))).body).toMatchObject({
        role: "none",
      });
    }
    const listed = (await api("GET", "/api/rooms/general/invites")).body.invites as Array<
      Record<string, any>
    >;
    expect(listed.find((item) => item.id === link.invite.id)?.revokedAt).toEqual(
      expect.any(String),
    );
    expect((await redeem(link.token, "carol")).body.code).toBe("INVITE_REVOKED");
    await owner.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "bob" &&
        event.participant.access?.revoked === true,
    );
  });

  it("房主撤销发给发链接的人的那条链接：他的链接一起撤销，凭它进来的人马上断开", async () => {
    const { api, as, invite, redeem, join } = await start();
    await join("rd");
    const created = (await invite({ expiresInMinutes: 60, allowInvite: true })).body;
    const alice = (await redeem(created.token, "alice")).body;
    const link = (await invite({ expiresInMinutes: 30 }, as(alice.token))).body;
    const bob = (await redeem(link.token, "bob")).body;
    const bobSocket = await join("bob", bob.token);

    expect((await api("DELETE", `/api/invites/${created.invite.id}`)).status).toBe(200);
    expect(errorCode(await bobSocket.next((event) => event.type === "error", 300))).toBe(
      "SESSION_REVOKED",
    );
    const listed = (await api("GET", "/api/rooms/general/invites")).body.invites as Array<
      Record<string, any>
    >;
    expect(listed.find((item) => item.id === link.invite.id)?.revokedAt).toEqual(
      expect.any(String),
    );
  });

  it("发链接的人到期：凭他的链接进来的人一起到期，链接也不能再用；房主续期被邀请的人会说明原因", async () => {
    const { api, as, invite, redeem, join, advance, inviterAlice } = await start();
    await join("rd");
    const alice = await inviterAlice(60);
    const link = (await invite({ expiresInMinutes: 60 }, as(alice.token))).body;
    const bob = (await redeem(link.token, "bob")).body;
    const bobSocket = await join("bob", bob.token);

    // 房主把 alice 缩短到 10 分钟：bob 的截止时间跟着取早的
    const renewed = await api("POST", `/api/guests/${alice.sessionId}/renew`, {
      expiresInMinutes: 10,
    });
    expect(renewed.status).toBe(200);
    expect((await api("GET", "/api/access", undefined, as(bob.token))).body.expiresAt).toBe(
      renewed.body.session.expiresAt,
    );

    advance(11 * 60_000);
    expect(errorCode(await bobSocket.next((event) => event.type === "error"))).toBe(
      "SESSION_EXPIRED",
    );
    const preview = await api("GET", `/api/invites/preview?token=${link.token}`, undefined, {});
    expect(preview.body.state).toBe("expired");
    const late = await redeem(link.token, "carol");
    expect(late.status).toBe(410);
    expect(late.body.code).toBe("INVITE_EXPIRED");

    // alice 到期了，给 bob 续期也进不来：直接告诉房主
    const blocked = await api("POST", `/api/guests/${bob.sessionId}/renew`, {
      expiresInMinutes: 60,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("INVITER_ENDED");
    expect(
      (await api("POST", `/api/invites/${link.invite.id}/renew`, { expiresInMinutes: 60 })).body
        .code,
    ).toBe("INVITER_ENDED");

    // 给 alice 续期以后，bob 按自己的期限又能进来
    expect(
      (await api("POST", `/api/guests/${alice.sessionId}/renew`, { expiresInMinutes: 120 })).status,
    ).toBe(200);
    expect((await api("GET", "/api/access", undefined, as(bob.token))).body).toMatchObject({
      role: "guest",
      username: "bob",
    });
  });

  it("「也让他进别的房间」能带上这个开关，按房间各管各的", async () => {
    const { api, as, inviterAlice } = await start();
    await api("POST", "/api/rooms", { id: "design" });
    const alice = await inviterAlice();
    const added = await api("POST", `/api/guests/${alice.sessionId}/rooms`, {
      roomId: "design",
      expiresInMinutes: 60,
      allowInvite: false,
    });
    expect(added.status).toBe(201);
    const rooms = (await api("GET", `/api/guests/${alice.sessionId}/rooms`)).body.rooms as Array<
      Record<string, any>
    >;
    expect(rooms.map((room) => [room.roomId, room.allowInvite])).toEqual([
      ["general", true],
      ["design", false],
    ]);
    // design 里没开：不能发
    expect(
      (await api("POST", "/api/rooms/design/invites", { expiresInMinutes: 10 }, as(alice.token)))
        .status,
    ).toBe(403);
  });

  it("能不能看工作区文件按每次邀请设：默认开；房主在成员菜单里单独改，成员列表跟着变；Agent 跟着带它的人", async () => {
    const { api, as, join, invite, redeem } = await start();
    // 不给这个字段的老调用方：按开，和邀请弹窗的默认一样
    const created = await invite({ expiresInMinutes: 60 });
    expect(created.body.invite.showFiles).toBe(true);
    const carol = (await redeem(created.body.token, "carol")).body;
    expect(carol).toMatchObject({ showFiles: true });
    expect(carol.rooms[0]).toMatchObject({ roomId: "general", showFiles: true });
    const closed = await invite({ expiresInMinutes: 60, showFiles: false });
    expect(closed.body.invite.showFiles).toBe(false);
    expect((await redeem(closed.body.token, "dave")).body.showFiles).toBe(false);

    const owner = await join("rd");
    const carolPeer = await join("carol", carol.token);
    const bot = await api("POST", "/api/guest-agents", { username: "carol-bot" }, as(carol.token));
    expect(bot.body.showFiles).toBe(true);

    // 房主收回：房主和 carol 自己的页面都收到她那一行的变化
    const seen = (peer: Peer) =>
      peer.next(
        (event) =>
          event.type === "presence.changed" &&
          event.participant.username === "carol" &&
          event.participant.access?.showFiles === false,
      );
    const ownerSaw = seen(owner);
    const carolSaw = seen(carolPeer);
    const off = await api("PATCH", `/api/guests/${carol.sessionId}`, { showFiles: false });
    expect(off.status).toBe(200);
    expect(off.body.session).toMatchObject({ username: "carol", showFiles: false });
    await ownerSaw;
    await carolSaw;
    expect(
      (await api("GET", "/api/access", undefined, as(carol.token))).body.rooms[0].showFiles,
    ).toBe(false);
    // 她带进来的 Agent 跟着她
    expect((await api("GET", "/api/access", undefined, as(bot.body.token))).body.showFiles).toBe(
      false,
    );

    // 只有房主能改；访客带的 Agent 不能单独设；找不到的 404；不给值 400
    expect(
      (await api("PATCH", `/api/guests/${carol.sessionId}`, { showFiles: true }, as(carol.token)))
        .status,
    ).toBe(403);
    const agentPatch = await api("PATCH", `/api/guests/${bot.body.sessionId}`, {
      showFiles: true,
    });
    expect(agentPatch.status).toBe(409);
    expect(agentPatch.body.code).toBe("GUEST_NOT_PERSON");
    expect(
      (
        await api("PATCH", "/api/guests/00000000-0000-4000-8000-000000000000", {
          showFiles: true,
        })
      ).status,
    ).toBe(404);
    expect((await api("PATCH", `/api/guests/${carol.sessionId}`, {})).status).toBe(400);

    // 再给回来
    expect(
      (await api("PATCH", `/api/guests/${carol.sessionId}`, { showFiles: true })).body.session,
    ).toMatchObject({ showFiles: true });
    expect((await api("GET", "/api/access", undefined, as(bot.body.token))).body.showFiles).toBe(
      true,
    );
  });
});
