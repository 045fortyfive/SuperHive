import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  isTaskDirectoryEntry,
  type RoomSummary,
  type WhiteboardEntry,
  type WhiteboardSlot,
} from "@superhive/protocol";
import { formatRelativeTime, whiteboardSlots } from "./whiteboard";
import { RoomPicker, roomPickerOptions } from "./activity-search";
import { SheetPanel } from "./sheet-panel";
import { Segmented } from "./segmented";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { getLocale, localized, t } from "./i18n";

/**
 * 「进展」大面板：所有房间白板上的当前事项排成四列看板，阻塞 → 进行中 → 已就绪 → 里程碑（和白板同一个顺序），
 * 每列从新到旧、自己纵向滚动。卡片只写摘要第一句和房间、登记人、时间；点一张在右侧详情栏看全文、分支、提交，
 * 从那里跳到房间里登记它的那条消息。外壳和「代码」「产物」「任务目录」一样是 SheetPanel，同时只开一个（App 管）。
 * 左侧栏「进展」图标、右侧「进展」顶上的「所有房间」都打开它。
 */

/** 里程碑是历史记录：先列最近这么多条，列底「显示更多」再加一批 */
export const OVERVIEW_MILESTONE_BATCH = 20;
/** 服务端每个房间最多带这么多条里程碑（app.ts OVERVIEW_MILESTONES）：到了就提示更早的去房间里看 */
const SERVER_MILESTONES_PER_ROOM = 10;

export type OverviewSection = {
  slot: WhiteboardSlot;
  label: string;
  /** 这一列的全部事项，从新到旧 */
  entries: WhiteboardEntry[];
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

/** 按白板的四栏分列，每列从新到旧 */
export function overviewSections(entries: readonly WhiteboardEntry[]): OverviewSection[] {
  return whiteboardSlots.map(({ slot, label }) => ({
    slot,
    label,
    entries: entries
      .filter((entry) => entry.slot === slot)
      .sort((first, second) => second.updatedAt.localeCompare(first.updatedAt)),
  }));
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

/**
 * 摘要的第一句（白板约定第一句先用人话说清是什么事），和后面的细节分开排。
 * 句末是中文的。！？；、换行，或后面跟空白（或到头）的英文 ! ? ;——「!2052」这种 MR 号不算句末
 */
export function splitSummary(summary: string): { head: string; rest: string } {
  const text = summary.trim();
  const end = /[。！？；]|[!?;](?=\s|$)|\n/.exec(text);
  if (!end || end.index === 0) return { head: text, rest: "" };
  const cut = end[0] === "\n" ? end.index : end.index + 1;
  return { head: text.slice(0, cut).trim(), rest: text.slice(cut).trim() };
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

/** 窄屏切换列的分段按钮上用短名字（列头用白板的全名） */
const shortLabels: Record<WhiteboardSlot, string> = localized(() => ({
  blocked: t("阻塞"),
  in_progress: t("进行中"),
  ready: t("已就绪"),
  milestone: t("里程碑"),
}));

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(getLocale(), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 窄屏一次只看一列：默认第一列有东西的（先阻塞，再进行中…），都空就进行中 */
function firstBusySlot(sections: readonly OverviewSection[]): WhiteboardSlot {
  return sections.find((section) => section.entries.length > 0)?.slot ?? "in_progress";
}

function OverviewCard({
  entry,
  roomName,
  showRoom,
  selected,
  now,
  onSelect,
}: {
  entry: WhiteboardEntry;
  roomName: string;
  /** 看全部房间时才写房间 */
  showRoom: boolean;
  selected: boolean;
  now: number;
  onSelect: (entry: WhiteboardEntry) => void;
}) {
  const { head } = splitSummary(entry.summary);
  return (
    <li>
      <button
        type="button"
        className={`overview-card${selected ? " selected" : ""}`}
        data-entry-id={entry.id}
        aria-pressed={selected}
        aria-controls={selected ? "overview-detail" : undefined}
        onClick={() => onSelect(entry)}
      >
        <span className="overview-card-title">{head}</span>
        <span className="overview-card-meta">
          {showRoom && <span className="overview-card-room"># {roomName}</span>}
          <span className="overview-card-author">{entry.authorName}</span>
          <time dateTime={entry.updatedAt}>{formatRelativeTime(entry.updatedAt, now)}</time>
        </span>
      </button>
    </li>
  );
}

/** 右侧详情栏：完整摘要、房间、登记人、时间、分支、提交、能解除阻塞的，以及跳到房间里登记它的那段 */
function OverviewDetail({
  entry,
  roomName,
  now,
  onOpen,
  onClose,
}: {
  entry: WhiteboardEntry;
  roomName: string;
  now: number;
  onOpen: (entry: WhiteboardEntry) => void;
  onClose: () => void;
}) {
  const { head, rest } = splitSummary(entry.summary);
  const slotLabel = whiteboardSlots.find(({ slot }) => slot === entry.slot)?.label;
  return (
    <aside
      id="overview-detail"
      className={`overview-detail ${entry.slot}`}
      aria-label={t("事项详情")}
    >
      <header className="overview-detail-header">
        <span className="overview-detail-slot">
          <span className={`whiteboard-slot-dot ${entry.slot}`} aria-hidden="true" />
          {slotLabel}
        </span>
        <code className="overview-detail-key">{entry.key}</code>
        <IconButton label={t("关闭详情")} onClick={onClose}>
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </IconButton>
      </header>
      <div className="overview-detail-scroll">
        <h3 className="overview-detail-title">{head}</h3>
        {rest && <p className="overview-detail-rest">{rest}</p>}
        <div className="overview-detail-actions">
          <Button size="sm" onClick={() => onOpen(entry)}>
            {entry.messageId
              ? t("跳到 # {0} 里的这段", { 0: roomName })
              : t("打开 # {0} 的进展", { 0: roomName })}
          </Button>
        </div>
        <dl className="overview-detail-info">
          <dt>{t("房间")}</dt>
          <dd># {roomName}</dd>
          <dt>{t("登记人")}</dt>
          <dd>{entry.authorName}</dd>
          <dt>{t("更新于")}</dt>
          <dd>
            {formatDateTime(entry.updatedAt)}
            <span className="overview-detail-muted">
              {" · "}
              {formatRelativeTime(entry.updatedAt, now)}
            </span>
          </dd>
          {entry.mergedAt && (
            <>
              <dt>{t("合入于")}</dt>
              <dd>{formatDateTime(entry.mergedAt)}</dd>
            </>
          )}
          {entry.repo && (
            <>
              <dt>{t("仓库")}</dt>
              <dd className="overview-detail-code">{entry.repo}</dd>
            </>
          )}
          {entry.branch && (
            <>
              <dt>{t("分支")}</dt>
              <dd className="overview-detail-code">{entry.branch}</dd>
            </>
          )}
          {entry.commit && (
            <>
              <dt>{t("提交号")}</dt>
              <dd className="overview-detail-code">{entry.commit}</dd>
            </>
          )}
          {entry.unblocks.length > 0 && (
            <>
              <dt>{t("解除阻塞")}</dt>
              <dd>{entry.unblocks.join(t("、"))}</dd>
            </>
          )}
        </dl>
      </div>
    </aside>
  );
}

/**
 * entries 是请求者能看到的所有房间的事项（use-whiteboard-overview）；initialRoomId 是打开时先筛的房间
 * （右侧栏「所有房间」打开时是当前房间），不给看全部房间。onOpen 跳到登记它的那条消息（由 App 关面板）。
 */
export function ProgressOverviewPanel({
  entries,
  rooms,
  currentRoomId,
  initialRoomId,
  status,
  onOpen,
  onRetry,
  onClose,
}: {
  entries: ReadonlyMap<string, WhiteboardEntry>;
  rooms: readonly RoomSummary[];
  currentRoomId?: string | undefined;
  initialRoomId?: string | undefined;
  status: "idle" | "loading" | "ready" | "error";
  onOpen: (entry: WhiteboardEntry) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [roomId, setRoomId] = useState(initialRoomId ?? "");
  const [selectedId, setSelectedId] = useState<string>();
  const [milestoneLimit, setMilestoneLimit] = useState(OVERVIEW_MILESTONE_BATCH);
  const [now, setNow] = useState(() => Date.now());
  const boardRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    setMilestoneLimit(OVERVIEW_MILESTONE_BATCH);
  }, [roomId]);

  const names = new Map(rooms.map((room) => [room.id, room.name]));
  const roomName = (id: string) => names.get(id) ?? id;
  const visible = overviewEntries(entries.values(), rooms, roomId);
  const sections = overviewSections(visible);
  const allRooms = !roomId;
  // 选中的事项被归档、移走或筛掉了，详情栏跟着收起；换栏（进行中 → 已就绪）的照旧选着
  const selected = selectedId ? visible.find((entry) => entry.id === selectedId) : undefined;
  /** 窄屏一次只看一列：人选过就按人选的，没选过跟着数据走 */
  const [mobileSlot, setMobileSlot] = useState<WhiteboardSlot>();
  const activeSlot = mobileSlot ?? firstBusySlot(sections);

  const picker = roomPickerOptions(rooms, currentRoomId, roomId);
  const currentRoom = rooms.find((room) => room.id === currentRoomId && !room.archivedAt);

  const cardFor = (id: string) =>
    boardRef.current?.querySelector<HTMLButtonElement>(`.overview-card[data-entry-id="${id}"]`);

  // 选中的那条不在了（归档、筛掉）：忘掉它；焦点原来在详情栏里的放回面板，Esc 照样能关
  useEffect(() => {
    if (!selectedId || selected) return;
    setSelectedId(undefined);
    if (!panelRef.current?.contains(document.activeElement))
      panelRef.current?.focus({ preventScroll: true });
  }, [selectedId, selected]);

  // 详情栏打开、换了一张：看板变窄后选中的卡片可能被挤到右边看不见，横向滚过去（只滚看板和那一列）
  useEffect(() => {
    if (!selected) return;
    cardFor(selected.id)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected?.id]);

  /** 关详情栏，焦点回到选中的那张卡片（不在了就回到面板），键盘接着能用 */
  const closeDetail = () => {
    const card = selectedId ? cardFor(selectedId) : undefined;
    setSelectedId(undefined);
    (card ?? panelRef.current)?.focus({ preventScroll: true });
  };

  const select = (entry: WhiteboardEntry) =>
    setSelectedId((current) => (current === entry.id ? undefined : entry.id));

  /** ↑↓ 在一列里换卡片，←→ 换到相邻一列的同一行；详情栏开着时跟着换 */
  const onBoardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const card = (event.target as HTMLElement).closest<HTMLButtonElement>(".overview-card");
    if (!card || !boardRef.current) return;
    const columns = [...boardRef.current.querySelectorAll<HTMLElement>(".overview-column")]
      // 窄屏只显示一列：藏起来的列跳过
      .filter((column) => getComputedStyle(column).display !== "none")
      .map((column) => [...column.querySelectorAll<HTMLButtonElement>(".overview-card")])
      .filter((cards) => cards.length > 0);
    const column = columns.findIndex((cards) => cards.includes(card));
    if (column < 0) return;
    const row = columns[column]!.indexOf(card);
    let next: HTMLButtonElement | undefined;
    if (event.key === "ArrowDown") next = columns[column]![row + 1];
    else if (event.key === "ArrowUp") next = columns[column]![row - 1];
    else {
      const target = columns[column + (event.key === "ArrowRight" ? 1 : -1)];
      next = target?.[Math.min(row, target.length - 1)];
    }
    event.preventDefault();
    if (!next) return;
    next.focus();
    const id = next.dataset.entryId;
    if (selected && id) setSelectedId(id);
  };

  const filters = !picker.hidden && (
    <div className="overview-filters" role="group" aria-label={t("筛选")}>
      <RoomPicker options={picker.options} roomId={roomId} onRoomChange={setRoomId} />
      {currentRoom && roomId !== currentRoom.id && (
        <Button
          variant="ghost"
          size="sm"
          className="overview-filter-shortcut"
          onClick={() => setRoomId(currentRoom.id)}
        >
          {t("只看当前房间")}
        </Button>
      )}
      {roomId && (
        <Button
          variant="ghost"
          size="sm"
          className="overview-filter-shortcut"
          onClick={() => setRoomId("")}
        >
          {t("看全部房间")}
        </Button>
      )}
    </div>
  );

  let body;
  if (visible.length === 0) {
    body =
      status === "error" ? (
        <div className="overview-status" role="alert">
          <p>{t("没能读到各房间的进展。")}</p>
          <Button size="sm" onClick={onRetry}>
            {t("重试")}
          </Button>
        </div>
      ) : status !== "ready" ? (
        <p className="overview-status" role="status">
          {t("正在读取各房间的进展…")}
        </p>
      ) : (
        <div className="overview-status">
          <strong>
            {allRooms
              ? t("所有房间的白板都还是空的")
              : t("# {0} 的白板还是空的", { 0: roomName(roomId) })}
          </strong>
          <p>{t("Agent 用 hive_board_update 登记进行中的工作、阻塞和里程碑后，会出现在这里。")}</p>
        </div>
      );
  } else {
    body = (
      <>
        <Segmented
          className="overview-column-switch"
          aria-label={t("看哪一列")}
          value={activeSlot}
          options={sections.map((section) => ({
            value: section.slot,
            label: `${shortLabels[section.slot]} ${section.entries.length}`,
          }))}
          onChange={setMobileSlot}
        />
        <div ref={boardRef} className="overview-board" onKeyDown={onBoardKeyDown}>
          {sections.map((section) => {
            const milestone = section.slot === "milestone";
            const total = section.entries.length;
            const shown = milestone ? section.entries.slice(0, milestoneLimit) : section.entries;
            const hidden = total - shown.length;
            const perRoom = new Map<string, number>();
            for (const entry of section.entries)
              perRoom.set(entry.roomId, (perRoom.get(entry.roomId) ?? 0) + 1);
            const capped =
              milestone &&
              hidden === 0 &&
              [...perRoom.values()].some((count) => count >= SERVER_MILESTONES_PER_ROOM);
            const headingId = `overview-column-${section.slot}`;
            return (
              <section
                key={section.slot}
                className={`overview-column ${section.slot}`}
                aria-labelledby={headingId}
                data-empty={total === 0 || undefined}
                data-active={section.slot === activeSlot}
              >
                <h3 id={headingId} className="overview-column-head">
                  <span className={`whiteboard-slot-dot ${section.slot}`} aria-hidden="true" />
                  <span className="overview-column-label">{section.label}</span>
                  <span className="overview-column-count">{total}</span>
                </h3>
                {total === 0 ? (
                  <p className="overview-empty">{emptyText(section.slot)}</p>
                ) : (
                  <div className="overview-column-scroll">
                    <ul className="overview-cards">
                      {shown.map((entry) => (
                        <OverviewCard
                          key={entry.id}
                          entry={entry}
                          roomName={roomName(entry.roomId)}
                          showRoom={allRooms}
                          selected={entry.id === selected?.id}
                          now={now}
                          onSelect={select}
                        />
                      ))}
                    </ul>
                    {hidden > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="overview-more"
                        onClick={() =>
                          setMilestoneLimit((limit) => limit + OVERVIEW_MILESTONE_BATCH)
                        }
                      >
                        {t("显示更多（还有 {0} 条）", { 0: hidden })}
                      </Button>
                    )}
                    {capped && (
                      <p className="overview-hint">
                        {t("每个房间只列最近 10 条里程碑，更早的到房间的「进展」里看。")}
                      </p>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </>
    );
  }

  return (
    <SheetPanel
      storageKey="superhive.progress"
      className="overview-sheet"
      icon={<Icon name="board" size={16} />}
      title={t("进展")}
      headerExtra={filters}
      closeLabel={t("关闭进展面板")}
      panelRef={panelRef}
      onEscape={() => {
        if (!selected) return false;
        closeDetail();
        return true;
      }}
      onClose={onClose}
    >
      <div className={`overview-layout${selected ? " with-detail" : ""}`}>
        <div className="overview-main">{body}</div>
        {selected && (
          <OverviewDetail
            entry={selected}
            roomName={roomName(selected.roomId)}
            now={now}
            onOpen={onOpen}
            onClose={closeDetail}
          />
        )}
      </div>
    </SheetPanel>
  );
}
