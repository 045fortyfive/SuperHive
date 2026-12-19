import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { LIMITS, type Todo, type TodoInput, type Participant } from "@superhive/protocol";
import { Button, IconButton } from "./button";
import { Pressable } from "./pressable";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import type { todoApi } from "./todo-api";
import type { RoomData } from "./use-room-data";
import { createClientMessageId } from "./client-id";
import { anchoredMenuPoint, ContextMenu, type ContextMenuState } from "./context-menu";
import { ConfirmPopover } from "./confirm-popover";
import { ControlRow } from "./control-row";
import { Input, TextArea } from "./input";
import { Select } from "./select";
import { Checkbox } from "./checkbox";
import { Tooltip } from "./tooltip";
import { Disclosure } from "./disclosure";
import { participantStatusLabel } from "./agent-setup";

type TodoActions = ReturnType<typeof todoApi>;

function todoError(reason: unknown) {
  // fetch 在未收到服务端响应时抛出浏览器的 TypeError，沿用待办接口的本地化提示。
  if (reason instanceof TypeError) return t("待办操作失败，请重试。");
  return reason instanceof Error ? reason.message : String(reason);
}

function memberOption(member: Participant) {
  const status = participantStatusLabel(member.status);
  return {
    value: member.id,
    label: member.username,
    tag: status,
    selectedLabel: `${member.username} · ${status}`,
  };
}

export type TodoPanelProps = {
  todos: Todo[];
  viewerId?: string | undefined;
  recordTodoEpoch?: number;
  members: Participant[];
  canManage: boolean;
  actions: TodoActions;
  onLocate: (todo: Todo) => void;
};

type Delivery = {
  agentId: string;
  clientMessageId: string;
  expectedAssigneeId: string | null;
};

type Submission = {
  draft?: TodoInput;
  delivery: Delivery;
  step: "save" | "handoff";
  error?: string;
};

// 清单随导航卸载，已提交的请求留在房间工作区。未提交的编辑仍只属于待办行。
export function useTodoHandoffs(
  { actions, canManage, todos, members, viewerId }: TodoPanelProps,
  room?: Pick<RoomData, "socketRef" | "roomEpochRef" | "activeRoomIdRef">,
) {
  const [pending, setPending] = useState(() => new Map<string, Submission>());
  const running = useRef(new Map<string, { id: string; send: Delivery; allowed: boolean }>());
  // 切房再回来也能用原标识确认，但别的房间或用户不能看到、重试这份草稿。
  const key = (todo: Todo) => JSON.stringify([todo.roomId, viewerId, todo.id]);
  function put(id: string, entry?: Submission) {
    setPending((current) => {
      const next = new Map(current);
      if (entry) next.set(id, entry);
      else next.delete(id);
      return next;
    });
  }

  // 保存开始后失去过资格，即使回执前已恢复，也等用户手动重试。
  useLayoutEffect(
    () => () => {
      for (const job of running.current.values()) job.allowed = false;
    },
    [actions, canManage, viewerId],
  );
  useLayoutEffect(() => {
    for (const job of running.current.values()) {
      const todo = todos.find((item) => item.id === job.id);
      if (
        !todo ||
        todo.completed ||
        todo.assigneeId !== job.send.expectedAssigneeId ||
        !members.some((member) => member.id === job.send.agentId && member.type === "agent")
      )
        job.allowed = false;
    }
  }, [todos, members]);

  async function submit(todo: Todo, agentId: string, draft?: TodoInput) {
    const id = key(todo);
    if (!canManage || todo.completed || running.current.has(id)) return;
    if (room && room.activeRoomIdRef.current !== todo.roomId) return;
    const previous = pending.get(id);
    const retry = previous?.step === "handoff";
    // 保存成功后的重试只确认原派发，不能写回旧字段，也不能覆盖后来改派的负责人。
    const send = retry
      ? previous.delivery
      : {
          agentId,
          clientMessageId: createClientMessageId(),
          expectedAssigneeId: todo.assigneeId,
        };
    const job = { id: todo.id, send, allowed: true };
    running.current.set(id, job);
    let step: Submission["step"] = draft && !retry ? "save" : "handoff";
    try {
      if (draft && step === "save") {
        const socket = room?.socketRef.current;
        const epoch = room?.roomEpochRef.current;
        put(id, { draft, delivery: send, step });
        await actions.update(todo.id, { title: draft.title, notes: draft.notes });
        step = "handoff";
        if (
          !job.allowed ||
          (room &&
            (room.roomEpochRef.current !== epoch ||
              room.socketRef.current !== socket ||
              socket?.readyState !== WebSocket.OPEN))
        ) {
          put(id, { draft, delivery: send, step, error: t("待办已保存，尚未派发。") });
          return;
        }
      }
      put(id, { draft, delivery: send, step });
      await actions.handoff(todo.id, send.agentId, send.clientMessageId, send.expectedAssigneeId);
      put(id);
    } catch (reason) {
      const detail = todoError(reason);
      if (step === "save") {
        put(id, { draft, delivery: send, step, error: detail });
        return;
      }
      const message =
        reason instanceof TypeError || reason instanceof DOMException
          ? t("派发结果未确认。")
          : t("派发失败。{0}", {
              0: detail === t("待办操作失败，请重试。") ? "" : detail,
            }).trim();
      put(id, {
        draft,
        delivery: send,
        step,
        error: draft ? t("待办已保存。{0}", { 0: message }) : message,
      });
    } finally {
      running.current.delete(id);
    }
  }
  return {
    get: (todo: Todo) => pending.get(key(todo)),
    submit,
    cancel: (todo: Todo) => put(key(todo)),
  };
}

export function TodoPanel({
  todos,
  viewerId,
  recordTodoEpoch,
  members,
  canManage,
  actions,
  onLocate,
  handoffs,
}: TodoPanelProps & { handoffs: ReturnType<typeof useTodoHandoffs> }) {
  const [filter, setFilter] = useState<"open" | "mine" | "done">("open");
  const [query, setQuery] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const focusedRow = useRef<HTMLElement | null>(null);
  const [forms, setForms] = useState(
    () => new Set(todos.filter(handoffs.get).map((todo) => todo.id)),
  );
  const [notice, setNotice] = useState<string>();
  const feedback = useRef<HTMLParagraphElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const [moving, setMoving] = useState(false);
  const open = todos
    .filter((todo) => !todo.completed)
    .sort(
      (first, second) =>
        (first.sortOrder ?? 0) - (second.sortOrder ?? 0) ||
        second.createdAt.localeCompare(first.createdAt),
    );
  const done = todos
    .filter((todo) => todo.completed)
    .sort((first, second) => (second.completedAt ?? "").localeCompare(first.completedAt ?? ""));
  const mine = open.filter((todo) => viewerId && todo.assigneeId === viewerId);
  const needle = query.trim().toLocaleLowerCase();
  const matches = (items: Todo[]) =>
    !needle
      ? items
      : items.filter((todo) =>
          [
            todo.title,
            todo.notes,
            todo.assigneeName,
            todo.creatorName,
            todo.sourceMessageSeq ? `#${todo.sourceMessageSeq}` : "",
          ].some((part) => part?.toLocaleLowerCase().includes(needle)),
        );
  const filters = [
    { id: "open", name: t("未完成"), items: matches(open), empty: t("没有未完成的待办") },
    { id: "mine", name: t("指派给我"), items: matches(mine), empty: t("没有指派给你的待办") },
    { id: "done", name: t("已完成"), items: matches(done), empty: t("还没有完成的待办") },
  ] as const;
  const current = filters.find(({ id }) => id === filter)!;
  // 推送可能先于保存回执到达。即使改名或改派后不再匹配，仍用同一个 key 保留表单。
  const retained = todos.filter((todo) => forms.has(todo.id) && !current.items.includes(todo));
  const rows = [...retained, ...current.items];
  // 推送也可能最后才到，此时焦点已还给操作按钮。仅当这一行消失且焦点丢失时补回搜索框。
  useLayoutEffect(() => {
    if (!focusedRow.current || focusedRow.current.isConnected) return;
    focusedRow.current = null;
    if (document.activeElement === document.body) search.current?.focus();
  });
  // 移动接口按完整清单的相邻位置交换，筛选时不跨过看不见的待办。
  const reorder = filter === "open" && !needle && !retained.length;
  useLayoutEffect(() => {
    setNotice(undefined);
    if (list.current) list.current.scrollTop = 0;
  }, [filter, needle]);
  useLayoutEffect(() => {
    feedback.current?.scrollIntoView?.({ block: "nearest" });
  }, [error, notice]);
  function showNewTodo() {
    setFilter("open");
    setQuery("");
    // 短面板由整页滚动，常规面板只有清单滚动。
    if (panel.current) panel.current.scrollTop = 0;
    if (list.current) list.current.scrollTop = 0;
  }
  // 在清单已打开时从聊天「记为待办」，也要能看到新加在最上面的那条。
  useLayoutEffect(() => {
    if (recordTodoEpoch) showNewTodo();
  }, [recordTodoEpoch]);
  function closeAdd() {
    setShowAdd(false);
    addButton.current?.focus({ preventScroll: true });
  }
  async function move(todo: Todo, direction: "up" | "down") {
    if (moving) return;
    setMoving(true);
    setError(undefined);
    try {
      await actions.move(todo.id, direction);
    } catch (reason) {
      setError(todoError(reason));
    } finally {
      setMoving(false);
    }
  }
  const item = (todo: Todo, index: number) => (
    <TodoItem
      key={todo.id}
      todo={todo}
      members={members}
      canManage={canManage}
      actions={actions}
      onLocate={onLocate}
      canMoveUp={reorder && index > 0}
      canMoveDown={reorder && index < open.length - 1}
      moving={moving}
      onMove={(direction) => void move(todo, direction)}
      handoffs={handoffs}
      outsideFilter={index < retained.length}
      onOpen={() => {
        setError(undefined);
        setNotice(undefined);
        setForms((current) => new Set(current).add(todo.id));
      }}
      onClose={(message) => {
        setForms((current) => {
          const next = new Set(current);
          next.delete(todo.id);
          return next;
        });
        setNotice(message);
      }}
    />
  );
  return (
    <section
      ref={panel}
      className="todos"
      aria-label={t("待办清单")}
      onFocus={(event) => {
        focusedRow.current = event.target.closest(".todo-item");
      }}
    >
      <div className="todo-tools">
        <ControlRow>
          <Input
            ref={search}
            type="search"
            aria-label={t("搜索待办")}
            placeholder={t("搜索标题、备注或成员")}
            prefix={<Icon name="search" size={15} />}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onClear={() => setQuery("")}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }}
          />
          {canManage && (
            <IconButton
              ref={addButton}
              label={showAdd ? t("收起添加待办") : t("添加待办")}
              variant="secondary"
              aria-expanded={showAdd}
              onClick={() => {
                setNotice(undefined);
                setError(undefined);
                setShowAdd(!showAdd);
              }}
            >
              <Icon name={showAdd ? "close" : "plus"} size={16} />
            </IconButton>
          )}
        </ControlRow>
        {canManage && showAdd && (
          <form
            className="todo-add"
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              closeAdd();
            }}
            onSubmit={async (event) => {
              event.preventDefault();
              if (!title.trim() || adding) return;
              setAdding(true);
              setError(undefined);
              try {
                await actions.add({
                  title: title.trim(),
                  notes: "",
                  assigneeId: null,
                  sourceMessageId: null,
                });
                setTitle("");
                showNewTodo();
                closeAdd();
              } catch (reason) {
                setError(todoError(reason));
              } finally {
                setAdding(false);
              }
            }}
          >
            <ControlRow>
              <Input
                autoFocus
                aria-label={t("待办标题")}
                placeholder={t("记下一件以后要做的事…")}
                value={title}
                maxLength={LIMITS.maxTodoTitleLength}
                onChange={(event) => setTitle(event.target.value)}
                disabled={adding}
              />
              <Tooltip content={!title.trim() ? t("请先输入待办标题") : undefined}>
                <Button type="submit" loading={adding} disabled={!title.trim()}>
                  {t("添加")}
                </Button>
              </Tooltip>
            </ControlRow>
          </form>
        )}
        {(error || notice) && (
          <p
            ref={feedback}
            role={error ? "alert" : "status"}
            className={error ? "todo-error" : "todo-hint"}
          >
            {error ?? notice}
          </p>
        )}
        {!canManage && <p className="todo-hint">{t("当前为只读模式")}</p>}
        <div className="todo-filters" role="group" aria-label={t("筛选待办")}>
          {filters.map(({ id, name, items }) => (
            <Pressable
              className="todo-filter"
              key={id}
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {name} <span className="progress-count">{items.length}</span>
            </Pressable>
          ))}
        </div>
      </div>
      <div className="todo-scroll" ref={list}>
        {rows.length ? (
          <ul className="todo-list">{rows.map(item)}</ul>
        ) : (
          <p className="todo-empty" role="status">
            {needle ? t("没有匹配的待办") : current.empty}
          </p>
        )}
      </div>
    </section>
  );
}

function TodoItem({
  todo,
  members,
  canManage,
  actions,
  onLocate,
  canMoveUp,
  canMoveDown,
  moving,
  onMove,
  outsideFilter,
  handoffs,
  onOpen,
  onClose,
}: {
  todo: Todo;
  members: Participant[];
  canManage: boolean;
  actions: TodoActions;
  onLocate: (todo: Todo) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  moving: boolean;
  onMove: (direction: "up" | "down") => void;
  outsideFilter: boolean;
  handoffs: ReturnType<typeof useTodoHandoffs>;
  onOpen: () => void;
  onClose: (message?: string) => void;
}) {
  const submitted = handoffs.get(todo);
  const [editing, setEditing] = useState(!!submitted?.draft);
  const [draft, setDraft] = useState<TodoInput>(submitted?.draft ?? todo);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState>();
  const [menuOpen, setMenuOpen] = useState(false);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [assigning, setAssigning] = useState(!!submitted && !submitted.draft);
  const [agentId, setAgentId] = useState(submitted?.delivery.agentId ?? "");
  const delivery = submitted?.step === "handoff";
  const [working, setWorking] = useState(false);
  const busy = working || (!!submitted && !submitted.error);
  // 下拉不套在 <label> 里（点标签文字会直接打开下拉）：用 role="group" + aria-labelledby 起名
  const fieldId = useId();
  const [localError, setError] = useState<string>();
  const error = submitted?.error ?? localError;
  const retry = useRef<HTMLButtonElement>(null);
  // 返回清单时先让父级完成筛选和滚动复位，再露出原待办的操作和反馈。
  useEffect(() => {
    if (!submitted) return;
    if (disclosure.current) disclosure.current.open = true;
    if (submitted.error && document.activeElement === document.body) retry.current?.focus();
    retry.current?.scrollIntoView?.({ block: "nearest" });
  }, [submitted]);
  async function run(action: () => Promise<void>, after?: () => void) {
    if (busy) return;
    setWorking(true);
    setError(undefined);
    try {
      await action();
      after?.();
    } catch (reason) {
      setError(todoError(reason));
    } finally {
      setWorking(false);
    }
  }
  const agents = members.filter((member) => member.type === "agent");
  // 打开「交给 Agent」时焦点直接放到选 Agent 的下拉上（原来原生 select 的 autoFocus）
  const handoffRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (assigning && !submitted)
      handoffRef.current?.querySelector<HTMLElement>(".select-trigger")?.focus();
  }, [assigning]);
  // 保存中按钮仍禁用，等请求结束、表单收起再回焦。
  const returnToMenu = useRef(false);
  useLayoutEffect(() => {
    if (busy || !returnToMenu.current) return;
    returnToMenu.current = false;
    if (
      document.activeElement === document.body ||
      disclosure.current?.contains(document.activeElement)
    )
      menuButtonRef.current?.focus();
  }, [editing, assigning, busy]);
  function closeForm(message?: string) {
    returnToMenu.current = true;
    setAssigning(false);
    setEditing(false);
    if (submitted) handoffs.cancel(todo);
    setError(undefined);
    onClose(message);
  }
  // 在请求结束前重新进入清单的行，也要在成功时退出编辑并回焦。
  const previous = useRef(submitted);
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = submitted;
    if (last && !last.error && !submitted) {
      const agent = agents.find((member) => member.id === last.delivery.agentId);
      closeForm(agent ? t("已派给 {0}", { 0: agent.username }) : undefined);
    }
  }, [submitted]);

  function submit() {
    if (!canManage || busy) return;
    if (agentId && !agents.some((member) => member.id === agentId)) return;
    if (delivery && todo.completed) return;
    if (agentId && !todo.completed) {
      setError(undefined);
      void handoffs.submit(todo, agentId, editing ? draft : undefined);
    } else if (editing) {
      if (submitted) handoffs.cancel(todo);
      void run(
        () =>
          actions.update(todo.id, {
            title: draft.title,
            notes: draft.notes,
            assigneeId: draft.assigneeId,
          }),
        () => closeForm(),
      );
    }
  }
  const locked = busy || delivery || !canManage;
  const unavailable = !canManage
    ? t("修改待办需要房主权限和在线连接")
    : (delivery || assigning) && todo.completed
      ? t("请先重新打开待办")
      : agentId && !agents.some((member) => member.id === agentId)
        ? t("所选 Agent 已离开房间")
        : undefined;
  const lockHint = !canManage
    ? unavailable
    : busy
      ? t("操作进行中")
      : delivery
        ? t("如需更换 Agent，请取消后重新选择")
        : undefined;
  const feedback = error ? (
    <p className="todo-error" role="alert">
      {error}
    </p>
  ) : busy && (editing || assigning) ? (
    <p className="todo-hint" role="status">
      {delivery ? (editing ? t("待办已保存，正在派发…") : t("正在派发…")) : t("正在保存…")}
    </p>
  ) : null;
  return (
    <li
      className={`todo-item${todo.completed ? " completed" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
          return;
        const details = disclosure.current;
        if (!details?.open) return;
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        if (editing || assigning) closeForm();
        else {
          details.open = false;
          details.querySelector("summary")?.focus();
        }
      }}
    >
      <Tooltip
        content={lockHint ?? (editing || assigning ? t("请先保存或取消当前操作") : undefined)}
      >
        <span className="todo-check">
          <Checkbox
            checked={todo.completed}
            disabled={!canManage || busy || editing || assigning}
            aria-label={t(todo.completed ? "重新打开待办：{0}" : "完成待办：{0}", {
              0: todo.title,
            })}
            onChange={(event) => {
              const completed = event.target.checked;
              void run(() => actions.update(todo.id, { completed }));
            }}
          />
        </span>
      </Tooltip>
      <Disclosure
        ref={disclosure}
        className="todo-details"
        summary={
          <Tooltip content={todo.title} overflowOnly>
            <span className="todo-title">{todo.title}</span>
          </Tooltip>
        }
      >
        <div className="todo-detail">
          {outsideFilter && <p className="todo-hint">{t("此项不在当前筛选结果内")}</p>}
          <div className="todo-meta">
            <span>{t("由 {0} 添加", { 0: todo.creatorName })}</span>
            <span>{t("负责人：{0}", { 0: todo.assigneeName ?? t("未指派") })}</span>
          </div>
          <div className="todo-actions">
            {todo.sourceMessageId && (
              <Button
                size="sm"
                variant="link"
                aria-label={t("查看来源消息 #{0}", { 0: todo.sourceMessageSeq ?? "" })}
                onClick={() => onLocate(todo)}
              >
                {t("来源 #{0}", { 0: todo.sourceMessageSeq ?? "" })}
              </Button>
            )}
            {canManage && (canMoveUp || canMoveDown) && renderOrderControls()}
            {canManage && !editing && !assigning && (
              <IconButton
                ref={menuButtonRef}
                size="sm"
                className="todo-menu-trigger"
                label={t("待办操作：{0}", { 0: todo.title })}
                aria-haspopup="menu"
                aria-expanded={menuOpen || confirmDelete}
                disabled={busy}
                onClick={(event) => {
                  if (confirmDelete) return setConfirmDelete(false);
                  if (menu) return setMenu(undefined);
                  setMenu({
                    ...anchoredMenuPoint(event.currentTarget),
                    onTriggerExpanded: setMenuOpen,
                    title: t("待办操作"),
                    items: [
                      ...(!todo.completed
                        ? [
                            {
                              label: t("交给 Agent"),
                              disabled: !agents.length,
                              ...(!agents.length ? { hint: t("没有可选的 Agent") } : {}),
                              onSelect: () => {
                                onOpen();
                                setError(undefined);
                                setAgentId("");
                                setAssigning(true);
                                setEditing(false);
                              },
                            },
                          ]
                        : []),
                      {
                        label: t("编辑待办"),
                        onSelect: () => {
                          onOpen();
                          setError(undefined);
                          setDraft(todo);
                          setAgentId("");
                          setEditing(true);
                          setAssigning(false);
                        },
                      },
                      "separator",
                      { label: t("删除"), onSelect: () => setConfirmDelete(true) },
                    ],
                  });
                }}
              >
                <Icon name="more" size={16} />
              </IconButton>
            )}
          </div>
          {todo.notes && !editing && !assigning && <p className="todo-notes">{todo.notes}</p>}
          {editing && (
            <form
              className="todo-edit"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <label>
                {t("待办标题")}
                <Input
                  autoFocus={!submitted}
                  readOnly={locked}
                  value={draft.title}
                  required
                  maxLength={LIMITS.maxTodoTitleLength}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
              </label>
              <label>
                {t("待办备注")}
                <TextArea
                  readOnly={locked}
                  value={draft.notes}
                  maxLength={LIMITS.maxTodoNoteLength}
                  rows={3}
                  onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
                />
              </label>
              <Tooltip content={lockHint}>
                <div className="todo-field" role="group" aria-labelledby={`${fieldId}-assignee`}>
                  <span id={`${fieldId}-assignee`}>{t("负责人")}</span>
                  <Select
                    aria-labelledby={`${fieldId}-assignee`}
                    disabled={locked}
                    value={draft.assigneeId ?? ""}
                    options={[
                      { value: "", label: t("未指派") },
                      ...members.map(memberOption),
                      // 负责人已经不在成员列表里（离开了房间）：照样列出名字，不显示成一串 id
                      ...(todo.assigneeId &&
                      !members.some((member) => member.id === todo.assigneeId)
                        ? [{ value: todo.assigneeId, label: todo.assigneeName ?? todo.assigneeId }]
                        : []),
                    ]}
                    onChange={(value) => {
                      setDraft({ ...draft, assigneeId: value || null });
                      setAgentId(agents.find((agent) => agent.id === value)?.id ?? "");
                    }}
                  />
                </div>
              </Tooltip>
              {!delivery && agentId && !todo.completed && (
                <p className="todo-hint">
                  {t("以你的名义发送一条 @ 消息；离线的 Agent 上线后接活。")}
                </p>
              )}
              {feedback}
              <div className="todo-actions">
                <Button size="sm" onClick={() => closeForm()} disabled={busy}>
                  {t("取消")}
                </Button>
                <Tooltip content={unavailable}>
                  <Button
                    ref={retry}
                    type="submit"
                    size="sm"
                    loading={busy}
                    disabled={!!unavailable}
                  >
                    {delivery && !busy
                      ? t("重试派发")
                      : agentId && !todo.completed
                        ? t("保存并派给 Agent")
                        : t("保存")}
                  </Button>
                </Tooltip>
              </div>
            </form>
          )}
          {assigning && (
            <form
              ref={handoffRef}
              className="todo-handoff"
              onSubmit={(event) => {
                event.preventDefault();
                if (agentId && !todo.completed) submit();
              }}
            >
              <Tooltip content={lockHint}>
                <div className="todo-field" role="group" aria-labelledby={`${fieldId}-agent`}>
                  <span id={`${fieldId}-agent`}>{t("选择 Agent")}</span>
                  <Select
                    aria-labelledby={`${fieldId}-agent`}
                    disabled={locked}
                    value={agentId}
                    placeholder={t("选择 Agent")}
                    options={agents.map(memberOption)}
                    onChange={setAgentId}
                  />
                </div>
              </Tooltip>
              {!delivery && (
                <p className="todo-hint">
                  {t("以你的名义发送一条 @ 消息；离线的 Agent 上线后接活。")}
                </p>
              )}
              {feedback}
              <div className="todo-actions">
                <Tooltip content={unavailable ?? (!agentId ? t("请先选择 Agent") : undefined)}>
                  <Button
                    ref={retry}
                    type="submit"
                    size="sm"
                    loading={busy}
                    disabled={!agentId || !!unavailable || todo.completed}
                  >
                    {delivery && !busy ? t("重试派发") : t("发送任务")}
                  </Button>
                </Tooltip>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => closeForm()}>
                  {t("取消")}
                </Button>
              </div>
            </form>
          )}
          {canManage && confirmDelete && (
            <ConfirmPopover
              anchorRef={menuButtonRef}
              ariaLabel={t("删除这条待办？")}
              title={t("删除这条待办？")}
              message={todo.title}
              confirmLabel={t("确认删除")}
              cancelLabel={t("取消")}
              danger
              busy={busy}
              onCancel={() => {
                if (busy) return;
                setConfirmDelete(false);
                // 点空白处时浏览器会在 pointerdown 后移走焦点。只补回落在页面上的焦点。
                requestAnimationFrame(() => {
                  if (document.activeElement === document.body)
                    menuButtonRef.current?.focus({ preventScroll: true });
                });
              }}
              onConfirm={() =>
                void run(
                  () => actions.remove(todo.id),
                  () => setConfirmDelete(false),
                )
              }
            />
          )}
          {canManage && menu && <ContextMenu menu={menu} onClose={() => setMenu(undefined)} />}
        </div>
      </Disclosure>
      {!editing && !assigning && feedback}
    </li>
  );

  function renderOrderControls() {
    return (
      <span className="todo-order">
        <IconButton
          size="sm"
          label={t("上移待办：{0}", { 0: todo.title })}
          tooltip={!canMoveUp ? t("已经是第一条") : undefined}
          disabled={!canMoveUp || busy || moving}
          onClick={() => onMove("up")}
        >
          <Icon name="arrow-up" size={12} />
        </IconButton>
        <IconButton
          size="sm"
          label={t("下移待办：{0}", { 0: todo.title })}
          tooltip={!canMoveDown ? t("已经是最后一条") : undefined}
          disabled={!canMoveDown || busy || moving}
          onClick={() => onMove("down")}
        >
          <Icon name="arrow-down" size={12} />
        </IconButton>
      </span>
    );
  }
}
