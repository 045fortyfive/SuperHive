import Database from "better-sqlite3";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * 一份数据目录同一时间只给一个 Server 用。
 *
 * <数据目录>/server.lock 是一个空的 SQLite 库：Server 启动时（打开 hive.sqlite 之前）对它开一个不提交的
 * EXCLUSIVE 事务，一直拿到进程退出。锁是操作系统给的（Unix 上 fcntl、Windows 上 LockFileEx），进程怎么退出
 * （正常退出、被强杀、崩溃）都会自动放开，不用认 pid，也不会留下失效的锁。
 *
 * 桌面端和 `hive start` 起 Server 前会先拿启动锁（start.lock），正常不会两个一起起；这里是兜底：旧版本的启动程序、
 * 手动直接跑 Server，或者 Mac 上一个听 127.0.0.1、一个听 0.0.0.0 都能绑上同一个端口时，第二个 Server 在动数据、
 * 拉起任何东西之前就退出，不会两个 Server 一起写同一份 hive.sqlite。
 *
 * 换代重启时上一个 Server 偶尔还没完全退掉新的就起了（被强制结束要一点时间），所以拿不到时先等 waitMs。
 */
export const SERVER_LOCK_FILE = "server.lock";
/** 谁拿着锁：只用来写报错，锁本身不看它 */
const HOLDER_FILE = "server.lock.json";

export type ServerLockHolder = { pid: number; instanceId?: string; startedAt?: string };

export class ServerLockBusyError extends Error {
  constructor(
    readonly dataDir: string,
    readonly holder: ServerLockHolder | undefined,
  ) {
    super(
      `Another Hive Server${holder ? ` (pid ${holder.pid}${holder.startedAt ? `, started ${holder.startedAt}` : ""})` : ""} is already using ${dataDir}; not starting a second one on the same data. Open its web page instead, or use another data directory.`,
    );
    this.name = "ServerLockBusyError";
  }
}

export type ServerLock = { release(): void };

function readHolder(file: string): ServerLockHolder | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<ServerLockHolder>;
    return typeof value.pid === "number" ? (value as ServerLockHolder) : undefined;
  } catch {
    return undefined;
  }
}

function busy(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

/** 拿到这份数据目录的 Server 锁；别的 Server 拿着、等了 waitMs 还没放开时抛 ServerLockBusyError */
export function holdServerLock(
  dataDir: string,
  options: { waitMs?: number; holder?: ServerLockHolder } = {},
): ServerLock {
  const lockFile = path.join(dataDir, SERVER_LOCK_FILE);
  const holderFile = path.join(dataDir, HOLDER_FILE);
  // timeout 是 SQLite 的忙等：拿不到锁时在这里同步等着重试，这时 Server 还什么都没做，卡住也无妨
  const db = new Database(lockFile, { timeout: options.waitMs ?? 10_000 });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (busy(error)) throw new ServerLockBusyError(dataDir, readHolder(holderFile));
    throw error;
  }
  const holder = `${JSON.stringify(options.holder ?? { pid: process.pid })}\n`;
  try {
    writeFileSync(holderFile, holder, { mode: 0o600 });
  } catch {
    /* 只影响报错里写不写得出是谁 */
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      // 下一个 Server 可能已经在等了：先删说明（只删自己写的），再放锁
      try {
        if (readFileSync(holderFile, "utf8") === holder) rmSync(holderFile, { force: true });
      } catch {
        /* 已经没有了 */
      }
      try {
        db.exec("ROLLBACK");
      } catch {
        /* 关掉连接一样会放开 */
      }
      db.close();
    },
  };
}
