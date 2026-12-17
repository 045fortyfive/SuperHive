import { describe, expect, it } from "vitest";
import { cleanRemoteEvent } from "./events.js";
import { cleanLine, matchRemoteRoute, parseWithLists, type RemoteRoute } from "./whitelist.js";
import { chatMessageSchema, messagesResponseSchema } from "@superhive/protocol";

const ROOM = "general";
const UUID = "6f1c1d3e-1b2a-4c5d-8e9f-0a1b2c3d4e5f";
const base = {
  http: "http://127.0.0.1:8787/remote/6c67d0d5187e",
  ws: "ws://127.0.0.1:8787/remote/6c67d0d5187e/ws",
};

const pathOf = (route: RemoteRoute) =>
  route.kind === "endpoint" ? route.endpoint.path : route.kind;

const message = (extra: Record<string, unknown> = {}) => ({
  id: UUID,
  roomId: ROOM,
  seq: 1,
  senderId: "0b2e7f49-0b0e-4b8e-9a43-9a7b1c1d2e3f",
  senderName: "小明",
  senderType: "human",
  content: "你好",
  mentions: [],
  traceId: "1d0c2b3a-4f5e-4a6b-8c7d-9e0f1a2b3c4d",
  hopCount: 0,
  createdAt: "2026-12-15T08:00:00.000Z",
  ...extra,
});

const summary = {
  id: ROOM,
  name: "general",
  createdAt: "2026-12-15T08:00:00.000Z",
  onlineCount: 1,
  latestSeq: 1,
};
const agentMember = {
  id: "2b2e7f49-0b0e-4b8e-9a43-9a7b1c1d2e3f",
  roomId: ROOM,
  username: "owner-claude",
  type: "agent",
  status: "online",
  joinedAt: "2026-12-15T08:00:00.000Z",
  lastSeenAt: "2026-12-15T08:00:00.000Z",
};
const ownerPaths = { cwd: "/Users/owner/proj", roomWorkspace: "/Users/owner/proj" };

describe("白名单", () => {
  it("第一步读的那几个接口：路径照拼，查询参数校验过再重新拼", () => {
    expect(pathOf(matchRemoteRoute("GET", "/api/meta", {}, undefined))).toBe("/api/meta");
    expect(pathOf(matchRemoteRoute("GET", "/api/access", {}, undefined))).toBe("/api/access");
    expect(
      pathOf(matchRemoteRoute("GET", "/api/rooms", { includeArchived: "true" }, undefined)),
    ).toBe("/api/rooms?includeArchived=true");
    expect(pathOf(matchRemoteRoute("GET", "/api/read-state", {}, undefined))).toBe(
      "/api/read-state",
    );
    expect(pathOf(matchRemoteRoute("PUT", "/api/read-state", {}, { rooms: { general: 3 } }))).toBe(
      "/api/read-state",
    );
    expect(
      pathOf(
        matchRemoteRoute(
          "GET",
          `/api/rooms/${ROOM}/messages`,
          { afterSeq: "5", limit: "50" },
          undefined,
        ),
      ),
    ).toBe(`/api/rooms/${ROOM}/messages?afterSeq=5&limit=50`);
    expect(
      pathOf(
        matchRemoteRoute("GET", `/api/rooms/${ROOM}/messages`, { messageId: UUID }, undefined),
      ),
    ).toBe(`/api/rooms/${ROOM}/messages?messageId=${UUID}`);
    for (const what of ["participants", "invocations", "todos"])
      expect(pathOf(matchRemoteRoute("GET", `/api/rooms/${ROOM}/${what}`, {}, undefined))).toBe(
        `/api/rooms/${ROOM}/${what}`,
      );
    expect(
      pathOf(matchRemoteRoute("GET", `/api/rooms/${ROOM}/whiteboard`, { view: "all" }, undefined)),
    ).toBe(`/api/rooms/${ROOM}/whiteboard?view=all`);
    expect(
      pathOf(
        matchRemoteRoute(
          "GET",
          `/api/rooms/${ROOM}/attachments`,
          { type: "image", limit: "20" },
          undefined,
        ),
      ),
    ).toBe(`/api/rooms/${ROOM}/attachments?type=image&limit=20`);
    expect(matchRemoteRoute("GET", `/api/attachments/${UUID}`, {}, undefined)).toEqual({
      kind: "attachment",
      id: UUID,
    });
  });

  it("不在表里的一律 404：写的、房主的、本机的、拼出来的路径", () => {
    for (const [method, path] of [
      ["POST", "/api/rooms"],
      ["GET", "/api/local/session"],
      ["GET", "/api/rooms/general/invites"],
      ["GET", "/api/rooms/general/im"],
      ["GET", "/api/search"],
      ["GET", "/api/invites/preview"],
      ["PUT", "/api/meta"],
      ["GET", "/api/rooms/general/messages/extra"],
      ["GET", "/api/attachments"],
      ["GET", "/mcp"],
      ["GET", "/api/../api/meta"],
    ] as const)
      expect(matchRemoteRoute(method, path, {}, undefined), `${method} ${path}`).toEqual({
        kind: "not-found",
      });
  });

  it("参数不对 400：数字不是数字、多给参数、同名参数给了两次、房间 ID 不合格、附件 ID 不是 UUID", () => {
    const invalid = { kind: "invalid" };
    expect(
      matchRemoteRoute("GET", "/api/rooms/general/messages", { afterSeq: "abc" }, undefined),
    ).toEqual(invalid);
    expect(
      matchRemoteRoute(
        "GET",
        "/api/rooms/general/messages",
        { afterSeq: "1", beforeSeq: "9" },
        undefined,
      ),
    ).toEqual(invalid);
    expect(
      matchRemoteRoute("GET", "/api/rooms/general/messages", { token: "x" }, undefined),
    ).toEqual(invalid);
    expect(
      matchRemoteRoute("GET", "/api/rooms/general/messages", { limit: ["1", "2"] }, undefined),
    ).toEqual(invalid);
    expect(matchRemoteRoute("GET", "/api/meta", { x: "1" }, undefined)).toEqual(invalid);
    expect(matchRemoteRoute("GET", "/api/rooms/a%20b/messages", {}, undefined)).toEqual(invalid);
    expect(matchRemoteRoute("GET", "/api/rooms/../participants", {}, undefined)).toEqual(invalid);
    expect(matchRemoteRoute("GET", "/api/attachments/not-a-uuid", {}, undefined)).toEqual(invalid);
    expect(matchRemoteRoute("PUT", "/api/read-state", {}, { rooms: { "bad id": 1 } })).toEqual(
      invalid,
    );
  });

  it("PUT /api/read-state 只发校验过的正文，多带的字段不转", () => {
    const route = matchRemoteRoute(
      "PUT",
      "/api/read-state",
      {},
      { rooms: { general: 3 }, token: "x" },
    );
    expect(route.kind === "endpoint" && route.endpoint.body).toEqual({ rooms: { general: 3 } });
  });
});

describe("回包校验", () => {
  const clean = (path: string, body: unknown, query: Record<string, unknown> = {}) => {
    const route = matchRemoteRoute("GET", path, query, undefined);
    if (route.kind !== "endpoint") throw new Error("not an endpoint");
    return route.endpoint.clean(body, base);
  };

  it("/api/meta：地址换成本机转接的，房主才有的字段不给", () => {
    const result = clean("/api/meta", {
      name: "小明的‮Hive",
      roomId: "general",
      httpUrl: "http://10.0.0.2:8787",
      wsUrl: "ws://10.0.0.2:8787/ws",
      mcpUrl: "http://10.0.0.2:8787/mcp",
      joinToken: "peer-join-token",
      agentCommand: "npx superhive join --token peer-join-token",
      onboarding: "done",
      telemetry: true,
      version: "1.0.0",
      federation: { v: 1, features: ["read"] },
    });
    expect(result?.value).toEqual({
      name: "小明的 Hive",
      roomId: "general",
      httpUrl: base.http,
      wsUrl: base.ws,
      mcpUrl: `${base.http}/mcp`,
      version: "1.0.0",
      federation: { v: 1, features: ["read"] },
    });
  });

  it("/api/access 回的是房主（里面有对方的令牌）就不转", () => {
    expect(
      clean("/api/access", { role: "owner", joinToken: "peer-join", ownerToken: "peer-owner" }),
    ).toBeUndefined();
    expect(clean("/api/access", { role: "none", reason: "revoked" })?.value).toEqual({
      role: "none",
      reason: "revoked",
    });
  });

  it("列表里坏的那条丢掉，别的照常；多给的字段丢掉；名字去掉控制字符", () => {
    const result = clean(`/api/rooms/${ROOM}/messages`, {
      messages: [
        message({ senderName: "坏\u0000人​", extra: "丢掉" }),
        { ...message({ id: "not-a-uuid", seq: 2 }) },
        message({
          id: "7f1c1d3e-1b2a-4c5d-8e9f-0a1b2c3d4e5f",
          seq: 3,
          content: "<script>alert(1)</script>",
        }),
      ],
      latestSeq: 3,
      secret: "丢掉",
    });
    expect(result?.dropped).toBe(1);
    const value = result?.value as { messages: Array<Record<string, unknown>>; latestSeq: number };
    expect(value.latestSeq).toBe(3);
    expect(Object.keys(value)).not.toContain("secret");
    expect(value.messages).toHaveLength(2);
    expect(value.messages[0]!.senderName).toBe("坏 人");
    expect(value.messages[0]).not.toHaveProperty("extra");
    // 正文原样是字符串：网页按 Markdown 画、不渲染原始 HTML
    expect(value.messages[1]!.content).toBe("<script>alert(1)</script>");
  });

  it("对方电脑上的路径不给网页：房间列表里的工作区、成员列表里 Agent 的工作目录（mac-book #1782）", () => {
    const rooms = clean("/api/rooms", {
      rooms: [
        {
          ...summary,
          workspace: "/Users/owner/proj",
          branch: "main",
        },
      ],
    });
    const room = (rooms?.value as { rooms: Array<Record<string, unknown>> }).rooms[0]!;
    expect(room).not.toHaveProperty("workspace");
    expect(room.branch).toBe("main");
    const members = clean(`/api/rooms/${ROOM}/participants`, {
      participants: [
        {
          ...agentMember,
          workspace: { cwd: "/Users/owner/proj", roomWorkspace: "/Users/owner/proj" },
        },
      ],
    });
    const member = (members?.value as { participants: Array<Record<string, unknown>> })
      .participants[0]!;
    expect(member).not.toHaveProperty("workspace");
    expect(member.username).toBe("owner-claude");
  });

  it("整个回包不像样的算不像样：不是对象、列表不是数组、缺必填字段", () => {
    expect(clean(`/api/rooms/${ROOM}/messages`, "hello")).toBeUndefined();
    expect(clean(`/api/rooms/${ROOM}/messages`, { messages: "x", latestSeq: 1 })).toBeUndefined();
    expect(clean(`/api/rooms/${ROOM}/messages`, { messages: [] })).toBeUndefined();
    const room = {
      id: "general",
      createdAt: "2026-12-15T08:00:00.000Z",
      onlineCount: 1,
      latestSeq: 3,
    };
    expect(
      clean("/api/rooms", { rooms: [{ ...room, name: "a\nb" }, { id: "bad" }] })?.value,
    ).toEqual({
      rooms: [{ ...room, name: "a b" }],
    });
  });

  it("parseWithLists：没有的列表字段不算错", () => {
    expect(
      parseWithLists(
        messagesResponseSchema,
        { messages: [message()], latestSeq: 1 },
        { messages: chatMessageSchema },
      )?.dropped,
    ).toBe(0);
  });

  it("cleanLine：控制字符、双向覆盖、零宽字符换成空格，按字截断", () => {
    expect(cleanLine("a\u0007b‮c​d", 64)).toBe("a b c d");
    expect(cleanLine("😀".repeat(70), 64)).toBe("😀".repeat(64));
  });
});

describe("对方推来的事件", () => {
  it("只转看房间用得到的；本机才有的、给 Agent 的、不认识的都丢掉", () => {
    for (const event of [
      { type: "nearby.peers", peers: [] },
      { type: "guest-rooms.changed" },
      { type: "incidents.changed", attention: 1 },
      { type: "agent.mentioned", message: message(), latestSeq: 1 },
      { type: "remote.mention" },
      { type: "invocation.trace", roomId: ROOM, invocationId: UUID, steps: [] },
      { type: "totally.new" },
      { nope: true },
      "string",
      null,
    ])
      expect(cleanRemoteEvent(event), JSON.stringify(event)).toBeUndefined();
  });

  it("message.created 校验后清理名字；坏的整条丢掉", () => {
    expect(
      cleanRemoteEvent({ type: "message.created", message: message({ senderName: "x\u0000y" }) })
        ?.event,
    ).toMatchObject({ type: "message.created", message: { senderName: "x y" } });
    expect(cleanRemoteEvent({ type: "message.created", message: { id: 1 } })).toBeUndefined();
  });

  it("快照、上线广播、房间变化里对方电脑上的路径不转（mac-book #1782）", () => {
    const snapshot = cleanRemoteEvent({
      type: "room.snapshot",
      self: { ...agentMember, type: "human", username: "Alice" },
      participants: [{ ...agentMember, workspace: ownerPaths }],
      messages: [],
      latestSeq: 0,
    })?.event as { participants: Array<Record<string, unknown>> };
    expect(snapshot.participants[0]).not.toHaveProperty("workspace");
    const presence = cleanRemoteEvent({
      type: "presence.changed",
      participant: { ...agentMember, workspace: ownerPaths },
    })?.event as { participant: Record<string, unknown> };
    expect(presence.participant).not.toHaveProperty("workspace");
    expect(presence.participant.username).toBe("owner-claude");
    const rooms = cleanRemoteEvent({
      type: "rooms.changed",
      room: { ...summary, workspace: "/Users/owner/proj" },
    })?.event as { room: Record<string, unknown> };
    expect(rooms.room).not.toHaveProperty("workspace");
    expect(rooms.room.name).toBe("general");
  });

  it("mention 的名字和摘要当纯文本", () => {
    expect(
      cleanRemoteEvent({
        type: "mention",
        roomId: ROOM,
        messageId: UUID,
        seq: 1,
        senderName: "a‮b",
        preview: "第一行\n第二行\u0000",
      })?.event,
    ).toMatchObject({ senderName: "a b", preview: "第一行 第二行" });
  });
});
