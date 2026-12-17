import { describe, expect, it, vi } from "vitest";
import { ClaudeStream } from "./claude-stream.js";
import { claudeQuota, codexQuota, copilotQuota, headerQuota, quotaReporter } from "./quota.js";

describe("service quota readings", () => {
  it("keeps the two Codex windows independent, ignores unrelated buckets and malformed numbers", () => {
    const primary = { windowDurationMins: 300, usedPercent: 0, resetsAt: 1704069000 };
    expect(
      codexQuota({
        primary,
        secondary: { usedPercent: 100 },
        credits: { balance: 25 },
        accountId: "private",
      }),
    ).toEqual([
      { kind: "primary", minutes: 300, remaining: 100, resetsAt: "2024-01-01T00:30:00.000Z" },
      { kind: "secondary", remaining: 0 },
    ]);
    expect(codexQuota({ limitId: "code_review", primary })).toEqual([]);
    for (const usedPercent of [-1, 101, NaN, null, "2", undefined])
      expect(codexQuota({ primary: { usedPercent } })).toEqual([]);
  });

  it("a delayed snapshot fills missing windows without rolling back newer notifications", () => {
    const report = vi.fn();
    const merge = quotaReporter(report);
    merge([{ kind: "primary", remaining: 22 }]);
    merge(
      [
        { kind: "primary", remaining: 50 },
        { kind: "secondary", remaining: 81 },
      ],
      "fill",
    );
    expect(report.mock.calls[1]?.[0]).toMatchObject([
      { kind: "primary", remaining: 22 },
      { kind: "secondary", remaining: 81 },
    ]);
  });

  it("handles status-only Claude events, fractional utilization, and repeated partial updates", () => {
    const report = vi.fn();
    const stream = new ClaudeStream(() => undefined);
    stream.onQuota = quotaReporter(report);
    const push = (info: unknown) =>
      stream.push(JSON.stringify({ type: "rate_limit_event", rate_limit_info: info }) + "\n");
    push({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1704069000, extra: "private" });
    for (let i = 0; i < 2; i++)
      push({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.92 });
    push({ status: "allowed", rateLimitType: "overage" });
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]![0]).toEqual([
      {
        kind: "primary",
        minutes: 300,
        status: "allowed",
        resetsAt: "2024-01-01T00:30:00.000Z",
        at: expect.any(String),
      },
      {
        kind: "secondary",
        minutes: 10080,
        status: "warning",
        remaining: 8,
        at: expect.any(String),
      },
    ]);
    expect(claudeQuota({ status: "rejected", rateLimitType: "seven_day_sonnet" })).toEqual([
      { kind: "sonnet", minutes: 10080, status: "rejected" },
    ]);
    expect(claudeQuota({ utilization: 99 })).toEqual([]);
  });

  it("reads both Claude windows even when only the 5h status is on the event itself", () => {
    const report = vi.fn();
    const stream = new ClaudeStream(() => undefined);
    stream.onQuota = quotaReporter(report);
    stream.push(
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          resetsAt: 1704069000,
          unifiedWindows: {
            five_hour: { utilization: 0.24 },
            seven_day: { utilization: 0.13, resetsAt: 1704672000 },
            overage: { utilization: 0.8 },
          },
        },
      }) + "\n",
    );
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toEqual([
      {
        kind: "primary",
        minutes: 300,
        remaining: 76,
        status: "allowed",
        resetsAt: "2024-01-01T00:30:00.000Z",
        at: expect.any(String),
      },
      {
        kind: "secondary",
        minutes: 10080,
        remaining: 87,
        resetsAt: "2024-01-08T00:00:00.000Z",
        at: expect.any(String),
      },
    ]);
  });

  it("scopes a rejection to its own window and ignores malformed or unrelated buckets", () => {
    expect(
      claudeQuota({
        status: "rejected",
        rateLimitType: "seven_day",
        unifiedWindows: {
          five_hour: { utilization: 0, status: "allowed" },
          seven_day: { utilization: 1 },
          seven_day_opus: { utilization: 0.25 },
          seven_day_sonnet: { utilization: 25 },
          overage: { status: "rejected" },
        },
      }),
    ).toEqual([
      { kind: "primary", minutes: 300, status: "allowed", remaining: 100 },
      { kind: "secondary", minutes: 10080, status: "rejected", remaining: 0 },
      { kind: "opus", minutes: 10080, remaining: 75 },
    ]);
    expect(
      claudeQuota({ status: "allowed", unifiedWindows: { seven_day: { utilization: 0.4 } } }),
    ).toEqual([{ kind: "secondary", minutes: 10080, remaining: 60 }]);
  });

  it("only recognizes explicit subscription headers on Bee", () => {
    expect(
      headerQuota({ "x-ratelimit-remaining-tokens": "1024", "x-ratelimit-limit-tokens": "4096" }),
    ).toEqual([]);
    expect(
      headerQuota({
        "x-codex-primary-used-percent": "12.5",
        "x-codex-primary-window-minutes": "300",
        cookie: "private",
      }),
    ).toEqual([{ kind: "primary", minutes: 300, remaining: 87.5 }]);
    expect(
      headerQuota({
        "anthropic-ratelimit-unified-7d-utilization": "0.8",
        "anthropic-ratelimit-unified-7d-reset": "1704069000",
      }),
    ).toEqual([
      { kind: "secondary", minutes: 10080, remaining: 20, resetsAt: "2024-01-01T00:30:00.000Z" },
    ]);
  });
  it("does not invert Copilot remaining percentages or treat unlimited as exhausted", () => {
    expect(
      copilotQuota({
        premium_interactions: { remainingPercentage: 13, resetDate: "2026-12-01T00:00:00Z" },
        chat: { isUnlimitedEntitlement: true, remainingPercentage: 0 },
        completions: { remainingPercentage: -1 },
      }),
    ).toEqual([
      { kind: "premium", remaining: 13, resetsAt: "2026-12-01T00:00:00.000Z" },
      { kind: "chat", status: "unlimited" },
    ]);
  });
});
