import { useEffect, useState } from "react";
import {
  explainInvocationState,
  type ChatMessage,
  type Invocation,
  type Participant,
} from "@superhive/protocol";
import { AvatarGlyph } from "./avatar";
import { attentionKind } from "./attention";
import {
  canCancelInvocation,
  canDismissInvocation,
  delegationView,
  invocationStatusLabel,
} from "./invocations";
import { localized, t } from "./i18n";
import { scheduleTitle } from "./schedules";
import { Button } from "./button";
import { Tooltip } from "./tooltip";
import { formatRelativeTime } from "./whiteboard";
import { Pressable } from "./pressable";
import { messageTimeLabel, useTimeOptions, type TimeOptions } from "./message-time";

/**
 * 「Agent 任务」弹窗上半部分：等你回答、需要处理、进行中、排队，每个调用一行。
 * 左边 Agent 头像和状态点，中间一行标题、一行淡字（谁在做、在做什么、谁派的、哪个房间），
 * 右边已经多久和一个小操作；点标题展开触发消息原文和进度。
 */

export type TaskTone = "active" | "waiting" | "attention" | "queued" | "muted";

/** 一眼看的状态：说人话，不出现 Runtime、调用这些词；颜色只是辅助，文字本身说得清 */
export type TaskState = { label: string; tone: TaskTone };

const toolLabels: Record<
  NonNullable<NonNullable<Invocation["runtime"]>["tool"]>,
  string
> = localized(() => ({
  read: t("在读文件"),
  write: t("在改文件"),
  search: t("在搜索"),
  command: t("在跑命令"),
  collaboration: t("在用 Hive 工具"),
  other: t("在用工具"),
}));

function minutesOf(ms: number): number {
  return Math.max(1, Math.floor(ms / 60_000));
}

/**
 * 调用现在的状态。执行中的按 Runtime 上报的阶段说在思考、在跑命令……；排队的说清在等什么：
 * 前面还有几个、Agent 不在线、派出去还没确认收到。需要处理的沿用消息下面那套说法（失败、结果未知……）。
 */
export function taskState(
  invocation: Invocation,
  options: { agentOnline: boolean; others?: Iterable<Invocation>; now?: number },
): TaskState {
  const { agentOnline } = options;
  const now = options.now ?? Date.now();
  switch (invocation.status) {
    case "waiting_human":
      return { label: t("等你回答"), tone: "waiting" };
    case "cancelling":
      // 还没开工就被停的是取消排队，等 Agent 确认
      return { label: invocation.startedAt ? t("正在停止") : t("正在取消"), tone: "muted" };
    case "queued": {
      const state = explainInvocationState({
        invocation,
        agentOnline,
        others: options.others ?? [],
        now,
      });
      const waited = t("{0} 分钟", { 0: minutesOf(state.waitedMs) });
      switch (state.code) {
        case "queued_offline":
          return { label: t("等 Agent 上线"), tone: "queued" };
        case "queued_behind":
          return { label: t("前面还有 {0} 个", { 0: state.ahead }), tone: "queued" };
        case "queued_received":
          return state.waitedMs >= 60_000
            ? { label: t("已收到 {0}，还没开始", { 0: waited }), tone: "attention" }
            : { label: t("马上开始"), tone: "queued" };
        default:
          return state.waitedMs >= 60_000
            ? { label: t("派出 {0} 还没确认收到", { 0: waited }), tone: "attention" }
            : { label: t("正在送达"), tone: "queued" };
      }
    }
    case "running": {
      const runtime = invocation.runtime;
      const error = runtime?.lastError;
      if (error && !error.recoveredAt) {
        return error.code === 429
          ? { label: t("被限流，自动重试中"), tone: "attention" }
          : { label: t("模型服务出错，等待恢复"), tone: "attention" };
      }
      if (!agentOnline) return { label: t("Agent 断线了"), tone: "attention" };
      // 服务端写的进度（例如等你批准）本身就是给人看的
      if (invocation.progressText && invocation.progress) {
        return { label: invocation.progress, tone: "active" };
      }
      // 只有上报执行事件的 Runtime 才说得出「多久没动静」；老版本 Bridge 不报，按开始时间算会冤枉它
      const state = explainInvocationState({ invocation, agentOnline, now });
      if (state.code === "running_quiet" && runtime?.lastRuntimeEventAt) {
        return {
          label: t("{0} 分钟没有新动静", { 0: minutesOf(state.quietMs) }),
          tone: "active",
        };
      }
      switch (runtime?.phase) {
        case "starting":
          return { label: t("正在启动"), tone: "active" };
        case "thinking":
          return { label: t("在思考"), tone: "active" };
        case "tool_running":
          return { label: runtime.tool ? toolLabels[runtime.tool] : t("在用工具"), tone: "active" };
        case "working":
        case "tool_completed":
          return { label: t("在处理"), tone: "active" };
        default:
          return { label: t("执行中"), tone: "active" };
      }
    }
    default:
      return { label: invocationStatusLabel(invocation, agentOnline), tone: "attention" };
  }
}

const RECEIPT =
  /^📬\s*(?:子任务回执|Subtask receipt)[^\n]*\n(?:[^\n]*\n)*?(?:委派(?:内容)?|Task)[：:]\s*([^\n]+)/u;
const SCHEDULE =
  /^⏰\s*(?:定时任务|Scheduled task)[^\n]*\n[^\n]*\n([\s\S]+?)(?:\n[（(](?:服务端到点|Sent by the server)[\s\S]*)?$/u;

/**
 * 一行认得出是哪件事的标题：
 * - 开头的 @提及、引用回复的「> …」不要；
 * - 子任务回执、定时任务触发的消息取里面那件事的标题，并标出是哪种；
 * - 开头【…】里的那段；没有就取第一句。完整原文在展开后看。
 */
export function taskTitle(content: string): { title: string; kind?: "receipt" | "schedule" } {
  const lines = withoutMentions(content.replace(/\r\n?/g, "\n")).split("\n");
  // 引用回复：开头连着的「> 」行是别人的话，后面还有自己的话时跳过
  const firstOwn = lines.findIndex((line) => line.trim() && !/^\s*>/.test(line));
  const text = withoutMentions((firstOwn > 0 ? lines.slice(firstOwn) : lines).join("\n"));
  const receipt = RECEIPT.exec(text);
  if (receipt?.[1]) return { title: headline(receipt[1]), kind: "receipt" };
  const schedule = SCHEDULE.exec(text);
  if (schedule?.[1]) return { title: scheduleTitle(schedule[1]), kind: "schedule" };
  return { title: headline(text) };
}

/** 开头的 @提及：派活消息都以它开头，当标题没有信息量 */
function withoutMentions(text: string): string {
  return text.replace(/^(?:\s*@[^\s@]+)+\s*/u, "").trim();
}

function headline(text: string): string {
  const clean = withoutMentions(text);
  const bracket = /^【([^】]{1,80})】/u.exec(clean);
  if (bracket?.[1]?.trim()) return bracket[1].trim();
  const first =
    clean
      .replace(/\*\*|__|`/g, "")
      .split(/[。！？\n]|[.!?]\s/u)
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  return (first || clean).slice(0, 120);
}

/** 谁派的：人发起、Agent 委派（做完回执给它）、转交，子任务回执写「交回」 */
export function taskFrom(invocation: Invocation, kind?: "receipt" | "schedule"): string {
  const name = invocation.requesterName;
  if (invocation.requesterType !== "agent") return t("{0} 发起", { 0: name });
  if (kind === "receipt") return t("{0} 交回", { 0: name });
  return invocation.continuation ? t("{0} 委派", { 0: name }) : t("{0} 转交", { 0: name });
}

/** 已经多久：一分钟内写「刚刚」，一小时内到分钟，再长到小时和分钟 */
export function taskElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return t("刚刚");
  if (minutes < 60) return t("{0} 分钟", { 0: minutes });
  const hours = Math.floor(minutes / 60);
  return minutes % 60
    ? t("{0} 小时 {1} 分", { 0: hours, 1: minutes % 60 })
    : t("{0} 小时", { 0: hours });
}

/** 右边那个时间从什么时候算：执行中从开始，排队从派出，等你回答、需要处理从最近一次变化 */
function since(invocation: Invocation): string {
  if (invocation.status === "running" || invocation.status === "cancelling")
    return invocation.startedAt ?? invocation.createdAt;
  if (invocation.status === "queued") return invocation.createdAt;
  return invocation.updatedAt;
}

export type TaskSection = "waiting" | "attention" | "running" | "queued";

/**
 * 这条调用在「Agent 任务」里归哪一段；结束了、不用再管的返回 undefined。
 * 弹窗分段、侧栏「Agent 任务」上的数字、房间列表的转圈和计数都按这一个算，口径一致：
 * 停止中的跟着停之前的那段走，没开工就被停的仍在排队里，不挪到「进行中」。
 */
export function taskSection(invocation: Invocation): TaskSection | undefined {
  const attention = attentionKind(invocation);
  if (attention === "question") return "waiting";
  if (attention) return "attention";
  switch (invocation.status) {
    case "running":
      return "running";
    case "cancelling":
      return invocation.startedAt ? "running" : "queued";
    case "queued":
      return "queued";
    default:
      return undefined;
  }
}

export type TaskCounts = Record<TaskSection, number>;

/** 各段的条数，和弹窗里每段标题旁的数一样 */
export function countTasks(invocations: Iterable<Invocation>): TaskCounts {
  const counts: TaskCounts = { waiting: 0, attention: 0, running: 0, queued: 0 };
  for (const invocation of invocations) {
    const section = taskSection(invocation);
    if (section) counts[section] += 1;
  }
  return counts;
}

/**
 * 在面板里点了「停止」的那一行：requesting 请求发出去了；stopping 服务端已经让 Agent 停，等它确认；
 * stopped 停下了，原位写「已停止」，过一会儿淡出；failed 没停成，写明原因。
 * 停止中、已停止的行留在点停止时所在的那段、那个位置，不跳。
 */
export type TaskStop = {
  phase: "requesting" | "stopping" | "stopped" | "failed";
  section: TaskSection;
  item: TaskItem;
  error?: string;
};

export type TaskItem = {
  invocation: Invocation;
  message: ChatMessage;
  /** 委派树里的缩进层级 */
  depth: number;
};

/** 悬停在「已经多久」上看从什么时候起：今天的只写时分，别的天带上哪天（昨天 23:50 开始），跟 12/24 小时制 */
function sinceTooltip(section: TaskSection, iso: string, timeOptions: TimeOptions): string {
  const clock = (value: string) => messageTimeLabel(value, { ...timeOptions, inSentence: true });
  switch (section) {
    case "running":
      return t("{0} 开始", { 0: clock(iso) });
    case "queued":
      return t("{0} 派出", { 0: clock(iso) });
    case "waiting":
      return t("{0} 开始等你回答", { 0: clock(iso) });
    default:
      return t("{0} 起需要处理", { 0: clock(iso) });
  }
}

/** 一段任务列表；每 30 秒刷新一次「已经多久」 */
export function TaskList({
  section,
  items,
  all,
  participants,
  roomName,
  isAgentOnline,
  onOpen,
  onDismiss,
  stops,
  canStop,
  onStop,
  label,
}: {
  section: TaskSection;
  items: TaskItem[];
  /** 全部未结束的调用：算排队位置和委派关系 */
  all: readonly Invocation[];
  /** 当前房间成员：按名字找头像（同一个 Agent 在别的房间是另一条成员记录） */
  participants: readonly Participant[];
  roomName: (roomId: string) => string;
  isAgentOnline: (invocation: Invocation) => boolean;
  onOpen: (message: ChatMessage, invocation: Invocation) => void;
  onDismiss?: ((invocations: Invocation[]) => void) | undefined;
  /** 在面板里点了停止的行（见 TaskStop） */
  stops?: ReadonlyMap<string, TaskStop>;
  /** 当前的人能不能停这条：房主都能停，访客只能停全是自己发起的一轮（服务端同样这么判） */
  canStop?: (invocation: Invocation) => boolean;
  onStop?: ((item: TaskItem, section: TaskSection) => void) | undefined;
  label: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  // 面板跨零点一直开着：「14:31 开始」过了零点要变成「昨天 14:31 开始」
  const timeOptions = useTimeOptions();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const byName = new Map(
    participants
      .filter((participant) => participant.type === "agent")
      .map((participant) => [participant.username.toLocaleLowerCase(), participant]),
  );
  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <ul className="task-list" aria-label={label}>
      {items.map(({ invocation, message, depth }) => (
        <TaskRow
          key={invocation.id}
          section={section}
          invocation={invocation}
          message={message}
          depth={depth}
          all={all}
          agent={byName.get(invocation.agentName.toLocaleLowerCase())}
          roomName={roomName(invocation.roomId)}
          online={isAgentOnline(invocation)}
          now={now}
          timeOptions={timeOptions}
          open={expanded.has(invocation.id)}
          onToggle={() => toggle(invocation.id)}
          onOpen={() => onOpen(message, invocation)}
          {...(onDismiss && canDismissInvocation(invocation)
            ? { onDismiss: () => onDismiss([invocation]) }
            : {})}
          stop={stops?.get(invocation.id)}
          {...(onStop &&
          (section === "running" || section === "queued") &&
          (stops?.get(invocation.id)?.phase ?? "failed") === "failed" &&
          canCancelInvocation(invocation) &&
          (canStop?.(invocation) ?? true)
            ? { onStop: () => onStop({ invocation, message, depth }, section) }
            : {})}
        />
      ))}
    </ul>
  );
}

function TaskRow({
  section,
  invocation,
  message,
  depth,
  all,
  agent,
  roomName,
  online,
  now,
  timeOptions,
  open,
  onToggle,
  onOpen,
  onDismiss,
  stop,
  onStop,
}: {
  section: TaskSection;
  invocation: Invocation;
  message: ChatMessage;
  depth: number;
  all: readonly Invocation[];
  agent: Participant | undefined;
  roomName: string;
  online: boolean;
  now: number;
  timeOptions: TimeOptions;
  open: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onDismiss?: () => void;
  stop: TaskStop | undefined;
  onStop?: () => void;
}) {
  const queued = section === "queued";
  // 在面板里点了停止的：请求发出去到 Agent 确认之间写「正在停止」，停下了原位写「已停止」再淡出
  const state: TaskState =
    stop?.phase === "stopped"
      ? { label: queued ? t("已取消") : t("已停止"), tone: "muted" }
      : stop?.phase === "requesting" ||
          (stop?.phase === "stopping" && invocation.status !== "cancelling")
        ? { label: queued ? t("正在取消") : t("正在停止"), tone: "muted" }
        : taskState(invocation, { agentOnline: online, others: all, now });
  const leaving = stop?.phase === "stopped";
  const { title, kind } = taskTitle(message.content);
  const from = taskFrom(invocation, kind);
  const start = since(invocation);
  const detailId = `task-detail-${invocation.id}`;
  const level = Math.min(depth, 3);
  return (
    <li
      className="task-row"
      data-section={section}
      data-tone={state.tone}
      data-open={open || undefined}
      data-invocation-id={invocation.id}
      data-depth={level || undefined}
      data-leaving={leaving || undefined}
      style={level ? ({ "--task-depth": level } as React.CSSProperties) : undefined}
    >
      <span className="task-who" aria-hidden="true">
        <span className="avatar agent task-avatar">
          <AvatarGlyph
            type="agent"
            name={invocation.agentName}
            provider={agent?.provider}
            avatar={agent?.avatar}
          />
        </span>
        <span className={`task-dot ${state.tone}`} />
      </span>
      <div className="task-main">
        <Pressable
          className="task-title-button"
          aria-expanded={open}
          aria-controls={detailId}
          onClick={onToggle}
        >
          {kind && <span className="task-kind">{kind === "receipt" ? t("回执") : t("定时")}</span>}
          <Tooltip content={title} overflowOnly>
            <span className="task-title">{title}</span>
          </Tooltip>
          <svg
            className="task-chevron"
            viewBox="0 0 24 24"
            width="12"
            height="12"
            aria-hidden="true"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
        </Pressable>
        <p className="task-meta">
          <span className="task-agent">{invocation.agentName}</span>
          {/* 需要处理的：悬停看原因（失败说明、结果未知的说明），展开也能看到 */}
          <Tooltip content={state.tone === "attention" ? invocation.detail : undefined}>
            <span className={`task-state ${state.tone}`}>{state.label}</span>
          </Tooltip>
          <span>{from}</span>
          <span className="task-room"># {roomName}</span>
        </p>
      </div>
      <div className="task-side">
        <Tooltip content={sinceTooltip(section, start, timeOptions)}>
          <time className="task-elapsed" dateTime={start}>
            {/* 需要处理的写「多久前」停下的；其余写已经多久（执行了、排了、等了） */}
            {section === "attention"
              ? formatRelativeTime(start, now)
              : taskElapsed(now - new Date(start).getTime())}
          </time>
        </Tooltip>
        {/* 操作区定宽：有的行能停、有的不能，时间仍然对齐成一列 */}
        <span className="task-actions">
          <Button
            variant="ghost"
            size="sm"
            className="task-open"
            aria-label={
              section === "waiting"
                ? t("去回答 {0} 的提问", { 0: invocation.agentName })
                : t("跳到消息：{0}", { 0: title })
            }
            onClick={onOpen}
          >
            {section === "waiting" ? t("去回答") : t("查看")}
          </Button>
          {onStop && (
            <StopButton
              queued={queued}
              agent={invocation.agentName}
              title={title}
              onStop={onStop}
            />
          )}
        </span>
      </div>
      {open && (
        <TaskDetail
          id={detailId}
          invocation={invocation}
          message={message}
          all={all}
          state={state}
          onOpen={onOpen}
          {...(onDismiss ? { onDismiss } : {})}
          {...(onStop
            ? {
                stop: (
                  <StopButton
                    queued={queued}
                    agent={invocation.agentName}
                    title={title}
                    onStop={onStop}
                  />
                ),
              }
            : {})}
        />
      )}
      {stop?.phase === "failed" && stop.error && (
        <p className="task-stop-error" role="alert">
          {t("没停下：{0}", { 0: stop.error })}
        </p>
      )}
    </li>
  );
}

/** 行尾和展开后的「停止」；排队的停止就是取消排队 */
function StopButton({
  queued,
  agent,
  title,
  onStop,
}: {
  queued: boolean;
  agent: string;
  title: string;
  onStop: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="task-stop"
      aria-label={
        queued
          ? t("取消 {0} 排队的「{1}」", { 0: agent, 1: title })
          : t("停止 {0} 正在做的「{1}」", { 0: agent, 1: title })
      }
      onClick={onStop}
    >
      {t("停止")}
    </Button>
  );
}

/** 展开后：触发消息原文，以及排在谁后面、派出的子任务、失败原因这些一行说不下的 */
function TaskDetail({
  id,
  invocation,
  message,
  all,
  state,
  onOpen,
  onDismiss,
  stop,
}: {
  id: string;
  invocation: Invocation;
  message: ChatMessage;
  all: readonly Invocation[];
  state: TaskState;
  onOpen: () => void;
  onDismiss?: () => void;
  stop?: React.ReactNode;
}) {
  const delegation = delegationView(invocation, all);
  const facts: string[] = [];
  if (delegation?.upstream && invocation.continuation === "pending")
    facts.push(t("做完自动回执给 {0}", { 0: delegation.upstream.requesterName }));
  if (delegation && delegation.downstream.length > 0) {
    const openChildren = delegation.downstream.filter(
      (child) => !["completed", "failed", "cancelled"].includes(child.status),
    ).length;
    facts.push(
      openChildren
        ? t("派出 {0} 个子任务，{1} 个未结束", {
            0: delegation.downstream.length,
            1: openChildren,
          })
        : t("派出的 {0} 个子任务都已结束", { 0: delegation.downstream.length }),
    );
  }
  if (invocation.attempts > 1) facts.push(t("第 {0} 次尝试", { 0: invocation.attempts }));
  const note =
    state.tone === "attention" || invocation.status === "cancelling"
      ? invocation.detail
      : undefined;
  return (
    <div className="task-detail" id={id}>
      <p className="task-message">{message.content}</p>
      {note && <p className="task-note">{note}</p>}
      <p className="task-facts">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
        {/* 看完原文直接跳过去；窄屏行尾放不下「查看」，只剩这一个 */}
        <Button variant="ghost" size="sm" onClick={onOpen}>
          {t("跳到消息")}
        </Button>
        {onDismiss && (
          <Tooltip content={t("不用再处理了：标为已处理，记录仍可在消息下查看")}>
            <Button variant="ghost" size="sm" className="task-dismiss" onClick={onDismiss}>
              {t("忽略")}
            </Button>
          </Tooltip>
        )}
        {stop}
      </p>
    </div>
  );
}
