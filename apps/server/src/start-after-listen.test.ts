import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";

/**
 * 两个 Server 同时启动时，绑不上端口退出的那个不能已经动过手：startAfterListen 时拉起本机 Agent、连 IM、
 * 补发到点的定时任务这些都等端口绑上、index.ts 调 startServices() 才做。这里用「到点的定时任务有没有被发出」
 * 当作有副作用的启动做没做的标志。
 */

const BASE = Math.floor(Date.now() / 60_000) * 60_000;
const utc = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

/** 数据库里放一个一分钟前就该发的定时任务 */
function seedDueSchedule(): { databasePath: string; scheduleId: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "hive-start-after-listen-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "hive.sqlite");
  const seed = new HiveDatabase(databasePath);
  const human = seed.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
  const agent = seed.upsertParticipant({ roomId: "general", username: "helper", type: "agent" });
  const origin = seed.createMessage(human, {
    content: "@helper 到点提醒我",
    clientMessageId: "origin",
  }).message;
  const { schedule } = seed.createSchedule({
    roomId: "general",
    agent,
    requester: human,
    origin,
    clientId: "due",
    task: "到点的任务",
    runAt: utc(-1),
    timeZone: "Asia/Shanghai",
  });
  seed.close();
  return { databasePath, scheduleId: schedule.id };
}

function scheduleStatus(databasePath: string, id: string): string | undefined {
  const reader = new HiveDatabase(databasePath);
  try {
    return reader.getSchedule(id)?.status;
  } finally {
    reader.close();
  }
}

/** 先占住一个端口，模拟另一个 Server 已经绑上了 */
async function occupiedPort(): Promise<number> {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen({ host: "127.0.0.1", port: 0 }, resolve));
  cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  return (blocker.address() as AddressInfo).port;
}

async function build(databasePath: string) {
  const app = await buildApp({
    databasePath,
    token: "test-token",
    staticDir: "/definitely-not-present",
    now: () => BASE,
    startAfterListen: true,
  });
  cleanups.push(() => app.close());
  return app as typeof app & { startServices: () => Promise<void> };
}

describe("startAfterListen", () => {
  it("does nothing with side effects when the port is already taken", async () => {
    const { databasePath, scheduleId } = seedDueSchedule();
    const app = await build(databasePath);
    const port = await occupiedPort();
    await expect(app.listen({ host: "127.0.0.1", port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    // ready 已经跑过（listen 先 ready 再绑端口），到点的定时任务还在等，没被这个绑不上的 Server 发出去
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(scheduleStatus(databasePath, scheduleId)).toBe("scheduled");
  });

  it("holds requests until the services have started, and reports starting on /health", async () => {
    const { databasePath, scheduleId } = seedDueSchedule();
    const app = await build(databasePath);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: "starting", pid: process.pid });

    // 别的请求先等着，不会在本机 Agent 接管登记之前就被处理
    let answered = false;
    const meta = fetch(`${base}/api/meta`).then((response) => {
      answered = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(answered).toBe(false);
    expect(scheduleStatus(databasePath, scheduleId)).toBe("scheduled");

    await app.startServices();
    expect((await meta).status).toBe(200);
    const ready = await fetch(`${base}/health`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: "ok" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(scheduleStatus(databasePath, scheduleId)).toBe("fired");
    // 只做一次
    await app.startServices();
  });
});
