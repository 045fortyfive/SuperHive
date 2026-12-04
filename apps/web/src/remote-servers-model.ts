/**
 * 本机侧栏「别人的服务器」那一组的数据：桌面端记着的服务器（你去过、有访客身份的房间）加上本机 Hive 记着的
 * 「带到别处的 Agent」（只有你的 Agent 在的房间），按服务器合成一组组的。纯函数，组件和测试共用。
 */
import type { RemoteJoin } from "@superhive/protocol";
import type { DesktopRemoteRoom, DesktopRemoteServer } from "./desktop-bridge";
import { getLocale, t } from "./i18n";

/**
 * 显示的是旧的数的两种情况：窗口没开着；或者窗口开着但这次页面载入后还没汇报过房间
 * （刷新中、停在登录页、老版本网页）。对方页面安静多久都不算旧——它的房间没变就不用再报
 */
export type RemoteStaleKind = "closed" | "silent";

export type RemoteRoomRow =
  /**
   * 你自己进去过的房间：点一下切到那个窗口并打开它。你的 Agent 也在这个房间时带上 agents，
   * 写在房间名下面（你进得去，就不另列一行只有 Agent 的）
   */
  | { kind: "room"; key: string; room: DesktopRemoteRoom; agents?: readonly RemoteJoin[] }
  /** 只有你的 Agent 在的房间（你本人没有访客身份）：点一下打开设置里对应那一行 */
  | { kind: "agent"; key: string; roomId: string | null; agents: readonly RemoteJoin[] };

export type RemoteServerGroup = {
  origin: string;
  host: string;
  /** 组头写的名字：对方 Hive 的名字，没有就是地址 */
  name: string;
  /** 桌面端记着这个服务器（打开过窗口）：组头能忘掉；只有 Agent 在的服务器不算 */
  known: boolean;
  /** 窗口现在开着 */
  open: boolean;
  reportedAt: string | undefined;
  /** 显示的是旧的数（见 RemoteStaleKind）；对方窗口开着、这次载入后汇报过就不旧 */
  stale: RemoteStaleKind | undefined;
  rooms: RemoteRoomRow[];
  /** 组里的房间合起来：有未读的房间数、有人 @ 你的房间数、等你处理的条数 */
  summary: { unread: number; mention: number; attention: number };
};

/** 接入命令里的服务器地址 → 规范的 origin；不是 http(s) 的不要 */
export function remoteJoinOrigin(server: string): string | undefined {
  try {
    const url = new URL(server);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** 点房间时让桌面端打开的地址：对方的网页按 # 房间 id 进房间 */
export function remoteRoomUrl(origin: string, roomId: string): string {
  return `${origin}/#${roomId}`;
}

export function buildRemoteGroups(
  servers: readonly DesktopRemoteServer[],
  joins: readonly RemoteJoin[] | undefined,
): RemoteServerGroup[] {
  /** 只带 Agent 进的服务器按 origin 归在一起 */
  const agentsByServer = new Map<string, RemoteJoin[]>();
  for (const join of joins ?? []) {
    const origin = remoteJoinOrigin(join.server);
    if (!origin) continue;
    const list = agentsByServer.get(origin);
    if (list) list.push(join);
    else agentsByServer.set(origin, [join]);
  }

  const summarize = (rooms: readonly RemoteRoomRow[]): RemoteServerGroup["summary"] => {
    const summary = { unread: 0, mention: 0, attention: 0 };
    for (const row of rooms) {
      if (row.kind !== "room") continue;
      if (row.room.unread) summary.unread += 1;
      if (row.room.mention) summary.mention += 1;
      summary.attention += row.room.attention;
    }
    return summary;
  };
  const agentRows = (origin: string): RemoteRoomRow[] => {
    const byRoom = new Map<string, RemoteJoin[]>();
    for (const join of agentsByServer.get(origin) ?? []) {
      const key = join.roomId ?? "";
      const list = byRoom.get(key);
      if (list) list.push(join);
      else byRoom.set(key, [join]);
    }
    return [...byRoom]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([roomId, agents]) => ({
        kind: "agent" as const,
        key: `${origin}#${roomId}`,
        roomId: roomId || null,
        agents: [...agents].sort((a, b) => a.name.localeCompare(b.name)),
      }));
  };

  const groups: RemoteServerGroup[] = servers.map((server) => {
    // 你的 Agent 也在你去过的房间里：并到那一行上，剩下的才是「只有 Agent 在」的
    const agents = agentRows(server.origin);
    const inRoom = (roomId: string) =>
      agents.flatMap((row) => (row.kind === "agent" && row.roomId === roomId ? row.agents : []));
    const rooms: RemoteRoomRow[] = [
      ...(server.rooms ?? []).map((room) => ({
        kind: "room" as const,
        key: `${server.origin}#${room.id}`,
        room,
        ...(inRoom(room.id).length ? { agents: inRoom(room.id) } : {}),
      })),
      ...agents.filter(
        (row) =>
          row.kind === "agent" && !(server.rooms ?? []).some((room) => room.id === row.roomId),
      ),
    ];
    return {
      origin: server.origin,
      host: server.host,
      name: displayName(server.name, server.host),
      known: true,
      open: server.open,
      reportedAt: server.reportedAt,
      stale: staleKind(server.open, server.reportedAt),
      rooms,
      summary: summarize(rooms),
    };
  });
  const listed = new Set(servers.map((server) => server.origin));
  const agentOnly = [...agentsByServer]
    .filter(([origin]) => !listed.has(origin))
    .sort(([, a], [, b]) => (b[0]?.startedAt ?? "").localeCompare(a[0]?.startedAt ?? ""))
    .map(([origin]) => {
      const rooms = agentRows(origin);
      return {
        origin,
        host: hostOf(origin),
        name: hostOf(origin),
        known: false,
        open: false,
        reportedAt: undefined,
        stale: undefined,
        rooms,
        summary: summarize(rooms),
      };
    });
  return [...groups, ...agentOnly];
}

/** 组头的名字：对方 Hive 的名字；没起过名字的都叫 SuperHive（默认名），几个放在一起分不清，就写地址 */
function displayName(name: string | undefined, host: string): string {
  return name && name !== "SuperHive" ? name : host;
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** 窗口没开着是 closed；开着但桌面端说这次页面载入后还没汇报过是 silent；否则不旧 */
function staleKind(open: boolean, reportedAt: string | undefined): RemoteStaleKind | undefined {
  if (!open) return "closed";
  return reportedAt ? undefined : "silent";
}

/**
 * 旧数据的说明，组头上跟在一个小时钟后面：「刚刚」「5 分钟前」「14:05」「昨天 14:05」「11/25」。
 * 写短是因为组头一行里还有服务器名字；时间按界面语言排
 */
export function reportedTimeText(reportedAt: string | undefined, now: number): string {
  if (!reportedAt) return t("没汇报过");
  const at = Date.parse(reportedAt);
  if (Number.isNaN(at)) return t("没汇报过");
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return t("刚刚");
  if (diff < 3_600_000) return t("{0} 分钟前", { 0: Math.floor(diff / 60_000) });
  const date = new Date(at);
  const time = date.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  const day = new Date(now);
  const sameDay = (value: Date) => value.toDateString() === day.toDateString();
  if (sameDay(date)) return time;
  day.setDate(day.getDate() - 1);
  if (sameDay(date)) return t("昨天 {0}", { 0: time });
  return date.toLocaleDateString(getLocale(), { month: "numeric", day: "numeric" });
}
