import { Fragment, useRef, useState, type KeyboardEvent } from "react";
import type { Participant, QuotaWindow } from "@superhive/protocol";
import { agentProviderLabel, participantStatusLabel } from "./agent-setup";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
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

type Row = {
  agent: Participant;
  provider: string;
  at: number;
  lowest: QuotaWindow | undefined;
};

/** 每个服务取最近一次报告的 Agent，绝不把不同 Agent 的窗口拼接、相加或平均。 */
export function quotaRows(participants: readonly Participant[], now: number) {
  const services = new Map<string, Row>();
  const agents: Row[] = [];
  for (const agent of participants) {
    const provider = agent.provider;
    if (
      agent.type !== "agent" ||
      !provider ||
      provider === "echo" ||
      agent.access ||
      agent.status === "offline"
    )
      continue;
    const windows = agent.quota ?? [];
    const lowest = windows
      .filter((w) => !reset(w, now) && !stale(w, now))
      .sort((a, b) => urgency(a) - urgency(b))[0];
    const row = {
      agent,
      provider,
      at: Math.max(0, ...windows.map((w) => Date.parse(w.at))),
      lowest,
    };
    agents.push(row);
    const previous = services.get(provider);
    if (!previous || row.at > previous.at) services.set(provider, row);
  }
  const rank = (row: Row) => (row.lowest ? urgency(row.lowest) : row.at ? 102 : 103);
  return {
    services: [...services.values()].sort(
      (a, b) => rank(a) - rank(b) || a.provider.localeCompare(b.provider),
    ),
    agents: agents.sort(
      (a, b) =>
        a.provider.localeCompare(b.provider) || a.agent.username.localeCompare(b.agent.username),
    ),
  };
}

type Rows = ReturnType<typeof quotaRows>;

export function quotaSummary({ services }: Rows) {
  const visible = services
    .filter((row): row is Row & { lowest: QuotaWindow } => !!row.lowest)
    .slice(0, 2);
  const count = t("{0} 个服务", { 0: services.length });
  const tooltip = [
    t("剩余额度"),
    ...(!visible.length ? [count] : []),
    ...visible.map(({ provider, lowest }) =>
      [agentProviderLabel(provider), period(lowest), value(lowest)].join(" "),
    ),
  ].join(" · ");
  const label = (
    <>
      <span>{t("剩余额度")}</span>
      {visible.map(({ provider, lowest }) => (
        <span className={`quota-summary ${tone(lowest)}`} key={provider}>
          <RuntimeLogo provider={provider} />
          {value(lowest)}
        </span>
      ))}
      {!visible.length && <span className="quota-count">{count}</span>}
    </>
  );
  return { tooltip, label };
}

function WindowLine({ window, now }: { window: QuotaWindow; now: number }) {
  const expired = reset(window, now);
  const old = stale(window, now);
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
      <strong>
        {expired ? t("待更新") : old ? t("上次 {0}", { 0: value(window) }) : value(window)}
      </strong>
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
function WindowList({ agent, now }: { agent: Participant; now: number }) {
  const windows = agent.quota;
  if (!windows?.length) return null;
  const order = ["primary", "secondary", "opus", "sonnet"];
  const sorted = [...windows].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const missingWeek =
    (agent.provider === "claude" || agent.provider === "codex") &&
    sorted.some((w) => w.kind === "primary" && w.minutes === 300) &&
    !sorted.some((w) => w.kind === "secondary");
  return sorted.map((window) => (
    <Fragment key={window.kind}>
      <WindowLine window={window} now={now} />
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

function Service({ row, now, perAgent }: { row: Row; now: number; perAgent: boolean }) {
  const { agent, provider, at } = row;
  const ready = ["codex", "claude", "copilot", "bee", "picli"].includes(provider);
  const name = agentProviderLabel(provider);
  const detail = t("{0} · {1}", { 0: agent.username, 1: participantStatusLabel(agent.status) });
  return (
    <section className="quota-service">
      <div className="quota-heading">
        <RuntimeLogo provider={provider} />
        <strong>{name}</strong>
        {perAgent && agent.status === "busy" && <span className="quota-busy">{t("忙")}</span>}
        {(at > 0 || perAgent) && (
          <Tooltip content={detail}>
            <span className="quota-agent">{agent.username}</span>
          </Tooltip>
        )}
        {at > 0 ? (
          <Tooltip content={new Date(at).toLocaleString(getLocale())}>
            <time dateTime={new Date(at).toISOString()}>
              {t("{0}更新", { 0: formatRelativeTime(new Date(at).toISOString(), now) })}
            </time>
          </Tooltip>
        ) : (
          <span className="quota-unavailable">
            {!ready ? t("暂不支持") : agent.lastModel ? t("未返回额度") : t("尚未上报")}
          </span>
        )}
      </div>
      <WindowList agent={agent} now={now} />
    </section>
  );
}

export function QuotaPopover({ rows, now, close }: { rows: Rows; now: number; close: () => void }) {
  const [showAgents, setPerAgent] = useState(false);
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const multiple = rows.agents.length > rows.services.length;
  const perAgent = multiple && showAgents;
  const filterable = (perAgent ? rows.agents : rows.services).length > 8;
  const term = filterable ? query.trim().toLowerCase() : "";
  const shown = (perAgent ? rows.agents : rows.services).filter(({ provider, agent }) =>
    [provider, agentProviderLabel(provider), agent.username].some((text) =>
      text.toLowerCase().includes(term),
    ),
  );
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
        {multiple && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setPerAgent(!perAgent);
              setQuery("");
            }}
          >
            {perAgent ? t("按服务查看") : t("按 Agent 查看")}
          </Button>
        )}
        <IconButton size="sm" label={t("关闭")} onClick={close}>
          <Icon name="close" size={14} />
        </IconButton>
      </div>
      {filterable && (
        <Input
          type="search"
          size="sm"
          className="quota-filter"
          placeholder={perAgent ? t("搜索 Agent") : t("搜索服务")}
          aria-label={perAgent ? t("搜索 Agent") : t("搜索服务")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
        />
      )}
      <div className="quota-list" ref={list} key={String(perAgent) + term}>
        {shown.map((row) => (
          <Service
            key={perAgent ? row.agent.id : row.provider}
            row={row}
            now={now}
            perAgent={perAgent}
          />
        ))}
        {shown.length === 0 && <p>{t("没有匹配结果")}</p>}
      </div>
      <p className="quota-foot">
        {perAgent || !rows.services.some((row) => row.lowest)
          ? t("随 Agent 运行更新")
          : t("每个服务显示最近一次上报")}
      </p>
    </div>
  );
}
