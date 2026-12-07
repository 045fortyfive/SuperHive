import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { Onboarding } from "./onboarding.js";

let dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-onboarding-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("Onboarding：首次使用引导按 Hive 记", () => {
  function fresh(database: HiveDatabase, hasImConnections = false) {
    return new Onboarding({ database, hasImConnections: () => hasImConnections });
  }

  it("全新的 Hive 还没做过；房主关过一次就记住了", () => {
    const database = new HiveDatabase(":memory:");
    const onboarding = fresh(database);
    expect(onboarding.state()).toBe("pending");
    expect(onboarding.finish()).toBe("done");
    expect(onboarding.state()).toBe("done");
    // 重复点没关系
    expect(onboarding.finish()).toBe("done");
    expect(database.getSetting("onboarding")).toBe("done");
    database.close();
  });

  it("接过 Agent 的 Hive 直接算做过：房间里有 Agent 成员、配过或删过本机 Agent 都算", () => {
    const database = new HiveDatabase(":memory:");
    database.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    expect(fresh(database).state()).toBe("pending");

    // 远端 join 进来的 Agent：在任意房间里有记录就算
    database.upsertParticipant({ roomId: "frontend", username: "Claude", type: "agent" });
    expect(fresh(database).state()).toBe("done");
    database.close();

    // 只配过本机 Agent、还没进过房间
    const configured = new HiveDatabase(":memory:");
    const agent = configured.createLocalAgent({
      provider: "claude",
      name: "Bee",
      access: "full",
      cwd: null,
      model: null,
    });
    expect(fresh(configured).state()).toBe("done");
    // 配过又删了：也是在用
    configured.deleteLocalAgent(agent.id);
    expect(configured.listLocalAgents()).toEqual([]);
    expect(fresh(configured).state()).toBe("done");
    configured.close();
  });

  it("连着飞书 / 微信的 Hive 也算做过；房主关过引导后是记在库里的，不靠「已经在用」推", () => {
    const database = new HiveDatabase(":memory:");
    database.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    expect(fresh(database, true).state()).toBe("done");
    // 没有连接、没有 Agent 时，关过一次就是做过
    const onboarding = fresh(database, false);
    expect(onboarding.state()).toBe("pending");
    onboarding.finish();
    expect(onboarding.state()).toBe("done");
    database.close();
  });
});

describe("/api/meta 的 onboarding 和 PUT /api/onboarding", () => {
  const OWNER = { authorization: "Bearer test-token" };

  it("房主：新 Hive 是 pending，关掉引导后是 done，重启后还在", async () => {
    const databasePath = path.join(tempDir(), "hive.sqlite");
    const build = () =>
      buildApp({ databasePath, token: "test-token", staticDir: "/definitely-not-present" });

    const app = await build();
    const meta = () => app.inject({ method: "GET", url: "/api/meta", headers: OWNER });
    expect((await meta()).json().onboarding).toBe("pending");

    const put = () =>
      app.inject({
        method: "PUT",
        url: "/api/onboarding",
        headers: OWNER,
        payload: { state: "done" },
      });
    const first = await put();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ onboarding: "done" });
    expect((await meta()).json().onboarding).toBe("done");
    // 重复发没关系
    expect((await put()).statusCode).toBe(200);
    await app.close();

    // 重启：记在库里，不是内存里
    const again = await build();
    try {
      expect(
        (await again.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().onboarding,
      ).toBe("done");
    } finally {
      await again.close();
    }
  });

  it("不是房主拿不到也改不了", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    try {
      // 远程、没登录：没有这个字段（和 joinToken、agentCommand 一样只给房主）
      const visitor = await app.inject({
        method: "GET",
        url: "/api/meta",
        remoteAddress: "203.0.113.25",
      });
      expect(visitor.json()).not.toHaveProperty("onboarding");

      // 没有凭证 401；乱写的凭证也 401
      const anonymous = await app.inject({
        method: "PUT",
        url: "/api/onboarding",
        remoteAddress: "203.0.113.25",
        payload: { state: "done" },
      });
      expect(anonymous.statusCode).toBe(401);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/onboarding",
            headers: { authorization: "Bearer not-a-token" },
            payload: { state: "done" },
          })
        ).statusCode,
      ).toBe(401);

      // 凭邀请进来的访客：能进房间，但不能替房主关引导
      const invite = await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: OWNER,
        payload: { expiresInMinutes: 60 },
      });
      const redeemed = await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.json().token, username: "alice" },
      });
      const guest = { authorization: `Bearer ${redeemed.json().token as string}` };
      const guestPut = await app.inject({
        method: "PUT",
        url: "/api/onboarding",
        headers: guest,
        payload: { state: "done" },
      });
      expect(guestPut.statusCode).toBe(403);
      expect(guestPut.json().code).toBe("OWNER_ONLY");
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/api/meta",
            headers: guest,
            remoteAddress: "203.0.113.25",
          })
        ).json(),
      ).not.toHaveProperty("onboarding");
      // 访客试过之后，房主这边还是 pending
      expect(
        (await app.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().onboarding,
      ).toBe("pending");
    } finally {
      await app.close();
    }
  });

  it("只收 state: done；别的值 400，不会记上", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    try {
      for (const payload of [{ state: "pending" }, {}, { state: true }]) {
        const response = await app.inject({
          method: "PUT",
          url: "/api/onboarding",
          headers: OWNER,
          payload,
        });
        expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect(
        (await app.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().onboarding,
      ).toBe("pending");
    } finally {
      await app.close();
    }
  });

  it("已经在用的 Hive（库里早就有 Agent）：房主没点过跳过，也不该再弹", async () => {
    const databasePath = path.join(tempDir(), "hive.sqlite");
    const seed = new HiveDatabase(databasePath);
    seed.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    seed.upsertParticipant({ roomId: "general", username: "Claude", type: "agent" });
    seed.close();

    const app = await buildApp({
      databasePath,
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    try {
      expect(
        (await app.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().onboarding,
      ).toBe("done");
    } finally {
      await app.close();
    }
    // 没写标志，只是按「已经在用」推出来的：不在库里多记一笔
    const check = new HiveDatabase(databasePath);
    expect(check.getSetting("onboarding")).toBeUndefined();
    check.close();
  });
});
