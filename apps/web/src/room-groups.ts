import { useCallback, useState } from "react";
import { storedRoomGroupsCollapsedKey } from "./app-storage";

/**
 * 侧栏里按 IM 平台分的组。现在只有飞书能把群绑到房间（微信是私聊，不绑房间），
 * 房间摘要上的 imGroups 就是绑了几个飞书群；以后接了别的平台，在这里加一项、在 roomGroupOf 里认出来。
 */
export type RoomGroupKey = "feishu";

/** 组在列表里的先后 */
const GROUP_ORDER: readonly RoomGroupKey[] = ["feishu"];

/** 这个房间归哪一组：绑了飞书群的归「飞书」，没绑的不分组 */
export function roomGroupOf(room: { imGroups?: number }): RoomGroupKey | undefined {
  return room.imGroups ? "feishu" : undefined;
}

export type SidebarRoomGroup<T> = { key: RoomGroupKey; rooms: T[] };

/**
 * 不置顶的房间按平台拆开：没绑 IM 的留在前面，绑了的各成一组；组内、组外都保持传进来的先后（按活跃度排好的）。
 * 置顶的不经过这里，留在置顶区。
 */
export function groupSidebarRooms<T extends { imGroups?: number }>(
  rooms: readonly T[],
): { ungrouped: T[]; groups: SidebarRoomGroup<T>[] } {
  const ungrouped: T[] = [];
  const byKey = new Map<RoomGroupKey, T[]>();
  for (const room of rooms) {
    const key = roomGroupOf(room);
    if (!key) {
      ungrouped.push(room);
      continue;
    }
    const list = byKey.get(key);
    if (list) list.push(room);
    else byKey.set(key, [room]);
  }
  const groups = GROUP_ORDER.flatMap((key) => {
    const list = byKey.get(key);
    return list ? [{ key, rooms: list }] : [];
  });
  return { ungrouped, groups };
}

/** 折叠的组只留当前打开的那个房间，免得找不到自己在哪；展开时全部显示 */
export function visibleGroupRooms<T extends { id: string }>(
  rooms: readonly T[],
  collapsed: boolean,
  currentRoomId: string,
): T[] {
  return collapsed ? rooms.filter((room) => room.id === currentRoomId) : [...rooms];
}

/** 房间行右边那几个状态：转圈（进行中）、要处理的计数、做完没看的 ✓、未读蓝点 */
export type RoomRowStatus = {
  running: number;
  attention: number;
  unseenDone: number;
  unread: boolean;
};

/** 折叠后藏起来的那些房间合起来的状态，显示在组头上；unread 是有未读的房间个数 */
export function summarizeRoomGroup(statuses: readonly RoomRowStatus[]): {
  running: number;
  attention: number;
  unseenDone: number;
  unread: number;
} {
  const summary = { running: 0, attention: 0, unseenDone: 0, unread: 0 };
  for (const status of statuses) {
    summary.running += status.running;
    summary.attention += status.attention;
    summary.unseenDone += status.unseenDone;
    if (status.unread) summary.unread += 1;
  }
  return summary;
}

function readCollapsed(): RoomGroupKey[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storedRoomGroupsCollapsedKey) ?? "[]");
    return Array.isArray(parsed)
      ? GROUP_ORDER.filter((key) => (parsed as unknown[]).includes(key))
      : [];
  } catch {
    return [];
  }
}

/** 哪些组折叠着：存在这台设备上，刷新后保持；默认都展开 */
export function useCollapsedRoomGroups() {
  const [collapsed, setCollapsed] = useState<RoomGroupKey[]>(readCollapsed);
  const toggle = useCallback((key: RoomGroupKey) => {
    setCollapsed((current) => {
      const next = current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key];
      try {
        localStorage.setItem(storedRoomGroupsCollapsedKey, JSON.stringify(next));
      } catch {
        // 存不上（隐私模式、配额满）只影响刷新后的状态
      }
      return next;
    });
  }, []);
  const isCollapsed = useCallback((key: RoomGroupKey) => collapsed.includes(key), [collapsed]);
  return { isCollapsed, toggle };
}
