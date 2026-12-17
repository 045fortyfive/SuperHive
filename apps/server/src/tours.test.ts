import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { Tours } from "./tours.js";

let dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-tours-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("Tours：界面导览看没看过按 Hive 记", () => {
  it("全新的 Hive 一段都没看过；记一段只多这一段，重复记没关系", () => {
    const database = new HiveDatabase(":memory:");
    const tours = new Tours(database);
    expect(tours.seen()).toEqual([]);
    expect(tours.markSeen("main")).toEqual(["main"]);
    expect(tours.markSeen("main")).toEqual(["main"]);
    expect(tours.markSeen("invite")).toEqual(["main", "invite"]);
    expect(new Tours(database).seen()).toEqual(["main", "invite"]);
    database.close();
  });

  it("老用户（已经接过 Agent）升级上来也算没看过：界面导览是新加的", () => {
    const database = new HiveDatabase(":memory:");
    database.upsertParticipant({ roomId: "general", username: "Claude", type: "agent" });
    expect(new Tours(database).seen()).toEqual([]);
    database.close();
  });

  it("库里的值坏了当作都没看过，认不了的编号丢掉", () => {
    const database = new HiveDatabase(":memory:");
    database.setSetting("tours-seen", "not json");
    expect(new Tours(database).seen()).toEqual([]);
    database.setSetting("tours-seen", JSON.stringify({ main: true }));
    expect(new Tours(database).seen()).toEqual([]);
    database.setSetting("tours-seen", JSON.stringify(["main", "Bad Id", 3]));
    expect(new Tours(database).seen()).toEqual(["main"]);
    database.close();
  });
});

describe("/api/meta 的 toursSeen 和 PUT /api/tours", () => {
  const OWNER = { authorization: "Bearer test-token" };

  it("房主：新 Hive 是空的，看过以后记上，重启后还在", async () => {
    const databasePath = path.join(tempDir(), "hive.sqlite");
    const build = () =>
      buildApp({ databasePath, token: "test-token", staticDir: "/definitely-not-present" });

    const app = await build();
    const meta = () => app.inject({ method: "GET", url: "/api/meta", headers: OWNER });
    expect((await meta()).json().toursSeen).toEqual([]);

    const put = () =>
      app.inject({ method: "PUT", url: "/api/tours", headers: OWNER, payload: { tour: "main" } });
    const first = await put();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ toursSeen: ["main"] });
    expect((await meta()).json().toursSeen).toEqual(["main"]);
    // 重复发没关系
    expect((await put()).json()).toEqual({ toursSeen: ["main"] });
    await app.close();

    // 重启：记在库里，不是内存里
    const again = await build();
    try {
      expect(
        (await again.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().toursSeen,
      ).toEqual(["main"]);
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
      const visitor = await app.inject({
        method: "GET",
        url: "/api/meta",
        remoteAddress: "203.0.113.25",
      });
      expect(visitor.json()).not.toHaveProperty("toursSeen");

      const anonymous = await app.inject({
        method: "PUT",
        url: "/api/tours",
        remoteAddress: "203.0.113.25",
        payload: { tour: "main" },
      });
      expect(anonymous.statusCode).toBe(401);

      // 凭邀请进来的访客：自己的导览记在自己的设备上，不能替房主记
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
        url: "/api/tours",
        headers: guest,
        payload: { tour: "main" },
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
      ).not.toHaveProperty("toursSeen");
      expect(
        (await app.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().toursSeen,
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("编号只认小写字母、数字和连字符；别的 400，不会记上", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    try {
      for (const payload of [
        {},
        { tour: "" },
        { tour: "Main" },
        { tour: "a".repeat(40) },
        { tour: 1 },
      ]) {
        const response = await app.inject({
          method: "PUT",
          url: "/api/tours",
          headers: OWNER,
          payload,
        });
        expect(response.statusCode).toBe(400);
      }
      expect(
        (await app.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json().toursSeen,
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
