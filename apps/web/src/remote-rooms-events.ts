/**
 * 本机 Hive 推给房主页面的两种「别人的房间」事件（块 C，后台连接收到的）：
 * - guest-rooms.changed：一台对方服务器的房间、未读、还没看的 @ 条数变了，带这一台的全量；
 * - remote.mention：实时收到一条 @ 你的。
 * use-room-connection 只在管全局的那条连接（scope "all"）上转过来；侧栏（useRemoteServers）和右下角提示
 * （remote-mentions.tsx）各自订阅，和附近的 SuperHive 的 nearby-api 一个样子。
 * 本机 Hive 已经按 serverEventSchema 校验过，这里转之前再按各自的格式核一遍：名字、正文只当纯文本显示。
 */
import {
  guestRoomsChangedEventSchema,
  remoteMentionEventSchema,
  type GuestRoomsChangedEvent,
  type RemoteMentionEvent,
} from "@superhive/protocol";

export type RemoteRoomsEvent = GuestRoomsChangedEvent | RemoteMentionEvent;

export function isRemoteRoomsEvent(event: { type: string }): event is RemoteRoomsEvent {
  return event.type === "guest-rooms.changed" || event.type === "remote.mention";
}

const listeners = new Set<(event: RemoteRoomsEvent) => void>();

/** 收到过这两种事件：本机 Hive 够新、开着后台连接，侧栏的轮询可以放宽（见 useRemoteServers） */
let heard = false;

export function emitRemoteRoomsEvent(event: RemoteRoomsEvent): void {
  const parsed =
    event.type === "guest-rooms.changed"
      ? guestRoomsChangedEventSchema.safeParse(event)
      : remoteMentionEventSchema.safeParse(event);
  if (!parsed.success) return;
  heard = true;
  for (const listener of listeners) listener(parsed.data);
}

export function onRemoteRoomsEvent(listener: (event: RemoteRoomsEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function remoteRoomsEventsHeard(): boolean {
  return heard;
}

/** 测试用：清掉订阅和「收到过」 */
export function resetRemoteRoomsEvents(): void {
  listeners.clear();
  heard = false;
}
