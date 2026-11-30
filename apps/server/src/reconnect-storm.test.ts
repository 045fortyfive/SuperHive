import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ServerEvent } from "@superhive/protocol";
import WebSocket from "ws";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { SlicedQueue } from "./sliced-queue.js";

/**
 * Server 换代后所有本机 Agent 同时重连（每个 Agent 进二十多个房间）时，新 Server 要几分钟才响应 HTTP。
 * 原因：每个加入都在同一轮里算一份网页规格的完整快照，主线程被占满，监听队列溢出、新连接被重置。
 * 这里锁住三件事：Agent 的快照只带它自己的调用、不带白板待办定时；加入分片执行、期间 HTTP 照常响应；
 * 单房间查询、撤回标记批量查的结果和原来一致。
 */

type Snapshot = Extract<ServerEvent, { type: "room.snapshot" }>;

function open(url: string): Promise<{ socket: WebSocket; events: ServerEvent[] }> {
  const socket = new WebSocket(url);
  const events: ServerEvent[] = [];
  socket.on("message", (raw) => events.push(JSON.parse(raw.toString()) as ServerEvent));
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve({ socket, events }));
    socket.once("error", reject);
  });
}

async function waitFor<T extends ServerEvent>(
  events: ServerEvent[],
  predicate: (event: ServerEvent) => event is T,
  timeoutMs = 5_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const found = events.find(predicate);
    if (found) {
      events.splice(events.indexOf(found), 1);
      return found;
    }
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for WebSocket event.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const isSnapshot = (event: ServerEvent): event is Snapshot => event.type === "room.snapshot";

describe("reconnect storm after a Server swap", () => {
  let close: (() => Promise<void>) | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await close?.();
    close = undefined;
  });

  async function start(databasePath = ":memory:") {
    const app = await buildApp({
      databasePath,
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const join = async (
      username: string,
      participantType: "human" | "agent",
      roomId = "general",
    ) => {
      const peer = await open(`ws://127.0.0.1:${port}/ws`);
      sockets.push(peer.socket);
      peer.socket.send(
        JSON.stringify({
          type: "participant.join",
          username,
          participantType,
          roomId,
          token: "test-token",
        }),
      );
      const snapshot = await waitFor(peer.events, isSnapshot);
      return { ...peer, snapshot };
    };
    return { app, port, join };
  }

  it("gives an Agent only its own invocations and leaves out the whiteboard, todos and schedules", async () => {
    const { join } = await start();
    const alice = await join("Alice", "human");
    await join("helper", "agent");
    await join("other", "agent");
    alice.socket.send(
      JSON.stringify({ type: "message.send", clientMessageId: "m1", content: "@helper 看一下" }),
    );
    alice.socket.send(
      JSON.stringify({ type: "message.send", clientMessageId: "m2", content: "@other 也看一下" }),
    );
    await waitFor(
      alice.events,
      (event): event is ServerEvent =>
        event.type === "invocation.updated" && event.invocation.agentName === "other",
    );

    const human = await join("Bob", "human");
    expect(human.snapshot.invocations?.map((item) => item.agentName).sort()).toEqual([
      "helper",
      "other",
    ]);

    // 同一个 Agent 断线重连：快照里只有自己的调用，Bridge 据此接着做没做完的提及
    const again = await join("helper-2", "agent");
    expect(again.snapshot.invocations).toEqual([]);
    const helperAgain = await (async () => {
      sockets[1]!.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return join("helper", "agent");
    })();
    expect(helperAgain.snapshot.invocations?.map((item) => item.agentName)).toEqual(["helper"]);
    expect(helperAgain.snapshot.invocations?.[0]?.status).toBe("queued");
    expect(helperAgain.snapshot.whiteboard).toEqual([]);
    expect(helperAgain.snapshot.todos).toEqual([]);
    expect(helperAgain.snapshot.schedules).toEqual([]);
    expect(helperAgain.snapshot.messages.length).toBeGreaterThan(0);
    expect(helperAgain.snapshot.participants.length).toBeGreaterThan(0);
  });

  it("still marks recalled messages on invocations in snapshots", async () => {
    const { join } = await start();
    const alice = await join("Alice", "human");
    await join("helper", "agent");
    alice.socket.send(
      JSON.stringify({ type: "message.send", clientMessageId: "m1", content: "@helper 私密内容" }),
    );
    const created = await waitFor(
      alice.events,
      (event): event is Extract<ServerEvent, { type: "message.created" }> =>
        event.type === "message.created" && event.message.clientMessageId === "m1",
    );
    await waitFor(
      alice.events,
      (event): event is ServerEvent => event.type === "invocation.updated",
    );
    alice.socket.send(JSON.stringify({ type: "message.delete", messageId: created.message.id }));
    await waitFor(alice.events, (event): event is ServerEvent => event.type === "message.deleted");

    const bob = await join("Bob", "human");
    expect(bob.snapshot.invocations?.[0]).toMatchObject({ messageRecalled: true });
  });

  it("does not block the event loop while hundreds of joins arrive at once", async () => {
    // 真实库里每个房间都有上百条消息、几百条调用，单个加入要算好几毫秒：先在库里造这样的数据
    const dir = mkdtempSync(path.join(tmpdir(), "hive-storm-"));
    const databasePath = path.join(dir, "hive.sqlite");
    const rooms = Array.from({ length: 12 }, (_, index) => `room-${index}`);
    const seed = new HiveDatabase(databasePath);
    for (const room of rooms) {
      seed.ensureRoom(room, "alice");
      const alice = seed.upsertParticipant({ roomId: room, username: "alice", type: "human" });
      for (let index = 0; index < 120; index += 1)
        seed.createMessage(alice, {
          content: `第 ${index} 条消息，`.repeat(20),
          clientMessageId: `${room}-${index}`,
        });
    }
    seed.close();
    const { port } = await start(databasePath);
    try {
      // 先分批把连接都建好（这一步本身不是要测的），再让它们同一刻发加入
      const peers: Array<Awaited<ReturnType<typeof open>>> = [];
      for (let batch = 0; batch < 240; batch += 40) {
        const opened = await Promise.all(
          Array.from({ length: 40 }, () => open(`ws://127.0.0.1:${port}/ws`)),
        );
        for (const peer of opened) sockets.push(peer.socket);
        peers.push(...opened);
      }
      // 数一数每一拍事件循环里算了几个加入快照：每个加入都读一次最近消息，用一个 setImmediate 计拍器给它们编号。
      // 只看「一拍里最多几个」而不是耗时，机器忙不忙都不影响结论
      let turn = 0;
      let ticking = true;
      const tick = () => {
        turn += 1;
        if (ticking) setImmediate(tick);
      };
      setImmediate(tick);
      const perTurn = new Map<number, number>();
      const original = HiveDatabase.prototype.getRecentMessages;
      const spy = vi
        .spyOn(HiveDatabase.prototype, "getRecentMessages")
        .mockImplementation(function (this: HiveDatabase, ...args) {
          perTurn.set(turn, (perTurn.get(turn) ?? 0) + 1);
          return original.apply(this, args);
        });
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      peers.forEach((peer, index) =>
        peer.socket.send(
          JSON.stringify({
            type: "participant.join",
            username: `agent-${index}`,
            participantType: "agent",
            roomId: rooms[index % rooms.length],
            token: "test-token",
          }),
        ),
      );
      await Promise.all(peers.map((peer) => waitFor(peer.events, isSnapshot, 20_000)));
      delay.disable();
      ticking = false;
      spy.mockRestore();
      const counts = [...perTurn.values()];
      expect(counts.reduce((sum, count) => sum + count, 0)).toBe(240);
      // 加入分片执行：两百多个加入排着队，每一拍只做十几毫秒能做完的几个，中间照常接新连接、答 HTTP。
      // 不分片时同一拍里一口气算完上百个，主线程被占住几百毫秒到几秒（修前实测这里是一百多个）
      expect(Math.max(...counts)).toBeLessThanOrEqual(40);
      expect(perTurn.size).toBeGreaterThanOrEqual(6);
      // 耗时只作参考：机器空闲时修后十几到几十毫秒，修前三五百毫秒
      console.info(
        `joins per turn max=${Math.max(...counts)} turns=${perTurn.size} loop max=${(delay.max / 1e6).toFixed(0)}ms`,
      );
    } finally {
      for (const socket of sockets.splice(0)) socket.terminate();
      await close?.();
      close = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("processes a join and messages sent right after it in order", async () => {
    const { join, port } = await start();
    const alice = await join("Alice", "human");
    const peer = await open(`ws://127.0.0.1:${port}/ws`);
    sockets.push(peer.socket);
    peer.socket.send(
      JSON.stringify({
        type: "participant.join",
        username: "helper",
        participantType: "agent",
        roomId: "general",
        token: "test-token",
      }),
    );
    // 加入还在队列里时就发消息：要排在加入后面处理，而不是报「还没加入」
    peer.socket.send(
      JSON.stringify({ type: "message.send", clientMessageId: "early", content: "到了" }),
    );
    await waitFor(peer.events, isSnapshot);
    const seen = await waitFor(
      alice.events,
      (event): event is Extract<ServerEvent, { type: "message.created" }> =>
        event.type === "message.created" && event.message.clientMessageId === "early",
    );
    expect(seen.message.senderName).toBe("helper");
    expect(peer.events.some((event) => event.type === "error")).toBe(false);
  });
});

describe("single-room summary", () => {
  it("matches the room list for online count, latest seq and last activity", () => {
    const database = new HiveDatabase(":memory:");
    database.ensureRoom("a", "alice");
    database.ensureRoom("b", "bob");
    const alice = database.setParticipantStatus(
      database.upsertParticipant({ roomId: "a", username: "alice", type: "human" }).id,
      "online",
    );
    database.setParticipantStatus(
      database.upsertParticipant({ roomId: "b", username: "bob", type: "human" }).id,
      "offline",
    );
    database.createMessage(alice, { content: "hi", clientMessageId: "one" });
    database.createMessage(alice, { content: "again", clientMessageId: "two" });
    for (const id of ["a", "b"]) {
      const listed = database.listRooms().find((room) => room.id === id);
      expect(database.getRoom(id)).toEqual(listed);
    }
    expect(database.getRoom("a")).toMatchObject({ onlineCount: 1 });
    expect(database.getRoom("a")?.latestSeq).toBeGreaterThan(0);
    expect(database.getRoom("b")).toMatchObject({ onlineCount: 0, latestSeq: 0 });
    database.close();
  });
});

describe("SlicedQueue", () => {
  it("runs tasks in order and yields between slices", () => {
    let clock = 0;
    const deferred: Array<() => void> = [];
    const queue = new SlicedQueue({
      sliceMs: 10,
      now: () => clock,
      defer: (run) => deferred.push(run),
    });
    const ran: number[] = [];
    for (let index = 0; index < 5; index += 1)
      queue.push(() => {
        ran.push(index);
        clock += 4;
      });
    expect(ran).toEqual([]);
    deferred.shift()!();
    // 4ms 一个、一片 10ms：第一片做完 3 个就让出
    expect(ran).toEqual([0, 1, 2]);
    expect(deferred).toHaveLength(1);
    deferred.shift()!();
    expect(ran).toEqual([0, 1, 2, 3, 4]);
    expect(deferred).toHaveLength(0);
    expect(queue.size).toBe(0);
  });

  it("keeps going after a task throws", () => {
    const deferred: Array<() => void> = [];
    const errors: unknown[] = [];
    const queue = new SlicedQueue({
      defer: (run) => deferred.push(run),
      onError: (e) => errors.push(e),
    });
    const ran: string[] = [];
    queue.push(() => {
      throw new Error("boom");
    });
    queue.push(() => ran.push("next"));
    deferred.shift()!();
    expect(errors).toHaveLength(1);
    expect(ran).toEqual(["next"]);
  });
});
