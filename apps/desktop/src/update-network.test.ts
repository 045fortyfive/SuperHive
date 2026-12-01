import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  bypassRules,
  classifyNetworkError,
  createLauncherPlanLoader,
  createUpdateNetwork,
  maskProxyUrl,
  parseLauncherProxyPlan,
  requestFetch,
  resolveProxy,
  type ClientRequestLike,
  type IncomingLike,
  type LauncherProxyPlan,
  type RequestFactory,
} from "./update-network.js";

describe("resolveProxy：底栏「网络代理」三种模式", () => {
  it("拿不到设置（Server 没起好、老版本）时跟随系统", () => {
    expect(resolveProxy(undefined)).toEqual({
      config: { mode: "system" },
      view: { source: "system" },
    });
  });

  it("跟随系统：交给 Chromium 读系统设置；启动 Hive 的环境里有代理变量时用那个", () => {
    expect(resolveProxy({ mode: "system", source: "system" }).config).toEqual({ mode: "system" });
    expect(resolveProxy({ mode: "system", source: "none" }).config).toEqual({ mode: "system" });
    expect(
      resolveProxy({
        mode: "system",
        source: "env",
        url: "http://127.0.0.1:7890",
        noProxy: "localhost,127.0.0.1,::1,.local",
      }),
    ).toEqual({
      config: {
        mode: "fixed_servers",
        proxyRules: "http://127.0.0.1:7890",
        proxyBypassRules: "localhost,127.0.0.1,[::1],.local",
      },
      view: { source: "env", url: "http://127.0.0.1:7890" },
    });
  });

  it("手动：http / https / socks 都转成 Chromium 的写法；账号密码只在 login 里答，界面上打码", () => {
    expect(
      resolveProxy({
        mode: "manual",
        source: "manual",
        url: "http://us%40er:p%3Ass@10.0.0.2:3128",
      }),
    ).toEqual({
      config: { mode: "fixed_servers", proxyRules: "http://10.0.0.2:3128" },
      auth: { username: "us@er", password: "p:ss" },
      view: { source: "manual", url: "http://***:***@10.0.0.2:3128" },
    });
    expect(
      resolveProxy({ mode: "manual", source: "manual", url: "socks5h://127.0.0.1:7891" }).config,
    ).toEqual({ mode: "fixed_servers", proxyRules: "socks5://127.0.0.1:7891" });
    expect(
      resolveProxy({ mode: "manual", source: "manual", url: "socks4://127.0.0.1:1080" }).config,
    ).toEqual({ mode: "fixed_servers", proxyRules: "socks4://127.0.0.1:1080" });
    expect(
      resolveProxy({ mode: "manual", source: "manual", url: "https://proxy.corp:443" }).config,
    ).toEqual({ mode: "fixed_servers", proxyRules: "https://proxy.corp:443" });
  });

  it("SOCKS 代理带账号密码：Chromium 不支持，照样设上但标出来，失败时网页能说清", () => {
    const resolved = resolveProxy({
      mode: "manual",
      source: "manual",
      url: "socks5://u:pw@127.0.0.1:7891",
    });
    expect(resolved.auth).toBeUndefined();
    expect(resolved.view).toEqual({
      source: "manual",
      url: "socks5://***:***@127.0.0.1:7891",
      socksAuth: true,
    });
  });

  it("不用代理：直连；手动但地址不对，和 Agent 一样直连", () => {
    expect(resolveProxy({ mode: "none", source: "none" })).toEqual({
      config: { mode: "direct" },
      view: { source: "none" },
    });
    expect(resolveProxy({ mode: "manual", source: "none" }).config).toEqual({ mode: "direct" });
    expect(resolveProxy({ mode: "manual", source: "manual", url: "ftp://x:21" }).config).toEqual({
      mode: "direct",
    });
  });

  it("打码、例外规则", () => {
    expect(maskProxyUrl("http://a:b@h:1")).toBe("http://***:***@h:1");
    expect(maskProxyUrl("http://token@h:1")).toBe("http://***@h:1");
    expect(maskProxyUrl("http://h:1")).toBe("http://h:1");
    expect(bypassRules(" a.com, .b.com  ::1 ,, c;d ")).toBe("a.com,.b.com,[::1]");
    expect(bypassRules("")).toBeUndefined();
  });
});

describe("parseLauncherProxyPlan / classifyNetworkError", () => {
  it("只认合法的模式和来源", () => {
    expect(parseLauncherProxyPlan({ mode: "manual", source: "manual", url: "http://h:1" })).toEqual(
      {
        mode: "manual",
        source: "manual",
        url: "http://h:1",
      },
    );
    expect(parseLauncherProxyPlan({ mode: "weird", source: "none" })).toBeUndefined();
    expect(parseLauncherProxyPlan(null)).toBeUndefined();
    expect(parseLauncherProxyPlan({ mode: "none", source: "none", url: 1 })).toEqual({
      mode: "none",
      source: "none",
    });
  });

  it("Chromium 连代理的错误码算代理问题", () => {
    for (const code of [
      "net::ERR_PROXY_CONNECTION_FAILED",
      "net::ERR_TUNNEL_CONNECTION_FAILED",
      "net::ERR_SOCKS_CONNECTION_FAILED",
      "net::ERR_PROXY_AUTH_UNSUPPORTED",
      "net::ERR_PAC_SCRIPT_FAILED",
    ]) {
      expect(classifyNetworkError(new Error(code))).toBe("proxy");
    }
    expect(classifyNetworkError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBe("network");
    expect(classifyNetworkError("timeout")).toBe("network");
  });
});

/** 假的 net.request：记下设的头，测试里手动发 response / login / error */
class FakeRequest extends EventEmitter implements ClientRequestLike {
  headers: Record<string, string> = {};
  ended = false;
  aborted = false;
  setHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  end() {
    this.ended = true;
  }
  abort() {
    this.aborted = true;
  }
  respond(status: number, chunks: string[], headers: Record<string, string> = {}) {
    const response = Readable.from(chunks.map((chunk) => Buffer.from(chunk))) as IncomingLike;
    response.statusCode = status;
    response.headers = headers;
    this.emit("response", response);
  }
}

function fakeRequests() {
  const made: FakeRequest[] = [];
  const options: unknown[] = [];
  const request: RequestFactory = (init) => {
    options.push(init);
    const req = new FakeRequest();
    made.push(req);
    return req;
  };
  return { request, made, options };
}

describe("requestFetch：用 net.request 包的 fetch", () => {
  it("带上请求头、跟随跳转；回来的 body 是 Web 流，json() 也能读", async () => {
    const { request, made, options } = fakeRequests();
    const pending = requestFetch(request, "https://api.github.com/x", {
      headers: { Accept: "application/json" },
    });
    expect(options[0]).toEqual({
      url: "https://api.github.com/x",
      method: "GET",
      redirect: "follow",
    });
    expect(made[0]!.headers).toEqual({ Accept: "application/json" });
    expect(made[0]!.ended).toBe(true);
    made[0]!.respond(200, ['{"a":', "1}"], { etag: "W/1" });
    const response = await pending;
    expect(response.ok).toBe(true);
    expect(response.headers.get("ETag")).toBe("W/1");
    expect(await response.json()).toEqual({ a: 1 });
  });

  it("代理要认证时只答一次账号密码；网站要认证、没给账号密码时不答", async () => {
    const { request, made } = fakeRequests();
    void requestFetch(request, "u", {}, { username: "u", password: "p" });
    const answers: unknown[][] = [];
    const answer = (...args: unknown[]) => answers.push(args);
    made[0]!.emit("login", { isProxy: true }, answer);
    made[0]!.emit("login", { isProxy: true }, answer);
    made[0]!.emit("login", { isProxy: false }, answer);
    expect(answers).toEqual([["u", "p"], [], []]);

    void requestFetch(request, "u");
    const none: unknown[][] = [];
    made[1]!.emit("login", { isProxy: true }, (...args: unknown[]) => none.push(args));
    expect(none).toEqual([[]]);
  });

  it("取消：请求停下来，马上返回；出错照实抛出", async () => {
    const { request, made } = fakeRequests();
    const controller = new AbortController();
    const pending = requestFetch(request, "u", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(made[0]!.aborted).toBe(true);

    const failing = requestFetch(request, "u");
    made[1]!.emit("error", new Error("net::ERR_PROXY_CONNECTION_FAILED"));
    await expect(failing).rejects.toThrow("ERR_PROXY_CONNECTION_FAILED");

    const already = new AbortController();
    already.abort();
    await expect(requestFetch(request, "u", { signal: already.signal })).rejects.toThrow();
    expect(made).toHaveLength(2);
  });
});

describe("createUpdateNetwork：每次请求前按最新设置设好 session", () => {
  function setup(plans: Array<LauncherProxyPlan | undefined>) {
    const { request, made } = fakeRequests();
    const session = {
      setProxy: vi.fn(async () => undefined),
      closeAllConnections: vi.fn(async () => undefined),
    };
    const log = vi.fn();
    let index = 0;
    const network = createUpdateNetwork({
      loadPlan: async () => plans[Math.min(index++, plans.length - 1)],
      session,
      request,
      log,
    });
    return { network, session, made, log };
  }

  async function get(network: ReturnType<typeof setup>["network"], made: FakeRequest[]) {
    const before = made.length;
    const pending = network.fetch("https://github.com/x");
    await vi.waitFor(() => expect(made).toHaveLength(before + 1));
    made.at(-1)!.respond(200, ["ok"]);
    const response = await pending;
    await response.json().catch(() => undefined);
    return response;
  }

  it("设置变了才重设代理、断开旧连接；日志里地址打码", async () => {
    const manual = {
      mode: "manual",
      source: "manual",
      url: "http://u:secret@127.0.0.1:7890",
    } as const;
    const { network, session, made, log } = setup([
      undefined,
      manual,
      manual,
      { mode: "none", source: "none" },
    ]);
    await get(network, made);
    expect(session.setProxy).toHaveBeenLastCalledWith({ mode: "system" });
    expect(session.closeAllConnections).not.toHaveBeenCalled();
    expect(network.current()).toEqual({ source: "system" });

    await get(network, made);
    expect(session.setProxy).toHaveBeenLastCalledWith({
      mode: "fixed_servers",
      proxyRules: "http://127.0.0.1:7890",
    });
    expect(session.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(network.current()).toEqual({ source: "manual", url: "http://***:***@127.0.0.1:7890" });

    await get(network, made);
    expect(session.setProxy).toHaveBeenCalledTimes(2);

    await get(network, made);
    expect(session.setProxy).toHaveBeenLastCalledWith({ mode: "direct" });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      "update network: system",
      "update network: manual http://***:***@127.0.0.1:7890",
      "update network: direct",
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
  });

  it("正在下载时设置变了：只重设代理，不断开连接（会把下载断掉）", async () => {
    const { network, session, made } = setup([
      { mode: "none", source: "none" },
      { mode: "system", source: "system" },
    ]);
    const download = network.fetch("https://github.com/big");
    await vi.waitFor(() => expect(made).toHaveLength(1));
    made[0]!.respond(200, ["a", "b"]);
    const response = await download;
    // body 还没读完，又来了一次检查
    await get(network, made);
    expect(session.setProxy).toHaveBeenCalledTimes(2);
    expect(session.closeAllConnections).not.toHaveBeenCalled();
    await response.json().catch(() => undefined);
  });

  it("代理要账号密码时把它交给请求", async () => {
    const { network, made } = setup([
      { mode: "manual", source: "manual", url: "http://u:p@127.0.0.1:3128" },
    ]);
    void network.fetch("https://github.com/x");
    await vi.waitFor(() => expect(made).toHaveLength(1));
    const answers: unknown[][] = [];
    made[0]!.emit("login", { isProxy: true }, (...args: unknown[]) => answers.push(args));
    expect(answers).toEqual([["u", "p"]]);
  });
});

describe("createLauncherPlanLoader", () => {
  it("带启动口令问本机 Server；没有口令、请求失败都按跟随系统（undefined）", async () => {
    const fetch = vi.fn(async (): Promise<{ ok: boolean; json(): Promise<unknown> }> => ({
      ok: true,
      json: async () => ({ mode: "none", source: "none" }),
    }));
    let access: { origin: string; token: string } | undefined = {
      origin: "http://127.0.0.1:8787",
      token: "launch",
    };
    const load = createLauncherPlanLoader({ access: () => access, fetch });
    expect(await load()).toEqual({ mode: "none", source: "none" });
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:8787/api/local/launcher/network-proxy",
      expect.objectContaining({ headers: { "x-hive-shutdown": "launch" } }),
    );
    fetch.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    expect(await load()).toBeUndefined();
    fetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    expect(await load()).toBeUndefined();
    access = undefined;
    expect(await load()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
