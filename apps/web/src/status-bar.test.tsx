// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCliJob,
  ImConnection,
  NetworkProxyState,
  Participant,
} from "@superhive/protocol";
import type { AgentCliWithAgents, LocalAgentsState, OwnerPasswordStatus } from "./local-agents";
import { JOB_POLL_MS } from "./agent-clis";
import {
  IM_FAST_POLL_MS,
  StatusBar,
  agentCounts,
  agentsOf,
  filterLeadChoices,
  contextPercent,
  imMenuTooltip,
  imStatusTooltip,
  imSummary,
  imUpgradeTooltip,
  leadCacheState,
  type StatusBarProps,
} from "./status-bar";
import { resetUpdateCenter, updateCenter } from "./update-center";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  resetUpdateCenter();
  delete window.superhiveDesktop;
});

const now = "2026-11-26T06:00:00.000Z";

function agent(username: string, status: Participant["status"], extra: Partial<Participant> = {}) {
  return {
    id: crypto.randomUUID(),
    roomId: "build",
    username,
    type: "agent",
    status,
    joinedAt: now,
    lastSeenAt: now,
    ...extra,
  } as Participant;
}

function connection(status: ImConnection["status"], extra: Partial<ImConnection> = {}) {
  return {
    id: crypto.randomUUID(),
    roomId: "build",
    channel: "feishu",
    ownerName: "rd",
    label: "SuperHive",
    status,
    level: "mentions",
    ...extra,
  } as ImConnection;
}

describe("agentCounts", () => {
  it("只数 Agent：离线不算在线，忙碌单独数", () => {
    const people = [
      agent("a", "online"),
      agent("b", "busy"),
      agent("c", "offline"),
      { ...agent("rd", "online"), type: "human" } as Participant,
    ];
    expect(agentCounts(people)).toEqual({ total: 3, online: 2, busy: 1 });
  });
});

describe("contextPercent", () => {
  it("按自动压缩阈值算百分比，最多 100，不知道阈值时没有", () => {
    const context = { contextTokens: 50_000, compactWindow: 200_000 };
    expect(contextPercent(agent("a", "online", { context } as Partial<Participant>))).toBe(25);
    expect(
      contextPercent(
        agent("a", "online", {
          context: { contextTokens: 300_000, compactWindow: 200_000 },
        } as Partial<Participant>),
      ),
    ).toBe(100);
    expect(
      contextPercent(
        agent("a", "online", { context: { contextTokens: 1 } } as Partial<Participant>),
      ),
    ).toBeUndefined();
    expect(contextPercent(undefined)).toBeUndefined();
  });
});

describe("leadCacheState", () => {
  const at = Date.parse(now);
  const expires = (ms: number) => ({ cacheExpiresAt: new Date(at + ms).toISOString() });
  it("充足、不到 5 分钟临期、到点才算过期；不知道有效期返回 undefined", () => {
    expect(leadCacheState(expires(23.5 * 60_000), at)).toEqual({ tone: "ok", minutes: 23 });
    expect(leadCacheState(expires(4 * 60_000 + 59_000), at)).toEqual({
      tone: "warning",
      minutes: 4,
    });
    // 最后不到一分钟还没过期，不提前标成过期
    expect(leadCacheState(expires(30_000), at)).toEqual({ tone: "warning", minutes: 0 });
    expect(leadCacheState(expires(0), at)).toEqual({ tone: "expired", minutes: 0 });
    expect(leadCacheState(expires(-60_000), at)).toEqual({ tone: "expired", minutes: 0 });
    expect(leadCacheState({}, at)).toBeUndefined();
    expect(leadCacheState({ cacheExpiresAt: "bad" }, at)).toBeUndefined();
    expect(leadCacheState(undefined, at)).toBeUndefined();
  });
});

describe("imSummary", () => {
  it("要处理的优先，其次连接中，再是已连上的渠道", () => {
    expect(imSummary(undefined)).toBeUndefined();
    expect(imSummary([])?.tone).toBe("pending");
    expect(imSummary([connection("connected"), connection("error")])).toMatchObject({
      tone: "warning",
    });
    expect(imSummary([connection("connected"), connection("connecting")])?.tone).toBe("pending");
    expect(imSummary([connection("connected")])).toEqual({
      tone: "ok",
      label: "飞书",
      channels: ["feishu"],
    });
    const broken = connection("connected", { attention: "relogin" });
    expect(imSummary([connection("connected"), broken, connection("error")])).toMatchObject({
      tone: "warning",
      label: "IM 需要处理",
      problems: [broken, expect.objectContaining({ status: "error" })],
    });
  });

  it("连着、只是能更新授权：提示态，渠道照常显示，排在要处理和连接中后面", () => {
    const old = connection("connected", { missingCapabilities: ["groupEvents"] });
    const fine = connection("connected");
    // 只缺授权：info，带上能更新的那条
    expect(imSummary([fine, old])).toEqual({
      tone: "info",
      label: "飞书",
      channels: ["feishu"],
      upgrades: [old],
    });
    // 又有出错的：先处理出错的，不提更新授权
    const broken = connection("error");
    const withProblem = imSummary([old, broken]);
    expect(withProblem).toMatchObject({ tone: "warning", problems: [broken] });
    expect(withProblem?.upgrades).toBeUndefined();
    // 推送失败、要重新扫码也算要处理
    expect(
      imSummary([
        connection("connected", { attention: "push_failing", missingCapabilities: ["x"] }),
      ])?.tone,
    ).toBe("warning");
    // 连接中、全部暂停时照旧
    expect(imSummary([old, connection("connecting")])?.tone).toBe("pending");
    expect(imSummary([connection("paused", { missingCapabilities: ["groupEvents"] })])).toEqual({
      tone: "pending",
      label: "IM 已暂停",
    });
    // 暂停的那条不算能更新：其余正常就是 ok
    expect(
      imSummary([fine, connection("paused", { missingCapabilities: ["groupEvents"] })])?.tone,
    ).toBe("ok");
    // 飞书加微信：渠道都列出来，只有飞书那条算能更新
    const wechat = connection("connected", { channel: "wechat", label: "个人微信" });
    expect(imSummary([old, wechat])).toMatchObject({
      tone: "info",
      label: "飞书、个人微信",
      upgrades: [old],
    });
  });

  it("更新授权的悬停提示：一条时写明哪个机器人缺什么，几条时合并说", () => {
    const zbot = connection("connected", {
      label: "ZBot",
      missingCapabilities: ["groupEvents", "cardCallbacks", "groupAllMessages"],
    });
    expect(imUpgradeTooltip([zbot])).toBe(
      "飞书「ZBot」还没开通群自动接入、卡片按钮、群里全部消息：点一下扫码更新授权",
    );
    const ddd = connection("connected", {
      label: "DDD",
      missingCapabilities: ["groupAllMessages", "futureThing"],
    });
    // 重复的只说一次；网页认不出的能力用能力名本身
    expect(imUpgradeTooltip([zbot, ddd])).toBe(
      "2 个连接可以更新授权，开通群自动接入、卡片按钮、群里全部消息、futureThing：点开逐个更新",
    );
    // 只缺收群里其他机器人消息的旧连接
    const bots = connection("connected", {
      label: "D的意志",
      missingCapabilities: ["groupBotMessages"],
    });
    expect(imUpgradeTooltip([bots])).toBe(
      "飞书「D的意志」还没开通群里其他机器人的消息：点一下扫码更新授权",
    );
  });

  it("固定按钮的进度：还在等的、版本没过审核的是提示态并带上那条；只说「已生效」「改不了」的照旧 ok，但也带上", () => {
    const fine = connection("connected");
    const live = connection("connected", { label: "A", botMenu: { step: "floating" } });
    const stuck = connection("connected", {
      label: "B",
      botMenu: { step: "unsupported", reason: "不是自建应用" },
    });
    expect(imSummary([fine, live, stuck])).toEqual({
      tone: "ok",
      label: "飞书",
      channels: ["feishu"],
      menus: [live, stuck],
    });
    const waiting = connection("connected", {
      label: "C",
      botMenu: { step: "pending_permission", capability: "botMenuStyle" },
    });
    // 有进度的几条都带上（「已生效」的在悬停提示里也说一声），提示态是因为有还在等的
    expect(imSummary([live, waiting])).toEqual({
      tone: "info",
      label: "飞书",
      channels: ["feishu"],
      menus: [live, waiting],
    });
    for (const step of ["retrying", "published", "rejected"] as const)
      expect(imSummary([connection("connected", { botMenu: { step } })])).toMatchObject({
        tone: "info",
      });
    // 能更新授权的照旧在前；固定按钮那几条也一并带上
    const old = connection("connected", { missingCapabilities: ["groupEvents"] });
    expect(imSummary([old, waiting])).toEqual({
      tone: "info",
      label: "飞书",
      channels: ["feishu"],
      upgrades: [old],
      menus: [waiting],
    });
    expect(imSummary([old, live])).toEqual({
      tone: "info",
      label: "飞书",
      channels: ["feishu"],
      upgrades: [old],
      menus: [live],
    });
    // 要处理的优先，这时不提固定按钮；没连上的连接也不提
    expect(imSummary([waiting, connection("error")])).toMatchObject({ tone: "warning" });
    expect(imSummary([waiting, connection("error")])?.menus).toBeUndefined();
    expect(imSummary([connection("paused", { botMenu: { step: "floating" } })])).toEqual({
      tone: "pending",
      label: "IM 已暂停",
    });
  });

  it("固定按钮的悬停提示：一条时写明哪个机器人、点开能做什么；几条各说一句，三条以上合并；整项的提示按要处理、更新授权、固定按钮排", () => {
    const clock = () => "14:31";
    const nextAt = "2026-12-11T06:31:00.000Z";
    const waiting = connection("connected", {
      label: "ZBot",
      botMenu: { step: "pending_permission", capability: "botMenuStyle", nextAt },
    });
    const retrying = connection("connected", {
      label: "DDD",
      botMenu: { step: "retrying", nextAt, reason: "x" },
    });
    expect(imMenuTooltip([waiting], clock)).toBe(
      "飞书「ZBot」固定按钮等管理员批准「修改应用信息」，点开可立即重试",
    );
    expect(imMenuTooltip([retrying], clock)).toBe("飞书「DDD」固定按钮还没做成，14:31 自动重试");
    expect(imMenuTooltip([waiting, retrying], clock)).toBe(
      "飞书「ZBot」固定按钮等管理员批准「修改应用信息」，点开可立即重试；飞书「DDD」固定按钮还没做成，14:31 自动重试",
    );
    const third = connection("connected", {
      label: "EEE",
      botMenu: { step: "published" },
    });
    expect(imMenuTooltip([waiting, retrying, third], clock)).toBe(
      "几个连接的固定按钮还没弄完，点开查看",
    );
    // 版本被驳回的：说一声，点进去能点「重新提交」
    expect(
      imMenuTooltip(
        [connection("connected", { label: "EEE", botMenu: { step: "rejected" } })],
        clock,
      ),
    ).toBe("飞书「EEE」固定按钮的版本被驳回了，点开可重新提交");
    expect(imMenuTooltip([], clock)).toBeUndefined();

    const summary = (list: ImConnection[]) => imSummary(list)!;
    expect(imStatusTooltip(summary([waiting]), clock)).toBe(imMenuTooltip([waiting], clock));
    expect(imStatusTooltip(summary([retrying, third]), clock)).toBe(
      imMenuTooltip([retrying, third], clock),
    );
    // 能更新授权的写在前面
    const old = connection("connected", { missingCapabilities: ["groupEvents"] });
    expect(imStatusTooltip(summary([old, waiting]), clock)).toBe(
      "飞书「SuperHive」还没开通群自动接入：点一下扫码更新授权；飞书「ZBot」固定按钮等管理员批准「修改应用信息」，点开可立即重试",
    );
    expect(imStatusTooltip(summary([connection("connected")]), clock)).toBe(
      "IM 连接：飞书，点开管理",
    );
    // 只是说一声的（已生效）：后面照旧接「点开管理」
    const live = connection("connected", { label: "A", botMenu: { step: "floating" } });
    expect(imStatusTooltip(summary([live]), clock)).toBe("飞书「A」固定按钮已生效。点开管理");
    expect(summary([live]).tone).toBe("ok");
    expect(imStatusTooltip(summary([connection("error")]), clock)).toBe(
      "1 个 IM 连接要处理：点开查看",
    );
  });
});

function fakeLocal(extra: Partial<LocalAgentsState> = {}): LocalAgentsState {
  const proxy: NetworkProxyState = {
    mode: "system",
    url: "http://127.0.0.1:7890",
    effective: { url: "http://127.0.0.1:7890" },
  } as NetworkProxyState;
  return {
    enabled: true,
    canManage: true,
    networkProxy: vi.fn(async () => proxy),
    updateNetworkProxy: vi.fn(async (input: { mode: NetworkProxyState["mode"] }) => ({
      ...proxy,
      mode: input.mode,
    })),
    ...extra,
  } as unknown as LocalAgentsState;
}

function renderBar(overrides: Partial<StatusBarProps> = {}) {
  const props: StatusBarProps = {
    connectionState: "online",
    meta: undefined,
    participants: [agent("rd-claude", "busy"), agent("rd-codex", "online")],
    leadAgentName: "rd-claude",
    isOwner: true,
    local: { enabled: false } as unknown as LocalAgentsState,
    openAgentTasks: vi.fn(),
    openSettings: vi.fn(),
    openRuntimeHub: vi.fn(),
    openProxySettings: vi.fn(),
    settingsOpen: false,
    messageNotifications: "mentions",
    updateMessageNotifications: vi.fn(async () => undefined),
    sendShortcut: "modifier-enter",
    setSendShortcut: vi.fn(),
    themePreference: "system",
    setThemePreference: vi.fn(),
    interfaceDensity: "comfortable",
    setInterfaceDensity: vi.fn(),
    localePreference: "system",
    hide: vi.fn(),
    ...overrides,
  };
  const view = render(<StatusBar {...props} />);
  return Object.assign(props, {
    rerender: (next: Partial<StatusBarProps>) => view.rerender(<StatusBar {...props} {...next} />),
  });
}

describe("StatusBar", () => {
  it("左边显示连接和 Agent 数，点 Agent 数打开任务面板", () => {
    const props = renderBar();
    expect(screen.getByRole("contentinfo", { name: "状态栏" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hive 连接：已连接" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /2 个 Agent 在线、1 个正在执行任务/ }));
    expect(props.openAgentTasks).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" })).toBeTruthy();
  });

  it("房主点主 Agent 能直接换成房间里别的 Agent；访客没有切换", () => {
    const setLeadAgent = vi.fn();
    renderBar({ setLeadAgent });
    fireEvent.click(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" }));
    // 先只有一个入口，点了才列出 Agent
    expect(screen.queryByRole("listbox", { name: "切换主 Agent" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
    const group = screen.getByRole("listbox", { name: "切换主 Agent" });
    expect(group).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /rd-codex/ }));
    expect(setLeadAgent).toHaveBeenCalledWith("rd-codex");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    renderBar({ setLeadAgent: undefined });
    fireEvent.click(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" }));
    expect(screen.queryByRole("button", { name: /切换主 Agent/ })).toBeNull();
  });

  it("没有主 Agent 时房主能在状态栏里选一个", () => {
    const setLeadAgent = vi.fn();
    renderBar({ setLeadAgent, leadAgentName: undefined });
    fireEvent.click(screen.getByRole("button", { name: /这个房间还没有主 Agent/ }));
    fireEvent.click(screen.getByRole("option", { name: /rd-claude/ }));
    expect(setLeadAgent).toHaveBeenCalledWith("rd-claude");
  });

  it("自动设的主 Agent 名字后面标「自动」，详情里写明是自动设的", () => {
    renderBar({ leadAuto: true });
    const trigger = screen.getByRole("button", { name: "主 Agent rd-claude（自动设的）：忙碌" });
    expect(trigger.textContent).toContain("自动");
    fireEvent.click(trigger);
    expect(screen.getByText("自动（第一个加入的 Agent）")).toBeTruthy();
    cleanup();
    renderBar();
    const manual = screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" });
    expect(manual.textContent).not.toContain("自动");
    fireEvent.click(manual);
    expect(screen.getByText("房主指定")).toBeTruthy();
  });

  it("手动设的主 Agent 被删后，「设主 Agent」先给建议人选：在线的本机 Agent 优先", () => {
    const setLeadAgent = vi.fn();
    renderBar({
      setLeadAgent,
      leadAgentName: "gone",
      participants: [
        agent("remote", "online", { joinedAt: "2026-11-26T05:00:00.000Z" }),
        agent("offline-local", "offline"),
        agent("local", "busy"),
      ],
      local: fakeLocal({
        agents: [{ name: "local" }, { name: "offline-local" }],
      } as unknown as Partial<LocalAgentsState>),
    });
    fireEvent.click(screen.getByRole("button", { name: /主 Agent gone 已不在这个房间/ }));
    expect(screen.getByText("主 Agent gone 已不在这个房间，请重新选择。")).toBeTruthy();
    expect(screen.getByText("建议：local")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "设为主 Agent" }));
    expect(setLeadAgent).toHaveBeenCalledWith("local");
  });

  it("没有本机 Agent 时建议最先加入的在线 Agent", () => {
    renderBar({
      setLeadAgent: vi.fn(),
      leadAgentName: undefined,
      participants: [
        agent("late", "online", { joinedAt: "2026-11-26T07:00:00.000Z" }),
        agent("early", "online", { joinedAt: "2026-11-26T05:00:00.000Z" }),
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: /这个房间还没有主 Agent/ }));
    expect(screen.getByText("建议：early")).toBeTruthy();
  });

  it("改发送方式：弹出单选、写进 localStorage，Esc 关掉并把焦点还给按钮", () => {
    const props = renderBar();
    const trigger = screen.getByRole("button", { name: "发送消息的快捷键" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "发送消息的快捷键" });
    // 默认的「Enter 发送」排最上面，「推荐」标在它上面
    const radios = within(dialog).getAllByRole("radio");
    expect(radios[0]!.textContent).toContain("Enter 发送");
    expect(radios[0]!.textContent).toContain("推荐，Shift+Enter 换行");
    expect(radios[1]!.textContent).toContain("组合键发送");
    expect(radios[1]!.textContent).not.toContain("推荐");
    fireEvent.click(screen.getByRole("radio", { name: /Enter 发送/ }));
    expect(props.setSendShortcut).toHaveBeenCalledWith("enter");
    expect(localStorage.getItem("superhive.send-shortcut")).toBe("enter");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("外观菜单改主题和密度，也能隐藏状态栏", () => {
    const props = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "外观：主题、密度和语言" }));
    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(props.setThemePreference).toHaveBeenCalledWith("dark");
    fireEvent.click(screen.getByRole("radio", { name: "紧凑" }));
    expect(props.setInterfaceDensity).toHaveBeenCalledWith("compact");
    fireEvent.click(screen.getByRole("button", { name: /隐藏状态栏/ }));
    expect(props.hide).toHaveBeenCalled();
  });

  it("菜单里 ↓ 在选项之间移动", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "消息通知" }));
    const dialog = screen.getByRole("dialog", { name: "消息通知" });
    const radios = screen.getAllByRole("radio");
    expect(document.activeElement).toBe(screen.getByRole("radio", { checked: true }));
    const index = radios.indexOf(document.activeElement as HTMLElement);
    fireEvent.keyDown(dialog, { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[(index + 1) % radios.length]);
  });

  it("本机房主才看到代理；切代理调同一个接口", async () => {
    const local = fakeLocal();
    renderBar({ local });
    const proxy = await screen.findByRole("button", { name: "本机 Agent 的网络代理" });
    expect(proxy.textContent).toContain("跟随系统");
    fireEvent.click(proxy);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /不用代理/ }));
    });
    expect(local.updateNetworkProxy).toHaveBeenCalledWith({ mode: "none" });
  });

  it("没设房主密码时状态栏有入口：点了打开设置 → 设备；设好了关掉设置就收起，访客没有也不去读", async () => {
    let status: OwnerPasswordStatus = { set: false };
    const ownerPasswordStatus = vi.fn(async () => status);
    const props = renderBar({ local: fakeLocal({ mode: "local", ownerPasswordStatus }) });
    const entry = await screen.findByRole("button", { name: /设了房主密码，手机、iPad/ });
    expect(entry.textContent).toContain("未设房主密码");
    fireEvent.click(entry);
    expect(props.openSettings).toHaveBeenCalledWith("devices");
    // 在设置里设好了，关掉设置弹窗：重新查，入口收起
    status = { set: true, updatedAt: new Date().toISOString() };
    props.rerender({ settingsOpen: true });
    props.rerender({ settingsOpen: false });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /设了房主密码，手机、iPad/ })).toBeNull(),
    );
    expect(ownerPasswordStatus).toHaveBeenCalledTimes(2);
    cleanup();

    // 访客（本机功能不可用）：没有这一项，也不去读
    const guest = vi.fn(async () => ({ set: false }));
    renderBar({
      local: fakeLocal({ enabled: false, canManage: false, ownerPasswordStatus: guest }),
    });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /未设房主密码/ })).toBeNull();
    expect(guest).not.toHaveBeenCalled();
  });

  it("房主（本机或房主设备）才看到「MCP · 技能」，点开直接是 MCP 与技能大面板", async () => {
    const runtimeOverview = vi.fn(async () => ({
      providers: [],
      mcp: [{ name: "docs", entries: [] }],
      skills: [
        { name: "pdf", entries: [] },
        { name: "lark", entries: [] },
      ],
    }));
    const props = renderBar({ local: fakeLocal({ mode: "local", runtimeOverview }) });
    const item = await screen.findByRole("button", {
      name: "给这台电脑上的各个 CLI 装 MCP、管理技能",
    });
    expect(item.textContent).toContain("MCP 1 · 技能 2");
    fireEvent.click(item);
    expect(props.openRuntimeHub).toHaveBeenCalled();
    expect(props.openSettings).not.toHaveBeenCalled();
    cleanup();

    // 房主凭据登录的其他设备：和本机一样有这一项
    const remote = vi.fn(runtimeOverview);
    renderBar({ local: fakeLocal({ mode: "device", runtimeOverview: remote }) });
    expect(
      await screen.findByRole("button", { name: "给这台电脑上的各个 CLI 装 MCP、管理技能" }),
    ).toBeTruthy();
    expect(remote).toHaveBeenCalled();
    cleanup();

    // 不是房主（本机功能不可用）：没有这一项，也不去读
    const guest = vi.fn(runtimeOverview);
    renderBar({ local: fakeLocal({ enabled: false, canManage: false, runtimeOverview: guest }) });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /MCP、管理技能/ })).toBeNull();
    expect(guest).not.toHaveBeenCalled();
  });

  it("有 MCP 测出来用不了时入口带计数角标，点了打开面板并定位到第一个；都正常时不显示", async () => {
    const health = (ok: boolean) =>
      ok
        ? { ok: true as const, tools: 3, tokens: 900, checkedAt: 1 }
        : { ok: false as const, problem: "auth" as const, reason: "HTTP 401", checkedAt: 1 };
    const runtimeOverview = vi.fn(async () => ({
      providers: [],
      mcp: [
        { name: "context7", entries: [], health: health(true) },
        { name: "github", entries: [], health: health(false) },
        { name: "linear", entries: [], health: { ...health(false), problem: "unreachable" } },
        { name: "memory", entries: [] },
      ],
      skills: [],
    }));
    const props = renderBar({
      local: fakeLocal({ mode: "local", runtimeOverview } as Partial<LocalAgentsState>),
    });
    const item = await screen.findByRole("button", { name: "2 个 MCP 用不了：点开查看" });
    expect(item.className).toContain("warning");
    expect(item.querySelector(".status-item-badge")?.textContent).toBe("2");
    fireEvent.click(item);
    expect(props.openRuntimeHub).toHaveBeenCalledWith("github");
    cleanup();

    const fine = vi.fn(async () => ({
      providers: [],
      mcp: [{ name: "context7", entries: [], health: health(true) }],
      skills: [],
    }));
    renderBar({
      local: fakeLocal({ mode: "local", runtimeOverview: fine } as Partial<LocalAgentsState>),
    });
    const quiet = await screen.findByRole("button", {
      name: "给这台电脑上的各个 CLI 装 MCP、管理技能",
    });
    expect(quiet.querySelector(".status-item-badge")).toBeNull();
    expect(quiet.className).not.toContain("warning");
  });

  it("IM 有要处理的连接时带计数角标，点了打开 IM 弹窗并定位到第一个", async () => {
    const broken = connection("connected", { attention: "relogin" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections: [connection("connected"), broken] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const open = vi.fn();
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const item = await screen.findByRole("button", { name: "1 个 IM 连接要处理：点开查看" });
      expect(item.textContent).toContain("IM 需要处理");
      expect(item.querySelector(".status-item-badge")?.textContent).toBe("1");
      fireEvent.click(item);
      expect(open).toHaveBeenCalledWith(broken.id);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("飞书连好时 IM 入口用飞书彩色标识，要处理时换回状态点", async () => {
    let connections = [connection("connected")];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() } });
      const item = await screen.findByRole("button", { name: "IM 连接：飞书，点开管理" });
      expect(item.querySelector(".feishu-logo")).toBeTruthy();
      cleanup();
      connections = [connection("connected", { attention: "relogin" })];
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() } });
      const broken = await screen.findByRole("button", { name: /IM 连接要处理/ });
      expect(broken.querySelector(".feishu-logo")).toBeNull();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("飞书能更新授权：标「可更新授权」加小点，不带角标；只有一条时点了直接进它的更新授权页", async () => {
    const old = connection("connected", {
      label: "ZBot",
      missingCapabilities: ["groupEvents", "cardCallbacks"],
    });
    let connections = [connection("connected"), old];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const open = vi.fn();
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const item = await screen.findByRole("button", {
        name: "飞书「ZBot」还没开通群自动接入、卡片按钮：点一下扫码更新授权",
      });
      expect(item.className).toContain("info");
      expect(item.className).not.toContain("warning");
      expect(item.textContent).toBe("飞书可更新授权");
      expect(item.querySelector(".feishu-logo")).toBeTruthy();
      expect(item.querySelector(".status-im-pip")).toBeTruthy();
      // 不是要处理的问题：没有计数角标
      expect(item.querySelector(".status-item-badge")).toBeNull();
      fireEvent.click(item);
      expect(open).toHaveBeenCalledWith(old.id, { upgrade: true });

      // 两条都能更新：打开列表定位到第一条，让人逐个更新
      cleanup();
      open.mockClear();
      const second = connection("connected", {
        label: "DDD",
        missingCapabilities: ["groupEvents"],
      });
      connections = [old, second];
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      fireEvent.click(await screen.findByRole("button", { name: /2 个连接可以更新授权/ }));
      expect(open).toHaveBeenCalledWith(old.id);

      // 同时有出错的：照旧是要处理，点了去出错的那条
      cleanup();
      open.mockClear();
      const broken = connection("error");
      connections = [old, broken];
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const warning = await screen.findByRole("button", { name: "1 个 IM 连接要处理：点开查看" });
      expect(warning.textContent).not.toContain("可更新授权");
      expect(warning.querySelector(".status-im-pip")).toBeNull();
      fireEvent.click(warning);
      expect(open).toHaveBeenCalledWith(broken.id);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("固定按钮等管理员批准：状态栏不加宽、只加个小点；悬停提示说一声，点了直接进那条连接的卡片", async () => {
    const waiting = connection("connected", {
      label: "ZBot",
      botMenu: {
        step: "pending_permission",
        capability: "botMenuStyle",
        nextAt: "2026-12-11T06:31:00.000Z",
      },
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections: [waiting] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const open = vi.fn();
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const item = await screen.findByRole("button", {
        name: "飞书「ZBot」固定按钮等管理员批准「修改应用信息」，点开可立即重试",
      });
      expect(item.className).toContain("info");
      // 状态栏上还是只有渠道名，不挤宽；小点提示有事可做，没有计数角标
      expect(item.textContent).toBe("飞书");
      expect(item.querySelector(".status-im-pip")).toBeTruthy();
      expect(item.querySelector(".status-item-badge")).toBeNull();
      fireEvent.click(item);
      expect(open).toHaveBeenCalledWith(waiting.id);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("有连接的固定按钮还在等：几秒查一次，变了跟着变；生效了回到一分钟一次", async () => {
    let connections = [connection("connected", { botMenu: { step: "published" } })];
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => ({ ok: true, status: 200, json: async () => ({ connections }) }) as Response,
      );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() } });
      const flush = () =>
        act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
      await flush();
      // 打开时查一次；查到有固定按钮还在等，马上换成几秒一次的节奏（重新计时）
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      const base = fetchMock.mock.calls.length;
      act(() => vi.advanceTimersByTime(IM_FAST_POLL_MS - 1));
      expect(fetchMock).toHaveBeenCalledTimes(base);
      act(() => vi.advanceTimersByTime(1));
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(base + 1);
      // 生效了：这一轮查到以后改回一分钟一次
      connections = [connection("connected", { botMenu: { step: "floating" } })];
      act(() => vi.advanceTimersByTime(IM_FAST_POLL_MS));
      await flush();
      const calls = fetchMock.mock.calls.length;
      act(() => vi.advanceTimersByTime(IM_FAST_POLL_MS));
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      act(() => vi.advanceTimersByTime(60_000));
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    } finally {
      vi.useRealTimers();
      fetchMock.mockRestore();
    }
  });

  it("固定按钮下次重试还在十分钟以后（比如等审核）：状态栏照旧一分钟查一次；快到了才几秒一次（rd-bee2 review）", async () => {
    const now = Date.now();
    const waiting = { step: "published", nextAt: new Date(now + 10 * 60_000).toISOString() };
    let connections = [connection("connected", { botMenu: waiting })];
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => ({ ok: true, status: 200, json: async () => ({ connections }) }) as Response,
      );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() } });
      const flush = async () => {
        await act(async () => {
          for (let i = 0; i < 4; i += 1) await Promise.resolve();
        });
      };
      await flush();
      let base = fetchMock.mock.calls.length;
      // 审核可能等好几天：不几秒一次地查
      act(() => vi.advanceTimersByTime(IM_FAST_POLL_MS * 3));
      expect(fetchMock).toHaveBeenCalledTimes(base);
      // 快到下次查上线的时间了：几秒一次
      connections = [
        connection("connected", {
          botMenu: { step: "published", nextAt: new Date(now + 20_000).toISOString() },
        }),
      ];
      act(() => vi.advanceTimersByTime(60_000));
      await flush();
      base = fetchMock.mock.calls.length;
      act(() => vi.advanceTimersByTime(IM_FAST_POLL_MS));
      await flush();
      expect(fetchMock.mock.calls.length).toBe(base + 1);
    } finally {
      vi.useRealTimers();
      fetchMock.mockRestore();
    }
  });

  it("IM 弹窗关上后重新查一次：更新完授权，状态栏回到正常", async () => {
    let connections = [connection("connected", { missingCapabilities: ["groupEvents"] })];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    try {
      const im = { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() };
      const { rerender } = renderBar({ im });
      expect(await screen.findByRole("button", { name: /点一下扫码更新授权/ })).toBeTruthy();
      // 弹窗开着时不查；在里面更新完授权、关上弹窗后马上重新查，不用等每分钟的兜底刷新
      rerender({ im: { ...im, dialogOpen: true } });
      const calls = fetchMock.mock.calls.length;
      connections = [connection("connected")];
      rerender({ im: { ...im, dialogOpen: false } });
      const item = await screen.findByRole("button", { name: "IM 连接：飞书，点开管理" });
      expect(item.querySelector(".status-im-pip")).toBeNull();
      expect(item.textContent).toBe("飞书");
      expect(fetchMock.mock.calls.length).toBe(calls + 1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("访客：没有代理、IM、故障这些房主才有的项", () => {
    renderBar({ isOwner: false });
    expect(screen.queryByRole("button", { name: "本机 Agent 的网络代理" })).toBeNull();
    expect(screen.queryByRole("button", { name: /IM 连接/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /故障/ })).toBeNull();
    // 和自己有关的照常显示
    expect(screen.getByRole("button", { name: "消息通知" })).toBeTruthy();
  });

  it("有故障时显示数量，点开故障单", () => {
    const open = vi.fn();
    renderBar({ incidents: { count: 3, open } });
    fireEvent.click(screen.getByRole("button", { name: /3 个故障还没处理/ }));
    expect(open).toHaveBeenCalled();
  });

  describe("版本弹层里的「检查更新」", () => {
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Hive 连接：已连接" }));

    it("网页版房主点了收起弹层，绕开缓存查一次，结果在右下角说", async () => {
      const fetcher = vi.fn(async (url: string) =>
        Response.json(
          url.endsWith("/api/update?refresh=1")
            ? { update: null, current: "0.4.9", blocker: null }
            : url.endsWith("/api/update")
              ? { update: null }
              : [],
        ),
      );
      vi.stubGlobal("fetch", fetcher);
      renderBar({
        im: { base: "http://localhost:9999", token: "owner", dialogOpen: false, open: vi.fn() },
      });
      await waitFor(() => expect(updateCenter().npmCheck).toBeTruthy());
      open();
      fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
      expect(screen.queryByRole("dialog", { name: /Hive 连接/ })).toBeNull();
      await waitFor(() => expect(updateCenter().notice?.text).toBe("已是最新版本 0.4.9"));
      expect(fetcher.mock.calls.some((call) => call[0].endsWith("?refresh=1"))).toBe(true);
    });

    it("访客、没有更新渠道时不显示", () => {
      renderBar({ isOwner: false });
      open();
      expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
    });

    it("桌面端问客户端马上查一次", async () => {
      const fn = vi.fn();
      const checkNow = vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.4.9" }));
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        updates: {
          get: vi.fn(async () => null),
          open: fn,
          dismiss: fn,
          onChange: vi.fn(() => () => undefined),
          checkNow,
        },
      };
      renderBar();
      open();
      fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
      await waitFor(() => expect(updateCenter().notice?.text).toBe("已是最新版本 0.4.9"));
      expect(checkNow).toHaveBeenCalledOnce();
    });
  });

  describe("桌面端：窗口里的 Hive 是哪来的", () => {
    const desktop = (info: unknown) => {
      const fn = vi.fn();
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        server: { info: vi.fn(async () => info) },
      };
    };

    it("自己起的：来源一行写明桌面端自带和数据目录，状态栏上不额外标", async () => {
      desktop({ kind: "owned", dataDir: "~/.superhive", port: 8787 });
      renderBar();
      const item = screen.getByRole("button", { name: "Hive 连接：已连接" });
      fireEvent.click(item);
      const panel = screen.getByRole("dialog", { name: /Hive 连接/ });
      expect(await within(panel).findByText("桌面端自带的 Hive · ~/.superhive")).toBeTruthy();
      expect(within(panel).getByText("来源")).toBeTruthy();
      expect(item.className).not.toContain("warning");
      expect(screen.queryByText("桌面端自带")).toBeNull();
    });

    it("连上开发版：来源写 pnpm dev 和仓库", async () => {
      desktop({
        kind: "connected",
        origin: "http://127.0.0.1:8787",
        via: "dev",
        repo: "~/Coding/ai-hive",
      });
      renderBar();
      fireEvent.click(screen.getByRole("button", { name: "Hive 连接：已连接" }));
      expect(await screen.findByText("开发版 Hive（pnpm dev · ~/Coding/ai-hive）")).toBeTruthy();
    });

    it("没等到开发版、自己另起了一个：状态栏标「桌面端自带」，弹层说明为什么房间不一样", async () => {
      desktop({
        kind: "owned",
        dataDir: "~/.superhive",
        port: 8788,
        devFallback: { port: 8787, waitedMs: 60_000 },
      });
      renderBar();
      expect(await screen.findByText("桌面端自带")).toBeTruthy();
      const item = screen.getByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).toContain("warning");
      fireEvent.click(item);
      expect(screen.getByText(/60 秒没起来.*~\/.superhive 的数据自己起了一个/)).toBeTruthy();
    });

    it("老版本桌面端、网页版：没有来源一行", () => {
      renderBar();
      fireEvent.click(screen.getByRole("button", { name: "Hive 连接：已连接" }));
      expect(screen.queryByText("来源")).toBeNull();
    });
  });

  it("断开时连接项标红并在弹窗里说明", () => {
    renderBar({ connectionState: "offline" });
    const item = screen.getByRole("button", { name: "Hive 连接：已断开" });
    expect(item.className).toContain("danger");
    fireEvent.click(item);
    expect(screen.getByText(/连不上 Hive Server/)).toBeTruthy();
  });

  describe("主 Agent 弹层", () => {
    const leadWith = (context: NonNullable<Participant["context"]>) => [
      agent("rd-claude", "busy", { context } as Partial<Participant>),
      agent("rd-codex", "online"),
    ];
    const minutesFromNow = (minutes: number) =>
      new Date(Date.now() + minutes * 60_000 + 30_000).toISOString();
    const openLead = () => {
      fireEvent.click(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" }));
      return screen.getByRole("dialog", { name: "主 Agent rd-claude：忙碌" });
    };

    it("上下文一行：进度条 · 百分比 · 用量/阈值；不再有成段说明，解释在悬停提示里", () => {
      renderBar({
        participants: leadWith({
          at: now,
          contextTokens: 121_000,
          compactWindow: 400_000,
          cacheExpiresAt: minutesFromNow(23),
        }),
      });
      const dialog = openLead();
      expect(screen.getByRole("meter", { name: "上下文用量" }).getAttribute("aria-valuenow")).toBe(
        "30",
      );
      expect(dialog.textContent).toContain("30%");
      expect(dialog.textContent).toMatch(/121k\s*\/\s*400k/);
      expect(dialog.textContent).not.toContain("上一轮结束时");
      expect(dialog.textContent).not.toContain("离自动压缩阈值");
      expect(dialog.textContent).not.toContain("从最后一次模型请求算起");
      expect(dialog.querySelector(".status-popover-note")).toBeNull();
      // 解释还在：读屏名 / 悬停提示里
      const line = dialog.querySelector(".status-context-line")!;
      expect(line.getAttribute("aria-label")).toContain("离自动压缩阈值 400k 还有 279k");
      expect(line.getAttribute("aria-label")).not.toContain("缓存");
    });

    it("缓存单独一行 chip：充足、临期、过期三种状态", () => {
      renderBar({
        participants: leadWith({
          at: now,
          contextTokens: 1000,
          compactWindow: 400_000,
          cacheExpiresAt: minutesFromNow(23),
        }),
      });
      let chip = openLead().querySelector(".status-cache-chip")!;
      expect(chip.textContent).toBe("还剩 23 分钟");
      expect(chip.className).toContain("ok");
      expect(chip.getAttribute("aria-label")).toContain("从最后一次模型请求算起");
      cleanup();
      renderBar({
        participants: leadWith({ at: now, contextTokens: 1000, cacheExpiresAt: minutesFromNow(3) }),
      });
      chip = openLead().querySelector(".status-cache-chip")!;
      expect(chip.textContent).toBe("还剩 3 分钟");
      expect(chip.className).toContain("warning");
      cleanup();
      renderBar({
        participants: leadWith({
          at: now,
          contextTokens: 1000,
          cacheExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      });
      chip = openLead().querySelector(".status-cache-chip")!;
      expect(chip.textContent).toBe("已过期");
      expect(chip.className).toContain("expired");
    });

    it("不知道缓存有效期就整行不显示", () => {
      renderBar({
        participants: leadWith({ at: now, contextTokens: 1000, compactWindow: 400_000 }),
      });
      const dialog = openLead();
      expect(dialog.querySelector(".status-cache-chip")).toBeNull();
      expect(screen.queryByText("缓存")).toBeNull();
      expect(screen.getByText("上下文")).toBeTruthy();
    });

    it("「切换主 Agent」展开后能收起：再点开关、选当前那项、选别的、Esc、点外面", async () => {
      const setLeadAgent = vi.fn();
      renderBar({ setLeadAgent });
      const trigger = screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" });
      openLead();
      const toggle = screen.getByRole("button", { name: /切换主 Agent/ });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      // 展开后开关还在，再点一次收起
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByRole("listbox", { name: "切换主 Agent" })).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole("option", { name: /rd-claude/ }));
      fireEvent.click(toggle);
      expect(screen.queryByRole("listbox", { name: "切换主 Agent" })).toBeNull();
      expect(screen.getByRole("dialog")).toBeTruthy();

      // 选当前那项：关掉弹层、不发请求、焦点回到状态栏按钮
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("option", { name: /rd-claude/ }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(setLeadAgent).not.toHaveBeenCalled();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(trigger);

      // Esc：焦点在列表里时
      openLead();
      fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
      fireEvent.keyDown(screen.getByRole("option", { name: /rd-codex/ }), { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(trigger);

      // Esc：焦点不在弹层里（落在 body）时也能关
      openLead();
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();

      // 点外面：关掉，焦点没被别处接走就回到按钮
      openLead();
      fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(trigger);

      // 选别的：切换并关掉
      openLead();
      fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
      fireEvent.click(screen.getByRole("option", { name: /rd-codex/ }));
      expect(setLeadAgent).toHaveBeenCalledWith("rd-codex");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("点外面的输入框关掉弹层时，不把焦点抢回状态栏按钮", async () => {
      renderBar();
      const input = document.createElement("input");
      document.body.append(input);
      openLead();
      fireEvent.pointerDown(input);
      input.focus();
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(input);
      input.remove();
    });
  });
});

describe("切换主 Agent 的列表", () => {
  const roster = (count: number) => [
    agent("lead", "online", { provider: "claude" }),
    agent("busy-one", "busy", { provider: "codex" }),
    agent("gone", "offline", { provider: "mystery" }),
    ...Array.from({ length: count - 3 }, (_, index) =>
      agent(`idle-${String(index).padStart(2, "0")}`, "online", { provider: "claude" }),
    ),
  ];
  const openList = (participants: Participant[]) => {
    const setLeadAgent = vi.fn();
    renderBar({ setLeadAgent, leadAgentName: "lead", participants });
    fireEvent.click(screen.getByRole("button", { name: /^主 Agent lead/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
    return setLeadAgent;
  };

  it("排序：在线空闲的在前，忙的其次，离线的最后；同一档按名字", () => {
    const sorted = agentsOf([
      agent("z-off", "offline"),
      agent("b-busy", "busy"),
      agent("y-idle", "online"),
      { ...agent("rd", "online"), type: "human" } as Participant,
      agent("a-busy", "busy"),
      agent("x-idle", "online"),
    ]).map((participant) => participant.username);
    expect(sorted).toEqual(["x-idle", "y-idle", "a-busy", "b-busy", "z-off"]);
  });

  it("过滤按名字或运行时，不分大小写；空白不过滤", () => {
    const list = [
      agent("rd-Claude", "online", { provider: "claude" }),
      agent("glm", "online", { provider: "omp" }),
    ];
    expect(filterLeadChoices(list, "  ")).toBe(list);
    expect(filterLeadChoices(list, "CLAU").map((a) => a.username)).toEqual(["rd-Claude"]);
    expect(filterLeadChoices(list, "omp").map((a) => a.username)).toEqual(["glm"]);
  });

  it("每项有运行时图标；忙的写「忙」，离线的变灰排最后且不能选", () => {
    const setLeadAgent = openList(roster(5));
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.querySelector(".status-lead-name")?.textContent)).toEqual(
      ["idle-00", "idle-01", "lead", "busy-one", "gone"],
    );
    // claude / codex 有厂商标识，未知运行时回退成 AI
    expect(options[0]!.querySelector(".status-lead-avatar .provider-logo")).toBeTruthy();
    expect(options[4]!.querySelector(".status-lead-avatar")?.textContent).toBe("AI");
    const busy = screen.getByRole("option", { name: "busy-one（codex）：忙碌" });
    expect(busy.querySelector(".status-lead-state")?.textContent).toBe("忙");
    expect(
      screen.getByRole("option", { name: "lead（claude）：在线" }).getAttribute("aria-selected"),
    ).toBe("true");
    const offline = screen.getByRole("option", { name: "gone（mystery）：离线，不能设为主 Agent" });
    expect(offline.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(offline);
    expect(setLeadAgent).not.toHaveBeenCalled();
    // 不到 8 个没有过滤框，焦点落在当前主 Agent 那项
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("option", { name: /^lead/ }));
  });

  it("Agent 超过 8 个时顶上有过滤框：焦点进框，↑↓ 跳过离线的，回车选中", () => {
    const setLeadAgent = openList(roster(16));
    const input = screen.getByRole("combobox", { name: "过滤 Agent" });
    expect(document.activeElement).toBe(input);
    // 一开始高亮当前主 Agent
    const activeName = () =>
      document
        .getElementById(input.getAttribute("aria-activedescendant")!)
        ?.querySelector(".status-lead-name")?.textContent;
    expect(activeName()).toBe("lead");

    fireEvent.change(input, { target: { value: "o" } });
    // 剩 busy-one、gone：离线的 gone 在列表里但高亮跳过它
    expect(
      screen.getAllByRole("option").map((o) => o.querySelector(".status-lead-name")?.textContent),
    ).toEqual(["busy-one", "gone"]);
    expect(activeName()).toBe("busy-one");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeName()).toBe("busy-one");
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "idle-1" } });
    expect(activeName()).toBe("idle-10");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeName()).toBe("idle-11");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(activeName()).toBe("idle-12");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setLeadAgent).toHaveBeenCalledWith("idle-12");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("过滤不到时提示没有匹配；框里按 Esc 关掉弹层", () => {
    const setLeadAgent = openList(roster(9));
    const input = screen.getByRole("combobox", { name: "过滤 Agent" });
    fireEvent.change(input, { target: { value: "nobody" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("没有匹配的 Agent")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setLeadAgent).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("状态栏 · Agent 运行时", () => {
  const COMMAND = "'/usr/local/bin/npm' i -g @openai/codex@latest";
  const cli = (overrides: Partial<AgentCliWithAgents>): AgentCliWithAgents => ({
    tool: "codex",
    name: "Codex",
    package: "@openai/codex",
    status: "ok",
    version: "0.160.0",
    installations: [],
    conflict: false,
    latest: "0.160.0",
    updateAvailable: false,
    plan: { kind: "anchored", command: COMMAND },
    agents: [{ id: "a1", name: "rd-codex", status: "running" }],
    ...overrides,
  });
  const upgradeJob = (overrides: Partial<AgentCliJob> = {}): AgentCliJob => ({
    id: "job-1",
    tool: "codex",
    action: "upgrade",
    command: COMMAND,
    state: "running",
    progress: "",
    startedAt: now,
    versionBefore: "0.160.0",
    ...overrides,
  });
  const cliApi = (tools: AgentCliWithAgents[]) => ({
    agentClis: vi.fn<
      (refresh?: boolean) => Promise<{ tools: AgentCliWithAgents[]; job: AgentCliJob | null }>
    >(async () => ({ tools, job: null })),
    upgradeAgentCli: vi.fn<(tool: string, command: string) => Promise<AgentCliJob>>(async () =>
      upgradeJob(),
    ),
    agentCliJob: vi.fn<(id: string) => Promise<AgentCliJob>>(async () => upgradeJob()),
    act: vi.fn(async () => undefined),
  });
  const claudeOk = cli({
    tool: "claude",
    name: "Claude Code",
    package: "@anthropic-ai/claude-code",
    version: "2.1.0",
    latest: "2.1.0",
    plan: { kind: "anchored", command: "claude update" },
    agents: [],
  });
  const geminiMissing = cli({
    tool: "gemini",
    name: "Gemini CLI",
    status: "notInstalled",
    version: null,
    latest: "1.0.0",
    agents: [],
  });

  afterEach(() => vi.useRealTimers());

  it("都是最新：只显示装了几个，弹层列出版本、没装的折成一行，底部去设置", async () => {
    const clis = cliApi([cli({}), claudeOk, geminiMissing]);
    const props = renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    const item = await screen.findByRole("button", {
      name: "Agent 运行时：2 个 CLI 都是最新",
    });
    expect(item.textContent).toContain("CLI 2");
    expect(item.className).not.toContain("update");
    expect(clis.agentClis).toHaveBeenCalledWith(false);
    fireEvent.click(item);
    const dialog = screen.getByRole("dialog");
    const codexRow = within(dialog).getByRole("listitem", { name: "Codex" });
    expect(codexRow.textContent).toContain("0.160.0");
    expect(codexRow.textContent).toContain("已是最新");
    expect(within(dialog).queryByRole("button", { name: /^升级/ })).toBeNull();
    expect(within(dialog).queryByRole("listitem", { name: "Gemini CLI" })).toBeNull();
    expect(dialog.textContent).toContain("未安装：Gemini CLI");
    // 弹层打开时再取一次（服务端有缓存），不加定时轮询
    await waitFor(() => expect(clis.agentClis).toHaveBeenCalledTimes(2));
    fireEvent.click(within(dialog).getByRole("button", { name: "运行时设置" }));
    expect(props.openSettings).toHaveBeenCalledWith("runtimes");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("有新版：显示「N 个 CLI 可升级」，确认命令后调升级接口，进度跑完重新检测", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clis = cliApi([cli({ latest: "0.170.0", updateAvailable: true }), claudeOk]);
    renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    const item = await screen.findByRole("button", { name: "Agent 运行时：1 个 CLI 有新版" });
    expect(item.textContent).toContain("1 个 CLI 可升级");
    expect(item.className).toContain("update");
    fireEvent.click(item);
    const dialog = screen.getByRole("dialog");
    const row = within(dialog).getByRole("listitem", { name: "Codex" });
    expect(row.textContent).toMatch(/0\.160\.0→0\.170\.0/);
    // 先给人看要跑的命令；Esc 只收起确认，不关弹层
    fireEvent.click(within(row).getByRole("button", { name: "升级 Codex" }));
    const confirm = within(row).getByRole("group", { name: "确认升级 Codex" });
    expect(confirm.textContent).toContain(COMMAND);
    expect(confirm.textContent).toContain("正在用 Codex 的 Agent 不会自动重启");
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(within(row).queryByRole("group")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(clis.upgradeAgentCli).not.toHaveBeenCalled();

    fireEvent.click(within(row).getByRole("button", { name: "升级 Codex" }));
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "升级" }));
    });
    expect(clis.upgradeAgentCli).toHaveBeenCalledWith("codex", COMMAND);
    expect(item.textContent).toContain("正在升级 Codex…");

    clis.agentCliJob.mockResolvedValueOnce(
      upgradeJob({ state: "succeeded", versionAfter: "0.170.0" }),
    );
    clis.agentClis.mockResolvedValue({
      tools: [cli({ version: "0.170.0", latest: "0.170.0" }), claudeOk],
      job: null,
    });
    const calls = clis.agentClis.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    });
    expect(clis.agentCliJob).toHaveBeenCalledWith("job-1");
    expect(row.textContent).toContain("已升级到 0.170.0");
    expect(row.textContent).toContain("rd-codex");
    expect(clis.agentClis.mock.calls.length).toBeGreaterThan(calls);
    await waitFor(() => expect(item.textContent).toContain("CLI 2"));
  });

  it("升级失败：在那一行显示原因", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clis = cliApi([cli({ latest: "0.170.0", updateAvailable: true })]);
    renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    fireEvent.click(await screen.findByRole("button", { name: "Agent 运行时：1 个 CLI 有新版" }));
    const row = within(screen.getByRole("dialog")).getByRole("listitem", { name: "Codex" });
    fireEvent.click(within(row).getByRole("button", { name: "升级 Codex" }));
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "升级" }));
    });
    clis.agentCliJob.mockResolvedValueOnce(
      upgradeJob({ state: "failed", reason: "网络超时", error: "npm ERR! network" }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    });
    expect(within(row).getByRole("alert").textContent).toContain("升级失败：网络超时");
  });

  it("不是房主：没有这一项，也不去查；设置开着时不查", async () => {
    const remote = cliApi([cli({ latest: "0.170.0", updateAvailable: true })]);
    renderBar({ local: fakeLocal({ enabled: false, canManage: false, ...remote }) });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /Agent 运行时/ })).toBeNull();
    expect(remote.agentClis).not.toHaveBeenCalled();
    cleanup();

    const paused = cliApi([cli({})]);
    renderBar({ local: fakeLocal({ mode: "local", ...paused }), settingsOpen: true });
    await act(async () => undefined);
    expect(paused.agentClis).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Agent 运行时/ })).toBeNull();
  });
});
