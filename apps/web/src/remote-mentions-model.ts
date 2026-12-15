/**
 * 别人房间里 @ 你的（块 C，本机 Hive 的后台连接收的）在侧栏和右下角怎么算。纯函数，hook 和测试共用。
 *
 * 本机 Hive 给的有两样：每台一个「还没看的 @ 你的条数」（GuestServer.mentions，按你在那边的已读位置算），
 * 和最近 @ 你的摘要（GET /api/local/guest-rooms/mentions 加上 remote.mention 事件，含已经看过的）。
 * 新版本机 Hive 还给 mentionRooms（还没看的 @ 在哪几个房间），侧栏照它标。旧版本没有，只好估：
 * 这台还有没看的；摘要里有那个房间的；那个房间还有未读（看完了的房间里的 @ 一定看过了）；
 * 条数比这样的摘要少时，只标最新的那几条所在的房间（看过的 @ 之后那个房间又来了别的消息时会标错）。
 */
import type { GuestServer, RemoteMention } from "@superhive/protocol";
import type { RemoteServerGroup } from "./remote-servers-model";

/** 每台最多记多少条（和本机 Hive 一样） */
export const REMOTE_MENTIONS_PER_SERVER = 50;

/** 新来的并进记着的：同一台的同一条消息只留一条，新的在前，每台最多 50 条 */
export function mergeRemoteMentions(
  current: readonly RemoteMention[],
  incoming: readonly RemoteMention[],
): RemoteMention[] {
  if (incoming.length === 0) return current as RemoteMention[];
  const seen = new Set<string>();
  const perServer = new Map<string, number>();
  return [...incoming, ...current]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter((mention) => {
      const id = `${mention.key}/${mention.messageId}`;
      if (seen.has(id)) return false;
      seen.add(id);
      const count = perServer.get(mention.key) ?? 0;
      if (count >= REMOTE_MENTIONS_PER_SERVER) return false;
      perServer.set(mention.key, count + 1);
      return true;
    });
}

/** 这台上哪几个房间该标 @（见文件开头） */
export function remoteMentionRoomIds(
  server: GuestServer,
  mentions: readonly RemoteMention[],
): Set<string> {
  if (!server.key || server.mentions === 0 || server.status === "ended") return new Set();
  // 新版本地 Hive 直接说了是哪几个房间（按各房间的已读位置算的），不用估
  if (server.mentionRooms) return new Set(server.mentionRooms);
  const unread = new Set(server.rooms.filter((room) => room.unread).map((room) => room.id));
  const candidates = mentions.filter(
    (mention) => mention.key === server.key && unread.has(mention.roomId),
  );
  const unseen =
    server.mentions === undefined
      ? candidates
      : [...candidates]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, server.mentions);
  return new Set(unseen.map((mention) => mention.roomId));
}

/** 侧栏里别人的房间补上 @ 角标：本机 Hive 记着的那台，按上面认出来的房间 */
export function withRemoteMentions(
  groups: RemoteServerGroup[],
  hive: readonly GuestServer[],
  mentions: readonly RemoteMention[],
): RemoteServerGroup[] {
  if (mentions.length === 0 && !hive.some((server) => server.mentionRooms?.length)) return groups;
  const marked = new Map(
    hive.map((server) => [server.origin, remoteMentionRoomIds(server, mentions)]),
  );
  return groups.map((group) => {
    const rooms = marked.get(group.origin);
    if (!rooms?.size) return group;
    return {
      ...group,
      guest: group.guest.map((entry) =>
        rooms.has(entry.room.id) && !entry.room.mention
          ? { ...entry, room: { ...entry.room, mention: true } }
          : entry,
      ),
    };
  });
}

/**
 * 本机 Hive 记着的每一台都有后台连接（变了会推 guest-rooms.changed）：侧栏的轮询可以放宽。
 * 后台连接只连 full、basic 档的；太旧（legacy）、太新（too-new）的没有，未读只能靠轮询；
 * 本机 Hive 没开后台连接（旧版本、沙箱预览）时也不报还没看的条数。身份结束的不再变，不算
 */
export function hiveAllLinked(hive: readonly GuestServer[]): boolean {
  return hive.every(
    (server) =>
      server.status === "ended" ||
      ((server.tier === "full" || server.tier === "basic") && server.mentions !== undefined),
  );
}

/** 标题、开关上写的 Hive 名字：没起过名字的都叫 SuperHive（默认名），几台放在一起分不清，就写地址 */
export function hiveLabel(name: string | undefined, host: string): string {
  return name && name !== "SuperHive" ? name : host;
}

/** guest-rooms.changed 带来的一台换进列表（按编号认，没有编号的按地址；新的一台加在最后） */
export function replaceGuestServer(
  current: readonly GuestServer[] | undefined,
  server: GuestServer,
): GuestServer[] {
  const list = current ?? [];
  const index = list.findIndex((item) =>
    server.key && item.key ? item.key === server.key : item.origin === server.origin,
  );
  if (index < 0) return [...list, server];
  const next = [...list];
  next[index] = server;
  return next;
}

/** 房间从有未读变成没有了（在哪儿看过了）：这些房间的提示收起来 */
export function roomsJustRead(
  previous: readonly GuestServer[] | undefined,
  next: readonly GuestServer[] | undefined,
): Set<string> {
  const read = new Set<string>();
  if (!previous || !next) return read;
  const before = new Map<string, boolean>();
  for (const server of previous)
    for (const room of server.rooms) before.set(`${server.key}/${room.id}`, room.unread);
  for (const server of next) {
    if (!server.key) continue;
    for (const room of server.rooms) {
      const id = `${server.key}/${room.id}`;
      if (before.get(id) === true && !room.unread) read.add(id);
    }
  }
  return read;
}
