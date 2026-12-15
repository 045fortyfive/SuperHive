import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { ReleaseNotes } from "./release-notes.js";
import { WhatsNew } from "./whats-new.js";
import type { FetchFn } from "./proxy-fetch.js";

let dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-whats-new-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** 测试里 Server 的版本：源码运行时就是 packages/superhive 的版本 */
const HIVE_VERSION = (
  JSON.parse(
    readFileSync(
      path.resolve(import.meta.dirname, "../../../packages/superhive/package.json"),
      "utf8",
    ),
  ) as { version: string }
).version;

describe("WhatsNew：房主这边出不出「已更新到 x」，按 Hive 记", () => {
  function store(
    database: HiveDatabase,
    version: string | undefined,
    onboarding: "pending" | "done",
  ) {
    return new WhatsNew({ database, version, onboarding: () => onboarding });
  }

  it("第一次用（首次引导还没做完）：启动时记下版本，不出；做完引导以后也不出", () => {
    const database = new HiveDatabase(":memory:");
    expect(store(database, "0.9.8", "pending").pending()).toBeUndefined();
    expect(database.getSetting("whats-new")).toBe("0.9.8");
    // 引导做完、重启：还是这一版，不出
    expect(store(database, "0.9.8", "done").pending()).toBeUndefined();
    // 下次更新才出
    expect(store(database, "0.9.9", "done").pending()).toBe("0.9.9");
    database.close();
  });

  it("版本比看过的新才出；一样的不出，看过就不出了", () => {
    const database = new HiveDatabase(":memory:");
    database.setSetting("whats-new", "0.9.7");
    expect(store(database, "0.9.7", "done").pending()).toBeUndefined();
    const upgraded = store(database, "0.9.8", "done");
    expect(upgraded.pending()).toBe("0.9.8");
    expect(upgraded.markSeen("0.9.8")).toBe(true);
    expect(upgraded.pending()).toBeUndefined();
    // 重启后（别的设备上打开）也不出
    expect(store(database, "0.9.8", "done").pending()).toBeUndefined();
    database.close();
  });

  it("降级不出；在旧版本上看过也不把记下的新版本往回改", () => {
    const database = new HiveDatabase(":memory:");
    database.setSetting("whats-new", "0.9.8");
    const downgraded = store(database, "0.9.7", "done");
    expect(downgraded.pending()).toBeUndefined();
    expect(downgraded.markSeen("0.9.7")).toBe(true);
    expect(database.getSetting("whats-new")).toBe("0.9.8");
    // 再升回 0.9.8：看过了，不出
    expect(store(database, "0.9.8", "done").pending()).toBeUndefined();
    database.close();
  });

  it("没记过、Hive 已经在用（老用户从没有这张卡片的版本升级上来）：出这一版，不记基线", () => {
    const database = new HiveDatabase(":memory:");
    expect(store(database, "0.9.8", "done").pending()).toBe("0.9.8");
    expect(database.getSetting("whats-new")).toBeUndefined();
    database.close();
  });

  it("只认这个 Hive 现在的版本；不知道版本时不出", () => {
    const database = new HiveDatabase(":memory:");
    database.setSetting("whats-new", "0.9.7");
    const whatsNew = store(database, "0.9.8", "done");
    expect(whatsNew.markSeen("0.9.9")).toBe(false);
    expect(whatsNew.markSeen("0.9.7")).toBe(false);
    expect(whatsNew.pending()).toBe("0.9.8");
    expect(store(database, undefined, "done").pending()).toBeUndefined();
    database.close();
  });
});

function release(body: string, status = 200): Response {
  return new Response(JSON.stringify({ tag_name: "v0.9.8", body }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const BODY = [
  "Some intro",
  "- intro bullet that is not part of the section",
  "## 本版改动 / What's changed",
  "- 更新后右下角出「已更新到 x」 / A card after updating shows what's new",
  "- **加粗** 和 [链接](https://example.com) / Bold and links are plain text",
  ...Array.from({ length: 10 }, (_, index) => `- 第 ${index} 条 / Item ${index}`),
  "## Downloads",
  "- not a note",
].join("\n");

describe("ReleaseNotes：某个版本的说明摘要，和桌面端更新弹窗同一套解析", () => {
  it("问的是这个版本的 Release（不是最新版），只取「本版改动」那一节，最多 8 条、纯文本", async () => {
    const fetch = vi.fn<FetchFn>(async () => release(BODY));
    const notes = await new ReleaseNotes({ fetch }).get("0.9.8");
    expect(fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/wangrongding/SuperHive/releases/tags/v0.9.8",
      expect.objectContaining({ headers: expect.objectContaining({ "user-agent": "SuperHive" }) }),
    );
    expect(notes).toHaveLength(8);
    expect(notes?.[0]).toBe(
      "更新后右下角出「已更新到 x」 / A card after updating shows what's new",
    );
    expect(notes?.[1]).toBe("加粗 和 链接 / Bold and links are plain text");
    expect(notes).not.toContain("intro bullet that is not part of the section");
  });

  it("每条最多 160 字，超出的截断加「…」", async () => {
    const long = "长".repeat(400);
    const fetch = vi.fn<FetchFn>(async () => release(`## What's changed\n- ${long}`));
    const [note] = (await new ReleaseNotes({ fetch }).get("0.9.8")) ?? [];
    expect(Array.from(note ?? "")).toHaveLength(160);
    expect(note?.endsWith("…")).toBe(true);
  });

  it("拿不到（被 GitHub 限流、断网）时返回 null，不报错；过 10 分钟再试，之间不重复去撞", async () => {
    let now = 1_000_000;
    const fetch = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(release("", 403))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(release(BODY));
    const notes = new ReleaseNotes({ fetch, now: () => now });
    expect(await notes.get("0.9.8")).toBeNull();
    expect(await notes.get("0.9.8")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 10 * 60_000;
    expect(await notes.get("0.9.8")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    now += 10 * 60_000;
    expect(await notes.get("0.9.8")).toHaveLength(8);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("拿到过以后网络出错，照旧给之前拿到的；同时来的几次请求只问一次", async () => {
    let now = 0;
    const fetch = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(release(BODY))
      .mockRejectedValue(new Error("offline"));
    const notes = new ReleaseNotes({ fetch, now: () => now });
    const [first, second] = await Promise.all([notes.get("0.9.8"), notes.get("0.9.8")]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    now += 7 * 60 * 60_000;
    expect(await notes.get("0.9.8")).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("/api/meta 的 whatsNew、GET / PUT /api/whats-new", () => {
  const OWNER = { authorization: "Bearer test-token" };
  const notes = (fetch: FetchFn) => new ReleaseNotes({ fetch });

  async function withGuest(app: Awaited<ReturnType<typeof buildApp>>) {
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
    return { authorization: `Bearer ${redeemed.json().token as string}` };
  }

  it("Hive 更新了：房主的 meta 带这一版，看过（PUT）以后不再带，重启后也不带", async () => {
    const databasePath = path.join(tempDir(), "hive.sqlite");
    const seeded = new HiveDatabase(databasePath);
    seeded.setSetting("whats-new", "0.0.1");
    seeded.close();
    const build = () =>
      buildApp({
        databasePath,
        token: "test-token",
        staticDir: "/definitely-not-present",
        releaseNotes: false,
      });
    const app = await build();
    const meta = async (headers?: Record<string, string>) =>
      (
        await app.inject({
          method: "GET",
          url: "/api/meta",
          ...(headers ? { headers } : { remoteAddress: "203.0.113.25" }),
        })
      ).json() as { whatsNew?: string; version?: string };
    expect((await meta(OWNER)).whatsNew).toBe(HIVE_VERSION);
    // 只给房主：远程没登录的、访客都没有
    expect(await meta()).not.toHaveProperty("whatsNew");
    const guest = await withGuest(app);
    const guestPut = await app.inject({
      method: "PUT",
      url: "/api/whats-new",
      headers: guest,
      payload: { version: HIVE_VERSION },
    });
    expect(guestPut.statusCode).toBe(403);
    expect((await meta(OWNER)).whatsNew).toBe(HIVE_VERSION);

    // 别的版本不认，也不会记上
    const wrong = await app.inject({
      method: "PUT",
      url: "/api/whats-new",
      headers: OWNER,
      payload: { version: "99.0.0" },
    });
    expect(wrong.json()).toEqual({ ok: false });
    expect((await meta(OWNER)).whatsNew).toBe(HIVE_VERSION);
    expect(
      (await app.inject({ method: "PUT", url: "/api/whats-new", headers: OWNER, payload: {} }))
        .statusCode,
    ).toBe(400);

    const seen = await app.inject({
      method: "PUT",
      url: "/api/whats-new",
      headers: OWNER,
      payload: { version: HIVE_VERSION },
    });
    expect(seen.json()).toEqual({ ok: true });
    expect(await meta(OWNER)).not.toHaveProperty("whatsNew");
    await app.close();

    const again = await build();
    try {
      const value = (
        await again.inject({ method: "GET", url: "/api/meta", headers: OWNER })
      ).json() as { whatsNew?: string };
      expect(value).not.toHaveProperty("whatsNew");
    } finally {
      await again.close();
    }
  });

  it("全新的 Hive（首次引导还在）不出", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      releaseNotes: false,
    });
    try {
      const meta = (await app.inject({ method: "GET", url: "/api/meta", headers: OWNER })).json();
      expect(meta.onboarding).toBe("pending");
      expect(meta).not.toHaveProperty("whatsNew");
    } finally {
      await app.close();
    }
  });

  it("几条改动：房主、访客都拿得到这个 Hive 这一版的；访客问不了别的版本；拿不到时 notes 是 null", async () => {
    const fetch = vi.fn<FetchFn>(async () => release(BODY));
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      releaseNotes: notes(fetch),
    });
    try {
      const owner = await app.inject({ method: "GET", url: "/api/whats-new", headers: OWNER });
      expect(owner.statusCode).toBe(200);
      expect(owner.json()).toMatchObject({
        version: HIVE_VERSION,
        releaseUrl: `https://github.com/wangrongding/SuperHive/releases/tag/v${HIVE_VERSION}`,
      });
      expect(owner.json().notes).toHaveLength(8);

      // 房主问桌面端自己的版本
      const client = await app.inject({
        method: "GET",
        url: "/api/whats-new?version=0.9.8",
        headers: OWNER,
      });
      expect(client.json().version).toBe("0.9.8");
      expect(fetch).toHaveBeenLastCalledWith(
        "https://api.github.com/repos/wangrongding/SuperHive/releases/tags/v0.9.8",
        expect.anything(),
      );
      // 版本号要拼进地址：不是版本号的一律 400
      const bad = await app.inject({
        method: "GET",
        url: `/api/whats-new?version=${encodeURIComponent("1.0.0/../../evil")}`,
        headers: OWNER,
      });
      expect(bad.statusCode).toBe(400);

      // 访客：只给这个 Hive 现在这一版的
      const guest = await withGuest(app);
      const asked = await app.inject({
        method: "GET",
        url: "/api/whats-new?version=0.9.8",
        headers: guest,
      });
      expect(asked.json().version).toBe(HIVE_VERSION);
      // 没有凭证 401
      expect(
        (await app.inject({ method: "GET", url: "/api/whats-new", remoteAddress: "203.0.113.25" }))
          .statusCode,
      ).toBe(401);
    } finally {
      await app.close();
    }

    const offline = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      releaseNotes: notes(async () => {
        throw new Error("offline");
      }),
    });
    try {
      const value = await offline.inject({ method: "GET", url: "/api/whats-new", headers: OWNER });
      expect(value.statusCode).toBe(200);
      expect(value.json().notes).toBeNull();
    } finally {
      await offline.close();
    }
  });
});
