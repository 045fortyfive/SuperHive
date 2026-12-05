// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlowOperation } from "@superhive/protocol";
import {
  SlowOpsList,
  formatDuration,
  groupSlowOps,
  useSlowOps,
  type SlowOpsState,
} from "./slow-ops";
import { getLocalePreference, setLocalePreference } from "./i18n";
import { TimeFormatContext } from "./message-time";
import { hoverTooltip } from "./test-hover";

const settings = {
  thresholdMs: 3000,
  requestThresholdMs: 5000,
  capacity: 200,
  alertMs: 15_000,
  lockWaitAlertMs: 10_000,
};

let sequence = 0;
function op(overrides: Partial<SlowOperation> & { at?: string } = {}): SlowOperation {
  sequence++;
  return {
    id: `op-${sequence}`,
    at: new Date().toISOString(),
    kind: "git",
    name: "git status",
    durationMs: 4_000,
    ...overrides,
  };
}

let latest: SlowOpsState | undefined;
function Harness() {
  const state = useSlowOps();
  latest = state;
  return state.enabled ? <SlowOpsList operations={state.operations} label="最近慢操作" /> : null;
}

/** 模拟服务端在连上时发来的全集 */
function renderLoaded(operations: SlowOperation[]) {
  render(<Harness />);
  act(() => latest!.receiveSnapshot({ ...settings, operations }));
}

describe("recent slow operations", () => {
  beforeEach(() => {
    latest = undefined;
  });
  afterEach(() => {
    cleanup();
  });

  it("主线程卡顿：标「卡顿」，写出卡住时在跑的事和同时在做的事；认不出时说没认出", () => {
    renderLoaded([
      op({
        kind: "stall",
        name: "GET /api/local/worktrees/:roomId",
        durationMs: 840,
        during: ["worktrees.list", "ws invocation.report"],
        roomId: "build",
      }),
      op({ kind: "stall", name: "unknown", durationMs: 620 }),
    ]);
    const row = screen.getByText("GET /api/local/worktrees/:roomId").closest("li")!;
    expect(row.querySelector(".slow-op-kind.stall")?.textContent).toBe("卡顿");
    expect(row.textContent).toContain("同时在做 worktrees.list、ws invocation.report");
    expect(row.textContent).toContain("#build");
    expect(row.textContent).toContain("840 毫秒");
    expect(screen.getByText("没认出在做什么")).toBeTruthy();
  });

  it("lists details without pop-up notices", () => {
    renderLoaded([
      op({
        kind: "lock",
        name: "worktrees.lock runtimeWorkspaces",
        durationMs: 120,
        waitMs: 25_400,
        source: "POST /api/agent/worktree",
        repo: "/Users/me/Coding/ai-hive",
      }),
      op({ name: "git fetch", durationMs: 4_200, failed: true }),
    ]);
    // 特别慢的也不弹提示
    act(() => latest!.receive(op({ name: "git push", durationMs: 20_000, alert: true })));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    const list = screen.getByRole("list", { name: "最近慢操作" });
    expect(list.textContent).toContain("worktrees.lock runtimeWorkspaces");
    expect(screen.getByText("等锁 25 秒")).toBeTruthy();
    expect(screen.getByText("120 毫秒")).toBeTruthy();
    expect(screen.getByText(/来自 POST \/api\/agent\/worktree/)).toBeTruthy();
    expect(screen.getByText("ai-hive").getAttribute("aria-description")).toBe(
      "/Users/me/Coding/ai-hive",
    );
    expect(screen.getByText("git fetch").closest("li")?.className).toContain("failed");
  });

  it("does not count the same pushed operation twice", () => {
    renderLoaded([op({ name: "git status" })]);
    act(() => latest!.receive(op({ name: "git log" })));
    act(() => latest!.receive(latest!.operations[0]!));
    expect(latest!.operations).toHaveLength(2);
    expect(screen.getByRole("list", { name: "最近慢操作" }).children).toHaveLength(2);
  });

  it("stays hidden until the server sends a snapshot, which only the local owner gets", () => {
    render(<Harness />);
    expect(screen.queryByRole("list", { name: "最近慢操作" })).toBeNull();
    // 推来的单条不会让它出现：先得有全集
    act(() => latest!.receive(op({ alert: true, durationMs: 20_000 })));
    expect(latest!.enabled).toBe(false);
    act(() => latest!.receiveSnapshot({ ...settings, operations: [] }));
    expect(latest!.enabled).toBe(true);
  });

  it("replaces the list with a new snapshot after reconnecting", () => {
    renderLoaded([op({ name: "git fetch" }), op({ name: "git log" })]);
    expect(latest!.operations).toHaveLength(2);
    // Server 重启后全集变短：以新的全集为准
    act(() => latest!.receiveSnapshot({ ...settings, operations: [op({ name: "git push" })] }));
    expect(latest!.operations.map((item) => item.name)).toEqual(["git push"]);
  });

  it("groups the same operation within a minute, keeping the slowest duration", () => {
    const base = Date.parse("2026-11-19T10:00:00Z");
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
    const groups = groupSlowOps([
      op({ id: "a", at: at(100), durationMs: 3_000 }),
      op({ id: "b", at: at(90), name: "git log", durationMs: 3_000 }),
      op({ id: "c", at: at(60), durationMs: 9_000 }),
      op({ id: "d", at: at(10), durationMs: 4_000 }),
      // 和上一次隔了 70 秒：另起一组
      op({ id: "e", at: at(-60), durationMs: 4_000 }),
    ]);
    expect(groups.map((group) => [group.latest.id, group.slowest.id, group.count])).toEqual([
      ["a", "c", 3],
      ["b", "b", 1],
      ["e", "e", 1],
    ]);
  });

  it("发生时间精确到秒，别的天带上哪天，跟界面语言和 12/24 小时制（原来按浏览器语言）；悬停看完整日期", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 17, 13));
    // 本地时间构造：测试机在哪个时区都一样
    const local = (y: number, m: number, d: number, h: number, min: number, sec: number) =>
      new Date(y, m - 1, d, h, min, sec).toISOString();
    const operations = [
      op({ name: "git fetch", at: local(2026, 12, 5, 14, 31, 5) }),
      op({ name: "git log", at: local(2026, 12, 4, 23, 59, 58) }),
      op({ name: "git push", at: local(2025, 12, 3, 9, 0, 0) }),
    ];
    const times = () =>
      [...document.querySelectorAll(".slow-op-main small time")].map((el) => el.textContent);
    const original = getLocalePreference();
    try {
      const view = render(
        <TimeFormatContext.Provider value="24h">
          <SlowOpsList operations={operations} label="最近慢操作" />
        </TimeFormatContext.Provider>,
      );
      expect(times()).toEqual(["14:31:05", "昨天 23:59:58", "2025年12月3日 09:00:00"]);
      setLocalePreference("en");
      view.rerender(
        <TimeFormatContext.Provider value="12h">
          <SlowOpsList operations={operations} label="最近慢操作" />
        </TimeFormatContext.Provider>,
      );
      expect(times()).toEqual(["02:31:05 PM", "Yesterday 11:59:58 PM", "Dec 3, 2025, 09:00:00 AM"]);
      vi.useRealTimers();
      expect(await hoverTooltip(document.querySelectorAll(".slow-op-main small time")[1]!)).toBe(
        "Friday, December 4, 2026 at 11:59:58 PM",
      );
    } finally {
      vi.useRealTimers();
      setLocalePreference(original);
    }
  });

  it("formats durations", () => {
    expect(formatDuration(850.4)).toBe("850 毫秒");
    expect(formatDuration(3_000)).toBe("3 秒");
    expect(formatDuration(112_345)).toBe("112 秒");
  });
});
