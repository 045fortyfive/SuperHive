import { describe, expect, it } from "vitest";
import {
  clientEventSchema,
  serverEventSchema,
  updateRemoteAgentSettingsRequestSchema,
} from "./index.js";

/** hive join 接进来的 Agent 在网页上改模型：新旧 Bridge、新旧 Server 互通 */
describe("remote agent settings wire compatibility", () => {
  const join = {
    type: "participant.join",
    username: "rd-remote",
    participantType: "agent",
    token: "t",
  };

  it("Bridge 声明的能力可选：旧版不带、格式不对时当作没上报，不影响加入", () => {
    const parse = (extra: object) => clientEventSchema.parse({ ...join, ...extra });
    expect(parse({ features: ["settings", "models"] })).toMatchObject({
      features: ["settings", "models"],
    });
    expect(parse({})).not.toHaveProperty("features", expect.anything());
    expect((parse({ features: "settings" }) as { features?: unknown }).features).toBeUndefined();
  });

  it("Server → Bridge 的设置和列模型请求、Bridge → Server 的回答都认", () => {
    expect(
      serverEventSchema.parse({ type: "agent.settings", model: "claude-opus-5-5", effort: null }),
    ).toEqual({ type: "agent.settings", model: "claude-opus-5-5", effort: null });
    expect(
      serverEventSchema.safeParse({ type: "agent.settings", model: "", effort: null }).success,
    ).toBe(false);
    const requestId = "00000000-0000-4000-8000-000000000001";
    expect(serverEventSchema.parse({ type: "agent.models.request", requestId })).toMatchObject({
      requestId,
    });
    expect(
      clientEventSchema.parse({ type: "agent.models", requestId, list: { models: [] } }),
    ).toMatchObject({ list: { models: [] } });
  });

  it("手动刷新校验成员和请求 ID，只接受白名单额度字段", () => {
    const requestId = "00000000-0000-4000-8000-000000000001";
    const refresh = { type: "quota.refresh", agentId: requestId };
    expect(clientEventSchema.parse(refresh)).toEqual(refresh);
    expect(clientEventSchema.safeParse({ ...refresh, agentId: "other" }).success).toBe(false);
    const query = { type: "agent.quota.refresh", requestId };
    expect(serverEventSchema.parse(query)).toEqual(query);
    const accepted = { type: "agent.quota.accepted", requestId };
    expect(serverEventSchema.parse(accepted)).toEqual(accepted);
    expect(serverEventSchema.safeParse({ ...accepted, requestId: "invalid" }).success).toBe(false);
    expect(clientEventSchema.safeParse(accepted).success).toBe(false);
    const result = { type: "agent.quota.result", requestId };
    expect(clientEventSchema.parse({ ...result, error: "private" })).toEqual(result);
    const window = { kind: "primary", remaining: 12, at: new Date().toISOString() };
    expect(
      clientEventSchema.parse({ ...result, quota: [{ ...window, account: "secret" }] }),
    ).toEqual({ ...result, quota: [window] });
    expect(clientEventSchema.safeParse({ ...result, quota: [window, window] }).success).toBe(false);
  });

  it("重连只凭请求编号核对额度，旧 Bridge 和旧快照仍可用", () => {
    const requestId = "00000000-0000-4000-8000-000000000001";
    const rejoin = (pendingQuotaRequestId: string) =>
      clientEventSchema.parse({ ...join, pendingQuotaRequestId });
    expect(rejoin(requestId)).toMatchObject({ pendingQuotaRequestId: requestId });
    expect(rejoin("bad")).toEqual(clientEventSchema.parse(join));
    const at = new Date().toISOString();
    const snapshot = {
      type: "room.snapshot",
      self: {
        id: requestId,
        username: join.username,
        roomId: "general",
        type: "agent",
        status: "online",
        joinedAt: at,
        lastSeenAt: at,
      },
      participants: [],
      messages: [],
      latestSeq: 0,
    };
    expect(serverEventSchema.parse(snapshot)).not.toHaveProperty("acceptedQuotaRequestId");
    expect(
      serverEventSchema.parse({ ...snapshot, acceptedQuotaRequestId: requestId }),
    ).toMatchObject({
      acceptedQuotaRequestId: requestId,
    });
    expect(
      serverEventSchema.safeParse({ ...snapshot, acceptedQuotaRequestId: "bad" }).success,
    ).toBe(false);
  });

  it("上报额度必须有百分比或状态，去掉账号等无关字段，拒绝异常、重复窗口", () => {
    const parse = (...quota: unknown[]) =>
      clientEventSchema.safeParse({ type: "agent.quota", quota });
    const at = new Date().toISOString();
    const window = { kind: "primary", at, remaining: 0 };
    expect(parse({ ...window, accountId: "private" }).data).toEqual({
      type: "agent.quota",
      quota: [window],
    });
    expect(parse({ kind: "primary", at, status: "allowed" }).success).toBe(true);
    expect(parse({ kind: "primary", at }).success).toBe(false);
    expect(parse({ ...window, remaining: 101 }).success).toBe(false);
    expect(parse({ ...window, kind: "unknown" }).success).toBe(false);
    expect(parse(window, window).success).toBe(false);
    expect(parse({ ...window, source: "codex" }).success).toBe(true);
    expect(parse({ ...window, source: "private" }).success).toBe(false);
    expect(parse({ ...window, pool: "account" }).success).toBe(false);
    const google = { ...window, pool: "gemini" };
    const partners = { ...window, pool: "claude-gpt" };
    expect(parse(google, partners).success).toBe(true);
    expect(parse(google, google).success).toBe(false);
    expect(parse(window, { ...google, kind: "secondary" }).success).toBe(false);
    expect(parse({ ...google, source: "claude" }).success).toBe(false);
    expect(parse({ ...google, kind: "opus" }).success).toBe(false);
    expect(
      parse({ ...window, source: "codex" }, { ...window, kind: "secondary", source: "claude" })
        .success,
    ).toBe(false);
  });

  it("网页改设置：只带要改的，null 恢复成启动命令里的；什么都不带不行", () => {
    expect(updateRemoteAgentSettingsRequestSchema.parse({ model: " gpt-5 " })).toEqual({
      model: "gpt-5",
    });
    expect(updateRemoteAgentSettingsRequestSchema.parse({ effort: null })).toEqual({
      effort: null,
    });
    expect(updateRemoteAgentSettingsRequestSchema.safeParse({}).success).toBe(false);
    expect(updateRemoteAgentSettingsRequestSchema.safeParse({ effort: "HIGH!" }).success).toBe(
      false,
    );
  });
});
