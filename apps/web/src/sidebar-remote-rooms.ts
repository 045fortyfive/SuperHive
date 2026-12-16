/**
 * 房间列表里的一项项：本机的房间和飞书分组（room-groups 的 sidebarEntries），加上别人的服务器上你进得去的房间
 * （remote-servers-model 的 RemoteGuestRoom）。别人的房间和本机房间一起按最近活跃倒序排；
 * 对方是旧版本网页、没报最近活跃时间的，排在本机房间后面、已归档的房间前面。
 * 鼠标停在列表上时顺序冻结（use-room-list 的 roomListFrozen）：记下的是合在一起以后的先后，别人的房间也一样不动。
 */
import type { SidebarEntry } from "./room-groups";
import { orderRooms, roomActivity } from "./room-reorder";
import type { RemoteGuestRoom } from "./remote-servers-model";

export type SidebarListEntry<T> = SidebarEntry<T> | RemoteGuestRoom;

type Activity = { archivedAt?: string; lastActivityAt?: string; createdAt: string };

/** 排序用的两项：已归档的放最后；其余按最近活跃倒序。别人的房间没报活跃时间的当最早 */
function activityOf(entry: SidebarListEntry<Activity>): { archived: boolean; at: number } {
  switch (entry.kind) {
    case "remote": {
      const at = Date.parse(entry.room.lastActivityAt ?? "");
      return { archived: false, at: Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY };
    }
    case "group":
      // 组排在组里最活跃那个房间本来的位置（和 sidebarEntries 把组放在那里的规矩一样）
      return {
        archived: entry.rooms.every((room) => room.archivedAt),
        at: entry.rooms.reduce(
          (max, room) => Math.max(max, roomActivity(room)),
          Number.NEGATIVE_INFINITY,
        ),
      };
    default:
      return { archived: Boolean(entry.room.archivedAt), at: roomActivity(entry.room) };
  }
}

/** a 该排在 b 前面：没归档的在已归档的前面；都没归档时最近活跃的在前。一样新的不算，让本机的在前 */
function before(
  a: { archived: boolean; at: number },
  b: { archived: boolean; at: number },
): boolean {
  if (a.archived !== b.archived) return b.archived;
  return a.at > b.at;
}

/**
 * 把别人的房间并进本机的那一项项。不冻结时：本机的先后不动，别人的房间按活跃排好后一个个插进去，
 * 落在第一个该排在它后面的本机项前面。冻结时：整份按记下的先后排，冻结以后才来的（新房间、新报上来的）排在最后。
 * 置顶区里不放别人的房间
 */
export function mergeSidebarEntries<T extends Activity>(
  local: { pinned: SidebarEntry<T>[]; others: SidebarEntry<T>[] },
  remote: readonly RemoteGuestRoom[],
  frozen: readonly string[] | undefined,
): { pinned: SidebarEntry<T>[]; others: SidebarListEntry<T>[] } {
  if (frozen)
    return { pinned: local.pinned, others: orderRooms([...local.others, ...remote], frozen) };
  const others: SidebarListEntry<T>[] = [...local.others];
  const sorted = [...remote].sort(
    (a, b) => activityOf(b).at - activityOf(a).at || a.id.localeCompare(b.id),
  );
  for (const entry of sorted) {
    const me = activityOf(entry);
    let index = others.length;
    for (let at = 0; at < others.length; at++) {
      if (before(me, activityOf(others[at]!))) {
        index = at;
        break;
      }
    }
    others.splice(index, 0, entry);
  }
  return { pinned: local.pinned, others };
}

/** 比房间名用：去掉首尾空白，不分大小写、全半角（「Build」和「build」在侧栏里一样容易看混） */
function roomNameKey(name: string): string {
  return name.normalize("NFKC").trim().toLocaleLowerCase();
}

/**
 * 列表里和别的房间撞名的别人的房间：本机的（置顶的、飞书分组里的都算）、别的服务器上的同名房间都算。
 * 这些行在 ↗ 图标后写短服务器名才分得清是哪个；不撞名的只留图标。返回这些别人的房间的 id
 */
export function remoteNameClashes<T extends { name: string }>(entries: {
  pinned: readonly SidebarEntry<T>[];
  others: readonly SidebarListEntry<T>[];
}): Set<string> {
  const counts = new Map<string, number>();
  const add = (name: string) => {
    const key = roomNameKey(name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const entry of [...entries.pinned, ...entries.others]) {
    if (entry.kind === "group") entry.rooms.forEach((room) => add(room.name));
    else add(entry.room.name);
  }
  return new Set(
    entries.others
      .filter((entry) => entry.kind === "remote")
      .filter((entry) => (counts.get(roomNameKey(entry.room.name)) ?? 0) > 1)
      .map((entry) => entry.id),
  );
}
