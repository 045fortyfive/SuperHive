import type { Participant } from "./index.js";

function parsed(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * 最近活跃的时间：发消息、开始干活才算。连上、断开、重连只改 lastSeenAt，不算活跃——
 * 否则 Server 一重启，列表就变成 Agent 重连的先后（rd #12485）。
 * 旧版 Server 不报 lastActiveAt 时退回 lastSeenAt，都没有用加入时间
 */
function activityTimestamp(participant: Participant): number {
  return (
    parsed(participant.lastActiveAt) ??
    parsed(participant.lastSeenAt) ??
    parsed(participant.joinedAt) ??
    0
  );
}

export function sortParticipantsByLastSeen(participants: readonly Participant[]): Participant[] {
  return [...participants].sort((left, right) => {
    const activityOrder = activityTimestamp(right) - activityTimestamp(left);
    if (activityOrder !== 0) return activityOrder;
    const leftName = left.username.toLowerCase();
    const rightName = right.username.toLowerCase();
    if (leftName !== rightName) return leftName < rightName ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}
