import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AccessStore, endedState } from "./access-store.js";

const free = () => false;

describe("访客身份：一个人可以有好几个房间", () => {
  const opened: Database.Database[] = [];
  afterEach(() => {
    for (const db of opened.splice(0)) db.close();
  });

  function open(db = new Database(":memory:")) {
    opened.push(db);
    return { db, store: new AccessStore(db) };
  }

  function invite(store: AccessStore, roomId: string, minutes: number | null = 60) {
    return store.createInvite({
      roomId,
      expiresAt: minutes === null ? null : new Date(Date.now() + minutes * 60_000).toISOString(),
      allowAgents: false,
      showTrace: true,
      showFiles: true,
    }).token;
  }

  it("带着现在的令牌、名字一样就加到同一份身份上，令牌不变", () => {
    const { store } = open();
    const now = Date.now();
    const first = store.redeemInvite(invite(store, "general"), "alice", now, free);
    expect(first.joined).toBe("new");
    const second = store.redeemInvite(invite(store, "design"), "Alice", now, free, first.token);
    expect(second).toMatchObject({ joined: "added", token: first.token });
    // 名字沿用身份上的，不按这次填的大小写
    expect(second.session.username).toBe("alice");
    expect(second.session.identityId).toBe(first.session.identityId);

    const resolved = store.resolveToken(first.token, now)!;
    expect(resolved.identity).toMatchObject({ username: "alice", homeRoomId: "general" });
    expect(resolved.grants.map((grant) => [grant.session.roomId, grant.state])).toEqual([
      ["general", "active"],
      ["design", "active"],
    ]);

    // 本来就能进的房间再兑换一次：什么都不改
    const again = store.redeemInvite(invite(store, "design"), "alice", now, free, first.token);
    expect(again).toMatchObject({ joined: "already", token: first.token });
    expect(again.session.id).toBe(second.session.id);
    expect(store.resolveToken(first.token, now)!.grants).toHaveLength(2);

    // 换了名字就是另一个人：新的身份、新的令牌
    const other = store.redeemInvite(invite(store, "design"), "bob", now, free, first.token);
    expect(other.joined).toBe("new");
    expect(other.token).not.toBe(first.token);
  });

  it("加到身份上的房间名字被占了只这个房间加不进去；一个房间都进不了的身份不再往上加", () => {
    const { store } = open();
    const now = Date.now();
    const first = store.redeemInvite(invite(store, "general"), "alice", now, free);
    expect(() =>
      store.redeemInvite(
        invite(store, "design"),
        "alice",
        now,
        (roomId) => roomId === "design",
        first.token,
      ),
    ).toThrow(expect.objectContaining({ code: "USERNAME_TAKEN" }));
    expect(store.resolveToken(first.token, now)!.grants).toHaveLength(1);

    store.revoke(first.session.id);
    const fresh = store.redeemInvite(invite(store, "design"), "alice", now, free, first.token);
    expect(fresh.joined).toBe("new");
    expect(fresh.token).not.toBe(first.token);
    expect(endedState(store.resolveToken(first.token, now)!)).toBe("revoked");
  });

  it("各房间的期限各管各的；Agent 只跟着带它进来的那个房间", () => {
    const { store } = open();
    const now = Date.now();
    const first = store.redeemInvite(invite(store, "general", 60), "alice", now, free);
    const second = store.redeemInvite(
      invite(store, "design", 180),
      "alice",
      now,
      free,
      first.token,
    );
    const agent = store.createAgentSession(second.session, "alice-bot");
    expect(agent.session.roomId).toBe("design");

    const later = now + 2 * 60 * 60_000;
    const resolved = store.resolveToken(first.token, later)!;
    expect(resolved.grants.map((grant) => grant.state)).toEqual(["expired", "active"]);
    expect(store.resolveToken(agent.token, later)!.grants[0]!.state).toBe("active");

    store.revoke(second.session.id);
    expect(store.resolveToken(agent.token, now)!.grants[0]!.state).toBe("revoked");
    expect(endedState(store.resolveToken(first.token, later)!)).toBe("expired");
  });

  it("房主让访客也进别的房间：只对凭邀请进来、还能进房间的人", () => {
    const { store } = open();
    const now = Date.now();
    const first = store.redeemInvite(invite(store, "general"), "alice", now, free);
    const terms = {
      roomId: "design",
      expiresAt: null,
      allowAgents: true,
      showTrace: false,
      showFiles: true,
    };
    const added = store.addRoom(first.session.id, terms, now, free);
    expect(added).toMatchObject({ roomId: "design", username: "alice", allowAgents: true });
    expect(added.identityId).toBe(first.session.identityId);
    expect(() => store.addRoom(first.session.id, terms, now, free)).toThrow(
      expect.objectContaining({ code: "ALREADY_IN_ROOM" }),
    );
    const agent = store.createAgentSession(first.session, "alice-bot");
    expect(() => store.addRoom(agent.session.id, { ...terms, roomId: "ops" }, now, free)).toThrow(
      expect.objectContaining({ code: "GUEST_NOT_PERSON" }),
    );
    for (const id of store.identitySessionIds(first.session.identityId!)) store.revoke(id);
    expect(() => store.addRoom(first.session.id, { ...terms, roomId: "ops" }, now, free)).toThrow(
      expect.objectContaining({ code: "SESSION_REVOKED" }),
    );
  });

  it("删掉第一次加入的房间，身份照旧能进别的房间；一个都不剩的身份一起删掉", () => {
    const { store } = open();
    const now = Date.now();
    const first = store.redeemInvite(invite(store, "general"), "alice", now, free);
    store.redeemInvite(invite(store, "design"), "alice", now, free, first.token);
    const solo = store.redeemInvite(invite(store, "general"), "bob", now, free);

    // 第一次加入的房间没了：身份改记到剩下最早加入的房间
    expect(store.deleteRoom("general").rehomed).toEqual([
      { username: "alice", from: "general", to: "design" },
    ]);
    const resolved = store.resolveToken(first.token, now)!;
    expect(resolved.grants.map((grant) => grant.session.roomId)).toEqual(["design"]);
    expect(resolved.identity?.homeRoomId).toBe("design");
    expect(store.resolveToken(solo.token, now)).toBeUndefined();
  });

  it("升级前的访客各自成为一份只有一个房间的身份，令牌照旧能用", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE access_sessions (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK(kind IN ('human', 'agent')), username TEXT NOT NULL,
        username_key TEXT NOT NULL, sponsor_id TEXT, invite_id TEXT, expires_at TEXT,
        allow_agents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, revoked_at TEXT
      );
    `);
    const hash = (token: string) => createHash("sha256").update(token).digest("hex");
    const insert = db.prepare(
      `INSERT INTO access_sessions(id, room_id, token_hash, kind, username, username_key,
         sponsor_id, invite_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const at = new Date().toISOString();
    insert.run("guest-1", "general", hash("hvs_guest"), "human", "alice", "alice", null, "i1", at);
    insert.run("agent-1", "general", hash("hvs_agent"), "agent", "bot", "bot", "guest-1", null, at);
    insert.run("im-1", "general", hash("hvs_im"), "human", "feishu", "feishu", null, null, at);
    const { store } = open(db);
    const now = Date.now();

    const guest = store.resolveToken("hvs_guest", now)!;
    expect(guest.identity).toMatchObject({ id: "guest-1", homeRoomId: "general" });
    expect(guest.grants.map((grant) => grant.session.id)).toEqual(["guest-1"]);
    const agent = store.resolveToken("hvs_agent", now)!;
    expect(agent).toMatchObject({ kind: "agent", username: "bot" });
    expect(agent.identity).toBeUndefined();
    // 飞书群里的访客没有身份，只有那一行
    expect(store.resolveToken("hvs_im", now)!.identity).toBeUndefined();

    // 升级前的访客也能把别的房间加到原来的身份上
    const added = store.redeemInvite(invite(store, "design"), "alice", now, free, "hvs_guest");
    expect(added).toMatchObject({ joined: "added", token: "hvs_guest" });
    expect(added.session.identityId).toBe("guest-1");
  });

  it("能不能看工作区文件改成按邀请设：老的邀请和访客会话取所在房间原来的设置，原来看不到的照样看不到", () => {
    const db = new Database(":memory:");
    const hash = (token: string) => createHash("sha256").update(token).digest("hex");
    db.exec(`
      CREATE TABLE rooms (id TEXT PRIMARY KEY, workspace_files_guests INTEGER NOT NULL DEFAULT 0);
      INSERT INTO rooms(id, workspace_files_guests) VALUES ('open', 1), ('closed', 0);
      CREATE TABLE invites (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL, expires_at TEXT, allow_agents INTEGER NOT NULL DEFAULT 0,
        redeemed_at TEXT, redeemed_by TEXT, revoked_at TEXT
      );
      CREATE TABLE access_sessions (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK(kind IN ('human', 'agent')), username TEXT NOT NULL,
        username_key TEXT NOT NULL, sponsor_id TEXT, invite_id TEXT, expires_at TEXT,
        allow_agents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, revoked_at TEXT
      );
    `);
    const at = new Date().toISOString();
    const invite = db.prepare(
      "INSERT INTO invites(id, room_id, token_hash, created_at) VALUES(?, ?, ?, ?)",
    );
    invite.run("i-open", "open", hash("hvi_open"), at);
    invite.run("i-closed", "closed", hash("hvi_closed"), at);
    // 房间已经不在了（库里残留）：按关
    invite.run("i-gone", "gone", hash("hvi_gone"), at);
    const session = db.prepare(
      `INSERT INTO access_sessions(id, room_id, token_hash, kind, username, username_key,
         sponsor_id, invite_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    session.run("s-open", "open", hash("hvs_a"), "human", "alice", "alice", null, "i-open", at);
    session.run("s-bot", "open", hash("hvs_b"), "agent", "bot", "bot", "s-open", null, at);
    session.run(
      "s-closed",
      "closed",
      hash("hvs_c"),
      "human",
      "carol",
      "carol",
      null,
      "i-closed",
      at,
    );
    const { store } = open(db);
    const now = Date.now();

    expect(store.getInvite("i-open")?.showFiles).toBe(true);
    expect(store.getInvite("i-closed")?.showFiles).toBe(false);
    expect(store.getInvite("i-gone")?.showFiles).toBe(false);
    expect(store.resolve(store.getSession("s-open")!, now).showFiles).toBe(true);
    expect(store.resolve(store.getSession("s-bot")!, now).showFiles).toBe(true);
    expect(store.resolve(store.getSession("s-closed")!, now).showFiles).toBe(false);
    // 原来看不到的房间，升级以后再凭老链接进来的人也看不到
    const late = store.redeemInvite("hvi_closed", "dave", now, free);
    expect(late.session.showFiles).toBe(false);
    // 新发的邀请按给的值；再开一次库不会再按房间改一遍
    const fresh = store.createInvite({
      roomId: "closed",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
      showFiles: true,
    });
    const reopened = new AccessStore(db);
    expect(reopened.getInvite(fresh.invite.id)?.showFiles).toBe(true);
    expect(reopened.getInvite("i-closed")?.showFiles).toBe(false);
  });

  it("房主单独改一位访客能不能看工作区文件：他带的 Agent 跟着他；Agent、飞书群访客不能单独改", () => {
    const { store } = open();
    const now = Date.now();
    const alice = store.redeemInvite(invite(store, "general"), "alice", now, free);
    const bot = store.createAgentSession(alice.session, "alice-bot");
    expect(store.resolve(bot.session, now).showFiles).toBe(true);
    expect(store.setShowFiles(alice.session.id, false).showFiles).toBe(false);
    expect(store.resolve(store.getSession(bot.session.id)!, now).showFiles).toBe(false);
    expect(() => store.setShowFiles(bot.session.id, true)).toThrow(
      expect.objectContaining({ code: "GUEST_NOT_PERSON" }),
    );
    const im = store.createExternalSession("general", "feishu-user");
    expect(im.showFiles).toBe(false);
    expect(() => store.setShowFiles(im.id, true)).toThrow(
      expect.objectContaining({ code: "GUEST_NOT_PERSON" }),
    );
    store.revoke(alice.session.id);
    expect(() => store.setShowFiles(alice.session.id, true)).toThrow(
      expect.objectContaining({ code: "SESSION_REVOKED" }),
    );
  });
});
