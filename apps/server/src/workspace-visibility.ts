import type { Participant, RoomSummary, ServerEvent } from "@superhive/protocol";

/**
 * 房主电脑上的路径（房间工作区、Agent 在本房间的工作目录、没用上的原因）只给能「查看工作区文件」的人看
 * （mac-book #1782）。这里是去掉它们的那几样纯函数；谁看不了由 app.ts 的 hidesWorkspace 定。
 *
 * Agent 的 workspace 整个拿掉（cwd 是必填的，留不下半个），「无沙箱」标记跟着没有；房间的 branch 不是路径，照给
 */
export function participantWithoutWorkspace(participant: Participant): Participant {
  if (!participant.workspace) return participant;
  const copy = { ...participant };
  delete copy.workspace;
  return copy;
}

export function roomWithoutWorkspace(room: RoomSummary): RoomSummary {
  if (room.workspace === undefined) return room;
  const copy = { ...room };
  delete copy.workspace;
  return copy;
}

/** 推给看不了路径的人的那一份：事件里带着路径时返回去掉路径的副本，不带时返回 undefined（照原样发） */
export function eventWithoutWorkspace(event: ServerEvent): ServerEvent | undefined {
  if (event.type === "presence.changed" && event.participant.workspace)
    return { ...event, participant: participantWithoutWorkspace(event.participant) };
  if (event.type === "rooms.changed" && event.room.workspace !== undefined)
    return { ...event, room: roomWithoutWorkspace(event.room) };
  return undefined;
}
