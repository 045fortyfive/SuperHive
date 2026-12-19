import type { QuotaWindow } from "./hive-protocol.js";

type Reading = Omit<QuotaWindow, "at">;
type Report = (quota: QuotaWindow[]) => void;

/** 同一来源的增量通知按窗口合并。默认只在本轮生效，重复读数每分钟最多更新一次。 */
export function quotaReporter(report?: Report, windows = new Map<Reading["kind"], QuotaWindow>()) {
  return (
    readings: Reading[],
    mode: "update" | "fill" = "update",
    remove?: Set<Reading["kind"]>,
  ) => {
    if (!report) return;
    const now = Date.now();
    let changed = false;
    remove?.forEach((kind) => {
      if (windows.delete(kind)) changed = true;
    });
    for (const reading of readings) {
      const prev = windows.get(reading.kind);
      if (mode === "fill" && prev) continue;
      if (
        prev &&
        prev.remaining === reading.remaining &&
        prev.minutes === reading.minutes &&
        prev.resetsAt === reading.resetsAt &&
        prev.status === reading.status &&
        now - Date.parse(prev.at) < 60_000
      )
        continue;
      windows.set(reading.kind, { ...reading, at: new Date(now).toISOString() });
      changed = true;
    }
    if (changed && windows.size) report([...windows.values()]);
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function reset(seconds: unknown) {
  return typeof seconds === "number" && seconds > 0 && seconds < 253402300800
    ? { resetsAt: new Date(seconds * 1000).toISOString() }
    : {};
}

function percent(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

/** 只接订阅本身的窗口，独立模型额度、余额和 code review 有自己的限制，不能覆盖它。 */
export function codexQuota(snapshot: unknown): Reading[] {
  const value = record(snapshot);
  if (!value || (value.limitId != null && value.limitId !== "codex")) return [];
  const result: Reading[] = [];
  for (const kind of ["primary", "secondary"] as const) {
    const window = record(value[kind]);
    if (!window || !percent(window.usedPercent)) continue;
    const minutes = window.windowDurationMins;
    result.push({
      kind,
      remaining: 100 - window.usedPercent,
      ...reset(window.resetsAt),
      ...(typeof minutes === "number" &&
      Number.isInteger(minutes) &&
      minutes > 0 &&
      minutes <= 525600
        ? { minutes }
        : {}),
    });
  }
  return result;
}

/** Codex 的 primary/secondary 是位置，不是固定的 5 小时/每周。
 * 缺字段保留原值，单个 null 移除该窗口。迟到的 read 不得补回已移除或换过位置的周期。
 */
export function codexQuotaReporter(report?: Report) {
  const windows = new Map<Reading["kind"], QuotaWindow>();
  const merge = quotaReporter(report, windows);
  const absent = new Set<Reading["kind"]>();
  return (snapshot: unknown, mode: "update" | "fill" = "update") => {
    const value = record(snapshot);
    if (!report || !value || (value.limitId != null && value.limitId !== "codex")) return;
    // 模型响应没有额度信息时 CLI 也会发双空通知。保留已有读数，允许稍后的账号快照补齐。
    if (value.primary === null && value.secondary === null) return;
    const provided = codexQuota(value);
    const readings = provided.filter(
      (reading, i, all) =>
        !reading.minutes || all.findIndex((r) => r.minutes === reading.minutes) === i,
    );
    if (mode === "fill") {
      merge(
        readings.filter(
          (r) =>
            !absent.has(r.kind) &&
            (!r.minutes || ![...windows.values()].some((w) => w.minutes === r.minutes)),
        ),
        mode,
      );
      return;
    }
    for (const kind of ["primary", "secondary"] as const) {
      if (readings.some((r) => r.kind === kind)) absent.delete(kind);
      else if (
        value[kind] === null ||
        provided.some((r) => r.kind === kind) ||
        readings.some((r) => r.minutes && r.minutes === windows.get(kind)?.minutes)
      )
        absent.add(kind);
    }
    merge(readings, mode, absent);
  };
}

const claudeWindows = {
  five_hour: "primary",
  seven_day: "secondary",
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
} as const;

function claudeReading(
  kind: Reading["kind"],
  value: Record<string, unknown>,
  minutes?: number,
): Reading[] {
  const status =
    value.status === "allowed_warning"
      ? "warning"
      : value.status === "rejected" || value.status === "allowed"
        ? value.status
        : undefined;
  const used = value.utilization;
  const remaining =
    typeof used === "number" && used >= 0 && used <= 1 ? 100 - used * 100 : undefined;
  if (!status && remaining === undefined) return [];
  return [
    {
      kind,
      ...reset(value.resetsAt),
      ...(minutes ? { minutes } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(status ? { status } : {}),
    },
  ];
}

/** 新版 Claude 在 unifiedWindows 同时给出多个周期，外层的状态和重置时间只属于 rateLimitType。 */
export function claudeQuota(info: unknown): Reading[] {
  const value = record(info);
  if (!value) return [];
  const windows = record(value.unifiedWindows);
  const readings: Reading[] = [];
  for (const [type, kind] of Object.entries(claudeWindows)) {
    const window = record(windows?.[type]);
    const current = value.rateLimitType === type ? value : undefined;
    if (!window && !current) continue;
    readings.push(
      ...claudeReading(
        kind,
        {
          status: current?.status === "rejected" ? "rejected" : (window?.status ?? current?.status),
          utilization: window?.utilization ?? current?.utilization,
          resetsAt: window?.resetsAt ?? current?.resetsAt,
        },
        type === "five_hour" ? 300 : 10080,
      ),
    );
  }
  // 老版本可能只上报一个未命名的周期。已有明确读数时不额外生成一行。
  return !readings.length && value.rateLimitType == null
    ? claudeReading("primary", value)
    : readings;
}

/** Copilot 的 assistant.usage.quotaSnapshots，忽略单次调用的 token 和计费倍数。 */
export function copilotQuota(snapshots: unknown): Reading[] {
  const data = record(snapshots);
  const result: Reading[] = [];
  for (const key of ["premium_interactions", "chat", "completions"] as const) {
    const value = record(data?.[key]);
    if (!value) continue;
    const kind = key === "premium_interactions" ? "premium" : key;
    if (value.isUnlimitedEntitlement === true) {
      result.push({ kind, status: "unlimited" });
    } else if (percent(value.remainingPercentage)) {
      const date = typeof value.resetDate === "string" ? Date.parse(value.resetDate) : NaN;
      result.push({ kind, remaining: value.remainingPercentage, ...reset(date / 1000) });
    }
  }
  return result;
}

/** Bee 的 provider 响应头：只取明确的额度窗口，绝不把每分钟请求数或 token 限速当作订阅额度。 */
export function headerQuota(data: unknown): Reading[] {
  const headers = record(data);
  if (!headers) return [];
  const number = (key: string) => {
    const value = headers[key];
    return typeof value === "string" && /^[0-9.]{1,24}$/.test(value) ? Number(value) : undefined;
  };
  const codexWindow = (kind: string) => ({
    usedPercent: number(`x-codex-${kind}-used-percent`),
    windowDurationMins: number(`x-codex-${kind}-window-minutes`),
    resetsAt: number(`x-codex-${kind}-reset-at`),
  });
  const codex = codexQuota({
    primary: codexWindow("primary"),
    secondary: codexWindow("secondary"),
  });
  if (codex.length) return codex;
  return ["5h", "7d"].flatMap((key) =>
    claudeQuota({
      rateLimitType: key === "5h" ? "five_hour" : "seven_day",
      utilization: number(`anthropic-ratelimit-unified-${key}-utilization`),
      resetsAt: number(`anthropic-ratelimit-unified-${key}-reset`),
    }),
  );
}
