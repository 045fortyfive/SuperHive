import { useEffect, useState } from "react";
import {
  isTaskDirectoryEntry,
  type RoomSummary,
  type WhiteboardEntry,
  type WhiteboardSlot,
} from "@superhive/protocol";
import { formatRelativeTime, whiteboardSlots } from "./whiteboard";
import { Tooltip } from "./tooltip";
import { Button } from "./button";
import { t } from "./i18n";

/**
 * 「所有房间的进展」：左侧大面板（activity.tsx）里的一个视图。每个房间白板上的当前事项按
 * 阻塞 → 进行中 → 已就绪 → 里程碑 分组（和白板同一个顺序）；看全部房间时每组里再按房间分小组，
 * 最近有动静的房间在前。点一条跳到那个房间里登记它时的那条消息。
 */

/** 全部房间时，每个房间在每组里先列几条，其余收在「还有 N 条」里 */
export const OVERVIEW_ROOM_PREVIEW = 3;
/** 里程碑是历史记录：默认只列最近几条，可以展开 */
export const OVERVIEW_MILESTONE_PREVIEW = 5;

export type OverviewRoomGroup = { roomId: string; entries: WhiteboardEntry[] };
export type OverviewSection = {
  slot: WhiteboardSlot;
  label: string;
  /** 这一组的全部事项，从新到旧 */
  entries: WhiteboardEntry[];
  /** 按房间分的小组，最近有动静的房间在前 */
  rooms: OverviewRoomGroup[];
};

/**
 * 总览里算数的事项：当前事项（不含归档、任务目录登记），房间没归档；
 * roomId 不为空时只看这个房间（筛着一个已归档的房间也照样列）
 */
export function overviewEntries(
  entries: Iterable<WhiteboardEntry>,
  rooms: readonly RoomSummary[],
  roomId = "",
): WhiteboardEntry[] {
  const archived = new Set(rooms.filter((room) => room.archivedAt).map((room) => room.id));
  return [...entries].filter(
    (entry) =>
      !entry.archivedAt &&
      !isTaskDirectoryEntry(entry) &&
      (roomId ? entry.roomId === roomId : !archived.has(entry.roomId)),
  );
}

export function overviewSections(entries: readonly WhiteboardEntry[]): OverviewSection[] {
  return whiteboardSlots.map(({ slot, label }) => {
    const list = entries
      .filter((entry) => entry.slot === slot)
      .sort((first, second) => second.updatedAt.localeCompare(first.updatedAt));
    const byRoom = new Map<string, WhiteboardEntry[]>();
    for (const entry of list) {
      const group = byRoom.get(entry.roomId);
      if (group) group.push(entry);
      else byRoom.set(entry.roomId, [entry]);
    }
    // list 从新到旧，Map 按第一次出现的顺序：最近有动静的房间自然在前
    const rooms = [...byRoom].map(([roomId, roomEntries]) => ({ roomId, entries: roomEntries }));
    return { slot, label, entries: list, rooms };
  });
}

/** 侧栏「进展」入口上的数：所有没归档房间里的阻塞、进行中 */
export function overviewCounts(
  entries: Iterable<WhiteboardEntry>,
  rooms: readonly RoomSummary[],
): { blocked: number; inProgress: number } {
  let blocked = 0;
  let inProgress = 0;
  for (const entry of overviewEntries(entries, rooms)) {
    if (entry.slot === "blocked") blocked += 1;
    else if (entry.slot === "in_progress") inProgress += 1;
  }
  return { blocked, inProgress };
}

/** 摘要的第一句（白板约定第一句先用人话说清是什么事），和后面的细节分开排 */
export function splitSummary(summary: string): { head: string; rest: string } {
  const text = summary.trim();
  const head = /^[^。！？!?；;\n]+[。！？!?；;]?/.exec(text)?.[0] ?? text;
  return { head: head.trim(), rest: text.slice(head.length).trim() };
}

function shortCommit(commit: string): string {
  return /^[0-9a-f]{12,}$/i.test(commit) ? commit.slice(0, 7) : commit;
}

function emptyText(slot: WhiteboardSlot): string {
  switch (slot) {
    case "blocked":
      return t("没有卡住的事");
    case "in_progress":
      return t("现在没有进行中的工作");
    case "ready":
      return t("没有做完待接手的成果");
    default:
      return t("最近几天没有里程碑");
  }
}

function OverviewEntry({
  entry,
  roomName,
  now,
  onOpen,
}: {
  entry: WhiteboardEntry;
  roomName: string;
  now: number;
  onOpen: (entry: WhiteboardEntry) => void;
}) {
  const { head, rest } = splitSummary(entry.summary);
  const where = entry.messageId
    ? t("点击跳到 # {0} 里的这段", { 0: roomName })
    : t("点击打开 # {0} 的进展", { 0: roomName });
  return (
    <li>
      <Tooltip content={rest.length > 60 ? `${entry.summary}\n\n${where}` : where}>
        <button
          type="button"
          className="overview-entry"
          data-entry-id={entry.id}
          onClick={() => onOpen(entry)}
        >
          <span className="overview-entry-text">
            <strong>{head}</strong>
            {rest && <span> {rest}</span>}
          </span>
          <span className="overview-entry-meta">
            <span>{entry.authorName}</span>
            <time dateTime={entry.updatedAt}>{formatRelativeTime(entry.updatedAt, now)}</time>
            {entry.branch && <code className="overview-entry-ref">{entry.branch}</code>}
            {entry.commit && (
              <code className="overview-entry-ref">{shortCommit(entry.commit)}</code>
            )}
            {entry.messageSeq !== undefined && <span>#{entry.messageSeq}</span>}
          </span>
        </button>
      </Tooltip>
    </li>
  );
}

function RoomGroup({
  slot,
  group,
  roomName,
  limit,
  now,
  onOpen,
}: {
  slot: WhiteboardSlot;
  group: OverviewRoomGroup;
  roomName: string;
  /** 先列几条；undefined 是全列 */
  limit: number | undefined;
  now: number;
  onOpen: (entry: WhiteboardEntry) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = limit === undefined || expanded ? group.entries : group.entries.slice(0, limit);
  const hidden = group.entries.length - shown.length;
  const headingId = `overview-${slot}-${group.roomId}`;
  return (
    <div className="overview-room" role="group" aria-labelledby={headingId}>
      <p className="overview-room-name" id={headingId}>
        <span className="overview-room-hash" aria-hidden="true">
          #
        </span>
        <span className="overview-room-label">{roomName}</span>
        <span className="overview-room-count" aria-label={t("{0} 条", { 0: group.entries.length })}>
          {group.entries.length}
        </span>
      </p>
      <div className="overview-room-body">
        <ul className="overview-entries">
          {shown.map((entry) => (
            <OverviewEntry
              key={entry.id}
              entry={entry}
              roomName={roomName}
              now={now}
              onOpen={onOpen}
            />
          ))}
        </ul>
        {limit !== undefined && group.entries.length > limit && (
          <Button
            size="sm"
            variant="ghost"
            className="overview-more"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? t("收起") : t("还有 {0} 条", { 0: hidden })}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * 面板内容。entries 是请求者能看到的所有房间的事项（use-whiteboard-overview），roomId 为空时看全部房间。
 * 全部房间时按房间分小组：每个房间在阻塞以外的组里先列 3 条；里程碑整组默认只列最近 5 条
 */
export function ProgressOverview({
  entries,
  rooms,
  roomId,
  status,
  onOpen,
  onRetry,
}: {
  entries: ReadonlyMap<string, WhiteboardEntry>;
  rooms: readonly RoomSummary[];
  roomId: string;
  status: "idle" | "loading" | "ready" | "error";
  onOpen: (entry: WhiteboardEntry) => void;
  onRetry: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [allMilestones, setAllMilestones] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setAllMilestones(false), [roomId]);
  const names = new Map(rooms.map((room) => [room.id, room.name]));
  const roomName = (id: string) => names.get(id) ?? id;
  const visible = overviewEntries(entries.values(), rooms, roomId);
  const sections = overviewSections(visible);
  const allRooms = !roomId;

  if (visible.length === 0) {
    if (status === "error")
      return (
        <div className="activity-empty overview-status" role="alert">
          <p>{t("没能读到各房间的进展。")}</p>
          <Button size="sm" onClick={onRetry}>
            {t("重试")}
          </Button>
        </div>
      );
    if (status !== "ready")
      return (
        <p className="activity-empty" role="status">
          {t("正在读取各房间的进展…")}
        </p>
      );
    return (
      <div className="activity-empty overview-status">
        <strong>
          {allRooms
            ? t("所有房间的白板都还是空的")
            : t("# {0} 的白板还是空的", { 0: roomName(roomId) })}
        </strong>
        <p>{t("Agent 用 hive_board_update 登记进行中的工作、阻塞和里程碑后，会出现在这里。")}</p>
      </div>
    );
  }

  return (
    <div className={`overview${allRooms ? " all-rooms" : ""}`}>
      {sections.map((section) => {
        const milestone = section.slot === "milestone";
        const total = section.entries.length;
        // 里程碑整组只列最近几条：先截再分房间
        const capped =
          milestone && !allMilestones && total > OVERVIEW_MILESTONE_PREVIEW
            ? overviewSections(section.entries.slice(0, OVERVIEW_MILESTONE_PREVIEW)).find(
                (item) => item.slot === "milestone",
              )!
            : section;
        const headingId = `overview-slot-${section.slot}`;
        return (
          <section
            key={section.slot}
            className={`overview-slot ${section.slot}`}
            aria-labelledby={headingId}
            data-empty={total === 0 || undefined}
          >
            <h3 id={headingId} className="overview-slot-heading">
              <span className="whiteboard-slot-dot" aria-hidden="true" />
              {section.label}
              <span className="overview-slot-count">{total}</span>
            </h3>
            {total === 0 ? (
              <p className="overview-empty">{emptyText(section.slot)}</p>
            ) : allRooms ? (
              capped.rooms.map((group) => (
                <RoomGroup
                  key={group.roomId}
                  slot={section.slot}
                  group={group}
                  roomName={roomName(group.roomId)}
                  // 阻塞都要看见；里程碑整组已经截过
                  limit={
                    section.slot === "blocked" || milestone ? undefined : OVERVIEW_ROOM_PREVIEW
                  }
                  now={now}
                  onOpen={onOpen}
                />
              ))
            ) : (
              <ul className="overview-entries">
                {capped.entries.map((entry) => (
                  <OverviewEntry
                    key={entry.id}
                    entry={entry}
                    roomName={roomName(entry.roomId)}
                    now={now}
                    onOpen={onOpen}
                  />
                ))}
              </ul>
            )}
            {milestone && total > OVERVIEW_MILESTONE_PREVIEW && (
              <Button
                size="sm"
                variant="ghost"
                className="overview-more"
                onClick={() => setAllMilestones((value) => !value)}
              >
                {allMilestones
                  ? t("只看最近 {0} 条", { 0: OVERVIEW_MILESTONE_PREVIEW })
                  : t("显示全部 {0} 条", { 0: total })}
              </Button>
            )}
            {milestone && allMilestones && (
              <p className="overview-hint">
                {t("每个房间只列最近 10 条里程碑，更早的到房间的「进展」里看。")}
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}
