import { describe, expect, it, vi } from "vitest";
import type { ServiceState } from "./hive-server.js";
import {
  countLocalAgents,
  readServerHealth,
  stopExternalServer,
  takeoverView,
} from "./version-skew.js";

const state = (extra: Partial<ServiceState> = {}): ServiceState => ({
  pid: 4242,
  instanceId: "instance-1",
  healthUrl: "http://127.0.0.1:8787/health",
  publicUrl: "http://127.0.0.1:8787",
  dataDir: "/Users/rd/.superhive",
  logPath: "/Users/rd/.superhive/server.log",
  startedAt: "2026-12-08T15:08:00.000Z",
  startOptions: { host: "0.0.0.0", port: 8787 },
  shutdownToken: "secret",
  ...extra,
});
/** server.json 里没有口令的（老版 hive start 起的） */
function withoutToken(): ServiceState {
  const rest = { ...state() };
  delete rest.shutdownToken;
  return rest;
}

describe("takeoverView", () => {
  const base = {
    dev: false,
    appVersion: "0.9.2",
    serverVersion: "0.9.1",
    preferredPort: 8787,
    handover: true,
    localAgents: 2,
  };

  it("默认配置、能请它退出、Server 更旧：可以换成自带的，Agent 不下线", () => {
    expect(takeoverView({ ...base, state: state() })).toEqual({ ok: true, handover: true });
    // 旧 Server 不支持交接、但没有本机 Agent 在跑：照样能换
    expect(takeoverView({ ...base, state: state(), handover: false, localAgents: 0 })).toEqual({
      ok: true,
      handover: false,
    });
  });

  it("开发版、没有口令、带自定义配置、Server 不旧：不接管", () => {
    expect(takeoverView({ ...base, state: state(), dev: true })).toEqual({
      ok: false,
      reason: "dev",
    });
    expect(takeoverView({ ...base, state: withoutToken() })).toEqual({
      ok: false,
      reason: "no-token",
    });
    expect(takeoverView({ ...base, state: undefined })).toEqual({ ok: false, reason: "no-token" });
    expect(
      takeoverView({
        ...base,
        state: state({ startOptions: { host: "0.0.0.0", port: 9000 } }),
      }),
    ).toEqual({ ok: false, reason: "custom-config" });
    expect(
      takeoverView({
        ...base,
        state: state({
          startOptions: { host: "0.0.0.0", port: 8787, publicUrl: "https://h.example" },
        }),
      }),
    ).toEqual({ ok: false, reason: "custom-config" });
    expect(
      takeoverView({
        ...base,
        state: state({ startOptions: { host: "127.0.0.1", port: 8787, localAgents: false } }),
      }),
    ).toEqual({ ok: false, reason: "custom-config" });
    expect(takeoverView({ ...base, state: state(), serverVersion: "0.9.2" })).toEqual({
      ok: false,
      reason: "server-newer",
    });
    expect(takeoverView({ ...base, state: state(), serverVersion: "0.9.3" })).toEqual({
      ok: false,
      reason: "server-newer",
    });
    // 版本认不出（dev 构建）就不拿它当理由，别的条件说了算
    expect(takeoverView({ ...base, state: state(), serverVersion: "dev" })).toEqual({
      ok: true,
      handover: true,
    });
  });

  it("旧 Server 不支持交接、又有本机 Agent 在跑：换了它们会下线，不接管", () => {
    expect(takeoverView({ ...base, state: state(), handover: false, localAgents: 1 })).toEqual({
      ok: false,
      reason: "no-handover",
    });
    // 查不到有没有 Agent：允许，网页说明 Agent 会重新上线
    expect(
      takeoverView({ ...base, state: state(), handover: false, localAgents: undefined }),
    ).toEqual({ ok: true, handover: false });
  });
});

describe("readServerHealth / countLocalAgents", () => {
  it("只认得出形状对的", () => {
    expect(readServerHealth({ status: "ok", version: "0.9.1", handover: true })).toEqual({
      version: "0.9.1",
      handover: true,
    });
    expect(readServerHealth({ status: "ok" })).toEqual({});
    expect(readServerHealth(undefined)).toEqual({});
    expect(countLocalAgents({ agents: [{ name: "bee" }, { name: "claude" }] })).toBe(2);
    expect(countLocalAgents({ agents: [] })).toBe(0);
    expect(countLocalAgents({})).toBeUndefined();
  });
});

describe("stopExternalServer", () => {
  it("带着口令请它交接退出，等进程没了才返回", async () => {
    const fetcher = vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json({ ok: true, handover: true }),
    );
    let alive = true;
    const result = await stopExternalServer({
      state: state(),
      fetch: fetcher as unknown as typeof fetch,
      alive: () => alive,
      sleep: async () => {
        alive = false;
      },
    });
    expect(result).toEqual({ handedOver: true });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:8787/api/local/shutdown");
    expect((init?.headers as Record<string, string>)["x-hive-shutdown"]).toBe("secret");
    expect(init?.body).toBe(JSON.stringify({ handover: true }));
  });

  it("等不到它退出就报错，不去杀进程", async () => {
    let now = 0;
    await expect(
      stopExternalServer({
        state: withoutToken(),
        fetch: vi.fn() as unknown as typeof fetch,
        alive: () => true,
        timeoutMs: 1_000,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      }),
    ).rejects.toThrow(/did not exit/);
  });
});
