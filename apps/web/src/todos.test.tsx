// @vitest-environment jsdom

import { describe, expect, it, vi, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  todoInputSchema,
  type Todo,
  type Participant,
  type ChatMessage,
} from "@superhive/protocol";
import { TodoPanel as TodoList, useTodoHandoffs, type TodoPanelProps } from "./todos";
import { todoApi, todoFromMessage } from "./todo-api";

function TodoPanel({ visible = true, ...props }: TodoPanelProps & { visible?: boolean }) {
  const handoffs = useTodoHandoffs(props);
  return visible ? <TodoList key={props.viewerId} {...props} handoffs={handoffs} /> : null;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const now = "2026-11-26T00:00:00.000Z";
const todo: Todo = {
  ...todoInputSchema.parse({ title: "Write tests", notes: "Check all paths" }),
  id: "a",
  roomId: "general",
  creatorId: "human",
  creatorName: "owner",
  creatorType: "human",
  assigneeName: null,
  sourceMessageSeq: null,
  completed: false,
  createdAt: now,
  updatedAt: now,
  completedAt: null,
};
const agent: Participant = {
  id: "agent",
  username: "worker",
  roomId: "general",
  type: "agent",
  status: "online",
  joinedAt: now,
  lastSeenAt: now,
};
const actions = () => ({
  add: vi.fn().mockResolvedValue(undefined),
  update: vi.fn().mockResolvedValue(undefined),
  remove: vi.fn().mockResolvedValue(undefined),
  handoff: vi.fn().mockResolvedValue(undefined),
  move: vi.fn().mockResolvedValue(undefined),
});

/** 统一下拉：点开再点选项 */
function choose(label: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}

function expand(title = "Write tests") {
  const heading = screen.getByText(title);
  if (!heading.closest("details")?.open) fireEvent.click(heading);
}

function openAction(label: string) {
  expand();
  fireEvent.click(screen.getByRole("button", { name: "待办操作：Write tests" }));
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
}

function filteredEdit(api: ReturnType<typeof actions>) {
  const view = (item: Todo, canManage = true) => (
    <TodoPanel
      todos={[item]}
      members={[agent]}
      canManage={canManage}
      actions={api}
      onLocate={vi.fn()}
    />
  );
  const { rerender } = render(view(todo));
  const search = screen.getByRole<HTMLInputElement>("searchbox");
  fireEvent.change(search, { target: { value: "Write tests" } });
  openAction("编辑待办");
  const saved = { ...todo, title: "New title", notes: "New notes" };
  fireEvent.change(screen.getByLabelText("待办标题"), { target: { value: saved.title } });
  fireEvent.change(screen.getByLabelText("待办备注"), { target: { value: saved.notes } });
  choose("负责人", "worker 在线");
  fireEvent.click(screen.getByText("保存并派给 Agent"));
  return {
    saved,
    search,
    push: (item = saved, canManage = true) => rerender(view(item, canManage)),
  };
}

describe("to-do panel", () => {
  it("uses persisted order and keeps keyboard focus when a row moves", async () => {
    const user = userEvent.setup();
    const api = actions();
    const first = { ...todo, id: "first", title: "First", sortOrder: 0 };
    const second = { ...todo, id: "second", title: "Second", sortOrder: 1 };
    const props = { members: [agent], canManage: true, actions: api, onLocate: vi.fn() };
    const { container, rerender } = render(<TodoPanel {...props} todos={[second, first]} />);
    expect(
      [...container.querySelectorAll(".todo-title")].map((element) => element.textContent),
    ).toEqual(["First", "Second"]);
    expand("Second");
    const button = screen.getByRole("button", { name: "上移待办：Second" });
    button.focus();
    await user.keyboard("{Enter}");
    expect(api.move).toHaveBeenCalledWith("second", "up");
    rerender(
      <TodoPanel
        {...props}
        todos={[
          { ...first, sortOrder: 1 },
          { ...second, sortOrder: 0 },
        ]}
      />,
    );
    expect(
      [...container.querySelectorAll(".todo-title")].map((element) => element.textContent),
    ).toEqual(["Second", "First"]);
    expect(document.activeElement).toBe(button);
    expect(button.hasAttribute("disabled")).toBe(true);
    rerender(<TodoPanel {...props} canManage={false} todos={[first, second]} />);
    expect(screen.queryByRole("button", { name: /上移待办/ })).toBeNull();
  });

  it("reuses the edit handoff identity after an uncertain dispatch and does not dispatch metadata edits", async () => {
    const api = actions();
    api.handoff.mockRejectedValueOnce(new Error("network"));
    const props = { members: [agent], canManage: true, actions: api, onLocate: vi.fn() };
    const { rerender } = render(<TodoPanel {...props} todos={[todo]} />);
    openAction("编辑待办");
    choose("负责人", "worker 在线");
    fireEvent.click(screen.getByText("保存并派给 Agent"));
    expect((await screen.findByRole("alert")).textContent).toBe("待办已保存。派发失败。network");
    const identity = api.handoff.mock.calls[0]?.[2];
    rerender(
      <TodoPanel {...props} todos={[{ ...todo, assigneeId: "agent", assigneeName: "worker" }]} />,
    );
    fireEvent.click(screen.getByText("重试派发"));
    await waitFor(() => expect(api.handoff).toHaveBeenCalledTimes(2));
    expect(api.handoff.mock.calls[1]?.[2]).toBe(identity);
    expect(api.update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText("保存并派给 Agent")).toBeNull());
    openAction("编辑待办");
    fireEvent.change(screen.getByLabelText("待办标题", { selector: ".todo-edit input" }), {
      target: { value: "Only rename" },
    });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(screen.queryByText("保存")).toBeNull());
    expect(api.handoff).toHaveBeenCalledTimes(2);
  });

  it.each(["push-first", "save-first", "push-after-delivery"])(
    "keeps the filtered form until delivery succeeds (%s)",
    async (order) => {
      const api = actions();
      let saved!: () => void;
      let sent!: () => void;
      api.update.mockReturnValue(
        new Promise<void>((resolve) => {
          saved = resolve;
        }),
      );
      api.handoff.mockReturnValue(
        new Promise<void>((resolve) => {
          sent = resolve;
        }),
      );
      const { search, push } = filteredEdit(api);
      if (order === "push-first") push();
      expect(screen.getByRole("status").textContent).toBe("正在保存…");
      expect(api.handoff).not.toHaveBeenCalled();
      await act(async () => saved());
      if (order === "save-first") push();
      expect(screen.getByRole("status").textContent).toBe("待办已保存，正在派发…");
      if (order !== "push-after-delivery")
        expect(screen.getByText("此项不在当前筛选结果内")).toBeTruthy();
      fireEvent.keyDown(screen.getByLabelText("待办标题"), { key: "Escape" });
      expect(screen.getByLabelText("待办标题")).toBeTruthy();
      await act(async () => sent());
      expect(screen.getByText("已派给 worker")).toBeTruthy();
      if (order === "push-after-delivery") {
        expect(document.activeElement).toBe(screen.getByRole("button", { name: /待办操作/ }));
        push();
      }
      expect(screen.queryByRole("listitem")).toBeNull();
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe(todo.title);
      expect(api.update).toHaveBeenCalledTimes(1);
      expect(api.handoff).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a saved draft across filters, a lost response, reconnect and later edits", async () => {
    const api = actions();
    api.handoff.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { saved, search, push } = filteredEdit(api);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("待办已保存。派发结果未确认。");
    push();
    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    push({ ...saved, title: "Later edit", notes: "Do not overwrite", assigneeId: "other" }, false);
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.getByLabelText<HTMLInputElement>("待办标题").value).toBe(saved.title);
    expect(screen.getByLabelText<HTMLTextAreaElement>("待办备注").value).toBe(saved.notes);
    expect(screen.getByRole("combobox").textContent).toContain("worker");
    const retry = screen.getByRole<HTMLButtonElement>("button", { name: "重试派发" });
    expect(retry.disabled).toBe(true);
    fireEvent.click(retry);
    push({ ...saved, title: "Later edit", assigneeId: "other" });
    expect(api.handoff).toHaveBeenCalledTimes(1);
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry);
    await screen.findByText("已派给 worker");
    expect(api.update).toHaveBeenCalledExactlyOnceWith("a", {
      title: saved.title,
      notes: saved.notes,
    });
    expect(api.handoff).toHaveBeenCalledTimes(2);
    expect(api.handoff.mock.calls[1]).toEqual(api.handoff.mock.calls[0]);
    expect(api.handoff.mock.calls[1]).toEqual(["a", "agent", expect.any(String), null]);
    expect(search.value).toBe(todo.title);
    expect(screen.getByRole("button", { name: /已完成/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("does not start delivery when management becomes unavailable before save returns", async () => {
    const api = actions();
    let finish!: () => void;
    api.update.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const { saved, push } = filteredEdit(api);
    push(saved, false);
    await act(async () => finish());
    expect(screen.getByRole("alert").textContent).toBe("待办已保存，尚未派发。");
    push();
    expect(api.handoff).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("重试派发"));
    await screen.findByText("已派给 worker");
    expect(api.handoff).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a failed save from a failed delivery and releases a cancelled draft", async () => {
    const api = actions();
    api.update.mockRejectedValueOnce(new Error("Cannot save"));
    api.handoff.mockRejectedValueOnce(new Error("503"));
    const { search, push } = filteredEdit(api);
    expect((await screen.findByRole("alert")).textContent).toBe("Cannot save");
    expect(api.handoff).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("保存并派给 Agent"));
    push();
    expect((await screen.findByRole("alert")).textContent).toBe("待办已保存。派发失败。503");
    fireEvent.click(screen.getByText("取消"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(search.value).toBe(todo.title);
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(api.handoff).toHaveBeenCalledTimes(1);
  });

  it.each(["offline", "completed", "reassigned", "agent-left", "switched rooms"])(
    "requires manual confirmation if eligibility changed while away (%s)",
    async (reason) => {
      const api = actions();
      let release!: () => void;
      api.update.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const props = {
        todos: [todo],
        viewerId: "human",
        members: [agent],
        actions: api,
        canManage: true,
        onLocate: vi.fn(),
      };
      const { rerender } = render(<TodoPanel {...props} />);
      openAction("编辑待办");
      choose("负责人", "worker 在线");
      fireEvent.click(screen.getByText("保存并派给 Agent"));
      const other = actions();
      const changed = {
        ...todo,
        roomId: reason === "switched rooms" ? "other" : todo.roomId,
        completed: reason === "completed",
        assigneeId: reason === "reassigned" ? "other" : null,
      };
      rerender(
        <TodoPanel
          {...props}
          visible={reason === "switched rooms"}
          todos={[changed]}
          actions={reason === "switched rooms" ? other : api}
          members={reason === "agent-left" ? [] : [agent]}
          canManage={reason !== "offline"}
        />,
      );
      expect(screen.queryByLabelText("待办标题")).toBeNull();
      rerender(<TodoPanel {...props} visible={false} />);
      await act(async () => release());
      rerender(<TodoPanel {...props} />);
      expect(screen.getByRole("alert").textContent).toBe("待办已保存，尚未派发。");
      expect(api.handoff).not.toHaveBeenCalled();
      expect(other.handoff).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("重试派发"));
      await screen.findByText("已派给 worker");
      expect(api.handoff).toHaveBeenCalledExactlyOnceWith("a", "agent", expect.any(String), null);
      expect(api.update).toHaveBeenCalledTimes(1);
    },
  );

  it("recovers a failed save and its editable draft after reopening the list", async () => {
    const api = actions();
    let reject!: (reason: Error) => void;
    api.update.mockReturnValueOnce(
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
    );
    const view = (visible: boolean) => (
      <TodoPanel
        visible={visible}
        todos={[todo]}
        members={[agent]}
        canManage
        actions={api}
        onLocate={vi.fn()}
      />
    );
    const { rerender } = render(view(true));
    openAction("编辑待办");
    fireEvent.change(screen.getByLabelText("待办标题"), { target: { value: "New draft" } });
    choose("负责人", "worker 在线");
    fireEvent.click(screen.getByText("保存并派给 Agent"));
    rerender(view(false));
    await act(async () => reject(new Error("Cannot save")));
    rerender(view(true));
    expect(screen.getByRole("alert").textContent).toBe("Cannot save");
    const title = screen.getByLabelText<HTMLInputElement>("待办标题");
    expect(title.value).toBe("New draft");
    expect(title.readOnly).toBe(false);
    expect(api.handoff).not.toHaveBeenCalled();
    fireEvent.change(title, { target: { value: "Updated again" } });
    fireEvent.click(screen.getByText("保存并派给 Agent"));
    await screen.findByText("已派给 worker");
    expect(api.update).toHaveBeenLastCalledWith("a", { title: "Updated again", notes: todo.notes });
    expect(api.handoff).toHaveBeenCalledTimes(1);
  });

  it("keeps an unconfirmed direct handoff isolated and reuses it after navigation", async () => {
    const api = actions();
    let reject!: () => void;
    api.handoff.mockReturnValueOnce(
      new Promise<void>((_, fail) => {
        reject = () => fail(new TypeError("lost"));
      }),
    );
    const view = (visible: boolean, viewerId = "human") => (
      <TodoPanel
        visible={visible}
        todos={[todo]}
        viewerId={viewerId}
        members={[agent]}
        canManage
        actions={api}
        onLocate={vi.fn()}
      />
    );
    const { rerender } = render(view(true));
    openAction("交给 Agent");
    choose("选择 Agent", "worker 在线");
    fireEvent.click(screen.getByText("发送任务"));
    rerender(view(false));
    await act(async () => reject());
    rerender(view(true, "another viewer"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    rerender(view(true));
    expect(screen.getByRole("alert").textContent).toBe("派发结果未确认。");
    expect(screen.getByRole("combobox").textContent).toContain("worker");
    fireEvent.click(screen.getByText("重试派发"));
    await screen.findByText("已派给 worker");
    expect(api.handoff).toHaveBeenCalledTimes(2);
    expect(api.handoff.mock.calls[1]).toEqual(api.handoff.mock.calls[0]);
    expect(api.update).not.toHaveBeenCalled();
  });

  it("负责人已经离开房间：编辑时下拉照样写名字，不显示成一串 id", () => {
    const gone = "00000000-0000-4000-8000-000000000999";
    render(
      <TodoPanel
        members={[agent]}
        canManage
        actions={actions()}
        onLocate={vi.fn()}
        todos={[{ ...todo, assigneeId: gone, assigneeName: "former" }]}
      />,
    );
    openAction("编辑待办");
    const assignee = screen.getByRole("combobox", { name: "负责人" });
    expect(assignee.textContent).toContain("former");
    expect(assignee.textContent).not.toContain(gone);
    expect(assignee.querySelector(".select-value")!.className).toBe("select-value");
  });

  it("quick-adds trimmed titles and clears the input only after success", async () => {
    const api = actions();
    render(<TodoPanel todos={[]} members={[agent]} canManage actions={api} onLocate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加待办" }));
    fireEvent.change(screen.getByLabelText("待办标题"), { target: { value: " later " } });
    fireEvent.click(screen.getByText("添加"));
    await waitFor(() =>
      expect(api.add).toHaveBeenCalledWith({
        title: "later",
        notes: "",
        assigneeId: null,
        sourceMessageId: null,
      }),
    );
    await waitFor(() => expect(screen.queryByLabelText("待办标题")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "添加待办" }));
    fireEvent.click(screen.getByRole("button", { name: "添加待办" }));
    expect((screen.getByLabelText("待办标题") as HTMLInputElement).value).toBe("");
  });

  it("completes, edits, assigns and deletes with explicit confirmation", async () => {
    const api = actions();
    render(
      <TodoPanel todos={[todo]} members={[agent]} canManage actions={api} onLocate={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith("a", { completed: true }));
    openAction("编辑待办");
    fireEvent.change(screen.getByLabelText("待办标题", { selector: ".todo-edit input" }), {
      target: { value: "Updated" },
    });
    choose("负责人", "worker 在线");
    fireEvent.click(screen.getByText("保存并派给 Agent"));
    await waitFor(() =>
      expect(api.update).toHaveBeenCalledWith("a", {
        title: "Updated",
        notes: "Check all paths",
      }),
    );
    await waitFor(() =>
      expect(api.handoff).toHaveBeenCalledWith("a", "agent", expect.any(String), null),
    );
    await waitFor(() => expect(screen.queryByText("保存并派给 Agent")).toBeNull());
    openAction("删除");
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("确认删除"));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith("a"));
  });

  it("keeps completed items collapsed and shows creators and source navigation", () => {
    const locate = vi.fn();
    const { container } = render(
      <TodoPanel
        todos={[
          { ...todo, sourceMessageId: "source", sourceMessageSeq: 12 },
          { ...todo, id: "done", title: "Done", completed: true },
        ]}
        members={[]}
        canManage={false}
        actions={actions()}
        onLocate={locate}
      />,
    );
    expect(container.querySelector("details")?.open).toBe(false);
    expect(screen.queryByText("Done")).toBeNull();
    expand();
    expect(screen.getByText("由 owner 添加")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看来源消息 #12" }));
    expect(locate).toHaveBeenCalledWith(expect.objectContaining({ sourceMessageId: "source" }));
    expect(screen.queryByText("添加")).toBeNull();
    expect(
      (screen.getAllByRole("checkbox", { hidden: true })[0] as HTMLInputElement).disabled,
    ).toBe(true);
  });

  it("filters long lists by assignment, title, notes, member and source without reordering hidden neighbours", async () => {
    const user = userEvent.setup();
    const api = actions();
    const todos = Array.from({ length: 70 }, (_, i) => ({
      ...todo,
      id: String(i),
      title: `Item ${i}`,
      notes: i === 31 ? "Needle" + "x".repeat(900) : "later",
      assigneeId: i === 31 ? "self" : null,
      assigneeName: i === 31 ? "Me" : null,
      sourceMessageSeq: 1000 + i,
      sourceMessageId: `message-${i}`,
    }));
    render(
      <TodoPanel
        todos={[...todos, { ...todo, completed: true }]}
        viewerId="self"
        members={[agent]}
        canManage
        actions={api}
        onLocate={vi.fn()}
      />,
    );
    const filters = within(screen.getByRole("group", { name: "筛选待办" }));
    expect(screen.getByRole("list").children).toHaveLength(70);
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "NEEDLE" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expand("Item 31");
    expect(screen.queryByRole("button", { name: /上移待办|下移待办/ })).toBeNull();
    expect(screen.getByText(/^Needle/)).toBeTruthy();
    await user.click(input);
    await user.keyboard("{Escape}");
    expect((input as HTMLInputElement).value).toBe("");
    await user.click(filters.getByRole("button", { name: /指派给我/ }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    for (const query of ["Item 31", "me", "#1031"]) {
      fireEvent.change(input, { target: { value: query } });
      expect(screen.getByText("Item 31")).toBeTruthy();
    }
    await user.click(filters.getByRole("button", { name: /已完成/ }));
    expect(screen.getByRole("status").textContent).toBe("没有匹配的待办");
    await user.click(screen.getByRole("button", { name: "清除" }));
    await user.click(screen.getByRole("checkbox", { name: /重新打开待办/ }));
    expect(api.update).toHaveBeenCalledWith("a", { completed: false });
  });

  it("resets filters whenever another to-do is recorded from chat, even for the same message", async () => {
    const user = userEvent.setup();
    const props = {
      todos: [todo],
      members: [agent],
      canManage: true,
      actions: actions(),
      onLocate: vi.fn(),
    };
    const { rerender } = render(<TodoPanel {...props} recordTodoEpoch={0} />);
    const panel = screen.getByRole("region", { name: "待办清单" });
    const list = panel.querySelector<HTMLElement>(".todo-scroll")!;
    for (const epoch of [1, 2]) {
      await user.click(screen.getByRole("button", { name: /已完成/ }));
      await user.type(screen.getByRole("searchbox"), "none");
      expect(screen.queryByText(todo.title)).toBeNull();
      panel.scrollTop = 320;
      list.scrollTop = 120;
      rerender(<TodoPanel {...props} recordTodoEpoch={epoch} />);
      expect(panel.scrollTop).toBe(0);
      expect(list.scrollTop).toBe(0);
      expect(screen.getByText(todo.title)).toBeTruthy();
      expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    }
  });

  it("sends to the chosen agent and reuses the message id after a failed request", async () => {
    const api = actions();
    api.handoff.mockRejectedValueOnce(new Error("network"));
    render(
      <TodoPanel todos={[todo]} members={[agent]} canManage actions={api} onLocate={vi.fn()} />,
    );
    openAction("交给 Agent");
    choose("选择 Agent", "worker 在线");
    fireEvent.click(screen.getByText("发送任务"));
    await screen.findByText("派发失败。network");
    fireEvent.click(screen.getByText("重试派发"));
    await waitFor(() => expect(api.handoff).toHaveBeenCalledTimes(2));
    expect(api.handoff.mock.calls[0]).toEqual(api.handoff.mock.calls[1]);
  });

  it("preserves quick input on errors", async () => {
    const api = actions();
    api.add
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new Error("failed"));
    render(<TodoPanel todos={[]} members={[]} canManage actions={api} onLocate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加待办" }));
    fireEvent.change(screen.getByLabelText("待办标题"), { target: { value: "later" } });
    fireEvent.click(screen.getByText("添加"));
    expect((await screen.findByRole("alert")).textContent).toBe("待办操作失败，请重试。");
    fireEvent.click(screen.getByText("添加"));
    await screen.findByText("failed");
    expect((screen.getByLabelText("待办标题") as HTMLInputElement).value).toBe("later");
  });

  it("keeps actions in a reachable menu and restores focus after cancelling deletion", async () => {
    const user = userEvent.setup();
    const api = actions();
    const { container } = render(
      <TodoPanel
        todos={[{ ...todo, sourceMessageId: "source", sourceMessageSeq: 12 }]}
        members={[agent]}
        canManage
        actions={api}
        onLocate={vi.fn()}
      />,
    );
    expand();
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    expect(screen.queryByRole("button", { name: "交给 Agent" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "查看来源消息 #12" }).closest(".todo-detail"),
    ).toBeTruthy();
    expect(container.querySelector(".todo-meta")?.textContent).toContain("负责人：未指派");
    const trigger = screen.getByRole("button", { name: "待办操作：Write tests" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(screen.getByRole("dialog", { name: "删除这条待办？" })).toBeTruthy();
    expect(api.remove).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await user.click(trigger);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("对话流来了新消息自己滚到底时不关「⋯」菜单；整个页面滚了才关（rd #13881）", () => {
    render(
      <TodoPanel
        todos={[todo]}
        members={[agent]}
        canManage
        actions={actions()}
        onLocate={vi.fn()}
      />,
    );
    expand();
    fireEvent.click(screen.getByRole("button", { name: "待办操作：Write tests" }));
    expect(screen.getByRole("menu", { name: "待办操作" })).toBeTruthy();
    // 别处（对话流）自己滚：不关
    const timeline = document.createElement("div");
    document.body.append(timeline);
    try {
      fireEvent.scroll(timeline);
      expect(screen.getByRole("menu", { name: "待办操作" })).toBeTruthy();
      // 整个页面滚了（「⋯」按钮跟着走）：关
      fireEvent.scroll(document);
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      timeline.remove();
    }
  });
});

describe("to-do API", () => {
  it("summarizes source messages without copying the full body", () => {
    const input = todoFromMessage({
      id: "source",
      seq: 4,
      content: "**Hello** " + "x".repeat(220),
    } as ChatMessage);
    expect(input.title).toHaveLength(200);
    expect(input.title).toMatch(/^Hello /);
    expect(input.sourceMessageId).toBe("source");
    expect(input.notes).toBe("");
  });
  it("scopes HTTP calls and uses the user's identity for dispatch", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetcher);
    const api = todoApi("http://localhost", "token", "some room", "owner");
    await api.handoff("todo", "worker", "stable-id", null);
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "http://localhost/api/rooms/some%20room/todos/todo/handoff",
    );
    expect(JSON.parse(fetcher.mock.calls[0]?.[1].body)).toMatchObject({
      username: "owner",
      agentId: "worker",
      clientMessageId: "stable-id",
      expectedAssigneeId: null,
    });
    await api.remove("todo");
    expect(fetcher.mock.calls[1]?.[1].headers["Content-Type"]).toBeUndefined();
    await api.move("todo", "up");
    expect(fetcher.mock.calls[2]?.[0]).toBe(
      "http://localhost/api/rooms/some%20room/todos/todo/move",
    );
    expect(JSON.parse(fetcher.mock.calls[2]?.[1].body)).toEqual({ direction: "up" });
  });
});
