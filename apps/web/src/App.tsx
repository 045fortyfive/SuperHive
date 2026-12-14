import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { confirmAction } from "./confirm-dialog";
import { BranchGlyph } from "./worktree-switcher";
import { TerminalDock, useDesktopTerminal } from "./terminal-dock";
import { useSlowOps } from "./slow-ops";
import { usePendingMessages, type PendingMessages } from "./pending-messages";
import { incidentAttentionForAgent, incidentsAvailable, useIncidents } from "./incidents-panel";
import { IncidentsDialog, type IncidentsTab } from "./incidents-dialog";
import { FeedbackDialog } from "./feedback-dialog";
import { contributionAgents, type FeedbackTarget } from "./feedback";
import { DiagnosticsContext, type DiagnosticsActions } from "./diagnostics-context";
import { sendContribution } from "./contribution-send";
import { WorktreePanel } from "./worktree-panel";
import { installErrorReporter } from "./error-report";
import { WorkspacePanel, workspaceApi, type WorkspaceFocus } from "./workspace-panel";
import { RefResolver, WorkspaceRefsContext, type RefTarget } from "./workspace-refs";
import type {
  AgentCliTool,
  Attachment,
  ChatMessage,
  FeedbackDiagnostics,
  Invocation,
  Incident,
  LocalAgent,
  MetaResponse,
  Participant,
  RemoteJoin,
  RoomSummary,
  WhiteboardEntry,
  WorkspaceOverview,
} from "@superhive/protocol";
import { localizeServerPayload, serverError } from "./server-text";
import { canCancelInvocation, guestCanStopTurn, invocationStatusLabel } from "./invocations";
import { buildProgress } from "./progress";
import { SchedulesDialog } from "./schedules";
import { ArtifactsPanel, useArtifactCount } from "./artifacts";
import { moveRoom } from "./room-reorder";
import { ActivityPanel, isInFlight, type ActivityView } from "./activity";
import { ProgressOverviewPanel, overviewCounts } from "./progress-overview";
import { buildGoToItems } from "./goto";
import { GoToPalette } from "./goto-palette";
import { matchShortcut, type ShortcutId } from "./shortcuts";
import { ShortcutsHelp } from "./shortcuts-help";
import {
  anchoredMenuPoint,
  ContextMenu,
  contextMenuPoint,
  type ContextMenuItem,
  type ContextMenuState,
} from "./context-menu";
import { isPortalBubble } from "./message-selection";
import { useLongPress } from "./long-press";
import { effectiveSendShortcut, useFingerTyping } from "./touch-input";
import { AttentionToasts, useAttention, type AttentionDelivery } from "./attention-alerts";
import {
  answerAwaits,
  attentionLabels,
  awaitingAnswerLabel,
  concernsMe,
  nextAttention,
} from "./attention";
import { useFaviconBadge } from "./favicon-badge";
import {
  OnboardingGuide,
  finishOnboarding,
  finishOnboardingOnServer,
  markOnboardingIfNew,
  onboardingPending,
  type OnboardingStep,
} from "./onboarding";
import { useLocalAgents, type OwnerPasswordStatus } from "./local-agents";
import type { SelectableAgentProvider } from "./agent-name";
import { agentTaskAttention, agentTasks, isRunningTask, nextAgentTaskIndex } from "./agent-tasks";
import { agentAvatarKey } from "./avatar";
import { copyTextToClipboard } from "./clipboard";
import type { GuestAccess } from "./access-gate";
import { fetchAccess, guestRoomsOf, setGuestAgentPaused, setGuestShowFiles } from "./access-api";
import { GuestAgentDialog, InviteDialog } from "./invite-dialog";
import { NearbyOfferCards, useNearbyOffers } from "./nearby";
import { JoinRemoteHost, openJoinDialog } from "./join-remote";
import { ImDialog } from "./im-dialog";
import { RoomFeishuTag } from "./feishu-logo";
import type { RoomRowStatus } from "./room-groups";
import { ConnectorsDialog, useConnectorIssues } from "./connectors-dialog";
import { MailReaderProvider } from "./mail-reader";
import { OwnerDevicesDialog } from "./owner-devices-dialog";
import { AgentIdentityDialog } from "./agent-identity-dialog";
import {
  GuestMemberDialog,
  guestMemberMenuItems,
  type GuestMemberAction,
} from "./guest-member-dialog";
import { AgentSettingsDialog, SettingsGlyph } from "./agent-settings-dialog";
import { RemoteAgentSettingsDialog } from "./remote-agent-settings-dialog";
import { RetryModelDialog } from "./model-picker";
import { AttachmentLocalOpenContext, FilePreview } from "./attachments";
import { listImConnections } from "./im-api";
import { resolveShareBase } from "./server-url";
import { ShareAddressContext, useShareAddressState, withServerUrl } from "./share-address";
import { getLocale, getLocalePreference, t, useLocale } from "./i18n";
import { usePanelWidths } from "./panel-resizer";
import {
  storedUsernameKey,
  storedRoomKey,
  storedAutoSaveDraftKey,
  storedRichComposerKey,
  storedTimeFormatKey,
  storedMessageNotificationsKey,
  storedMessageNotificationsChosenKey,
  storedNotificationPromptDismissedKey,
  storedNotificationSoundKey,
  storedPresenceNotificationsKey,
  storedThemeKey,
  storedStatusBarKey,
  storedDensityKey,
  storedThreadWidthKey,
  storedMessageSizeKey,
  storedMembersCollapsedKey,
  storedRoomsCollapsedKey,
  storedReduceMotionKey,
  storedAttentionDeliveryKey,
  storedAttentionSoundKey,
  storedAttentionGroupKey,
  storedAttentionAgentKey,
  MessageNotificationMode,
  SendShortcut,
  SettingsTab,
  TimeFormat,
  ThemePreference,
  InterfaceDensity,
  ThreadWidth,
  MessageSize,
  MobilePanel,
  SidePanelTab,
  settingsTabs,
  storedSendShortcut,
  storedBoolean,
  storedChoice,
  storedMessageNotificationMode,
} from "./app-storage";
import { roomIdFromHash, initialRoomId } from "./rooms";
import { BrowserNotificationPermission, browserNotificationPermission } from "./browser-notify";
import { systemNoticeSource } from "./system-notify";
import { AgentAccessMode, AgentSetupStep, agentCommandFor } from "./agent-setup";
import { DragDotsGlyph, PinGlyph, Icon } from "./app-icons";
import { serverBase } from "./server-base";
import {
  lanBlocksSharing,
  revealLanSwitch,
  revealOwnerPassword,
  useDesktopLan,
} from "./host-settings";
import { LoginDialog } from "./login-dialog";
import { RoomDialog } from "./room-dialog";
import { isAutoLead, leadChoiceOf, leadPatchOf } from "./lead-agent";
import { SettingsDialog } from "./settings-dialog";
import { RuntimeHubDialog } from "./runtime-hub";
import { AgentSetupDialog } from "./agent-setup-dialog";
import { SidePanel } from "./side-panel";
import { previewGone, useRoomSide } from "./room-side-state";
import {
  PluginSidePanel,
  pluginPanelKey,
  useRoomPlugins,
  type PluginCommandDispatch,
  type PluginPanelKey,
} from "./plugins";
import { matchPluginCommand } from "./plugin-host";
import { returnFocus } from "./focus-return";
import { RoomSidebar, type RoomGroupMenuTarget } from "./room-sidebar";
import { useRoomData } from "./use-room-data";
import { useRoomList } from "./use-room-list";
import { useRoomConnection, type GlobalEvents } from "./use-room-connection";
import { roomHasUnread, useReadState } from "./read-state";
import { useMessageScroll } from "./use-message-scroll";
import { useMessageJump, useMessageWindow } from "./use-message-timeline";
import { TimeFormatContext } from "./message-time";
import { useEarlierMessages } from "./use-earlier-messages";
import { useComposer } from "./use-composer";
import { useMessageActions } from "./use-message-actions";
import { TodoPanel } from "./todos";
import { todoApi, todoFromMessage } from "./todo-api";
import { useActivityData } from "./use-activity-data";
import {
  announceBringAgent,
  announceSidebarToggle,
  useDesktopRoomsReport,
} from "./desktop-rooms-report";
import { useRemoteServers } from "./remote-servers-list";
import {
  confirmLeaveRemoteJoin,
  remoteAgentRoomMenu,
  remoteJoinActionError,
  runRemoteJoinAction,
  type RemoteJoinActionKind,
} from "./remote-join-actions";
import { RemoteRoomFrame, remoteFrameLabel } from "./remote-room-frame";
import { embedMode, useEmbedHost } from "./embed-mode";
import { animateLayout } from "./ui-utils";
import type { RemoteAgentRoom, RemoteGuestRoom } from "./remote-servers-model";
import { ChatHeader, ChatNotices } from "./chat-header";
import { MessageList } from "./message-list";
import { ShareBar, useShareSelection } from "./share-bar";
import { Composer } from "./composer";
import { RunningChips } from "./running-chips";
import { stopActivationKeys } from "./ui-utils";
import { Tooltip } from "./tooltip";
import { useAppLoadingStatus, useAppReady } from "./boot-splash";
import type { LoadingStatus } from "./loading-status";
import { Button, IconButton } from "./button";
import { StatusBar } from "./status-bar";
import { UpdateCorner } from "./update-corner";
import {
  TelemetryNotice,
  configureTelemetryReporter,
  reportTelemetryFeature,
  reportTelemetryLocale,
} from "./telemetry";
import { Pressable } from "./pressable";

/** 房主页面核对「可清理任务目录」提醒数量的间隔，见下面的 useEffect */
const WORKTREE_NOTICE_POLL_MS = 60_000;

export function App({
  guest,
  ownerToken,
  onAccessLost,
}: {
  /** 凭限时邀请进入的访客：只能在这个房间、以这个名字活动 */
  guest?: GuestAccess;
  /** 远程房主手动填入的共享接入令牌；本机房主不需要 */
  ownerToken?: string;
  onAccessLost?: (reason: "expired" | "revoked") => void;
} = {}) {
  // 语言切换后整棵界面重新渲染，t() 取到新语言
  const locale = useLocale();
  const localePreference = getLocalePreference();
  const [meta, setMeta] = useState<MetaResponse>();
  // 第一次打开（本机还没有昵称）的标成待引导；必须在读昵称之前判断
  const [onboardingWanted, setOnboardingWanted] = useState(() => {
    if (guest) return false;
    markOnboardingIfNew(localStorage, storedUsernameKey);
    return onboardingPending(localStorage);
  });
  const [onboardingOpen, setOnboardingOpen] = useState(true);
  // Hive 上已经做过引导（任意设备点过、或已经接过 Agent / 配过飞书微信连接）：换设备、换浏览器也不再弹。
  // 弹不弹在渲染时按服务端说的推导（见 showOnboarding），不靠 effect 事后收：meta 比人慢时（远程网络差，
  // 名字先填完）也不会先挂一次再收起。这个 effect 只负责把本机也记一笔，下次首屏不用等接口就知道
  const onboardingDoneOnServer = meta?.onboarding === "done";
  useEffect(() => {
    if (!onboardingDoneOnServer || !onboardingWanted) return;
    finishOnboarding(localStorage);
    setOnboardingWanted(false);
  }, [onboardingDoneOnServer, onboardingWanted]);
  const [imConnected, setImConnected] = useState(false);
  const [username, setUsername] = useState(
    () => guest?.username ?? localStorage.getItem(storedUsernameKey) ?? "",
  );
  /**
   * 访客能进的房间，各房间的期限和权限各管各的。在别的页面兑换了新房间、房主让他也进、某个房间结束时跟着刷新。
   * 换房间的判断读 ref：刚兑换完就要切过去，等不到这一轮渲染
   */
  const [guestRooms, setGuestRooms] = useState(() => (guest ? guestRoomsOf(guest) : []));
  const guestRoomsRef = useRef(guestRooms);
  guestRoomsRef.current = guestRooms;
  /** 访客要去、但这里还不知道能进的房间（刚在别处加入的）：重新取一遍能进的房间，能进再切过去 */
  const pendingGuestRoomRef = useRef<string | undefined>(undefined);
  const [guestRefresh, setGuestRefresh] = useState(0);
  const [currentRoomId, setCurrentRoomId] = useState(() => {
    if (!guest) return initialRoomId();
    const wanted = initialRoomId();
    return guestRooms.some((item) => item.roomId === wanted) ? wanted : guest.roomId;
  });
  const currentRoomIdRef = useRef(currentRoomId);
  currentRoomIdRef.current = currentRoomId;
  /** 当前房间的访客身份：期限、能不能调 Agent、能不能看执行过程按这个房间的 */
  const currentGuest = useMemo(() => {
    if (!guest) return undefined;
    const access = guestRooms.find((item) => item.roomId === currentRoomId);
    return access ? { ...guest, ...access } : guest;
  }, [guest, guestRooms, currentRoomId]);
  // 访客用兑换得到的会话令牌；房主用共享 join token（只在 Server 所在电脑或填入令牌时拿得到）
  const authToken = meta?.joinToken ?? guest?.token;
  const isOwner = Boolean(meta?.joinToken);
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [imDialogOpen, setImDialogOpen] = useState(false);
  /** 从状态栏角标打开时要定位的 IM 连接；imUpgrade：直接进它的「更新授权」页 */
  const [imFocus, setImFocus] = useState<string>();
  const [imUpgrade, setImUpgrade] = useState(false);
  // 关上就忘掉这次的定位：下次从侧栏等别处打开是普通的连接列表
  useEffect(() => {
    if (imDialogOpen) return;
    setImFocus(undefined);
    setImUpgrade(false);
  }, [imDialogOpen]);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const [ownerDevicesOpen, setOwnerDevicesOpen] = useState(false);
  const [guestAgentDialogOpen, setGuestAgentDialogOpen] = useState(false);
  const [accessNow, setAccessNow] = useState(() => Date.now());
  useEffect(() => {
    // 成员列表的剩余时间每分钟刷新一次
    const timer = window.setInterval(() => setAccessNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const base = useMemo(serverBase, []);
  /** 授权码失效的连接器个数：侧栏入口上的计数，平时是 0 不显示 */
  const connectorIssues = useConnectorIssues(
    isOwner && authToken ? base : undefined,
    authToken,
    connectorsOpen,
  );
  // 发链接用哪个地址（局域网 / Tailscale / 对外地址）：只有房主有候选，见 share-address.tsx
  const shareAddress = useShareAddressState({
    base,
    authToken: meta?.joinToken,
    enabled: isOwner && !guest,
  });
  const [error, setError] = useState<string>();
  const room = useRoomData({ base, authToken, currentRoomId });
  const readState = useReadState({ base, authToken, meta });
  const {
    participants,
    messages,
    setMessages,
    invocations,
    setInvocations,
    whiteboard,
    whiteboardEpochRef,
    latestSeqRef,
    loadWhiteboardHistory,
    changeWhiteboardArchive,
  } = room;
  // 接入向导开没开：本机 Agent 管家要在它关掉时收尾；放在房间列表前面，因为下面两样都要用到本机 Agent 管家
  const [agentDialogOpen, setAgentDialogOpen] = useState(false);
  // Hive Server 就在这台电脑上时，可以直接在网页上拉起 Agent
  const local = useLocalAgents(base, agentDialogOpen, authToken);
  // 桌面端里别人的服务器上的房间：你进得去的并进房间列表（下面传给 useRoomList），只有 Agent 在的留在最下面
  const remote = useRemoteServers(isOwner && !guest ? local : undefined);
  // 主窗口右边正放着别人的房间（桌面端）：本机的对话区、右侧栏藏起来（不卸掉，切回来照旧），
  // 本机的当前房间这时不算正看着——不标已读、侧栏不高亮、来消息照常提醒
  const remoteShown = remote.shown;
  const showLocalRoom = remote.showLocal;
  const viewingRoomId = remoteShown ? "" : currentRoomId;
  const {
    rooms,
    setRooms,
    readSeqs,
    showArchivedRooms,
    setShowArchivedRooms,
    sidebarRooms,
    pinnedIds,
    freezeRoomList,
    thawRoomList,
    savePinnedRooms,
    roomReorder,
    activeRoomCount,
    markRoomRead,
    upsertRoom,
    removeRoom,
    refreshRooms,
    markRoomReadNow,
  } = useRoomList({
    base,
    authToken,
    meta,
    isOwner,
    username,
    latestSeqRef,
    readState,
    setError,
    remote: remote.guest,
    remoteReady: remote.ready,
  });
  // 消息本身不带头像：按发送者名到成员表里查（服务端算好的头像，没有用 provider），离开房间的 Agent 回退为 "AI"
  const agentAvatarByName = useMemo(
    () =>
      new Map(
        participants
          .filter((participant) => participant.type === "agent")
          .map((participant) => [
            participant.username.toLocaleLowerCase(),
            agentAvatarKey(participant),
          ]),
      ),
    [participants],
  );
  /* 右侧栏按房间记住：当前标签页、停靠的文件预览，切回来照旧（见 room-side-state） */
  const roomSide = useRoomSide(username, currentRoomId);
  const setSidePanelTab = roomSide.setTab;
  const setDockedPreview = roomSide.setPreview;
  /** 有新附件或撤回时加一，产物面板和入口角标据此刷新 */
  const [artifactsEpoch, setArtifactsEpoch] = useState(0);
  /* 「产物」大面板：和「代码」一样从头部打开，默认铺满窗口；两个面板同时只开一个 */
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const artifactsButtonRef = useRef<HTMLButtonElement>(null);
  /*
   * 停靠在右侧栏的文件预览：占用成员栏的位置（成员栏收起时也会露出来），对话和输入框照常能用；
   * popped 时临时放大回弹窗。senderId、seq 用来认新版本：同一个人在本房间后来又发了同名文件。
   * 来源消息被撤回、不再带这个附件时当它没了
   */
  const storedDockedPreview = roomSide.preview;
  const dockedPreview =
    storedDockedPreview && !previewGone(storedDockedPreview, messages)
      ? storedDockedPreview
      : undefined;
  useEffect(() => {
    if (storedDockedPreview && !dockedPreview) setDockedPreview(undefined);
  }, [dockedPreview, setDockedPreview, storedDockedPreview]);
  // 跨房间入口：搜索、提及我、Agent 任务
  const [activityView, setActivityView] = useState<ActivityView>();
  const [gotoOpen, setGotoOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** 从用户菜单打开快捷键帮助时记下头像那一栏，关上后焦点回去（菜单项已经随菜单收起了） */
  const shortcutsTriggerRef = useRef<HTMLElement | null>(null);
  // 按快捷键打开的，关上后由弹窗自己把焦点还给打开前的位置
  const closeShortcuts = () => {
    setShortcutsOpen(false);
    const trigger = shortcutsTriggerRef.current;
    shortcutsTriggerRef.current = null;
    if (trigger) returnFocus(trigger);
  };
  // 房间列表、成员列表的右键菜单
  const [contextMenu, setContextMenu] = useState<ContextMenuState>();
  // Agent 之间的委派、回执默认收成一行；点开的记在这里
  const [openMachineIds, setOpenMachineIds] = useState<ReadonlySet<string>>(new Set());
  // 飞书群闲聊默认折成一行；展开的那几段记下段里的消息 id（换房间回来还展开着，刷新后收起）
  const [expandedChatterIds, setExpandedChatterIds] = useState<ReadonlySet<string>>(new Set());
  const closeContextMenu = useCallback(() => setContextMenu(undefined), []);
  const activityTriggerRef = useRef<HTMLElement | null>(null);
  const attentionRef = useRef<ReturnType<typeof useAttention> | undefined>(undefined);
  const slowOpsRef = useRef<ReturnType<typeof useSlowOps> | undefined>(undefined);
  const pendingRef = useRef<PendingMessages | undefined>(undefined);
  const globalEventsRef = useRef<GlobalEvents>({
    onInvocation: () => undefined,
    onSchedule: () => undefined,
    onWhiteboard: () => undefined,
    onRoomActivity: () => undefined,
    onRoomDeleted: () => undefined,
    onReadState: () => undefined,
    onSnapshot: () => undefined,
  });
  const [connectionState, setConnectionState] = useState<"connecting" | "online" | "offline">(
    "connecting",
  );
  const [commandCopied, setCommandCopied] = useState(false);
  const [copyError, setCopyError] = useState<string>();
  const [agentProvider, setAgentProvider] = useState<SelectableAgentProvider>("codex");
  // 默认完全访问（和 Orca 一样）：工作区档的沙箱常常拦住装依赖、跑测试、git 推送，接进来还得再改
  const [agentAccess, setAgentAccess] = useState<AgentAccessMode>("full");
  // 第一步先让人选 Agent，选了才能下一步（不默认替人选一个）
  const [agentProviderChosen, setAgentProviderChosen] = useState(false);
  // 真的启动了或复制了命令才显示「完成」，免得第 3 步点了「完成」却什么也没发生
  const [agentConnected, setAgentConnected] = useState(false);
  const [agentStep, setAgentStep] = useState<AgentSetupStep>(1);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>();
  const [rejoinAgent, setRejoinAgent] = useState<
    import("@superhive/protocol").RemovedLocalAgent & { participantId: string }
  >();
  const [roomDialog, setRoomDialog] = useState<
    { mode: "create" } | { mode: "manage"; room: RoomSummary }
  >();
  const [roomDialogId, setRoomDialogId] = useState("");
  const [roomDialogName, setRoomDialogName] = useState("");
  const [roomDialogWorkspace, setRoomDialogWorkspace] = useState("");
  const [roomDialogLead, setRoomDialogLead] = useState("");
  const [roomDialogError, setRoomDialogError] = useState<string>();
  const [roomDialogBusy, setRoomDialogBusy] = useState(false);
  const [worktreeNotices, setWorktreeNotices] = useState<
    Map<string, { batchId: string; count: number }>
  >(new Map());
  const worktreeNoticeVersion = useRef(0);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [clearWhiteboard, setClearWhiteboard] = useState(true);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("chat");
  /** 从接入 Agent 弹窗跳到「Agent 运行时」时要看的 CLI；关掉设置后回到接入弹窗 */
  const [runtimesFocus, setRuntimesFocus] = useState<SelectableAgentProvider>();
  /** 侧栏「别人的服务器」里点了只有 Agent 在的房间：打开设置并定位到那一行 */
  const [remoteJoinFocus, setRemoteJoinFocus] = useState<string>();
  const openRemoteJoinsSettings = useCallback((joinId?: string) => {
    setSettingsTab("computer");
    setSettingsOpen(true);
    setRemoteJoinFocus(joinId);
  }, []);
  const clearRemoteJoinFocus = useCallback(() => setRemoteJoinFocus(undefined), []);
  /** 「MCP 与技能」大面板：状态栏入口、设置里的按钮打开 */
  const [runtimeHubOpen, setRuntimeHubOpen] = useState(false);
  /** 从状态栏角标打开时要定位的 MCP */
  const [runtimeHubFocus, setRuntimeHubFocus] = useState<string>();
  const returnToAgentDialogRef = useRef(false);
  /** 从接入弹窗跳去设置的那个按钮（CSS 选择器）：回到接入弹窗时焦点放回它上面 */
  const agentDialogReturnFocusRef = useRef<string>(undefined);
  const [sendShortcut, setSendShortcut] = useState<SendShortcut>(storedSendShortcut);
  // 只用手指打字时回车换行、点按钮发送；设置里的选择照旧保留，接上实体键盘后生效
  const fingerTyping = useFingerTyping();
  const composerSendShortcut = effectiveSendShortcut(sendShortcut, fingerTyping);
  const [autoSaveDraft, setAutoSaveDraft] = useState(() =>
    storedBoolean(storedAutoSaveDraftKey, true),
  );
  /** 输入框边写边渲染 Markdown；关掉就是纯文本输入框 + 预览。单元测试里默认关（jsdom 跑不了编辑器的选区） */
  const [richComposer, setRichComposer] = useState(() =>
    storedBoolean(storedRichComposerKey, import.meta.env.MODE !== "test"),
  );
  const [timeFormat, setTimeFormat] = useState<TimeFormat>(() =>
    storedChoice(storedTimeFormatKey, ["system", "24h", "12h"], "system"),
  );
  const [messageNotifications, setMessageNotifications] = useState<MessageNotificationMode>(
    storedMessageNotificationMode,
  );
  const [notificationSound, setNotificationSound] = useState(() =>
    storedBoolean(storedNotificationSoundKey, false),
  );
  const [presenceNotifications, setPresenceNotifications] = useState(() =>
    storedBoolean(storedPresenceNotificationsKey, false),
  );
  const [attentionDelivery, setAttentionDelivery] = useState<AttentionDelivery>(() =>
    storedChoice(storedAttentionDeliveryKey, ["system", "page", "off"], "system"),
  );
  const [attentionSound, setAttentionSound] = useState(() =>
    storedBoolean(storedAttentionSoundKey, true),
  );
  // 侧栏「需要你处理」分组默认不显示（rd #12410）：每一类别处都看得到——「Agent 任务」、房间行上的数字、
  // 右下角提示、「故障」入口；主动打开过的人照旧开着
  const [attentionGroup, setAttentionGroup] = useState(() =>
    storedBoolean(storedAttentionGroupKey, false),
  );
  const [attentionAgent, setAttentionAgent] = useState(
    () => localStorage.getItem(storedAttentionAgentKey) ?? "",
  );
  /** 设置里选、侧栏「只看 xx ×」清除：只存在这台设备上 */
  const updateAttentionAgent = (agent: string) => {
    setAttentionAgent(agent);
    if (agent) localStorage.setItem(storedAttentionAgentKey, agent);
    else localStorage.removeItem(storedAttentionAgentKey);
  };
  const [notificationPermission, setNotificationPermission] =
    useState<BrowserNotificationPermission>(browserNotificationPermission);
  const [notificationPromptDismissed, setNotificationPromptDismissed] = useState(() =>
    storedBoolean(storedNotificationPromptDismissedKey, false),
  );
  const [themePreference, setThemePreference] = useState<ThemePreference>(() =>
    storedChoice(storedThemeKey, ["system", "dark", "light"], "system"),
  );
  const [interfaceDensity, setInterfaceDensity] = useState<InterfaceDensity>(() =>
    storedChoice(storedDensityKey, ["comfortable", "compact"], "comfortable"),
  );
  const [threadWidth, setThreadWidth] = useState<ThreadWidth>(() =>
    storedChoice(storedThreadWidthKey, ["standard", "wide", "full"], "wide"),
  );
  const [membersCollapsed, setMembersCollapsed] = useState(() =>
    storedBoolean(storedMembersCollapsedKey, false),
  );
  const [roomsCollapsed, setRoomsCollapsed] = useState(() =>
    storedBoolean(storedRoomsCollapsedKey, false),
  );
  // 这一页嵌在别人的桌面端主窗口里（见 embed-mode.ts）：左侧栏是那边的本机房间，这一页不画自己的；
  // 顶栏的「收起左侧栏」切那边的左侧栏，深浅色跟那边
  const embedded = Boolean(embedMode());
  const embedHost = useEmbedHost();
  const [messageSize, setMessageSize] = useState<MessageSize>(() =>
    storedChoice(storedMessageSizeKey, ["small", "standard", "large"], "standard"),
  );
  const [reduceMotion, setReduceMotion] = useState(() =>
    storedBoolean(storedReduceMotionKey, false),
  );
  const [statusBarVisible, setStatusBarVisibleState] = useState(() =>
    storedBoolean(storedStatusBarKey, true),
  );
  const setStatusBarVisible = useCallback((visible: boolean) => {
    setStatusBarVisibleState(visible);
    localStorage.setItem(storedStatusBarKey, String(visible));
  }, []);
  const notificationPreferencesRef = useRef({
    messageNotifications,
    notificationSound,
    presenceNotifications,
  });
  const membersCloseRef = useRef<HTMLButtonElement>(null);
  const roomsCloseRef = useRef<HTMLButtonElement>(null);
  const agentDialogRef = useRef<HTMLDivElement>(null);
  const agentDialogCloseRef = useRef<HTMLButtonElement>(null);
  const agentDialogTriggerRef = useRef<HTMLButtonElement>(null);
  const agentStepHeadingRef = useRef<HTMLHeadingElement>(null);
  const roomDialogRef = useRef<HTMLDivElement>(null);
  const roomDialogCloseRef = useRef<HTMLButtonElement>(null);
  const roomDialogTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsDialogRef = useRef<HTMLDivElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const userMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const lastPanelTriggerRef = useRef<HTMLButtonElement>(null);
  // 最近慢操作：服务端只给这台电脑上的房主页面发（连上时 slow-op.snapshot，之后逐条 slow-op.recorded）
  const slowOpsState = useSlowOps();
  slowOpsRef.current = slowOpsState;
  // 故障单：服务端只给这台电脑上的房主页面推 incidents.changed，每次都换个 version 让详情重新拉
  const [incidentSignal, setIncidentSignal] = useState<{ attention: number; version: number }>();
  const setIncidentAttention = useCallback(
    (attention: number) =>
      setIncidentSignal((current) => ({ attention, version: (current?.version ?? 0) + 1 })),
    [],
  );
  // 左侧「故障」入口：条件和顶栏任务目录下拉一样，只给这台电脑上的房主
  const incidents = useIncidents(local, incidentsAvailable(isOwner, local), incidentSignal);
  /** 派修设置里按房间列出可选的 Agent */
  const loadRoomAgents = useCallback(
    async (roomId: string) => {
      const response = await fetch(`${base}/api/rooms/${encodeURIComponent(roomId)}/participants`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(t("无法加载房间成员。"));
      const payload = (await response.json()) as { participants: Participant[] };
      return payload.participants.filter((participant) => participant.type === "agent");
    },
    [authToken, base],
  );
  const [incidentsView, setIncidentsView] = useState<{ tab: IncidentsTab; focusId?: string }>();
  const [feedbackView, setFeedbackView] = useState<{
    incident?: Incident;
    contribute?: boolean;
    /** 从调用详情、Agent 设置点的「反馈这个问题」 */
    target?: FeedbackTarget;
  }>();
  // 左侧「定时任务」面板：和「Agent 任务」「故障」同一时间只开一个
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const schedulesTriggerRef = useRef<HTMLElement | null>(null);
  const incidentsTriggerRef = useRef<HTMLElement | null>(null);
  // 房主页面上的报错交给 Server 归档成故障单
  useEffect(() => {
    if (!isOwner || !authToken) return;
    return installErrorReporter({
      base,
      token: authToken,
      roomId: () => currentRoomIdRef.current,
      dev: import.meta.env.DEV,
    });
  }, [base, authToken, isOwner]);
  // 匿名使用统计：Server 在记录时，房主页面把产物、代码面板第一次打开等交给自己的 Server，由它统一上报
  const telemetryReady = Boolean(meta?.telemetry && isOwner && authToken);
  useEffect(() => {
    configureTelemetryReporter(
      telemetryReady && authToken ? { base, token: authToken } : undefined,
    );
    return () => configureTelemetryReporter(undefined);
  }, [base, authToken, telemetryReady]);
  // 公共字段里的界面语言：只听这台电脑上本机房主的
  useEffect(() => {
    if (telemetryReady && local.mode === "local") reportTelemetryLocale(locale);
  }, [telemetryReady, local.mode, locale]);
  // 「Agent 运行时」「插件」「其他设备」只给房主：本机页面或房主凭据登录的设备（两者同等）
  const visibleSettingsTabs = settingsTabs.filter((tab) =>
    tab.id === "runtimes" || tab.id === "plugins" || tab.id === "devices" ? local.enabled : true,
  );
  useEffect(() => {
    if (!isOwner || !local.enabled) return;
    let cancelled = false;
    const refresh = () => {
      const version = worktreeNoticeVersion.current;
      void local
        .worktrees(currentRoomId)
        .then((inventory) => {
          if (cancelled || version !== worktreeNoticeVersion.current) return;
          setWorktreeNotices((current) => {
            const next = new Map(current);
            if (inventory.cleanupBatch)
              next.set(currentRoomId, {
                batchId: inventory.cleanupBatch.id,
                count: inventory.cleanupBatch.count,
              });
            else next.delete(currentRoomId);
            return next;
          });
        })
        .catch(() => undefined);
    };
    refresh();
    // 新的清理批次 Server 会推 worktree.cleanup，这里只是兜底核对数量。每次核对都要 Server 把这个房间的
    // 任务线全用 git 查一遍（几十条就是几百个 git 子进程），15 秒一次会让 Server 主线程隔一会就卡一下、
    // 发消息要等；改成 60 秒一次，页面在后台时不查，切回来补查一次
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh();
    }, WORKTREE_NOTICE_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [currentRoomId, isOwner, local.enabled, local.worktrees]);
  const localAgentNames = useMemo(
    () => new Set(local.agents.map((agent) => agent.name.toLocaleLowerCase())),
    [local.agents],
  );
  const [settingsAgentId, setSettingsAgentId] = useState<string | undefined>();
  /** 从报错的「查看日志」打开设置：日志先展开 */
  const [settingsLogsOpen, setSettingsLogsOpen] = useState(false);
  /** 「换个模型重试」正在选模型的那条调用 */
  const [retryModelFor, setRetryModelFor] = useState<Invocation | undefined>();
  const retryModelAgent = retryModelFor ? localAgentFor(retryModelFor.agentName) : undefined;
  const settingsAgent = local.agents.find((agent) => agent.id === settingsAgentId);
  function localAgentFor(name: string) {
    const key = name.toLocaleLowerCase();
    return local.agents.find((agent) => agent.name.toLocaleLowerCase() === key);
  }
  /**
   * 房主自己用 hive join 接进来的 Agent（别的电脑上的，或服务器上用命令行、systemd 跑的）：不是本机 Agent，
   * 设置里只有模型和思考强度（Server 推给它的 Bridge）。拿到本机 Agent 列表之后才判断得了；访客带进来的不算
   */
  function joinedAgent(participant: Participant | undefined): participant is Participant {
    return Boolean(
      isOwner &&
      local.enabled &&
      local.agentsLoaded &&
      participant?.type === "agent" &&
      !participant.access &&
      !localAgentFor(participant.username),
    );
  }
  /** 正在看设置的 hive join 接进来的 Agent（名字） */
  const [remoteSettingsName, setRemoteSettingsName] = useState<string | undefined>();
  /** 「编辑身份」弹窗正在改的 Agent */
  const [identityTarget, setIdentityTarget] = useState<Participant>();
  /** 房主从成员右键菜单打开的访客操作（续期、也让他进别的房间、移出）：对哪位、做哪个 */
  const [guestDialog, setGuestDialog] = useState<{
    participant: Participant;
    action: GuestMemberAction;
  }>();
  /** 本机 Agent 名字旁的设置入口（悬停成员行时出现）；写成函数而非组件，避免每次渲染重建按钮 */
  function agentSettingsButton(name: string) {
    const agent = localAgentFor(name);
    if (!agent) {
      const key = name.toLocaleLowerCase();
      const participant = participants.find(
        (item) => item.username.toLocaleLowerCase() === key && item.status !== "offline",
      );
      if (!joinedAgent(participant)) return null;
      return (
        <span className="guest-actions">
          <Tooltip content={t("设置（模型、思考强度）")}>
            <Pressable
              className="guest-actions-trigger agent-settings-trigger"
              aria-label={t("{0} 的设置", { 0: participant.username })}
              onClick={(event) => {
                event.stopPropagation();
                setRemoteSettingsName(participant.username);
              }}
              onKeyDown={stopActivationKeys}
            >
              <SettingsGlyph />
            </Pressable>
          </Tooltip>
        </span>
      );
    }
    return (
      <span className="guest-actions">
        <Tooltip content={t("设置（重启、停止、MCP 等）")}>
          <Pressable
            className="guest-actions-trigger agent-settings-trigger"
            aria-label={t("{0} 的设置", { 0: agent.name })}
            onClick={(event) => {
              event.stopPropagation();
              setSettingsAgentId(agent.id);
            }}
            onKeyDown={stopActivationKeys}
          >
            <SettingsGlyph />
          </Pressable>
        </Tooltip>
      </span>
    );
  }
  // 触屏长按房间行打开右键菜单（成员行、消息各自在面板里接）
  const longPress = useLongPress();
  // 接入默认名要避开房间现有成员（含离线）：服务端按房间大小写不敏感查重，撞名直接 409
  const takenAgentNames = useMemo(
    () =>
      new Set([
        ...participants
          .filter(
            (participant) =>
              participant.id !== rejoinAgent?.participantId || participant.status !== "offline",
          )
          .map((participant) => participant.username.toLocaleLowerCase()),
        ...local.agents.map((agent) => agent.name.toLocaleLowerCase()),
      ]),
    [participants, local.agents, rejoinAgent],
  );
  const selectedAgentCommand = useMemo(() => {
    if (!meta) return t("加载中…");
    return withServerUrl(
      agentCommandFor(meta, agentProvider, username, agentAccess, takenAgentNames),
      meta.httpUrl,
      shareAddress.selected?.url,
    );
  }, [agentAccess, agentProvider, meta, shareAddress.selected, takenAgentNames, username]);
  const showNotificationPrompt =
    messageNotifications !== "off" &&
    notificationPermission === "default" &&
    !notificationPromptDismissed;
  const currentRoom = useMemo(
    () => rooms.find((room) => room.id === currentRoomId),
    [currentRoomId, rooms],
  );
  const currentRoomName = currentRoom?.name ?? currentRoomId;
  const currentRoomWorkspace = currentRoom?.workspace;
  /** 没归档的房间：设置里「接入远端 Agent」选进哪个房间 */
  const liveRooms = useMemo(
    () =>
      rooms.filter((room) => !room.archivedAt).map((room) => ({ id: room.id, name: room.name })),
    [rooms],
  );
  // 桌面端内置终端；浏览器里是 undefined，不显示入口
  const desktopTerminal = useDesktopTerminal();
  const share = useShareSelection({ messages, currentRoomId, currentRoomName });

  /** 访客在这个房间自己那一行（成员列表里的）：期限、能不能看工作区文件以它为准，房主改了马上跟着变 */
  const guestSelfAccess = currentGuest
    ? participants.find(
        (participant) =>
          participant.username.toLocaleLowerCase() === currentGuest.username.toLocaleLowerCase(),
      )?.access
    : undefined;
  /** 访客在这个房间的期限：成员列表里自己那一行是最新的，没有就用会话里的 */
  const guestExpiresAt = currentGuest
    ? (guestSelfAccess?.expiresAt ?? currentGuest.expiresAt)
    : null;
  /**
   * 访客能不能看这个房间的工作区文件：按每次邀请设（成员列表里自己那一行最新，其次是会话里的）；
   * 对方是老版本 Server、两处都没有时，按房间设置里原来的「允许访客查看」
   */
  const guestShowFiles = currentGuest
    ? (guestSelfAccess?.showFiles ??
      currentGuest.showFiles ??
      Boolean(currentRoom?.workspaceFilesGuests))
    : false;
  /**
   * 访客点了「带入我的 Agent」：嵌在别人的桌面端里、桌面端接着这件事时交给它，由它弹一个面板选本机 Agent
   * 一步带进来；浏览器里、老版本桌面端里弹这一页自己的对话框（生成接入命令）
   */
  const bringAgentToDesktop = embedHost?.bringAgent === true;
  const openGuestAgentDialog = useCallback(() => {
    if (!currentGuest) return;
    if (bringAgentToDesktop) {
      announceBringAgent({
        roomId: currentRoomId,
        ...(currentRoom?.name ? { roomName: currentRoom.name } : {}),
        username: currentGuest.username,
        expiresAt: guestExpiresAt,
      });
      return;
    }
    setGuestAgentDialogOpen(true);
  }, [currentGuest, bringAgentToDesktop, currentRoomId, currentRoom?.name, guestExpiresAt]);

  /* 工作区面板（文件与 git 变更，只读）：房主总能打开；访客要邀请时允许了（房主可单独收回），服务端同样校验 */
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceCounts, setWorkspaceCounts] = useState<ReadonlyMap<string, number>>(new Map());
  const workspaceButtonRef = useRef<HTMLButtonElement>(null);
  /** 从任务卡片、成员菜单「看改动」打开时要切到的 Agent；nonce 让同一个 Agent 再点一次也生效 */
  const [workspaceFocus, setWorkspaceFocus] = useState<WorkspaceFocus>();
  const canViewWorkspace =
    Boolean(authToken) && (isOwner || Boolean(guestShowFiles && currentRoomWorkspace));
  useEffect(() => {
    if (telemetryReady && workspaceOpen && canViewWorkspace) reportTelemetryFeature("code_panel");
  }, [telemetryReady, workspaceOpen, canViewWorkspace]);
  useEffect(() => {
    if (telemetryReady && artifactsOpen) reportTelemetryFeature("artifacts_panel");
  }, [telemetryReady, artifactsOpen]);
  const workspaceRequest = useMemo(
    () => workspaceApi(base, currentRoomId, authToken),
    [base, currentRoomId, authToken],
  );
  const recordWorkspaceOverview = useCallback(
    (overview: WorkspaceOverview) =>
      setWorkspaceCounts((current) => {
        const count = overview.changeCount ?? 0;
        if (current.get(currentRoomId) === count) return current;
        return new Map(current).set(currentRoomId, count);
      }),
    [currentRoomId],
  );
  useEffect(() => {
    if (!canViewWorkspace) setWorkspaceOpen(false);
  }, [canViewWorkspace]);
  /** 「看改动」：打开「代码」面板并切到这个 Agent 最近的任务线（没有就看工作区） */
  function openWorkspaceFor(agent: string) {
    setArtifactsOpen(false);
    setWorkspaceFocus({ agent, nonce: Date.now() });
    setWorkspaceOpen(true);
  }
  // 顶栏「⎇ 分支」下拉：列这个仓库的任务目录，点一行在「代码」面板里打开
  const loadRoomWorktrees = useCallback(
    () => local.worktrees(currentRoomId),
    [local.worktrees, currentRoomId],
  );
  const loadWorkspaceDetail = useCallback(
    () => workspaceRequest("", { detail: "1" }) as Promise<WorkspaceOverview>,
    [workspaceRequest],
  );
  // 「任务目录」面板：从「⎇ 分支」下拉底部打开，和「代码」「产物」一样是大面板，同时只开一个
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const worktreesTriggerRef = useRef<HTMLButtonElement | null>(null);
  const canManageWorktrees = isOwner && local.enabled && Boolean(currentRoomWorkspace);
  const openWorktrees = useCallback((trigger: HTMLButtonElement) => {
    worktreesTriggerRef.current = trigger;
    setArtifactsOpen(false);
    setWorkspaceOpen(false);
    setWorktreesOpen(true);
  }, []);
  useEffect(() => {
    if (workspaceOpen || artifactsOpen) setWorktreesOpen(false);
  }, [workspaceOpen, artifactsOpen]);
  /*
   * 「进展」大面板：所有房间白板上的事项排成看板，从左侧栏「进展」图标、右侧「进展」顶上的「所有房间」打开，
   * 和「代码」「产物」「任务目录」同一种外壳、同时只开一个。两个入口都从全部房间看起（当前房间的在右侧栏就能看，rd #11057）；
   * nonce 让每次打开都从头来
   */
  const [progressPanel, setProgressPanel] = useState<{ nonce: number }>();
  const progressTriggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (workspaceOpen || artifactsOpen || worktreesOpen) setProgressPanel(undefined);
  }, [workspaceOpen, artifactsOpen, worktreesOpen]);
  // 换房间、或这个房间不再满足条件（不是本机房主、仓库被去掉）时收起
  useEffect(() => {
    setWorktreesOpen(false);
  }, [currentRoomId, canManageWorktrees]);
  const openWorkspaceSource = useCallback((source: string) => {
    setArtifactsOpen(false);
    setWorkspaceFocus({ source, nonce: Date.now() });
    setWorkspaceOpen(true);
  }, []);
  // 产物和聊天附件「用本机应用打开」「在访达中显示」：只给页面开在 Server 那台电脑上的本机房主
  const { enabled: localEnabled, mode: localMode, openAttachment } = local;
  const openAttachmentLocally = useMemo(
    () =>
      localEnabled && localMode === "local"
        ? (attachment: Attachment, mode: "open" | "reveal") =>
            openAttachment(currentRoomId, attachment.id, mode)
        : undefined,
    [currentRoomId, localEnabled, localMode, openAttachment],
  );

  // 消息、白板里的提交号和任务分支名：能看代码的人才变成链接，点了打开「代码」面板定位过去
  const workspaceRefs = useMemo(
    () =>
      canViewWorkspace && currentRoomWorkspace
        ? {
            resolver: new RefResolver(workspaceRequest),
            open: (target: RefTarget) => {
              setArtifactsOpen(false);
              setWorkspaceFocus(
                target.kind === "commit"
                  ? { source: "workspace", commit: target.hash, nonce: Date.now() }
                  : { source: target.source, nonce: Date.now() },
              );
              setWorkspaceOpen(true);
            },
          }
        : undefined,
    [canViewWorkspace, currentRoomWorkspace, workspaceRequest],
  );
  // 头部入口上的改动数：面板关着时不轮询，只在进房间和有新消息（Agent 多半刚改完）后查一次，最快 10 秒一次
  const workspaceCountFetched = useRef<{ roomId?: string; at: number }>({ at: 0 });
  const currentLatestSeq = currentRoom?.latestSeq;
  useEffect(() => {
    if (!canViewWorkspace || !currentRoomWorkspace || workspaceOpen) return;
    const last = workspaceCountFetched.current;
    const wait =
      last.roomId === currentRoomId ? Math.max(1500, last.at + 10_000 - Date.now()) : 300;
    const timer = window.setTimeout(() => {
      workspaceCountFetched.current = { roomId: currentRoomId, at: Date.now() };
      workspaceRequest("").then(
        (value) => recordWorkspaceOverview(value as WorkspaceOverview),
        () => undefined,
      );
    }, wait);
    return () => window.clearTimeout(timer);
  }, [
    canViewWorkspace,
    currentRoomId,
    currentRoomWorkspace,
    currentLatestSeq,
    recordWorkspaceOverview,
    workspaceOpen,
    workspaceRequest,
  ]);
  const workspaceChangeCount = currentRoomWorkspace ? (workspaceCounts.get(currentRoomId) ?? 0) : 0;
  const isLeadAgent = (participant: Participant) =>
    participant.type === "agent" &&
    currentRoom?.leadAgent?.toLocaleLowerCase() === participant.username.toLocaleLowerCase();
  // 主 Agent 被删掉后服务端不再派给它：输入框不再这么提示
  const currentLeadAgent = participants.find(isLeadAgent)?.username;
  const messageWindow = useMessageWindow({ messages });
  const { visibleLimit, setVisibleLimit, setExpandedTopicId, currentTopic, timeline } =
    messageWindow;
  // 「在做」超过 1 天没更新要标灰：房间整天没动静时也得重算，每 10 分钟走一次
  const [progressNow, setProgressNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setProgressNow(Date.now()), 10 * 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const progressGroups = useMemo(
    () =>
      buildProgress({
        roomId: currentRoomId,
        entries: whiteboard.values(),
        invocations: invocations.values(),
        messages,
        viewer: { username, isOwner },
        now: progressNow,
      }),
    [currentRoomId, whiteboard, invocations, messages, username, isOwner, progressNow],
  );

  useEffect(() => {
    notificationPreferencesRef.current = {
      messageNotifications,
      notificationSound,
      presenceNotifications,
    };
  }, [messageNotifications, notificationSound, presenceNotifications]);

  useEffect(() => {
    if (notificationPermission !== "denied" && notificationPermission !== "unsupported") return;
    // 局域网 http 这类地址浏览器一直拒绝，不是人关的：不改人的设置。开在客户端里时客户端替页面弹，
    // 在浏览器里设置页写明为什么收不到（见 system-notify.ts）
    if (systemNoticeSource() !== "page") return;
    setMessageNotifications("off");
    setPresenceNotifications(false);
    localStorage.setItem(storedMessageNotificationsKey, "off");
    localStorage.setItem(storedPresenceNotificationsKey, "false");
  }, [notificationPermission]);

  const hostTheme = embedHost?.theme;
  useEffect(() => {
    const root = document.documentElement;
    // 嵌在别人的桌面端里：跟那边的深浅色走（不改这里存着的主题设置）
    if (hostTheme) {
      root.dataset.theme = hostTheme;
      return;
    }
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      root.dataset.theme =
        themePreference === "system" ? (media?.matches ? "dark" : "light") : themePreference;
    };
    applyTheme();
    media?.addEventListener?.("change", applyTheme);
    return () => media?.removeEventListener?.("change", applyTheme);
  }, [hostTheme, themePreference]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.density = interfaceDensity;
    root.dataset.threadWidth = threadWidth;
    root.dataset.messageSize = messageSize;
    root.dataset.reduceMotion = String(reduceMotion);
  }, [interfaceDensity, messageSize, reduceMotion, threadWidth]);

  // 桌面端换了监听地址（开关「允许局域网设备访问」）或对外访问地址后 Server 重启、页面不刷新：
  // 切换完成时重取一次 meta 和候选地址，邀请链接和接入命令跟着换成新地址
  const desktopLan = useDesktopLan();
  const lanSettled =
    desktopLan && !desktopLan.state.restarting
      ? `${desktopLan.state.enabled}|${desktopLan.state.publicUrl ?? ""}`
      : undefined;
  const lastLanSettled = useRef(lanSettled);
  const [metaEpoch, setMetaEpoch] = useState(0);
  const refreshShareAddress = shareAddress.refresh;
  useEffect(() => {
    if (lanSettled === undefined) return;
    if (lastLanSettled.current !== undefined && lastLanSettled.current !== lanSettled) {
      setMetaEpoch((value) => value + 1);
      refreshShareAddress();
    }
    lastLanSettled.current = lanSettled;
  }, [lanSettled, refreshShareAddress]);
  // npm、开发模式在设置里改了对外访问地址（马上生效，Server 不重启）：同样重取 meta 和候选地址
  const runtimePublicUrl = local.publicUrl ? (local.publicUrl.url ?? "") : undefined;
  const lastRuntimePublicUrl = useRef(runtimePublicUrl);
  useEffect(() => {
    if (runtimePublicUrl === undefined) return;
    if (
      lastRuntimePublicUrl.current !== undefined &&
      lastRuntimePublicUrl.current !== runtimePublicUrl
    ) {
      setMetaEpoch((value) => value + 1);
      refreshShareAddress();
    }
    lastRuntimePublicUrl.current = runtimePublicUrl;
  }, [runtimePublicUrl, refreshShareAddress]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    fetch(`${base}/api/meta`, {
      signal: controller.signal,
      ...(ownerToken ? { headers: { Authorization: `Bearer ${ownerToken}` } } : {}),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Server returned ${response.status}`);
        return (await response.json()) as MetaResponse;
      })
      .then((next) => {
        if (!cancelled) setMeta(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setConnectionState("offline");
        setError(
          controller.signal.aborted
            ? t("等待 Hive Server 响应超时，请确认服务已启动并检查网络。")
            : t("无法连接 Hive Server。请确认服务已启动并检查网络：{0}", {
                0: reason instanceof Error ? reason.message : String(reason),
              }),
        );
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [base, ownerToken, metaEpoch]);

  const scroll = useMessageScroll({ messages, username, timeline });
  const { setPendingNewMessages, setShowJumpToBottom, nearBottomRef } = scroll;
  const earlierMessages = useEarlierMessages({
    roomId: currentRoomId,
    base,
    authToken,
    messages,
    messagesLoaded: room.messagesLoaded,
    setMessages,
    firstSeq: room.firstSeq,
    setFirstSeq: room.setFirstSeq,
    roomEpochRef: room.roomEpochRef,
    hiddenCount: messageWindow.hiddenCount,
    earlierTopicCount: messageWindow.earlierTopicCount,
    setVisibleLimit,
    captureScrollAnchor: scroll.captureScrollAnchor,
  });

  // 插件：当前房间能用的面板和 / 命令；批准、撤销后 Server 推 plugins.changed，重新取并卸掉失效的面板
  const [pluginsVersion, setPluginsVersion] = useState(0);
  const onPluginsChanged = useCallback(() => setPluginsVersion((value) => value + 1), []);
  const plugins = useRoomPlugins({
    base,
    authToken,
    roomId: currentRoomId,
    version: pluginsVersion,
  });
  const pluginsRef = useRef(plugins);
  pluginsRef.current = plugins;
  const hasPluginPanels = plugins.some((plugin) => plugin.panels.length > 0);
  const [activePluginPanel, setActivePluginPanel] = useState<PluginPanelKey>();
  const [pluginCommand, setPluginCommand] = useState<PluginCommandDispatch>();
  const pluginCommandNonce = useRef(0);
  // 插件被撤销（或这个房间还没加载出插件）：「插件」标签页跟着消失，先显示成员，记下的选择不动
  const sidePanelTab: SidePanelTab =
    roomSide.tab === "plugins" && !hasPluginPanels ? "members" : roomSide.tab;
  /** 输入框里的 /命令：认出是插件声明的就交给它的面板，不当消息发出去 */
  const interceptPluginCommand = useCallback((content: string) => {
    const match = matchPluginCommand(content, pluginsRef.current);
    if (!match) return false;
    const key = pluginPanelKey(match.plugin.id, match.panel);
    pluginCommandNonce.current += 1;
    setActivePluginPanel(key);
    setPluginCommand({
      key,
      name: match.name,
      args: match.args,
      nonce: pluginCommandNonce.current,
    });
    setSidePanelTab("plugins");
    setMembersCollapsed(false);
    if (window.matchMedia?.("(max-width: 1100px)").matches) setMobilePanel("members");
    return true;
  }, []);

  // 这个页面里发出过消息：统计的首次告知等到这时（或页面开了一会儿）再出
  const [messageSent, setMessageSent] = useState(false);
  const markMessageSent = useCallback(() => setMessageSent(true), []);
  // 自己发的消息先显示在列表末尾，等 Server 确认后换成正式消息
  const pendingMessages = usePendingMessages({
    socketRef: room.socketRef,
    messages,
    username,
    roomId: currentRoomId,
  });
  pendingRef.current = pendingMessages;
  const composer = useComposer({
    username,
    currentRoomId,
    participants,
    messages,
    invocations,
    autoSaveDraft,
    sendShortcut: composerSendShortcut,
    richComposer,
    currentLeadAgent,
    base,
    authToken,
    socketRef: room.socketRef,
    pending: pendingMessages,
    interceptCommand: interceptPluginCommand,
    onSent: markMessageSent,
  });
  const { draft, setMentionContext, setComposerPreview, appendMention } = composer;
  /** 插件的 composer.insert：接在已有草稿后面另起一行，不替人发送 */
  const { setDraft: setComposerDraft, textareaRef: composerTextareaRef } = composer;
  const insertPluginText = useCallback(
    (text: string) => {
      setComposerDraft((current) => (current.trim() ? `${current.trimEnd()}\n${text}` : text));
      window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [setComposerDraft, composerTextareaRef],
  );

  const closeMobilePanel = useCallback((restoreFocus = true) => {
    setMobilePanel(undefined);
    if (restoreFocus) {
      window.requestAnimationFrame(() => lastPanelTriggerRef.current?.focus());
    }
  }, []);

  const openMobilePanel = useCallback((panel: MobilePanel, trigger: HTMLButtonElement) => {
    lastPanelTriggerRef.current = trigger;
    setMobilePanel(panel);
  }, []);

  const [gotoNotice, setGotoNotice] = useState<string>();
  const jump = useMessageJump({
    messages,
    messagesLoaded: room.messagesLoaded,
    setMessages,
    meta,
    authToken,
    base,
    currentRoomId,
    currentRoomIdRef,
    currentTopic,
    visibleLimit,
    setVisibleLimit,
    setExpandedTopicId,
    setOpenMachineIds,
    setExpandedChatterIds,
    closeMobilePanel,
    setError,
    setGotoNotice,
    scroll,
    timeline,
    prunedThrough: room.prunedThrough,
  });
  const {
    setHighlightedMessageId,
    setPendingJumpId,
    setCrossRoomJumpId,
    setCrossRoomJump,
    jumpToMessage,
    locateProgress,
    locateAttention,
    locateMessage,
  } = jump;
  const locateMessageRef = useRef(locateMessage);
  locateMessageRef.current = locateMessage;
  const locateMessageFromMarkdown = useCallback(
    (target: { messageId: string; messageSeq: number }) => {
      void locateMessageRef.current(target);
    },
    [],
  );

  const dockPreview = useCallback(
    (attachment: Attachment, origin: { senderId: string; seq: number }) => {
      // 窄屏右侧栏是抽屉：停靠着预览时由样式让它一直显示，不走抽屉的开关
      setDockedPreview({ roomId: currentRoomIdRef.current, attachment, ...origin });
    },
    [],
  );
  const closeDockedPreview = useCallback(() => setDockedPreview(undefined), []);
  const previewDocked = Boolean(dockedPreview && !dockedPreview.popped);
  // 两侧栏可拖宽：默认宽度即最小宽度，记在本机。右边那一列没了成员栏（收起了、也没停着预览）时房间栏不用给它让位置，
  // 条件同下面 workspace 的 members-collapsed
  const { widths: panelWidths, resize: resizePanel } = usePanelWidths({
    membersColumnHidden: membersCollapsed && !previewDocked,
  });
  // 停靠的文件出了新版本：同一个人在本房间后来又发了同名文件，取最新那份
  const dockedNewerVersion = useMemo(() => {
    if (!dockedPreview) return undefined;
    let newest: { attachment: Attachment; seq: number } | undefined;
    for (const message of messages) {
      if (
        message.roomId !== dockedPreview.roomId ||
        message.senderId !== dockedPreview.senderId ||
        message.seq <= (newest?.seq ?? dockedPreview.seq) ||
        message.deletedAt
      )
        continue;
      const match = message.attachments?.find(
        (item) => item.name === dockedPreview.attachment.name,
      );
      if (match) newest = { attachment: match, seq: message.seq };
    }
    return newest;
  }, [dockedPreview, messages]);
  // 停靠着的文件所在的消息被保留设置删了：附件跟着删，预览里说清楚，不报「无法读取」
  const dockedGoneText =
    dockedPreview &&
    dockedPreview.roomId === currentRoomId &&
    room.prunedThrough !== undefined &&
    dockedPreview.seq <= room.prunedThrough
      ? t("附件已按保留设置删除。")
      : undefined;
  const dockedNewerNotice = dockedNewerVersion && (
    <Tooltip content={t("换成最新发的 {0}", { 0: dockedPreview?.attachment.name ?? "" })}>
      <Button
        size="sm"
        className="file-preview-newer"
        onClick={() =>
          setDockedPreview(
            (current) =>
              current && {
                ...current,
                attachment: dockedNewerVersion.attachment,
                seq: dockedNewerVersion.seq,
              },
          )
        }
      >
        {t("有新版本")}
      </Button>
    </Tooltip>
  );

  useEffect(() => {
    if (!mobilePanel) return;
    window.requestAnimationFrame(() => {
      if (mobilePanel === "members") membersCloseRef.current?.focus();
      if (mobilePanel === "rooms") roomsCloseRef.current?.focus();
    });
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 从抽屉里打开的弹窗盖在上面时，Esc 先交给弹窗关：抽屉这时收起会让弹窗重渲染、
      // 它自己的 Esc 监听在这次按键里被换掉，弹窗就关不上了
      if (
        document.querySelector("dialog[open], [aria-modal='true'], .app-dialog-layer, .sheet-panel")
      )
        return;
      closeMobilePanel();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [closeMobilePanel, mobilePanel]);

  // 附近的 SuperHive 发来的邀请和申请：只给房主页面，右上角弹卡片
  const nearbyOffers = useNearbyOffers(
    base,
    isOwner && !guest ? authToken : undefined,
    isOwner && !guest ? username : undefined,
  );

  const sharingBlocked = lanBlocksSharing({
    localMode: local.mode,
    lan: desktopLan,
    advertisedUrl: meta?.httpUrl,
  });
  /** 邀请 / 接入弹窗里的「去打开局域网访问」：关掉弹窗，打开设置「设备」页，开关在最上面 */
  const lanBlocked = sharingBlocked
    ? {
        openSettings: () => {
          setInviteDialogOpen(false);
          setAgentDialogOpen(false);
          setImDialogOpen(false);
          setSettingsTab("devices");
          setSettingsOpen(true);
          revealLanSwitch();
        },
      }
    : undefined;

  const closeAgentDialog = useCallback(() => {
    setAgentDialogOpen(false);
    window.requestAnimationFrame(() => agentDialogTriggerRef.current?.focus());
  }, []);

  const openAgentDialog = useCallback((trigger: HTMLButtonElement) => {
    setRejoinAgent(undefined);
    agentDialogTriggerRef.current = trigger;
    agentDialogReturnFocusRef.current = undefined;
    setAgentStep(1);
    setAgentProviderChosen(false);
    setAgentConnected(false);
    setCommandCopied(false);
    setCopyError(undefined);
    setAgentDialogOpen(true);
  }, []);

  function removedAgentFor(participant: Participant) {
    if (
      !isOwner ||
      !local.enabled ||
      participant.type !== "agent" ||
      participant.status !== "offline" ||
      participant.access ||
      localAgentFor(participant.username)
    )
      return undefined;
    return local.removedAgents?.find(
      (agent) => agent.name.toLocaleLowerCase() === participant.username.toLocaleLowerCase(),
    );
  }

  function openRejoinAgent(participant: Participant, trigger?: HTMLButtonElement) {
    const removed = removedAgentFor(participant);
    if (!removed || !local.canManage) return;
    if (trigger) agentDialogTriggerRef.current = trigger;
    agentDialogReturnFocusRef.current = undefined;
    setRejoinAgent({ ...removed, name: participant.username, participantId: participant.id });
    setAgentProvider(removed.provider);
    setAgentProviderChosen(true);
    setAgentAccess(removed.cwd ? "full" : "read-only");
    setAgentStep(2);
    setAgentConnected(false);
    setCommandCopied(false);
    setCopyError(undefined);
    setAgentDialogOpen(true);
  }

  async function hideRemovedMember(participant: Participant) {
    try {
      await local.hideMember(participant.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function memberRecoveryActions(participant: Participant) {
    if (
      !isOwner ||
      !local.canManage ||
      participant.type !== "agent" ||
      participant.status !== "offline" ||
      participant.access
    )
      return null;
    const agent = localAgentFor(participant.username);
    const removed = removedAgentFor(participant);
    const startable = agent && (agent.status === "stopped" || agent.status === "crashed");
    return agent ? (
      startable ? (
        <span className="member-recovery-actions">
          <Button
            size="sm"
            aria-label={t("启动 {0}", { 0: participant.username })}
            onClick={() =>
              void local
                .act(agent.id, "start")
                .catch((reason: unknown) =>
                  setError(reason instanceof Error ? reason.message : String(reason)),
                )
            }
          >
            {t("启动")}
          </Button>
        </span>
      ) : (
        // 正在启动：一直显示一行小字，不用悬停才看得到，也不是一个点不了的按钮
        <span className="member-recovery-actions pending">{t("正在启动…")}</span>
      )
    ) : removed ? (
      <span className="member-recovery-actions">
        <Button
          size="sm"
          aria-label={t("重新接入 {0}", { 0: participant.username })}
          onClick={(event) => openRejoinAgent(participant, event.currentTarget)}
        >
          {t("重新接入")}
        </Button>
        <IconButton
          size="sm"
          label={t("从列表隐藏 {0}", { 0: participant.username })}
          tooltip={t("从列表隐藏")}
          onClick={() => void hideRemovedMember(participant)}
        >
          <Icon name="close" size={14} />
        </IconButton>
      </span>
    ) : null;
  }

  const goToAgentStep = useCallback((step: AgentSetupStep) => {
    setAgentStep(step);
    setCommandCopied(false);
    setCopyError(undefined);
    window.requestAnimationFrame(() => agentStepHeadingRef.current?.focus());
  }, []);

  const chooseAgentAccess = useCallback((access: AgentAccessMode) => setAgentAccess(access), []);
  useEffect(() => {
    if (!agentDialogOpen) return;
    window.requestAnimationFrame(() => {
      // 从设置回来的：焦点回到当时点的按钮（例如卡片上的齿轮），找不到再落在「关闭」上
      const back = agentDialogReturnFocusRef.current;
      agentDialogReturnFocusRef.current = undefined;
      const trigger = back ? document.querySelector<HTMLElement>(`.agent-dialog ${back}`) : null;
      (trigger ?? agentDialogCloseRef.current)?.focus();
    });

    const handleDialogKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeAgentDialog();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = agentDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], details, [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleDialogKeyDown);
    return () => window.removeEventListener("keydown", handleDialogKeyDown);
  }, [agentDialogOpen, closeAgentDialog]);

  const closeRoomDialog = useCallback(() => {
    setRoomDialog(undefined);
    setArchiveConfirmOpen(false);
    setClearConfirmOpen(false);
    setDeleteConfirmOpen(false);
    window.requestAnimationFrame(() => roomDialogTriggerRef.current?.focus());
  }, []);

  const openRoomDialog = useCallback(
    (
      dialog: { mode: "create" } | { mode: "manage"; room: RoomSummary },
      trigger: HTMLButtonElement,
    ) => {
      roomDialogTriggerRef.current = trigger;
      setRoomDialogError(undefined);
      setArchiveConfirmOpen(false);
      setClearConfirmOpen(false);
      setDeleteConfirmOpen(false);
      setRoomDialogId(dialog.mode === "manage" ? dialog.room.id : "");
      setRoomDialogName(dialog.mode === "manage" ? dialog.room.name : "");
      setRoomDialogWorkspace(dialog.mode === "manage" ? (dialog.room.workspace ?? "") : "");
      setRoomDialogLead(dialog.mode === "manage" ? leadChoiceOf(dialog.room) : "");
      setRoomDialog(dialog);
    },
    [],
  );

  useEffect(() => {
    if (!roomDialog) return;
    window.requestAnimationFrame(() => roomDialogCloseRef.current?.focus());

    const handleRoomDialogKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRoomDialog();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = roomDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input, [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleRoomDialogKeyDown);
    return () => window.removeEventListener("keydown", handleRoomDialogKeyDown);
  }, [closeRoomDialog, roomDialog]);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setRuntimesFocus(undefined);
    // 上次从侧栏点过来定位的那一行不再记着：下次正常打开设置不滚过去、不抢焦点
    setRemoteJoinFocus(undefined);
    if (returnToAgentDialogRef.current) {
      // 从接入弹窗跳过来的：回到接入弹窗原来那一步，刚装好、改好的 Agent 接着接入
      returnToAgentDialogRef.current = false;
      setAgentDialogOpen(true);
      return;
    }
    window.requestAnimationFrame(() => returnFocus(settingsTriggerRef.current));
  }, []);

  /** 接入 Agent 弹窗里的「安装、升级或调整配置」：先收起接入弹窗，打开设置的「Agent 运行时」 */
  const openRuntimeSettings = useCallback(
    (provider: SelectableAgentProvider | undefined, returnFocus?: string) => {
      setAgentDialogOpen(false);
      returnToAgentDialogRef.current = true;
      agentDialogReturnFocusRef.current = returnFocus;
      setRuntimesFocus(provider);
      setSettingsTab("runtimes");
      setSettingsOpen(true);
    },
    [],
  );

  /** 设置里的「打开 MCP 与技能管理」：关掉设置，打开大面板 */
  const openRuntimeHub = useCallback(() => {
    returnToAgentDialogRef.current = false;
    setSettingsOpen(false);
    setRuntimesFocus(undefined);
    setRuntimeHubFocus(undefined);
    setRuntimeHubOpen(true);
  }, []);

  /** 设置里的「查看全部 Agent」：关掉设置，打开成员面板（本机 Agent 在那里管理） */
  const openMembersFromSettings = useCallback(() => {
    returnToAgentDialogRef.current = false;
    setSettingsOpen(false);
    setRuntimesFocus(undefined);
    setSidePanelTab("members");
    setMembersCollapsed(false);
    if (window.matchMedia?.("(max-width: 1100px)").matches) setMobilePanel("members");
  }, []);

  /** 大面板里点 CLI 名字：去设置「Agent 运行时」里那个 CLI 的配置 */
  const jumpFromRuntimeHub = useCallback((provider: SelectableAgentProvider) => {
    setRuntimeHubOpen(false);
    setRuntimesFocus(provider);
    setSettingsTab("runtimes");
    setSettingsOpen(true);
  }, []);

  /** 输入框下的「发送 · 换行」提示：打开设置「聊天与输入」，定位到「发送消息」 */
  const openSendSettings = useCallback(() => {
    setSettingsTab("chat");
    setSettingsOpen(true);
    const focusShortcut = (tries: number) => {
      const target = document.querySelector<HTMLElement>(
        '#settings-send-shortcut [role="radio"][aria-checked="true"]',
      );
      if (target) {
        // 等设置弹窗自己的「打开时聚焦」做完，再把焦点放到当前选中的发送方式上
        window.setTimeout(() => {
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }, 30);
      } else if (tries > 0) window.requestAnimationFrame(() => focusShortcut(tries - 1));
    };
    window.requestAnimationFrame(() => focusShortcut(10));
  }, []);

  /** 调用状态里的「可能需要配置代理」：打开设置「这台电脑」，定位到「网络代理」 */
  const openProxySettings = useCallback(() => {
    setSettingsTab("computer");
    setSettingsOpen(true);
    const focusProxy = (tries: number) => {
      const target = document.querySelector<HTMLElement>(
        '#settings-network-proxy [role="radio"][aria-checked="true"]',
      );
      if (target) {
        window.setTimeout(() => {
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }, 30);
      } else if (tries > 0) window.requestAnimationFrame(() => focusProxy(tries - 1));
    };
    // 网络代理的设置要先从 Server 读回来才显示，多等几帧
    window.requestAnimationFrame(() => focusProxy(60));
  }, []);

  /** 统计首次告知里的「去设置里关闭」：打开设置「这台电脑」，定位到「匿名使用统计」开关 */
  const openTelemetrySettings = useCallback(() => {
    setSettingsTab("computer");
    setSettingsOpen(true);
    const focusSwitch = (tries: number) => {
      const target = document.querySelector<HTMLElement>('#settings-telemetry [role="switch"]');
      if (target) {
        window.setTimeout(() => {
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }, 30);
      } else if (tries > 0) window.requestAnimationFrame(() => focusSwitch(tries - 1));
    };
    // 统计状态要先从 Server 读回来才显示，多等几帧
    window.requestAnimationFrame(() => focusSwitch(60));
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    window.requestAnimationFrame(() => settingsCloseRef.current?.focus());

    const handleSettingsKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSettings();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = settingsDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleSettingsKeyDown);
    return () => window.removeEventListener("keydown", handleSettingsKeyDown);
  }, [closeSettings, settingsOpen]);

  /** 换本机的当前房间；主窗口右边放着别人的房间时不动它（房间被归档、删掉时自动换的走这个） */
  const switchRoomInPlace = useCallback(
    (roomId: string) => {
      if (roomId === currentRoomId) return;
      // 访客只能待在他能进的房间；这里还不知道的先问一遍 Server
      if (guest && !guestRoomsRef.current.some((item) => item.roomId === roomId)) {
        pendingGuestRoomRef.current = roomId;
        setGuestRefresh((value) => value + 1);
        return;
      }
      // 右边放着别人的房间时本机的当前房间没在看，不算读过
      if (!remoteShown) markRoomRead(currentRoomId);
      const cachedScroll = room.activateRoom(roomId, {
        scrollTop: scroll.messageListRef.current?.scrollTop ?? 0,
        nearBottom: nearBottomRef.current,
        visibleLimit,
      });
      scroll.restoreRoomScroll(cachedScroll);
      setHighlightedMessageId(undefined);
      setPendingJumpId(undefined);
      setPendingNewMessages(0);
      setError(undefined);
      setMentionContext(undefined);
      setVisibleLimit(cachedScroll?.visibleLimit ?? 25);
      setShowJumpToBottom(false);
      setCurrentRoomId(roomId);
      closeMobilePanel(false);
      // 右键菜单说的是原来那个房间里的成员 / 房间，切走就关
      setContextMenu(undefined);
    },
    [
      closeMobilePanel,
      currentRoomId,
      markRoomRead,
      remoteShown,
      room.activateRoom,
      scroll.restoreRoomScroll,
      visibleLimit,
    ],
  );
  /** 人点了本机的房间（侧栏、搜索、提醒、通知）：右边放着别人的房间时先切回本机 */
  const switchRoom = useCallback(
    (roomId: string) => {
      showLocalRoom();
      switchRoomInPlace(roomId);
    },
    [showLocalRoom, switchRoomInPlace],
  );

  // 房主给访客「也让他进…」时能选的房间
  const guestRoomChoices = useMemo(
    () =>
      isOwner
        ? rooms
            .filter((item) => !item.archivedAt)
            .map((item) => ({ id: item.id, name: item.name || item.id }))
        : [],
    [isOwner, rooms],
  );

  // 访客在这个页面里又兑换了一个房间（地址栏换成别的邀请链接）：入口页给了新的身份，切到刚加入的房间
  const guestPropRef = useRef(guest);
  useEffect(() => {
    if (!guest || guestPropRef.current === guest) return;
    guestPropRef.current = guest;
    const next = guestRoomsOf(guest);
    guestRoomsRef.current = next;
    setGuestRooms(next);
    if (guest.roomId !== currentRoomIdRef.current) switchRoom(guest.roomId);
  }, [guest, switchRoom]);

  // 侧栏的房间变了（别处加了房间、某个房间结束了）：重新取一遍各房间的期限和权限
  const switchRoomRef = useRef(switchRoom);
  switchRoomRef.current = switchRoom;
  const guestToken = guest?.token;
  const guestRoomKey = guestToken
    ? rooms
        .map((item) => item.id)
        .sort()
        .join(",")
    : "";
  useEffect(() => {
    if (!guestToken || !guestRoomKey) return;
    const controller = new AbortController();
    void fetchAccess(base, guestToken, controller.signal)
      .then((access) => {
        // 一个房间都进不了时实时通道会说（SESSION_EXPIRED / SESSION_REVOKED），这里不管
        if (access.role !== "guest") return;
        const next = guestRoomsOf(access);
        guestRoomsRef.current = next;
        setGuestRooms(next);
        const pending = pendingGuestRoomRef.current;
        pendingGuestRoomRef.current = undefined;
        if (pending && next.some((item) => item.roomId === pending)) switchRoomRef.current(pending);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [base, guestRefresh, guestRoomKey, guestToken]);

  // 切回房间：停靠的预览按房间记着，照旧停靠在右侧栏（放大的弹窗收回侧栏，不突然盖住页面）。
  // 窄屏的右侧栏是盖在对话上的抽屉，切回来不自动弹出，和以前一样收起
  useEffect(() => {
    const narrow = window.matchMedia?.("(max-width: 1100px)").matches;
    setDockedPreview((current) =>
      !current || narrow ? undefined : current.popped ? { ...current, popped: false } : current,
    );
  }, [currentRoomId, setDockedPreview]);

  useEffect(() => {
    localStorage.setItem(storedRoomKey, currentRoomId);
    if (roomIdFromHash() === currentRoomId) return;
    window.history.replaceState(window.history.state, "", `#${currentRoomId}`);
  }, [currentRoomId]);

  useEffect(() => {
    const handleHashChange = () => {
      const roomId = roomIdFromHash();
      if (roomId) switchRoom(roomId);
      else window.history.replaceState(window.history.state, "", `#${currentRoomId}`);
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, [currentRoomId, switchRoom]);

  useEffect(() => {
    if (messages.length > 0 && !remoteShown) markRoomRead(currentRoomId);
  }, [currentRoomId, markRoomRead, messages, remoteShown]);
  // 页面在后台时来的消息不算读过（见 markRoomRead），回到前台正看着这个房间时补记
  useEffect(() => {
    if (remoteShown) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") markRoomRead(currentRoomId);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [currentRoomId, markRoomRead, remoteShown]);
  // 切到右边别人的房间：本机铺在对话区上的面板（代码、产物、任务目录、进度总览）和右侧栏抽屉收起来，
  // 不然它们一直盖在那一块上，桌面端只好一直藏着对方的页面
  const remoteShownOrigin = remoteShown?.origin;
  useEffect(() => {
    if (!remoteShownOrigin) return;
    setWorkspaceOpen(false);
    setArtifactsOpen(false);
    setWorktreesOpen(false);
    setProgressPanel(undefined);
    setMobilePanel((current) => (current === "members" ? undefined : current));
  }, [remoteShownOrigin]);
  // 对方页面顶栏的「收起左侧栏」：切的是这边的左侧栏；窄窗口里左侧栏是抽屉，打开 / 关上抽屉
  const onRemoteSidebarToggle = remote.remote?.onSidebarToggle;
  useEffect(() => {
    if (!onRemoteSidebarToggle) return;
    return onRemoteSidebarToggle(() => {
      if (window.matchMedia?.("(max-width: 720px)").matches) {
        setMobilePanel((current) => (current === "rooms" ? undefined : "rooms"));
        return;
      }
      animateLayout(() =>
        setRoomsCollapsed((current) => {
          localStorage.setItem(storedRoomsCollapsedKey, String(!current));
          return !current;
        }),
      );
    });
  }, [onRemoteSidebarToggle]);

  const todosApi = useMemo(
    () => todoApi(base, authToken, currentRoomId, username),
    [base, authToken, currentRoomId, username],
  );
  const recordingTodoRef = useRef(new Set<string>());
  async function recordMessageTodo(message: ChatMessage) {
    if (recordingTodoRef.current.has(message.id)) return;
    recordingTodoRef.current.add(message.id);
    try {
      await todosApi.add(todoFromMessage(message));
      if (currentRoomIdRef.current === message.roomId) {
        setSidePanelTab("whiteboard");
        setMobilePanel("members");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      recordingTodoRef.current.delete(message.id);
    }
  }

  const actions = useMessageActions({
    socketRef: room.socketRef,
    setError,
    authToken,
    base,
    username,
  });
  const {
    setPendingAnswers,
    setRecallCandidateId,
    retryInvocation,
    dismissInvocations,
    stopInvocation,
    extendAgentBudget,
    removeWhiteboardEntry,
    startNewTopic,
  } = actions;
  useRoomConnection({
    meta,
    username,
    authToken,
    base,
    currentRoomId,
    room,
    refreshRooms,
    // 房间被归档、删掉时自动换房间：不把人从右边别人的房间拉回来；点了通知才切回本机
    switchRoom: switchRoomInPlace,
    showRoom: switchRoom,
    roomName: (roomId) => rooms.find((item) => item.id === roomId)?.name,
    upsertRoom,
    setRooms,
    onAccessLost,
    setConnectionState,
    setError,
    setArtifactsEpoch,
    setPendingNewMessages,
    setRecallCandidateId,
    setWorktreeNotices,
    worktreeNoticeVersion,
    setPendingAnswers,
    notificationPreferencesRef,
    slowOpsRef,
    pendingRef,
    setIncidentAttention,
    onPluginsChanged,
    attentionRef,
    globalEventsRef,
  });

  const {
    mentionMessages,
    activeInvocations,
    setActiveInvocations,
    invocationMessages,
    setInvocationMessages,
    mergeInvocation,
    onlineInvocationIds,
    loadUsage,
    refreshMentions,
    refreshTasks,
    searchMessages,
    loadSearchMembers,
    unreadMentionCount,
    taskCounts,
    roomTaskCounts,
    markMentionsRead,
    schedules,
    whiteboardOverview,
  } = useActivityData({
    base,
    meta,
    authToken,
    username,
    currentRoomId,
    readState,
    attentionRef,
    globalEventsRef,
  });
  // 切换语言：已经收到的消息、任务、定时按新语言重新显示服务端写的文字
  useEffect(() => {
    const relocalize = <T,>(map: ReadonlyMap<string, T>) =>
      new Map([...map].map(([id, value]) => [id, localizeServerPayload(value)]));
    setMessages((current) => localizeServerPayload(current));
    setInvocations(relocalize);
    setActiveInvocations(relocalize);
    schedules.relocalize();
    setInvocationMessages(relocalize);
  }, [locale]);

  function openActivity(view: ActivityView, trigger?: HTMLElement | null) {
    activityTriggerRef.current = trigger ?? null;
    closeMobilePanel(false);
    setIncidentsView(undefined);
    setSchedulesOpen(false);
    setActivityView(view);
    if (view === "mentions") void refreshMentions().catch(() => undefined);
    if (view === "tasks") void refreshTasks().catch(() => undefined);
  }

  /** 打开「进展」大面板（开着时再点入口就关上）；关上后焦点回到点的那个按钮 */
  function toggleProgress(trigger: HTMLElement | null) {
    if (progressPanel) {
      closeProgress();
      return;
    }
    progressTriggerRef.current = trigger;
    closeMobilePanel(false);
    setWorkspaceOpen(false);
    setArtifactsOpen(false);
    setWorktreesOpen(false);
    setProgressPanel({ nonce: Date.now() });
    void whiteboardOverview.refresh().catch(() => undefined);
  }

  function closeProgress() {
    setProgressPanel(undefined);
    const trigger = progressTriggerRef.current;
    window.requestAnimationFrame(() => trigger?.focus());
  }

  /** 侧栏「进展」入口上的数：所有没归档房间的阻塞、进行中 */
  const progressCounts = useMemo(
    () => overviewCounts(whiteboardOverview.entries.values(), rooms),
    [rooms, whiteboardOverview.entries],
  );

  /** 「进展」里点一条：跳到那个房间里登记它的那条消息；没记消息的打开那个房间右侧栏的「进展」 */
  function openWhiteboardEntry(entry: WhiteboardEntry) {
    if (entry.messageId) {
      openRoomMessage(entry.roomId, entry.messageId, entry.messageSeq);
      return;
    }
    if (entry.roomId !== currentRoomId) switchRoom(entry.roomId);
    setSidePanelTab("whiteboard");
    // 窄屏右侧栏是抽屉：拉出来才看得到
    if (window.matchMedia?.("(max-width: 1100px)").matches) setMobilePanel("members");
  }

  function closeActivity() {
    setActivityView(undefined);
    activityTriggerRef.current?.focus();
  }

  /** 搜索、提及里点一条：带着序号，没载入的旧消息先补拉再跳（以前同房间的直接没反应） */
  function openMessage(message: ChatMessage) {
    openRoomMessage(message.roomId, message.id, message.seq);
  }

  function openRoomMessage(roomId: string, messageId: string, messageSeq?: number) {
    if (roomId === currentRoomId) {
      if (messageSeq !== undefined && !messages.some((message) => message.id === messageId))
        void locateMessage({ messageId, messageSeq });
      else jumpToMessage(messageId);
      return;
    }
    if (messageSeq === undefined) setCrossRoomJumpId(messageId, roomId);
    else setCrossRoomJump({ roomId, messageId, messageSeq });
    switchRoom(roomId);
  }

  function openSchedules(trigger?: HTMLElement | null) {
    schedulesTriggerRef.current = trigger ?? null;
    closeMobilePanel(false);
    setActivityView(undefined);
    setIncidentsView(undefined);
    setSchedulesOpen(true);
    schedules.markSeen();
    void schedules.refresh().catch(() => undefined);
  }

  function closeSchedules(restoreFocus = true) {
    setSchedulesOpen(false);
    if (restoreFocus) schedulesTriggerRef.current?.focus();
  }

  // 成员列表里点 Agent：有等你回答、等你放行、等你决定的先跳过去，否则跳到它在做的事；短时间内再点同一个，循环到下一条
  const agentTasksByName = useMemo(() => {
    // 跨房间的在办调用 + 当前房间实时的（后者更新，同一条以它为准）
    const all = [...activeInvocations.values(), ...invocations.values()];
    const byName = new Map<string, Invocation[]>();
    for (const name of new Set(all.map((invocation) => invocation.agentName.toLocaleLowerCase()))) {
      const tasks = agentTasks(all, name, currentRoomId, { username, isOwner });
      if (tasks.length) byName.set(name, tasks);
    }
    return byName;
  }, [activeInvocations, invocations, currentRoomId, username, isOwner]);
  const lastAgentTaskRef = useRef<{ agent: string; id: string; at: number } | undefined>(undefined);
  function agentTaskSummary(name: string) {
    const tasks = agentTasksByName.get(name.toLocaleLowerCase());
    if (!tasks) return undefined;
    const first = tasks[0]!;
    const attention = agentTaskAttention(first, { username, isOwner });
    return {
      count: tasks.length,
      seq: taskMessageSeq(first),
      roomName: first.roomId === currentRoomId ? undefined : roomNameOf(first.roomId),
      // 停下在等人：悬停提示写明是等你回答、等你放行还是等你决定（访客看别人的提问写「等 Bob 回答」）
      ...(attention
        ? {
            attention:
              attention === "question"
                ? awaitingAnswerLabel(answerAwaits(first, { username, isOwner }))
                : attentionLabels[attention],
          }
        : {}),
      // 名字旁的计时：正在执行的那一轮从开始算起（当前房间的优先）
      runningSince: (() => {
        const running = tasks.find(isRunningTask);
        return running ? (running.startedAt ?? running.createdAt) : undefined;
      })(),
    };
  }
  function taskMessageSeq(invocation: Invocation) {
    return (
      messages.find((message) => message.id === invocation.messageId)?.seq ??
      invocationMessages.get(invocation.messageId)?.seq
    );
  }
  function openAgentTask(name: string) {
    const key = name.toLocaleLowerCase();
    const tasks = agentTasksByName.get(key);
    if (!tasks) return;
    const last = lastAgentTaskRef.current;
    const index = nextAgentTaskIndex(
      tasks,
      last?.agent === key && Date.now() - last.at < 30_000 ? last.id : undefined,
    );
    const task = tasks[index]!;
    lastAgentTaskRef.current = { agent: key, id: task.id, at: Date.now() };
    if (tasks.length > 1) {
      setGotoNotice(
        t("@{0} 在办的第 {1}/{2} 条", { 0: name, 1: index + 1, 2: tasks.length }) +
          (task.roomId === currentRoomId ? "" : ` · #${roomNameOf(task.roomId)}`),
      );
    }
    const messageSeq = taskMessageSeq(task);
    // 等你回答跳到提问，等你放行、等你决定跳到触发消息下带按钮的那条状态，都会高亮
    if (agentTaskAttention(task, { username, isOwner })) {
      locateAttention(task, messageSeq);
      if (task.roomId !== currentRoomId) switchRoom(task.roomId);
      return;
    }
    // 正在执行：跳到对话流里触发消息下面那张执行过程卡片；卡片还没挂上（触发消息在渲染窗口外）时先跳到触发消息，
    // 卡片就在它下面，跟着一起闪
    if (task.roomId === currentRoomId && isRunningTask(task)) {
      if (jump.jumpToProcess(task.id)) return;
      jump.flashOrigin({ invocationIds: [task.id] });
    }
    if (task.roomId !== currentRoomId) {
      setCrossRoomJump(
        messageSeq === undefined
          ? { roomId: task.roomId, messageId: task.messageId }
          : { roomId: task.roomId, messageId: task.messageId, messageSeq },
      );
      switchRoom(task.roomId);
    } else if (
      messageSeq !== undefined &&
      !messages.some((message) => message.id === task.messageId)
    ) {
      void locateMessage({ messageId: task.messageId, messageSeq });
    } else {
      jumpToMessage(task.messageId);
    }
  }

  // 全局快捷键：⌘K 搜索、⌘P 跳转、⌘J 下一个要处理的、? 或 ⌘/ 快捷键帮助（定义见 shortcuts.ts）
  const lastAttentionIdRef = useRef<string | undefined>(undefined);
  function jumpToNextAttention() {
    const items = attentionRef.current?.items ?? [];
    const next = nextAttention(items, lastAttentionIdRef.current);
    if (!next) {
      setGotoNotice(t("现在没有要你处理的任务。"));
      return;
    }
    lastAttentionIdRef.current = next.invocation.id;
    setGotoNotice(
      t("要处理的第 {0}/{1} 条 · @{2} · {3}", {
        0: items.indexOf(next) + 1,
        1: items.length,
        2: next.invocation.agentName,
        3: attentionLabels[next.kind],
      }),
    );
    attentionRef.current?.open(next.invocation);
  }
  useEffect(() => {
    if (!gotoNotice) return;
    const timer = window.setTimeout(() => setGotoNotice(undefined), 2_500);
    return () => window.clearTimeout(timer);
  }, [gotoNotice]);
  const shortcutActionsRef = useRef<Record<ShortcutId, () => void> | undefined>(undefined);
  shortcutActionsRef.current = {
    search: () => {
      setGotoOpen(false);
      setActivityView((current) => (current === "search" ? undefined : "search"));
    },
    goto: () => {
      setActivityView(undefined);
      setGotoOpen((open) => !open);
    },
    "next-attention": () => {
      setGotoOpen(false);
      jumpToNextAttention();
    },
    help: () => {
      if (shortcutsOpen) {
        closeShortcuts();
        return;
      }
      shortcutsTriggerRef.current = null;
      setShortcutsOpen(true);
    },
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const id = matchShortcut(event);
      if (!id) return;
      // 单键 ? 不打断别的弹窗（它们自己处理按键）
      if (event.key === "?" && document.querySelector("dialog[open], [aria-modal='true']")) return;
      event.preventDefault();
      shortcutActionsRef.current?.[id]();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const roomNameOf = (roomId: string) => rooms.find((room) => room.id === roomId)?.name ?? roomId;
  const attentionAgents = useMemo(() => {
    const names = new Map<string, string>();
    const add = (name: string) => {
      const key = name.toLocaleLowerCase();
      if (!names.has(key)) names.set(key, name);
    };
    // 即使暂时离线或切到别的房间，仍能看到和清除已经选中的 Agent。
    if (attentionAgent) add(attentionAgent);
    for (const participant of participants) {
      if (participant.type === "agent" && !participant.hidden) add(participant.username);
    }
    for (const invocation of activeInvocations.values()) add(invocation.agentName);
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [activeInvocations, attentionAgent, participants]);
  // 侧栏「需要你处理」里的故障单和规则提议：选了只看某个 Agent 时故障单藏起来、规则提议按提的 Agent 筛
  const incidentAttention = incidentAttentionForAgent(incidents.attentionItems, attentionAgent);
  const attention = useAttention({
    username,
    isOwner,
    // 右边放着别人的房间时本机没有正看着的房间：当前房间的提醒照常弹
    currentRoomId: viewingRoomId,
    activeInvocations,
    messages,
    preferences: { delivery: attentionDelivery, sound: attentionSound, agent: attentionAgent },
    roomName: roomNameOf,
    onOpen: ({ roomId, invocation }) => {
      locateAttention(invocation, taskMessageSeq(invocation));
      // 同一个房间不换（switchRoom 自己会跳过），右边放着别人的房间时切回本机
      switchRoom(roomId);
    },
    seen: readState.seenInvocations,
    onSeen: readState.markInvocationsSeen,
  });
  // 这个页面开在桌面端「别人的服务器」窗口里时，把房间汇报给主进程：本机侧栏据此列出别人的房间
  // （见 desktop-rooms-report.ts；在浏览器里打开时没有人听）。等你处理的数用 attention.byRoom，
  // 和这个窗口自己侧栏房间行上的数一样按身份算：访客、成员不会在本机侧栏看到别人的待答数（#28）
  useDesktopRoomsReport({
    name: meta?.name,
    rooms,
    currentRoomId,
    readSeqs,
    mentionMessages,
    taskCounts: roomTaskCounts,
    attentionCounts: attention.byRoom,
  });
  attentionRef.current = attention;

  // 标签页图标的小圆点和标题前缀：需要你处理 > 有任务在跑（你派的或当前房间的） > 做完未看。
  // 和侧栏标记一样是被动显示，不受「任务提醒」开关影响
  useFaviconBadge({
    attention: attention.items.filter((item) => item.kind !== "unseen").length,
    running: [...activeInvocations.values()].filter(
      (invocation) =>
        isInFlight(invocation) &&
        (invocation.roomId === currentRoomId || concernsMe(invocation, { username, isOwner })),
    ).length,
    unseen: [...attention.unseenByRoom.values()].reduce((sum, count) => sum + count, 0),
  });

  // 首次引导的「连 IM」一步：看这个房间有没有连上飞书或微信。
  // 服务端说这个 Hive 做过引导了就一次都不挂（挂上再收起会闪）；isOwner 本来就要等 /api/meta 回来
  const showOnboarding =
    onboardingWanted && isOwner && Boolean(username) && !onboardingDoneOnServer;
  useEffect(() => {
    if (!showOnboarding || !authToken || imDialogOpen) return;
    let cancelled = false;
    listImConnections(base, authToken, currentRoomId)
      .then((connections) => {
        if (!cancelled) setImConnected(connections.length > 0);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authToken, base, currentRoomId, imDialogOpen, showOnboarding]);

  // 首次引导的「设房主密码」一步：只有 Hive 所在电脑和房主设备上有（别处改不了）；设置弹窗关上时重新查，刚设好就打勾
  const ownerPasswordStepEnabled = Boolean(local.enabled && local.ownerPasswordStatus);
  const { ownerPasswordStatus } = local;
  const [ownerPassword, setOwnerPassword] = useState<OwnerPasswordStatus>();
  useEffect(() => {
    if (!showOnboarding || !ownerPasswordStepEnabled || settingsOpen) return;
    let cancelled = false;
    ownerPasswordStatus().then(
      (next) => {
        if (!cancelled) setOwnerPassword(next);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [ownerPasswordStatus, ownerPasswordStepEnabled, settingsOpen, showOnboarding]);

  const { count: artifactCount, setCounts: setArtifactCounts } = useArtifactCount({
    base,
    token: authToken,
    roomId: currentRoomId,
    epoch: artifactsEpoch,
    // 面板开着时由面板顺带报数，不重复查
    enabled: Boolean(meta) && !artifactsOpen,
  });

  /** 反馈弹窗的诊断：最近失败的调用（能看到的房间）、Server 所在电脑的环境 */
  const loadFeedbackDiagnostics = useCallback(async (): Promise<FeedbackDiagnostics> => {
    const response = await fetch(`${base}/api/feedback/diagnostics`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
    return localizeServerPayload((await response.json()) as FeedbackDiagnostics);
  }, [authToken, base]);

  // 首屏：消息快照到了，或者停在填用户名的页面上，就收起启动加载画面
  useAppReady(!username || room.messagesLoaded);
  const loadingStatus: LoadingStatus = {
    phase: !meta ? "connecting" : room.loadingPhase,
    error:
      error ??
      (connectionState === "offline"
        ? t("与 Hive Server 的连接已中断，正在自动重试。")
        : undefined),
    retrying: !error && connectionState === "offline",
  };
  useAppLoadingStatus(loadingStatus);

  if (!username) {
    return (
      <LoginDialog
        reduceMotion={reduceMotion}
        onJoin={(nextUsername) => {
          localStorage.setItem(storedUsernameKey, nextUsername);
          setUsername(nextUsername);
          if (messageNotifications !== "off") void ensureNotificationPermission();
        }}
      />
    );
  }

  const online = participants.filter((participant) => participant.status !== "offline");

  const offline = participants.filter(
    (participant) => participant.status === "offline" && !participant.hidden,
  );

  async function ensureNotificationPermission(): Promise<boolean> {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      return false;
    }
    const permission =
      Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
    setNotificationPermission(permission);
    return permission === "granted";
  }

  function dismissNotificationPrompt() {
    setNotificationPromptDismissed(true);
    localStorage.setItem(storedNotificationPromptDismissedKey, "true");
  }

  async function updateMessageNotifications(mode: MessageNotificationMode) {
    // 客户端替页面弹、或者浏览器根本不让这个地址弹时，不用等页面自己的授权：人选什么就记什么
    const next =
      mode !== "off" && systemNoticeSource() === "page" && !(await ensureNotificationPermission())
        ? "off"
        : mode;
    setMessageNotifications(next);
    localStorage.setItem(storedMessageNotificationsKey, next);
    localStorage.setItem(storedMessageNotificationsChosenKey, "true");
  }

  async function updateAttentionDelivery(next: AttentionDelivery) {
    // 选系统通知时顺便请求授权；没授权也照样生效，退回页面内提示
    if (next === "system") await ensureNotificationPermission();
    setAttentionDelivery(next);
    localStorage.setItem(storedAttentionDeliveryKey, next);
  }

  function closeOnboarding() {
    finishOnboarding(localStorage);
    setOnboardingWanted(false);
    // 也记到 Hive 上：换设备、换浏览器登录不再弹。没记成不影响这次（本机已经记了），只是换设备时还会再弹一次
    if (authToken) void finishOnboardingOnServer(base, authToken).catch(() => undefined);
  }

  const onboardingSteps: OnboardingStep[] = [
    {
      id: "agent",
      title: t("接入一个 Agent"),
      description: t(
        "选 Claude Code、Codex CLI 等命令行 Agent，在这台电脑上一键启动，或复制命令到别的电脑运行。",
      ),
      action: t("接入 Agent"),
      done: participants.some((participant) => participant.type === "agent"),
      onAction: (trigger) => {
        setOnboardingOpen(false);
        openAgentDialog(trigger);
      },
    },
    {
      id: "notifications",
      title: t("打开通知"),
      description: t("Agent 等你回答、失败或做完时，切到别的页面也能收到提醒。"),
      action: t("允许通知"),
      done: notificationPermission === "granted" || systemNoticeSource() === "desktop",
      ...(systemNoticeSource() === "insecure"
        ? {
            unavailable: t(
              "这个地址不是 https，浏览器不让弹系统通知，用 SuperHive 客户端打开能收到；页面内照样会提醒。",
            ),
          }
        : systemNoticeSource() === "page" &&
            (notificationPermission === "unsupported" || notificationPermission === "denied")
          ? {
              unavailable:
                notificationPermission === "unsupported"
                  ? t("当前浏览器不支持系统通知，页面内照样会提醒。")
                  : t("通知被浏览器阻止了，可以在站点权限里重新允许；页面内照样会提醒。"),
            }
          : {}),
      onAction: () => void ensureNotificationPermission(),
    },
    ...(ownerPasswordStepEnabled
      ? [
          {
            id: "password" as const,
            title: t("设个房主密码"),
            description: t("手机、iPad、别的电脑打开地址输密码就能进，不用每次扫码。"),
            action: t("去设置"),
            done: ownerPassword?.set === true,
            onAction: () => {
              setOnboardingOpen(false);
              setSettingsTab("devices");
              setSettingsOpen(true);
              void revealOwnerPassword();
            },
          },
        ]
      : []),
    {
      id: "im",
      title: t("连上飞书或微信"),
      description: t("扫码后，在手机上就能给房间发消息、收结果、回答提问。"),
      action: t("连接 IM"),
      done: imConnected,
      onAction: () => {
        setOnboardingOpen(false);
        setImFocus(undefined);
        setImDialogOpen(true);
      },
    },
  ];

  async function updatePresenceNotifications(next: boolean) {
    const enabled = next && (await ensureNotificationPermission());
    setPresenceNotifications(enabled);
    localStorage.setItem(storedPresenceNotificationsKey, String(enabled));
  }

  /**
   * 邀请链接直接指向当前房间的 Web UI：生产环境由 Hive Server 托管页面，用对外地址；
   * 开发环境页面由 Vite 提供，沿用当前页面地址。
   */
  function inviteLink(): string {
    const origin = resolveShareBase({
      development: import.meta.env.DEV,
      location: window.location,
      advertisedUrl: shareAddress.selected?.url ?? meta?.httpUrl,
      chosen: shareAddress.chosen,
      external: shareAddress.selected?.kind === "public",
    });
    return `${origin}/#${currentRoomId}`;
  }

  async function copyCommand() {
    if (!meta) return;
    setCopyError(undefined);
    try {
      await copyTextToClipboard(selectedAgentCommand);
      setCommandCopied(true);
      setAgentConnected(true);
      window.setTimeout(() => setCommandCopied(false), 1500);
    } catch {
      setCommandCopied(false);
      setCopyError(t("浏览器未允许自动复制，请选中上方命令后手动复制。"));
    }
  }

  async function roomRequest(path: string, method: string, body: unknown): Promise<RoomSummary> {
    if (!meta) throw new Error(t("尚未连接 Hive Server。"));
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify(body),
    });
    if (response.status === 409) throw new Error(t("房间 ID 已存在，请换一个。"));
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => ({}));
      throw new Error(serverError(failure) ?? t("房间操作失败 ({0})", { 0: response.status }));
    }
    const payload = (await response.json()) as { room: RoomSummary };
    return payload.room;
  }

  async function submitCreateRoom() {
    const id = roomDialogId.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      setRoomDialogError(t("房间 ID 只能包含字母、数字、下划线和连字符。"));
      return;
    }
    setRoomDialogBusy(true);
    setRoomDialogError(undefined);
    try {
      const room = await roomRequest("/api/rooms", "POST", {
        id,
        name: roomDialogName.trim() || id,
        createdBy: username,
        ...(roomDialogWorkspace.trim() ? { workspace: roomDialogWorkspace.trim() } : {}),
      });
      upsertRoom(room);
      closeRoomDialog();
      switchRoom(room.id);
    } catch (reason) {
      setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRoomDialogBusy(false);
    }
  }

  /** 能设为主 Agent 的：当前房间里的 Agent（别的房间的成员这里拿不到） */
  function leadCandidates(room: RoomSummary): string[] {
    if (room.id !== currentRoomId) return [];
    return participants
      .filter((participant) => participant.type === "agent")
      .map((participant) => participant.username)
      .sort((a, b) => a.localeCompare(b));
  }

  async function copyForMenu(text: string) {
    try {
      await copyTextToClipboard(text);
    } catch {
      setError(t("浏览器未允许自动复制。"));
    }
  }

  /**
   * 侧栏房间行右边的状态：转圈只算进行中（排队的不算），和「Agent 任务」弹窗同一个口径；
   * 计数和「需要你处理」同一个口径（见 useAttention 的 lists）：房主是整个房间等人回答和需要处理的，
   * 和弹窗里的数一样；访客、成员只算和自己有关的；本机选了 Agent 时只算那个 Agent 的。
   * 当前房间不标未读，已归档的什么都不标。分组折叠后组头按它汇总
   */
  function roomStatusOf(room: RoomSummary): RoomRowStatus {
    if (room.archivedAt) return { running: 0, attention: 0, unseenDone: 0, unread: false };
    const counts = roomTaskCounts.get(room.id);
    return {
      running: counts?.running ?? 0,
      attention: attention.byRoom.get(room.id)?.count ?? 0,
      unseenDone: attention.unseenByRoom.get(room.id) ?? 0,
      unread: room.id !== viewingRoomId && roomHasUnread(room, readSeqs),
    };
  }

  /** 房间右键：打开、复制链接 / ID、标为已读、调整顺序、管理 */
  /** 侧栏里的一个房间：置顶的带图钉、可以拖动排序；其余的按活跃度排，不能拖 */
  function renderRoomItem(room: RoomSummary, index: number, pinned: boolean) {
    const placement = pinned ? roomReorder.itemStyle(room.id, index) : undefined;
    const reorderProps = pinned ? roomReorder.itemProps(room.id) : undefined;
    const status = roomStatusOf(room);
    return (
      <div
        key={room.id}
        {...reorderProps}
        {...longPress}
        onPointerDown={(event) => {
          reorderProps?.onPointerDown(event);
          longPress.onPointerDown(event);
        }}
        onContextMenu={(event) => openRoomMenu(event, room)}
        style={placement?.style}
        className={`room-item ${pinned ? "pinned" : ""} ${room.id === viewingRoomId ? "active" : ""} ${room.archivedAt ? "archived" : ""} ${placement?.dragging ? "dragging" : ""}`}
      >
        {pinned && (
          <span className="room-drag-handle" aria-hidden="true" data-no-long-press="">
            <DragDotsGlyph />
          </span>
        )}
        <Tooltip content={pinned ? t("已置顶，拖动可调整顺序（Alt + ↑/↓ 也可以）") : undefined}>
          <Pressable
            className="room-item-main"
            aria-current={room.id === viewingRoomId}
            {...(pinned ? { "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown" } : {})}
            onClick={() => switchRoom(room.id)}
          >
            <span className="room-item-label">
              <span className="room-item-title">
                <span className="room-item-name"># {room.name}</span>
                {room.imGroups && <RoomFeishuTag count={room.imGroups} />}
              </span>
              {room.branch && (
                <Tooltip
                  content={t("工作区 {0} 当前分支：{1}", {
                    0: room.workspace ?? "",
                    1: room.branch,
                  })}
                >
                  <span className="room-item-branch">
                    <BranchGlyph />
                    <span>{room.branch}</span>
                  </span>
                </Tooltip>
              )}
            </span>
            {pinned && <PinGlyph />}
            <span className="room-item-meta">
              {room.archivedAt ? t("已归档") : t("{0} 在线", { 0: room.onlineCount })}
            </span>
            {(() => {
              const tasks = { inFlight: status.running, attention: status.attention };
              const unseenDone = status.unseenDone;
              if (room.archivedAt) return null;
              // 有任务在跑就一直转圈；失败、等人回答的计数或做完未看的 ✓ 排在它旁边，不把转圈挤掉
              return (
                <>
                  {tasks.inFlight > 0 && (
                    <Tooltip content={t("{0} 个任务进行中", { 0: tasks.inFlight })}>
                      <span
                        className="room-task running"
                        role="img"
                        aria-label={t("# {0}：{1} 个任务进行中", {
                          0: room.name,
                          1: tasks.inFlight,
                        })}
                      >
                        <span className="room-task-spinner" aria-hidden="true" />
                        {tasks.inFlight > 1 && tasks.inFlight}
                      </span>
                    </Tooltip>
                  )}
                  {tasks.attention > 0 ? (
                    <Tooltip content={t("{0} 个任务需要处理", { 0: tasks.attention })}>
                      <span
                        className="room-task attention"
                        role="img"
                        aria-label={t("# {0}：{1} 个任务需要处理", {
                          0: room.name,
                          1: tasks.attention,
                        })}
                      >
                        {tasks.attention}
                      </span>
                    </Tooltip>
                  ) : (
                    unseenDone > 0 && (
                      <Tooltip content={t("{0} 个任务做完了，你还没看", { 0: unseenDone })}>
                        <span
                          className="room-task done"
                          role="img"
                          aria-label={t("# {0}：{1} 个任务做完了，还没看", {
                            0: room.name,
                            1: unseenDone,
                          })}
                        >
                          ✓{unseenDone > 1 && unseenDone}
                        </span>
                      </Tooltip>
                    )
                  )}
                </>
              );
            })()}
            {status.unread && (
              <span className="room-unread" aria-label={t("# {0} 有未读消息", { 0: room.name })} />
            )}
          </Pressable>
        </Tooltip>
        {/* 触屏没有右键：给一个看得见的入口打开同一份房间菜单（里面有「管理房间…」，所以触屏上不再单放齿轮） */}
        <IconButton
          className="room-item-more"
          label={t("{0} 房间的更多操作", { 0: room.name })}
          tooltip={false}
          aria-haspopup="menu"
          onClick={(event) => openRoomMenu(event, room, event.currentTarget)}
        >
          <Icon name="more" size={16} />
        </IconButton>
        {isOwner && (
          <Pressable
            className="room-item-manage"
            aria-label={t("管理房间 {0}", { 0: room.name })}
            aria-haspopup="dialog"
            onClick={(event) => openRoomDialog({ mode: "manage", room }, event.currentTarget)}
          >
            <Icon name="settings" size={14} />
          </Pressable>
        )}
      </div>
    );
  }

  /** anchor：从触屏上的「⋯」按钮打开时传入，菜单贴着按钮弹出 */
  function openRoomMenu(
    event: ReactMouseEvent<HTMLElement>,
    room: RoomSummary,
    anchor?: HTMLElement,
  ) {
    // 预览弹窗等 portal 里的右击会冒泡到这里，那不是在对它右击
    if (isPortalBubble(event)) return;
    event.preventDefault();
    const row = event.currentTarget.closest<HTMLElement>(".room-item") ?? event.currentTarget;
    const index = pinnedIds.indexOf(room.id);
    const move = (to: number) => savePinnedRooms(moveRoom(pinnedIds, room.id, to));
    const origin = resolveShareBase({
      development: import.meta.env.DEV,
      location: window.location,
      advertisedUrl: shareAddress.selected?.url ?? meta?.httpUrl,
      chosen: shareAddress.chosen,
      external: shareAddress.selected?.kind === "public",
    });
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      title: `# ${room.name}`,
      items: [
        {
          label: t("打开"),
          disabled: room.id === currentRoomId,
          onSelect: () => switchRoom(room.id),
        },
        {
          label: t("标为已读"),
          disabled: !roomHasUnread(room, readSeqs) || room.id === viewingRoomId,
          onSelect: () => markRoomReadNow(room),
        },
        "separator",
        {
          label: t("复制房间链接"),
          // 局域网关着时链接是 127.0.0.1，只有这台电脑能打开，标出来免得发给别人
          ...(sharingBlocked ? { hint: t("仅本机可打开") } : {}),
          onSelect: () => void copyForMenu(`${origin}/#${room.id}`),
        },
        { label: t("复制房间 ID"), onSelect: () => void copyForMenu(room.id) },
        ...(isOwner
          ? [
              "separator" as const,
              index < 0
                ? {
                    label: t("置顶"),
                    onSelect: () => savePinnedRooms([room.id, ...pinnedIds]),
                  }
                : {
                    label: t("取消置顶"),
                    onSelect: () => savePinnedRooms(pinnedIds.filter((id) => id !== room.id)),
                  },
              // 只有置顶区里能手动排顺序
              ...(index < 0
                ? []
                : [
                    { label: t("移到最前"), disabled: index <= 0, onSelect: () => move(0) },
                    {
                      label: t("上移"),
                      shortcut: "Alt+↑",
                      disabled: index <= 0,
                      onSelect: () => move(index - 1),
                    },
                    {
                      label: t("下移"),
                      shortcut: "Alt+↓",
                      disabled: index >= pinnedIds.length - 1,
                      onSelect: () => move(index + 1),
                    },
                  ]),
              "separator" as const,
              {
                label: t("管理房间…"),
                onSelect: () => {
                  const trigger = row.querySelector<HTMLButtonElement>(".room-item-main");
                  if (trigger) openRoomDialog({ mode: "manage", room }, trigger);
                },
              },
              // 不用先归档，默认房间除外：打开房间设置并展开删除确认（在那里输入房间名）
              ...(room.id !== "general" && local.enabled
                ? [
                    {
                      label: t("删除房间…"),
                      danger: true,
                      disabled: !local.canManage,
                      onSelect: () => {
                        const trigger = row.querySelector<HTMLButtonElement>(".room-item-main");
                        if (!trigger) return;
                        openRoomDialog({ mode: "manage", room }, trigger);
                        setDeleteConfirmOpen(true);
                      },
                    },
                  ]
                : []),
            ]
          : []),
      ],
    });
  }

  /**
   * 房间列表里别人的房间（你进得去的）的右键菜单（触屏是「⋯」和长按）：在新窗口打开（单独的窗口，
   * 点这一行是放在主窗口右边）；忘掉这个服务器。
   * 标为已读、置顶这些是本机房间的，别人的房间不行，不给
   */
  function openRemoteRoomMenu(
    event: ReactMouseEvent<HTMLElement>,
    entry: RemoteGuestRoom,
    anchor?: HTMLElement,
  ) {
    if (isPortalBubble(event)) return;
    event.preventDefault();
    // 菜单项被点掉时它自己就没了，确认弹窗关上后找不到该把焦点还给谁：记下这一行的按钮
    const trigger =
      (anchor ?? event.currentTarget)
        .closest(".room-item")
        ?.querySelector<HTMLElement>(".room-item-main") ?? undefined;
    // 本机 Hive 记的访客身份到期、被移出了：打开只会到对方的「需要邀请」页，只给重新加入和忘掉
    if (entry.via === "hive" && entry.hiveStatus === "ended") {
      setContextMenu({
        ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
        title: t("# {0} · 身份已到期", { 0: entry.room.name }),
        items: [
          { label: t("用新的邀请链接重新加入…"), onSelect: () => openJoinDialog() },
          "separator",
          {
            label: t("忘掉这个服务器…"),
            danger: true,
            onSelect: () => void forgetRemoteServer(entry, trigger),
          },
        ],
      });
      return;
    }
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      title: `# ${entry.room.name}`,
      items: [
        // 浏览器里点这一行就是在新标签页打开，没有单独的窗口可开
        ...(remote.remote
          ? [{ label: t("在新窗口打开"), onSelect: () => remote.openEntryWindow(entry) }]
          : [
              {
                label: t("在新标签页打开"),
                onSelect: () => remote.openRoom(entry),
              },
            ]),
        // 客户端替这台服务器的页面弹的系统通知（@ 我、等我回答、我的任务做完）：老版本桌面端没有这个开关
        ...(entry.notify !== undefined && remote.remote?.setNotify
          ? [
              {
                label: entry.notify
                  ? t("不再弹 {0} 的系统通知", { 0: entry.serverName })
                  : t("弹 {0} 的系统通知", { 0: entry.serverName }),
                hint: entry.notify ? t("现在：开") : t("现在：关"),
                onSelect: () => void remote.remote?.setNotify?.(entry.origin, !entry.notify),
              },
            ]
          : []),
        "separator",
        {
          label: t("忘掉这个服务器…"),
          danger: true,
          onSelect: () => void forgetRemoteServer(entry, trigger),
        },
      ],
    });
  }

  /**
   * 「你的 Agent 在别人的服务器上」里只有你的 Agent 在的那一行：点一下、右键（触屏长按）弹出菜单，
   * 直接让它离线 / 重新上线、退出房间，或者到设置里看它。人在客户端里点就行，不用去终端
   */
  function openRemoteAgentMenu(
    event: ReactMouseEvent<HTMLElement>,
    row: RemoteAgentRoom,
    anchor?: HTMLElement,
  ) {
    if (isPortalBubble(event)) return;
    event.preventDefault();
    // 确认弹窗关上后焦点回到这一行（菜单项点掉时菜单自己就没了）
    const trigger =
      (anchor ?? event.currentTarget)
        .closest(".room-item")
        ?.querySelector<HTMLElement>(".room-item-main") ?? undefined;
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      ...remoteAgentRoomMenu(row, {
        canManage: local.canManage,
        act: (join, action) => void actOnRemoteJoin(join, action, trigger),
        openSettings: openRemoteJoinsSettings,
      }),
    });
  }

  /**
   * 侧栏菜单里点了：退出房间先问一句；做成了在底下提示一句（一会儿自己消失），没做成的、只做成一半的
   * （退出房间时对方没让它退出）用聊天区上面的红条，要人自己关掉。都马上刷新这一块
   */
  async function actOnRemoteJoin(
    join: RemoteJoin,
    action: RemoteJoinActionKind,
    trigger: HTMLElement | undefined,
  ) {
    if (action === "leave") {
      const confirmed = await confirmLeaveRemoteJoin(join);
      returnFocus(trigger);
      if (!confirmed) return;
    }
    try {
      const result = await runRemoteJoinAction(local, join, action);
      if (result.partial) setError(result.text);
      else setGotoNotice(result.text);
    } catch (reason) {
      setError(remoteJoinActionError(join, action, reason));
    } finally {
      remote.refreshJoins();
    }
  }

  /** 忘掉一个别人的服务器：关掉它的页面、清掉你在那边的访客身份（要回去得重新用邀请链接加入），先问一句 */
  async function forgetRemoteServer(entry: RemoteGuestRoom, trigger: HTMLElement | undefined) {
    const confirmed = await confirmAction({
      title: t("忘掉 {0}？", { 0: entry.serverName }),
      message: remote.remote
        ? t(
            "会关掉它的页面，清掉你在那边的访客身份；要回去得重新用邀请链接加入。只有你的 Agent 还在的房间留在下面。",
          )
        : t(
            "会从侧栏里拿掉它的房间，本机 Hive 不再记着你在那边的访客身份；要回去得重新用邀请链接加入。已经打开的标签页不受影响。",
          ),
      confirmLabel: t("忘掉"),
      danger: true,
    });
    // 关上后焦点回到这一行（真忘掉了这一行已经不在，focus 什么都不做）
    returnFocus(trigger);
    if (confirmed)
      await remote
        .forget(entry.origin)
        .catch((reason: unknown) =>
          setError(String(reason instanceof Error ? reason.message : reason)),
        );
  }

  /**
   * 分组的右键菜单（触屏是组头的「⋯」和长按）：收起 / 展开、组里全部标为已读；房主还能整组置顶，
   * 置顶后和置顶的房间一样能移到最前、上移、下移（顺序和房间存在同一份置顶里）
   */
  function openRoomGroupMenu(
    event: ReactMouseEvent<HTMLElement>,
    group: RoomGroupMenuTarget,
    anchor?: HTMLElement,
  ) {
    if (isPortalBubble(event)) return;
    event.preventDefault();
    const index = pinnedIds.indexOf(group.id);
    const move = (to: number) => savePinnedRooms(moveRoom(pinnedIds, group.id, to));
    const unread = group.rooms.filter(
      (room) => room.id !== viewingRoomId && roomHasUnread(room, readSeqs),
    );
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      title: group.label,
      items: [
        { label: group.collapsed ? t("展开") : t("收起"), onSelect: group.toggle },
        {
          label: t("全部标为已读"),
          disabled: unread.length === 0,
          onSelect: () => markRoomReadNow(...unread),
        },
        ...(isOwner
          ? [
              "separator" as const,
              index < 0
                ? {
                    label: t("置顶"),
                    onSelect: () => savePinnedRooms([group.id, ...pinnedIds]),
                  }
                : {
                    label: t("取消置顶"),
                    onSelect: () => savePinnedRooms(pinnedIds.filter((id) => id !== group.id)),
                  },
              ...(index < 0
                ? []
                : [
                    { label: t("移到最前"), disabled: index <= 0, onSelect: () => move(0) },
                    {
                      label: t("上移"),
                      shortcut: "Alt+↑",
                      disabled: index <= 0,
                      onSelect: () => move(index - 1),
                    },
                    {
                      label: t("下移"),
                      shortcut: "Alt+↓",
                      disabled: index >= pinnedIds.length - 1,
                      onSelect: () => move(index + 1),
                    },
                  ]),
            ]
          : []),
      ],
    });
  }

  /**
   * 在终端里接着本机 Agent 在当前房间的会话：本机直接弹出终端；在别的设备上把命令复制下来。
   * 打不开时（正在执行、只限本机）错误里带着命令的，也复制下来方便手动运行。
   */
  async function openAgentTerminal(agent: LocalAgent) {
    try {
      if (local.mode === "device") {
        const command = await local.sessionCommand(agent.id, currentRoomId);
        if (!command) {
          setError(t("{0} 在这个房间还没有可以接着的会话。", { 0: agent.name }));
          return;
        }
        await copyTextToClipboard(command);
        setGotoNotice(t("已复制命令，在 Server 所在电脑的终端里运行：{0}", { 0: command }));
        return;
      }
      try {
        await local.openTerminal(agent.id, currentRoomId);
      } catch (reason) {
        // 正在执行：提醒一次，确认了照样打开
        if ((reason as { code?: string }).code !== "AGENT_BUSY") throw reason;
        const open = await confirmAction({
          // 正文是 Server 的说明，已经写了「正在执行任务」，标题不再重复
          title: t("仍要在终端打开 {0} 的会话？", { 0: agent.name }),
          message: (reason as Error).message,
          confirmLabel: t("仍要打开"),
        });
        if (!open) return;
        await local.openTerminal(agent.id, currentRoomId, true);
      }
      setGotoNotice(t("已在终端打开 {0} 的会话；用完退出后再在房间里 @ 它。", { 0: agent.name }));
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      const command = (reason as { body?: { command?: unknown } }).body?.command;
      if (typeof command === "string") {
        await copyTextToClipboard(command).catch(() => undefined);
        setError(t("{0}（命令已复制：{1}）", { 0: message, 1: command }));
      } else {
        setError(message);
      }
    }
  }

  /**
   * 成员右键菜单里的「换新会话」：丢掉本机 Agent 在当前房间的会话，下一轮带完整上下文从新会话开始，
   * 聊天记录不动。成功写一行提示（已安排 = 手上有任务，做完再换），失败的原因照常弹出
   */
  async function newAgentSession(agent: LocalAgent) {
    try {
      const queued = await local.newSession(agent.id, currentRoomId);
      setGotoNotice(
        queued
          ? t("已安排：{0} 手上的任务做完就换新会话。", { 0: agent.name })
          : t("已给 {0} 换新会话，下一轮从新会话开始。", { 0: agent.name }),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function setLeadAgent(name: string | null) {
    try {
      upsertRoom(
        await roomRequest(`/api/rooms/${encodeURIComponent(currentRoomId)}`, "PATCH", {
          leadAgent: name,
        }),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  /** 房主改 Agent 在这个房间的身份；成功后 Server 广播 presence.changed，成员栏、@ 补全跟着更新 */
  async function saveAgentIdentity(participant: Participant, identity: string) {
    if (!meta) throw new Error(t("尚未连接 Hive Server。"));
    const response = await fetch(
      `${base}/api/rooms/${encodeURIComponent(participant.roomId)}/participants/${encodeURIComponent(participant.id)}/identity`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ identity, ownerName: username }),
      },
    );
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => ({}));
      throw new Error(serverError(failure) ?? t("保存失败：{0}", { 0: `HTTP ${response.status}` }));
    }
  }

  /**
   * 成员的右键菜单项：成员列表和对话流里的头像、名字共用这一套。
   * 已经不在这个房间的成员（participant 为空）只给复制名字和 @ 它；@ 一个不在场的名字会交给主 Agent。
   * Agent 的菜单第一项是设 / 取消主 Agent（只有房主看得到）。
   */
  function memberMenuItems(participant: Participant | undefined, name: string): ContextMenuItem[] {
    const self = name.toLocaleLowerCase() === username.toLocaleLowerCase();
    if (!participant) {
      return [
        ...(!self ? [{ label: t("@ {0}", { 0: name }), onSelect: () => appendMention(name) }] : []),
        { label: t("复制名字"), onSelect: () => void copyForMenu(name) },
      ];
    }
    const agent = participant.type === "agent" ? localAgentFor(participant.username) : undefined;
    const lead = isLeadAgent(participant);
    const act = (action: "start" | "stop" | "restart") =>
      void local.act(agent!.id, action).catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    const live = agent && agent.status !== "stopped" && agent.status !== "crashed";
    const removed = removedAgentFor(participant);
    // 房主管理访客（凭邀请进来的人、访客带的 Agent、远端 Agent）：续期、也让他进别的房间、看不看工作区文件、暂停、移出，放最后
    const guestItems =
      isOwner && authToken && participant.access
        ? guestMemberMenuItems({
            participant,
            now: Date.now(),
            canAddRoom: guestRoomChoices.length > 1,
            onOpen: (action) => setGuestDialog({ participant, action }),
            onPause: (paused) =>
              void setGuestAgentPaused(
                base,
                authToken,
                participant.access!.sessionId,
                paused,
              ).catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : String(reason));
              }),
            onShowFiles: (allowed) =>
              void setGuestShowFiles(base, authToken, participant.access!.sessionId, allowed).catch(
                (reason: unknown) => {
                  setError(reason instanceof Error ? reason.message : String(reason));
                },
              ),
          })
        : [];
    // 设 / 取消主 Agent 放最上面（rd #13883）：整个菜单里唯一改房间设置的项，不用在任务、反馈里找；
    // 「编辑身份…」也是房主改这个 Agent 在这个房间里的设置，跟在它后面（已移出的 Agent 不给改）
    const leadItems: ContextMenuItem[] =
      participant.type === "agent" && isOwner
        ? [
            lead
              ? { label: t("取消主 Agent"), onSelect: () => void setLeadAgent(null) }
              : {
                  label: t("设为本房间的主 Agent"),
                  onSelect: () => void setLeadAgent(participant.username),
                },
            ...(!removed
              ? [{ label: t("编辑身份…"), onSelect: () => setIdentityTarget(participant) }]
              : []),
            "separator",
          ]
        : [];
    return [
      ...leadItems,
      ...(!self
        ? [
            {
              label: t("@ {0}", { 0: participant.username }),
              onSelect: () => appendMention(participant.username),
            },
          ]
        : []),
      { label: t("复制名字"), onSelect: () => void copyForMenu(participant.username) },
      ...(removed && local.canManage
        ? [
            { label: t("重新接入"), onSelect: () => openRejoinAgent(participant) },
            { label: t("从列表隐藏"), onSelect: () => void hideRemovedMember(participant) },
          ]
        : []),
      ...(participant.type === "agent"
        ? [
            "separator" as const,
            { label: t("查看 Agent 任务"), onSelect: () => openActivity("tasks") },
            {
              label: t("反馈这个 Agent 的问题"),
              onSelect: () =>
                setFeedbackView({ target: { kind: "agent", agentName: participant.username } }),
            },
            ...(canViewWorkspace && currentRoomWorkspace
              ? [
                  {
                    label: t("看它的改动"),
                    onSelect: () => openWorkspaceFor(participant.username),
                  },
                ]
              : []),
            ...(!agent && joinedAgent(participant)
              ? [
                  "separator" as const,
                  {
                    label: t("设置…"),
                    onSelect: () => setRemoteSettingsName(participant.username),
                  },
                ]
              : []),
            ...(agent
              ? [
                  "separator" as const,
                  { label: t("设置…"), onSelect: () => setSettingsAgentId(agent.id) },
                  {
                    label: local.mode === "device" ? t("复制会话命令") : t("在终端打开会话"),
                    onSelect: () => void openAgentTerminal(agent),
                  },
                  ...(live
                    ? [
                        {
                          // 丢掉它在这个房间当前的会话，下一轮从新会话开始；正在做事时做完再换
                          label: participant.newSessionPending
                            ? t("已安排换新会话")
                            : t("换新会话"),
                          ...(participant.status === "busy" && !participant.newSessionPending
                            ? { hint: t("做完任务后") }
                            : {}),
                          disabled: !local.canManage || participant.newSessionPending === true,
                          onSelect: () => void newAgentSession(agent),
                        },
                        {
                          // 等手上的任务做完再重启；要立即重启到「设置…」里确认
                          label: agent.restartWhenIdle ? t("已安排空闲后重启") : t("重启"),
                          ...(agent.busy && !agent.restartWhenIdle
                            ? { hint: t("做完任务后") }
                            : {}),
                          disabled: !local.canManage || agent.restartWhenIdle === true,
                          onSelect: () => act("restart"),
                        },
                        {
                          // 叫「下线」不叫「停止」：和「停止这一轮」分开，一看就知道是让 Agent 离线
                          label: t("下线"),
                          danger: true,
                          disabled: !local.canManage,
                          onSelect: () => act("stop"),
                        },
                      ]
                    : [
                        {
                          label: t("启动"),
                          disabled: !local.canManage,
                          onSelect: () => act("start"),
                        },
                      ]),
                ]
              : []),
          ]
        : []),
      ...(guestItems.length > 0 ? ["separator" as const, ...guestItems] : []),
    ];
  }

  /**
   * 成员右键：@ 它、复制名字；Agent 还能设为主 Agent、看任务、打开设置、重启 / 停止 / 启动；
   * 房主对访客还能续期、让他进别的房间、暂停、移出。
   * anchor：从触屏上的「⋯」按钮打开时传入，菜单贴着按钮弹出
   */
  function openMemberMenu(
    event: ReactMouseEvent<HTMLElement>,
    participant: Participant,
    anchor?: HTMLElement,
  ) {
    // 预览弹窗等 portal 里的右击会冒泡到这里，那不是在对它右击
    if (isPortalBubble(event)) return;
    event.preventDefault();
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      title: participant.username,
      items: memberMenuItems(participant, participant.username),
    });
  }

  /** 对话流里右击头像或名字：和成员列表同一套菜单，按发送者现在在不在房间算 */
  function openSenderMenu(
    event: ReactMouseEvent<HTMLElement>,
    sender: { id?: string; name: string },
  ) {
    // 预览弹窗等 portal 里的右击会冒泡到这里，那不是在对它右击
    if (isPortalBubble(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const participant =
      participants.find((item) => item.id === sender.id) ??
      participants.find(
        (item) => item.username.toLocaleLowerCase() === sender.name.toLocaleLowerCase(),
      );
    setContextMenu({
      ...contextMenuPoint(event),
      title: participant?.username ?? sender.name,
      items: memberMenuItems(participant, participant?.username ?? sender.name),
    });
  }

  async function submitRenameRoom(room: RoomSummary) {
    const name = roomDialogName.trim();
    if (!name) {
      setRoomDialogError(t("显示名称不能为空。"));
      return;
    }
    setRoomDialogBusy(true);
    setRoomDialogError(undefined);
    try {
      const workspace = roomDialogWorkspace.trim();
      const updated = await roomRequest(`/api/rooms/${encodeURIComponent(room.id)}`, "PATCH", {
        name,
        ...(workspace !== (room.workspace ?? "") ? { workspace: workspace || null } : {}),
        ...leadPatchOf(room, roomDialogLead),
      });
      upsertRoom(updated);
      closeRoomDialog();
    } catch (reason) {
      setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRoomDialogBusy(false);
    }
  }

  async function clearRoom(room: RoomSummary) {
    setRoomDialogBusy(true);
    setRoomDialogError(undefined);
    try {
      if (clearWhiteboard) {
        const response = await fetch(
          `${base}/api/rooms/${encodeURIComponent(room.id)}/whiteboard`,
          { headers: { Authorization: `Bearer ${authToken}` } },
        );
        if (!response.ok) {
          const failure: unknown = await response.json().catch(() => ({}));
          throw new Error(serverError(failure) ?? t("无法加载白板历史。"));
        }
        const payload = (await response.json()) as { entries: WhiteboardEntry[] };
        await local.clearRoom(room.id, username, {
          whiteboard: "archive",
          entries: payload.entries.map(({ id, updatedAt }) => ({ id, updatedAt })),
        });
      } else {
        await local.clearRoom(room.id, username, { whiteboard: "keep" });
      }
      closeRoomDialog();
    } catch (reason) {
      setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRoomDialogBusy(false);
    }
  }

  /** 彻底删除房间（归档没归档都行）：成功后从列表里拿掉；正看着它时去默认房间（其余房间都归档了就去第一个没归档的） */
  async function deleteRoom(room: RoomSummary, confirmName: string) {
    setRoomDialogBusy(true);
    setRoomDialogError(undefined);
    try {
      await local.deleteRoom(room.id, username, confirmName);
      removeRoom(room.id);
      closeRoomDialog();
      if (room.id === currentRoomId) {
        const live = rooms.filter((item) => item.id !== room.id && !item.archivedAt);
        switchRoom((live.find((item) => item.id === "general") ?? live[0])?.id ?? "general");
      }
    } catch (reason) {
      setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRoomDialogBusy(false);
    }
  }

  async function setRoomArchived(room: RoomSummary, archived: boolean) {
    setRoomDialogBusy(true);
    setRoomDialogError(undefined);
    try {
      const updated = await roomRequest(`/api/rooms/${encodeURIComponent(room.id)}`, "PATCH", {
        archived,
      });
      upsertRoom(updated);
      closeRoomDialog();
      if (archived && room.id === currentRoomId) switchRoom("general");
    } catch (reason) {
      setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRoomDialogBusy(false);
    }
  }

  // 外面包一层：消息、白板里的提交号要能拿到「代码」面板的上下文（不改下面的缩进）
  /** 调用详情、Agent 设置里报错的处理入口：反馈、网络代理、运行时设置、日志、换模型、CLI 一键升级 */
  const diagnosticsActions: DiagnosticsActions = {
    report: (target) => setFeedbackView({ target }),
    ...(local.enabled ? { openProxySettings } : {}),
    ...(local.enabled && local.canManage
      ? {
          local,
          openRuntimeSettings: (tool: AgentCliTool) => {
            returnToAgentDialogRef.current = false;
            setRuntimesFocus(tool);
            setSettingsTab("runtimes");
            setSettingsOpen(true);
          },
        }
      : {}),
    ...(local.enabled
      ? {
          openAgentLogs: (agentName: string) => {
            const agent = localAgentFor(agentName);
            if (!agent) return;
            setSettingsLogsOpen(true);
            setSettingsAgentId(agent.id);
          },
        }
      : {}),
    ...(isOwner ? { retryWithModel: setRetryModelFor } : {}),
  };

  /**
   * 主窗口右边放着别人的房间（桌面端，本机页面）：对话区、右侧栏藏起来，那一块交给桌面端摆对方的页面。
   * 老版本桌面端没有 frame，照旧（它开的是单独的窗口）
   */
  const remoteFrameApi = remote.remote?.frame ? remote.remote : undefined;
  const remoteFrameEntry = remoteShown
    ? remote.guest.find(
        (entry) => entry.origin === remoteShown.origin && entry.room.id === remoteShown.roomId,
      )
    : undefined;
  const remoteFrameServer = remoteShown
    ? remote.groups.find((group) => group.origin === remoteShown.origin)
    : undefined;
  const remoteFrame =
    remoteShown && remoteFrameApi
      ? {
          api: remoteFrameApi,
          label: remoteFrameLabel(
            remoteFrameEntry?.room.name,
            remoteFrameServer?.name ?? remoteShown.origin,
          ),
        }
      : undefined;

  const page = (
    <main className="app-shell">
      <a className="skip-link" href="#main-content">
        {t("跳到消息区")}
      </a>

      {mobilePanel && (
        <Pressable
          className="panel-scrim"
          aria-label={t("关闭侧栏")}
          onClick={() => closeMobilePanel()}
        />
      )}

      <section
        className={`workspace ${membersCollapsed && !previewDocked ? "members-collapsed" : ""} ${roomsCollapsed || embedded ? "rooms-collapsed" : ""} ${previewDocked ? "preview-docked" : ""} ${remoteFrame ? "remote-shown" : ""}`}
        style={
          {
            "--sidebar-width": `${panelWidths.rooms}px`,
            // 停靠预览时右侧栏换成预览栏自己的宽度（默认更宽），收起预览恢复成员栏宽度
            "--panel-width": `${previewDocked ? panelWidths.preview : panelWidths.members}px`,
          } as CSSProperties
        }
      >
        <RoomSidebar
          activeRoomCount={activeRoomCount}
          attention={attention}
          attentionGroup={attentionGroup}
          closeMobilePanel={closeMobilePanel}
          connectionState={connectionState}
          currentRoomId={viewingRoomId}
          freezeRoomList={freezeRoomList}
          incidentAttention={incidentAttention}
          attentionFilter={
            attentionAgent
              ? {
                  agent: attentionAgent,
                  // 分组开着时故障单、规则提议也列在里面，被筛掉的一起算；
                  // 关着时侧栏只有房间行上的数字，被筛掉的只有别的 Agent 的任务
                  ...(attentionGroup
                    ? {
                        hidden:
                          attention.filteredOut +
                          incidents.attentionItems.length -
                          incidentAttention.length,
                        hiddenIncidents: incidents.attentionItems.filter(
                          (item) => item.kind === "incident",
                        ).length,
                      }
                    : { hidden: attention.filteredOut, hiddenIncidents: 0 }),
                  onClear: () => updateAttentionAgent(""),
                }
              : undefined
          }
          openOwnerDevices={local.enabled ? () => setOwnerDevicesOpen(true) : undefined}
          incidentEntry={
            incidents.enabled
              ? {
                  count: incidents.unhandled,
                  open: (trigger, focusId) => {
                    incidentsTriggerRef.current = trigger ?? null;
                    closeMobilePanel(false);
                    setActivityView(undefined);
                    setSchedulesOpen(false);
                    setIncidentsView({ tab: "incidents", focusId });
                  },
                }
              : undefined
          }
          isOwner={isOwner}
          mobilePanel={mobilePanel}
          fingerTyping={fingerTyping}
          scheduleCounts={schedules.counts}
          progressCounts={progressCounts}
          openSchedules={openSchedules}
          openActivity={openActivity}
          openProgress={toggleProgress}
          openRoomDialog={openRoomDialog}
          openRoomGroupMenu={openRoomGroupMenu}
          openFeedback={() => {
            setUserMenuOpen(false);
            closeMobilePanel(false);
            setFeedbackView({});
          }}
          openShortcuts={(trigger) => {
            shortcutsTriggerRef.current = trigger;
            setShortcutsOpen(true);
          }}
          panelWidths={panelWidths}
          renderRoomItem={renderRoomItem}
          resizePanel={resizePanel}
          roomNameOf={roomNameOf}
          roomReorder={roomReorder}
          roomStatusOf={roomStatusOf}
          roomsCloseRef={roomsCloseRef}
          remote={remote}
          openRemoteJoins={openRemoteJoinsSettings}
          openRemoteRoomMenu={openRemoteRoomMenu}
          openRemoteAgentMenu={openRemoteAgentMenu}
          remoteAgentsManageable={local.canManage}
          setImDialogOpen={setImDialogOpen}
          setConnectorsOpen={setConnectorsOpen}
          connectorIssues={connectorIssues}
          setMobilePanel={setMobilePanel}
          setSettingsOpen={setSettingsOpen}
          setShowArchivedRooms={setShowArchivedRooms}
          setThemePreference={setThemePreference}
          setUserMenuOpen={setUserMenuOpen}
          setUsername={setUsername}
          settingsTriggerRef={settingsTriggerRef}
          showArchivedRooms={showArchivedRooms}
          sidebarRooms={sidebarRooms}
          taskCounts={taskCounts}
          thawRoomList={thawRoomList}
          themePreference={themePreference}
          unreadMentionCount={unreadMentionCount}
          userMenuOpen={userMenuOpen}
          userMenuTriggerRef={userMenuTriggerRef}
          username={username}
        />

        <section className="chat-panel panel" id="main-content" tabIndex={-1}>
          <ChatHeader
            roomsCollapsed={roomsCollapsed}
            setRoomsCollapsed={setRoomsCollapsed}
            hostRooms={
              embedded
                ? { collapsed: embedHost?.roomsCollapsed ?? false, toggle: announceSidebarToggle }
                : undefined
            }
            mobilePanel={mobilePanel}
            openMobilePanel={openMobilePanel}
            currentRoomName={currentRoomName}
            online={online}
            messages={messages}
            currentRoomWorkspace={currentRoomWorkspace}
            currentRoom={currentRoom}
            isOwner={isOwner}
            local={local}
            loadRoomWorktrees={loadRoomWorktrees}
            loadWorkspaceDetail={loadWorkspaceDetail}
            openWorkspaceSource={openWorkspaceSource}
            openWorktrees={openWorktrees}
            setSettingsTab={setSettingsTab}
            setSettingsOpen={setSettingsOpen}
            startNewTopic={startNewTopic}
            artifactsButtonRef={artifactsButtonRef}
            artifactsOpen={artifactsOpen}
            setArtifactsOpen={setArtifactsOpen}
            artifactCount={artifactCount}
            canViewWorkspace={canViewWorkspace}
            workspaceButtonRef={workspaceButtonRef}
            workspaceOpen={workspaceOpen}
            setWorkspaceOpen={setWorkspaceOpen}
            workspaceChangeCount={workspaceChangeCount}
            share={share}
            previewDocked={previewDocked}
            membersCollapsed={membersCollapsed}
            setMembersCollapsed={setMembersCollapsed}
            setDockedPreview={setDockedPreview}
            {...(desktopTerminal
              ? { terminal: { open: desktopTerminal.open, toggle: desktopTerminal.toggle } }
              : {})}
          />
          {/* 桌面端：对话和终端面板放在一起，终端可以在底部、右侧或铺满；浏览器里这两层是 display: contents */}
          <div
            className="chat-body"
            data-terminal={desktopTerminal ? "" : undefined}
            data-terminal-maximized={
              desktopTerminal?.open && desktopTerminal.layout.maximized ? "" : undefined
            }
          >
            <div
              className="chat-main"
              // 终端最大化时对话还在下面排着（滚动位置、草稿都不动），但不能被 Tab 到、也不读给读屏
              inert={desktopTerminal?.open && desktopTerminal.layout.maximized ? true : undefined}
            >
              <ChatNotices
                error={error}
                setError={setError}
                showNotificationPrompt={showNotificationPrompt}
                invocations={invocations}
                messages={messages}
                worktreeNotices={worktreeNotices}
                setWorktreeNotices={setWorktreeNotices}
                isOwner={isOwner}
                local={local}
                currentRoomId={currentRoomId}
                setGotoNotice={setGotoNotice}
                extendAgentBudget={extendAgentBudget}
                dismissNotificationPrompt={dismissNotificationPrompt}
                ensureNotificationPermission={ensureNotificationPermission}
              />
              <MessageList
                scroll={scroll}
                win={messageWindow}
                earlier={earlierMessages}
                jump={jump}
                share={share}
                composer={composer}
                actions={actions}
                messages={messages}
                pendingMessages={pendingMessages.visible}
                onRetryPending={pendingMessages.retry}
                messagesLoaded={room.messagesLoaded}
                initialLoading={!room.hasLoadedRoomRef.current}
                loadingStatus={loadingStatus}
                currentRoomName={currentRoomName}
                currentRoomId={currentRoomId}
                currentRoomWorkspace={currentRoomWorkspace}
                username={username}
                guest={currentGuest}
                isOwner={isOwner}
                base={base}
                authToken={authToken}
                connectionState={connectionState}
                participants={participants}
                invocations={invocations}
                traces={room.traces}
                pendingApprovals={room.pendingApprovals}
                agentAvatarByName={agentAvatarByName}
                timeFormat={timeFormat}
                openMachineIds={openMachineIds}
                setOpenMachineIds={setOpenMachineIds}
                expandedChatterIds={expandedChatterIds}
                setExpandedChatterIds={setExpandedChatterIds}
                openSenderMenu={openSenderMenu}
                openContextMenu={setContextMenu}
                locateMessageFromMarkdown={locateMessageFromMarkdown}
                onRecordTodo={
                  isOwner && connectionState === "online" ? recordMessageTodo : undefined
                }
                dockPreview={dockPreview}
                setRetryModelFor={setRetryModelFor}
                localAgentFor={localAgentFor}
                openAgentTerminal={openAgentTerminal}
                {...(local.enabled ? { openProxySettings } : {})}
                canViewWorkspace={canViewWorkspace}
                openWorkspaceFor={openWorkspaceFor}
                seenTargets={attention.seenTargets}
                onSeenOnScreen={attention.markSeenOnScreen}
              />
              <ShareBar
                share={share}
                messages={messages}
                currentRoomName={currentRoomName}
                agentAvatarByName={agentAvatarByName}
              />
              <Composer
                composer={composer}
                showJumpToBottom={scroll.showJumpToBottom}
                pendingNewMessages={scroll.pendingNewMessages}
                jumpToLatest={scroll.jumpToLatest}
                connectionState={connectionState}
                sendShortcut={composerSendShortcut}
                fingerTyping={fingerTyping}
                richComposer={richComposer}
                currentRoomId={currentRoomId}
                onOpenSendSettings={openSendSettings}
                status={
                  <RunningChips
                    participants={participants}
                    invocations={invocations}
                    messages={messages}
                    roomId={currentRoomId}
                    username={username}
                    isOwner={isOwner}
                    jump={jump}
                  />
                }
              />
            </div>
            <TerminalDock state={desktopTerminal} cwd={currentRoomWorkspace} />
          </div>
        </section>

        {workspaceOpen && canViewWorkspace && (
          <WorkspacePanel
            api={workspaceRequest}
            roomId={currentRoomId}
            workspaceConfigured={Boolean(currentRoomWorkspace)}
            isOwner={isOwner}
            onOverview={recordWorkspaceOverview}
            focus={workspaceFocus}
            revealFile={
              local.enabled && local.mode === "local"
                ? (source, path) => local.revealWorkspaceFile(currentRoomId, source, path)
                : undefined
            }
            onClose={() => {
              setWorkspaceOpen(false);
              window.requestAnimationFrame(() => workspaceButtonRef.current?.focus());
            }}
            onOpenSettings={() => {
              if (!currentRoom || !workspaceButtonRef.current) return;
              setWorkspaceOpen(false);
              openRoomDialog({ mode: "manage", room: currentRoom }, workspaceButtonRef.current);
            }}
          />
        )}

        {artifactsOpen && (
          <ArtifactsPanel
            base={base}
            token={authToken}
            roomId={currentRoomId}
            epoch={artifactsEpoch}
            onCounts={setArtifactCounts}
            onLocate={(item) => {
              // 先关面板再跳：面板铺满时挡着聊天
              setArtifactsOpen(false);
              void locateMessage(item);
            }}
            onDock={(item) => {
              // 关掉铺满的产物面板，露出对话，文件停在右侧栏
              setArtifactsOpen(false);
              dockPreview(item, { senderId: item.senderId, seq: item.messageSeq });
            }}
            onClose={() => {
              setArtifactsOpen(false);
              window.requestAnimationFrame(() => artifactsButtonRef.current?.focus());
            }}
          />
        )}

        {progressPanel && (
          <ProgressOverviewPanel
            key={progressPanel.nonce}
            entries={whiteboardOverview.entries}
            rooms={rooms}
            currentRoomId={currentRoomId}
            status={whiteboardOverview.status}
            onOpen={(entry) => {
              closeProgress();
              openWhiteboardEntry(entry);
            }}
            onRetry={() => void whiteboardOverview.refresh().catch(() => undefined)}
            onClose={closeProgress}
          />
        )}

        {worktreesOpen && canManageWorktrees && (
          <WorktreePanel
            key={currentRoomId}
            roomId={currentRoomId}
            roomName={currentRoomName}
            api={local}
            onClose={() => {
              setWorktreesOpen(false);
              window.requestAnimationFrame(() => worktreesTriggerRef.current?.focus());
            }}
          />
        )}

        <SidePanel
          openProgressOverview={activeRoomCount > 1 ? toggleProgress : undefined}
          todoCount={[...room.todos.values()].filter((todo) => !todo.completed).length}
          todoPanel={
            <TodoPanel
              key={currentRoomId}
              todos={[...room.todos.values()]}
              members={participants}
              canManage={isOwner && connectionState === "online"}
              actions={todosApi}
              onLocate={(todo) => {
                if (todo.sourceMessageId && todo.sourceMessageSeq)
                  locateMessageFromMarkdown({
                    messageId: todo.sourceMessageId,
                    messageSeq: todo.sourceMessageSeq,
                  });
              }}
            />
          }
          roomWorkspace={currentRoom?.workspace}
          accessNow={accessNow}
          agentDialogOpen={agentDialogOpen}
          agentSettingsButton={agentSettingsButton}
          agentTaskSummary={agentTaskSummary}
          appendMention={appendMention}
          authToken={authToken}
          base={base}
          changeWhiteboardArchive={changeWhiteboardArchive}
          closeDockedPreview={closeDockedPreview}
          closeMobilePanel={closeMobilePanel}
          currentRoomId={currentRoomId}
          dockedNewerNotice={dockedNewerNotice}
          dockedGoneText={dockedGoneText}
          dockedPreview={dockedPreview}
          guest={currentGuest}
          isLeadAgent={isLeadAgent}
          isOwner={isOwner}
          loadWhiteboardHistory={loadWhiteboardHistory}
          local={local}
          localAgentNames={localAgentNames}
          isRemovedMember={(participant) => Boolean(removedAgentFor(participant))}
          memberRecoveryActions={memberRecoveryActions}
          locateProgress={locateProgress}
          membersCloseRef={membersCloseRef}
          mobilePanel={mobilePanel}
          offline={offline}
          online={online}
          openAgentDialog={openAgentDialog}
          openAgentTask={openAgentTask}
          openMemberMenu={openMemberMenu}
          panelWidths={panelWidths}
          previewDocked={previewDocked}
          progressGroups={progressGroups}
          removeWhiteboardEntry={removeWhiteboardEntry}
          resizePanel={resizePanel}
          setDockedPreview={setDockedPreview}
          openGuestAgentDialog={openGuestAgentDialog}
          setInviteDialogOpen={setInviteDialogOpen}
          setSidePanelTab={setSidePanelTab}
          sidePanelTab={sidePanelTab}
          whiteboard={whiteboard}
          whiteboardEpochRef={whiteboardEpochRef}
          pluginPanel={
            hasPluginPanels ? (
              <PluginSidePanel
                plugins={plugins}
                active={activePluginPanel}
                setActive={setActivePluginPanel}
                command={pluginCommand}
                base={base}
                authToken={authToken}
                roomId={currentRoomId}
                context={{
                  roomId: currentRoomId,
                  locale: getLocale(),
                  theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
                  viewer: isOwner ? "owner" : "guest",
                }}
                api={{
                  messages: (limit) =>
                    messages
                      .filter((message) => !message.deletedAt)
                      .slice(-limit)
                      .map((message) => ({
                        seq: message.seq,
                        sender: message.senderName,
                        content: message.content,
                        createdAt: message.createdAt,
                      })),
                  members: () =>
                    participants.map((participant) => ({
                      name: participant.username,
                      type: participant.type,
                      online: participant.status !== "offline",
                    })),
                  insertIntoComposer: insertPluginText,
                }}
              />
            ) : undefined
          }
        />
        {remoteFrame && (
          <RemoteRoomFrame
            remote={remoteFrame.api}
            roomsCollapsed={roomsCollapsed}
            label={remoteFrame.label}
          />
        )}
      </section>
      {/* 右边放着别人的房间时，底栏说的是本机当前房间的事，先藏起来（对方页面有它自己的底栏） */}
      {statusBarVisible && !remoteFrame && (
        <StatusBar
          connectionState={connectionState}
          meta={meta}
          participants={participants}
          leadAgentName={currentRoom?.leadAgent ?? undefined}
          leadAuto={isAutoLead(currentRoom)}
          setLeadAgent={isOwner ? (name) => void setLeadAgent(name) : undefined}
          isOwner={isOwner}
          local={local}
          im={
            isOwner && authToken && !meta?.sandbox
              ? {
                  base,
                  token: authToken,
                  dialogOpen: imDialogOpen,
                  open: (focusId, options) => {
                    setImFocus(focusId);
                    setImUpgrade(Boolean(focusId && options?.upgrade));
                    setImDialogOpen(true);
                  },
                }
              : undefined
          }
          incidents={
            incidents.enabled
              ? {
                  count: incidents.unhandled,
                  open: (trigger) => {
                    incidentsTriggerRef.current = trigger;
                    setActivityView(undefined);
                    setSchedulesOpen(false);
                    setIncidentsView({ tab: "incidents" });
                  },
                }
              : undefined
          }
          openAgentTasks={(trigger) => openActivity("tasks", trigger)}
          openSettings={(tab) => {
            setSettingsTab(tab);
            setSettingsOpen(true);
          }}
          openRuntimeHub={(focusMcp) => {
            setRuntimeHubFocus(focusMcp);
            setRuntimeHubOpen(true);
          }}
          runtimeHubOpen={runtimeHubOpen}
          openProxySettings={openProxySettings}
          settingsOpen={settingsOpen}
          messageNotifications={messageNotifications}
          updateMessageNotifications={updateMessageNotifications}
          sendShortcut={sendShortcut}
          setSendShortcut={setSendShortcut}
          themePreference={themePreference}
          setThemePreference={setThemePreference}
          interfaceDensity={interfaceDensity}
          setInterfaceDensity={setInterfaceDensity}
          localePreference={localePreference}
          hide={() => setStatusBarVisible(false)}
        />
      )}
      {dockedPreview?.popped && (
        <FilePreview
          key={dockedPreview.attachment.id}
          attachment={dockedPreview.attachment}
          base={base}
          token={authToken}
          onClose={closeDockedPreview}
          onUnavailable={dockedPreview.restored ? closeDockedPreview : undefined}
          goneText={dockedGoneText}
          onDock={() => setDockedPreview((current) => current && { ...current, popped: false })}
          notice={dockedNewerNotice}
        />
      )}

      {activityView && (
        <ActivityPanel
          view={activityView}
          rooms={rooms}
          mentions={mentionMessages}
          readSeqs={readSeqs}
          invocations={[...activeInvocations.values()]}
          invocationMessages={invocationMessages}
          isAgentOnline={(invocation) =>
            invocation.roomId === currentRoomId
              ? participants.some(
                  (participant) =>
                    participant.username === invocation.agentName &&
                    participant.status !== "offline",
                )
              : onlineInvocationIds.has(invocation.id)
          }
          participants={participants}
          search={searchMessages}
          loadSearchMembers={loadSearchMembers}
          currentRoomId={currentRoomId}
          onOpenMessage={openMessage}
          onOpenTask={attention.open}
          onMarkMentionsRead={markMentionsRead}
          onDismiss={dismissInvocations}
          // 房主能停任何房间的；访客只能停全是自己发起的一轮（服务端同样这么判）
          canStop={(invocation) =>
            canCancelInvocation(invocation) &&
            (isOwner || guestCanStopTurn(invocation, activeInvocations.values(), username))
          }
          onStop={async (invocation) => {
            const updated = await stopInvocation(invocation);
            if (updated) mergeInvocation(updated);
            return updated;
          }}
          usageRoomId={currentRoomId}
          loadUsage={loadUsage}
          onStartTopic={async () => {
            const confirmed = await confirmAction({
              title: t("开启新话题？"),
              message: t("房间里的 Agent 都会丢掉之前的会话，从头开始；历史消息保留。"),
              confirmLabel: t("开启新话题"),
            });
            if (confirmed) {
              startNewTopic();
              closeActivity();
            }
          }}
          onClose={closeActivity}
        />
      )}

      {schedulesOpen && (
        <SchedulesDialog
          schedules={schedules.schedules}
          invocations={schedules.invocations}
          isAgentOnline={(schedule, invocation) =>
            schedule.roomId === currentRoomId
              ? participants.some(
                  (participant) =>
                    participant.type === "agent" &&
                    participant.username.toLocaleLowerCase() ===
                      schedule.agentName.toLocaleLowerCase() &&
                    participant.status !== "offline",
                )
              : Boolean(invocation && schedules.onlineInvocationIds.has(invocation.id))
          }
          roomName={roomNameOf}
          currentRoomId={currentRoomId}
          onCancel={schedules.cancel}
          onPause={schedules.pause}
          onResume={schedules.resume}
          onJump={(roomId, messageId) => {
            closeSchedules(false);
            openRoomMessage(roomId, messageId);
          }}
          onOpenRoom={(roomId) => {
            closeSchedules(false);
            switchRoom(roomId);
          }}
          onClose={() => closeSchedules()}
        />
      )}

      {incidentsView && !feedbackView && incidents.enabled && (
        <IncidentsDialog
          tab={incidentsView.tab}
          focusId={incidentsView.focusId}
          incidents={incidents}
          slowOps={slowOpsState}
          rooms={rooms}
          currentRoomId={currentRoomId}
          username={username}
          loadAgents={loadRoomAgents}
          onFeedback={(incident, contribute) => {
            setFeedbackView({ incident, contribute });
          }}
          onTab={(tab) => setIncidentsView({ tab })}
          onClose={() => {
            setIncidentsView(undefined);
            incidentsTriggerRef.current?.focus();
          }}
        />
      )}

      {feedbackView && (
        <FeedbackDialog
          local={local}
          meta={meta}
          participants={participants}
          recentIncident={
            feedbackView.incident ??
            incidents.data?.incidents
              .slice()
              .sort(
                (first, second) => Date.parse(second.lastSeenAt) - Date.parse(first.lastSeenAt),
              )[0]
          }
          startContributing={feedbackView.contribute}
          prefillIncident={Boolean(feedbackView.incident)}
          target={feedbackView.target}
          loadDiagnostics={loadFeedbackDiagnostics}
          canContribute={isOwner && local.enabled === true && local.mode === "local"}
          onContribute={(agent, task) => {
            if (
              !isOwner ||
              !local.enabled ||
              local.mode !== "local" ||
              !contributionAgents(local.agents, participants).some((item) => item.name === agent)
            ) {
              return Promise.reject(new Error(t("当前 Agent 不可用于本机贡献任务。")));
            }
            return sendContribution(room.socketRef.current, agent, task);
          }}
          onClose={() => setFeedbackView(undefined)}
        />
      )}

      {gotoOpen && (
        <GoToPalette
          items={buildGoToItems({
            rooms,
            currentRoomId,
            participants,
            invocations: activeInvocations.values(),
            attention: attention.items,
            messages: invocationMessages,
            statusLabel: (invocation) =>
              invocationStatusLabel(
                invocation,
                invocation.roomId === currentRoomId
                  ? participants.some(
                      (participant) =>
                        participant.id === invocation.agentId && participant.status !== "offline",
                    )
                  : onlineInvocationIds.has(invocation.id),
              ),
          })}
          onSelect={(item) => {
            if (item.kind === "room") switchRoom(item.room.id);
            else if (item.kind === "task") attention.open(item.invocation);
            else if (item.task) attention.open(item.task);
            else appendMention(item.participant.username);
          }}
          onNextAttention={jumpToNextAttention}
          onClose={() => setGotoOpen(false)}
        />
      )}
      {shortcutsOpen && <ShortcutsHelp onClose={closeShortcuts} />}
      {contextMenu && <ContextMenu menu={contextMenu} onClose={closeContextMenu} />}
      {gotoNotice && (
        <div className="goto-toast" role="status">
          {gotoNotice}
        </div>
      )}

      {isOwner && !guest && (
        <JoinRemoteHost local={local} {...(authToken ? { nearby: { base, authToken } } : {})} />
      )}
      {isOwner && !guest && (
        <NearbyOfferCards
          offers={nearbyOffers.offers}
          onResolve={(offer, action) => void nearbyOffers.resolve(offer, action)}
          knocks={nearbyOffers.knocks}
          rooms={liveRooms}
          currentRoomId={currentRoomId}
          onApprove={nearbyOffers.approve}
          onReject={(knock, block) => void nearbyOffers.reject(knock, block)}
        />
      )}
      {/* 房主，或者房主允许在这个房间再邀请别人的访客（用他自己的令牌发，Server 会压期限和权限） */}
      {inviteDialogOpen && authToken && (isOwner || currentGuest?.allowInvite) && (
        <InviteDialog
          base={base}
          adminToken={authToken}
          inviter={username}
          roomId={currentRoomId}
          linkFor={(token) => `${inviteLink()}?invite=${token}`}
          lanBlocked={isOwner ? lanBlocked : undefined}
          guest={
            !isOwner && currentGuest
              ? {
                  expiresAt: guestExpiresAt,
                  allowAgents: currentGuest.allowAgents,
                  showTrace: currentGuest.showTrace !== false,
                  showFiles: guestShowFiles,
                }
              : undefined
          }
          onClose={() => setInviteDialogOpen(false)}
        />
      )}
      {retryModelFor && (
        <RetryModelDialog
          key={retryModelFor.id}
          agentName={retryModelFor.agentName}
          currentModel={retryModelAgent?.model}
          currentEffort={retryModelAgent?.effort}
          load={
            retryModelAgent ? (refresh) => local.models(retryModelAgent.id, refresh) : undefined
          }
          onRetry={(model, effort) => {
            retryInvocation(retryModelFor, model || undefined, effort || undefined);
            setRetryModelFor(undefined);
          }}
          onClose={() => setRetryModelFor(undefined)}
        />
      )}
      {settingsAgent && (
        <AgentSettingsDialog
          key={settingsAgent.id}
          agent={settingsAgent}
          lead={
            currentRoom?.leadAgent?.toLocaleLowerCase() === settingsAgent.name.toLocaleLowerCase()
          }
          lastModel={
            participants.find(
              (participant) =>
                participant.type === "agent" &&
                participant.username.toLocaleLowerCase() === settingsAgent.name.toLocaleLowerCase(),
            )?.lastModel
          }
          local={local}
          takenNames={
            new Set([
              ...participants.map((participant) => participant.username.toLocaleLowerCase()),
              ...local.agents.map((agent) => agent.name.toLocaleLowerCase()),
            ])
          }
          roomWorkspace={currentRoomWorkspace ?? undefined}
          newSessionPending={
            participants.find(
              (participant) =>
                participant.type === "agent" &&
                participant.username.toLocaleLowerCase() === settingsAgent.name.toLocaleLowerCase(),
            )?.newSessionPending
          }
          onNewSession={() => local.newSession(settingsAgent.id, currentRoomId)}
          onOpenTerminal={() => void openAgentTerminal(settingsAgent)}
          initialLogsOpen={settingsLogsOpen}
          onReport={() => {
            setSettingsAgentId(undefined);
            setFeedbackView({ target: { kind: "agent", agentName: settingsAgent.name } });
          }}
          onClose={() => {
            setSettingsAgentId(undefined);
            setSettingsLogsOpen(false);
          }}
        />
      )}
      {remoteSettingsName && (
        <RemoteAgentSettingsDialog
          key={`${currentRoomId}:${remoteSettingsName}`}
          roomId={currentRoomId}
          name={remoteSettingsName}
          lastModel={
            participants.find(
              (participant) =>
                participant.type === "agent" &&
                participant.username.toLocaleLowerCase() === remoteSettingsName.toLocaleLowerCase(),
            )?.lastModel
          }
          local={local}
          onClose={() => setRemoteSettingsName(undefined)}
        />
      )}
      {identityTarget && identityTarget.roomId === currentRoomId && (
        <AgentIdentityDialog
          key={identityTarget.id}
          participant={
            participants.find((participant) => participant.id === identityTarget.id) ??
            identityTarget
          }
          onSave={(identity) => saveAgentIdentity(identityTarget, identity)}
          onClose={() => setIdentityTarget(undefined)}
        />
      )}
      {guestDialog && guestDialog.participant.roomId === currentRoomId && isOwner && authToken && (
        <GuestMemberDialog
          key={`${guestDialog.participant.id}:${guestDialog.action}`}
          action={guestDialog.action}
          participant={
            participants.find((participant) => participant.id === guestDialog.participant.id) ??
            guestDialog.participant
          }
          base={base}
          adminToken={authToken}
          now={accessNow}
          rooms={guestRoomChoices}
          onClose={() => setGuestDialog(undefined)}
        />
      )}
      {imDialogOpen && isOwner && authToken && (
        <ImDialog
          base={base}
          adminToken={authToken}
          roomId={currentRoomId}
          ownerName={username}
          {...(imFocus ? { focusId: imFocus, upgrade: imUpgrade } : {})}
          rooms={rooms
            .filter((room) => !room.archivedAt)
            .map((room) => ({ id: room.id, name: room.name }))}
          lanBlocked={lanBlocked}
          onClose={() => setImDialogOpen(false)}
        />
      )}
      {connectorsOpen && isOwner && authToken && (
        <ConnectorsDialog
          base={base}
          adminToken={authToken}
          roomId={currentRoomId}
          ownerName={username}
          rooms={rooms
            .filter((room) => !room.archivedAt)
            .map((room) => ({ id: room.id, name: room.name }))}
          initialSection={connectorIssues > 0 ? "connected" : "all"}
          onClose={() => setConnectorsOpen(false)}
        />
      )}
      {guestAgentDialogOpen && currentGuest && (
        <GuestAgentDialog
          base={base}
          guestToken={currentGuest.token}
          roomId={currentRoomId}
          username={currentGuest.username}
          expiresAt={guestExpiresAt}
          onClose={() => setGuestAgentDialogOpen(false)}
        />
      )}

      {agentDialogOpen && (
        <AgentSetupDialog
          rejoin={rejoinAgent}
          agentAccess={agentAccess}
          agentConnected={agentConnected}
          agentDialogCloseRef={agentDialogCloseRef}
          agentDialogRef={agentDialogRef}
          agentProvider={agentProvider}
          agentProviderChosen={agentProviderChosen}
          agentStep={agentStep}
          agentStepHeadingRef={agentStepHeadingRef}
          base={base}
          chooseAgentAccess={chooseAgentAccess}
          closeAgentDialog={closeAgentDialog}
          commandCopied={commandCopied}
          copyCommand={copyCommand}
          copyError={copyError}
          goToAgentStep={goToAgentStep}
          local={local}
          meta={meta}
          openRuntimeSettings={openRuntimeSettings}
          selectedAgentCommand={selectedAgentCommand}
          setAgentConnected={setAgentConnected}
          setAgentProvider={setAgentProvider}
          setAgentProviderChosen={setAgentProviderChosen}
          takenAgentNames={takenAgentNames}
          username={username}
          lanBlocked={lanBlocked}
        />
      )}

      {ownerDevicesOpen && local.enabled && (
        <OwnerDevicesDialog
          local={local}
          onClose={() => {
            setOwnerDevicesOpen(false);
            returnFocus(userMenuTriggerRef.current);
          }}
        />
      )}

      {runtimeHubOpen && local.enabled && (
        <RuntimeHubDialog
          api={local}
          {...(runtimeHubFocus ? { focusMcp: runtimeHubFocus } : {})}
          onJump={jumpFromRuntimeHub}
          onClose={() => setRuntimeHubOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          attentionAgent={attentionAgent}
          attentionAgents={attentionAgents}
          attentionDelivery={attentionDelivery}
          attentionGroup={attentionGroup}
          attentionSound={attentionSound}
          autoSaveDraft={autoSaveDraft}
          closeSettings={closeSettings}
          openRuntimeHub={openRuntimeHub}
          openMembers={openMembersFromSettings}
          currentRoomId={currentRoomId}
          draft={draft}
          ensureNotificationPermission={ensureNotificationPermission}
          interfaceDensity={interfaceDensity}
          local={local}
          localePreference={localePreference}
          messageNotifications={messageNotifications}
          messageSize={messageSize}
          notificationPermission={notificationPermission}
          notificationSound={notificationSound}
          presenceNotifications={presenceNotifications}
          reduceMotion={reduceMotion}
          richComposer={richComposer}
          rooms={liveRooms}
          remoteJoinFocus={remoteJoinFocus}
          clearRemoteJoinFocus={clearRemoteJoinFocus}
          runtimesFocus={runtimesFocus}
          sendShortcut={sendShortcut}
          setAttentionGroup={setAttentionGroup}
          setAttentionSound={setAttentionSound}
          updateAttentionAgent={updateAttentionAgent}
          setAutoSaveDraft={setAutoSaveDraft}
          setComposerPreview={setComposerPreview}
          setInterfaceDensity={setInterfaceDensity}
          setMessageSize={setMessageSize}
          setNotificationSound={setNotificationSound}
          setReduceMotion={setReduceMotion}
          statusBarVisible={statusBarVisible}
          setStatusBarVisible={setStatusBarVisible}
          setRichComposer={setRichComposer}
          setSendShortcut={setSendShortcut}
          setSettingsTab={setSettingsTab}
          setThemePreference={setThemePreference}
          setThreadWidth={setThreadWidth}
          setTimeFormat={setTimeFormat}
          settingsCloseRef={settingsCloseRef}
          settingsDialogRef={settingsDialogRef}
          settingsTab={settingsTab}
          themePreference={themePreference}
          threadWidth={threadWidth}
          timeFormat={timeFormat}
          updateAttentionDelivery={updateAttentionDelivery}
          updateMessageNotifications={updateMessageNotifications}
          updatePresenceNotifications={updatePresenceNotifications}
          username={username}
          visibleSettingsTabs={visibleSettingsTabs}
          nearby={isOwner && !guest && authToken ? { base, authToken, lanBlocked } : undefined}
        />
      )}

      {roomDialog && (
        <RoomDialog
          agentAvatarByName={agentAvatarByName}
          archiveConfirmOpen={archiveConfirmOpen}
          authToken={authToken ?? ""}
          serverBase={base}
          clearConfirmOpen={clearConfirmOpen}
          clearRoom={clearRoom}
          clearWhiteboard={clearWhiteboard}
          closeRoomDialog={closeRoomDialog}
          currentRoomId={currentRoomId}
          deleteConfirmOpen={deleteConfirmOpen}
          deleteRoom={deleteRoom}
          isOwner={isOwner}
          leadCandidates={leadCandidates}
          local={local}
          {...(isOwner && authToken
            ? {
                openImConnection: (connectionId: string) => {
                  closeRoomDialog();
                  setImFocus(connectionId);
                  setImUpgrade(false);
                  setImDialogOpen(true);
                },
              }
            : {})}
          roomDialog={roomDialog}
          roomDialogBusy={roomDialogBusy}
          roomDialogCloseRef={roomDialogCloseRef}
          roomDialogError={roomDialogError}
          roomDialogId={roomDialogId}
          roomDialogLead={roomDialogLead}
          roomDialogName={roomDialogName}
          roomDialogRef={roomDialogRef}
          roomDialogWorkspace={roomDialogWorkspace}
          setArchiveConfirmOpen={setArchiveConfirmOpen}
          setClearConfirmOpen={setClearConfirmOpen}
          setClearWhiteboard={setClearWhiteboard}
          setDeleteConfirmOpen={setDeleteConfirmOpen}
          setRoomArchived={setRoomArchived}
          setRoomDialogId={setRoomDialogId}
          setRoomDialogLead={setRoomDialogLead}
          setRoomDialogName={setRoomDialogName}
          setRoomDialogWorkspace={setRoomDialogWorkspace}
          submitCreateRoom={submitCreateRoom}
          submitRenameRoom={submitRenameRoom}
          username={username}
        />
      )}
      {/* 右下角一列：任务提醒在上，更新的提示 / 进度卡片在下 */}
      <div
        className={`corner-dock ${remoteFrame && !roomsCollapsed ? "beside-remote" : ""}`}
        style={
          remoteFrame && !roomsCollapsed
            ? ({ "--dock-width": `${Math.max(0, panelWidths.rooms - 24)}px` } as CSSProperties)
            : undefined
        }
      >
        <AttentionToasts
          toasts={attention.toasts}
          roomName={roomNameOf}
          onOpen={attention.open}
          onDismiss={attention.dismissToast}
          onDismissAll={attention.dismissAllToasts}
        />
        <UpdateCorner {...(local.enabled ? { openProxySettings } : {})} />
        <TelemetryNotice
          local={local}
          paused={settingsOpen}
          sent={messageSent}
          onOpenSettings={openTelemetrySettings}
        />
      </div>
      {showOnboarding && onboardingOpen && (
        <OnboardingGuide steps={onboardingSteps} onClose={closeOnboarding} />
      )}
      {showOnboarding && !onboardingOpen && !agentDialogOpen && !imDialogOpen && (
        <Button className="onboarding-resume" onClick={() => setOnboardingOpen(true)}>
          {t("继续上手引导（{0}/{1}）", {
            0: onboardingSteps.filter((step) => step.done).length,
            1: onboardingSteps.length,
          })}
        </Button>
      )}
    </main>
  );
  return (
    // 设置里的 12/24 小时制：Agent 任务、调用详情、邮件提醒、连接器这些面板都从这里读
    <TimeFormatContext.Provider value={timeFormat}>
      <WorkspaceRefsContext.Provider value={workspaceRefs}>
        <AttachmentLocalOpenContext.Provider value={openAttachmentLocally}>
          <DiagnosticsContext.Provider value={diagnosticsActions}>
            <ShareAddressContext.Provider value={shareAddress}>
              {/* 邮件卡片的看全文、已读 / 星标：只给房主本人 */}
              <MailReaderProvider base={base} token={authToken} enabled={isOwner && !guest}>
                {page}
              </MailReaderProvider>
            </ShareAddressContext.Provider>
          </DiagnosticsContext.Provider>
        </AttachmentLocalOpenContext.Provider>
      </WorkspaceRefsContext.Provider>
    </TimeFormatContext.Provider>
  );
}
