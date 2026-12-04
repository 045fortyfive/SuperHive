/**
 * 别人的服务器窗口里的页面 → 主进程：房间列表的汇报，和「打开这个房间」的请求（点了系统通知）。
 *
 * 对方窗口不给 preload（见 remote-servers.ts 开头），页面和主进程之间没有 IPC；主进程能从对方页面拿到的
 * 只有它打到控制台的日志（webContents 的 console-message）。所以约定：页面用 console.debug 打一行
 *   `[superhive-rooms] {"kind":"rooms", …}` 或 `[superhive-rooms] {"kind":"open","roomId":"kx001"}`
 * 主进程这边只认：自己开的远程窗口（按 origin 登记）的主框架、debug 级别、带前缀、总长不超限、
 * 每个字段都过校验的数据；其余一律丢掉。对方页面是不可信的，伪造、刷屏最多让自己那一组显示不对，
 * 拿不到任何东西。房间名只当纯文本显示。
 */
import type { RemoteServer } from "./remote-servers.js";

export const ROOMS_PREFIX = "[superhive-rooms]";
/** 一条汇报最多多长（字符）：页面刷出一大段也不去解析 */
export const ROOMS_MAX_CHARS = 16_384;
/** 一个服务器最多列多少个房间；再多的丢掉 */
export const ROOMS_MAX = 60;
/** 两次汇报之间的最小间隔：页面连着推几份时，后面几份合成一份最后再记 */
export const ROOMS_REPORT_MIN_GAP_MS = 300;

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_MAX = 64;
const COUNT_MAX = 999;

/** 侧栏里一个别人的房间：只有显示要用的几项，名字是纯文本 */
export type RemoteRoomView = {
  id: string;
  /** 对方给的房间名，去掉了控制字符、压掉多余空白；空的就是「# id」 */
  name: string;
  /** 有未读消息 */
  unread: boolean;
  /** 未读里有人 @ 你 */
  mention: boolean;
  /** 等你回答、需要你处理的条数 */
  attention: number;
  /** 正在执行的任务数 */
  running: number;
  /** 对方窗口里正开着的房间 */
  current: boolean;
};

/** 一份汇报：对方 Hive 的名字（可选）和房间 */
export type RemoteRoomsReport = { name?: string; rooms: RemoteRoomView[] };

export type RemoteRoomsMessage =
  | { kind: "rooms"; report: RemoteRoomsReport }
  /** 点了系统通知：把这个服务器的窗口提到前面，打开这个房间 */
  | { kind: "open"; roomId: string };

/** 房间名：去掉控制字符和零宽字符，多余空白压成一个空格，太长的截掉（按字数截，不切开 emoji） */
export function cleanRoomName(value: string): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, NAME_MAX).join("");
}

function count(value: unknown): number | undefined {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > COUNT_MAX)
    return undefined;
  return value;
}

function flag(value: unknown): boolean | undefined {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : undefined;
}

function parseRoom(value: unknown): RemoteRoomView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const room = value as Record<string, unknown>;
  if (typeof room.id !== "string" || !ROOM_ID.test(room.id)) return undefined;
  if (room.name !== undefined && typeof room.name !== "string") return undefined;
  const unread = flag(room.unread);
  const mention = flag(room.mention);
  const current = flag(room.current);
  const attention = count(room.attention);
  const running = count(room.running);
  if (
    unread === undefined ||
    mention === undefined ||
    current === undefined ||
    attention === undefined ||
    running === undefined
  )
    return undefined;
  const name = cleanRoomName(typeof room.name === "string" ? room.name : "");
  return {
    id: room.id,
    name: name || `# ${room.id}`,
    unread,
    mention,
    attention,
    running,
    current,
  };
}

/** 一份汇报（页面刚打出来的、或 remote-servers.json 里存的）：字段不对就整份不要 */
export function parseRoomsReport(value: unknown): RemoteRoomsReport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const report = value as Record<string, unknown>;
  if (!Array.isArray(report.rooms)) return undefined;
  if (report.name !== undefined && typeof report.name !== "string") return undefined;
  const rooms: RemoteRoomView[] = [];
  const seen = new Set<string>();
  for (const item of report.rooms) {
    const room = parseRoom(item);
    if (!room || seen.has(room.id)) continue;
    seen.add(room.id);
    rooms.push(room);
    if (rooms.length >= ROOMS_MAX) break;
  }
  const name = report.name === undefined ? "" : cleanRoomName(report.name);
  return { ...(name ? { name } : {}), rooms };
}

/** 主进程从一条控制台日志里能拿到的东西；origin 是发日志的 webContents 所属的远程服务器，不是远程窗口就没有 */
export type RoomsConsoleInput = {
  origin: string | undefined;
  level: string;
  mainFrame: boolean;
  message: string;
};

/**
 * 解析对方页面打到控制台的一行：不是远程窗口、不是主框架、不是 debug 级别、没有前缀、太长、不是 JSON、
 * 字段不对的都返回 undefined
 */
export function parseRoomsMessage(input: RoomsConsoleInput): RemoteRoomsMessage | undefined {
  if (!input.origin || !input.mainFrame || input.level !== "debug") return undefined;
  if (input.message.length > ROOMS_MAX_CHARS || !input.message.startsWith(ROOMS_PREFIX))
    return undefined;
  let value: unknown;
  try {
    value = JSON.parse(input.message.slice(ROOMS_PREFIX.length));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const parsed = value as Record<string, unknown>;
  if (parsed.kind === "open") {
    return typeof parsed.roomId === "string" && ROOM_ID.test(parsed.roomId)
      ? { kind: "open", roomId: parsed.roomId }
      : undefined;
  }
  if (parsed.kind !== "rooms") return undefined;
  const report = parseRoomsReport(parsed);
  return report ? { kind: "rooms", report } : undefined;
}

/** 把一份汇报记到这个服务器上：顺序、地址、打开时间都不动；没这个服务器就原样返回 */
export function applyRoomsReport(
  servers: readonly RemoteServer[],
  origin: string,
  report: RemoteRoomsReport,
  now: Date,
): RemoteServer[] {
  if (!servers.some((server) => server.origin === origin)) return servers as RemoteServer[];
  const reportedAt = now.toISOString();
  return servers.map((server) =>
    server.origin === origin
      ? {
          ...server,
          rooms: report.rooms,
          ...(report.name ? { name: report.name } : {}),
          reportedAt,
        }
      : server,
  );
}
