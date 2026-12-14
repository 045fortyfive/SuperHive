import { describe, expect, it, vi } from "vitest";
import {
  clientDeviceName,
  GUEST_TOKEN_KEY,
  inspectJoin,
  OWNER_TOKEN_KEY,
  parseJoinLink,
  parseStoredValues,
  readStorageScript,
  runJoin,
  STORED_KEYS,
  USERNAME_KEY,
  writeStorageScript,
  type RemoteFetch,
  type RemoteJoinDeps,
} from "./remote-join.js";

const ORIGIN = "http://10.0.0.2:8787";
const INVITE = "hvi_abcdefghijklmnop";
const LINK = `${ORIGIN}/#kx001?invite=${INVITE}`;
const TICKET = "hop_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcd";
const DEVICE_TOKEN = "hod_DeviceTokenAbCdEfGhIjKlMnOpQrStUvWxYz012345";

type Reply = { status: number; body?: unknown } | "down";

/** 假的对方服务器：按「方法 路径」回；记下每次请求 */
function fakeRemote(routes: Record<string, Reply | ((init: RequestInitLike) => Reply)>) {
  const calls: Array<{ method: string; path: string; init: RequestInitLike }> = [];
  const fetch: RemoteFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    calls.push({ method, path: `${parsed.pathname}${parsed.search}`, init });
    const route = routes[`${method} ${parsed.pathname}`];
    const reply = typeof route === "function" ? route(init) : route;
    if (!reply || reply === "down") throw new Error("connect ECONNREFUSED");
    const body = reply.body;
    return {
      status: reply.status,
      json: async () => {
        if (body === undefined) throw new SyntaxError("Unexpected token <");
        return body;
      },
    };
  };
  return { fetch, calls };
}
type RequestInitLike = NonNullable<Parameters<RemoteFetch>[1]>;

function fakeStorage(initial: Record<string, string> | undefined = {}) {
  let data = initial ? { ...initial } : undefined;
  return {
    get data() {
      return data;
    },
    read: vi.fn(async (_origin: string, keys: readonly string[]) =>
      data
        ? Object.fromEntries(keys.flatMap((key) => (key in data! ? [[key, data![key]!]] : [])))
        : undefined,
    ),
    write: vi.fn(async (_origin: string, entries: Record<string, string | null>) => {
      if (!data) return false;
      const next: Record<string, string> = { ...data };
      for (const [key, value] of Object.entries(entries)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      data = next;
      return true;
    }),
    breakWrites() {
      this.write.mockResolvedValue(false);
    },
    unreachable() {
      data = undefined;
    },
  };
}

const validPreview = {
  status: 200,
  body: {
    roomId: "kx001",
    expiresAt: "2026-12-11T08:00:00.000Z",
    state: "valid",
    roomName: "看板",
  },
};
const noAccess = { status: 200, body: { role: "none", reason: "no_invite" } };
const guestAccess = (roomId: string, username = "alice") => ({
  status: 200,
  body: {
    role: "guest",
    kind: "human",
    sessionId: "s1",
    roomId,
    username,
    expiresAt: null,
    allowAgents: false,
    showTrace: true,
  },
});

function deps(
  remote: ReturnType<typeof fakeRemote>,
  storage: ReturnType<typeof fakeStorage>,
  extra: Partial<RemoteJoinDeps> = {},
): RemoteJoinDeps {
  return { fetch: remote.fetch, storage, ...extra };
}

describe("parseJoinLink", () => {
  it("取出地址、房间和邀请；可疑的房间和令牌不要", () => {
    expect(parseJoinLink(` ${LINK} `)).toEqual({
      origin: ORIGIN,
      url: LINK,
      roomId: "kx001",
      invite: INVITE,
    });
    expect(parseJoinLink(`${ORIGIN}/#a b?invite=<x>`)).toEqual({
      origin: ORIGIN,
      url: `${ORIGIN}/#a%20b?invite=%3Cx%3E`,
    });
    expect(parseJoinLink("javascript:alert(1)")).toBeUndefined();
  });

  it("房主登录链接：取出 ?login= 的票（扫码的 hop_、飞书卡片的 hoi_ 载荷.签名）", () => {
    expect(parseJoinLink(`${ORIGIN}/?login=${TICKET}`)).toEqual({
      origin: ORIGIN,
      url: `${ORIGIN}/?login=${TICKET}`,
      login: TICKET,
    });
    expect(parseJoinLink(`${ORIGIN}/?login=hoi_eyJhIjoxfQ.c2lnbmF0dXJl#kx001`)).toMatchObject({
      roomId: "kx001",
      login: "hoi_eyJhIjoxfQ.c2lnbmF0dXJl",
    });
    expect(parseJoinLink(`${ORIGIN}/?login=<x>`)).not.toHaveProperty("login");
  });
});

describe("clientDeviceName", () => {
  it("系统 · SuperHive", () => {
    expect(clientDeviceName("darwin")).toBe("Mac · SuperHive");
    expect(clientDeviceName("win32")).toBe("Windows · SuperHive");
    expect(clientDeviceName("linux")).toBe("Linux · SuperHive");
  });
});

describe("房主登录链接", () => {
  const LOGIN_LINK = `${ORIGIN}/?login=${TICKET}`;
  const ownerLogin = (reply: Reply | ((init: RequestInitLike) => Reply)) =>
    fakeRemote({
      "GET /api/access": guestAccess("kx001", "mac-book"),
      "POST /api/owner-login": reply,
    });

  it("查链接时只说会换成房主、现在是哪个访客，不用票", async () => {
    const remote = ownerLogin({ status: 200, body: { token: DEVICE_TOKEN } });
    const storage = fakeStorage({
      [GUEST_TOKEN_KEY]: "hvs_guest12345",
      [USERNAME_KEY]: "mac-book",
    });
    expect(await inspectJoin(deps(remote, storage), LOGIN_LINK)).toEqual({
      origin: ORIGIN,
      host: "10.0.0.2:8787",
      identity: { kind: "ownerLogin", previous: { username: "mac-book" } },
      lastName: "mac-book",
    });
    expect(remote.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /api/access"]);
    expect(storage.write).not.toHaveBeenCalled();
  });

  it("已经是房主：直接打开，票留着不用", async () => {
    const remote = fakeRemote({
      "GET /api/access": { status: 200, body: { role: "owner", joinToken: "secret-token" } },
    });
    const storage = fakeStorage({ [OWNER_TOKEN_KEY]: DEVICE_TOKEN });
    expect((await inspectJoin(deps(remote, storage), LOGIN_LINK))?.identity).toEqual({
      kind: "owner",
    });
    expect(await runJoin(deps(remote, storage), { url: LOGIN_LINK, username: "rd" })).toEqual({
      status: "joined",
      openUrl: `${ORIGIN}/`,
      identity: { kind: "owner" },
    });
    expect(remote.calls.some((call) => call.path === "/api/owner-login")).toBe(false);
  });

  it("点了以后：票只 POST 给这台服务器，换来的房主设备令牌和名字存进去、访客身份删掉，打开的地址不带票", async () => {
    const remote = ownerLogin({ status: 200, body: { token: DEVICE_TOKEN } });
    const storage = fakeStorage({
      [GUEST_TOKEN_KEY]: "hvs_guest12345",
      [USERNAME_KEY]: "mac-book",
    });
    const changed: string[] = [];
    const result = await runJoin(
      deps(remote, storage, {
        deviceName: "Mac · SuperHive",
        onIdentityChanged: (origin) => changed.push(origin),
      }),
      { url: LOGIN_LINK, username: "rd" },
    );
    expect(result).toEqual({
      status: "joined",
      openUrl: `${ORIGIN}/`,
      identity: { kind: "owner" },
    });
    expect(JSON.stringify(result)).not.toContain(TICKET);
    const login = remote.calls.find((call) => call.path === "/api/owner-login")!;
    expect(login.method).toBe("POST");
    expect(JSON.parse(login.init.body!)).toEqual({ ticket: TICKET, deviceName: "Mac · SuperHive" });
    // 别的请求都不带票
    expect(
      remote.calls
        .filter((call) => call !== login)
        .some((call) => JSON.stringify(call).includes(TICKET)),
    ).toBe(false);
    expect(storage.data).toEqual({ [OWNER_TOKEN_KEY]: DEVICE_TOKEN, [USERNAME_KEY]: "rd" });
    expect(changed).toEqual([ORIGIN]);
  });

  it("名字不能是当访客时的名字（大小写不算），也要合规：都不用票", async () => {
    const remote = ownerLogin({ status: 200, body: { token: DEVICE_TOKEN } });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_guest12345" });
    expect(await runJoin(deps(remote, storage), { url: LOGIN_LINK, username: "Mac-Book" })).toEqual(
      { status: "failed", code: "GUEST_NAME" },
    );
    expect(await runJoin(deps(remote, storage), { url: LOGIN_LINK, username: "a b" })).toEqual({
      status: "failed",
      code: "INVALID_NAME",
    });
    expect(await runJoin(deps(remote, storage), { url: LOGIN_LINK })).toEqual({
      status: "failed",
      code: "INVALID_NAME",
    });
    expect(remote.calls.some((call) => call.path === "/api/owner-login")).toBe(false);
    expect(storage.write).not.toHaveBeenCalled();
  });

  it("票用过了、过期了、试错太多次：照实说，访客身份不动", async () => {
    const storage = fakeStorage({
      [GUEST_TOKEN_KEY]: "hvs_guest12345",
      [USERNAME_KEY]: "mac-book",
    });
    for (const reply of [
      { status: 401, body: { code: "OWNER_LOGIN_INVALID", error: "登录链接无效或已过期" } },
      { status: 429, body: { code: "OWNER_LOGIN_RATE_LIMITED", error: "尝试次数过多" } },
    ]) {
      expect(
        await runJoin(deps(ownerLogin(reply), storage), { url: LOGIN_LINK, username: "rd" }),
      ).toEqual({ status: "failed", code: "LOGIN_INVALID", message: reply.body.error });
    }
    expect(
      await runJoin(deps(ownerLogin({ status: 404, body: { error: "Not Found" } }), storage), {
        url: LOGIN_LINK,
        username: "rd",
      }),
    ).toEqual({ status: "failed", code: "UNSUPPORTED" });
    expect(
      await runJoin(deps(ownerLogin({ status: 200, body: { token: "<bad>" } }), storage), {
        url: LOGIN_LINK,
        username: "rd",
      }),
    ).toEqual({ status: "failed", code: "FAILED" });
    expect(
      await runJoin(deps(ownerLogin("down"), storage), { url: LOGIN_LINK, username: "rd" }),
    ).toEqual({ status: "failed", code: "UNREACHABLE" });
    expect(storage.write).not.toHaveBeenCalled();
    expect(storage.data).toEqual({
      [GUEST_TOKEN_KEY]: "hvs_guest12345",
      [USERNAME_KEY]: "mac-book",
    });
  });

  it("换到了房主设备却存不进对方页面：再试一次，还不行算 STORAGE", async () => {
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_guest12345" });
    storage.breakWrites();
    const changed = vi.fn();
    expect(
      await runJoin(
        deps(ownerLogin({ status: 200, body: { token: DEVICE_TOKEN } }), storage, {
          onIdentityChanged: changed,
        }),
        { url: LOGIN_LINK, username: "rd" },
      ),
    ).toEqual({ status: "failed", code: "STORAGE" });
    expect(storage.write).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
  });

  it("没有访客身份（全新、到期了）也能用登录链接", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "POST /api/owner-login": { status: 200, body: { token: DEVICE_TOKEN } },
    });
    const storage = fakeStorage({});
    expect((await inspectJoin(deps(remote, storage), LOGIN_LINK))?.identity).toEqual({
      kind: "ownerLogin",
    });
    expect(await runJoin(deps(remote, storage), { url: LOGIN_LINK, username: "rd" })).toMatchObject(
      {
        status: "joined",
        identity: { kind: "owner" },
      },
    );
    expect(storage.data).toEqual({ [OWNER_TOKEN_KEY]: DEVICE_TOKEN, [USERNAME_KEY]: "rd" });
  });
});

describe("inspectJoin", () => {
  it("新邀请：从对方服务器查房间、房间名和到期时间，名字用上次在那边用的", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
    });
    const storage = fakeStorage({ [USERNAME_KEY]: "alice" });
    const view = await inspectJoin(deps(remote, storage, { serverName: () => "rd 的 Hive" }), LINK);
    expect(view).toEqual({
      origin: ORIGIN,
      host: "10.0.0.2:8787",
      roomId: "kx001",
      serverName: "rd 的 Hive",
      identity: {
        kind: "invite",
        state: "valid",
        roomId: "kx001",
        roomName: "看板",
        expiresAt: "2026-12-11T08:00:00.000Z",
      },
      lastName: "alice",
    });
    expect(remote.calls.map((call) => call.path)).toEqual([
      "/api/access",
      `/api/invites/preview?token=${INVITE}`,
    ]);
  });

  it("已经是这个房间的访客：用原来的身份，邀请过期也不要紧", async () => {
    const remote = fakeRemote({
      "GET /api/access": guestAccess("kx001"),
      "GET /api/invites/preview": { status: 200, body: { ...validPreview.body, state: "expired" } },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const view = await inspectJoin(deps(remote, storage), LINK);
    expect(view?.identity).toEqual({
      kind: "guest",
      username: "alice",
      roomId: "kx001",
      expiresAt: null,
    });
    expect(view?.lastName).toBe("alice");
    expect(remote.calls[0]?.init.headers).toEqual({ Authorization: "Bearer hvs_existing123" });
  });

  it("是别的房间的访客：照样用邀请加入，并说明之前的身份", async () => {
    const remote = fakeRemote({
      "GET /api/access": guestAccess("other"),
      "GET /api/invites/preview": validPreview,
    });
    const view = await inspectJoin(
      deps(remote, fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" })),
      LINK,
    );
    expect(view?.identity).toMatchObject({
      kind: "invite",
      state: "valid",
      previous: { username: "alice", roomId: "other" },
    });
  });

  it("对方能让一个身份进好几个房间：已经能进链接里的房间就直接进；不能进的说明名字不变会加到原来的身份上", async () => {
    const multi = (rooms: string[]) => ({
      status: 200,
      body: { ...guestAccess("other").body, rooms: rooms.map((roomId) => ({ roomId })) },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const inside = await inspectJoin(
      deps(
        fakeRemote({
          "GET /api/access": multi(["other", "kx001"]),
          "GET /api/invites/preview": validPreview,
        }),
        storage,
      ),
      LINK,
    );
    expect(inside?.identity).toEqual({
      kind: "guest",
      username: "alice",
      roomId: "kx001",
      expiresAt: null,
    });
    const outside = await inspectJoin(
      deps(
        fakeRemote({
          "GET /api/access": multi(["other"]),
          "GET /api/invites/preview": validPreview,
        }),
        storage,
      ),
      LINK,
    );
    expect(outside?.identity).toMatchObject({
      kind: "invite",
      previous: { username: "alice", roomId: "other", multiRoom: true },
    });
    expect(outside?.lastName).toBe("alice");
  });

  it("房主设备、本机 Hive：直接打开；房主凭证不往外给", async () => {
    const remote = fakeRemote({
      "GET /api/access": { status: 200, body: { role: "owner", joinToken: "secret-token" } },
    });
    const storage = fakeStorage({ [OWNER_TOKEN_KEY]: "hod_device1234" });
    const view = await inspectJoin(deps(remote, storage), LINK);
    expect(view?.identity).toEqual({ kind: "owner" });
    expect(JSON.stringify(view)).not.toContain("secret-token");
    expect(remote.calls[0]?.init.headers).toEqual({ Authorization: "Bearer hod_device1234" });

    const local = fakeRemote({});
    expect(
      (await inspectJoin(deps(local, fakeStorage(), { isLocal: () => true }), LINK))?.identity,
    ).toEqual({ kind: "owner" });
    expect(local.calls).toEqual([]);
  });

  it("邀请无效、过期、撤销都照实说", async () => {
    const invalid = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": { status: 404, body: { error: "x", code: "INVITE_INVALID" } },
    });
    expect((await inspectJoin(deps(invalid, fakeStorage()), LINK))?.identity).toEqual({
      kind: "invite",
      state: "invalid",
    });
    const revoked = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": { status: 200, body: { ...validPreview.body, state: "revoked" } },
    });
    expect((await inspectJoin(deps(revoked, fakeStorage()), LINK))?.identity).toMatchObject({
      kind: "invite",
      state: "revoked",
    });
  });

  it("没有邀请：有身份用身份，没有就照旧打开", async () => {
    const remote = fakeRemote({ "GET /api/access": noAccess });
    expect((await inspectJoin(deps(remote, fakeStorage()), `${ORIGIN}/#kx001`))?.identity).toEqual({
      kind: "none",
    });
    expect(remote.calls.map((call) => call.path)).toEqual(["/api/access"]);
  });

  it("连不上、对方是老版本（回的不像 Hive）时不硬来", async () => {
    const down = fakeRemote({ "GET /api/access": "down" });
    expect((await inspectJoin(deps(down, fakeStorage()), LINK))?.identity).toEqual({
      kind: "unknown",
      reason: "unreachable",
    });
    const storage = fakeStorage();
    storage.unreachable();
    expect((await inspectJoin(deps(fakeRemote({}), storage), LINK))?.identity).toEqual({
      kind: "unknown",
      reason: "unreachable",
    });
    // 老版本：没有查邀请的接口，回的是网页
    const legacy = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": { status: 200 },
    });
    expect((await inspectJoin(deps(legacy, fakeStorage()), LINK))?.identity).toEqual({
      kind: "unknown",
      reason: "legacy",
    });
  });

  it("对方给的东西不合格就不用：房间名去掉控制字符，坏的名字不当上次的名字", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": {
        status: 200,
        body: { ...validPreview.body, roomName: "看‮板\n\n  x" },
      },
    });
    const view = await inspectJoin(deps(remote, fakeStorage({ [USERNAME_KEY]: "<script>" })), LINK);
    expect(view?.identity).toMatchObject({ roomName: "看 板 x" });
    expect(view?.lastName).toBeUndefined();
    const badRoom = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": { status: 200, body: { ...validPreview.body, roomId: "../x" } },
    });
    expect((await inspectJoin(deps(badRoom, fakeStorage()), LINK))?.identity).toEqual({
      kind: "unknown",
      reason: "legacy",
    });
  });
});

describe("runJoin", () => {
  it("换邀请、把身份和名字存进对方页面的存储、带 Agent 的拿到接入凭证", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": (init) => {
        expect(JSON.parse(init.body ?? "")).toEqual({ token: INVITE, username: "alice" });
        return { status: 200, body: { token: "hvs_newguest123", ...guestAccess("kx001").body } };
      },
      "POST /api/guest-agents": (init) => {
        expect(init.headers?.Authorization).toBe("Bearer hvs_newguest123");
        expect(JSON.parse(init.body ?? "")).toEqual({ username: "alice-claude", roomId: "kx001" });
        return {
          status: 201,
          body: {
            token: "hvs_agent12345",
            command: "npx superhive join --token hvs_agent12345",
            role: "guest",
            kind: "agent",
            roomId: "kx001",
            username: "alice-claude",
          },
        };
      },
    });
    const storage = fakeStorage();
    const changed = vi.fn();
    const result = await runJoin(deps(remote, storage, { onIdentityChanged: changed }), {
      url: LINK,
      username: " alice ",
      agentName: "alice-claude",
    });
    expect(result).toEqual({
      status: "joined",
      openUrl: `${ORIGIN}/#kx001`,
      identity: { kind: "guest", username: "alice", roomId: "kx001", expiresAt: null },
      agent: { server: ORIGIN, roomId: "kx001", name: "alice-claude", token: "hvs_agent12345" },
    });
    expect(storage.data).toEqual({ [GUEST_TOKEN_KEY]: "hvs_newguest123", [USERNAME_KEY]: "alice" });
    expect(changed).toHaveBeenCalledWith(ORIGIN);
  });

  it("名字被占了、格式不对、邀请过期：不存身份，照实说", async () => {
    const taken = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": {
        status: 409,
        body: { error: "这个名字已经有人用了", code: "USERNAME_TAKEN" },
      },
    });
    const storage = fakeStorage();
    expect(await runJoin(deps(taken, storage), { url: LINK, username: "rd" })).toEqual({
      status: "failed",
      code: "USERNAME_TAKEN",
      message: "这个名字已经有人用了",
    });
    expect(storage.write).not.toHaveBeenCalled();

    expect(await runJoin(deps(taken, storage), { url: LINK, username: "a b" })).toEqual({
      status: "failed",
      code: "INVALID_NAME",
    });
    const expired = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": { status: 200, body: { ...validPreview.body, state: "expired" } },
    });
    expect(await runJoin(deps(expired, storage), { url: LINK, username: "alice" })).toEqual({
      status: "failed",
      code: "INVITE_EXPIRED",
    });
  });

  it("已经是这个房间的访客：不再换邀请，直接带 Agent", async () => {
    const remote = fakeRemote({
      "GET /api/access": guestAccess("kx001"),
      "GET /api/invites/preview": validPreview,
      "POST /api/guest-agents": {
        status: 201,
        body: { token: "hvs_agent12345", roomId: "kx001", username: "bot" },
      },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const changed = vi.fn();
    const result = await runJoin(deps(remote, storage, { onIdentityChanged: changed }), {
      url: LINK,
      agentName: "bot",
    });
    expect(result).toMatchObject({
      status: "joined",
      identity: { username: "alice" },
      agent: { name: "bot", token: "hvs_agent12345" },
    });
    expect(remote.calls.some((call) => call.path === "/api/invites/redeem")).toBe(false);
    expect(storage.write).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("「带入我的 Agent」（房间地址、不带邀请）：用现在的身份给这个房间带 Agent", async () => {
    const remote = fakeRemote({
      "GET /api/access": {
        status: 200,
        body: { ...guestAccess("kx001").body, rooms: [{ roomId: "kx001" }, { roomId: "kx002" }] },
      },
      "POST /api/guest-agents": (init) => {
        const body = JSON.parse(init.body ?? "{}") as { roomId?: string; username?: string };
        return {
          status: 201,
          body: { token: "hvs_agent12345", roomId: body.roomId, username: body.username },
        };
      },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const result = await runJoin(deps(remote, storage), {
      url: `${ORIGIN}/#kx002`,
      agentName: "alice-claude",
      exactRoom: true,
    });
    expect(result).toMatchObject({
      status: "joined",
      openUrl: `${ORIGIN}/#kx002`,
      agent: { server: ORIGIN, roomId: "kx002", name: "alice-claude", token: "hvs_agent12345" },
    });
    expect(storage.write).not.toHaveBeenCalled();
  });

  it("「带入我的 Agent」（exactRoom）：这个身份进不去那个房间时不往他别的房间带", async () => {
    const remote = fakeRemote({
      "GET /api/access": {
        status: 200,
        body: { ...guestAccess("kx001").body, rooms: [{ roomId: "kx001" }] },
      },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const result = await runJoin(deps(remote, storage), {
      url: `${ORIGIN}/#kx002`,
      agentName: "alice-claude",
      exactRoom: true,
    });
    expect(result).toMatchObject({ status: "joined", agentError: { code: "NOT_IN_ROOM" } });
    expect(result).not.toHaveProperty("agent");
    expect(remote.calls.some((call) => call.path === "/api/guest-agents")).toBe(false);
  });

  it("粘贴不带邀请的房间链接（不是 exactRoom）：身份进不去链接里的房间时，人和 Agent 都进身份能进的那个房间，和面板显示的一致", async () => {
    const remote = fakeRemote({
      "GET /api/access": {
        status: 200,
        body: { ...guestAccess("kx001").body, rooms: [{ roomId: "kx001" }] },
      },
      "POST /api/guest-agents": (init) => {
        const body = JSON.parse(init.body ?? "{}") as { roomId?: string; username?: string };
        return {
          status: 201,
          body: { token: "hvs_agent12345", roomId: body.roomId, username: body.username },
        };
      },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const result = await runJoin(deps(remote, storage), {
      url: `${ORIGIN}/#kx002`,
      agentName: "alice-claude",
    });
    expect(result).toMatchObject({
      status: "joined",
      openUrl: `${ORIGIN}/#kx001`,
      agent: { roomId: "kx001", name: "alice-claude" },
    });
    expect(result).not.toHaveProperty("agentError");
  });

  it("对方能让一个身份进好几个房间、名字没改：带上现在的身份兑换，令牌不变就不动对方页面的存储", async () => {
    const access = {
      status: 200,
      body: { ...guestAccess("other").body, rooms: [{ roomId: "other" }] },
    };
    const remote = fakeRemote({
      "GET /api/access": access,
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": (init) => {
        expect(JSON.parse(init.body ?? "")).toEqual({
          token: INVITE,
          username: "Alice",
          currentToken: "hvs_existing123",
        });
        return {
          status: 200,
          body: {
            ...guestAccess("kx001").body,
            token: "hvs_existing123",
            rooms: [{ roomId: "other" }, { roomId: "kx001" }],
          },
        };
      },
      "POST /api/guest-agents": (init) => {
        expect(JSON.parse(init.body ?? "")).toEqual({ username: "bot", roomId: "kx001" });
        return { status: 201, body: { token: "hvs_agent12345", roomId: "kx001", username: "bot" } };
      },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123", [USERNAME_KEY]: "alice" });
    const changed = vi.fn();
    const result = await runJoin(deps(remote, storage, { onIdentityChanged: changed }), {
      url: LINK,
      username: "Alice",
      agentName: "bot",
    });
    expect(result).toMatchObject({
      status: "joined",
      openUrl: `${ORIGIN}/#kx001`,
      identity: { username: "alice", roomId: "kx001" },
      agent: { roomId: "kx001", name: "bot" },
    });
    expect(storage.write).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("对方能让一个身份进好几个房间、但换了名字：不带现在的身份，存新的身份", async () => {
    const remote = fakeRemote({
      "GET /api/access": {
        status: 200,
        body: { ...guestAccess("other").body, rooms: [{ roomId: "other" }] },
      },
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": (init) => {
        expect(JSON.parse(init.body ?? "")).toEqual({ token: INVITE, username: "bob" });
        return {
          status: 200,
          body: { ...guestAccess("kx001", "bob").body, token: "hvs_newguest123" },
        };
      },
    });
    const storage = fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" });
    const changed = vi.fn();
    const result = await runJoin(deps(remote, storage, { onIdentityChanged: changed }), {
      url: LINK,
      username: "bob",
    });
    expect(result).toMatchObject({ status: "joined", identity: { username: "bob" } });
    expect(storage.data).toEqual({ [GUEST_TOKEN_KEY]: "hvs_newguest123", [USERNAME_KEY]: "bob" });
    expect(changed).toHaveBeenCalledWith(ORIGIN);
  });

  it("人加入了、Agent 没带成：人照样算加入，Agent 的错误单独给", async () => {
    const remote = fakeRemote({
      "GET /api/access": guestAccess("kx001"),
      "POST /api/guest-agents": {
        status: 409,
        body: { error: "这个名字已经有人用了", code: "USERNAME_TAKEN" },
      },
    });
    const result = await runJoin(
      deps(remote, fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" })),
      { url: `${ORIGIN}/#kx001`, agentName: "claude" },
    );
    expect(result).toMatchObject({
      status: "joined",
      agentError: { code: "USERNAME_TAKEN" },
    });
    expect(result).not.toHaveProperty("agent");
    // 对方太老、没有这个接口
    const legacy = fakeRemote({ "GET /api/access": guestAccess("kx001") });
    const old = await runJoin(
      deps(
        {
          ...legacy,
          fetch: async (url, init) =>
            url.endsWith("/api/guest-agents")
              ? { status: 404, json: async () => ({}) }
              : legacy.fetch(url, init),
        },
        fakeStorage({ [GUEST_TOKEN_KEY]: "hvs_existing123" }),
      ),
      { url: `${ORIGIN}/#kx001`, agentName: "claude" },
    );
    expect(old).toMatchObject({ status: "joined", agentError: { code: "UNSUPPORTED" } });
  });

  it("存不进对方页面的存储：算失败（不然打开后对方还要再填名字）", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": {
        status: 200,
        body: { token: "hvs_newguest123", ...guestAccess("kx001").body },
      },
    });
    const storage = fakeStorage();
    storage.breakWrites();
    expect(await runJoin(deps(remote, storage), { url: LINK, username: "alice" })).toEqual({
      status: "failed",
      code: "STORAGE",
    });
    // 邀请已经换掉了，先再试一次才算失败
    expect(storage.write).toHaveBeenCalledTimes(2);
  });

  it("存第一次没存进去、再试一次存进去了：照常算加入", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": {
        status: 200,
        body: { token: "hvs_newguest123", ...guestAccess("kx001").body },
      },
    });
    const storage = fakeStorage();
    storage.write.mockResolvedValueOnce(false);
    expect(await runJoin(deps(remote, storage), { url: LINK, username: "alice" })).toMatchObject({
      status: "joined",
      openUrl: `${ORIGIN}/#kx001`,
    });
    expect(storage.data?.[GUEST_TOKEN_KEY]).toBe("hvs_newguest123");
  });

  it("房主：直接打开，不能这样带 Agent", async () => {
    const remote = fakeRemote({
      "GET /api/access": { status: 200, body: { role: "owner", joinToken: "secret-token" } },
    });
    expect(await runJoin(deps(remote, fakeStorage()), { url: LINK, agentName: "bot" })).toEqual({
      status: "joined",
      openUrl: `${ORIGIN}/#kx001`,
      identity: { kind: "owner" },
      agentError: { code: "GUEST_ONLY" },
    });
  });

  it("对方兑换回的东西不合格、连不上：不存；回包不合格不当老版本（邀请已经换掉了）", async () => {
    const remote = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
      "POST /api/invites/redeem": { status: 200, body: { token: "x", role: "guest" } },
    });
    const storage = fakeStorage();
    expect(await runJoin(deps(remote, storage), { url: LINK, username: "alice" })).toEqual({
      status: "failed",
      code: "FAILED",
    });
    const down = fakeRemote({
      "GET /api/access": noAccess,
      "GET /api/invites/preview": validPreview,
    });
    expect(await runJoin(deps(down, storage), { url: LINK, username: "alice" })).toEqual({
      status: "failed",
      code: "UNREACHABLE",
    });
    expect(storage.write).not.toHaveBeenCalled();
  });
});

describe("读写对方存储的脚本", () => {
  /** 在假的 location / localStorage 上跑脚本（真的跑在对方那一页的隔离脚本环境里） */
  function evaluate(script: string, origin: string, store: Map<string, string>) {
    const localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, String(value)),
      removeItem: (key: string) => store.delete(key),
    };
    return new Function("location", "localStorage", `return ${script};`)(
      { origin },
      localStorage,
    ) as unknown;
  }

  it("只在对方的 origin 上读写；键和值原样进出，不拼接原文", () => {
    const store = new Map([[GUEST_TOKEN_KEY, "hvs_old12345"]]);
    expect(evaluate(readStorageScript(ORIGIN, STORED_KEYS), ORIGIN, store)).toEqual({
      [GUEST_TOKEN_KEY]: "hvs_old12345",
    });
    const tricky = { [USERNAME_KEY]: '"); alert(1); ("', [GUEST_TOKEN_KEY]: "hvs_new12345" };
    expect(evaluate(writeStorageScript(ORIGIN, tricky), ORIGIN, store)).toBe(true);
    expect(store.get(USERNAME_KEY)).toBe('"); alert(1); ("');
    expect(store.get(GUEST_TOKEN_KEY)).toBe("hvs_new12345");
    // null：删掉这个键（换成房主设备时删访客身份）
    expect(evaluate(writeStorageScript(ORIGIN, { [GUEST_TOKEN_KEY]: null }), ORIGIN, store)).toBe(
      true,
    );
    expect(store.has(GUEST_TOKEN_KEY)).toBe(false);
    // 跳到了别处、被 CSP sandbox 成了不透明来源：不读不写
    expect(evaluate(readStorageScript(ORIGIN, STORED_KEYS), "null", store)).toBeNull();
    expect(evaluate(writeStorageScript(ORIGIN, { x: "y" }), "http://evil.example", store)).toBe(
      false,
    );
    expect(store.has("x")).toBe(false);
  });

  it("读回来的只要请求的键、字符串、不太长", () => {
    expect(
      parseStoredValues(
        {
          [GUEST_TOKEN_KEY]: "hvs_x",
          other: "y",
          [USERNAME_KEY]: 3,
          [OWNER_TOKEN_KEY]: "x".repeat(5000),
        },
        STORED_KEYS,
      ),
    ).toEqual({ [GUEST_TOKEN_KEY]: "hvs_x" });
    expect(parseStoredValues(null, STORED_KEYS)).toBeUndefined();
    expect(parseStoredValues(["x"], STORED_KEYS)).toBeUndefined();
  });
});
