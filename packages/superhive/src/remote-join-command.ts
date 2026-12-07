/**
 * hive agents / hive leave：查看、停止、重新上线、移除本机带到别人房间的 Agent（清单见 remote-joins.ts）。
 */
import { parseArgs } from "node:util";
import {
  agentListenDir,
  findListenRecord,
  forgetListener,
  listenConnectionString,
  listenRunning,
  listenViewOf,
  newPair,
  readListenRecords,
  restartListener,
  restoreListeners,
  stopListener,
  type ListenRecord,
  type ListenView,
} from "./agent-listen.js";
import {
  disableLoginRestore,
  enableLoginRestore,
  loginRestoreNote,
  loginRestoreState,
  restoreRemoteJoins,
} from "./remote-join-autostart.js";
import { relaunchCommand } from "./remote-join-tracker.js";
import {
  findRecord,
  forgetRemoteJoin,
  leaveRemoteRoom,
  listRemoteJoins,
  readRecords,
  readToken,
  remoteJoinsDir,
  restartRemoteJoin,
  stopRemoteJoin,
  viewOf,
  waitForOnline,
  type RemoteJoinRecord,
  type RemoteJoinView,
} from "./remote-joins.js";

export const agentsUsage = `
用法：
  hive agents [--json]          列出本机带到别人房间的 Agent（服务器、房间、名字、运行时、进程、是否在线）
  hive agents start NAME|ID     重新上线（后台运行，沿用当初的参数）
  hive agents restore           把后台运行、不是手动停的都重新上线（登录这台电脑后自动运行）
  hive agents autostart on|off|status
                                电脑重启后自动重新上线：后台运行时默认开启，off 关掉
  hive agents forget NAME|ID    从清单里删掉（不在线的才能删；在线的先 hive leave）
  hive leave NAME|ID            让它离线（进程退出，清单里保留，之后可以 hive agents start）
  hive leave NAME|ID --leave-room
                                离线并退出对方的房间（访客带入的 Agent），从清单里删掉
  hive leave --all [--leave-room]
                                全部离线

等 Hive 连进来的（hive join --listen，Hive 在没有公网地址的电脑上时用）也列在 hive agents 里：
  hive agents pair NAME         重新生成接入串（配对码 24 小时内有效、只能用一次）
  hive agents start NAME        重新开始监听（后台运行）
  hive leave NAME               停止监听，Agent 离线
  hive agents forget NAME       删掉（证书、配对一起删，Hive 那边要重新接入）
`;

const STATUS_LABEL: Record<RemoteJoinView["status"], string> = {
  online: "在线",
  connecting: "连接中",
  stopped: "已离线",
};

export function formatJoins(joins: RemoteJoinView[]): string {
  if (joins.length === 0) {
    return "本机还没有带到别人房间的 Agent。用 hive join --server … --background 带一个进去。";
  }
  const lines = joins.map((join) => {
    const room = join.roomId ? `#${join.roomId}` : "所有房间";
    const where = `${join.server} ${room}`;
    const process = join.pid
      ? `进程 ${join.pid}${join.background ? "（后台）" : "（前台终端）"}`
      : "";
    return [
      `${STATUS_LABEL[join.status]}  ${join.name}（${join.runtime}）  ${where}`,
      `    id ${join.id}${process ? `  ${process}` : ""}${join.logFile ? `  日志 ${join.logFile}` : ""}`,
      ...(join.status === "stopped" && join.lastError ? [`    上次退出：${join.lastError}`] : []),
    ].join("\n");
  });
  return lines.join("\n");
}

const LISTEN_STATUS_LABEL: Record<ListenView["status"], string> = {
  connected: "Hive 已连上",
  listening: "等 Hive 连",
  stopped: "已停止",
};

export function formatListeners(listeners: ListenView[]): string {
  return listeners
    .map((item) => {
      const hive = item.hive ? `Hive「${item.hive}」` : "还没配对";
      const room = item.status === "connected" && item.roomId ? ` #${item.roomId}` : "";
      const process = item.pid
        ? `进程 ${item.pid}${item.background ? "（后台）" : "（前台终端）"}`
        : "";
      return [
        `${LISTEN_STATUS_LABEL[item.status]}  ${item.name}（${item.provider}）  监听 ${item.address}  ${hive}${room}`,
        `    id ${item.id}${process ? `  ${process}` : ""}${item.logFile ? `  日志 ${item.logFile}` : ""}`,
      ].join("\n");
    })
    .join("\n");
}

function requireRecord(dir: string, query: string | undefined): RemoteJoinRecord {
  if (!query) throw new Error(`缺少 Agent 名字或 id。${agentsUsage}`);
  const record = findRecord(dir, query);
  if (!record) throw new Error(`清单里没有 ${query}。用 hive agents 查看。`);
  return record;
}

export async function agentsCommand(
  args: string[],
  dir = remoteJoinsDir(),
  listenDir = agentListenDir(),
): Promise<void> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean", default: false }, help: { type: "boolean", short: "h" } },
  });
  if (parsed.values.help) {
    console.log(agentsUsage);
    return;
  }
  const [sub, query] = parsed.positionals;
  if (!sub || sub === "list") {
    const joins = listRemoteJoins(dir);
    const listeners = readListenRecords(listenDir).map((record) => listenViewOf(record));
    if (parsed.values.json) {
      console.log(JSON.stringify({ joins, listeners }));
      return;
    }
    console.log(
      joins.length === 0 && listeners.length > 0
        ? "本机还没有带到别人房间的 Agent。"
        : formatJoins(joins),
    );
    if (listeners.length > 0) {
      console.log(`\n等 Hive 连进来的（hive join --listen）：\n${formatListeners(listeners)}`);
    }
    return;
  }
  if (sub === "pair") {
    const record = requireListener(listenDir, query);
    const pair = newPair(listenDir, record.id);
    console.log("[hive] 新的接入串（贴进 Hive 网页「设置 → 这台电脑 → 接入远端 Agent」）：");
    console.log(`\n  ${listenConnectionString(record, pair)}\n`);
    console.log(
      `[hive] 配对码只能用一次，${new Date(pair.expiresAt).toLocaleString()} 前有效。` +
        (record.hive ? `用它接入后，原来配对的 Hive「${record.hive.name}」就连不进来了。` : ""),
    );
    if (!listenRunning(record)) {
      console.log(`[hive] ${record.name} 现在没在监听：先运行 hive agents start ${record.name}。`);
    }
    return;
  }
  const listener =
    query && !findRecord(dir, query) ? findListenRecord(listenDir, query) : undefined;
  if (listener && sub === "start") {
    const pid = await restartListener(listenDir, listener);
    console.log(`[hive] ${listener.name} 已在后台重新开始监听（进程 ${pid}），等 Hive 连进来。`);
    console.log(`[hive] 日志：${listener.logFile ?? "（无）"}`);
    return;
  }
  if (listener && (sub === "forget" || sub === "remove")) {
    if (listenRunning(listener)) {
      throw new Error(`${listener.name} 还在监听，先运行 hive leave ${listener.name}。`);
    }
    forgetListener(listenDir, listener.id);
    console.log(`[hive] 已删掉 ${listener.name}（证书、配对一起删了）。`);
    return;
  }
  if (sub === "start") {
    const record = requireRecord(dir, query);
    const pid = await restartRemoteJoin(dir, record.id);
    const result = await waitForOnline(dir, record.id, pid, 30_000);
    if (result === "exited") {
      throw new Error(`${record.name} 启动后退出了，日志：${record.logFile ?? "（无）"}`);
    }
    console.log(
      result === "online"
        ? `[hive] ${record.name} 已重新上线（后台进程 ${pid}）。`
        : `[hive] ${record.name} 已在后台启动（进程 ${pid}），还在连接。`,
    );
    const note = record.launch
      ? loginRestoreNote(dir, [record.launch.command, ...record.launch.args])
      : undefined;
    if (note) console.log(note);
    return;
  }
  if (sub === "restore") {
    const result = await restoreRemoteJoins({ dir });
    const listeners = await restoreListeners(listenDir);
    if (result.failed.length > 0 || listeners.failed.length > 0) process.exitCode = 1;
    return;
  }
  if (sub === "autostart") {
    autostartSub(dir, query);
    return;
  }
  if (sub === "forget" || sub === "remove") {
    const record = requireRecord(dir, query);
    if (viewOf(record).status !== "stopped") {
      throw new Error(`${record.name} 还在线，先运行 hive leave ${record.name}。`);
    }
    forgetRemoteJoin(dir, record.id);
    console.log(`[hive] 已从清单里删掉 ${record.name}。`);
    return;
  }
  throw new Error(`未知的子命令：“agents ${sub}”。${agentsUsage}`);
}

/** 当前这份 superhive 的启动命令（不含子命令）：登录项里用 */
function currentEntry(): string[] {
  const entry = relaunchCommand({
    electron: Boolean(process.versions.electron),
    desktopCli: process.env.HIVE_LOCAL_AGENT_CLI,
    execPath: process.execPath,
    execArgv: process.execArgv,
    entry: process.argv[1],
  });
  return [entry.command, ...entry.args];
}

function autostartSub(dir: string, action: string | undefined): void {
  const entry = currentEntry();
  if (action === "status" || !action) {
    const state = loginRestoreState(dir, entry);
    console.log(
      state.off
        ? "[hive] 电脑重启后自动重新上线：已关闭（hive agents autostart on 重新打开）。"
        : state.installed
          ? `[hive] 电脑重启后自动重新上线：已开启（${state.file}）。登录后会把后台运行、不是手动停的 Agent 连回去。`
          : "[hive] 电脑重启后自动重新上线：还没登记。下次在后台运行 Agent（hive join --background、hive agents start）时自动登记。",
    );
    return;
  }
  if (action === "off") {
    const { removed } = disableLoginRestore(dir, entry);
    console.log(
      `[hive] 已关闭：电脑重启后不再自动重新上线${removed ? `，删除了 ${removed}` : ""}。之后在后台运行也不会再登记。`,
    );
    return;
  }
  if (action === "on") {
    const result = enableLoginRestore(dir, entry);
    if (result.status === "skipped") {
      throw new Error(
        "从仓库源码运行、或改了清单目录（HIVE_REMOTE_JOINS_DIR）时不支持，请用发布的 superhive 包。",
      );
    }
    if (result.status === "failed")
      throw new Error(`没能登记登录项（${result.file}）：${result.error}`);
    console.log(
      `[hive] 已开启：登录这台电脑后自动把后台运行、不是手动停的 Agent 连回去（${"file" in result ? result.file : ""}）。`,
    );
    return;
  }
  throw new Error(`未知的子命令：“agents autostart ${action}”。${agentsUsage}`);
}

export type LeaveResult = { left: boolean; leaveError?: string };

/** 离线；leaveRoom 时再请对方 Server 把它移出房间，并从清单里删掉 */
export async function leaveOne(
  dir: string,
  record: RemoteJoinRecord,
  leaveRoom: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<LeaveResult> {
  await stopRemoteJoin(dir, record.id);
  if (!leaveRoom) return { left: false };
  const token = readToken(dir, record.id);
  const result = token
    ? await leaveRemoteRoom(record.server, token, fetchImpl)
    : ({ left: false, error: "没有记下这个 Agent 的 token" } as const);
  forgetRemoteJoin(dir, record.id);
  return result.left ? { left: true } : { left: false, leaveError: result.error };
}

function requireListener(dir: string, query: string | undefined): ListenRecord {
  if (!query) throw new Error(`缺少 Agent 名字或 id。${agentsUsage}`);
  const record = findListenRecord(dir, query);
  if (!record)
    throw new Error(`没有在监听的 ${query}（hive join --listen 启动的）。用 hive agents 查看。`);
  return record;
}

export async function leaveCommand(
  args: string[],
  dir = remoteJoinsDir(),
  listenDir = agentListenDir(),
): Promise<void> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      all: { type: "boolean", default: false },
      "leave-room": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(agentsUsage);
    return;
  }
  const leaveRoom = parsed.values["leave-room"];
  const query = parsed.positionals[0];
  const listener =
    !parsed.values.all && query && !findRecord(dir, query)
      ? findListenRecord(listenDir, query)
      : undefined;
  if (listener) {
    await stopListener(listenDir, listener.id);
    console.log(
      `[hive] ${listener.name} 已停止监听，Agent 离线。重新开始：hive agents start ${listener.name}`,
    );
    return;
  }
  let stoppedListeners = 0;
  if (parsed.values.all) {
    for (const record of readListenRecords(listenDir).filter((item) => listenRunning(item))) {
      await stopListener(listenDir, record.id);
      stoppedListeners += 1;
      console.log(`[hive] ${record.name} 已停止监听。`);
    }
  }
  const targets = parsed.values.all
    ? readRecords(dir).filter((record) => leaveRoom || viewOf(record).status !== "stopped")
    : [requireRecord(dir, parsed.positionals[0])];
  if (targets.length === 0) {
    if (stoppedListeners === 0) console.log("[hive] 没有在线的 Agent。");
    return;
  }
  for (const record of targets) {
    const result = await leaveOne(dir, record, leaveRoom);
    if (!leaveRoom) {
      console.log(`[hive] ${record.name} 已离线。重新上线：hive agents start ${record.name}`);
    } else if (result.left) {
      console.log(`[hive] ${record.name} 已离线并退出了 ${record.server} 的房间。`);
    } else {
      console.log(`[hive] ${record.name} 已离线，但没能退出房间：${result.leaveError}`);
    }
  }
}
