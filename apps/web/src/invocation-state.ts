import {
  INVOCATION_QUIET_MS,
  type Invocation,
  type InvocationState,
  type TraceStep,
} from "@superhive/protocol";
import { localized, t } from "./i18n";

const toolLabels = localized(() => ({
  read: t("读文件"),
  write: t("改文件"),
  search: t("搜索"),
  command: t("执行命令"),
  collaboration: t("协作工具"),
  other: t("调用工具"),
}));
const phaseLabels = localized(() => ({
  starting: t("启动中"),
  working: t("处理中"),
  thinking: t("思考中"),
  tool_running: t("工具执行中"),
  tool_completed: t("工具刚结束"),
}));

function duration(value: number): string {
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return t("{0} 秒", { 0: seconds });
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? t("{0} 分钟", { 0: minutes })
    : t("{0} 小时 {1} 分钟", { 0: Math.floor(minutes / 60), 1: minutes % 60 });
}

type Update = { text: string; at?: string; label?: string };
type Activity = { operation?: Update; note?: Update; lastAt?: string; heartbeatOnly: boolean };

/**
 * 过程按首次出现排序，并行工具可能先开始后结束。比较实际事件时间，
 * 不把调用 updatedAt、心跳或 API 报错算成进展。思考事件只取时间和阶段。
 */
export function recentActivity(
  invocation: Invocation,
  steps: readonly TraceStep[] = [],
  progress?: Update,
  allowRawProgress = true,
): Activity {
  const { runtime } = invocation;
  let lastAt = runtime?.lastProgressAt;
  let note = progress;
  let tool: TraceStep | undefined;
  let thinking: TraceStep | undefined;
  const at = (step: TraceStep) => step.endedAt ?? step.startedAt;
  const newer = (a: string, b?: string) => !b || Date.parse(a) >= Date.parse(b);
  for (const step of steps) {
    const time = at(step);
    if (newer(time, lastAt)) lastAt = time;
    if (step.kind === "tool" && (!tool || newer(time, at(tool)))) tool = step;
    if (step.kind === "thinking" && (!thinking || newer(time, at(thinking)))) thinking = step;
    if (step.kind === "text" && step.text && newer(time, note?.at)) {
      note = { text: step.text, at: time };
    }
  }
  if (note?.at && newer(note.at, lastAt)) lastAt = note.at;
  let operation: Update | undefined;
  if (tool) {
    const name = toolLabels[tool.tool ?? "other"];
    const summary = tool.summary || tool.name;
    const label =
      tool.status === "error"
        ? t("{0}失败", { 0: name })
        : tool.status === "ok"
          ? t("{0}已完成", { 0: name })
          : name;
    operation = { text: summary || label, label: summary ? label : undefined, at: at(tool) };
  } else if (runtime?.phase || runtime?.tool) {
    operation = {
      text: [runtime.tool && toolLabels[runtime.tool], runtime.phase && phaseLabels[runtime.phase]]
        .filter(Boolean)
        .join(" · "),
      at: runtime.lastProgressAt,
    };
  } else if (thinking && !note) {
    operation = { text: t("思考"), at: at(thinking) };
  }

  // Bridge 的定时心跳也会写 progress。只有「上次」后面是此前的实际操作，时间未知。
  // 这两类等待提示由尚未处理的提问消息展示，处理后缓存里的提示也不能再出现。
  const key = invocation.progressText?.key;
  const raw =
    key !== "invocation.askWaiting" &&
    key !== "invocation.approvalWaiting" &&
    (allowRawProgress || invocation.progressText)
      ? invocation.progress?.trim()
      : undefined;
  const heartbeat = /^仅 Bridge 心跳；/u.test(raw ?? "");
  const reported = heartbeat ? /；上次：(.+)$/u.exec(raw ?? "")?.[1] : raw;
  if (reported && (invocation.progressText || (!note && !tool))) note = { text: reported };
  return { operation, note, lastAt, heartbeatOnly: heartbeat && !lastAt };
}

/** 排队、停顿和断线的依据。已经展示的操作、提问和报错不用在这里再重复一遍。 */
export function stateExplanation(
  state: InvocationState,
  invocation: Invocation,
  activity: Activity,
  now: number,
): { text: string; tone: "info" | "warning" } | undefined {
  switch (state.code) {
    case "queued_offline":
      return { tone: "warning", text: t("Agent 离线，上线后会自动收到任务。") };
    case "queued_behind":
      return {
        tone: "info",
        text: state.current
          ? t("前面还有 {0} 个任务，正在处理 {1} 发起的任务。", {
              0: state.ahead,
              1: state.current.requesterName,
            })
          : t("前面还有 {0} 个任务。", { 0: state.ahead }),
      };
    case "queued_undelivered":
      return state.stalled
        ? { tone: "warning", text: t("Agent 在线，但还没确认收到任务。") }
        : { tone: "info", text: t("等待 Agent 确认收到任务。") };
    case "queued_received":
      return state.stalled
        ? { tone: "warning", text: t("Agent 已收到任务，还没开始执行。") }
        : undefined;
    case "running_active":
    case "running_quiet":
    case "running_heartbeat": {
      const runtime = invocation.runtime;
      if (runtime?.lastError && !runtime.lastError.recoveredAt) return undefined;
      if (activity.lastAt) {
        const quiet = Math.max(0, now - Date.parse(activity.lastAt));
        if (quiet >= INVOCATION_QUIET_MS) {
          return {
            tone: "warning",
            text: t("已有 {0}没有新进展，任务可能仍在运行。", { 0: duration(quiet) }),
          };
        }
        if (activity.note || activity.operation) return undefined;
        return { tone: "info", text: t("{0}前收到执行进展。", { 0: duration(quiet) }) };
      }
      if ((activity.note && !activity.heartbeatOnly) || activity.operation || invocation.failure)
        return undefined;
      const heartbeat = runtime?.lastHeartbeatAt;
      return {
        tone: "info",
        text: heartbeat
          ? t("{0}前收到心跳，暂时无法判断执行进度。", {
              0: duration(Math.max(0, now - Date.parse(heartbeat))),
            })
          : t("还没有执行记录，暂时无法判断进度。"),
      };
    }
    case "running_offline":
      return { tone: "warning", text: t("Agent 已断线，等待重新连接。") };
    case "blocked":
      if (invocation.resolution || invocation.detail) return undefined;
      return {
        tone: "warning",
        text:
          state.reason === "guest_approval"
            ? t("访客发起的任务，在等房主批准。")
            : state.reason === "ping_pong"
              ? t("两个 Agent 反复互相调用，已暂停。")
              : t("已达到连续对话上限。"),
      };
    case "cancelling":
      return invocation.detail
        ? undefined
        : {
            tone: state.waitedMs >= 30_000 ? "warning" : "info",
            text: t("等待 Agent 确认停止。"),
          };
    case "timed_out":
      return invocation.detail || invocation.resolution
        ? undefined
        : {
            tone: "warning",
            text: t("未收到任务结果，仍可能有延迟的回复。"),
          };
    default:
      return undefined;
  }
}
