/**
 * 桌面端检查更新、下载更新包走的网络：按底栏「网络代理」的设置（存在 Server 里）走，和本机 Agent 同一个口径。
 *
 * - 设置怎么拿：每次发请求前问 Server 的 `/api/local/launcher/network-proxy`。这个接口只认启动口令
 *   （X-Hive-Shutdown，桌面端自己起的 Server 由桌面端生成；连的是 hive start 起的就从 ~/.superhive/server.json 读），
 *   网页拿不到，所以地址里的账号密码不会经过网页。改了设置不用重启，下一次检查 / 下载就按新的走。
 * - 怎么走：用一个专用的、不落盘的 Electron session，按设置 `setProxy`：
 *   - 跟随系统：Chromium 读系统代理（含 PAC、例外列表）；启动 Hive 的环境里有代理变量时用那个（和 Agent 一致）；
 *   - 手动：fixed_servers，http / https / socks5 / socks4 都行；
 *   - 不用代理：direct。
 *   Server 没起好、老版本 Server 没有这个接口时按跟随系统走（就是以前的行为）。
 * - 代理要账号密码：Chromium 的代理地址里不能带账号密码，要在 login 事件里答；net.fetch 不给接 login 事件，
 *   所以这里用 net.request 自己包一个 fetch。只答代理的、只答一次（答错了不会一直重试）。
 *   SOCKS 代理带账号密码 Chromium 不支持，失败时网页会说清楚。
 * - 日志、交给网页的都只有打码后的地址（账号密码换成 ***）。
 */
import { Readable } from "node:stream";
import type { DownloadResponse } from "./update-download.js";
import type { InstallFailure, ProxyView } from "./update-install.js";

/** Server 给桌面端的代理（明文地址，只在主进程里用） */
export type LauncherProxyPlan = {
  mode: "system" | "manual" | "none";
  /** 实际生效的来源：env=启动 Hive 的环境变量；system=系统代理；manual=手填；none=直连 */
  source: "env" | "system" | "manual" | "none";
  url?: string;
  noProxy?: string;
};

const MODES = ["system", "manual", "none"] as const;
const SOURCES = ["env", "system", "manual", "none"] as const;

export function parseLauncherProxyPlan(input: unknown): LauncherProxyPlan | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = input as Record<string, unknown>;
  if (!MODES.includes(value.mode as never) || !SOURCES.includes(value.source as never))
    return undefined;
  return {
    mode: value.mode as LauncherProxyPlan["mode"],
    source: value.source as LauncherProxyPlan["source"],
    ...(typeof value.url === "string" && value.url ? { url: value.url } : {}),
    ...(typeof value.noProxy === "string" && value.noProxy ? { noProxy: value.noProxy } : {}),
  };
}

/** Electron 的 ProxyConfig 里用到的部分 */
export type SessionProxyConfig = {
  mode: "direct" | "system" | "fixed_servers";
  proxyRules?: string;
  proxyBypassRules?: string;
};

export type ResolvedProxy = {
  config: SessionProxyConfig;
  /** 代理要的账号密码（只在 login 事件里答给代理） */
  auth?: { username: string; password: string };
  view: ProxyView;
};

/** 账号密码换成 ***（和 Server、网页设置里同一个写法） */
export function maskProxyUrl(url: string): string {
  return url.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^@/]*)@/i,
    (_match, scheme: string, auth: string) =>
      auth.includes(":") ? `${scheme}***:***@` : `${scheme}***@`,
  );
}

const CHROMIUM_SCHEMES: Record<string, string> = {
  http: "http",
  https: "https",
  socks: "socks5",
  socks5: "socks5",
  // Chromium 的 socks5 本来就让代理解析域名
  socks5h: "socks5",
  socks4: "socks4",
};

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** NO_PROXY 的写法转成 Chromium 的例外规则（逗号分隔；.example.com、主机名、IP 两边写法一样） */
export function bypassRules(noProxy: string | undefined): string | undefined {
  if (!noProxy) return undefined;
  const rules = noProxy
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item && !item.includes(";"))
    .map((item) => (item === "::1" ? "[::1]" : item));
  return rules.length ? [...new Set(rules)].join(",") : undefined;
}

function fixed(url: string, noProxy: string | undefined, source: "env" | "manual"): ResolvedProxy {
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`);
  } catch {
    // 地址不对（Server 那边已经校验过，不该有）：直连，网页照实说走的是什么
    return { config: { mode: "direct" }, view: { source, url: maskProxyUrl(url) } };
  }
  const scheme = CHROMIUM_SCHEMES[parsed.protocol.replace(/:$/, "").toLowerCase()];
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const masked = maskProxyUrl(url);
  if (!scheme || !parsed.hostname) {
    return { config: { mode: "direct" }, view: { source, url: masked } };
  }
  const bypass = bypassRules(noProxy);
  const config: SessionProxyConfig = {
    mode: "fixed_servers",
    proxyRules: `${scheme}://${parsed.hostname}:${port}`,
    ...(bypass ? { proxyBypassRules: bypass } : {}),
  };
  const username = decode(parsed.username);
  const password = decode(parsed.password);
  if (!username && !password) return { config, view: { source, url: masked } };
  if (scheme.startsWith("socks")) {
    return { config, view: { source, url: masked, socksAuth: true } };
  }
  return { config, auth: { username, password }, view: { source, url: masked } };
}

/** 按 Server 给的代理算出 session 的代理设置；拿不到时跟随系统 */
export function resolveProxy(plan: LauncherProxyPlan | undefined): ResolvedProxy {
  if (!plan) return { config: { mode: "system" }, view: { source: "system" } };
  if (plan.mode === "none") return { config: { mode: "direct" }, view: { source: "none" } };
  if (plan.mode === "manual") {
    // 手动但地址不对，Server 的 Agent 也是直连
    if (plan.source !== "manual" || !plan.url)
      return { config: { mode: "direct" }, view: { source: "none" } };
    return fixed(plan.url, plan.noProxy, "manual");
  }
  // 跟随系统：启动 Hive 的环境里有代理变量时 Agent 用的是它，下载也用它；否则交给 Chromium 读系统设置（含 PAC）
  if (plan.source === "env" && plan.url) return fixed(plan.url, plan.noProxy, "env");
  return { config: { mode: "system" }, view: { source: "system" } };
}

/** 给日志看的一句话（地址已打码） */
export function describeProxy(view: ProxyView): string {
  const where = view.url ? ` ${view.url}` : "";
  switch (view.source) {
    case "none":
      return "direct";
    case "manual":
      return `manual${where}`;
    case "env":
      return `env${where}`;
    default:
      return "system";
  }
}

/** Chromium 的这些错误是连代理出的问题（代理没开、端口不对、拒绝转发、要认证） */
const PROXY_ERROR = /ERR_(PROXY|TUNNEL_CONNECTION_FAILED|SOCKS|MANDATORY_PROXY|PAC_)/i;

export function classifyNetworkError(error: unknown): InstallFailure {
  const message = error instanceof Error ? error.message : String(error);
  return PROXY_ERROR.test(message) ? "proxy" : "network";
}

// ---------- 用 net.request 包的 fetch ----------

export type IncomingLike = Readable & {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
};

export interface ClientRequestLike {
  setHeader(name: string, value: string): void;
  on(event: "response", listener: (response: IncomingLike) => void): unknown;
  on(
    event: "login",
    listener: (
      authInfo: { isProxy: boolean },
      callback: (username?: string, password?: string) => void,
    ) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  end(): void;
  abort(): void;
}

export type RequestFactory = (options: {
  url: string;
  method: "GET";
  redirect: "follow";
}) => ClientRequestLike;

/** 检查更新（要 json）和下载（要 body 流）都用这一个 */
export type NetResponse = DownloadResponse & { json(): Promise<unknown> };

export type NetFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<NetResponse>;

function abortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason as unknown;
  return reason instanceof Error ? reason : new Error("The operation was aborted.");
}

async function readAll(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 发一个 GET；代理要认证时答 auth（只答一次） */
export function requestFetch(
  request: RequestFactory,
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal } = {},
  auth?: { username: string; password: string },
): Promise<NetResponse> {
  const { signal } = init;
  return new Promise<NetResponse>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const req = request({ url, method: "GET", redirect: "follow" });
    for (const [name, value] of Object.entries(init.headers ?? {})) req.setHeader(name, value);
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    signal?.addEventListener(
      "abort",
      () => {
        req.abort();
        fail(abortError(signal));
      },
      { once: true },
    );
    let answered = false;
    req.on("login", (authInfo, callback) => {
      // 只给代理答，并且只答一次：答错了 Chromium 会再问，再答就一直转圈；不答就是 407，按代理问题报
      if (authInfo.isProxy && auth && !answered) {
        answered = true;
        callback(auth.username, auth.password);
      } else {
        callback();
      }
    });
    req.on("response", (response) => {
      if (settled) {
        response.destroy();
        return;
      }
      settled = true;
      const status = response.statusCode;
      const body =
        status === 204 || status === 304
          ? null
          : (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>);
      if (!body) response.resume();
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: {
          get: (name) => {
            const value = response.headers[name.toLowerCase()];
            return (Array.isArray(value) ? value[0] : value) ?? null;
          },
        },
        body,
        json: async () => JSON.parse(await readAll(body)) as unknown,
      });
    });
    req.on("error", fail);
    req.end();
  });
}

// ---------- 按设置走代理的网络 ----------

export type ProxySession = {
  setProxy(config: SessionProxyConfig): Promise<void>;
  closeAllConnections(): Promise<void>;
};

export type UpdateNetwork = {
  /** 先按最新的代理设置好 session，再发请求 */
  fetch: NetFetch;
  /** 最近一次请求走的代理（打码），失败时告诉网页 */
  current(): ProxyView;
};

export function createUpdateNetwork(options: {
  loadPlan: () => Promise<LauncherProxyPlan | undefined>;
  session: ProxySession;
  request: RequestFactory;
  log?: (line: string) => void;
}): UpdateNetwork {
  let applied: string | undefined;
  let current = resolveProxy(undefined);
  let inflight = 0;
  // 同时有检查和下载时一个一个来，免得两次 setProxy 交错
  let queue: Promise<unknown> = Promise.resolve();

  const ready = (): Promise<ResolvedProxy> => {
    const next = queue.then(async () => {
      const plan = await options.loadPlan().catch(() => undefined);
      const resolved = resolveProxy(plan);
      const key = JSON.stringify(resolved.config);
      if (key !== applied) {
        await options.session.setProxy(resolved.config);
        // 换了代理：连接池里按旧代理连着的连接断掉，后面的请求才会走新的；正在下载时不断（会把下载断掉）
        if (applied !== undefined && inflight === 0)
          await options.session.closeAllConnections().catch(() => undefined);
        applied = key;
        options.log?.(`update network: ${describeProxy(resolved.view)}`);
      }
      current = resolved;
      return resolved;
    });
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    fetch: async (url, init) => {
      const proxy = await ready();
      inflight += 1;
      try {
        const response = await requestFetch(options.request, url, init, proxy.auth);
        if (!response.body) {
          inflight -= 1;
          return response;
        }
        // 下载的 body 还在读：读完（或取消）之前不算结束
        const body = trackEnd(response.body, () => (inflight -= 1));
        return { ...response, body, json: async () => JSON.parse(await readAll(body)) as unknown };
      } catch (error) {
        inflight -= 1;
        throw error;
      }
    },
    current: () => current.view,
  };
}

/** 读到头、出错或被取消时调一次 done */
function trackEnd(body: ReadableStream<Uint8Array>, done: () => void): ReadableStream<Uint8Array> {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

// ---------- 从 Server 拿代理设置 ----------

/** 启动 Server 的程序才有的口令（桌面端自己起的，或 hive start 写在 server.json 里的） */
export type LauncherAccess = { origin: string; token: string };

export type LauncherFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export const LAUNCHER_PROXY_PATH = "/api/local/launcher/network-proxy";

/** 问本机 Server 要代理设置；没有口令、Server 没起好、老版本没有这个接口都是 undefined（按跟随系统走） */
export function createLauncherPlanLoader(options: {
  access: () => LauncherAccess | undefined;
  fetch: LauncherFetch;
  timeoutMs?: number;
}): () => Promise<LauncherProxyPlan | undefined> {
  return async () => {
    const access = options.access();
    if (!access) return undefined;
    try {
      const response = await options.fetch(`${access.origin}${LAUNCHER_PROXY_PATH}`, {
        headers: { "x-hive-shutdown": access.token },
        signal: AbortSignal.timeout(options.timeoutMs ?? 3_000),
      });
      if (!response.ok) return undefined;
      return parseLauncherProxyPlan(await response.json());
    } catch {
      return undefined;
    }
  };
}
