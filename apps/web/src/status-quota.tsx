import { Fragment, useRef, useState, type KeyboardEvent } from "react";
import type { Participant, QuotaWindow } from "@superhive/protocol";
import { agentProviderLabel, participantStatusLabel } from "./agent-setup";
import { Icon } from "./app-icons";
import { IconButton } from "./button";
import { getLocale, t } from "./i18n";
import { Input } from "./input";
import { RuntimeLogo } from "./provider-logos";
import { Tooltip } from "./tooltip";
import { formatRelativeTime } from "./whiteboard";
import "./styles/status-quota.css";

const STALE_MS = 15 * 60_000;
const reset = (window: QuotaWindow, now: number) =>
  window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now;
const stale = (window: QuotaWindow, now: number) => now - Date.parse(window.at) >= STALE_MS;

function urgency(window: QuotaWindow) {
  if (window.status === "rejected") return -1;
  if (window.status === "warning") return Math.min(window.remaining ?? 10, 10);
  return window.remaining ?? 101;
}

function value(window: QuotaWindow) {
  if (window.status === "rejected") return t("已限额");
  if (window.remaining !== undefined) {
    if (window.remaining > 0 && window.remaining < 1) return "<1%";
    return Math.round(window.remaining) + "%";
  }
  if (window.status === "warning") return t("接近上限");
  return window.status === "unlimited" ? t("不限量") : t("可用");
}

function period({ kind, minutes }: QuotaWindow) {
  if (kind === "premium") return t("高级请求");
  if (kind === "completions") return t("代码补全");
  if (kind === "chat") return t("聊天");
  if (kind === "opus" || kind === "sonnet")
    return kind === "opus" ? t("Opus 周额度") : t("Sonnet 周额度");
  if (!minutes) return kind === "primary" ? t("当前周期") : t("第二周期");
  if (minutes === 10080) return t("每周");
  if (minutes % 1440 === 0) return t("{0} 天", { 0: minutes / 1440 });
  if (minutes % 60 === 0) return t("{0} 小时", { 0: minutes / 60 });
  return t("{0} 分钟", { 0: minutes });
}

function resetTime(iso: string, now: number) {
  const date = new Date(iso);
  const today = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(getLocale(), {
    ...(today ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function tone(window: QuotaWindow) {
  return urgency(window) <= 0 ? "danger" : urgency(window) <= 10 ? "warning" : "";
}

const providers = ["codex", "claude", "copilot", "bee", "picli"];
const order = (provider: string) =>
  providers.includes(provider) ? providers.indexOf(provider) : providers.length;
type Row = {
  agent: Participant;
  windows: QuotaWindow[];
  historical: boolean;
  at: number;
  lowest: QuotaWindow | undefined;
};

/** 服务和成员的位置不随上下线、读数、上报顺序改变。各 Agent 的窗口始终分开。 */
export function quotaRows(participants: readonly Participant[], now: number) {
  const groups = new Map<string, Row[]>();
  for (const agent of participants) {
    const provider = agent.provider;
    if (agent.type !== "agent" || !provider || provider === "echo" || agent.hidden || agent.access)
      continue;
    const historical = agent.status === "offline" || !agent.quota?.length;
    const windows = agent.quota ?? agent.lastQuota ?? [];
    const lowest = historical
      ? undefined
      : windows
          .filter((w) => !reset(w, now) && !stale(w, now))
          .sort((a, b) => urgency(a) - urgency(b))[0];
    const rows = groups.get(provider) ?? [];
    rows.push({
      agent,
      windows,
      historical,
      at: Math.max(0, ...windows.map((w) => Date.parse(w.at))),
      lowest,
    });
    groups.set(provider, rows);
  }
  return [...groups]
    .sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
    .map(([provider, agents]) => ({
      provider,
      agents: agents.sort((a, b) => a.agent.username.localeCompare(b.agent.username)),
    }));
}

type Rows = ReturnType<typeof quotaRows>;
type Refresh = ((agentId: string) => void) | undefined;

export function quotaSummary(rows: Rows) {
  // 摘要仍限两个服务。为 Codex 保留位置；只用未过期的在线读数，不能拿历史值报余量。
  const visible = rows
    .map(({ provider, agents }) => {
      const latest = agents.filter((row) => row.lowest).sort((a, b) => b.at - a.at)[0];
      return { provider, lowest: latest?.lowest };
    })
    .filter(({ provider, lowest }) => provider === "codex" || lowest)
    .slice(0, 2);
  const count = t("{0} 个服务", { 0: rows.length });
  const hasValue = visible.some((row) => row.lowest);
  const tooltip = [
    t("剩余额度"),
    count,
    ...visible.map(({ provider, lowest }) =>
      [
        agentProviderLabel(provider),
        ...(lowest ? [period(lowest), value(lowest)] : [t("待更新")]),
      ].join(" "),
    ),
  ].join(" · ");
  const label = (
    <>
      <span>{t("剩余额度")}</span>
      {visible.map(({ provider, lowest }) => (
        <span className={`quota-summary ${lowest ? tone(lowest) : "quota-count"}`} key={provider}>
          <RuntimeLogo provider={provider} />
          {lowest ? value(lowest) : "—"}
        </span>
      ))}
      {!hasValue && <span className="quota-count">{count}</span>}
    </>
  );
  return { tooltip, label };
}

function WindowLine({
  window,
  now,
  historical,
}: {
  window: QuotaWindow;
  now: number;
  historical: boolean;
}) {
  const expired = reset(window, now);
  const old = historical || stale(window, now);
  const exhausted = !expired && (window.status === "rejected" || window.remaining === 0);
  const left = expired || exhausted ? undefined : window.remaining;
  return (
    <div className={`quota-window ${old || expired ? "old" : tone(window)}`}>
      <span>{period(window)}</span>
      <span
        className={`quota-track${exhausted ? " exhausted" : left === undefined ? " unknown" : ""}`}
        aria-hidden="true"
      >
        {left !== undefined && <i style={{ width: `${left}%` }} />}
      </span>
      <Tooltip
        content={
          t("上次 {0}", { 0: value(window) }) +
          " · " +
          new Date(window.at).toLocaleString(getLocale())
        }
      >
        <strong className={expired ? "quota-reset" : undefined}>
          {expired
            ? t("已重置，待更新")
            : old
              ? t("上次 {0}", { 0: value(window) })
              : value(window)}
        </strong>
      </Tooltip>
      {!expired && window.resetsAt && (
        <Tooltip content={new Date(window.resetsAt).toLocaleString(getLocale())}>
          <time dateTime={window.resetsAt}>
            {t("{0} 重置", { 0: resetTime(window.resetsAt, now) })}
          </time>
        </Tooltip>
      )}
    </div>
  );
}

/** 只给明确的订阅周期留位置。缺失的周读数不参加摘要，也不拿其他 Agent 的读数补。 */
function WindowList({ row, now }: { row: Row; now: number }) {
  const { agent, windows, historical } = row;
  if (!windows.length) return null;
  const order = ["primary", "secondary", "opus", "sonnet"];
  const sorted = [...windows].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const missingWeek =
    (agent.provider === "claude" || agent.provider === "codex") &&
    sorted.some((w) => w.kind === "primary" && w.minutes === 300) &&
    !sorted.some((w) => w.kind === "secondary");
  return sorted.map((window) => (
    <Fragment key={window.kind}>
      <WindowLine window={window} now={now} historical={historical} />
      {missingWeek && window.kind === "primary" && (
        <div className="quota-window old">
          <span>{t("每周")}</span>
          <span className="quota-track unknown" aria-hidden="true" />
          <strong>{t("尚未上报")}</strong>
        </div>
      )}
    </Fragment>
  ));
}

function AgentRow({ row, now, refreshQuota }: { row: Row; now: number; refreshQuota: Refresh }) {
  const { agent, at } = row;
  const busy = agent.status === "busy";
  const supported = providers.includes(agent.provider ?? "");
  const loading = agent.quotaRefresh === "loading";
  const failed = agent.quotaRefresh === "failed";
  const updated = at ? new Date(at).toISOString() : undefined;
  return (
    <div className="quota-entry">
      <div className="quota-heading">
        <Tooltip content={agent.username} overflowOnly>
          <span className="quota-agent">{agent.username}</span>
        </Tooltip>
        <span className={busy ? "quota-busy" : "quota-state"}>
          {busy ? t("忙碌") : participantStatusLabel(agent.status)}
        </span>
        {updated ? (
          <Tooltip content={new Date(at).toLocaleString(getLocale())}>
            <time dateTime={updated}>{t("{0}更新", { 0: formatRelativeTime(updated, now) })}</time>
          </Tooltip>
        ) : (
          <span className="quota-unavailable">
            {!supported ? t("暂不支持") : agent.lastModel ? t("未返回额度") : t("尚未上报")}
          </span>
        )}
        {agent.quotaRefresh && agent.status !== "offline" && refreshQuota && (
          <IconButton
            size="sm"
            className="quota-refresh"
            label={t("刷新 {0} 的额度", { 0: agent.username })}
            tooltip={
              busy
                ? t("空闲时可刷新额度")
                : loading
                  ? t("正在刷新额度")
                  : t("刷新 {0} 的额度", { 0: agent.username })
            }
            disabled={busy}
            loading={loading}
            onClick={() => refreshQuota(agent.id)}
          >
            <Icon name="refresh" size={14} />
          </IconButton>
        )}
      </div>
      {failed && (
        <span className="quota-error" role="status">
          {t("刷新失败，请稍后重试")}
        </span>
      )}
      <WindowList row={row} now={now} />
    </div>
  );
}

export function QuotaPopover({
  rows,
  now,
  close,
  refreshQuota,
}: {
  rows: Rows;
  now: number;
  close: () => void;
  refreshQuota: Refresh;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const filterable = rows.reduce((count, group) => count + group.agents.length, 0) > 8;
  const term = filterable ? query.trim().toLowerCase() : "";
  const shown = rows
    .map(({ provider, agents }) => ({
      provider,
      agents: agents.filter(({ agent }) =>
        [provider, agentProviderLabel(provider), agent.username].some((text) =>
          text.toLowerCase().includes(term),
        ),
      ),
    }))
    .filter((group) => group.agents.length);
  function scroll(event: KeyboardEvent) {
    const box = list.current;
    if (!box) return;
    if (event.target instanceof HTMLInputElement && (event.key === "Home" || event.key === "End")) {
      event.stopPropagation();
      return;
    }
    const delta = {
      ArrowDown: 48,
      ArrowUp: -48,
      PageDown: box.clientHeight,
      PageUp: -box.clientHeight,
      Home: -box.scrollHeight,
      End: box.scrollHeight,
    };
    if (!Object.hasOwn(delta, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    box.scrollTop += delta[event.key as keyof typeof delta];
  }
  return (
    <div className="quota-panel" onKeyDown={scroll}>
      <div className="quota-header">
        <strong>{t("剩余额度")}</strong>
        <span className="quota-count">{t("{0} 个服务", { 0: rows.length })}</span>
        <IconButton size="sm" label={t("关闭")} onClick={close}>
          <Icon name="close" size={14} />
        </IconButton>
      </div>
      {filterable && (
        <Input
          type="search"
          size="sm"
          className="quota-filter"
          placeholder={t("搜索服务或 Agent")}
          aria-label={t("搜索服务或 Agent")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
        />
      )}
      <div className="quota-list" ref={list} key={term}>
        {shown.map(({ provider, agents }) => (
          <section
            className="quota-service"
            key={provider}
            aria-label={agentProviderLabel(provider)}
          >
            <div className="quota-heading">
              <RuntimeLogo provider={provider} />
              <strong>{agentProviderLabel(provider)}</strong>
            </div>
            {agents.map((row) => (
              <AgentRow key={row.agent.id} row={row} now={now} refreshQuota={refreshQuota} />
            ))}
          </section>
        ))}
        {shown.length === 0 && <p>{t("没有匹配结果")}</p>}
      </div>
      <p className="quota-foot">{t("随 Agent 运行更新")}</p>
    </div>
  );
}
