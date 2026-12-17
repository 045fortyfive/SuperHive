import type { QuotaWindow } from "./hive-protocol.js";

type Reading = Omit<QuotaWindow, "at">;
type Report = (quota: QuotaWindow[]) => void;

/** 同一轮的增量通知按窗口合并。重复读数每分钟最多更新一次，切模型/账号不拼上一轮的数据。 */
export function quotaReporter(report?: Report) {
  const windows = new Map<Reading["kind"], QuotaWindow>();
  return (readings: Reading[], mode: "update" | "fill" = "update") => {
    if (!report || !readings.length) return;
    const now = Date.now();
    let changed = false;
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
    if (changed) report([...windows.values()]);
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

/** Claude Code 的 allowed 事件经常只有状态和重置时间。utilization 是比例，缺失不代表 0。 */
export function claudeQuota(info: unknown): Reading[] {
  const value = record(info);
  if (!value) return [];
  const type = value.rateLimitType;
  const kind =
    type === "seven_day_opus"
      ? "opus"
      : type === "seven_day_sonnet"
        ? "sonnet"
        : type === "seven_day"
          ? "secondary"
          : type === "five_hour" || type == null
            ? "primary"
            : undefined;
  if (!kind) return [];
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
      ...(type ? { minutes: type === "five_hour" ? 300 : 10080 } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(status ? { status } : {}),
    },
  ];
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
