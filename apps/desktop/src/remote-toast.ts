/**
 * 主进程替别人服务器上的页面弹系统通知（「toast」）。
 *
 * 别人的服务器多半是局域网 IP 加 http 打开的：Chromium 不把这种页面当安全页面，页面里的 Notification 权限一直是
 * denied，主进程放行权限也没用，被 @、等你回答、任务做完都弹不出来。对方窗口又没有 preload，只能走控制台那条路
 * （见 remote-rooms.ts）：页面打一行 `[superhive-rooms] {"kind":"toast",…}`，主进程过一遍下面这些再用自己的
 * Notification 弹：
 * - 来源：只认自己开的远程窗口主框架（parseRoomsMessage 那一关）；房间必须是这台服务器汇报过的；
 * - 长度：标题、正文按字数截，去掉控制字符和零宽字符；tag 只认字母数字和 `:._-`；
 * - 频率：每台服务器每分钟最多 TOAST_PER_ORIGIN 条、所有服务器加起来最多 TOAST_PER_MINUTE 条，多的丢掉；
 * - 合并：同一台服务器、同一个房间、同一个 tag 只留一条，新的顶掉旧的；
 * - 人正看着那台服务器的那个房间（窗口有焦点）时不弹；侧栏菜单里关掉了这台服务器的通知时不弹。
 * 标题前加服务器名（没有名字就是地址），免得对方页面冒充本机的通知。点通知时主进程自己打开那个房间
 * （这是人在主进程里点的，不用过 RemoteOpenGate 那道给不可信页面的闸）。
 *
 * 页面怎么知道这边接 toast：主进程给别人服务器那个分区的 User-Agent 末尾加 REMOTE_UA_TOKEN，页面第一行脚本就能读到，
 * 不用等注入。老版本桌面端不加这一段，页面照旧自己弹（弹不出来就退回页面里的提示）；老版本桌面端收到 toast 也只是丢掉。
 */

/** 加在别人服务器分区 User-Agent 末尾的一段：「这个客户端替页面弹通知」。改了接口就把数字加一 */
export const REMOTE_UA_TOKEN = "SuperHiveRemote/1";

export const TOAST_TITLE_MAX = 120;
export const TOAST_BODY_MAX = 240;
/** 每台服务器每分钟最多弹几条（合并顶掉旧的那条也算） */
export const TOAST_PER_ORIGIN = 8;
/** 所有服务器加起来每分钟最多弹几条 */
export const TOAST_PER_MINUTE = 20;
export const TOAST_WINDOW_MS = 60_000;
/** 每台服务器最多同时挂着几条（还在通知中心里、能被后来的合并或收掉的）；再多的先收掉最早的 */
export const TOAST_KEEP_PER_ORIGIN = 30;

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TAG = /^[A-Za-z0-9:._-]{1,128}$/;
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 点了通知要跳到的那一条（@ 我的那条消息）；messageSeq 有的话，页面里没载入的旧消息也找得到 */
export type RemoteToastTarget = { messageId: string; messageSeq?: number };

/** 页面要弹的一条 */
export type RemoteToast = {
  roomId: string;
  title: string;
  body: string;
  /** 同一个房间里同一个 tag 只留一条：@ 我按房间、任务提醒按任务 */
  tag: string;
  /** 停下来等人的（等你回答、要放行）：系统允许的话一直留在屏幕上 */
  waiting: boolean;
  /** 点了要跳到的那一条（新版页面的 @ 我才有；老版本页面不给，点了只打开房间） */
  target?: RemoteToastTarget;
};

/** 页面说这条不用了（答完了、放行了、看过了）：收掉 */
export type RemoteToastClose = { roomId: string; tag: string };

/** 去掉控制字符和零宽字符，多余空白压成一个空格，按字数截（不切开 emoji） */
export function cleanToastText(value: string, max: number): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : cleaned;
}

/** 页面打的一行里的 toast：房间、tag 不对，或标题是空的就整条不要 */
export function parseToast(value: Record<string, unknown>): RemoteToast | undefined {
  if (typeof value.roomId !== "string" || !ROOM_ID.test(value.roomId)) return undefined;
  if (typeof value.tag !== "string" || !TAG.test(value.tag)) return undefined;
  if (typeof value.title !== "string") return undefined;
  if (value.body !== undefined && typeof value.body !== "string") return undefined;
  if (value.waiting !== undefined && typeof value.waiting !== "boolean") return undefined;
  const title = cleanToastText(value.title, TOAST_TITLE_MAX);
  if (!title) return undefined;
  const target = parseToastTarget(value);
  return {
    roomId: value.roomId,
    title,
    body: cleanToastText(typeof value.body === "string" ? value.body : "", TOAST_BODY_MAX),
    tag: value.tag,
    waiting: value.waiting === true,
    ...(target ? { target } : {}),
  };
}

/** 要跳到的那一条：消息 ID 不像样就当没给（照旧只打开房间），序号不像样只丢掉序号 */
function parseToastTarget(value: Record<string, unknown>): RemoteToastTarget | undefined {
  if (typeof value.messageId !== "string" || !MESSAGE_ID.test(value.messageId)) return undefined;
  const seq = value.messageSeq;
  return {
    messageId: value.messageId,
    ...(typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? { messageSeq: seq } : {}),
  };
}

export function parseToastClose(value: Record<string, unknown>): RemoteToastClose | undefined {
  if (typeof value.roomId !== "string" || !ROOM_ID.test(value.roomId)) return undefined;
  if (typeof value.tag !== "string" || !TAG.test(value.tag)) return undefined;
  return { roomId: value.roomId, tag: value.tag };
}

/** 判断「人正看着这台服务器的这个房间」要用的窗口状态 */
export type RemoteViewState = {
  /** 这台服务器开着的单独窗口：有没有焦点、地址上是哪个房间；没开就没有 */
  window?: { focused: boolean; roomId: string | undefined };
  /** 主窗口：有没有焦点、右边显示的是哪台服务器、那台服务器嵌着的页面开的是哪个房间 */
  main?: { focused: boolean; shownOrigin: string | undefined; embedRoomId: string | undefined };
};

/**
 * 人正看着这台服务器的这个房间：开着单独的窗口时看那个窗口（有焦点、地址上是这个房间）；
 * 嵌在主窗口里时看主窗口有焦点、右边显示的是它、房间也对得上（焦点在本机侧栏上也算在看）
 */
export function viewingRemoteRoom(state: RemoteViewState, origin: string, roomId: string): boolean {
  if (state.window) return state.window.focused && state.window.roomId === roomId;
  return Boolean(
    state.main?.focused && state.main.shownOrigin === origin && state.main.embedRoomId === roomId,
  );
}

/** 弹出去的一条：能收掉 */
export type ShownToast = { close: () => void };

export type RemoteToasterDeps = {
  /** 这台服务器：名字（对方汇报的）、地址、汇报过的房间；不认识的服务器是 undefined */
  server: (
    origin: string,
  ) => { name?: string; host: string; roomIds: readonly string[]; notify: boolean } | undefined;
  /** 人正看着这台服务器的这个房间（那个窗口有焦点） */
  viewing: (origin: string, roomId: string) => boolean;
  /** 真的弹：title 已经带上服务器名；onClick 是人点了这条 */
  show: (
    input: { title: string; body: string; waiting: boolean },
    onClick: () => void,
  ) => ShownToast | undefined;
  /** 人点了通知：打开这个房间、把窗口提到前面；带着 target 的再让页面跳到那一条 */
  open: (origin: string, roomId: string, target?: RemoteToastTarget) => void;
  now: () => number;
};

/** 一条 toast 为什么没弹（测试和日志用） */
export type ToastResult =
  | "shown"
  | "replaced"
  | "unknown-server"
  | "unknown-room"
  | "muted"
  | "viewing"
  | "rate-limited"
  | "failed";

/** 主进程这边的 toast：校验、限频、合并、不打扰正看着的人。时间、窗口焦点、真弹都从外面注入，方便测 */
export class RemoteToaster {
  /** origin → (房间|tag → 弹着的那条)，按弹出的先后排 */
  private readonly shown = new Map<string, Map<string, ShownToast>>();
  /** 每台服务器最近一分钟弹过的时间 */
  private readonly recent = new Map<string, number[]>();
  /** 所有服务器最近一分钟弹过的时间 */
  private all: number[] = [];

  constructor(private readonly deps: RemoteToasterDeps) {}

  receive(origin: string, toast: RemoteToast): ToastResult {
    const server = this.deps.server(origin);
    if (!server) return "unknown-server";
    if (!server.roomIds.includes(toast.roomId)) return "unknown-room";
    // 侧栏菜单里关掉了这台服务器的通知
    if (!server.notify) return "muted";
    if (this.deps.viewing(origin, toast.roomId)) return "viewing";
    const now = this.deps.now();
    const since = now - TOAST_WINDOW_MS;
    const mine = (this.recent.get(origin) ?? []).filter((at) => at > since);
    this.all = this.all.filter((at) => at > since);
    if (mine.length >= TOAST_PER_ORIGIN || this.all.length >= TOAST_PER_MINUTE) {
      this.recent.set(origin, mine);
      return "rate-limited";
    }
    const key = `${toast.roomId}|${toast.tag}`;
    let rooms = this.shown.get(origin);
    const previous = rooms?.get(key);
    const label = server.name ? `${server.name} (${server.host})` : server.host;
    const shown = this.deps.show(
      { title: `${label} · ${toast.title}`, body: toast.body, waiting: toast.waiting },
      () => {
        this.forgetShown(origin, key, shown);
        this.deps.open(origin, toast.roomId, toast.target);
      },
    );
    if (!shown) return "failed";
    mine.push(now);
    this.recent.set(origin, mine);
    this.all.push(now);
    if (previous) closeQuietly(previous);
    if (!rooms) {
      rooms = new Map();
      this.shown.set(origin, rooms);
    }
    rooms.delete(key);
    rooms.set(key, shown);
    while (rooms.size > TOAST_KEEP_PER_ORIGIN) {
      const [oldestKey, oldest] = rooms.entries().next().value!;
      rooms.delete(oldestKey);
      closeQuietly(oldest);
    }
    return previous ? "replaced" : "shown";
  }

  /** 页面说这条不用了：收掉（只收这台服务器自己弹的） */
  close(origin: string, input: RemoteToastClose): boolean {
    const rooms = this.shown.get(origin);
    const key = `${input.roomId}|${input.tag}`;
    const shown = rooms?.get(key);
    if (!rooms || !shown) return false;
    rooms.delete(key);
    closeQuietly(shown);
    return true;
  }

  /** 忘掉这台服务器：弹着的都收掉 */
  forget(origin: string): void {
    for (const shown of this.shown.get(origin)?.values() ?? []) closeQuietly(shown);
    this.shown.delete(origin);
    this.recent.delete(origin);
  }

  /** 弹着的条数（测试用） */
  count(origin: string): number {
    return this.shown.get(origin)?.size ?? 0;
  }

  private forgetShown(origin: string, key: string, shown: ShownToast | undefined): void {
    const rooms = this.shown.get(origin);
    if (rooms && shown && rooms.get(key) === shown) rooms.delete(key);
  }
}

function closeQuietly(shown: ShownToast): void {
  try {
    shown.close();
  } catch {
    // 已经被系统收走了
  }
}
