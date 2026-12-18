import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { agentActivity, type AgentActivityRow } from "./agent-activity";
import {
  answerAwaits,
  awaitingAnswerLabel,
  awaitingAnswerTitle,
  type AnswerAwaits,
} from "./attention";
import { Icon } from "./app-icons";
import { AvatarGlyph } from "./avatar";
import { ContextMenu, type ContextMenuState } from "./context-menu";
import { t } from "./i18n";
import { useLiveCards } from "./live-cards";
import { formatMemberElapsed } from "./member-badge";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import type { useMessageJump } from "./use-message-timeline";

type Jump = Pick<
  ReturnType<typeof useMessageJump>,
  "jumpToMessage" | "jumpToProcess" | "locateAttention" | "flashOrigin"
>;

/** 等你回答、等你决定的：排最前，一直露在外面，不收进「+N」 */
const needsYou = (row: AgentActivityRow) => row.state === "waiting" || row.state === "decide";

/**
 * 一行里放得下几个胶囊：全放得下就全放；放不下时末尾留出「+N」的位置，前面能放几个放几个。
 * 留 1px 余量，免得差零点几像素时每个胶囊都被挤出省略号
 */
export function fitChips(
  widths: readonly number[],
  available: number,
  moreWidth: number,
  gap: number,
): number {
  const room = available - 1;
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * (widths.length - 1);
  if (total <= room) return widths.length;
  let used = 0;
  let count = 0;
  for (const width of widths) {
    const next = used + (count ? gap : 0) + width;
    if (next + gap + moreWidth > room) break;
    used = next;
    count += 1;
  }
  return count;
}

/** 名字最少留这么宽（三四个字母加省略号）：等你处理的一行放不下时先压名字，压到这里还放不下才换行 */
export const MIN_NAME_WIDTH = 28;

/**
 * 露几个、要不要换行。widths 是每个胶囊原本的宽度，mins 是名字压到最窄时的宽度；
 * 等你处理的（前 pinned 个）一律露出来，一个都放不下时也留第一个。
 * 露出来的原样放不下（只会是等你处理的太多、或窄到一个都放不下）时先压名字，压到最窄还放不下才换行。
 * 还没排版（宽度是 0，例如藏起来的时候）就全露出来
 */
export function layoutChips({
  widths,
  mins,
  available,
  moreWidth,
  gap,
  pinned,
}: {
  widths: readonly number[];
  mins: readonly number[];
  available: number;
  moreWidth: number;
  gap: number;
  pinned: number;
}): { visible: number; wrap: boolean } {
  const count = widths.length;
  if (available <= 0) return { visible: count, wrap: false };
  const visible = Math.min(count, Math.max(fitChips(widths, available, moreWidth, gap), pinned, 1));
  const tightest =
    mins.slice(0, visible).reduce((sum, width) => sum + width, 0) +
    gap * (visible - 1) +
    (visible < count ? gap + moreWidth : 0);
  return { visible, wrap: tightest > available - 1 };
}

function ChipBody({ row, awaits }: { row: AgentActivityRow; awaits?: AnswerAwaits | undefined }) {
  const name = row.participant.username;
  return (
    <>
      {row.state === "waiting" ? (
        <Icon name="arrow-up" size={14} />
      ) : (
        <span className="mention-avatar agent" aria-hidden="true">
          <AvatarGlyph
            type="agent"
            name={name}
            provider={row.participant.provider}
            avatar={row.participant.avatar}
          />
        </span>
      )}
      <strong>{name}</strong>
      {row.state === "waiting" && (
        <span className="typing-agent-state">{awaitingAnswerLabel(awaits)}</span>
      )}
      {row.state === "decide" && <span className="typing-agent-state">{t("等你决定")}</span>}
    </>
  );
}

/** 只观察正在显示的任务卡和提问。窗口之外或还没载入的始终保留跳转入口。 */
function useVisibleActivity(root: HTMLElement | null | undefined) {
  const [visible, setVisible] = useState<ReadonlySet<string>>(() => new Set());
  const targets = useRef(new Map<Element, string>());
  const observer = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    setVisible((previous) => (previous.size ? new Set() : previous));
    if (!root || typeof IntersectionObserver === "undefined") return;
    const current = new IntersectionObserver(
      (entries) => {
        setVisible((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const id = targets.current.get(entry.target);
            if (!id) continue;
            if (entry.isIntersecting) next.add(id);
            else next.delete(id);
          }
          return previous.size === next.size && [...previous].every((id) => next.has(id))
            ? previous
            : next;
        });
      },
      { root },
    );
    observer.current = current;
    return () => {
      current.disconnect();
      observer.current = null;
      targets.current.clear();
    };
  }, [root]);

  // 渲染窗口、房间或任务状态变化后，节点可能被替换（包括同一个调用切换到提问）。
  useEffect(() => {
    const current = observer.current;
    if (!current || !root) return;
    const next = new Map<Element, string>();
    for (const node of (root.shadowRoot ?? root).querySelectorAll<HTMLElement>(
      "[data-activity-id]",
    )) {
      next.set(node, node.dataset.activityId!);
    }
    const removed = new Set<string>();
    for (const [node, id] of targets.current) {
      if (next.get(node) === id) continue;
      current.unobserve(node);
      removed.add(id);
    }
    for (const [node, id] of next) {
      if (targets.current.get(node) !== id) current.observe(node);
    }
    targets.current = next;
    if (removed.size)
      setVisible((previous) => new Set([...previous].filter((id) => !removed.has(id))));
  });
  return visible;
}

/** 输入框上方只提示屏幕外的任务。看得到的问题直接在原处回答。 */
export function RunningChips({
  messageList,
  participants,
  invocations,
  messages,
  roomId,
  username,
  isOwner,
  jump,
}: {
  messageList?: HTMLElement | null;
  participants: readonly Participant[];
  invocations: ReadonlyMap<string, Invocation>;
  messages: readonly ChatMessage[];
  roomId: string;
  username: string;
  isOwner: boolean;
  jump: Jump;
}) {
  const { processCardOf, cardHostOf } = useLiveCards(invocations, messages, roomId);
  const watching =
    processCardOf.size > 0 ||
    [...invocations.values()].some(
      (item) => item.roomId === roomId && item.status === "waiting_human",
    );
  const visibleIds = useVisibleActivity(watching ? messageList : null);
  const rows = useMemo(
    () =>
      agentActivity(participants, invocations.values(), roomId, {
        decide: isOwner,
        visible: (item) =>
          item.status !== "queued" && visibleIds.has(processCardOf.get(item.id) ?? item.id),
      }),
    [participants, invocations, roomId, isOwner, visibleIds, processCardOf],
  );
  const working = rows.some((row) => !needsYou(row));
  const pinned = rows.filter(needsYou).length;

  const rowRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ visible: number; wrap: boolean }>();
  const measureRef = useRef(() => {});
  measureRef.current = () => {
    const row = rowRef.current;
    const ruler = rulerRef.current;
    if (!row || !ruler) return;
    const width = (element: Element | null) => element?.getBoundingClientRect().width ?? 0;
    const label = row.querySelector(":scope > .typing-label");
    const rowGap = parseFloat(getComputedStyle(row).columnGap) || 0;
    const chips = [...ruler.querySelectorAll(":scope > .typing-agent")];
    const widths = chips.map(width);
    const next = layoutChips({
      widths,
      mins: chips.map((chip, index) => {
        const name = width(chip.querySelector("strong"));
        return widths[index]! - name + Math.min(name, MIN_NAME_WIDTH);
      }),
      available: row.clientWidth - (label ? width(label) + rowGap : 0),
      moreWidth: width(ruler.querySelector(":scope > .typing-more")),
      gap: parseFloat(getComputedStyle(ruler).columnGap) || 0,
      pinned,
    });
    setLayout((current) =>
      current?.visible === next.visible && current.wrap === next.wrap ? current : next,
    );
  };
  // 换了人、换了状态：画出来之前就量好，不先闪一下挤成一团的样子
  useLayoutEffect(() => measureRef.current(), [rows, working]);
  const shown = rows.length > 0;
  // 这一行变宽变窄（窗口、侧栏、终端面板）：跟着重新量。量宽度那排是 0×0 的，观察它不会触发，不挂
  useEffect(() => {
    if (!shown || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureRef.current());
    if (rowRef.current) observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [shown]);

  // 量出来之前（第一次画、换了人）先全露；等你处理的一律露在外面
  const visible = Math.min(rows.length, Math.max(layout?.visible ?? rows.length, pinned, 1));
  const rest = useMemo(() => rows.slice(visible), [rows, visible]);

  const [menuAt, setMenuAt] = useState<{ x: number; y: number; anchor?: HTMLElement }>();
  const menuWasOpen = useRef(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const restCount = rest.length;
  useEffect(() => {
    if (!restCount) setMenuAt(undefined);
  }, [restCount]);

  /** 点胶囊：等你回答跳到提问，等你决定跳到触发消息下带「继续」的状态条，在跑的跳到过程卡；没载入的都会先补拉 */
  const open = (row: AgentActivityRow) => {
    const invocation = row.invocation;
    if (!invocation) return;
    if (needsYou(row)) {
      jump.locateAttention(invocation);
      jump.flashOrigin({ invocationIds: [invocation.id] });
      return;
    }
    const card = processCardOf.get(invocation.id);
    if (card && jump.jumpToProcess(card, { invocationIds: [invocation.id] })) return;
    // 卡片还没挂上（触发消息在渲染窗口外或还没载入）：先跳到它挂的那条消息，卡片跟着闪
    const host = (card && cardHostOf.get(card)) ?? invocation.messageId;
    jump.flashOrigin({ invocationIds: [card ?? invocation.id, invocation.id] });
    if (messages.some((message) => message.id === host && !message.deletedAt))
      jump.jumpToMessage(host);
    else jump.locateAttention(invocation);
  };

  const openRef = useRef(open);
  openRef.current = open;

  const hintOf = (row: AgentActivityRow, awaits: AnswerAwaits | undefined) => {
    const name = row.participant.username;
    const invocation = row.invocation;
    if (!invocation) return name;
    if (row.state === "waiting")
      return t("{0}，点击跳到它的提问", { 0: awaitingAnswerTitle(name, awaits) });
    if (row.state === "decide") return t("{0} 的任务等你决定，点击跳过去", { 0: name });
    return processCardOf.get(invocation.id)
      ? t("{0}，点击跳到它的执行过程", { 0: name })
      : t("{0}，点击跳到它正在处理的消息", { 0: name });
  };
  const awaitsOf = (row: AgentActivityRow) =>
    row.state === "waiting" && row.invocation
      ? answerAwaits(row.invocation, { username, isOwner })
      : undefined;

  const moreLabel = t("还有 {0} 个 Agent", { 0: restCount });
  const menu = useMemo<ContextMenuState | undefined>(
    () =>
      menuAt && restCount
        ? {
            ...menuAt,
            above: true,
            title: moreLabel,
            items: rest.map((row) => ({
              label: row.participant.username,
              // 收进来的都是在干活的：在跑的写跑了多久（和成员栏同一个说法），排队、停止中、正在思考的写状态
              hint:
                row.state === "running" && row.invocation
                  ? formatMemberElapsed(
                      Date.now() - Date.parse(row.invocation.startedAt ?? row.invocation.createdAt),
                    )
                  : row.label,
              disabled: !row.invocation,
              onSelect: () => openRef.current(row),
            })),
          }
        : undefined,
    [menuAt, restCount, rest, moreLabel],
  );

  if (!rows.length) return null;
  return (
    <div ref={rowRef} className="typing" role="status" aria-live="polite">
      {/* 量宽度用：每个胶囊和「+N」按原样排一遍，看一行放得下几个；看不见、点不到、读屏也不读 */}
      <div ref={rulerRef} className="typing-measure" aria-hidden="true" inert>
        {rows.map((row) => (
          <span key={row.participant.id} className={`typing-agent ${row.state}`}>
            <ChipBody row={row} awaits={awaitsOf(row)} />
          </span>
        ))}
        <span className="typing-more">+{rows.length}</span>
      </div>
      {/* 等你处理的多到名字压到最窄也放不下（很少见）才换行，宁可多占一行也不藏起来 */}
      <ul className={`typing-agents${layout?.wrap ? " wrap" : ""}`}>
        {rows.slice(0, visible).map((row) => {
          const awaits = awaitsOf(row);
          return (
            <li key={row.participant.id}>
              <Tooltip content={hintOf(row, awaits)}>
                <Pressable
                  className={`typing-agent ${row.state}`}
                  disabled={!row.invocation}
                  onClick={() => open(row)}
                >
                  <ChipBody row={row} awaits={awaits} />
                </Pressable>
              </Tooltip>
            </li>
          );
        })}
        {restCount > 0 && (
          <li>
            <Tooltip content={menu ? undefined : moreLabel}>
              <Pressable
                ref={moreRef}
                className="typing-more"
                aria-label={moreLabel}
                aria-haspopup="menu"
                aria-expanded={Boolean(menu)}
                onPointerDown={() => {
                  menuWasOpen.current = Boolean(menu);
                }}
                onClick={(event) => {
                  // 菜单开着时按下按钮：pointerdown 在外面先把菜单关了，这一下只是关，不再打开
                  if (menuWasOpen.current || menu) {
                    menuWasOpen.current = false;
                    setMenuAt(undefined);
                    return;
                  }
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenuAt({ x: rect.left, y: rect.top - 4, anchor: event.currentTarget });
                }}
              >
                +{restCount}
              </Pressable>
            </Tooltip>
          </li>
        )}
      </ul>
      {/* 详细进展看触发消息下面的过程卡，这里只说谁在干活 */}
      {working && (
        <span className="typing-label">
          <span className="typing-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          {/* 窄屏只留跳动的点，字给读屏 */}
          <span className="typing-label-text">{t("正在处理")}</span>
        </span>
      )}
      {menu && (
        <ContextMenu
          menu={menu}
          onClose={() => {
            setMenuAt(undefined);
            // 键盘关掉菜单（Esc、选了一项）焦点回到「+N」；点别处关的由那次点击决定焦点
            if (!document.activeElement || document.activeElement === document.body) {
              moreRef.current?.focus();
            }
          }}
        />
      )}
    </div>
  );
}
