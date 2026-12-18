// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { MIN_NAME_WIDTH, RunningChips, fitChips, layoutChips } from "./running-chips";

const at = "2026-12-05T06:00:00.000Z";

const agent = (name: string, status: Participant["status"] = "busy"): Participant =>
  ({ id: name, roomId: "general", username: name, type: "agent", status }) as Participant;
const message = (id: string, seq: number): ChatMessage => ({
  id,
  roomId: "general",
  seq,
  senderId: "rd",
  senderName: "rd",
  senderType: "human",
  content: `@${id} 做一件事`,
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
});
const task = (name: string, status: Invocation["status"] = "running"): Invocation => ({
  id: `task-${name}`,
  roomId: "general",
  messageId: `msg-${name}`,
  agentId: name,
  agentName: name,
  requesterName: "rd",
  requesterType: "human",
  status,
  attempts: 1,
  createdAt: at,
  updatedAt: at,
  startedAt: at,
});

/**
 * jsdom 不排版：按 class 给出宽度。一行 300px，「正在处理」占 60px，每个胶囊 100px，「+N」30px，
 * 间距按 0 算（没加载样式表），所以胶囊只放得下两个加一个「+N」
 */
function stubLayout(rowWidth = 300, nameWidth = 0) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("typing") ? rowWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.classList.contains("typing-agent")
      ? 100
      : this.tagName === "STRONG"
        ? nameWidth
        : this.classList.contains("typing-more")
          ? 30
          : this.classList.contains("typing-label")
            ? 60
            : 0;
    return { width, height: 26, top: 500, left: 20, right: 20 + width, bottom: 526 } as DOMRect;
  });
}

function setup(rows: Array<{ name: string; status?: Invocation["status"] }>) {
  const participants = rows.map(({ name }) => agent(name));
  const tasks = rows.map(({ name, status }) => task(name, status));
  const messages = rows.map(({ name }, index) => message(`msg-${name}`, index + 1));
  const jump = {
    jumpToMessage: vi.fn(),
    jumpToProcess: vi.fn(() => true),
    locateAttention: vi.fn(),
    flashOrigin: vi.fn(),
  };
  const view = render(
    <RunningChips
      participants={participants}
      invocations={new Map(tasks.map((item) => [item.id, item]))}
      messages={messages}
      roomId="general"
      username="rd"
      isOwner
      jump={jump}
    />,
  );
  const bar = screen.getByRole("status");
  /** 露在外面的胶囊（量宽度那一排不算） */
  const shown = () =>
    [...bar.querySelectorAll("ul .typing-agent strong")].map((node) => node.textContent);
  return { view, jump, bar, shown };
}

/** 「+N」菜单里列出的名字（右边的跑了多久不算） */
const names = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.querySelector("span")?.textContent);

beforeEach(() => stubLayout());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("对话里的提问和任务只在屏幕外提示，同一人的另一条提问仍能跳到", () => {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  const worker = task("Bee");
  const waiting = task("Codex", "waiting_human");
  const older = {
    ...waiting,
    id: "older",
    updatedAt: "2026-12-04T00:00:00Z",
    messageId: "earlier",
  };
  const tasks = [worker, waiting, older];
  const [runningCard, question] = [worker, waiting].map(({ id }) => {
    const card = document.createElement("article");
    card.dataset.activityId = id;
    root.append(card);
    return card;
  }) as [HTMLElement, HTMLElement];
  const observe = vi.fn();
  const disconnect = vi.fn();
  let notify: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof notify, options: IntersectionObserverInit) {
        expect(options.root).toBe(host);
        notify = callback;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    },
  );
  const jump = {
    jumpToMessage: vi.fn(),
    jumpToProcess: vi.fn(),
    locateAttention: vi.fn(),
    flashOrigin: vi.fn(),
  };
  const view = render(
    <RunningChips
      messageList={host}
      participants={[agent("Bee"), agent("Codex")]}
      invocations={new Map(tasks.map((item) => [item.id, item]))}
      messages={[]}
      roomId="general"
      username="rd"
      isOwner
      jump={jump}
    />,
  );
  expect(observe).toHaveBeenCalledWith(runningCard);
  expect(observe).toHaveBeenCalledWith(question);
  act(() => notify([runningCard, question].map((target) => ({ target, isIntersecting: true }))));
  expect(screen.queryByRole("button", { name: "Bee" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Codex 等你回答" }));
  expect(jump.locateAttention).toHaveBeenCalledWith(older);
  act(() => notify([{ target: question, isIntersecting: false }]));
  fireEvent.click(screen.getByRole("button", { name: "Codex 等你回答" }));
  expect(jump.locateAttention).toHaveBeenLastCalledWith(waiting);
  view.unmount();
  expect(disconnect).toHaveBeenCalled();
});

describe("fitChips", () => {
  it("全放得下就全放", () => {
    expect(fitChips([100, 100, 100], 320, 30, 6)).toBe(3);
  });

  it("放不下时末尾留出「+N」的位置", () => {
    // 三个是 312，单看放得下 320；可还要放「+N」：312 + 6 + 30 = 348 超了，只能放两个（242）
    expect(fitChips([100, 100, 100, 100], 320, 30, 6)).toBe(2);
  });

  it("差零点几像素也算放不下，免得每个胶囊都被挤出省略号", () => {
    expect(fitChips([100, 100], 206, 30, 6)).toBe(1);
    expect(fitChips([100, 100], 207, 30, 6)).toBe(2);
  });

  it("连一个都放不下时是 0（组件里照样留第一个，名字省略）", () => {
    expect(fitChips([200, 100], 120, 30, 6)).toBe(0);
  });
});

describe("layoutChips", () => {
  const base = { moreWidth: 30, gap: 0, pinned: 0 };

  it("还没排版（宽度是 0）就全露出来，不收", () => {
    expect(
      layoutChips({ ...base, widths: [100, 100, 100], mins: [40, 40, 40], available: 0 }),
    ).toEqual({ visible: 3, wrap: false });
  });

  it("等你处理的放不下一行：先压名字，不换行", () => {
    // 三个 100 宽、名字能压到 60：60 × 3 + 30 = 210 放得下 240
    expect(
      layoutChips({
        ...base,
        pinned: 3,
        widths: [100, 100, 100, 100],
        mins: [60, 60, 60, 60],
        available: 240,
      }),
    ).toEqual({ visible: 3, wrap: false });
  });

  it("名字压到最窄还放不下才换行", () => {
    expect(
      layoutChips({
        ...base,
        pinned: 3,
        widths: [100, 100, 100, 100],
        mins: [90, 90, 90, 90],
        available: 240,
      }),
    ).toEqual({ visible: 3, wrap: true });
  });
});

describe("输入框上方的胶囊只占一行", () => {
  const five = ["a1", "a2", "a3", "a4", "a5"].map((name) => ({ name }));

  it("一行放不下：前面放两个，其余收进「+3」", () => {
    // 一行 380，减去「正在处理」剩 320：三个胶囊 300 单看放得下，加上「+N」的 30 就放不下，所以只露两个
    stubLayout(380);
    const { bar, shown } = setup(five);
    expect(shown()).toEqual(["a1", "a2"]);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });
    expect(more.textContent).toBe("+3");
    expect(bar.querySelector("ul")?.className).toBe("typing-agents");
  });

  it("放得下就不出「+N」", () => {
    stubLayout(1000);
    const { bar, shown } = setup(five);
    expect(shown()).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(bar.querySelector(".typing-more:not(.typing-measure *)")).toBeNull();
  });

  it("点「+N」弹出其余的，点一项跳到它的过程卡，菜单关上", () => {
    const { bar, jump } = setup(five);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu", { name: "还有 3 个 Agent" });
    expect(names(menu)).toEqual(["a3", "a4", "a5"]);
    // 右边写跑了多久，和成员栏同一个说法
    expect(within(menu).getAllByRole("menuitem")[0]!.querySelector("small")?.textContent).toMatch(
      /^\d+ (秒|分|时)/,
    );
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^a4/ }));
    expect(jump.jumpToProcess).toHaveBeenCalledWith("task-a4", { invocationIds: ["task-a4"] });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("菜单能关上：Esc、点外面、再点一次「+N」", () => {
    const { bar } = setup(five);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });

    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(more);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(more);
    expect(screen.getByRole("menu")).toBeTruthy();
    // 菜单开着时按下「+N」：pointerdown 先在外面把菜单关了，这一下只是关，不再打开
    fireEvent.pointerDown(more);
    fireEvent.click(more);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("等你回答、等你决定的排最前，多到一行放不下也不收进「+N」", () => {
    const { bar, shown, jump } = setup([
      { name: "a1" },
      { name: "a2" },
      { name: "w1", status: "waiting_human" },
      { name: "w2", status: "waiting_human" },
      { name: "w3", status: "waiting_human" },
    ]);
    // 三个等你回答的都露在外面（一行只放得下两个，宁可换行），在跑的两个收进「+2」
    expect(shown()).toEqual(["w1", "w2", "w3"]);
    expect(bar.querySelector("ul")?.className).toBe("typing-agents wrap");
    const more = within(bar).getByRole("button", { name: "还有 2 个 Agent" });
    fireEvent.click(more);
    const menu = screen.getByRole("menu");
    expect(names(menu)).toEqual(["a1", "a2"]);
    // 等你回答的胶囊照样点了跳到提问
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.click(within(bar).getByRole("button", { name: "w2 等你回答" }));
    expect(jump.locateAttention).toHaveBeenCalledWith(expect.objectContaining({ id: "task-w2" }));
  });

  it("等你处理的原样放不下、压名字放得下：一行里压着名字放，不换行", () => {
    // 名字 70 宽，压到 28：每个胶囊最窄 58，三个加「+2」= 204，放得下 240
    stubLayout(300, 70);
    const { bar, shown } = setup([
      { name: "a1" },
      { name: "a2" },
      { name: "w1", status: "waiting_human" },
      { name: "w2", status: "waiting_human" },
      { name: "w3", status: "waiting_human" },
    ]);
    expect(MIN_NAME_WIDTH).toBe(28);
    expect(shown()).toEqual(["w1", "w2", "w3"]);
    expect(bar.querySelector("ul")?.className).toBe("typing-agents");
    expect(within(bar).getByRole("button", { name: "还有 2 个 Agent" })).toBeTruthy();
  });

  it("收进去的人做完了：「+N」跟着变，都放得下时菜单自己关上", () => {
    const participants = ["a1", "a2", "a3"].map((name) => agent(name));
    const messages = participants.map(({ username }, index) =>
      message(`msg-${username}`, index + 1),
    );
    const jump = {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(() => true),
      locateAttention: vi.fn(),
      flashOrigin: vi.fn(),
    };
    const props = {
      participants,
      messages,
      roomId: "general",
      username: "rd",
      isOwner: true,
      jump,
    };
    const all = ["a1", "a2", "a3"].map((name) => task(name));
    const view = render(
      <RunningChips {...props} invocations={new Map(all.map((item) => [item.id, item]))} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "还有 1 个 Agent" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    const done = all.slice(0, 2);
    act(() =>
      view.rerender(
        <RunningChips
          {...props}
          participants={[participants[0]!, participants[1]!, agent("a3", "online")]}
          invocations={new Map(done.map((item) => [item.id, item]))}
        />,
      ),
    );
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: /还有/ })).toBeNull();
  });
});
