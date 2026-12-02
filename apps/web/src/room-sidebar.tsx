import { t } from "./i18n";
import { PanelResizer, type ResizablePanel } from "./panel-resizer";
import { HiveLogo, Icon, ThemeSwitcher } from "./app-icons";
import { AttentionRoomGroup, type useAttention } from "./attention-alerts";
import {
  storedThemeKey,
  storedUsernameKey,
  type MobilePanel,
  type ThemePreference,
} from "./app-storage";
import { avatarHueStyle } from "./avatar";
import { docsHref } from "./docs-link";
import {
  useEffect,
  useId,
  useRef,
  type RefObject,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import type { RoomSummary } from "@superhive/protocol";
import type { ActivityView } from "./activity";
import type { TaskCounts } from "./activity-tasks";
import type { IncidentAttentionItem } from "./incidents-panel";
import type { useRoomReorder } from "./room-reorder";
import { Tooltip } from "./tooltip";
import { KeyCombo } from "./key-combo";
import { shortcutOf } from "./shortcuts";
import { Button, IconButton } from "./button";
import { DesktopUpdateEntry } from "./desktop-update";
import { desktopBridge } from "./desktop-bridge";
import { SUPERHIVE_REPOSITORY } from "./feedback";
import { returnFocus } from "./focus-return";
import { openJoinDialog, RemoteServerList } from "./join-remote";
import { FeishuLogo } from "./feishu-logo";
import { Chevron } from "./select";
import {
  groupSidebarRooms,
  summarizeRoomGroup,
  useCollapsedRoomGroups,
  visibleGroupRooms,
  type RoomGroupKey,
  type RoomRowStatus,
} from "./room-groups";

/** 浏览器里「下载客户端」指向的地方：GitHub Releases 最新版（有 Windows 安装包和 macOS dmg） */
export const DESKTOP_DOWNLOAD_URL = "https://github.com/wangrongding/SuperHive/releases/latest";

/** 左侧栏：房间列表、需要处理的事项与当前用户 */
export function RoomSidebar({
  activeRoomCount,
  attention,
  attentionGroup,
  closeMobilePanel,
  connectionState,
  currentRoomId,
  freezeRoomList,
  incidentAttention,
  incidentEntry,
  fingerTyping,
  isOwner,
  mobilePanel,
  openActivity,
  openOwnerDevices,
  openRoomDialog,
  openFeedback,
  openShortcuts,
  panelWidths,
  renderRoomItem,
  resizePanel,
  roomNameOf,
  roomReorder,
  roomStatusOf,
  roomsCloseRef,
  scheduleCounts,
  openSchedules,
  setImDialogOpen,
  setConnectorsOpen,
  connectorIssues = 0,
  setMobilePanel,
  setSettingsOpen,
  setShowArchivedRooms,
  setThemePreference,
  setUserMenuOpen,
  setUsername,
  settingsTriggerRef,
  showArchivedRooms,
  sidebarRooms,
  taskCounts,
  thawRoomList,
  themePreference,
  unreadMentionCount,
  userMenuOpen,
  userMenuTriggerRef,
  username,
}: {
  activeRoomCount: number;
  attention: ReturnType<typeof useAttention>;
  attentionGroup: boolean;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  connectionState: "connecting" | "online" | "offline";
  /** 当前打开的房间：它在折叠的分组里时，这一行照样显示在组头下面 */
  currentRoomId: string;
  freezeRoomList: () => void;
  /** 升级给人的故障单和待批准的规则提议，排在「需要你处理」里任务的后面 */
  incidentAttention: readonly IncidentAttentionItem[];
  /** 左侧「故障」入口：只给这台电脑上的房主；count 是还没人管的故障单和规则提议 */
  incidentEntry:
    { count: number; open: (trigger?: HTMLElement, focusId?: string) => void } | undefined;
  /** 只用手指操作（touch-input）：没有实体键盘，快捷键提示和「快捷键」入口都不出 */
  fingerTyping: boolean;
  isOwner: boolean;
  mobilePanel: MobilePanel | undefined;
  openActivity: (view: ActivityView, trigger?: HTMLElement | null) => void;
  /** 用户菜单「在其他设备登录」：只在这台电脑（或已登录的设备）上给房主 */
  openOwnerDevices?: (() => void) | undefined;
  openFeedback?: (() => void) | undefined;
  /** 打开快捷键帮助；trigger 是关上后焦点要回去的地方 */
  openShortcuts: (trigger: HTMLElement | null) => void;
  openRoomDialog: (
    dialog: { mode: "create" } | { mode: "manage"; room: RoomSummary },
    trigger: HTMLButtonElement,
  ) => void;
  panelWidths: { rooms: number; members: number; preview: number };
  renderRoomItem: (room: RoomSummary, index: number, pinned: boolean) => ReactNode;
  resizePanel: (panel: ResizablePanel, width: number) => void;
  roomNameOf: (roomId: string) => string;
  roomReorder: ReturnType<typeof useRoomReorder>;
  /** 房间行右边的状态（和 renderRoomItem 同一个口径）：分组折叠后在组头上汇总 */
  roomStatusOf: (room: RoomSummary) => RoomRowStatus;
  roomsCloseRef: RefObject<HTMLButtonElement | null>;
  /** 左侧「定时任务」入口：pending 是所有房间里待执行的，attention 是上次打开面板后才失败、错过的 */
  scheduleCounts: { pending: number; attention: number };
  openSchedules: (trigger?: HTMLElement | null) => void;
  setImDialogOpen: Dispatch<SetStateAction<boolean>>;
  setConnectorsOpen: Dispatch<SetStateAction<boolean>>;
  /** 授权码失效的连接器个数；有才在「连接器」上标出来 */
  connectorIssues?: number;
  setMobilePanel: Dispatch<SetStateAction<MobilePanel | undefined>>;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  setShowArchivedRooms: Dispatch<SetStateAction<boolean>>;
  setThemePreference: Dispatch<SetStateAction<ThemePreference>>;
  setUserMenuOpen: Dispatch<SetStateAction<boolean>>;
  setUsername: Dispatch<SetStateAction<string>>;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
  showArchivedRooms: boolean;
  sidebarRooms: { pinned: RoomSummary[]; others: RoomSummary[] };
  /** 「Agent 任务」弹窗每段的条数（见 activity-tasks 的 countTasks） */
  taskCounts: TaskCounts;
  thawRoomList: (element: HTMLElement) => void;
  themePreference: ThemePreference;
  unreadMentionCount: number;
  userMenuOpen: boolean;
  userMenuTriggerRef: RefObject<HTMLButtonElement | null>;
  username: string;
}) {
  const userMenuRef = useRef<HTMLDivElement>(null);
  const roomGroups = useCollapsedRoomGroups();
  const { ungrouped, groups } = groupSidebarRooms(sidebarRooms.others);
  const search = shortcutOf("search");
  const goto = shortcutOf("goto");
  // 菜单只靠点击开关：点头像栏切换，点菜单外任何地方、按 Esc 关上
  useEffect(() => {
    if (!userMenuOpen) return;
    const closeOnOutside = (event: MouseEvent) => {
      if (!userMenuRef.current?.contains(event.target as Node)) setUserMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setUserMenuOpen(false);
      returnFocus(userMenuTriggerRef.current);
    };
    document.addEventListener("mousedown", closeOnOutside);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutside);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [setUserMenuOpen, userMenuOpen, userMenuTriggerRef]);
  return (
    <aside
      className={`rooms-panel panel ${mobilePanel === "rooms" ? "mobile-open" : ""}`}
      aria-label={t("房间列表")}
    >
      <PanelResizer panel="rooms" width={panelWidths.rooms} onResize={resizePanel} />
      <div className="sidebar-header">
        <div className="brand">
          <HiveLogo compact />
          <strong>SuperHive</strong>
        </div>
        <div
          className={`connection ${connectionState}`}
          role="status"
          aria-live="polite"
          title={
            connectionState === "online"
              ? t("Hive 已在线")
              : connectionState === "connecting"
                ? t("正在连接")
                : t("连接已中断")
          }
        >
          <span aria-hidden="true" />
          <span className="connection-label">
            {connectionState === "online"
              ? t("Hive 已在线")
              : connectionState === "connecting"
                ? t("正在连接")
                : t("连接已中断")}
          </span>
        </div>
        <IconButton
          ref={roomsCloseRef}
          className="panel-close"
          label={t("关闭房间列表")}
          onClick={() => closeMobilePanel()}
        >
          <Icon name="close" />
        </IconButton>
      </div>
      <nav className="sidebar-actions" aria-label={t("快捷操作")}>
        {/* 新建房间和搜索放一行：搜索只留图标和常显的 ⌘K，悬停提示照旧带 ⌘P（rd 在 gmail-connector #4698 要的聚合） */}
        {isOwner ? (
          <div className="sidebar-action-row">
            <button
              className="sidebar-action room-create"
              type="button"
              aria-label={t("新建房间")}
              aria-haspopup="dialog"
              onClick={(event) => openRoomDialog({ mode: "create" }, event.currentTarget)}
            >
              <Icon name="plus" size={16} />
              <span>{t("新建房间")}</span>
            </button>
            <Tooltip
              content={t(search.label)}
              shortcut={search.keys}
              hints={[{ label: t(goto.label), keys: goto.keys }]}
            >
              <button
                type="button"
                className="sidebar-action sidebar-icon-action"
                aria-label={t("搜索消息")}
                aria-haspopup="dialog"
                onClick={(event) => openActivity("search", event.currentTarget)}
              >
                <Icon name="search" size={16} />
                {!fingerTyping && (
                  <KeyCombo keys={search.keys} className="sidebar-shortcut quiet" />
                )}
              </button>
            </Tooltip>
          </div>
        ) : (
          <Tooltip
            content={t(search.label)}
            shortcut={search.keys}
            hints={[{ label: t(goto.label), keys: goto.keys }]}
          >
            <button
              type="button"
              className="sidebar-action"
              aria-label={t("搜索消息")}
              aria-haspopup="dialog"
              onClick={(event) => openActivity("search", event.currentTarget)}
            >
              <Icon name="search" size={16} />
              <span>{t("搜索")}</span>
              {!fingerTyping && <KeyCombo keys={search.keys} className="sidebar-shortcut quiet" />}
            </button>
          </Tooltip>
        )}
        {isOwner && (
          <button
            className="sidebar-action"
            type="button"
            aria-label={t("加入别人的房间")}
            aria-haspopup="dialog"
            onClick={() => openJoinDialog()}
          >
            <Icon name="share" size={16} />
            <span>{t("加入别人的房间")}</span>
          </button>
        )}
        <button
          type="button"
          className="sidebar-action"
          aria-label={
            unreadMentionCount > 0
              ? t("提及我，{0} 条未读", { 0: unreadMentionCount })
              : t("提及我")
          }
          aria-haspopup="dialog"
          onClick={(event) => openActivity("mentions", event.currentTarget)}
        >
          <Icon name="at" size={16} />
          <span>{t("提及我")}</span>
          {unreadMentionCount > 0 && (
            <span className="sidebar-badge accent" aria-hidden="true">
              {unreadMentionCount > 99 ? "99+" : unreadMentionCount}
            </span>
          )}
        </button>
        <TaskEntry counts={taskCounts} onOpen={(trigger) => openActivity("tasks", trigger)} />
        <Tooltip content={t("所有房间的定时任务")}>
          <button
            type="button"
            className="sidebar-action"
            data-entry="schedules"
            aria-label={t("定时任务{0}{1}", {
              0: scheduleCounts.pending ? t("，{0} 个待执行", { 0: scheduleCounts.pending }) : "",
              1: scheduleCounts.attention
                ? t("，{0} 个没有正常完成", { 0: scheduleCounts.attention })
                : "",
            })}
            aria-haspopup="dialog"
            onClick={(event) => openSchedules(event.currentTarget)}
          >
            <Icon name="clock" size={16} />
            <span>{t("定时任务")}</span>
            {scheduleCounts.pending > 0 && (
              <span className="sidebar-badge" aria-hidden="true">
                {scheduleCounts.pending > 99 ? "99+" : scheduleCounts.pending}
              </span>
            )}
            {scheduleCounts.attention > 0 && (
              <span className="sidebar-badge warning" aria-hidden="true">
                {scheduleCounts.attention > 99 ? "99+" : scheduleCounts.attention}
              </span>
            )}
          </button>
        </Tooltip>
        {incidentEntry && (
          <Tooltip content={t("故障单和慢操作")}>
            <button
              type="button"
              className="sidebar-action"
              aria-label={
                incidentEntry.count > 0
                  ? t("故障，{0} 条待处理", { 0: incidentEntry.count })
                  : t("故障")
              }
              aria-haspopup="dialog"
              onClick={(event) => incidentEntry.open(event.currentTarget)}
            >
              <Icon name="alert" size={16} />
              <span>{t("故障")}</span>
              {incidentEntry.count > 0 && (
                <span className="sidebar-badge warning" aria-hidden="true">
                  {incidentEntry.count > 99 ? "99+" : incidentEntry.count}
                </span>
              )}
            </button>
          </Tooltip>
        )}
        {/* 接外部服务的两个入口放一行 */}
        {isOwner && (
          <div className="sidebar-action-row">
            <Tooltip content={t("扫码接入飞书或微信，在手机上给房间发消息")}>
              <button
                type="button"
                className="sidebar-action"
                aria-haspopup="dialog"
                onClick={() => setImDialogOpen(true)}
              >
                <Icon name="message" size={16} />
                <span>{t("连接 IM")}</span>
              </button>
            </Tooltip>
            <Tooltip
              content={
                connectorIssues > 0
                  ? t("{0} 个邮箱的授权码失效了，点开更新", { 0: connectorIssues })
                  : t("把邮箱等外部服务接到房间，让 Agent 能用")
              }
            >
              <button
                type="button"
                className="sidebar-action"
                aria-label={
                  connectorIssues > 0
                    ? t("连接器，{0} 个需要处理", { 0: connectorIssues })
                    : t("连接器")
                }
                aria-haspopup="dialog"
                onClick={() => setConnectorsOpen(true)}
              >
                {/* 半行宽放不下右边的角标（英文「Connectors」就占满了）：计数挂在图标右上角 */}
                <span className="sidebar-icon-wrap">
                  <Icon name="plug" size={16} />
                  {connectorIssues > 0 && (
                    <span className="sidebar-badge warning" aria-hidden="true">
                      {connectorIssues > 99 ? "99+" : connectorIssues}
                    </span>
                  )}
                </span>
                <span>{t("连接器")}</span>
              </button>
            </Tooltip>
          </div>
        )}
      </nav>
      {attentionGroup && (
        <AttentionRoomGroup
          items={attention.items}
          incidents={incidentAttention}
          roomName={roomNameOf}
          onOpen={attention.open}
          onOpenIncident={(item) => incidentEntry?.open(undefined, item.id)}
        />
      )}
      <div className="sidebar-section-label">
        <span>{t("房间列表")}</span>
        <span className="panel-meta">{activeRoomCount}</span>
      </div>
      {/* 置顶区和其余房间一起滚动：置顶多了也不会把下面挤得只剩一小块 */}
      <div className="room-scroll" ref={roomReorder.scrollRef}>
        {sidebarRooms.pinned.length > 0 && (
          <div
            className={`room-list pinned ${roomReorder.dragging ? "reordering" : ""}`}
            ref={roomReorder.listRef}
            role="group"
            aria-label={t("已置顶")}
          >
            {sidebarRooms.pinned.map((room, index) => renderRoomItem(room, index, true))}
          </div>
        )}
        <div
          className="room-list"
          onPointerEnter={freezeRoomList}
          onPointerLeave={(event) => thawRoomList(event.currentTarget)}
          onFocus={freezeRoomList}
          onBlur={(event) => {
            const list = event.currentTarget;
            // 焦点还在列表里（用 Tab 换到下一个房间）就继续保持
            if (!list.contains(event.relatedTarget as Node | null)) {
              window.setTimeout(() => thawRoomList(list));
            }
          }}
        >
          {ungrouped.map((room, index) => renderRoomItem(room, index, false))}
          {/* 绑了飞书群的房间（不含置顶的）归成一组放在后面，能折叠：群多了也不会把别的房间挤下去 */}
          {groups.map((group) => (
            <RoomGroupSection
              key={group.key}
              group={group.key}
              rooms={group.rooms}
              collapsed={roomGroups.isCollapsed(group.key)}
              onToggle={() => roomGroups.toggle(group.key)}
              currentRoomId={currentRoomId}
              renderRoomItem={renderRoomItem}
              roomStatusOf={roomStatusOf}
            />
          ))}
        </div>
        <RemoteServerList />
      </div>
      <Button
        size="sm"
        variant="ghost"
        className="room-archived-toggle"
        onClick={() => setShowArchivedRooms((current) => !current)}
      >
        {showArchivedRooms ? t("隐藏已归档房间") : t("显示已归档房间")}
      </Button>
      <DesktopUpdateEntry />
      <div className="sidebar-user" ref={userMenuRef}>
        {userMenuOpen && (
          <div className="user-menu" role="menu" aria-label={t("用户菜单")}>
            <div className="user-menu-theme">
              <span>{t("主题")}</span>
              <ThemeSwitcher
                value={themePreference}
                onChange={(value) => {
                  setThemePreference(value);
                  localStorage.setItem(storedThemeKey, value);
                }}
              />
            </div>
            {openOwnerDevices && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  setMobilePanel(undefined);
                  openOwnerDevices();
                }}
              >
                <Icon name="devices" size={15} />
                <span>{t("在其他设备登录")}</span>
              </button>
            )}
            {!fingerTyping && (
              <button
                type="button"
                role="menuitem"
                className="user-menu-shortcuts"
                aria-label={t("快捷键")}
                onClick={() => {
                  setUserMenuOpen(false);
                  openShortcuts(userMenuTriggerRef.current);
                }}
              >
                <Icon name="keyboard" size={15} />
                <span>{t("快捷键")}</span>
                <KeyCombo keys={shortcutOf("help").keys} className="quiet" />
              </button>
            )}
            <a
              role="menuitem"
              className="user-menu-docs"
              href={docsHref("home")}
              target="_blank"
              rel="noreferrer"
              onClick={() => {
                setUserMenuOpen(false);
                setMobilePanel(undefined);
              }}
            >
              <Icon name="help" size={15} />
              <span>{t("帮助与文档")}</span>
              <Icon name="external" size={13} />
            </a>
            <a
              role="menuitem"
              className="user-menu-external"
              href={SUPERHIVE_REPOSITORY}
              target="_blank"
              rel="noreferrer"
              onClick={() => {
                setUserMenuOpen(false);
                setMobilePanel(undefined);
              }}
            >
              <Icon name="github" size={15} />
              <span>GitHub</span>
              <Icon name="external" size={13} />
            </a>
            {/* 桌面客户端里不出：客户端自己有 DesktopUpdateEntry 管更新 */}
            {!desktopBridge() && (
              <a
                role="menuitem"
                className="user-menu-external"
                href={DESKTOP_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
                onClick={() => {
                  setUserMenuOpen(false);
                  setMobilePanel(undefined);
                }}
              >
                <Icon name="download" size={15} />
                <span>{t("下载客户端")}</span>
                <Icon name="external" size={13} />
              </a>
            )}
            {openFeedback && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  openFeedback();
                }}
              >
                <Icon name="message" size={15} />
                <span>{t("反馈问题 / 建议功能")}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="user-menu-logout"
              onClick={() => {
                setUserMenuOpen(false);
                localStorage.removeItem(storedUsernameKey);
                setUsername("");
              }}
            >
              <Icon name="logout" size={15} />
              <span>{t("退出")}</span>
            </button>
          </div>
        )}
        <div className="sidebar-identity-row">
          <button
            ref={userMenuTriggerRef}
            type="button"
            className="sidebar-user-chip"
            aria-label={t("用户菜单")}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
            onClick={() => setUserMenuOpen((current) => !current)}
          >
            <span className="identity-avatar" style={avatarHueStyle(username)} aria-hidden="true">
              {username.slice(0, 1).toUpperCase()}
            </span>
            <span className="identity-copy">
              <strong>{username}</strong>
              <small>{t("当前身份")}</small>
            </span>
          </button>
          {openFeedback && (
            <IconButton
              className="sidebar-feedback"
              label={t("反馈问题 / 建议功能")}
              aria-haspopup="dialog"
              onClick={openFeedback}
            >
              <Icon name="message" size={18} />
            </IconButton>
          )}
          <IconButton
            ref={settingsTriggerRef}
            className="sidebar-settings"
            label={t("设置")}
            aria-haspopup="dialog"
            onClick={() => {
              setUserMenuOpen(false);
              setMobilePanel(undefined);
              setSettingsOpen(true);
            }}
          >
            <Icon name="settings" size={18} />
          </IconButton>
        </div>
      </div>
    </aside>
  );
}

/** 分组的名字和图标：按平台 */
function roomGroupLabel(group: RoomGroupKey): string {
  switch (group) {
    case "feishu":
      return t("飞书");
  }
}

function RoomGroupLogo({ group }: { group: RoomGroupKey }) {
  switch (group) {
    case "feishu":
      return <FeishuLogo size={12} />;
  }
}

/**
 * 一个 IM 平台的房间分组：组头写平台和房间数，点一下（或 Enter、空格）折叠、展开。
 * 折叠后只留当前打开的房间那一行；藏起来的房间里有任务在跑、要处理、有未读时，汇总显示在组头右边，
 * 和房间行同一套标记，不会把新消息藏掉
 */
function RoomGroupSection({
  group,
  rooms,
  collapsed,
  onToggle,
  currentRoomId,
  renderRoomItem,
  roomStatusOf,
}: {
  group: RoomGroupKey;
  rooms: readonly RoomSummary[];
  collapsed: boolean;
  onToggle: () => void;
  currentRoomId: string;
  renderRoomItem: (room: RoomSummary, index: number, pinned: boolean) => ReactNode;
  roomStatusOf: (room: RoomSummary) => RoomRowStatus;
}) {
  const listId = useId();
  const label = roomGroupLabel(group);
  const shown = visibleGroupRooms(rooms, collapsed, currentRoomId);
  const hidden = collapsed ? rooms.filter((room) => room.id !== currentRoomId) : [];
  const summary = summarizeRoomGroup(hidden.map(roomStatusOf));
  const badge = (count: number) => (count > 99 ? "99+" : count);
  // 和房间行同一个规则：有要处理的就不再标做完没看的 ✓
  const text = {
    running: summary.running ? t("{0} 个任务进行中", { 0: summary.running }) : undefined,
    attention: summary.attention ? t("{0} 个任务需要处理", { 0: summary.attention }) : undefined,
    done:
      !summary.attention && summary.unseenDone
        ? t("{0} 个任务做完了，你还没看", { 0: summary.unseenDone })
        : undefined,
    unread: summary.unread ? t("{0} 个房间有未读消息", { 0: summary.unread }) : undefined,
  };
  const parts = [text.running, text.attention, text.done, text.unread].filter(
    (part): part is string => Boolean(part),
  );
  return (
    <div
      className={`room-group ${collapsed ? "collapsed" : ""}`}
      role="group"
      aria-label={label}
      data-group={group}
    >
      <button
        type="button"
        className="room-group-toggle"
        aria-expanded={!collapsed}
        aria-controls={listId}
        aria-label={[t("{0}，{1} 个房间", { 0: label, 1: rooms.length }), ...parts].join(t("，"))}
        onClick={onToggle}
      >
        <span className="room-group-chevron" aria-hidden="true">
          <Chevron />
        </span>
        <span className="room-group-title" aria-hidden="true">
          <RoomGroupLogo group={group} />
          <span>{label}</span>
          <span className="panel-meta">{rooms.length}</span>
        </span>
        {parts.length > 0 && (
          // 名字里已经念过这些数，标记本身不再给读屏；鼠标停上去看说明，和房间行一样
          <span className="room-group-status" aria-hidden="true">
            {text.running && (
              <span className="room-task running" title={text.running}>
                <span className="room-task-spinner" />
                {summary.running > 1 && badge(summary.running)}
              </span>
            )}
            {text.attention && (
              <span className="room-task attention" title={text.attention}>
                {badge(summary.attention)}
              </span>
            )}
            {text.done && (
              <span className="room-task done" title={text.done}>
                ✓{summary.unseenDone > 1 && badge(summary.unseenDone)}
              </span>
            )}
            {text.unread && (
              <span className="room-group-unread" title={text.unread}>
                {badge(summary.unread)}
              </span>
            )}
          </span>
        )}
      </button>
      <div id={listId} className="room-group-rooms">
        {shown.map((room, index) => renderRoomItem(room, index, false))}
      </div>
    </div>
  );
}

/**
 * 侧栏「Agent 任务」：和弹窗分段同一个口径。绿点数字是进行中，黄色数字是要你处理的（等你回答 + 需要处理）；
 * 排队的还没开始，不上角标，悬停的说明里和各段一起列出
 */
function TaskEntry({
  counts,
  onOpen,
}: {
  counts: TaskCounts;
  onOpen: (trigger: HTMLElement) => void;
}) {
  const needsYou = counts.waiting + counts.attention;
  const parts = [
    counts.running ? t("{0} 个进行中", { 0: counts.running }) : undefined,
    counts.waiting ? t("{0} 个等你回答", { 0: counts.waiting }) : undefined,
    counts.attention ? t("{0} 个需要处理", { 0: counts.attention }) : undefined,
    counts.queued ? t("{0} 个排队", { 0: counts.queued }) : undefined,
  ].filter((part): part is string => Boolean(part));
  const badge = (count: number) => (count > 99 ? "99+" : count);
  const next = shortcutOf("next-attention");
  return (
    <Tooltip
      content={parts.length ? parts.join(" · ") : t("所有房间的 Agent 任务")}
      hints={[{ label: t(next.label), keys: next.keys }]}
    >
      <button
        type="button"
        className="sidebar-action"
        data-entry="tasks"
        aria-label={[t("Agent 任务"), ...parts].join(t("，"))}
        aria-haspopup="dialog"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <Icon name="activity" size={16} />
        <span>{t("Agent 任务")}</span>
        {counts.running > 0 && (
          <span className="sidebar-badge running" aria-hidden="true">
            {badge(counts.running)}
          </span>
        )}
        {needsYou > 0 && (
          <span className="sidebar-badge warning" aria-hidden="true">
            {badge(needsYou)}
          </span>
        )}
      </button>
    </Tooltip>
  );
}
