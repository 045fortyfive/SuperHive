import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { t } from "./i18n";
import { Check, Chevron, place, type Placement } from "./select";
import "./styles/select.css";

export type PickerOption = {
  /** 空串表示「全部」，不筛 */
  value: string;
  label: string;
  icon?: ReactNode;
  /** 选项右边的淡字标记，比如「当前」 */
  tag?: string;
};

/** 选项多于这个数时面板顶上加过滤框（和模型、主 Agent 下拉一致） */
export const PICKER_FILTER_THRESHOLD = 8;
const PANEL_MAX_HEIGHT = 360;

/** 只滚列表自己，把某一项滚进可见区；不连带滚动外面的弹窗 */
function reveal(list: HTMLElement | null, index: number) {
  const item = list?.querySelector<HTMLElement>(`[data-index="${index}"]`);
  if (!list || !item) return;
  if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
  else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight)
    list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
}

/**
 * 筛选条上的下拉：触发框是一枚小胶囊（选了值就高亮），点开是贴着它的面板，选项多时顶上有过滤框。
 * 键盘：触发框上 ↓ / ↑ 打开；打开后 ↑↓ 移动、Home / End 到首尾、Enter 选中、Esc 收起（不关外面的弹窗）、
 * Tab 收起回到触发框。面板挂在 body 上，键盘事件不再往外冒，免得外面弹窗的 ↑↓、Enter、Esc 跟着动。
 */
export function FilterPicker({
  value,
  options,
  onChange,
  "aria-label": ariaLabel,
  filterLabel,
  loading = false,
  onOpen,
}: {
  value: string;
  options: readonly PickerOption[];
  onChange: (value: string) => void;
  "aria-label": string;
  /** 过滤框的占位和读屏名称 */
  filterLabel: string;
  /** 选项还在加载：面板里写「加载中…」 */
  loading?: boolean;
  /** 每次打开时调用，比如按需加载选项 */
  onOpen?: () => void;
}) {
  const base = useId();
  const listId = `${base}-listbox`;
  const optionId = (index: number) => `${base}-option-${index}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [placement, setPlacement] = useState<Placement>();

  const filterable = options.length > PICKER_FILTER_THRESHOLD;
  const needle = query.trim().toLocaleLowerCase();
  const items =
    filterable && needle
      ? options.filter((option) => option.label.toLocaleLowerCase().includes(needle))
      : options;
  const selected = options.find((option) => option.value === value) ?? options[0];

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const show = () => {
    if (!triggerRef.current) return;
    setPlacement(place(triggerRef.current, 240, PANEL_MAX_HEIGHT));
    setQuery("");
    setActive(
      Math.max(
        0,
        options.findIndex((option) => option.value === value),
      ),
    );
    setOpen(true);
    onOpen?.();
  };
  const choose = (index: number) => {
    const item = items[index];
    if (!item) return;
    close(true);
    if (item.value !== value) onChange(item.value);
  };

  // 打开后焦点放进过滤框（没有过滤框就放在列表上）；不滚动外面的弹窗
  useLayoutEffect(() => {
    if (!open) return;
    (inputRef.current ?? listRef.current)?.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    if (open) reveal(listRef.current, active);
  }, [active, open]);

  // 选项晚到（加载完）或过滤后变少：高亮项落回范围内
  useEffect(() => {
    if (active >= items.length) setActive(Math.max(0, items.length - 1));
  }, [active, items.length]);

  // 点外面收起；窗口缩放、外层滚动时重新定位（列表自己滚动不算）
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || panelRef.current?.contains(target)))
        return;
      close(false);
      // 点的是能聚焦的地方（搜索框、别的按钮）就让它拿焦点；点在空白处焦点会随面板掉到 body 上，
      // 外面弹窗的 Esc、↑↓ 就不灵了，交还给触发框
      window.setTimeout(() => {
        const active = document.activeElement;
        if (!active || active === document.body) triggerRef.current?.focus({ preventScroll: true });
      });
    };
    const reposition = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      if (triggerRef.current) setPlacement(place(triggerRef.current, 240, PANEL_MAX_HEIGHT));
    };
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [close, open]);

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // 面板在 React 树里仍挂在外面弹窗下面：按键都在这里结束
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    const last = items.length - 1;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((current) => Math.min(last, current + 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        setActive((current) => Math.max(0, current - 1));
        return;
      case "Home":
      case "End":
        // 过滤框里 Home / End 照常移动光标
        if (event.target === inputRef.current) return;
        event.preventDefault();
        setActive(event.key === "Home" ? 0 : Math.max(0, last));
        return;
      case "Enter":
        event.preventDefault();
        choose(active);
        return;
      case "Escape":
      case "Tab":
        event.preventDefault();
        close(true);
        return;
    }
  };

  const activeId = open && items[active] ? optionId(active) : undefined;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`filter-picker${value ? " active" : ""}${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={t("{0}：{1}", { 0: ariaLabel, 1: selected?.label ?? "" })}
        onClick={() => (open ? close(true) : show())}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          // 外面弹窗的 ↑↓ 是在结果里移动：在触发框上按就是打开下拉
          event.preventDefault();
          event.stopPropagation();
          if (!open) show();
        }}
      >
        {selected?.icon && (
          <span className="filter-picker-icon" aria-hidden="true">
            {selected.icon}
          </span>
        )}
        <span className="filter-picker-value">{selected?.label}</span>
        <span className="select-chevron" aria-hidden="true">
          <Chevron />
        </span>
      </button>
      {open &&
        placement &&
        createPortal(
          <div
            ref={panelRef}
            className={`select-panel model-filter-panel filter-picker-panel${placement.above ? " above" : ""}`}
            style={{
              left: placement.left,
              width: placement.width,
              maxHeight: placement.maxHeight,
              ...(placement.above
                ? { bottom: window.innerHeight - placement.top }
                : { top: placement.top }),
            }}
            onKeyDown={onPanelKeyDown}
          >
            {filterable && (
              <input
                ref={inputRef}
                className="model-filter-input"
                type="text"
                role="combobox"
                aria-label={filterLabel}
                aria-autocomplete="list"
                aria-expanded="true"
                aria-controls={listId}
                {...(activeId ? { "aria-activedescendant": activeId } : {})}
                value={query}
                placeholder={filterLabel}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActive(0);
                }}
              />
            )}
            <ul
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={ariaLabel}
              className="model-filter-list"
              tabIndex={-1}
              {...(!filterable && activeId ? { "aria-activedescendant": activeId } : {})}
            >
              {items.map((item, index) => (
                <li
                  key={item.value}
                  id={optionId(index)}
                  data-index={index}
                  role="option"
                  aria-selected={item.value === value}
                  className={`select-option${index === active ? " active" : ""}`}
                  // 焦点留在过滤框（或列表）上
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => {
                    if (index !== active) setActive(index);
                  }}
                  onClick={() => choose(index)}
                >
                  {item.icon && <span className="select-icon">{item.icon}</span>}
                  <span className="select-option-text">
                    <span title={item.label}>{item.label}</span>
                  </span>
                  {item.tag && <span className="filter-picker-tag">{item.tag}</span>}
                  <span className="select-check">{item.value === value && <Check />}</span>
                </li>
              ))}
              {loading && (
                <li className="filter-picker-note" role="presentation">
                  {t("加载中…")}
                </li>
              )}
              {!loading && items.length === 0 && (
                <li className="filter-picker-note" role="presentation">
                  {t("没有匹配的")}
                </li>
              )}
            </ul>
          </div>,
          document.body,
        )}
    </>
  );
}
