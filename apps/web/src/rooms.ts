import type { RoomSummary } from "@superhive/protocol";
import { storedRoomKey } from "./app-storage";

export const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

export function roomIdFromHash(): string | undefined {
  const value = window.location.hash.replace(/^#/, "");
  return roomIdPattern.test(value) ? value : undefined;
}

/**
 * 地址里的别人的房间：`#@编号/房间ID`。编号是对方地址的 SHA-256 前 12 位（见 protocol 的 REMOTE_KEY_PATTERN）。
 * 本机界面关着（native-remote-view.ts 的 NATIVE_REMOTE_VIEW，第 2 步之前）时网页照点侧栏那一行的方式开对方页面，打开以后用本机界面打开。
 * messageId：打开后跳到这一条（提醒、飞书卡片点进来的）；
 * messageSeq 有的话，不在最近记录里的旧消息也找得到
 */
export type RemoteRoute = { key: string; roomId: string; messageId?: string; messageSeq?: number };

const remoteRoutePattern = /^@([0-9a-f]{12})\/([A-Za-z0-9_-]{1,64})(?:\?message=([^&]*))?$/;
const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 地址里的别人的房间（`#@编号/房间ID`）；不是这种写法就没有。和本机房间的 `#房间ID` 分开认：
 * roomIdFromHash 不认它，它也不认本机的。要跳到的那一条写在 `#@编号/房间?message=ID`，
 * 或者地址的查询串 `?message=ID`（飞书卡片的「打开」按钮是 `/?login=…&message=ID#@编号/房间`）
 */
export function remoteRouteFromHash(
  hash = window.location.hash,
  search = window.location.search,
): RemoteRoute | undefined {
  const match = remoteRoutePattern.exec(hash.replace(/^#/, ""));
  if (!match) return undefined;
  const messageId = match[3] ?? new URLSearchParams(search).get("message") ?? undefined;
  return {
    key: match[1]!,
    roomId: match[2]!,
    ...(messageId && messageIdPattern.test(messageId) ? { messageId } : {}),
  };
}

/** 地址里只写房间，不写要跳的那条：刷新后停在这个房间，不再跳一次 */
export function remoteRouteHash(route: RemoteRoute): string {
  return `#@${route.key}/${route.roomId}`;
}

export function initialRoomId(): string {
  const value = roomIdFromHash() ?? localStorage.getItem(storedRoomKey);
  return value && roomIdPattern.test(value) ? value : "general";
}

export function sortRooms(rooms: RoomSummary[]): RoomSummary[] {
  return [...rooms].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}
