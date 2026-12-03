import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * 启动锁：`hive start` 和桌面端起 Server 前都先拿 <数据目录>/start.lock，一份数据目录同一时间只有一方在起 Server。
 * 两边恰好同时启动（开机自启的桌面端 + 终端里的 hive start）时，以前都看到没有 server.json、端口也空，各起一个，
 * 用的是同一个 hive.sqlite；现在后到的一方等前一个起好，再按 server.json 连上它。
 *
 * 用 O_EXCL 创建，里面写 pid 和时间；写锁的进程不在了、或者超过 STALE_MS 还没放开（卡死、断电留下的），算失效，接管。
 * packages/superhive/src/start-lock.ts 和 apps/desktop/src/start-lock.ts 两份一模一样（两个包互不依赖），
 * 改了要一起改，apps/desktop 的测试会核对两份一致。
 */
export const START_LOCK_FILE = "start.lock";
/** 起一个 Server 最多要这么久（含等健康检查）；超过还没放开的锁算失效 */
export const START_LOCK_STALE_MS = 60_000;

export type StartLockOwner = { pid: number; at: string; by: string };

export type StartLock = { release(): void };

export function startLockPath(dataDir: string): string {
  return path.join(dataDir, START_LOCK_FILE);
}

export function readStartLock(file: string): StartLockOwner | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<StartLockOwner>;
    if (typeof value.pid !== "number" || typeof value.at !== "string") return undefined;
    return { pid: value.pid, at: value.at, by: typeof value.by === "string" ? value.by : "" };
  } catch {
    return undefined;
  }
}

/** 创建了还没写进内容的锁（刚 open 完）最多等这么久；再久就是创建的进程半路没了 */
const UNREADABLE_GRACE_MS = 5_000;

/**
 * 锁还有效：写它的进程在、没超时。读不出内容的（刚创建还没写完）看文件的修改时间，
 * 几秒内的按有效算、等一会儿再看
 */
export function startLockLive(
  owner: StartLockOwner | undefined,
  options: {
    alive: (pid: number) => boolean;
    now: number;
    staleMs?: number;
    /** 读不出内容时文件的修改时间 */
    mtimeMs?: number;
  },
): boolean {
  if (!owner)
    return options.mtimeMs === undefined || options.now - options.mtimeMs < UNREADABLE_GRACE_MS;
  const age = options.now - Date.parse(owner.at);
  if (!Number.isFinite(age) || age > (options.staleMs ?? START_LOCK_STALE_MS)) return false;
  return options.alive(owner.pid);
}

function tryCreate(file: string, owner: StartLockOwner): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(owner)}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * 拿启动锁。别人拿着时每 pollMs 看一次 onBusy（比如 server.json 里已经有健康的 Server 了）：
 * onBusy 返回 true 就不等了，返回 undefined（不用起了）；锁失效就接管；等过 waitMs 还拿不到抛错。
 */
export async function acquireStartLock(options: {
  dataDir: string;
  by: string;
  pid?: number;
  alive: (pid: number) => boolean;
  /** 别人拿着锁时调：返回 true 表示已经有能用的 Server 了，不用再拿锁 */
  onBusy?: (owner: StartLockOwner | undefined) => Promise<boolean> | boolean;
  /** 第一次发现别人拿着锁时调一次（打日志、换加载画面的字） */
  onWait?: (owner: StartLockOwner | undefined) => void;
  waitMs?: number;
  pollMs?: number;
  staleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<StartLock | undefined> {
  const file = startLockPath(options.dataDir);
  // 新电脑上第一次启动时数据目录还没有（桌面端要到真起 Server 时才建）：先建好再拿锁，不然 open 直接 ENOENT
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pid = options.pid ?? process.pid;
  const deadline = now() + (options.waitMs ?? START_LOCK_STALE_MS + 15_000);
  let waited = false;
  for (;;) {
    const owner: StartLockOwner = { pid, at: new Date(now()).toISOString(), by: options.by };
    if (tryCreate(file, owner)) {
      const content = `${JSON.stringify(owner)}\n`;
      const lock: StartLock = {
        release() {
          // 只删自己写的：超时被别人接管过就不动
          try {
            if (readFileSync(file, "utf8") === content) rmSync(file, { force: true });
          } catch {
            /* 已经没有了 */
          }
        },
      };
      // 等过别人：它刚起好、刚放锁，这时拿到锁也不用再起了
      if (waited && (await options.onBusy?.(undefined))) {
        lock.release();
        return undefined;
      }
      return lock;
    }
    const current = readStartLock(file);
    const mtimeMs = current ? undefined : modifiedAt(file);
    if (
      !startLockLive(current, {
        alive: options.alive,
        now: now(),
        ...(options.staleMs !== undefined ? { staleMs: options.staleMs } : {}),
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      })
    ) {
      // 失效的锁：删掉重来。两边同时发现时只有一方能再创建成功，另一方接着等
      removeIfUnchanged(file, current);
      continue;
    }
    if (await options.onBusy?.(current)) return undefined;
    if (!waited) {
      waited = true;
      options.onWait?.(current);
    }
    if (now() >= deadline)
      throw new Error(
        `Another program${current?.by ? ` (${current.by}, pid ${current.pid})` : ""} has been starting the Hive Server for ${options.dataDir} for too long. Try again in a moment.`,
      );
    await sleep(options.pollMs ?? 250);
  }
}

function modifiedAt(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/** 删掉失效的锁，但要是期间被别人换成了新的（读得出、和刚才看到的不一样）就不动 */
function removeIfUnchanged(file: string, seen: StartLockOwner | undefined): void {
  const again = readStartLock(file);
  if (again && (!seen || again.pid !== seen.pid || again.at !== seen.at)) return;
  rmSync(file, { force: true });
}
