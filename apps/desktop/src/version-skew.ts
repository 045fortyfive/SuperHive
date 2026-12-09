/**
 * 客户端升级后把 Server 拉齐（#51 的归属规则：每个组件只有一个升级入口，升级完的那个负责把另一个拉齐，
 * 拉不动就把偏差亮出来并给出口）。
 *
 * 桌面端连的是别人起的 Server（npx / hive start）时，客户端升到新版后它不会跟着变。这个文件决定：
 * - 能不能就地换成桌面端自带的 Server：只有 Server 的启动配置是默认的才接管（端口是对外的、没填对外地址、
 *   没关本机 Agent），并且能请它自己退出（server.json 里有口令）。带自定义配置的不替人做主，网页给准确的升级命令。
 * - 接管时请旧 Server 交接退出（POST /api/local/shutdown {handover:true}，同 hive restart）：本机 Agent 不下线，
 *   新 Server 在同一个端口上起来后按进程号接管，正在跑的任务做完。
 */
import type { ServiceState } from "./hive-server.js";
import { compareVersions, isValidVersion } from "./update-check.js";

/** 不能换成自带 Server 的原因；网页按它说清楚为什么、该跑什么命令 */
export type TakeoverBlocker =
  /** 开发版（pnpm dev）的 Server 归 dev supervisor 管 */
  | "dev"
  /** server.json 里没有口令，请不动它 */
  | "no-token"
  /** 带自定义配置（端口不是默认的、监听地址、对外地址、关了本机 Agent）：不替人做主 */
  | "custom-config"
  /** Server 不比客户端旧，没什么要拉齐的 */
  | "server-newer"
  /** Server 是旧版、不支持交接，又有本机 Agent 在跑：换了它们会下线 */
  | "no-handover";

export type TakeoverView =
  | { ok: true; /** 旧 Server 答应交接：本机 Agent 不下线 */ handover: boolean }
  | { ok: false; reason: TakeoverBlocker };

/** hive start 的默认监听地址（service.ts 的 --host 默认值）；桌面端开着局域网时也是它 */
export const DEFAULT_HOST = "0.0.0.0";

/**
 * 连着的 Server 能不能换成桌面端自带的。handover：/health 里的 handover: true（新版 Server 且开着本机 Agent），
 * 没拿到是 undefined；localAgents：/api/local/agents 里的本机 Agent 数，查不到是 undefined
 */
export function takeoverView(options: {
  state: ServiceState | undefined;
  dev: boolean;
  appVersion: string;
  /** /health 或 /api/meta 里的 Server 版本 */
  serverVersion: string | undefined;
  preferredPort: number;
  handover: boolean | undefined;
  localAgents: number | undefined;
}): TakeoverView {
  const { state } = options;
  if (options.dev) return { ok: false, reason: "dev" };
  if (!state?.shutdownToken) return { ok: false, reason: "no-token" };
  const start = state.startOptions;
  const custom =
    (start?.publicUrl !== undefined && start.publicUrl !== "") ||
    (start?.host !== undefined && start.host !== DEFAULT_HOST) ||
    (start?.port !== undefined && start.port !== options.preferredPort) ||
    start?.localAgents === false;
  if (custom) return { ok: false, reason: "custom-config" };
  if (
    isValidVersion(options.serverVersion) &&
    compareVersions(options.serverVersion, options.appVersion) >= 0
  )
    return { ok: false, reason: "server-newer" };
  if (options.handover === false && (options.localAgents ?? 0) > 0)
    return { ok: false, reason: "no-handover" };
  return { ok: true, handover: options.handover === true };
}

/** /health 的返回里挑出桌面端要的两项；形状不对都是 undefined */
export function readServerHealth(body: unknown): { version?: string; handover?: boolean } {
  const value = (body ?? null) as { version?: unknown; handover?: unknown } | null;
  return {
    ...(typeof value?.version === "string" ? { version: value.version } : {}),
    ...(value?.handover === true ? { handover: true } : {}),
  };
}

/** /api/local/agents 的返回里数本机 Agent（在运行的）；形状不对是 undefined */
export function countLocalAgents(body: unknown): number | undefined {
  const agents = (body as { agents?: unknown } | null | undefined)?.agents;
  return Array.isArray(agents) ? agents.length : undefined;
}

type FetchLike = typeof fetch;

/**
 * 请别人起的 Server 交接退出：先带口令请它自己退（让它把本机 Agent 交给下一个 Server，IM 正常断开），
 * 等它的进程没了再返回。不替它杀进程：等不到就报错，留给 hive stop / 人处理
 */
export async function stopExternalServer(options: {
  state: ServiceState;
  fetch?: FetchLike;
  alive: (pid: number) => boolean;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ handedOver: boolean }> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let handedOver = false;
  const token = options.state.shutdownToken;
  if (token) {
    await (options.fetch ?? fetch)(new URL("/api/local/shutdown", options.state.healthUrl), {
      method: "POST",
      headers: { "x-hive-shutdown": token, "content-type": "application/json" },
      body: JSON.stringify({ handover: true }),
      signal: AbortSignal.timeout(3_000),
    })
      .then(async (response) => {
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as { handover?: unknown };
        handedOver = payload.handover === true;
      })
      .catch(() => undefined);
  }
  const deadline = now() + (options.timeoutMs ?? 10_000);
  while (options.alive(options.state.pid)) {
    if (now() >= deadline)
      throw new Error(
        `The Hive Server started by another program (pid ${options.state.pid}) did not exit; nothing was changed.`,
      );
    await sleep(200);
  }
  return { handedOver };
}
