/**
 * join 进程自己维护清单里的那一条（见 remote-joins.ts）：启动时登记、定时心跳、连上 / 断开时更新、
 * 发现停止请求就正常离线退出、退出时标成已停止。由本机 Hive Server 拉起的本机 Agent 不登记。
 */
import {
  HEARTBEAT_MS,
  clearStopRequest,
  readRecord,
  recordRunning,
  remoteJoinId,
  stopRequested,
  updateRecord,
  writeRecord,
  writeToken,
  type RemoteJoinRecord,
  type RemoteJoinStopReason,
} from "./remote-joins.js";

export type TrackerInput = {
  dir: string;
  server: string;
  roomId: string | null;
  name: string;
  runtime: string;
  access: string;
  cwd: string | null;
  model: string | null;
  token: string;
  background: boolean;
  logFile: string | null;
  launch: RemoteJoinRecord["launch"];
  pid?: number;
  now?: () => Date;
};

export class RemoteJoinTracker {
  readonly id: string;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;
  private lastError: string | null = null;
  private stopReason: RemoteJoinStopReason | undefined;
  private readonly pid: number;
  private readonly now: () => Date;

  constructor(private readonly input: TrackerInput) {
    this.id = remoteJoinId(input.server, input.roomId, input.name);
    this.pid = input.pid ?? process.pid;
    this.now = input.now ?? (() => new Date());
  }

  /** 同一个 Agent（同 Server、房间、名字）已经有进程在跑：两个进程抢同一个名字会互相顶掉 */
  runningElsewhere(): RemoteJoinRecord | undefined {
    const existing = readRecord(this.input.dir, this.id);
    return existing && existing.pid !== this.pid && recordRunning(existing) ? existing : undefined;
  }

  /** 登记并开始心跳；发现停止请求时调用 onStopRequested（只调一次） */
  start(onStopRequested: () => void): void {
    const at = this.now().toISOString();
    const previous = readRecord(this.input.dir, this.id);
    clearStopRequest(this.input.dir, this.id);
    writeToken(this.input.dir, this.id, this.input.token);
    writeRecord(this.input.dir, {
      version: 1,
      id: this.id,
      server: this.input.server,
      roomId: this.input.roomId,
      name: this.input.name,
      runtime: this.input.runtime,
      access: this.input.access,
      cwd: this.input.cwd,
      model: this.input.model,
      pid: this.pid,
      background: this.input.background,
      startedAt: at,
      updatedAt: at,
      stoppedAt: null,
      stopReason: null,
      // 前台运行时没有单独的日志文件；保留之前后台运行留下的那份
      logFile: this.input.logFile ?? previous?.logFile ?? null,
      rooms: {},
      launch: this.input.launch,
      lastError: null,
    });
    const heartbeat = setInterval(() => this.patch(() => undefined), HEARTBEAT_MS);
    heartbeat.unref();
    let requested = false;
    const stopWatch = setInterval(() => {
      if (requested || !stopRequested(this.input.dir, this.id)) return;
      requested = true;
      clearStopRequest(this.input.dir, this.id);
      this.noteStopReason("user");
      onStopRequested();
    }, 1_000);
    stopWatch.unref();
    this.timers.push(heartbeat, stopWatch);
  }

  setRoom(roomId: string, connected: boolean): void {
    this.patch((record) => {
      record.rooms[roomId] = connected;
    });
  }

  removeRoom(roomId: string): void {
    this.patch((record) => {
      delete record.rooms[roomId];
    });
  }

  noteError(message: string): void {
    this.lastError = message.slice(0, 500);
  }

  /**
   * 记下为什么要停（以先记的为准）：人停的（停止请求、Ctrl+C）登录后不自动拉起，系统让它退出的（关机时的 SIGTERM）照样拉起。
   * 没记的按退出码算：出错退出记 error，正常退出记 system
   */
  noteStopReason(reason: RemoteJoinStopReason): void {
    this.stopReason ??= reason;
  }

  /** 进程退出时调用（同步写，可在 process.on("exit") 里用） */
  markStopped(failed: boolean): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    try {
      updateRecord(this.input.dir, this.id, (record) => {
        if (record.pid !== this.pid) return;
        record.pid = null;
        record.stoppedAt = this.now().toISOString();
        record.stopReason = this.stopReason ?? (failed ? "error" : "system");
        for (const roomId of Object.keys(record.rooms)) record.rooms[roomId] = false;
        record.lastError = failed ? this.lastError : null;
      });
    } catch {
      /* 退出时写不了就算了，读的一方按心跳判断 */
    }
  }

  private patch(change: (record: RemoteJoinRecord) => void): void {
    if (this.stopped) return;
    try {
      updateRecord(this.input.dir, this.id, (record) => {
        // 记录已经被同一条命令的新进程接管：不再改它
        if (record.pid !== this.pid) return;
        change(record);
        record.updatedAt = this.now().toISOString();
      });
    } catch {
      /* 清单写不进去不影响 Agent 工作 */
    }
  }
}

/**
 * 后台加入、之后 hive agents start 重新上线时拉起自己用的命令（不含 join 那些参数）。
 * 普通 Node 下是 node + execArgv + cli 入口。在桌面端的命令行模式里 execPath 是 Electron 本身、
 * 入口是应用里的 cli.js，照抄会丢掉 --superhive-cli：新进程被当成又打开了一次桌面端，
 * 被单实例锁挡下就退出了（issue #25）。所以用桌面端写进 HIVE_LOCAL_AGENT_CLI 的入口，
 * 和它拉起本机 Agent 用的是同一条。只在 Electron 里认这个变量：npm 版从桌面端的终端、
 * Agent 子进程继承到它时照旧用自己的 node。格式不对就报错，不退回会拉起错程序的默认命令。
 */
export function relaunchCommand(input: {
  electron: boolean;
  desktopCli: string | undefined;
  execPath: string;
  execArgv: readonly string[];
  entry: string | undefined;
}): { command: string; args: string[] } {
  if (!input.electron || !input.desktopCli?.trim()) {
    return { command: input.execPath, args: [...input.execArgv, input.entry ?? ""] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.desktopCli);
  } catch {
    parsed = undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error(
      "HIVE_LOCAL_AGENT_CLI 格式不对：应该是桌面端写的启动命令（非空的字符串 JSON 数组）",
    );
  }
  const [command, ...args] = parsed as string[];
  return { command: command!, args };
}

/** 去掉 --token 和 --background：记下来用于重新上线，token 单独存、经环境变量传 */
export function relaunchArgs(argv: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--background" || arg === "--background=true") continue;
    if (arg === "--token") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--token=")) continue;
    result.push(arg);
  }
  return result;
}

/** 记进 launch.env 的环境变量：找 Agent CLI 用的 PATH 和代理（大小写都算，Windows 上是同一个变量） */
const LAUNCH_ENV_KEYS = new Set(["PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

export function launchEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value && LAUNCH_ENV_KEYS.has(key.toUpperCase())) picked[key] = value;
  }
  return picked;
}
