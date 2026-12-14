import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  AGENT_AVATARS,
  autoAgentAvatar,
  modelVendor,
  type AgentAvatar,
  type LocalAgent,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { AvatarGlyph } from "./avatar";
import { ProviderLogo } from "./provider-logos";
import { useAutoSave, type AutoSaveState } from "./auto-save";
import { Tooltip } from "./tooltip";
import { useModelCatalog } from "./model-catalog";
import { Pressable } from "./pressable";

/** 头像格子下面的名字：产品名不翻译，中文厂商名按界面语言 */
export const agentAvatarLabels: Record<AgentAvatar, string> = localized(() => ({
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot",
  gemini: "Gemini",
  agy: "Antigravity",
  opencode: "OpenCode",
  omp: "omp",
  openclaw: "OpenClaw",
  qoder: "Qoder",
  codebuddy: "CodeBuddy",
  kiro: "Kiro",
  bee: "Bee",
  picli: "pi",
  anthropic: "Claude",
  openai: "OpenAI",
  kimi: "Kimi",
  zhipu: t("智谱"),
  deepseek: "DeepSeek",
  qwen: t("千问"),
  grok: "Grok",
  minimax: "MiniMax",
  mimo: "MiMo",
}));

export interface AgentAvatarPickerProps {
  agent: Pick<LocalAgent, "id" | "name" | "provider" | "avatar">;
  /** 设置里正在选的模型（还没保存的也算，和下面模型区块一致） */
  model: string;
  /** 这个房间上一轮实际用的模型 */
  lastModelId?: string | undefined;
  /** 运行时模型列表里的默认模型（没设模型、没跑过时成员列表显示的也是它） */
  defaultModelId?: string | undefined;
  disabled: boolean;
  onSave: (avatar: AgentAvatar | null) => Promise<Pick<LocalAgent, "avatar">>;
  /** 保存状态交给所在区块那行说明显示（浮层选完就关了，没地方放） */
  onSaveState?: ((state: AutoSaveState) => void) | undefined;
}

/**
 * Agent 设置里名字左边的头像按钮：显示现在的头像，点开一个网格浮层任选（自动或某个内置图标），
 * 选了就存、浮层随即关掉，所有人立即看到。
 * 「自动」按设的模型（没设看最近实际用的，再没有看运行时默认的）认厂商，
 * 按名字认不出再看 models.dev 资料库，还认不出用运行时的。
 */
export function AgentAvatarPicker({
  agent,
  model,
  lastModelId,
  defaultModelId,
  disabled,
  onSave,
  onSaveState,
}: AgentAvatarPickerProps) {
  const [value, setValue] = useState<AgentAvatar | null>(agent.avatar);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirmed = useRef<AgentAvatar | null>(agent.avatar);
  const save = useAutoSave((ok) => {
    if (!ok) setValue(confirmed.current);
  });
  const reportState = useRef(onSaveState);
  reportState.current = onSaveState;
  useEffect(() => reportState.current?.(save.state), [save.state]);

  // 和服务端一样：按模型名认不出时再查 models.dev 资料库的厂商
  const current = model.trim() || lastModelId || defaultModelId;
  const unknown = current && !modelVendor(current) ? current : undefined;
  const catalogVendor = useModelCatalog([unknown]).get(unknown ?? "")?.vendor;
  const automatic = autoAgentAvatar(current, agent.provider, catalogVendor);
  const runtimeLabel = agentAvatarLabels[agent.provider as AgentAvatar] ?? agent.provider;
  const autoHint = automatic
    ? t("按模型认厂商，现在认出的是 {0}", { 0: agentAvatarLabels[automatic] })
    : t("按模型认厂商，现在认不出，用运行时 {0} 的图标", { 0: runtimeLabel });

  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function choose(next: AgentAvatar | null) {
    close(true);
    if (disabled) return;
    setValue(next);
    save.save(async () => {
      if (next === confirmed.current) return false;
      confirmed.current = (await onSave(next)).avatar;
    });
  }

  return (
    <>
      <Tooltip content={t("更换头像")}>
        <Pressable
          ref={triggerRef}
          className="agent-avatar-trigger"
          aria-label={t("更换头像")}
          aria-haspopup="listbox"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen(!open)}
        >
          <span className="avatar agent" aria-hidden="true">
            <AvatarGlyph
              type="agent"
              name={agent.name}
              provider={agent.provider}
              avatar={value ?? automatic}
            />
          </span>
        </Pressable>
      </Tooltip>
      {open && (
        <AvatarGridPopover
          anchorRef={triggerRef}
          value={value}
          autoGlyph={
            <AvatarGlyph
              type="agent"
              name={agent.name}
              provider={agent.provider}
              avatar={automatic}
            />
          }
          autoHint={autoHint}
          onPick={choose}
          onClose={close}
        />
      )}
    </>
  );
}

const OPTIONS: Array<AgentAvatar | null> = [null, ...AGENT_AVATARS];
const GAP = 6;
const EDGE = 8;
const WIDTH = 452;

type Position = { left: number; top: number; width: number; maxHeight: number };

/**
 * 默认在按钮下方、左边对齐；下方放不下且上方更宽裕时翻到上方。
 * 左右、上下都收在所在弹窗和窗口里（各留 8px），所以不会撑出弹窗；放不下全部格子时浮层自己滚动。
 */
export function avatarPopoverPosition(
  anchor: { left: number; top: number; bottom: number },
  bounds: { left: number; top: number; right: number; bottom: number },
  height: number,
): Position {
  const width = Math.max(0, Math.min(WIDTH, bounds.right - bounds.left - EDGE * 2));
  const left = Math.max(bounds.left + EDGE, Math.min(anchor.left, bounds.right - EDGE - width));
  const below = bounds.bottom - EDGE - anchor.bottom - GAP;
  const above = anchor.top - GAP - bounds.top - EDGE;
  const downward = below >= height || below >= above;
  const maxHeight = Math.max(0, downward ? below : above);
  const shown = Math.min(height, maxHeight);
  return {
    left,
    top: downward ? anchor.bottom + GAP : anchor.top - GAP - shown,
    width,
    maxHeight,
  };
}

function popoverBounds(anchor: HTMLElement) {
  const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const dialog = anchor.closest('[role="dialog"]')?.getBoundingClientRect();
  if (!dialog || dialog.width === 0) return viewport;
  return {
    left: Math.max(viewport.left, dialog.left),
    top: Math.max(viewport.top, dialog.top),
    right: Math.min(viewport.right, dialog.right),
    bottom: Math.min(viewport.bottom, dialog.bottom),
  };
}

/** 一行放几格：按格子实际排出来的位置数第一行（网格随浮层宽度自动换行） */
function columnCount(cells: HTMLElement[]): number {
  const top = cells[0]?.offsetTop;
  const sameRow = cells.findIndex((cell) => cell.offsetTop !== top);
  return sameRow === -1 ? cells.length : sameRow;
}

function AvatarGridPopover({
  anchorRef,
  value,
  autoGlyph,
  autoHint,
  onPick,
  onClose,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  value: AgentAvatar | null;
  autoGlyph: ReactNode;
  autoHint: string;
  onPick: (next: AgentAvatar | null) => void;
  /** refocus：Esc、Tab 收起时把焦点还给头像按钮；点外面收起时焦点留在点到的地方 */
  onClose: (refocus: boolean) => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<Position>();
  const [active, setActive] = useState(() => Math.max(0, OPTIONS.indexOf(value)));
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // 先按实际高度算好位置再显示，避免先出现在错误位置再跳过去；滚动、缩放时跟着按钮走
  useLayoutEffect(() => {
    const update = () => {
      const anchor = anchorRef.current;
      const popover = popoverRef.current;
      if (!anchor || !popover) return;
      setPosition(
        avatarPopoverPosition(
          anchor.getBoundingClientRect(),
          popoverBounds(anchor),
          popover.scrollHeight,
        ),
      );
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchorRef]);

  // 打开时焦点落在选中的那格
  useEffect(() => {
    cells()[active]?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      // 点按钮本身交给按钮的 onClick 去开关，不在这里先关掉再被它打开
      if (target && (popoverRef.current?.contains(target) || anchorRef.current?.contains(target))) {
        return;
      }
      closeRef.current(false);
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [anchorRef]);

  function cells(): HTMLElement[] {
    return Array.from(popoverRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      // 只收起浮层，不连带关掉整个设置弹窗
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      onClose(true);
      return;
    }
    const list = cells();
    const from = Math.max(0, list.indexOf(document.activeElement as HTMLElement));
    const columns = columnCount(list);
    const last = list.length - 1;
    const next =
      event.key === "ArrowRight"
        ? Math.min(last, from + 1)
        : event.key === "ArrowLeft"
          ? Math.max(0, from - 1)
          : event.key === "ArrowDown"
            ? from + columns <= last
              ? from + columns
              : from
            : event.key === "ArrowUp"
              ? from - columns >= 0
                ? from - columns
                : from
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? last
                  : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setActive(next);
    list[next]?.focus({ preventScroll: false });
  }

  const portalTarget =
    (anchorRef.current?.closest("dialog[open]") as HTMLElement | null) ?? document.body;

  return createPortal(
    <div
      ref={popoverRef}
      className="agent-avatar-popover"
      role="listbox"
      aria-label={t("头像")}
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        width: position?.width,
        maxHeight: position?.maxHeight,
        visibility: position ? "visible" : "hidden",
      }}
      onKeyDown={onKeyDown}
    >
      {OPTIONS.map((option, index) => {
        const selected = option === value;
        const label = option ? agentAvatarLabels[option] : t("自动");
        const cell = (
          <Pressable
            role="option"
            aria-selected={selected}
            tabIndex={index === active ? 0 : -1}
            className={`agent-avatar-option${selected ? " selected" : ""}${option ? "" : " auto"}`}
            onClick={() => onPick(option)}
            onFocus={() => setActive(index)}
          >
            <span className="avatar agent" aria-hidden="true">
              {option ? <ProviderLogo provider={option} /> : autoGlyph}
            </span>
            <span className="agent-avatar-label">{label}</span>
            {selected && (
              <svg className="agent-avatar-check" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 8.5 6.8 11 12 5.5" />
              </svg>
            )}
          </Pressable>
        );
        // 图标格子下面已经写着名字，只有「自动」需要说明现在认出的是哪家
        return option ? (
          <Fragment key={option}>{cell}</Fragment>
        ) : (
          <Tooltip key="auto" content={autoHint}>
            {cell}
          </Tooltip>
        );
      })}
    </div>,
    portalTarget,
  );
}
