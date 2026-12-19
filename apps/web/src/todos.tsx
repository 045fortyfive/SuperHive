import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { LIMITS, type Todo, type TodoInput, type Participant } from "@superhive/protocol";
import { Button, IconButton } from "./button";
import { Pressable } from "./pressable";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import type { todoApi } from "./todo-api";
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

export function TodoPanel({
  todos,
  viewerId,
  recordTodoEpoch,
  members,
  canManage,
  actions,
  onLocate,
}: {
  todos: Todo[];
  viewerId?: string | undefined;
  recordTodoEpoch?: number;
  members: Participant[];
  canManage: boolean;
  actions: TodoActions;
  onLocate: (todo: Todo) => void;
}) {
  const [filter, setFilter] = useState<"open" | "mine" | "done">("open");
  const [query, setQuery] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const list = useRef<HTMLDivElement>(null);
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
  // 移动接口按完整清单的相邻位置交换，筛选时不跨过看不见的待办。
  const reorder = filter === "open" && !needle;
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [filter, needle]);
  // 在清单已打开时从聊天「记为待办」，也要能看到新加在最上面的那条。
  useLayoutEffect(() => {
    if (!recordTodoEpoch) return;
    setFilter("open");
    setQuery("");
    if (list.current) list.current.scrollTop = 0;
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
    />
  );
  return (
    <section className="todos" aria-label={t("待办清单")}>
      <div className="todo-tools">
        <ControlRow>
          <Input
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
              onClick={() => setShowAdd(!showAdd)}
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
                setFilter("open");
                setQuery("");
                if (list.current) list.current.scrollTop = 0;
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
      {error && (
        <p role="alert" className="todo-error">
          {error}
        </p>
      )}
      <div className="todo-scroll" ref={list}>
        {current.items.length ? (
          <ul className="todo-list">{current.items.map(item)}</ul>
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
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<TodoInput>(todo);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState>();
  const [menuOpen, setMenuOpen] = useState(false);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [assigning, setAssigning] = useState(false);
  const [agentId, setAgentId] = useState("");
  const [handoffId, setHandoffId] = useState(createClientMessageId);
  const [editAgentId, setEditAgentId] = useState<string>();
  const [busy, setBusy] = useState(false);
  // 下拉不套在 <label> 里（点标签文字会直接打开下拉）：用 role="group" + aria-labelledby 起名
  const fieldId = useId();
  const [error, setError] = useState<string>();
  async function run(action: () => Promise<void>, after?: () => void) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await action();
      after?.();
    } catch (reason) {
      setError(todoError(reason));
    } finally {
      setBusy(false);
    }
  }
  const agents = members.filter((member) => member.type === "agent");
  // 打开「交给 Agent」时焦点直接放到选 Agent 的下拉上（原来原生 select 的 autoFocus）
  const handoffRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (assigning) handoffRef.current?.querySelector<HTMLElement>(".select-trigger")?.focus();
  }, [assigning]);
  // 保存中按钮仍禁用，等请求结束、表单收起再回焦。
  const returnToMenu = useRef(false);
  useLayoutEffect(() => {
    if (busy || !returnToMenu.current) return;
    returnToMenu.current = false;
    menuButtonRef.current?.focus();
  }, [editing, assigning, busy]);
  function closeForm() {
    returnToMenu.current = true;
    setAssigning(false);
    setEditing(false);
  }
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
        if (editing || assigning) closeForm();
        else {
          details.open = false;
          details.querySelector("summary")?.focus();
        }
      }}
    >
      <Tooltip content={!canManage ? t("修改待办需要房主权限和在线连接") : undefined}>
        <span className="todo-check">
          <Checkbox
            checked={todo.completed}
            disabled={!canManage || busy}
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
            {canManage && (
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
                                setAssigning(true);
                                setEditing(false);
                              },
                            },
                          ]
                        : []),
                      {
                        label: t("编辑待办"),
                        onSelect: () => {
                          setDraft(todo);
                          setEditAgentId(undefined);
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
          {canManage && editing && (
            <form
              className="todo-edit"
              onSubmit={(event) => {
                event.preventDefault();
                void run(
                  async () => {
                    await actions.update(todo.id, {
                      title: draft.title,
                      notes: draft.notes,
                      assigneeId:
                        editAgentId && !todo.completed ? todo.assigneeId : draft.assigneeId,
                    });
                    if (editAgentId && !todo.completed)
                      await actions.handoff(todo.id, editAgentId, handoffId);
                  },
                  () => {
                    closeForm();
                    setEditAgentId(undefined);
                    setHandoffId(createClientMessageId());
                  },
                );
              }}
            >
              <label>
                {t("待办标题")}
                <Input
                  autoFocus
                  value={draft.title}
                  required
                  maxLength={LIMITS.maxTodoTitleLength}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
              </label>
              <label>
                {t("待办备注")}
                <TextArea
                  value={draft.notes}
                  maxLength={LIMITS.maxTodoNoteLength}
                  rows={3}
                  onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
                />
              </label>
              <div className="todo-field" role="group" aria-labelledby={`${fieldId}-assignee`}>
                <span id={`${fieldId}-assignee`}>{t("负责人")}</span>
                <Select
                  aria-labelledby={`${fieldId}-assignee`}
                  value={draft.assigneeId ?? ""}
                  options={[
                    { value: "", label: t("未指派") },
                    ...members.map(memberOption),
                    // 负责人已经不在成员列表里（离开了房间）：照样列出名字，不显示成一串 id
                    ...(todo.assigneeId && !members.some((member) => member.id === todo.assigneeId)
                      ? [{ value: todo.assigneeId, label: todo.assigneeName ?? todo.assigneeId }]
                      : []),
                  ]}
                  onChange={(value) => {
                    setDraft({ ...draft, assigneeId: value || null });
                    setEditAgentId(agents.find((agent) => agent.id === value)?.id);
                    setHandoffId(createClientMessageId());
                  }}
                />
              </div>
              {editAgentId && !todo.completed && (
                <p className="todo-hint">
                  {t("以你的名义发送一条 @ 消息；离线的 Agent 上线后接活。")}
                </p>
              )}
              <div className="todo-actions">
                <Button size="sm" onClick={closeForm} disabled={busy}>
                  {t("取消")}
                </Button>
                <Button type="submit" size="sm" loading={busy}>
                  {editAgentId && !todo.completed ? t("保存并派给 Agent") : t("保存")}
                </Button>
              </div>
            </form>
          )}
          {canManage && !todo.completed && assigning && (
            <form
              ref={handoffRef}
              className="todo-handoff"
              onSubmit={(event) => {
                event.preventDefault();
                if (agentId)
                  void run(
                    () => actions.handoff(todo.id, agentId, handoffId),
                    () => {
                      closeForm();
                      setHandoffId(createClientMessageId());
                    },
                  );
              }}
            >
              <div className="todo-field" role="group" aria-labelledby={`${fieldId}-agent`}>
                <span id={`${fieldId}-agent`}>{t("选择 Agent")}</span>
                <Select
                  aria-labelledby={`${fieldId}-agent`}
                  value={agentId}
                  placeholder={t("选择 Agent")}
                  options={agents.map(memberOption)}
                  onChange={(value) => {
                    setAgentId(value);
                    setHandoffId(createClientMessageId());
                  }}
                />
              </div>
              <p className="todo-hint">
                {t("以你的名义发送一条 @ 消息；离线的 Agent 上线后接活。")}
              </p>
              <div className="todo-actions">
                <Tooltip content={!agentId ? t("请先选择 Agent") : undefined}>
                  <Button type="submit" size="sm" loading={busy} disabled={!agentId}>
                    {t("发送任务")}
                  </Button>
                </Tooltip>
                <Button size="sm" variant="ghost" disabled={busy} onClick={closeForm}>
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
      {error && (
        <p className="todo-error" role="alert">
          {error}
        </p>
      )}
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
