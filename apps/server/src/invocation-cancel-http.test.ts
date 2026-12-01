import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Invocation, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

/**
 * 「Agent 任务」面板跨房间停止调用走 HTTP：POST /api/invocations/:id/cancel。
 * 权限和房间里的「停止」（WebSocket invocation.cancel）一致：房主能停任何房间的；
 * 访客只能停自己在本房间发起的、且这一轮里没有别人发起的；Agent 不能停。
 */
describe("POST /api/invocations/:id/cancel", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
  });

  const invocationOf = (event: ServerEvent): Invocation | undefined =>
    event.type === "invocation.updated" ? event.invocation : undefined;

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
    const owner = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const join = async (
      username: string,
      type: "human" | "agent",
      options: { token?: string; roomId?: string } = {},
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType: type,
        token: options.token ?? "test-token",
        roomId: options.roomId ?? "general",
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const guestToken = async (username: string) => {
      const invite = (await (
        await fetch(`${base}/api/rooms/general/invites`, {
          method: "POST",
          headers: owner,
          body: JSON.stringify({ expiresInMinutes: 60, allowAgents: true }),
        })
      ).json()) as { token: string };
      const redeemed = (await (
        await fetch(`${base}/api/invites/redeem`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: invite.token, username }),
        })
      ).json()) as { token: string };
      return redeemed.token;
    };
    const cancel = (invocationId: string, token?: string, body: object = {}) =>
      fetch(`${base}/api/invocations/${invocationId}/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const createRoom = (id: string) =>
      fetch(`${base}/api/rooms`, {
        method: "POST",
        headers: owner,
        body: JSON.stringify({ id, name: id, createdBy: "rd" }),
      });
    return { base, owner, join, guestToken, cancel, createRoom };
  }

  /** sender 发一条 @worker，Agent 开工，返回执行中的调用 */
  async function startRun(observer: Peer, agent: Peer, sender: Peer, content: string) {
    sender.send({ type: "message.send", clientMessageId: content, content });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    agent.send({ type: "invocation.report", messageId, status: "running" });
    return invocationOf(
      await observer.next(
        (event) =>
          invocationOf(event)?.messageId === messageId && invocationOf(event)?.status === "running",
      ),
    )!;
  }

  it("没有凭证 401，ID 不对 400，没有这条 404", async () => {
    const { cancel } = await start();
    expect((await cancel("00000000-0000-4000-8000-000000000000")).status).toBe(401);
    expect((await cancel("not-a-uuid", "test-token")).status).toBe(400);
    const missing = await cancel("00000000-0000-4000-8000-000000000000", "test-token");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { code: string }).code).toBe("INVOCATION_NOT_FOUND");
  });

  it("房主不用进那个房间也能停别的房间里在跑的任务：进入停止中，Agent 收到停止请求", async () => {
    const { join, cancel, createRoom } = await start();
    expect((await createRoom("frontend")).status).toBe(201);
    const alice = await join("Alice", "human", { roomId: "frontend" });
    const agent = await join("worker", "agent", { roomId: "frontend" });
    const running = await startRun(alice, agent, alice, "@worker 前端的事");

    const response = await cancel(running.id, "test-token", { by: "rd" });
    expect(response.status).toBe(200);
    const { invocation } = (await response.json()) as { invocation: Invocation };
    expect(invocation).toMatchObject({ id: running.id, status: "cancelling" });
    expect(invocation.detail).toContain("rd 已请求停止");
    const stop = await agent.next((event) => event.type === "agent.cancel");
    expect(stop.type === "agent.cancel" && stop.messageId).toBe(running.messageId);

    agent.send({ type: "invocation.report", messageId: running.messageId, status: "cancelled" });
    await alice.next(
      (event) =>
        invocationOf(event)?.id === running.id && invocationOf(event)?.status === "cancelled",
    );
    // 已经结束的再点一次：照常返回，状态不变
    const again = await cancel(running.id, "test-token", { by: "rd" });
    expect(((await again.json()) as { invocation: Invocation }).invocation.status).toBe(
      "cancelled",
    );
  });

  it("Agent 不在线、还没送达的排队任务直接取消，重连后不再派发", async () => {
    const { join, cancel } = await start();
    const rd = await join("rd", "human");
    const agent = await join("worker", "agent");
    agent.socket.close();
    await rd.next(
      (event) => event.type === "presence.changed" && event.participant.status === "offline",
    );
    rd.send({ type: "message.send", clientMessageId: "q", content: "@worker 等你上线再做" });
    const queued = invocationOf(
      await rd.next((event) => invocationOf(event)?.status === "queued"),
    )!;

    const response = await cancel(queued.id, "test-token", { by: "rd" });
    const { invocation } = (await response.json()) as { invocation: Invocation };
    expect(invocation).toMatchObject({ status: "cancelled", detail: "rd 取消了排队，没有执行" });

    const back = await join("worker", "agent");
    await expect(back.next((event) => event.type === "agent.mentioned", 300)).rejects.toThrow();
    // 万一它手上其实有这条（比如确认收到的回报丢了）：一报收到就叫它停下
    back.send({ type: "invocation.report", messageId: queued.messageId, status: "received" });
    const stop = await back.next((event) => event.type === "agent.cancel");
    expect(stop.type === "agent.cancel" && stop.messageId).toBe(queued.messageId);
  });

  it("Agent 已确认收到的排队任务可能马上开工：和执行中一样等它确认", async () => {
    const { join, cancel } = await start();
    const rd = await join("rd", "human");
    const agent = await join("worker", "agent");
    rd.send({ type: "message.send", clientMessageId: "q", content: "@worker 排着" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    agent.send({ type: "invocation.report", messageId, status: "received" });
    const received = invocationOf(
      await rd.next((event) => Boolean(invocationOf(event)?.receivedAt)),
    )!;

    const { invocation } = (await (await cancel(received.id, "test-token")).json()) as {
      invocation: Invocation;
    };
    expect(invocation.status).toBe("cancelling");
    await agent.next((event) => event.type === "agent.cancel");
  });

  it("访客只能停自己在本房间发起的；别人的、别的房间的、同一轮里有别人消息的都停不了", async () => {
    const { join, guestToken, cancel, createRoom } = await start();
    const rd = await join("rd", "human");
    const agent = await join("worker", "agent");
    const token = await guestToken("visitor");
    const guest = await join("visitor", "human", { token });

    // 房主发起的：403，状态不变
    const owners = await startRun(rd, agent, rd, "@worker 房主的事");
    const denied = await cancel(owners.id, token);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string; error: string }).code).toBe("OWNER_ONLY");
    await expect(agent.next((event) => event.type === "agent.cancel", 200)).rejects.toThrow();

    // 同一轮里还合着房主那条：访客自己那条也停不了（停的是整轮），说清楚原因
    guest.send({ type: "message.send", clientMessageId: "g1", content: "@worker 访客的事" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const guestMessageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    agent.send({ type: "invocation.report", messageId: guestMessageId, status: "running" });
    const mine = invocationOf(
      await rd.next(
        (event) =>
          invocationOf(event)?.messageId === guestMessageId &&
          invocationOf(event)?.status === "running",
      ),
    )!;
    expect(mine.requesterName).toBe("visitor");
    const shared = await cancel(mine.id, token);
    expect(shared.status).toBe(403);
    expect(((await shared.json()) as { error: string }).error).toContain("访客没法停下这一轮");
    await expect(agent.next((event) => event.type === "agent.cancel", 200)).rejects.toThrow();

    // 房主那条结束后，这一轮只剩访客自己的：可以停
    agent.send({ type: "invocation.report", messageId: owners.messageId, status: "completed" });
    await rd.next(
      (event) =>
        invocationOf(event)?.id === owners.id && invocationOf(event)?.status === "completed",
    );
    const own = await cancel(mine.id, token);
    expect(own.status).toBe(200);
    const stopped = ((await own.json()) as { invocation: Invocation }).invocation;
    expect(stopped.status).toBe("cancelling");
    // 访客停的写访客自己的名字，不能借 by 冒充别人
    expect(stopped.detail).toContain("visitor 已请求停止");
    await agent.next((event) => event.type === "agent.cancel");

    // 别的房间的：和不存在一样 404
    expect((await createRoom("other")).status).toBe(201);
    const alice = await join("Alice", "human", { roomId: "other" });
    const otherAgent = await join("worker", "agent", { roomId: "other" });
    const elsewhere = await startRun(alice, otherAgent, alice, "@worker 别的房间");
    const hidden = await cancel(elsewhere.id, token, { by: "rd" });
    expect(hidden.status).toBe(404);
    await expect(otherAgent.next((event) => event.type === "agent.cancel", 200)).rejects.toThrow();
  });

  it("访客带入的 Agent 不能停任务", async () => {
    const { base, join, guestToken, cancel } = await start();
    const rd = await join("rd", "human");
    const agent = await join("worker", "agent");
    const token = await guestToken("visitor");
    const created = (await (
      await fetch(`${base}/api/guest-agents`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ username: "visitor-bot" }),
      })
    ).json()) as { token: string };
    const running = await startRun(rd, agent, rd, "@worker 干活");
    const response = await cancel(running.id, created.token);
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe("FORBIDDEN");
    await expect(agent.next((event) => event.type === "agent.cancel", 200)).rejects.toThrow();
  });
});
