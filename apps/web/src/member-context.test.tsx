// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { MemberContextBadge, memberContextHint } from "./member-context";

const agent: Participant = {
  id: "11111111-1111-4111-8111-111111111111",
  roomId: "general",
  username: "rd-claude",
  type: "agent",
  status: "online",
  joinedAt: "2026-11-24T00:00:00.000Z",
  lastSeenAt: "2026-11-24T00:00:00.000Z",
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** 徽标里的两段：上下文、缓存，各自有没有变橙；没有缓存那段时 cache 是 undefined */
function parts(container: HTMLElement) {
  const badge = container.querySelector<HTMLElement>(".member-context");
  const warned = (selector: string) => {
    const part = badge?.querySelector(selector);
    return part ? part.classList.contains("warning") : undefined;
  };
  return { badge, size: warned(".member-context-size"), cache: warned(".member-context-cache") };
}

describe("成员的上下文和缓存", () => {
  it("显示上下文、离压缩阈值多远和缓存还剩几分钟", () => {
    vi.useFakeTimers({ now: Date.parse("2026-11-24T11:13:20.000Z") });
    const context = {
      contextTokens: 121_010,
      compactWindow: 400_000,
      contextWindow: 1_000_000,
      cacheExpiresAt: "2026-11-24T12:00:00.000Z",
      at: "2026-11-24T11:00:00.000Z",
    };
    const { container } = render(<MemberContextBadge participant={{ ...agent, context }} />);
    const { badge } = parts(container);
    expect(badge?.textContent).toBe("121k/400k · 缓存 46 分");
    expect(badge?.getAttribute("aria-label")).toBe(
      [
        "上一轮结束时上下文 121k token。",
        "离自动压缩阈值 400k 还有 279k。",
        "缓存约剩 46 分钟（从最后一次模型请求算起），过期后下一轮要整段重写缓存。",
      ].join("\n"),
    );
    // 时间到了：缓存那段跟着消失，只剩上下文，不再写「缓存已过期」；说明只留在悬停提示里
    vi.setSystemTime(Date.parse("2026-11-24T12:00:30.000Z"));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    const expired = parts(container);
    expect(expired.badge?.textContent).toBe("121k/400k");
    expect(expired.size).toBe(false);
    expect(expired.cache).toBeUndefined();
    expect(memberContextHint(context, Date.now())).toContain(
      "缓存已过期：下一轮要把整段会话重新写进缓存，更慢也更贵。",
    );
  });

  it("模型上下文比阈值小：按模型上限算，并说明；不知道缓存有效期就不显示缓存", () => {
    const context = {
      contextTokens: 180_000,
      compactWindow: 400_000,
      contextWindow: 200_000,
      at: "2026-11-24T11:00:00.000Z",
    };
    const { container } = render(<MemberContextBadge participant={{ ...agent, context }} />);
    expect(parts(container).badge?.textContent).toBe("180k/200k");
    // 接近阈值：上下文那段用 warning 色提醒；没有缓存那段
    expect(parts(container).size).toBe(true);
    expect(parts(container).cache).toBeUndefined();
    expect(memberContextHint(context, Date.now())).toContain(
      "设的阈值是 400k，但模型上下文只有 200k，按模型上限压缩。",
    );
  });

  it("没有上下文信息（人、旧版 Bridge、没跑过）就不显示", () => {
    const { container } = render(<MemberContextBadge participant={agent} />);
    expect(container.textContent).toBe("");
  });
});

describe("上下文快到阈值才变橙，缓存过期后不显示", () => {
  const now = Date.parse("2026-11-24T11:13:20.000Z");
  const renderWith = (contextTokens: number, cacheMinutes: number | undefined) => {
    vi.useFakeTimers({ now });
    return render(
      <MemberContextBadge
        participant={{
          ...agent,
          context: {
            contextTokens,
            compactWindow: 400_000,
            contextWindow: 1_000_000,
            ...(cacheMinutes === undefined
              ? {}
              : { cacheExpiresAt: new Date(now + cacheMinutes * 60_000).toISOString() }),
            at: "2026-11-24T11:00:00.000Z",
          },
        }}
      />,
    );
  };

  it.each([
    // 上下文 token，缓存还剩几分钟（负数是已经过期），上下文那段变不变橙，缓存那段变不变橙（undefined 是没显示）
    ["快到压缩阈值、缓存还剩很久：只有上下文变橙", 335_000, 53, true, false],
    ["缓存已过期、没到阈值：缓存那段不显示，上下文也不变橙", 313_000, -12, false, undefined],
    ["缓存过期很久（空闲的 Agent）：同样只剩上下文", 278_000, -360, false, undefined],
    ["缓存已过期、快到阈值：只有上下文变橙", 321_000, -12, true, undefined],
    ["两项都没到：都不变橙", 278_000, 39, false, false],
    ["缓存快过期但没过期：照常显示，不变橙", 278_000, 3, false, false],
    ["刚好到阈值（80%）：上下文变橙", 320_000, 39, true, false],
    ["差一点到阈值：不变橙", 319_900, 39, false, false],
  ])("%s", (_, contextTokens, cacheMinutes, size, cache) => {
    const { container } = renderWith(contextTokens, cacheMinutes);
    expect(parts(container)).toMatchObject({ size, cache });
  });

  it("缓存过期后只剩上下文：整行没有「缓存已过期」，也没有变橙的段", () => {
    const { container } = renderWith(313_000, -12);
    expect(parts(container).badge?.textContent).toBe("313k/400k");
    expect(container.querySelector(".warning")).toBeNull();
  });

  it("中间的点留在外层：外层不再整段变橙，读起来还是一行", () => {
    const { container } = renderWith(335_000, 53);
    const { badge } = parts(container);
    expect(badge?.classList.contains("warning")).toBe(false);
    expect(badge?.textContent).toBe("335k/400k · 缓存 53 分");
    // 外层自己的文字只有那个点，两段各是一个元素
    const ownText = [...(badge?.childNodes ?? [])]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join("");
    expect(ownText).toBe(" · ");
    expect(badge?.children).toHaveLength(2);
  });

  it("不知道缓存有效期：只有上下文那段，没有点和缓存", () => {
    const { container } = renderWith(398_000, undefined);
    const { badge, size, cache } = parts(container);
    expect(badge?.textContent).toBe("398k/400k");
    expect(size).toBe(true);
    expect(cache).toBeUndefined();
  });
});

describe("member-context.css：只有上下文那段会变橙", () => {
  const css = readFileSync(path.join(import.meta.dirname, "styles/member-context.css"), "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`\n${selector} {`);
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("}", start));
  };

  it("整块不一起变橙：warning 色只落在上下文那段上，中间的点不变；缓存那段没有 warning", () => {
    expect(css).not.toContain(".member-context.warning");
    expect(rule(".member-context")).not.toContain("--warning");
    expect(rule(".member-context-size.warning")).toContain("color: var(--warning);");
    expect(css).not.toContain(".member-context-cache.warning");
  });
});
