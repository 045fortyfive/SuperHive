import type { RoomSummary } from "@superhive/protocol";
import { storedRoomKey } from "./app-storage";

export const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

export function roomIdFromHash(): string | undefined {
  const value = window.location.hash.replace(/^#/, "");
  return roomIdPattern.test(value) ? value : undefined;
}

/** 用本机界面打开的别人的房间：`#@编号/房间ID`。编号是对方地址的 SHA-256 前 12 位（见 protocol 的 REMOTE_KEY_PATTERN） */
export type RemoteRoute = { key: string; roomId: string };

const remoteRoutePattern = /^@([0-9a-f]{12})\/([A-Za-z0-9_-]{1,64})$/;

/**
 * 地址里的别人的房间（`#@编号/房间ID`）；不是这种写法就没有。和本机房间的 `#房间ID` 分开认：
 * roomIdFromHash 不认它，它也不认本机的
 */
export function remoteRouteFromHash(hash = window.location.hash): RemoteRoute | undefined {
  const match = remoteRoutePattern.exec(hash.replace(/^#/, ""));
  return match ? { key: match[1]!, roomId: match[2]! } : undefined;
}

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
