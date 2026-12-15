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
    const join = async (
      username: string,
      token = "test-token",
      roomId = "general",
      participantType: "human" | "agent" = "human",
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({ type: "participant.join", username, participantType, roomId, token });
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
  it("房主「改权限…」：四项都能改、每项可选；推给房主和他自己，他带的 Agent 跟着他；只有房主能改", async () => {
    const { api, as, join, invite, redeem } = await start();
    const carol = (
      await redeem((await invite({ expiresInMinutes: 60, allowInvite: true })).body.token, "carol")
    ).body;
    // carol 发两条链接：dave 用了一条，另一条没人用
    const usedLink = await invite({ expiresInMinutes: 30 }, as(carol.token));
    const unusedLink = await invite({ expiresInMinutes: 30 }, as(carol.token));
    const dave = (await redeem(usedLink.body.token, "dave")).body;
    const owner = await join("rd");
    const carolPeer = await join("carol", carol.token);
    const bot = await api("POST", "/api/guest-agents", { username: "carol-bot" }, as(carol.token));

    // 成员列表里她那一行带着四项现值：房主的「改权限…」据此打开
    const listed = (await api("GET", "/api/rooms/general/participants")).body
      .participants as Array<Participant>;
    expect(listed.find((item) => item.username === "carol")?.access).toMatchObject({
      allowAgents: false,
      showTrace: true,
      showFiles: true,
      allowInvite: true,
    });

    // 房主和 carol 自己的页面都收到她那一行的新值
    const seen = (peer: Peer) =>
      peer.next(
        (event) =>
          event.type === "presence.changed" &&
          event.participant.username === "carol" &&
          event.participant.access?.allowAgents === true &&
          event.participant.access.showTrace === false &&
          event.participant.access.allowInvite === false,
      );
    const ownerSaw = seen(owner);
    const carolSaw = seen(carolPeer);
    const patched = await api("PATCH", `/api/guests/${carol.sessionId}`, {
      allowAgents: true,
      showTrace: false,
      allowInvite: false,
    });
    expect(patched.status).toBe(200);
    // 没给的 showFiles 不变
    expect(patched.body.session).toMatchObject({
      allowAgents: true,
      showTrace: false,
      showFiles: true,
      allowInvite: false,
    });
    await ownerSaw;
    await carolSaw;
    expect(
      (await api("GET", "/api/access", undefined, as(carol.token))).body.rooms[0],
    ).toMatchObject({
      roomId: "general",
      allowAgents: true,
      showTrace: false,
      showFiles: true,
      allowInvite: false,
    });
    // 她带进来的 Agent 跟着她
    expect((await api("GET", "/api/access", undefined, as(bot.body.token))).body).toMatchObject({
      allowAgents: true,
      showTrace: false,
      showFiles: true,
      allowInvite: false,
    });

    // 不能再邀请别人：不能发、不能看；她发的链接没人用过的撤销，用过的不再收新人，凭它进来的 dave 照旧
    expect((await invite({ expiresInMinutes: 10 }, as(carol.token))).status).toBe(403);
    expect((await redeem(unusedLink.body.token, "erin")).status).toBe(410);
    const closed = await redeem(usedLink.body.token, "frank");
    expect(closed.status).toBe(410);
    expect(closed.body.error).toContain("不能再邀请别人");
    expect((await api("GET", "/api/access", undefined, as(dave.token))).body).toMatchObject({
      role: "guest",
      roomId: "general",
    });
    const invites = (await api("GET", "/api/rooms/general/invites")).body.invites as Array<
      Record<string, any>
    >;
    expect(invites.find((item) => item.id === unusedLink.body.invite.id)?.revokedAt).toBeDefined();
    const usedNow = invites.find((item) => item.id === usedLink.body.invite.id)!;
    expect(usedNow.revokedAt).toBeUndefined();
    expect(usedNow.redeemBefore).toBeDefined();

    // 只有房主能改：carol 自己、凭她的链接进来的 dave 都不行
    for (const token of [carol.token, dave.token]) {
      expect(
        (await api("PATCH", `/api/guests/${carol.sessionId}`, { allowInvite: true }, as(token)))
          .status,
      ).toBe(403);
    }
    // 凭访客链接进来的人打不开再邀请别人（只往下传一层），别的照样能改
    const viaGuest = await api("PATCH", `/api/guests/${dave.sessionId}`, { allowInvite: true });
    expect(viaGuest.status).toBe(409);
    expect(viaGuest.body.code).toBe("INVITE_NOT_ALLOWED");
    expect(
      (await api("PATCH", `/api/guests/${dave.sessionId}`, { showTrace: false })).body.session,
    ).toMatchObject({ showTrace: false, allowInvite: false });
    // 访客带的 Agent 不能单独改；坏请求 400
    const agentPatch = await api("PATCH", `/api/guests/${bot.body.sessionId}`, {
      allowAgents: false,
    });
    expect(agentPatch.status).toBe(409);
    expect(agentPatch.body.code).toBe("GUEST_NOT_PERSON");
    for (const body of [{}, { showTrace: "no" }, { allowAgents: true, expiresAt: null }]) {
      expect((await api("PATCH", `/api/guests/${carol.sessionId}`, body)).status).toBe(400);
    }
    // 再打开：她能发新链接，旧链接不复活
    expect(
      (await api("PATCH", `/api/guests/${carol.sessionId}`, { allowInvite: true })).body.session
        .allowInvite,
    ).toBe(true);
    expect((await invite({ expiresInMinutes: 10 }, as(carol.token))).status).toBe(201);
    expect((await redeem(usedLink.body.token, "frank")).status).toBe(410);
  });

  it("关掉直接让 Agent 干活：在跑的照常跑完，之后再 @ 要房主批准；她带的 Agent @ 也一样", async () => {
    const { api, as, join, invite, redeem } = await start();
    const owner = await join("rd");
    const worker = await join("worker", "test-token", "general", "agent");
    const carol = (
      await redeem((await invite({ expiresInMinutes: 60, allowAgents: true })).body.token, "carol")
    ).body;
    const carolPeer = await join("carol", carol.token);
    const bot = await api("POST", "/api/guest-agents", { username: "carol-bot" }, as(carol.token));
    const botPeer = await join("carol-bot", bot.body.token, "general", "agent");

    carolPeer.send({ type: "message.send", clientMessageId: "m1", content: "@worker 跑一下测试" });
    const mentioned = await worker.next((event) => event.type === "agent.mentioned");
    const messageId = mentioned.type === "agent.mentioned" ? mentioned.message.id : "";
    worker.send({ type: "invocation.report", messageId, status: "running" });
    await owner.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === messageId &&
        event.invocation.status === "running",
    );

    expect(
      (await api("PATCH", `/api/guests/${carol.sessionId}`, { allowAgents: false })).status,
    ).toBe(200);
    // 已经派出去的不收回：照常跑完
    worker.send({ type: "invocation.report", messageId, status: "completed" });
    await owner.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === messageId &&
        event.invocation.status === "completed",
    );

    // 之后再 @：要房主批准；她带的 Agent @ 房主的 Agent 也一样
    for (const [peer, content] of [
      [carolPeer, "@worker 再跑一次"],
      [botPeer, "@worker 帮我看下日志"],
    ] as const) {
      peer.send({ type: "message.send", clientMessageId: content, content });
      const blocked = await owner.next(
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.status === "blocked" &&
          event.invocation.messageId !== messageId,
      );
      expect(
        blocked.type === "invocation.updated" ? blocked.invocation.blockReason : undefined,
      ).toBe("guest_approval");
      owner.events.length = 0;
    }
  });

  it("关掉、再打开看执行过程：马上停推、再接着推给她", async () => {
    const { api, join, invite, redeem } = await start();
    const owner = await join("rd");
    const worker = await join("worker", "test-token", "general", "agent");
    const carol = (await redeem((await invite({ expiresInMinutes: 60 })).body.token, "carol")).body;
    const carolPeer = await join("carol", carol.token);

    owner.send({ type: "message.send", clientMessageId: "m1", content: "@worker 跑一下测试" });
    const mentioned = await worker.next((event) => event.type === "agent.mentioned");
    const messageId = mentioned.type === "agent.mentioned" ? mentioned.message.id : "";
    worker.send({ type: "invocation.report", messageId, status: "running" });
    let index = 0;
    const step = () => ({
      id: `step-${++index}`,
      kind: "text" as const,
      startedAt: new Date().toISOString(),
      text: `step ${index}`,
    });
    const traced = (peer: Peer, id: string, timeout?: number) =>
      peer.next(
        (event) => event.type === "invocation.trace" && event.steps.some((item) => item.id === id),
        timeout,
      );

    worker.send({ type: "invocation.trace", messageId, steps: [step()] });
    await traced(carolPeer, "step-1");

    expect(
      (await api("PATCH", `/api/guests/${carol.sessionId}`, { showTrace: false })).status,
    ).toBe(200);
    worker.send({ type: "invocation.trace", messageId, steps: [step()] });
    await traced(owner, "step-2");
    await expect(traced(carolPeer, "step-2", 150)).rejects.toThrow();

    expect((await api("PATCH", `/api/guests/${carol.sessionId}`, { showTrace: true })).status).toBe(
      200,
    );
    worker.send({ type: "invocation.trace", messageId, steps: [step()] });
    await traced(carolPeer, "step-3");
  });
});
