/**
 * 「换成桌面端自带的 Server」的编排（判断能不能换在 version-skew.ts，这里是真去换）：
 * 拿启动锁 → 再核一遍窗口里连的还是数据目录里记的那个 → 请旧 Server 交接退出（本机 Agent 不下线）→
 * 在它原来的端口和监听地址上起自带的。
 *
 * 出错时分两种：旧 Server 还没动（锁被占、换过了、请不动），只把原因报给调用方，接着盯旧的那个；
 * 旧 Server 已经停了，调用方要盖出错画面（重试会起自带的）。
 *
 * 和 Electron、窗口打交道的部分（盖加载画面、换网页、局域网开关）由 main.ts 通过 deps 传进来，这里可以单测。
 */
import { loopbackOrigin, type ServiceState } from "./hive-server.js";
import { DEFAULT_HOST, takeoverView } from "./version-skew.js";
import { LAN_HOST } from "./lan-access.js";
import type { TextKey } from "./texts.js";

/** 带着给人看的原因（TextKey）抛出：调用方按界面语言翻成一句话 */
export class TakeoverError extends Error {
  constructor(
    readonly key: TextKey,
    /** 旧 Server 已经停了 */
    readonly stopped: boolean,
    readonly params: Record<string, string> = {},
  ) {
    super(key);
  }
}

export type TakeoverDeps<Server> = {
  /** 窗口里连的那个（ServerInfo.connected 的 origin / via） */
  connected: { origin: string; via: "state" | "port" | "dev" } | undefined;
  /** 现在不能换：已经是自带的、正在换、正在开机 */
  busy: () => boolean;
  /** 读数据目录里的 server.json */
  readState: () => ServiceState | undefined;
  alive: (pid: number) => boolean;
  appVersion: string;
  preferredPort: number;
  /** 拿启动锁（不等）；被占了返回 undefined */
  acquireLock: () => Promise<{ release(): void } | undefined>;
  /** 请旧 Server 交接退出，等它的进程没了 */
  stopExternal: (state: ServiceState) => Promise<unknown>;
  /** 在这个端口和地址上起自带的 */
  launch: (port: number, host: string) => Promise<Server>;
  /** 开始换：停止盯旧 Server、局域网开关不给改 */
  begin: () => void;
  /** 旧 Server 停了、起新的之前：设置里的「允许局域网访问」跟着旧 Server 实际听的地址改 */
  syncLan: (lanEnabled: boolean) => void;
  /**
   * 结束（成功失败都调）：stopped=旧 Server 已经停了；current=旧 Server 还在时它现在的 server.json
   * （没停、而且还是同一个时才有，调用方接着盯它）
   */
  end: (outcome: { stopped: boolean; still?: ServiceState }) => void;
};

/** 数据目录里记的就是窗口里连的那个，进程也还在：不是的话别关错别的实例 */
export function sameInstance(
  expected: ServiceState,
  origin: string,
  current: ServiceState | undefined,
  alive: (pid: number) => boolean,
): current is ServiceState {
  return Boolean(
    current &&
    current.instanceId === expected.instanceId &&
    loopbackOrigin(current.healthUrl) === origin &&
    alive(current.pid),
  );
}

/** 换成自带的：成功返回新 Server 和它的端口；失败抛 TakeoverError */
export async function takeOver<Server>(
  deps: TakeoverDeps<Server>,
): Promise<{ server: Server; port: number }> {
  const info = deps.connected;
  if (deps.busy() || !info) throw new TakeoverError("takeoverNotConnected", false);
  const state = deps.readState();
  if (!state) throw new TakeoverError("takeoverNotConnected", false);
  // via=port 时 discover 没核对过 state：数据目录里的 server.json 必须就是窗口里连的那个
  if (!sameInstance(state, info.origin, state, deps.alive))
    throw new TakeoverError("takeoverChanged", false);
  // 网页给按钮前问过一次；这里按现在的情况再核一遍不花钱的那几项
  const check = takeoverView({
    state,
    dev: info.via === "dev",
    appVersion: deps.appVersion,
    serverVersion: undefined,
    preferredPort: deps.preferredPort,
    handover: undefined,
    localAgents: undefined,
  });
  if (!check.ok) throw new TakeoverError("takeoverBlocked", false);
  const lock = await deps.acquireLock().catch(() => undefined);
  if (!lock) throw new TakeoverError("takeoverBusy", false);
  let stopped = false;
  deps.begin();
  try {
    if (!sameInstance(state, info.origin, deps.readState(), deps.alive))
      throw new TakeoverError("takeoverChanged", false);
    const host = state.startOptions?.host ?? DEFAULT_HOST;
    const port =
      state.startOptions?.port || Number(new URL(info.origin).port) || deps.preferredPort;
    try {
      await deps.stopExternal(state);
    } catch {
      // 已经请它退出了，只是没等到进程结束
      throw new TakeoverError("takeoverNoExit", false, { pid: String(state.pid) });
    }
    stopped = true;
    // 旧 Server 听的地址照旧（局域网设备不用换地址），设置里的开关跟着改成实际的状态
    deps.syncLan(host === LAN_HOST);
    try {
      const server = await deps.launch(port, host);
      return { server, port };
    } catch (error) {
      throw new TakeoverError("takeoverLaunchFailed", true, {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    lock.release();
    const current = stopped ? undefined : deps.readState();
    deps.end({
      stopped,
      ...(!stopped && sameInstance(state, info.origin, current, deps.alive)
        ? { still: current }
        : {}),
    });
  }
}
