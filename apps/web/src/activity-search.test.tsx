// @vitest-environment jsdom

import type { ChatMessage, RoomSummary, SearchMember } from "@superhive/protocol";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityPanel } from "./activity";
import type { SearchFn, SearchParams } from "./activity-search";

afterEach(cleanup);

const rooms = [
  { id: "build", name: "build" },
  { id: "design", name: "design" },
] as RoomSummary[];

let nextSeq = 1;
const message = (roomId: string, senderName: string, content: string): ChatMessage =>
  ({
    id: `m${nextSeq}`,
    seq: nextSeq++,
    roomId,
    senderId: senderName,
    senderName,
    senderType: senderName.startsWith("rd-") ? "agent" : "human",
    content,
    mentions: [],
    traceId: "t",
    hopCount: 0,
    createdAt: "2026-12-02T02:00:00.000Z",
  }) as ChatMessage;

const members: SearchMember[] = [
  { username: "rd-claude", type: "agent", provider: "claude" },
  { username: "rd", type: "human" },
];

/** 假的 /api/search：按条件筛，新的在前，一页 pageSize 条 */
function fakeSearch(all: ChatMessage[], pageSize = 50) {
  return vi.fn(async (params: SearchParams) => {
    const matches = all
      .filter(
        (item) =>
          (!params.query || item.content.includes(params.query)) &&
          (!params.roomId || item.roomId === params.roomId) &&
          (!params.sender || item.senderName.toLowerCase() === params.sender.toLowerCase()) &&
          (!params.beforeSeq || item.seq < params.beforeSeq),
      )
      .sort((a, b) => b.seq - a.seq);
    return { messages: matches.slice(0, pageSize), hasMore: matches.length > pageSize };
  });
}

function setup({
  search,
  loadSearchMembers = vi.fn(async () => members),
  memberList,
}: {
  search: SearchFn;
  loadSearchMembers?: (roomId?: string) => Promise<SearchMember[]>;
  memberList?: SearchMember[];
}) {
  const onOpenMessage = vi.fn();
  const onClose = vi.fn();
  const load = memberList ? vi.fn(async () => memberList) : loadSearchMembers;
  render(
    <ActivityPanel
      view="search"
      rooms={rooms}
      currentRoomId="build"
      mentions={[]}
      readSeqs={{}}
      invocations={[]}
      invocationMessages={new Map()}
      isAgentOnline={() => true}
      search={search}
      loadSearchMembers={load}
      onOpenMessage={onOpenMessage}
      onMarkMentionsRead={() => undefined}
      onClose={onClose}
    />,
  );
  return { onOpenMessage, onClose, loadSearchMembers: load };
}

/** 下拉里各项的名字（不含头像、「当前」标记） */
const pickerLabels = (list: HTMLElement) =>
  within(list)
    .getAllByRole("option")
    .map((option) => option.querySelector(".select-option-text")?.textContent);

const options = () =>
  within(screen.getByRole("listbox", { name: "结果" }))
    .getAllByRole("option")
    .map((option) => option.textContent ?? "");

describe("ActivityPanel · 搜索筛选", () => {
  it("只选成员、不输关键词就按时间倒序列出这个人的消息；再只搜当前房间、清除筛选", async () => {
    const user = userEvent.setup();
    const all = [
      message("build", "rd-claude", "早上好"),
      message("design", "rd", "设计稿好了"),
      message("design", "rd-claude", "收到设计稿"),
      message("build", "rd-claude", "构建通过"),
    ];
    const search = fakeSearch(all);
    const { loadSearchMembers, onOpenMessage, onClose } = setup({ search });
    expect(screen.getByText(/输入关键词，或按房间、成员筛选/)).toBeTruthy();
    expect(search).not.toHaveBeenCalled();
    // 打开搜索就取全部房间的成员候选
    expect(loadSearchMembers).toHaveBeenCalledWith(undefined);

    await user.click(screen.getByRole("combobox", { name: "成员：全部成员" }));
    const memberList = screen.getByRole("listbox", { name: "成员" });
    // 人和 Agent 都列，带头像
    expect(pickerLabels(memberList)).toEqual(["全部成员", "rd-claude", "rd"]);
    expect(memberList.querySelector(".avatar.agent")).toBeTruthy();
    expect(memberList.querySelector(".avatar.human")).toBeTruthy();
    await user.click(within(memberList).getByRole("option", { name: "rd-claude" }));

    await waitFor(() => expect(options()).toHaveLength(3));
    expect(search).toHaveBeenLastCalledWith({ query: "", sender: "rd-claude" });
    // 每条写明发送人和房间，新的在前
    expect(options()[0]).toContain("rd-claude");
    expect(options()[0]).toContain("# build");
    expect(options()[0]).toContain("构建通过");
    expect(options()[1]).toContain("# design");
    expect(screen.getByRole("combobox", { name: "成员：rd-claude" }).className).toContain("active");

    await user.click(screen.getByRole("button", { name: "只搜当前房间" }));
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(search).toHaveBeenLastCalledWith({ query: "", roomId: "build", sender: "rd-claude" });
    expect(screen.getByRole("searchbox").getAttribute("placeholder")).toBe("在 # build 里搜索…");
    expect(screen.queryByRole("button", { name: "只搜当前房间" })).toBeNull();
    // 换了房间，成员候选按这个房间重新取
    expect(loadSearchMembers).toHaveBeenLastCalledWith("build");

    // 点结果照旧跳到原文
    await user.click(screen.getAllByRole("option")[1]!);
    expect(onOpenMessage).toHaveBeenCalledWith(all[0]);
    expect(onClose).toHaveBeenCalled();
  });

  it("关键词加筛选一起查；清除筛选回到只按关键词，空范围有提示", async () => {
    const user = userEvent.setup();
    const search = fakeSearch([
      message("build", "rd", "登录接口"),
      message("design", "rd", "登录页"),
    ]);
    setup({ search });
    await user.type(screen.getByRole("searchbox"), "登录");
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(search).toHaveBeenLastCalledWith({ query: "登录" });

    await user.click(screen.getByRole("combobox", { name: "房间：全部房间" }));
    const roomList = screen.getByRole("listbox", { name: "房间" });
    // 当前房间排在最前、带「当前」
    expect(pickerLabels(roomList)).toEqual(["全部房间", "build", "design"]);
    expect(within(roomList).getAllByRole("option")[1]!.textContent).toContain("当前");
    await user.click(within(roomList).getByRole("option", { name: /design/ }));
    await waitFor(() => expect(options()).toHaveLength(1));
    expect(search).toHaveBeenLastCalledWith({ query: "登录", roomId: "design" });

    await user.click(screen.getByRole("combobox", { name: "成员：全部成员" }));
    await user.click(screen.getByRole("option", { name: "rd-claude" }));
    expect(await screen.findByText("这个范围里没有包含“登录”的消息。")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(search).toHaveBeenLastCalledWith({ query: "登录" });
    expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "房间：全部房间" })).toBeTruthy();
  });

  it("下拉里 Esc 只收起下拉、↑↓ 不动结果；成员多时能输入过滤", async () => {
    const user = userEvent.setup();
    const many: SearchMember[] = Array.from({ length: 12 }, (_, index) => ({
      username: `agent-${index}`,
      type: "agent",
    }));
    const search = fakeSearch([message("build", "agent-3", "部署完成")]);
    const { onClose } = setup({ search, memberList: many });
    const trigger = screen.getByRole("combobox", { name: "成员：全部成员" });
    await waitFor(() => expect(trigger).toBeTruthy());
    await user.click(trigger);
    const filter = await screen.findByRole("combobox", { name: "过滤成员" });
    expect(document.activeElement).toBe(filter);
    await user.type(filter, "nt-3");
    expect(pickerLabels(screen.getByRole("listbox", { name: "成员" }))).toEqual(["agent-3"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "成员" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // 再点一次触发框、点空白处都能收起；点在空白处焦点回到触发框，外面弹窗的 Esc 照常能用
    await user.click(trigger);
    expect(screen.getByRole("listbox", { name: "成员" })).toBeTruthy();
    await user.click(trigger);
    expect(screen.queryByRole("listbox", { name: "成员" })).toBeNull();
    await user.click(trigger);
    await user.click(document.body);
    expect(screen.queryByRole("listbox", { name: "成员" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onClose).not.toHaveBeenCalled();

    // ↓ 打开、↓ 挪到第二项、Enter 选中
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "成员：agent-0" })).toBeTruthy(),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("到底加载更多：接着最后一条往前翻，追加在后面；↓ 到最后一条也会加载；失败可重试", async () => {
    const user = userEvent.setup();
    const all = Array.from({ length: 5 }, (_, index) => message("build", "rd", `巡检 ${index}`));
    const pages = fakeSearch(all, 2);
    let fail = false;
    const search = vi.fn(async (params: SearchParams) => {
      if (fail) throw new Error("offline");
      return pages(params);
    });
    setup({ search });
    await user.click(screen.getByRole("button", { name: "只搜当前房间" }));
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(options()[0]).toContain("巡检 4");

    await user.click(screen.getByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(options()).toHaveLength(4));
    expect(search).toHaveBeenLastCalledWith({ query: "", roomId: "build", beforeSeq: all[3]!.seq });
    expect(options()[2]).toContain("巡检 2");

    // 翻页失败：结果不动，按钮改成重试
    fail = true;
    const input = screen.getByRole("searchbox");
    input.focus();
    for (let index = 0; index < 3; index++) await user.keyboard("{ArrowDown}");
    expect(
      screen.getAllByRole("option").findIndex((option) => option.ariaSelected === "true"),
    ).toBe(3);
    await user.keyboard("{ArrowDown}");
    const retry = await screen.findByRole("button", { name: "加载失败，点此重试" });
    expect(options()).toHaveLength(4);

    fail = false;
    await act(async () => retry.click());
    await waitFor(() => expect(options()).toHaveLength(5));
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
  });

  it("搜索失败给提示，不留旧结果", async () => {
    const user = userEvent.setup();
    setup({ search: async () => Promise.reject(new Error("boom")) });
    await user.type(screen.getByRole("searchbox"), "部署");
    expect(await screen.findByText("搜索失败，请稍后重试。")).toBeTruthy();
  });
});
