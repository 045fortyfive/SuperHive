import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Invocation, Schedule } from "@superhive/protocol";
import { AppDialog } from "./app-dialog";
import { getLocale, t } from "./i18n";
import { Tooltip } from "./tooltip";
import { Button } from "./button";
import { confirmAction } from "./confirm-dialog";
import { formatRelativeTime } from "./whiteboard";

export function upsertSchedule(
  current: ReadonlyMap<string, Schedule>,
  schedule: Schedule,
): Map<string, Schedule> {
  const existing = current.get(schedule.id);
  if (existing && existing.updatedAt > schedule.updatedAt) return current as Map<string, Schedule>;
  const next = new Map(current);
  next.set(schedule.id, schedule);
  return next;
}

/** 还没发出、仍可取消（或正在发出）的定时任务 */
export function isPendingSchedule(schedule: Schedule): boolean {
  return schedule.status === "scheduled" || schedule.status === "firing";
}

/** 已结束、但结果要人看一眼的：没能发出、已错过、失败、等人处理……（只回 NO_REPLY 的「无新动态」算正常结束） */
export function scheduleNeedsAttention(
  schedule: Schedule,
  invocation: Invocation | undefined,
): boolean {
  return (
    !isPendingSchedule(schedule) && scheduleState(schedule, invocation, true).tone === "attention"
  );
}

export type ScheduleTone = "pending" | "active" | "attention" | "done" | "muted";

/**
 * 面向人的状态：发出以后以触发的调用为准（排队、执行中、等人处理、结果未知……），
 * 不把「这一轮跑完了」当成「任务成功了」——没能发出、失败、结果未知单独标出来；只回 NO_REPLY 记为「无新动态」，算正常结束。
 */
export function scheduleState(
  schedule: Schedule,
  invocation: Invocation | undefined,
  agentOnline: boolean,
): { label: string; tone: ScheduleTone } {
  switch (schedule.status) {
    case "scheduled":
      return { label: t("待执行"), tone: "pending" };
    case "firing":
      return { label: t("正在发出"), tone: "active" };
    case "missed":
      return { label: t("已错过"), tone: "attention" };
    case "cancelled":
      return { label: t("已取消"), tone: "muted" };
    case "failed":
      return { label: t("没能发出"), tone: "attention" };
    case "fired":
      break;
  }
  if (!invocation) return { label: t("已发出"), tone: "muted" };
  switch (invocation.status) {
    case "queued":
      return agentOnline
        ? { label: t("排队中"), tone: "active" }
        : { label: t("等待 Agent 上线"), tone: "pending" };
    case "running":
    case "cancelling":
      return { label: t("执行中"), tone: "active" };
    case "waiting_human":
      return { label: t("等人处理"), tone: "attention" };
    case "blocked":
      return { label: t("等待批准"), tone: "attention" };
    case "completed":
      return invocation.replyMessageId
        ? { label: t("已完成"), tone: "done" }
        : // 只回 NO_REPLY：Agent 判断这轮没有新动态，算正常结束，不醒目提示
          { label: t("无新动态"), tone: "done" };
    case "failed":
      return { label: t("失败"), tone: "attention" };
    case "timed_out":
      return { label: t("结果未知"), tone: "attention" };
    case "cancelled":
      return { label: t("已停止"), tone: "muted" };
  }
}

/** 绝对时间加时区（按任务登记的时区显示），例如「11月4日 00:07 · Asia/Shanghai」 */
export function formatScheduleTime(schedule: Schedule): string {
  let text: string;
  try {
    text = new Date(schedule.runAt).toLocaleString(getLocale(), {
      timeZone: schedule.timeZone,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    text = new Date(schedule.runAt).toLocaleString(getLocale());
  }
  return `${text} · ${schedule.timeZone}`;
}

/** 周期任务：「每 5 分钟 · 第 3 次 · 到 11月10日 20:00」；一次性的返回 undefined */
export function formatRepeat(schedule: Schedule): string | undefined {
  if (!schedule.everyMinutes || !schedule.until) return undefined;
  const every =
    schedule.everyMinutes % 60 === 0
      ? t("每 {0} 小时", { 0: schedule.everyMinutes / 60 })
      : t("每 {0} 分钟", { 0: schedule.everyMinutes });
  const until = formatScheduleTime({ ...schedule, runAt: schedule.until }).split(" · ")[0];
  return t("{0} · 第 {1} 次 · 到 {2}", { 0: every, 1: schedule.occurrence ?? 1, 2: until });
}

export function formatCountdown(iso: string, now: number): string {
  const minutes = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (minutes <= 0) return t("即将执行");
  if (minutes < 60) return t("{0} 分钟后", { 0: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return minutes % 60
      ? t("{0} 小时 {1} 分钟后", { 0: hours, 1: minutes % 60 })
      : t("{0} 小时后", { 0: hours });
  }
  return t("{0} 天后", { 0: Math.round(hours / 24) });
}

/**
 * 还没执行的定时任务，按执行时间从近到远。侧栏角标、弹窗 tab 上的数字和列表都用它，三处数字一致。
 * 周期任务算 1 个：到点时服务端先登记好下一次，正在发出的这一次和下一次会短暂并存，只留还能取消的那条。
 */
export function pendingSchedules(schedules: Iterable<Schedule>): Schedule[] {
  const bySeries = new Map<string, Schedule>();
  for (const schedule of schedules) {
    if (!isPendingSchedule(schedule)) continue;
    const key = schedule.seriesId ?? schedule.id;
    const kept = bySeries.get(key);
    if (!kept || (kept.status !== "scheduled" && schedule.status === "scheduled")) {
      bySeries.set(key, schedule);
    }
  }
  return [...bySeries.values()].sort((a, b) => a.runAt.localeCompare(b.runAt));
}

/**
 * 分组：「待执行」见 pendingSchedules；「已结束」按执行时间从新到旧，周期任务每一次单独一行。
 */
export function groupSchedules(schedules: Iterable<Schedule>) {
  const all = [...schedules];
  return {
    pending: pendingSchedules(all),
    history: all
      .filter((schedule) => !isPendingSchedule(schedule))
      .sort((a, b) => b.runAt.localeCompare(a.runAt)),
  };
}

/** 顶部房间 tab：只列有待执行任务的房间，当前房间排最前，其余按名称；数字是待执行数 */
export function scheduleRoomTabs(
  schedules: Iterable<Schedule>,
  roomName: (roomId: string) => string,
  currentRoomId: string,
): Array<{ id: string; name: string; pending: number }> {
  const byRoom = new Map<string, number>();
  for (const schedule of pendingSchedules(schedules)) {
    byRoom.set(schedule.roomId, (byRoom.get(schedule.roomId) ?? 0) + 1);
  }
  return [...byRoom]
    .map(([id, pending]) => ({ id, name: roomName(id), pending }))
    .sort((a, b) =>
      a.id === currentRoomId
        ? -1
        : b.id === currentRoomId
          ? 1
          : a.name.localeCompare(b.name, getLocale()),
    );
}

/**
 * 一行认得出是哪件事的标题：开头【…】里的那段；没有就取第一句，括号里的补充说明不要，
 * 「定时任务：重试推送……」这种冒号前只是个类别的取冒号后面。完整原文在展开后看。
 */
export function scheduleTitle(task: string): string {
  const text = task.replace(/^[\s⏰]+/u, "").trim();
  const bracket = /^【([^】]{1,80})】/u.exec(text);
  if (bracket?.[1]?.trim()) return bracket[1].trim();
  const plain = text
    .replace(/（[^（）]*）|\([^()]*\)/gu, "")
    .replace(/[（(][^]*$/u, "")
    .trim();
  const first =
    plain
      .split(/[。！？；\n]|[.!?;]\s/u)
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  const [head = "", ...rest] = first.split("：");
  const tail = rest.join("：").trim();
  const title = head.trim().length < 6 && tail ? tail : head.trim();
  return (title || text).slice(0, 80);
}

export interface ScheduleGroup {
  key: string;
  title: string;
  /** 保持传进来的顺序：待执行的从近到远，已结束的从新到旧 */
  items: Schedule[];
}

/**
 * 同一件事归成一组：同一个房间、同一个 Agent、同一个标题。
 * 周期任务每天拆成一个新周期（seriesId 不同）、每一次执行各占一条记录，按标题合起来才看得出是同一件事。
 */
export function groupByTask(schedules: readonly Schedule[]): ScheduleGroup[] {
  const groups = new Map<string, ScheduleGroup>();
  for (const schedule of schedules) {
    const title = scheduleTitle(schedule.task);
    const key = `${schedule.roomId}\u0000${schedule.agentName.toLocaleLowerCase()}\u0000${title}`;
    const group = groups.get(key);
    if (group) group.items.push(schedule);
    else groups.set(key, { key, title, items: [schedule] });
  }
  return [...groups.values()];
}

function dayKey(iso: string, timeZone: string): string {
  try {
    return new Date(iso).toLocaleDateString("en-CA", { timeZone });
  } catch {
    return new Date(iso).toDateString();
  }
}

/** 列表里的短时间：今天的只写钟点，别的天带日期；时区放在悬停提示和展开的详情里 */
function shortTime(schedule: Schedule, iso: string, now: number): string {
  const full = formatScheduleTime({ ...schedule, runAt: iso }).split(" · ")[0]!;
  if (dayKey(iso, schedule.timeZone) !== dayKey(new Date(now).toISOString(), schedule.timeZone)) {
    return full;
  }
  return t("今天 {0}", { 0: full.split(" ").at(-1)! });
}

/** 列表里一眼看的倒计时：一小时内到分钟，两天内到小时，再远按天；精确时间就在下面 */
function countdownShort(iso: string, now: number): string {
  const minutes = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (minutes <= 0) return t("即将执行");
  if (minutes < 60) return t("{0} 分钟后", { 0: minutes });
  if (minutes < 180 && minutes % 60) {
    return t("{0} 小时 {1} 分钟后", { 0: Math.floor(minutes / 60), 1: minutes % 60 });
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("{0} 小时后", { 0: hours });
  return t("{0} 天后", { 0: Math.round(hours / 24) });
}

/** 列表里周期的短写法：「每 30 分钟 · 到 23:59」，截止日期和执行日不是同一天才带日期 */
function repeatShort(schedule: Schedule): string | undefined {
  if (!schedule.everyMinutes || !schedule.until) return undefined;
  const every =
    schedule.everyMinutes % 60 === 0
      ? t("每 {0} 小时", { 0: schedule.everyMinutes / 60 })
      : t("每 {0} 分钟", { 0: schedule.everyMinutes });
  const until = formatScheduleTime({ ...schedule, runAt: schedule.until }).split(" · ")[0]!;
  const sameDay =
    dayKey(schedule.until, schedule.timeZone) === dayKey(schedule.runAt, schedule.timeZone);
  return t("{0} · 到 {1}", { 0: every, 1: sameDay ? until.split(" ").at(-1)! : until });
}

const ALL_ROOMS = "";
/** 已结束的先列这么多组，其余点「再看」 */
const HISTORY_PAGE = 12;
/** 展开一组已结束的，先列这么多次执行 */
const OCCURRENCE_PAGE = 8;

type StateOf = (schedule: Schedule) => { label: string; tone: ScheduleTone };

/**
 * 左侧「定时任务」入口打开的面板，和「Agent 任务」「故障」同款：
 * 顶部一行 tab 是「全部」和每个有待执行任务的房间。
 * 每件事一行：左边是多久后执行（最醒目），中间是标题和周期、执行人，右边是小操作；点标题展开原文和每一次。
 * 同一件事按天拆出的几个周期合成一行；已结束的收在底部，同一件事的多次执行也合成一行。
 */
export function SchedulesDialog({
  schedules,
  invocations,
  isAgentOnline,
  roomName,
  currentRoomId,
  onCancel,
  onJump,
  onOpenRoom,
  onClose,
}: {
  schedules: ReadonlyMap<string, Schedule>;
  invocations: ReadonlyMap<string, Invocation>;
  isAgentOnline: (schedule: Schedule, invocation: Invocation | undefined) => boolean;
  roomName: (roomId: string) => string;
  currentRoomId: string;
  onCancel: (schedule: Schedule) => Promise<void>;
  /** 跳到某个房间里的消息（触发消息或执行结果） */
  onJump: (roomId: string, messageId: string) => void;
  onOpenRoom: (roomId: string) => void;
  onClose: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const rooms = useMemo(
    () => scheduleRoomTabs(schedules.values(), roomName, currentRoomId),
    [currentRoomId, roomName, schedules],
  );
  // 打开时：当前房间有待执行的就选它，没有就选「全部」
  const [roomTab, setRoomTab] = useState(() =>
    rooms.some((room) => room.id === currentRoomId) ? currentRoomId : ALL_ROOMS,
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyAll, setHistoryAll] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string>();
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const idPrefix = useId();
  const tablistRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // 选中的房间没有待执行的了（刚取消、刚执行）就回到全部
  const selected = rooms.some((room) => room.id === roomTab) ? roomTab : ALL_ROOMS;
  const { pending: allPending, history: allHistory } = useMemo(
    () => groupSchedules(schedules.values()),
    [schedules],
  );
  const inTab = (schedule: Schedule) => selected === ALL_ROOMS || schedule.roomId === selected;
  const pendingGroups = groupByTask(allPending.filter(inTab));
  const historyGroups = groupByTask(allHistory.filter(inTab));
  const shownHistory = historyAll ? historyGroups : historyGroups.slice(0, HISTORY_PAGE);
  const showRoom = selected === ALL_ROOMS;
  const tabs = [
    { id: ALL_ROOMS, label: t("全部"), title: undefined, count: allPending.length },
    ...rooms.map((room) => ({
      id: room.id,
      label: `# ${room.name}`,
      title: room.name,
      count: room.pending,
    })),
  ];
  const tabId = (index: number) => `${idPrefix}-tab-${index}`;
  const panelId = `${idPrefix}-panel`;
  const historyId = `${idPrefix}-history`;
  const selectedIndex = Math.max(
    0,
    tabs.findIndex((tab) => tab.id === selected),
  );

  const invocationOf = (schedule: Schedule) =>
    schedule.invocationId ? invocations.get(schedule.invocationId) : undefined;
  const stateOf: StateOf = (schedule) => {
    const invocation = invocationOf(schedule);
    return scheduleState(schedule, invocation, isAgentOnline(schedule, invocation));
  };

  function selectTab(index: number) {
    const tab = tabs[index];
    if (!tab) return;
    setRoomTab(tab.id);
    const button = tablistRef.current?.ownerDocument.getElementById(tabId(index));
    button?.focus();
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function toggle(key: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  async function cancelOne(schedule: Schedule) {
    setCancelling((current) => new Set(current).add(schedule.id));
    try {
      await onCancel(schedule);
    } catch (reason) {
      setError(
        t("无法取消定时任务：{0}", {
          0: reason instanceof Error ? reason.message : String(reason),
        }),
      );
    } finally {
      setCancelling((current) => {
        const next = new Set(current);
        next.delete(schedule.id);
        return next;
      });
    }
  }

  /** 收不回、到点不再执行：先确认。一组里有几个周期时一起结束 */
  async function cancel(targets: Schedule[], title: string) {
    const items = targets.filter((schedule) => schedule.status === "scheduled");
    if (items.length === 0) return;
    const recurring = items.some((schedule) => schedule.everyMinutes);
    const confirmed = await confirmAction({
      title:
        items.length > 1
          ? t("结束「{0}」排好的 {1} 个？", { 0: title, 1: items.length })
          : recurring
            ? t("结束周期「{0}」？", { 0: title })
            : t("取消定时任务「{0}」？", { 0: title }),
      message:
        items.length > 1
          ? t("排好的这 {0} 个都不再执行，结束后不能恢复。", { 0: items.length })
          : recurring
            ? t("这个周期后面的都不再执行，结束后不能恢复。")
            : t("到点不再执行，取消后不能恢复。"),
      confirmLabel: recurring ? t("结束周期") : t("取消任务"),
      cancelLabel: t("保留"),
      danger: true,
    });
    if (!confirmed) return;
    setError(undefined);
    await Promise.all(items.map((schedule) => cancelOne(schedule)));
  }

  // 待执行和已结束里同一件事的标题一样，展开状态分开记
  const rowProps = (group: ScheduleGroup, section: "pending" | "ended") => ({
    group,
    id: `${idPrefix}-${group.items[0]!.id}`,
    open: expanded.has(`${section}:${group.key}`),
    onToggle: () => toggle(`${section}:${group.key}`),
    now,
    showRoom,
    roomName: roomName(group.items[0]!.roomId),
    currentRoom: group.items[0]!.roomId === currentRoomId,
    onOpenRoom: () => onOpenRoom(group.items[0]!.roomId),
    onJump: (messageId: string) => onJump(group.items[0]!.roomId, messageId),
    stateOf,
    invocationOf,
  });

  return (
    <AppDialog
      size="lg"
      className="schedules-dialog"
      title={t("定时任务")}
      toolbar={
        schedules.size > 0 && (
          <div
            ref={tablistRef}
            className="schedule-tabs"
            role="tablist"
            aria-label={t("按房间查看待执行的定时任务")}
            onKeyDown={(event) => {
              const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
              if (event.key === "Home") selectTab(0);
              else if (event.key === "End") selectTab(tabs.length - 1);
              else if (step) selectTab((selectedIndex + step + tabs.length) % tabs.length);
              else return;
              event.preventDefault();
            }}
          >
            {tabs.map((tab, index) => (
              <Tooltip key={tab.id || "all"} content={tab.title}>
                <button
                  type="button"
                  role="tab"
                  id={tabId(index)}
                  aria-selected={index === selectedIndex}
                  aria-controls={panelId}
                  aria-label={t("{0}，{1} 个待执行", { 0: tab.label, 1: tab.count })}
                  tabIndex={index === selectedIndex ? 0 : -1}
                  onClick={() => setRoomTab(tab.id)}
                >
                  <span className="schedule-tab-name">{tab.label}</span>
                  <span className="schedule-tab-count" aria-hidden="true">
                    {tab.count}
                  </span>
                </button>
              </Tooltip>
            ))}
          </div>
        )
      }
      bodyClassName="schedules-dialog-body"
      onClose={onClose}
    >
      {error && (
        <p className="settings-note error" role="alert">
          {error}
        </p>
      )}
      {schedules.size === 0 ? (
        <div className="whiteboard-empty">
          <strong>{t("还没有定时任务")}</strong>
          <p>
            {t("让 Agent 「到点做某件事」时，它会用")} <code>hive_schedule_create</code>{" "}
            {t("登记在这里：到点后服务端发消息唤醒它，关掉网页、重启 Server 都不影响。")}
          </p>
        </div>
      ) : (
        <div
          className="schedules"
          id={panelId}
          role="tabpanel"
          aria-labelledby={tabId(selectedIndex)}
        >
          {pendingGroups.length > 0 ? (
            <ul className="schedule-list" aria-label={t("待执行")}>
              {pendingGroups.map((group) => (
                <PendingRow
                  {...rowProps(group, "pending")}
                  key={group.key}
                  cancelling={group.items.some((schedule) => cancelling.has(schedule.id))}
                  isCancelling={(schedule) => cancelling.has(schedule.id)}
                  onCancel={(targets) => void cancel(targets, group.title)}
                />
              ))}
            </ul>
          ) : (
            <p className="schedules-empty">
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                <path d="M20 6 9 17l-5-5" />
              </svg>
              <strong>{t("没有待执行的定时任务")}</strong>
            </p>
          )}
          {historyGroups.length > 0 && (
            <section className="schedules-history">
              <button
                type="button"
                className="schedules-history-toggle"
                aria-expanded={historyOpen}
                aria-controls={historyId}
                onClick={() => setHistoryOpen((open) => !open)}
              >
                <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                  <path d="m9 6 6 6-6 6" />
                </svg>
                {t("已结束 {0} 条", { 0: historyGroups.length })}
              </button>
              <ul
                id={historyId}
                className="schedule-list ended"
                aria-label={t("已结束")}
                hidden={!historyOpen}
              >
                {historyOpen &&
                  shownHistory.map((group) => (
                    <HistoryRow {...rowProps(group, "ended")} key={group.key} />
                  ))}
              </ul>
              {historyOpen && historyGroups.length > shownHistory.length && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="schedule-more-button"
                  onClick={() => setHistoryAll(true)}
                >
                  {t("再看 {0} 条", { 0: historyGroups.length - shownHistory.length })}
                </Button>
              )}
            </section>
          )}
        </div>
      )}
    </AppDialog>
  );
}

interface RowProps {
  group: ScheduleGroup;
  id: string;
  open: boolean;
  onToggle: () => void;
  now: number;
  showRoom: boolean;
  roomName: string;
  currentRoom: boolean;
  onOpenRoom: () => void;
  onJump: (messageId: string) => void;
  stateOf: StateOf;
  invocationOf: (schedule: Schedule) => Invocation | undefined;
}

function Chevron() {
  return (
    <svg className="schedule-chevron" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function RoomLink({
  roomName,
  currentRoom,
  onOpenRoom,
}: Pick<RowProps, "roomName" | "currentRoom" | "onOpenRoom">) {
  return (
    <Tooltip content={currentRoom ? t("当前房间") : t("去这个房间")}>
      <button
        type="button"
        className="schedule-room"
        aria-label={t("打开房间 {0}", { 0: roomName })}
        aria-current={currentRoom ? "page" : undefined}
        onClick={onOpenRoom}
      >
        # {roomName}
      </button>
    </Tooltip>
  );
}

/** 标题按钮：点了展开原文；悬停能看到完整标题 */
function TitleButton({ group, id, open, onToggle }: RowProps) {
  return (
    <button
      type="button"
      className="schedule-title-button"
      aria-expanded={open}
      aria-controls={id}
      onClick={onToggle}
    >
      <span className="schedule-title" title={group.title}>
        {group.title}
      </span>
      <Chevron />
    </button>
  );
}

/** 展开后：任务原文、说明、谁登记谁执行、在哪个时区 */
function TaskDetail({
  schedule,
  invocation,
  attention,
  onJump,
}: {
  schedule: Schedule;
  invocation: Invocation | undefined;
  attention: boolean;
  onJump: (messageId: string) => void;
}) {
  const detail = schedule.detail ?? (attention ? invocation?.detail : undefined);
  return (
    <>
      <p className="schedule-task">{schedule.task}</p>
      {detail && <p className="schedule-note">{detail}</p>}
      <p className="schedule-facts">
        <span>{formatScheduleTime(schedule)}</span>
        {formatRepeat(schedule) && <span>{formatRepeat(schedule)}</span>}
        <span>
          {t("{0} 执行 · {1} 发起", { 0: schedule.agentName, 1: schedule.requesterName })}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="schedule-origin"
          onClick={() => onJump(schedule.originMessageId)}
        >
          {t("登记时的消息")}
        </Button>
      </p>
    </>
  );
}

function PendingRow(
  props: RowProps & {
    cancelling: boolean;
    isCancelling: (schedule: Schedule) => boolean;
    onCancel: (targets: Schedule[]) => void;
  },
) {
  const { group, id, open, now, showRoom, stateOf, invocationOf, onJump, onCancel } = props;
  const next = group.items[0]!;
  const later = group.items.slice(1);
  const state = stateOf(next);
  const repeat = repeatShort(next);
  const cancellable = group.items.some((schedule) => schedule.status === "scheduled");
  const recurring = group.items.some((schedule) => schedule.everyMinutes);
  const soon = new Date(next.runAt).getTime() - now < 10 * 60_000;
  return (
    <li className="schedule-row" data-schedule-id={next.id} data-open={open || undefined}>
      <p className={`schedule-when${soon ? " soon" : ""}`}>
        <span className="schedule-countdown">
          {next.status === "scheduled" ? countdownShort(next.runAt, now) : state.label}
        </span>
        <time dateTime={next.runAt} title={formatScheduleTime(next)}>
          {shortTime(next, next.runAt, now)}
        </time>
      </p>
      <div className="schedule-main">
        <TitleButton {...props} />
        <p className="schedule-meta">
          {repeat && <span>{repeat}</span>}
          {later.length > 0 && (
            <span className="schedule-later">{t("后面还有 {0} 个", { 0: later.length })}</span>
          )}
          {showRoom && <RoomLink {...props} />}
          <span>{next.agentName}</span>
        </p>
      </div>
      <div className="schedule-row-actions">
        {next.status !== "scheduled" && (
          <span className={`schedule-state ${state.tone}`}>{state.label}</span>
        )}
        {cancellable && (
          <Tooltip
            content={
              later.length > 0
                ? t("这件事排好的 {0} 个都结束", { 0: group.items.length })
                : recurring
                  ? t("取消后整个周期结束，后面的不再执行")
                  : undefined
            }
          >
            <Button
              variant="ghost"
              size="sm"
              className="schedule-cancel"
              loading={props.cancelling}
              aria-label={t("取消定时任务：{0}", { 0: group.title })}
              onClick={() => onCancel(group.items)}
            >
              {later.length > 0 ? t("全部结束") : recurring ? t("结束周期") : t("取消")}
            </Button>
          </Tooltip>
        )}
      </div>
      {open && (
        <div className="schedule-detail" id={id}>
          <TaskDetail
            schedule={next}
            invocation={invocationOf(next)}
            attention={state.tone === "attention"}
            onJump={onJump}
          />
          {later.length > 0 && (
            <ul className="schedule-occurrences" aria-label={t("排好的时间")}>
              {group.items.map((schedule) => (
                <li key={schedule.id}>
                  <time dateTime={schedule.runAt} title={formatScheduleTime(schedule)}>
                    {shortTime(schedule, schedule.runAt, now)}
                  </time>
                  <span className="schedule-occurrence-sub">
                    {schedule.status === "scheduled"
                      ? countdownShort(schedule.runAt, now)
                      : stateOf(schedule).label}
                  </span>
                  <span className="schedule-occurrence-sub">{repeatShort(schedule)}</span>
                  {schedule.status === "scheduled" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="schedule-cancel"
                      loading={props.isCancelling(schedule)}
                      aria-label={t("结束 {0} 这一个", {
                        0: shortTime(schedule, schedule.runAt, now),
                      })}
                      onClick={() => onCancel([schedule])}
                    >
                      {schedule.everyMinutes ? t("结束周期") : t("取消")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

function HistoryRow(props: RowProps) {
  const { group, id, open, now, showRoom, stateOf, invocationOf, onJump } = props;
  const [all, setAll] = useState(false);
  const latest = group.items[0]!;
  const state = stateOf(latest);
  const latestInvocation = invocationOf(latest);
  const resultId = latestInvocation?.replyMessageId ?? latest.triggerMessageId;
  const attention = group.items.filter((schedule) => stateOf(schedule).tone === "attention").length;
  const past = new Date(latest.runAt).getTime() <= now;
  const shown = all ? group.items : group.items.slice(0, OCCURRENCE_PAGE);
  return (
    <li className="schedule-row ended" data-schedule-id={latest.id} data-open={open || undefined}>
      <p className="schedule-when">
        <span className="schedule-countdown">
          {past ? formatRelativeTime(latest.runAt, now) : shortTime(latest, latest.runAt, now)}
        </span>
        {past && (
          <time dateTime={latest.runAt} title={formatScheduleTime(latest)}>
            {shortTime(latest, latest.runAt, now)}
          </time>
        )}
      </p>
      <div className="schedule-main">
        <TitleButton {...props} />
        <p className="schedule-meta">
          {group.items.length > 1 && <span>{t("共 {0} 次", { 0: group.items.length })}</span>}
          {group.items.length > 1 && attention > 0 && (
            <span className="schedule-meta-attention">
              {t("{0} 次没正常完成", { 0: attention })}
            </span>
          )}
          {showRoom && <RoomLink {...props} />}
          <span>{latest.agentName}</span>
        </p>
      </div>
      <div className="schedule-row-actions">
        <span className={`schedule-state ${state.tone}`}>{state.label}</span>
        {resultId && (
          <Button variant="ghost" size="sm" onClick={() => onJump(resultId)}>
            {latestInvocation?.replyMessageId ? t("查看结果") : t("查看消息")}
          </Button>
        )}
      </div>
      {open && (
        <div className="schedule-detail" id={id}>
          <TaskDetail
            schedule={latest}
            invocation={latestInvocation}
            attention={state.tone === "attention"}
            onJump={onJump}
          />
          {group.items.length > 1 && (
            <ul className="schedule-occurrences" aria-label={t("每一次")}>
              {shown.map((schedule) => {
                const invocation = invocationOf(schedule);
                const itemState = stateOf(schedule);
                const target = invocation?.replyMessageId ?? schedule.triggerMessageId;
                const note =
                  schedule.detail ??
                  (itemState.tone === "attention" ? invocation?.detail : undefined);
                return (
                  <li key={schedule.id}>
                    <time dateTime={schedule.runAt} title={formatScheduleTime(schedule)}>
                      {shortTime(schedule, schedule.runAt, now)}
                    </time>
                    <span className={`schedule-state ${itemState.tone}`}>{itemState.label}</span>
                    <span className="schedule-occurrence-sub" title={note}>
                      {note}
                    </span>
                    {target && (
                      <Button variant="ghost" size="sm" onClick={() => onJump(target)}>
                        {invocation?.replyMessageId ? t("查看结果") : t("查看消息")}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {group.items.length > shown.length && (
            <Button
              variant="ghost"
              size="sm"
              className="schedule-more-button"
              onClick={() => setAll(true)}
            >
              {t("再看 {0} 次", { 0: group.items.length - shown.length })}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
