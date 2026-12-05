import { useEffect, useState, type ReactNode } from "react";
import { t } from "./i18n";
import "./styles/member-badge.css";
import { Tooltip } from "./tooltip";

/**
 * 标签级别：warning（黄）是需要人处理的提醒，danger（红）是能力缺失，info（灰）是值得知道但不用处理的状态。
 * 正常状态一律不挂标签——成员名后面只出现需要人看一眼的东西
 */
export type MemberBadgeLevel = "warning" | "danger" | "info";

/**
 * 成员名旁的标签：大小、圆角、颜色只在 member-badge.css 定一处，各种状态（旧版本、工作区、工具、沙箱）都用它，
 * 不再各写一套样式。悬停 / 键盘聚焦看说明；点它不触发成员行的点击
 */
export function MemberBadge({
  level,
  hint,
  children,
}: {
  level: MemberBadgeLevel;
  hint: string;
  children: ReactNode;
}) {
  return (
    <Tooltip content={hint}>
      <span
        className={`member-badge ${level}`}
        tabIndex={0}
        aria-label={hint}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {children}
      </span>
    </Tooltip>
  );
}

/** 成员名：成员多、侧栏窄时名字优先，标签先收起；悬停看 Agent 在本房间实际的工作目录 */
export function MemberName({ name, hint }: { name: string; hint?: string }) {
  const label = <span className="member-name">{name}</span>;
  return hint ? <Tooltip content={hint}>{label}</Tooltip> : label;
}

/** 主 Agent：常驻的身份说明，不算提醒，弱化成名字旁的一个灰字 */
export function LeadMark() {
  return (
    <Tooltip content={t("主 Agent：没有 @ 任何人的消息由它接话、调度其他 Agent")}>
      <span className="member-lead-mark">{t("主")}</span>
    </Tooltip>
  );
}

/** 名字旁的计时：不到 1 分钟按秒，1 小时以内按分，再往上是几小时几分 */
export function formatMemberElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return t("{0} 秒", { 0: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("{0} 分", { 0: minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? t("{0} 小时 {1} 分", { 0: hours, 1: rest }) : t("{0} 小时", { 0: hours });
}

/** 正在执行的 Agent：名字旁写这一轮已经跑了多久，每秒刷新 */
export function MemberElapsed({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const started = Date.parse(since);
  if (!Number.isFinite(started)) return null;
  const elapsed = formatMemberElapsed(now - started);
  return (
    <span className="member-elapsed" aria-label={t("已执行 {0}", { 0: elapsed })}>
      {elapsed}
    </span>
  );
}
