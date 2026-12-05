// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentUsage, UsageSummary } from "@superhive/protocol";
import {
  InvocationUsage,
  UsageSection,
  estimateCells,
  estimateCost,
  estimateCostDetail,
  formatTokens,
  describeCacheWrite,
  hitRateTone,
  resetUsageSettings,
  setModelPrice,
  setUsageSettings,
} from "./usage";
import { resetModelCatalog, setModelCatalogLoader } from "./model-catalog";
import { TimeFormatContext } from "./message-time";

const reference = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
const catalogPayload = {
  updatedAt: "2026-11-30T00:00:00.000Z",
  models: {
    "gpt-6-astra": {
      id: "openai/gpt-6-astra",
      name: "GPT-6 Astra",
      vendor: "openai",
      contextWindow: 400_000,
      price: reference,
    },
  },
};

const agentId = "00000000-0000-4000-8000-0000000000a1";
const usage: AgentUsage = {
  model: "claude-opus-5-5",
  inputTokens: 1_000,
  cacheWriteTokens: 430_000,
  cacheReadTokens: 0,
  outputTokens: 2_000,
  requests: 1,
  firstRequest: { inputTokens: 1_000, cacheWriteTokens: 430_000, cacheReadTokens: 0 },
  peakContextTokens: 431_000,
  peakCacheWriteTokens: 430_000,
  reportedCostUsd: 2.2,
  session: "resumed",
  idleMs: 30 * 60_000,
  idleBasis: "request",
};
const totals = {
  inputTokens: 1_000,
  cacheWriteTokens: 430_000,
  cacheReadTokens: 0,
  outputTokens: 2_000,
  turns: 1,
  requests: 1,
  reportedCostUsd: 2.2,
  largeCacheWrites: 1,
};
const summary: UsageSummary = {
  roomId: "general",
  since: "2026-10-30T00:00:00.000Z",
  cacheWriteAlertTokens: 200_000,
  totals,
  agents: [
    {
      ...totals,
      agentId,
      agentName: "rd-claude",
      models: ["claude-opus-5-5"],
      latest: {
        invocationId: "00000000-0000-4000-8000-000000000001",
        roomId: "general",
        messageId: "00000000-0000-4000-8000-000000000002",
        agentId,
        agentName: "rd-claude",
        createdAt: new Date().toISOString(),
        usage,
      },
    },
  ],
  cells: [{ ...totals, agentId, day: "2026-10-31", model: "claude-opus-5-5" }],
  recent: [
    {
      invocationId: "00000000-0000-4000-8000-000000000001",
      roomId: "general",
      messageId: "00000000-0000-4000-8000-000000000002",
      agentId,
      agentName: "rd-claude",
      createdAt: new Date().toISOString(),
      usage,
    },
  ],
};

afterEach(() => {
  cleanup();
  resetModelCatalog();
  setModelPrice("claude-opus-5-5", undefined);
  resetUsageSettings();
  localStorage.clear();
});

describe("usage estimates", () => {
  it("prefers configured prices and falls back to the runtime's own estimate", () => {
    expect(estimateCost(usage, undefined)).toBe(2.2);
    expect(
      estimateCost(usage, { input: 4, cacheWrite: 5, cacheRead: 0.4, output: 20 }),
    ).toBeCloseTo((1_000 * 4 + 430_000 * 5 + 2_000 * 20) / 1_000_000);
    expect(estimateCost({ ...usage, reportedCostUsd: 0 }, undefined)).toBeUndefined();
  });

  it("flags totals as incomplete when a model has neither a price nor a reported cost", () => {
    const codex = { ...totals, reportedCostUsd: 0, model: "gpt-6-astra" };
    expect(estimateCells([{ ...totals, model: "claude-opus-5-5" }, codex], {})).toEqual({
      usd: 2.2,
      complete: false,
      reference: false,
    });
    expect(formatTokens(431_000)).toBe("431k");
    expect(formatTokens(1_250_000)).toBe("1.25M");
  });
});

describe("reference prices from models.dev", () => {
  it("only applies when there is no configured price and no runtime estimate", () => {
    const configured = { input: 4, cacheWrite: 5, cacheRead: 0.4, output: 20 };
    // 自己填的 > Runtime 自报 > 参考价
    expect(estimateCostDetail(usage, configured, reference).reference).toBe(false);
    expect(estimateCostDetail(usage, undefined, reference)).toEqual({
      usd: 2.2,
      reference: false,
    });
    const codex = { ...usage, reportedCostUsd: 0 };
    const detail = estimateCostDetail(codex, undefined, reference);
    expect(detail.reference).toBe(true);
    expect(detail.usd).toBeCloseTo((1_000 * 1 + 430_000 * 1.25 + 2_000 * 5) / 1_000_000);
    expect(
      estimateCells(
        [
          { ...totals, model: "claude-opus-5-5" },
          { ...totals, reportedCostUsd: 0, model: "gpt-6-astra" },
        ],
        {},
        new Map([["gpt-6-astra", { price: reference }]]),
      ),
    ).toMatchObject({ complete: true, reference: true });
  });

  it("marks reference prices in the room usage and shows them as hints in the price form", async () => {
    const loadCatalog = vi.fn().mockResolvedValue(catalogPayload);
    setModelCatalogLoader(loadCatalog);
    const codexTotals = { ...totals, reportedCostUsd: 0 };
    const load = vi.fn().mockResolvedValue({
      ...summary,
      totals: codexTotals,
      agents: [{ ...summary.agents[0]!, ...codexTotals, models: ["gpt-6-astra"] }],
      cells: [{ ...codexTotals, agentId, day: "2026-10-31", model: "gpt-6-astra" }],
    });
    const { container } = render(<UsageSection roomId="general" load={load} />);
    await waitFor(() => expect(screen.getAllByText("参考价").length).toBeGreaterThan(0));
    expect(loadCatalog).toHaveBeenCalledWith(["gpt-6-astra"]);
    // 1000×1 + 430000×1.25 + 2000×5 ≈ $0.548
    expect(screen.getAllByText("≈$0.548").length).toBeGreaterThan(0);
    // 第一行是提醒设置，后面才是各模型的价格
    const row = [...container.querySelectorAll(".usage-price-row")].find((item) =>
      item.querySelector("legend")?.textContent?.includes("gpt-6-astra"),
    )!;
    const input = row.querySelector("input")!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("1");
    // 填了价格：以自己填的为准，不再标参考价
    setModelPrice("gpt-6-astra", { input: 2, cacheWrite: 2, cacheRead: 2, output: 2 });
    await waitFor(() => expect(screen.queryAllByText("参考价")).toHaveLength(0));
    setModelPrice("gpt-6-astra", undefined);
  });

  it("fills in the context window on the invocation when the runtime did not report one", async () => {
    setModelCatalogLoader(vi.fn().mockResolvedValue(catalogPayload));
    render(<InvocationUsage usage={{ ...usage, model: "gpt-6-astra", reportedCostUsd: 0 }} />);
    await waitFor(() => expect(screen.getByText("431k / 400k")).toBeTruthy());
    expect(screen.getByText("参考价")).toBeTruthy();
  });
});

describe("hit rate tone", () => {
  it("colours the meter by band; no rate means no colour", () => {
    expect(hitRateTone(undefined)).toBeUndefined();
    expect(hitRateTone(0.976)).toBe("good");
    expect(hitRateTone(0.9)).toBe("good");
    expect(hitRateTone(0.768)).toBe("fair");
    expect(hitRateTone(0.276)).toBe("poor");
  });
});

describe("cache write explanations", () => {
  it("separates observed facts from the likely cause and uses the observed cache lifetime", () => {
    expect(describeCacheWrite(usage, { cacheTtlMinutes: 5 })).toEqual({
      facts: ["续接会话", "距上次模型请求 30 分钟", "有效期未观测到，按 5 分钟 假定"],
      likely: "可能原因：间隔超过缓存有效期，缓存已过期",
    });
    // 上一轮观测到是 1 小时写入：30 分钟内不该推测为过期
    expect(
      describeCacheWrite({ ...usage, previousCacheTtlMs: 3_600_000 }, { cacheTtlMinutes: 5 }),
    ).toEqual({
      facts: ["续接会话", "距上次模型请求 30 分钟", "上一轮缓存按 60 分钟 有效期写入"],
      likely: "可能原因：会话压缩、上游换了路由或网关没有命中（间隔在有效期内）",
    });
    expect(
      describeCacheWrite({ ...usage, idleBasis: "turn" }, { cacheTtlMinutes: 60 }).facts[1],
    ).toBe("距上一轮结束约 30 分钟（按回合估算）");
    expect(describeCacheWrite({ ...usage, session: "new" }).likely).toBe(
      "新会话开局，整段写入是正常的",
    );
  });
});

describe("usage views", () => {
  it("explains a large cache write on the invocation", () => {
    render(<InvocationUsage usage={usage} />);
    expect(screen.getByText("单次缓存写入 430k token")).toBeTruthy();
    expect(screen.getByText(/观测：续接会话，距上次模型请求 30 分钟/)).toBeTruthy();
    expect(screen.getByText(/会话已有 431k token/)).toBeTruthy();
    expect(screen.getByText("0%")).toBeTruthy();
    expect(screen.getByText("$2.20")).toBeTruthy();
  });

  it("shows the time to first output and the whole turn when the Bridge measured them", () => {
    const { unmount } = render(
      <InvocationUsage usage={{ ...usage, firstOutputMs: 3_240, turnMs: 95_000 }} />,
    );
    expect(screen.getByText("首个输出 3.2 秒 · 整轮 2 分钟")).toBeTruthy();
    unmount();
    render(<InvocationUsage usage={{ ...usage, turnMs: 8_000 }} />);
    expect(screen.getByText("整轮 8 秒")).toBeTruthy();
  });

  it("says when the context was auto-compacted during the turn", () => {
    render(
      <InvocationUsage
        usage={{
          ...usage,
          compactions: [{ preTokens: 289_737, postTokens: 10_079, durationMs: 12_835 }],
        }}
      />,
    );
    expect(
      screen.getByText("上下文已自动压缩：290k → 10.1k token。 压缩用了 13 秒。"),
    ).toBeTruthy();
  });

  it("shows the context at the end of the turn and when its cache expires", () => {
    render(
      <InvocationUsage
        usage={{
          ...usage,
          compactWindow: 400_000,
          lastContextTokens: 121_010,
          cacheTtlMs: 3_600_000,
          lastRequestAt: "2026-11-24T03:00:00.000Z",
        }}
      />,
    );
    expect(
      screen.getByText(
        "自动压缩阈值 400k token：会话接近这个大小时自动压缩。 本轮结束时上下文 121k token。",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/缓存按这一轮最后一次模型请求算，约在 .+ 过期（有效期 60 分钟）。/),
    ).toBeTruthy();
  });

  it("缓存过期时间和消息流一个写法：今天的只写时分，昨天那一轮写「昨天 15:00」，跟 12/24 小时制", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 17, 13));
    const cached = (hour: number, day = 5) => ({
      ...usage,
      cacheTtlMs: 3_600_000,
      lastRequestAt: new Date(2026, 11, day, hour, 0).toISOString(),
    });
    const { rerender } = render(<InvocationUsage usage={cached(14)} />);
    expect(screen.getByText(/约在 15:00 过期/)).toBeTruthy();
    rerender(<InvocationUsage usage={cached(14, 4)} />);
    expect(screen.getByText(/约在 昨天 15:00 过期/)).toBeTruthy();
    rerender(
      <TimeFormatContext.Provider value="12h">
        <InvocationUsage usage={cached(14, 4)} />
      </TimeFormatContext.Provider>,
    );
    expect(screen.getByText(/约在 昨天 下午03:00 过期/)).toBeTruthy();
    vi.useRealTimers();
  });

  it("shows the compaction threshold that actually applied for this model", () => {
    const { rerender } = render(<InvocationUsage usage={{ ...usage, compactWindow: 400_000 }} />);
    expect(screen.getByText("自动压缩阈值 400k token：会话接近这个大小时自动压缩。")).toBeTruthy();
    // 模型上下文比阈值小：Claude Code 按模型上限压缩
    rerender(
      <InvocationUsage usage={{ ...usage, compactWindow: 400_000, contextWindow: 200_000 }} />,
    );
    expect(
      screen.getByText(
        "自动压缩阈值 400k token，但这个模型的上下文只有 200k：实际按模型上限，接近 200k 时压缩。",
      ),
    ).toBeTruthy();
  });

  it("shows per-agent usage and lists large cache writes with their reason", async () => {
    const load = vi.fn().mockResolvedValue(summary);
    const onStartTopic = vi.fn();
    const { container } = render(
      <UsageSection
        roomId="general"
        load={load}
        onStartTopic={onStartTopic}
        participants={[
          {
            id: agentId,
            roomId: "general",
            username: "rd-claude",
            type: "agent",
            status: "online",
            joinedAt: "2026-10-31T00:00:00.000Z",
            lastSeenAt: "2026-10-31T00:00:00.000Z",
          },
          {
            id: "00000000-0000-4000-8000-0000000000b2",
            roomId: "general",
            username: "rd-omp",
            type: "agent",
            status: "online",
            joinedAt: "2026-10-31T00:00:00.000Z",
            lastSeenAt: "2026-10-31T00:00:00.000Z",
          },
        ]}
      />,
    );
    await waitFor(() => expect(screen.getAllByText("@rd-claude").length).toBeGreaterThan(0));
    expect(load).toHaveBeenCalledWith("general", 1, 200_000);
    // 大额写入一行一条：名字、大小、短原因标签；完整说明放在悬停提示里
    const write = container.querySelector(".usage-write")!;
    expect(write.querySelector(".usage-write-tokens")?.textContent).toBe("430k");
    expect(write.querySelector(".usage-reason")?.textContent).toBe("缓存过期");
    expect(screen.getAllByText(/可能原因：间隔超过缓存有效期/).length).toBeGreaterThan(0);
    // 会话超过 30 万：提示并给出开新话题的入口
    expect(screen.getByText(/会话偏大（≥ 300k token）/)).toBeTruthy();
    screen.getByRole("button", { name: "开启新话题" }).click();
    expect(onStartTopic).toHaveBeenCalled();
    // 没有用量的 Agent 收成一句话，点开才列名字
    const silent = screen.getByRole("button", { name: "1 个 Agent 没有用量记录" });
    expect(silent.getAttribute("aria-expanded")).toBe("false");
    const names = screen.getByText(/没有用量记录：@rd-omp/);
    expect(names.closest("[hidden]")).toBeTruthy();
    fireEvent.click(silent);
    expect(silent.getAttribute("aria-expanded")).toBe("true");
    expect(names.closest("[hidden]")).toBeNull();
    // 价格与提醒设置同样是折叠按钮，不用浏览器原生 details
    expect(container.querySelector("details")).toBeNull();
    const pricing = screen.getByRole("button", { name: "价格与提醒设置" });
    fireEvent.click(pricing);
    expect(pricing.getAttribute("aria-expanded")).toBe("true");
    // 阈值可配：调高后重新按新阈值拉取
    setUsageSettings({ cacheWriteAlertTokens: 500_000 });
    await waitFor(() => expect(load).toHaveBeenCalledWith("general", 1, 500_000));
    expect(screen.getAllByText("≈$2.20").length).toBeGreaterThan(0);
    setModelPrice("claude-opus-5-5", { input: 0, cacheWrite: 1, cacheRead: 0, output: 0 });
    await waitFor(() => expect(screen.getAllByText("≈$0.430").length).toBeGreaterThan(0));
  });
});
