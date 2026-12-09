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
/** 很老的 hive start 不记启动参数 */
function withoutStartOptions(): ServiceState {
  const rest = { ...state() };
  delete rest.startOptions;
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
    expect(takeoverView({ ...base, state: withoutStartOptions() })).toEqual({
      ok: false,
      reason: "custom-config",
    });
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

  it("终端开着 hive autostart：能接开机自启就照样给换（换的同时改由桌面端负责），接不了就不给", () => {
    expect(takeoverView({ ...base, state: state(), cliAutostart: true, loginItem: true })).toEqual({
      ok: true,
      handover: true,
      cliAutostart: true,
    });
    // 开发版、测试实例登记不了登录项：换了下次登录还是 CLI 起的旧版
    expect(takeoverView({ ...base, state: state(), cliAutostart: true, loginItem: false })).toEqual(
      { ok: false, reason: "cli-autostart" },
    );
    // 终端没开自启：登记不了登录项也不挡（退出桌面端才停，常驻后台照常）
    expect(
      takeoverView({ ...base, state: state(), cliAutostart: false, loginItem: false }),
    ).toEqual({ ok: true, handover: true });
  });

  it("Linux：老版本 hive autostart 的 systemd 服务拉起的，有（或不知道有没有）本机 Agent 在跑：不接管", () => {
    expect(
      takeoverView({ ...base, state: state(), systemdStopsAgents: true, localAgents: 2 }),
    ).toEqual({ ok: false, reason: "systemd" });
    expect(
      takeoverView({ ...base, state: state(), systemdStopsAgents: true, localAgents: undefined }),
    ).toEqual({ ok: false, reason: "systemd" });
    // 没有 Agent 在跑：没什么会被一起结束
    expect(
      takeoverView({ ...base, state: state(), systemdStopsAgents: true, localAgents: 0 }),
    ).toEqual({ ok: true, handover: true });
  });

  it("旧 Server 不支持交接（或不知道支不支持）、又有本机 Agent 在跑：换了它们会下线，不接管", () => {
    expect(takeoverView({ ...base, state: state(), handover: false, localAgents: 1 })).toEqual({
      ok: false,
      reason: "no-handover",
    });
    // /health 没回话、但有 Agent 在跑：拿不准就当不支持
    expect(takeoverView({ ...base, state: state(), handover: undefined, localAgents: 1 })).toEqual({
      ok: false,
      reason: "no-handover",
    });
    // 查不到有没有 Agent：允许，网页说明 Agent 会重新上线
    expect(
      takeoverView({ ...base, state: state(), handover: false, localAgents: undefined }),
    ).toEqual({ ok: true, handover: false });
  });

  it("readServerHealth 的真实输出喂进去：回了 /health 但没有 handover 就是不支持", () => {
    // handover 能力是 0.4.9 才加的：0.4.8 的 /health 只有 status 和 version
    const health = readServerHealth({ status: "ok", version: "0.4.8" });
    expect(health).toEqual({ version: "0.4.8", handover: false });
    expect(
      takeoverView({
        ...base,
        state: state(),
        serverVersion: health.version,
        handover: health.handover,
        localAgents: countLocalAgents({
          agents: [
            { name: "bee", status: "running", pid: 1 },
            { name: "old", status: "stopped", pid: null },
          ],
        }),
      }),
    ).toEqual({ ok: false, reason: "no-handover" });
  });
});

describe("readServerHealth / countLocalAgents", () => {
  it("readServerHealth 回了就说支不支持；countLocalAgents 只数在运行的，形状不对是 undefined", () => {
    expect(readServerHealth({ status: "ok", version: "0.9.1", handover: true })).toEqual({
      version: "0.9.1",
      handover: true,
    });
    expect(readServerHealth({ status: "ok" })).toEqual({ handover: false });
    expect(readServerHealth(undefined)).toEqual({ handover: false });
    expect(
      countLocalAgents({
        agents: [
          { name: "a", status: "starting", pid: 1 },
          { name: "b", status: "running", pid: 2 },
          { name: "c", status: "restarting", pid: 3 },
          { name: "d", status: "stopped", pid: 4 },
          { name: "e", status: "crashed", pid: null },
          { name: "f", status: "running", pid: null },
        ],
      }),
    ).toBe(3);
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

  it("等不到它退出就报错（已经请过它退出了，文案不说「什么都没变」），不去杀进程", async () => {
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
    ).rejects.toThrow(/asked to shut down but did not exit/);
  });
});
