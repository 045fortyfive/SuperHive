/**
 * 电脑重启后把带到别人房间的 Agent 自动连回去。
 *
 * - 登录项：后台运行的 join 进程（hive join --background、hive agents start、网页上的「重新上线」和「带进别人的房间」
 *   都走它）启动时登记一个开机启动项，登录这台电脑后运行一次 hive agents restore。已经登记过、内容没变时什么都不做；
 *   每次后台启动都会按当前这份 superhive 的路径重写，升级后路径变了也跟着更新。
 * - hive agents restore：把清单里后台运行、不是人手动停的（shouldRestore）重新拉起来。开机时网常常还没通，
 *   先等对方 Server 能连上再拉起（join 进程一启动连不上就直接退出了）。
 * - 只给默认清单目录 ~/.superhive/remote-joins 登记（测试、临时环境用别的目录，不碰系统的启动项）；
 *   从仓库源码运行时不登记；hive agents autostart off 关掉后不再登记，on 重新打开。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, uptime } from "node:os";
import path from "node:path";
import {
  autostartFileContent,
  runCommands,
  systemdQuote,
  windowsHiddenRunScript,
  windowsStartupDir,
  xml,
  type AutostartPlan,
} from "./login-items.js";
import {
  normalizeServer,
  processAlive,
  readRecord,
  readRecords,
  remoteJoinsDir,
  restartRemoteJoin,
  shouldRestore,
  waitForOnline,
  type RemoteJoinRecord,
} from "./remote-joins.js";

const LAUNCHD_LABEL = "dev.superhive.remote-joins";
const SYSTEMD_UNIT = "superhive-agents.service";
/** 有它就不登记（hive agents autostart off） */
const OFF_MARKER = "autostart-off";
const LOCK_FILE = "restore.lock";
const LOG_FILE = "restore.log";

export type LoginRestoreInput = {
  platform: NodeJS.Platform;
  home: string;
  /** Windows 的 %APPDATA% */
  appData?: string | undefined;
  /** superhive CLI 的启动命令（不含子命令），后面接 agents restore */
  command: string[];
  /** 写进登录项环境的 PATH：开机时的环境里通常找不到 claude、codex 这些 CLI */
  pathEnv: string;
  logFile: string;
};

/** 生成各平台的登录项；只生成，不碰系统 */
export function loginRestorePlan(input: LoginRestoreInput): AutostartPlan {
  const argv = [...input.command, "agents", "restore"];
  if (input.platform === "darwin") {
    const args = argv.map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
    return {
      file: path.join(input.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${xml(input.home)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(input.pathEnv)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(input.logFile)}</string>
</dict>
</plist>
`,
      // 下次登录时 launchd 自动加载；拉起的 Agent 自成进程组，restore 退出后不会被 launchd 一起结束
      afterWrite: [],
      beforeRemove: [],
    };
  }
  if (input.platform === "win32") {
    return {
      file: path.join(windowsStartupDir(input.home, input.appData), "SuperHive Agents.vbs"),
      content: windowsHiddenRunScript(
        "reconnect agents brought into other Hive rooms at login (remove with: hive agents autostart off)",
        argv,
        input.logFile,
      ),
      encoding: "utf16le",
      afterWrite: [],
      beforeRemove: [],
    };
  }
  return {
    file: path.join(input.home, ".config", "systemd", "user", SYSTEMD_UNIT),
    // restore 拉起 Agent 后就退出：RemainAfterExit + KillMode=process，不然 systemd 会把它拉起的 Agent 一起结束
    content: `[Unit]
Description=SuperHive: reconnect agents brought into other Hive rooms
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h
ExecStart=${argv.map(systemdQuote).join(" ")}
Environment=${systemdQuote(`PATH=${input.pathEnv}`)}
RemainAfterExit=yes
KillMode=process
StandardOutput=append:${input.logFile}
StandardError=append:${input.logFile}

[Install]
WantedBy=default.target
`,
    afterWrite: [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", SYSTEMD_UNIT],
    ],
    beforeRemove: [["systemctl", "--user", "disable", SYSTEMD_UNIT]],
  };
}

export type LoginRestoreEnv = {
  platform?: NodeJS.Platform;
  home?: string;
  appData?: string | undefined;
  pathEnv?: string;
  run?: (commands: string[][]) => void;
};

function planFor(dir: string, command: string[], env: LoginRestoreEnv): AutostartPlan {
  return loginRestorePlan({
    platform: env.platform ?? process.platform,
    home: env.home ?? homedir(),
    appData: env.appData ?? process.env.APPDATA,
    command,
    pathEnv: env.pathEnv ?? process.env.PATH ?? "/usr/bin:/bin",
    logFile: path.join(dir, LOG_FILE),
  });
}

/** 只认默认清单目录：登录项里不带 HIVE_REMOTE_JOINS_DIR，用别的目录（测试、临时环境）的不登记 */
function isDefaultDir(dir: string, home: string): boolean {
  return path.resolve(dir) === remoteJoinsDir({}, home);
}

/** 从仓库源码（tsx 跑 .ts）运行：路径随工作区变，不适合写进登录项 */
function fromSource(command: string[]): boolean {
  return command.some((arg) => /\.ts$/.test(arg));
}

export function loginRestoreOff(dir: string): boolean {
  return existsSync(path.join(dir, OFF_MARKER));
}

export type EnsureResult =
  | { status: "registered" | "unchanged"; file: string }
  | { status: "off" | "skipped" }
  | { status: "failed"; file: string; error: string };

/**
 * 登记登录项（后台 join 进程启动时调用）：已登记且内容一样时不动；关掉了、不是默认目录、从源码运行时不登记。
 * 写不进去只返回失败，不影响 Agent 运行。
 */
export function ensureLoginRestore(
  dir: string,
  command: string[],
  env: LoginRestoreEnv = {},
): EnsureResult {
  if (!isDefaultDir(dir, env.home ?? homedir()) || fromSource(command))
    return { status: "skipped" };
  if (loginRestoreOff(dir)) return { status: "off" };
  const plan = planFor(dir, command, env);
  try {
    const content = autostartFileContent(plan);
    const current = existsSync(plan.file) ? readFileSync(plan.file) : undefined;
    if (current && current.equals(Buffer.from(content))) {
      return { status: "unchanged", file: plan.file };
    }
    mkdirSync(path.dirname(plan.file), { recursive: true });
    writeFileSync(plan.file, content, { mode: 0o644 });
    (env.run ?? runCommands)(plan.afterWrite);
    return { status: "registered", file: plan.file };
  } catch (error) {
    return {
      status: "failed",
      file: plan.file,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 登录项的位置和状态（hive agents autostart status、终端里的说明） */
export function loginRestoreState(
  dir: string,
  command: string[],
  env: LoginRestoreEnv = {},
): { off: boolean; installed: boolean; file: string } {
  const plan = planFor(dir, command, env);
  // 登录项只管默认清单目录：别的目录看到的不是它的
  const own = isDefaultDir(dir, env.home ?? homedir());
  return { off: loginRestoreOff(dir), installed: own && existsSync(plan.file), file: plan.file };
}

/**
 * 后台启动成功后给终端的一句说明（登录项由后台进程自己登记，这时已经写好了）。
 * 关掉了、不是默认目录、从源码运行时不说
 */
export function loginRestoreNote(
  dir: string,
  command: string[],
  env: LoginRestoreEnv = {},
): string | undefined {
  if (!isDefaultDir(dir, env.home ?? homedir()) || fromSource(command)) return undefined;
  const state = loginRestoreState(dir, command, env);
  if (state.off) return undefined;
  if (!state.installed) {
    return "[hive] 没能登记登录项，电脑重启后不会自动重新上线（原因见日志）。";
  }
  const npx = command.some((arg) => arg.split(/[\\/]/).includes("_npx"));
  return [
    "[hive] 电脑重启后会自动重新上线；不需要的话运行 hive agents autostart off。",
    ...(npx
      ? [
          "[hive] 注意：用的是 npx 临时缓存里的 superhive，清理 npm 缓存后就连不回去了，要重新运行一次加入命令。",
        ]
      : []),
  ].join("\n");
}

/** 关掉：删登录项，记下不再登记 */
export function disableLoginRestore(
  dir: string,
  command: string[],
  env: LoginRestoreEnv = {},
): { removed: string | undefined } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, OFF_MARKER), `${new Date().toISOString()}\n`, { mode: 0o600 });
  const plan = planFor(dir, command, env);
  // 别的清单目录（测试、临时环境）只记下关闭，不碰默认目录登记的那个登录项
  if (!isDefaultDir(dir, env.home ?? homedir()) || !existsSync(plan.file)) {
    return { removed: undefined };
  }
  (env.run ?? runCommands)(plan.beforeRemove);
  rmSync(plan.file, { force: true });
  return { removed: plan.file };
}

/** 重新打开：去掉关闭标记并立即登记 */
export function enableLoginRestore(
  dir: string,
  command: string[],
  env: LoginRestoreEnv = {},
): EnsureResult {
  rmSync(path.join(dir, OFF_MARKER), { force: true });
  return ensureLoginRestore(dir, command, env);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 在 base 上盖上记下的环境变量；Windows 上变量名不分大小写，先去掉同名的（Path / PATH） */
export function withLaunchEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (platform === "win32") {
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === key.toUpperCase()) delete env[existing];
      }
    }
    env[key] = value;
  }
  return env;
}

/** 对方 Server 能连上：/health 有回应（5xx 多半是反向代理后面的 Hive 还没起来，不算） */
export async function serverReachable(server: string): Promise<boolean> {
  try {
    const response = await fetch(`${server.replace(/\/+$/, "")}/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}

export type RestoreOptions = {
  dir: string;
  log?: (line: string) => void;
  /** 每个 Server 最多等多久能连上，默认 30 分钟（开机后网可能过一会儿才通） */
  waitMs?: number;
  reachable?: (server: string) => Promise<boolean>;
  restart?: (dir: string, id: string, env: NodeJS.ProcessEnv) => Promise<number>;
  waitOnline?: (dir: string, id: string, pid: number) => Promise<"online" | "exited" | "timeout">;
  isAlive?: (pid: number) => boolean;
  /** 这次开机的时间（毫秒）：心跳在它之前的进程肯定已经不在了，进程号可能已经被别的程序复用 */
  bootTime?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type RestoreResult = {
  restored: string[];
  failed: { name: string; error: string }[];
  /** 已有一个 restore 在跑 */
  busy?: boolean;
};

/** 心跳在这次开机之前的：那个进程肯定已经不在了，不去看进程号 */
const notRunning = () => false;

/** 这次开机后还有心跳、进程也还在：可能只是睡眠后心跳过期了，别再拉起一份 */
function maybeStillRunning(
  record: RemoteJoinRecord,
  bootTime: number,
  isAlive: (pid: number) => boolean,
): boolean {
  if (!record.pid || record.stoppedAt) return false;
  const beat = Date.parse(record.updatedAt);
  return Number.isFinite(beat) && beat > bootTime && isAlive(record.pid);
}

/** 同一时间只跑一个 restore（登录项和手动运行撞在一起时不会把同一个 Agent 拉起两份） */
function acquireLock(dir: string, isAlive: (pid: number) => boolean): number | undefined {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
      if (Number.isInteger(holder) && holder !== process.pid && isAlive(holder)) return holder;
      rmSync(lock, { force: true });
    }
  }
  return undefined;
}

/**
 * 把后台运行、不是人手动停的 Agent 重新拉起来：按 Server 分组，各自等到能连上再逐个拉起，
 * 每个等它连上房间（最多 30 秒）再拉下一个。
 */
export async function restoreRemoteJoins(options: RestoreOptions): Promise<RestoreResult> {
  const { dir } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const isAlive = options.isAlive ?? processAlive;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const reachable = options.reachable ?? serverReachable;
  const restart = options.restart ?? restartRemoteJoin;
  const waitOnline =
    options.waitOnline ??
    ((target: string, id: string, pid: number) => waitForOnline(target, id, pid, 30_000));
  const bootTime = options.bootTime ?? now() - uptime() * 1000;
  const result: RestoreResult = { restored: [], failed: [] };
  /**
   * 登录后该不该拉起这一条。这次开机之前的心跳不算数：快速开机（Windows 的快速启动）后不到一分钟就登录时
   * 心跳还没过期，旧进程号可能已经被别的程序占用，照 shouldRestore 里「心跳没过期、进程号还在」判断会被
   * 当成还在运行、这次就不拉起了。心跳在开机之后的才去看进程号。
   */
  const restorable = (record: RemoteJoinRecord): boolean => {
    const beat = Date.parse(record.updatedAt);
    const thisBoot = Number.isFinite(beat) && beat > bootTime;
    return (
      shouldRestore(record, { isAlive: thisBoot ? isAlive : notRunning }) &&
      !maybeStillRunning(record, bootTime, isAlive)
    );
  };

  const holder = acquireLock(dir, isAlive);
  if (holder) {
    log(`[hive] 已有一个 hive agents restore 在运行（进程 ${holder}），这次不重复拉起。`);
    return { ...result, busy: true };
  }
  try {
    const candidates = readRecords(dir).filter(restorable);
    if (candidates.length === 0) {
      log("[hive] 没有要重新上线的 Agent。");
      return result;
    }
    log(
      `[hive] ${new Date(now()).toISOString()} 重新上线 ${candidates.length} 个 Agent：${candidates.map((record) => record.name).join("、")}`,
    );
    const groups = new Map<string, RemoteJoinRecord[]>();
    for (const record of candidates) {
      const key = normalizeServer(record.server);
      groups.set(key, [...(groups.get(key) ?? []), record]);
    }
    await Promise.all(
      [...groups.values()].map(async (records) => {
        const server = records[0]!.server;
        const deadline = now() + (options.waitMs ?? 30 * 60_000);
        let delay = 2_000;
        let waited = false;
        while (!(await reachable(server))) {
          if (now() >= deadline) {
            for (const record of records) {
              result.failed.push({ name: record.name, error: `连不上 ${server}` });
              log(`[hive] ${record.name}：一直连不上 ${server}，这次没有重新上线。`);
            }
            return;
          }
          if (!waited) log(`[hive] 还连不上 ${server}，等网络通了再拉起。`);
          waited = true;
          await wait(Math.min(delay, Math.max(0, deadline - now())));
          delay = Math.min(delay * 2, 30_000);
        }
        for (const candidate of records) {
          // 等网的这段时间里可能已经被人手动拉起或停掉了
          const record = readRecord(dir, candidate.id);
          if (!record || !restorable(record)) continue;
          try {
            // 补上它当初的 PATH 和代理：登录项的环境里只有登记时的 PATH
            const pid = await restart(
              dir,
              record.id,
              withLaunchEnv(process.env, record.launch?.env),
            );
            const outcome = await waitOnline(dir, record.id, pid);
            if (outcome === "exited") {
              throw new Error(readRecord(dir, record.id)?.lastError ?? "启动后退出了");
            }
            result.restored.push(record.name);
            log(
              outcome === "online"
                ? `[hive] ${record.name} 已重新上线（后台进程 ${pid}）。`
                : `[hive] ${record.name} 已在后台启动（进程 ${pid}），还在连接。`,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            result.failed.push({ name: record.name, error: message });
            log(`[hive] ${record.name} 没能重新上线：${message}`);
          }
        }
      }),
    );
    return result;
  } finally {
    rmSync(path.join(dir, LOCK_FILE), { force: true });
  }
}
