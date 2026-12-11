import { Fragment } from "react";
import { t } from "./i18n";
import { PanelResizer, type ResizablePanel } from "./panel-resizer";
import { FilePreview } from "./attachments";
import { fitSideTabs, stopActivationKeys } from "./ui-utils";
import { sidePanelTabs, type MobilePanel, type SidePanelTab } from "./app-storage";
import { Icon } from "./app-icons";
import { Tooltip } from "./tooltip";
import { customPersona } from "./persona";
import {
  ProgressPanel,
  type ProgressGroup,
  type ProgressItem,
  type ProgressTarget,
} from "./progress";
import { WhiteboardPanel } from "./whiteboard";
import { avatarHueStyle, AvatarGlyph } from "./avatar";
import { OutdatedBadge } from "./local-agent-updates";
import { MemberWorkspaceBadge, memberWorkspaceCwdHint } from "./member-workspace";
import { LeadMark, MemberBusyDot, MemberElapsed, MemberName, MemberNameRow } from "./member-badge";
import { MemberHiveToolsBadge } from "./member-hive-tools";
import { MemberContextBadge } from "./member-context";
import { memberModel, useRuntimeModels, type RuntimeModelLists } from "./agent-models";
import { MemberSandboxBadge } from "./member-sandbox";
import { GuestMemberActions, GuestAccessBadge } from "./invite-dialog";
import { agentProviderLabel } from "./agent-setup";
import type { Participant, WhiteboardEntry } from "@superhive/protocol";
import type {
  Dispatch,
  SetStateAction,
  ReactNode,
  RefObject,
  MouseEvent as ReactMouseEvent,
} from "react";
import type { LocalAgentsState } from "./local-agents";
import type { GuestAccess } from "./access-gate";
import { IconButton } from "./button";
import type { DockedPreview } from "./room-side-state";
import { useLongPress } from "./long-press";
import { Pressable } from "./pressable";

/** 右侧栏：成员、进展、定时三个标签页，或停靠在这里的文件预览 */
export function SidePanel({
  roomWorkspace,
  accessNow,
  agentDialogOpen,
  agentSettingsButton,
  agentTaskSummary,
  appendMention,
  authToken,
  base,
  changeWhiteboardArchive,
  closeDockedPreview,
  closeMobilePanel,
  currentRoomId,
  dockedNewerNotice,
  dockedGoneText,
  dockedPreview,
  guest,
  guestRoomChoices,
  isLeadAgent,
  isOwner,
  loadWhiteboardHistory,
  local,
  localAgentNames,
  isRemovedMember,
  memberRecoveryActions,
  locateProgress,
  membersCloseRef,
  mobilePanel,
  offline,
  online,
  openAgentDialog,
  openAgentTask,
  openMemberMenu,
  panelWidths,
  previewDocked,
  progressGroups,
  removeWhiteboardEntry,
  resizePanel,
  setDockedPreview,
  setError,
  setGuestAgentDialogOpen,
  setInviteDialogOpen,
  setSidePanelTab,
  sidePanelTab,
  whiteboard,
  whiteboardEpochRef,
  pluginPanel,
  todoPanel,
  todoCount = 0,
  openProgressOverview,
}: {
  todoPanel?: ReactNode;
  todoCount?: number;
  /** 「进展」顶上的「所有房间」：打开「进展」看板大面板、从全部房间看起；只能看一个房间时不给 */
  openProgressOverview?: ((trigger: HTMLElement) => void) | undefined;
  accessNow: number;
  /** 当前房间有已批准的插件面板时传入：多出一个「插件」标签页 */
  pluginPanel?: ReactNode;
  agentDialogOpen: boolean;
  agentSettingsButton: (name: string) => ReactNode;
  /**
   * Agent 手上在办的事：有的话点成员行跳过去，而不是 @ 它。attention 是停下在等人处理的那类（「等你回答」等），
   * 会先跳到那里；runningSince 是正在执行的那一轮的开始时间，名字旁显示已经跑了多久
   */
  agentTaskSummary: (name: string) => AgentTaskSummary | undefined;
  appendMention: (usernameToMention: string) => void;
  authToken: string | undefined;
  base: string;
  changeWhiteboardArchive: (entries: WhiteboardEntry[], archive: boolean) => Promise<void>;
  closeDockedPreview: () => void;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  currentRoomId: string;
  dockedNewerNotice: ReactNode | undefined;
  /** 停靠的文件已按保留设置删除时显示的一句 */
  dockedGoneText?: string | undefined;
  dockedPreview: DockedPreview | undefined;
  guest: GuestAccess | undefined;
  /** 房主给访客「也让他进…」时能选的房间（没归档的） */
  guestRoomChoices?: Array<{ id: string; name: string }>;
  isLeadAgent: (participant: Participant) => boolean;
  isOwner: boolean;
  /** 当前房间设置的工作区：和成员上报的对比，看工作区变更是否已生效 */
  roomWorkspace: string | undefined;
  loadWhiteboardHistory: () => Promise<void>;
  local: LocalAgentsState;
  localAgentNames: Set<string>;
  isRemovedMember: (participant: Participant) => boolean;
  memberRecoveryActions: (participant: Participant) => ReactNode;
  locateProgress: (target: ProgressTarget) => void;
  membersCloseRef: RefObject<HTMLButtonElement | null>;
  mobilePanel: MobilePanel | undefined;
  offline: Participant[];
  online: Participant[];
  openAgentDialog: (trigger: HTMLButtonElement) => void;
  openAgentTask: (name: string) => void;
  openMemberMenu: (
    event: ReactMouseEvent<HTMLElement>,
    participant: Participant,
    anchor?: HTMLElement,
  ) => void;
  panelWidths: { rooms: number; members: number; preview: number };
  previewDocked: boolean;
  progressGroups: Record<ProgressGroup, ProgressItem[]>;
  removeWhiteboardEntry: (entry: WhiteboardEntry) => void;
  resizePanel: (panel: ResizablePanel, width: number) => void;
  setDockedPreview: Dispatch<SetStateAction<DockedPreview | undefined>>;
  setError: Dispatch<SetStateAction<string | undefined>>;
  setGuestAgentDialogOpen: Dispatch<SetStateAction<boolean>>;
  setInviteDialogOpen: Dispatch<SetStateAction<boolean>>;
  setSidePanelTab: Dispatch<SetStateAction<SidePanelTab>>;
  sidePanelTab: SidePanelTab;
  whiteboard: ReadonlyMap<string, WhiteboardEntry>;
  whiteboardEpochRef: RefObject<number>;
}) {
  // 触屏长按成员行打开右键菜单
  const longPress = useLongPress();
  /** 触屏没有右键：每行右边一个「⋯」打开同一份成员菜单（鼠标下不显示，见 shell.css） */
  const memberMoreButton = (participant: Participant) => (
    <IconButton
      className="member-more"
      label={t("{0} 的更多操作", { 0: participant.username })}
      tooltip={false}
      aria-haspopup="menu"
      onClick={(event) => openMemberMenu(event, participant, event.currentTarget)}
    >
      <Icon name="more" size={16} />
    </IconButton>
  );
  // 每种运行时的模型列表：成员副标题把模型 id 换成名称，设置是「运行时默认」时找出默认的那个
  const runtimeModels = useRuntimeModels(local.canManage ? local.agents : [], local.models);
  const progressCount = todoCount + progressGroups.attention.length;
  const progressHint = t("未完成待办 {0} 件 · 需要你处理 {1} 件", {
    0: todoCount,
    1: progressGroups.attention.length,
  });
  const reconnectHint = (participant: Participant) =>
    offlineReconnectHint(participant, { isOwner, local, localAgentNames, isRemovedMember });
  const offlineGroups = [
    {
      label: "离线 · {0}",
      members: offline.filter((participant) => !isRemovedMember(participant)),
    },
    { label: "已移除 · {0}", members: offline.filter(isRemovedMember) },
  ];
  return (
    <aside
      className={`members-panel panel ${mobilePanel === "members" ? "mobile-open" : ""}`}
      aria-label={t("成员列表")}
    >
      {previewDocked && dockedPreview ? (
        <>
          <PanelResizer panel="preview" width={panelWidths.preview} onResize={resizePanel} />
          <FilePreview
            key={dockedPreview.attachment.id}
            attachment={dockedPreview.attachment}
            base={base}
            token={authToken}
            docked
            onClose={closeDockedPreview}
            onUnavailable={dockedPreview.restored ? closeDockedPreview : undefined}
            onUndock={() => setDockedPreview((current) => current && { ...current, popped: true })}
            notice={dockedNewerNotice}
            goneText={dockedGoneText}
          />
        </>
      ) : (
        <>
          <PanelResizer panel="members" width={panelWidths.members} onResize={resizePanel} />
          <div className="panel-heading side-panel-heading">
            <div
              className="side-tabs"
              role="tablist"
              aria-label={t("侧栏视图")}
              ref={fitSideTabs}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const tabs: SidePanelTab[] = pluginPanel
                  ? [...sidePanelTabs, "plugins"]
                  : sidePanelTabs;
                const index = tabs.indexOf(sidePanelTab);
                const next: SidePanelTab =
                  event.key === "Home"
                    ? tabs[0]!
                    : event.key === "End"
                      ? tabs.at(-1)!
                      : tabs[
                          (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length
                        ]!;
                setSidePanelTab(next);
                event.currentTarget.querySelector<HTMLButtonElement>(`#side-tab-${next}`)?.focus();
              }}
            >
              <Tooltip content={t("成员")}>
                <Pressable
                  role="tab"
                  id="side-tab-members"
                  aria-selected={sidePanelTab === "members"}
                  aria-controls="side-panel-members"
                  tabIndex={sidePanelTab === "members" ? 0 : -1}
                  className={sidePanelTab === "members" ? "active" : ""}
                  onClick={() => setSidePanelTab("members")}
                >
                  <Icon name="users" size={15} />
                  <span className="side-tab-label">{t("成员")}</span>
                  <span
                    className="side-tab-count"
                    aria-label={t("{0} 位在线", { 0: online.length })}
                  >
                    {online.length}
                  </span>
                </Pressable>
              </Tooltip>
              <Tooltip content={progressHint}>
                <Pressable
                  role="tab"
                  id="side-tab-whiteboard"
                  aria-selected={sidePanelTab === "whiteboard"}
                  aria-controls="side-panel-whiteboard"
                  tabIndex={sidePanelTab === "whiteboard" ? 0 : -1}
                  className={sidePanelTab === "whiteboard" ? "active" : ""}
                  onClick={() => setSidePanelTab("whiteboard")}
                >
                  <Icon name="board" size={15} />
                  <span className="side-tab-label">{t("进展")}</span>
                  {progressCount > 0 && (
                    <span
                      className={`side-tab-count${progressGroups.attention.length ? " warning" : ""}`}
                      aria-label={progressHint}
                    >
                      {progressCount}
                    </span>
                  )}
                </Pressable>
              </Tooltip>
              {pluginPanel && (
                <Tooltip content={t("插件")}>
                  <Pressable
                    role="tab"
                    id="side-tab-plugins"
                    aria-selected={sidePanelTab === "plugins"}
                    aria-controls="side-panel-plugins"
                    tabIndex={sidePanelTab === "plugins" ? 0 : -1}
                    className={sidePanelTab === "plugins" ? "active" : ""}
                    onClick={() => setSidePanelTab("plugins")}
                  >
                    <Icon name="plug" size={15} />
                    <span className="side-tab-label">{t("插件")}</span>
                  </Pressable>
                </Tooltip>
              )}
            </div>
            <IconButton
              ref={membersCloseRef}
              className="panel-close"
              label={t("关闭成员列表")}
              onClick={() => closeMobilePanel()}
            >
              <Icon name="close" />
            </IconButton>
          </div>
          {sidePanelTab === "plugins" && pluginPanel ? (
            <div
              className="plugin-side-scroll"
              role="tabpanel"
              id="side-panel-plugins"
              aria-labelledby="side-tab-plugins"
            >
              {pluginPanel}
            </div>
          ) : sidePanelTab === "whiteboard" ? (
            <div
              className="whiteboard-scroll"
              role="tabpanel"
              id="side-panel-whiteboard"
              aria-labelledby="side-tab-whiteboard"
              tabIndex={0}
            >
              <ProgressPanel
                key={currentRoomId}
                groups={progressGroups}
                onLocate={locateProgress}
                {...(openProgressOverview ? { onOpenOverview: openProgressOverview } : {})}
                todos={todoPanel}
                board={
                  <WhiteboardPanel
                    entries={whiteboard}
                    canManage={isOwner}
                    onRemove={removeWhiteboardEntry}
                    onArchive={changeWhiteboardArchive}
                    loadHistory={loadWhiteboardHistory}
                    historyEpoch={whiteboardEpochRef.current}
                  />
                }
              />
            </div>
          ) : (
            <>
              <div
                className="member-list"
                role="tabpanel"
                id="side-panel-members"
                aria-labelledby="side-tab-members"
              >
                {online.map((participant) => {
                  // 忙碌的 Agent 点击跳到它在做的事，@ 它改由名字旁的「@」按钮
                  const task =
                    participant.type === "agent"
                      ? agentTaskSummary(participant.username)
                      : undefined;
                  const activate = () => {
                    closeMobilePanel(false);
                    if (task) openAgentTask(participant.username);
                    else appendMention(participant.username);
                  };
                  return (
                    <div
                      key={participant.id}
                      className="member-row"
                      {...longPress}
                      onContextMenu={(event) => openMemberMenu(event, participant)}
                    >
                      {/* 用 div 承载点击：访客行里还要嵌入「⋯」按钮，button 不能嵌套 button。
                          忙碌时悬停提示它在做哪条、点击会跳过去，读屏聚焦时作为描述念出 */}
                      <Tooltip content={task ? memberTaskHint(task) : undefined}>
                        <div
                          role="button"
                          tabIndex={0}
                          className={`member${task ? " has-task" : ""}`}
                          onClick={activate}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) return;
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            activate();
                          }}
                        >
                          <span
                            className={`avatar ${participant.type}`}
                            style={
                              participant.type === "human"
                                ? avatarHueStyle(participant.username)
                                : undefined
                            }
                            aria-hidden="true"
                          >
                            <AvatarGlyph
                              type={participant.type}
                              name={participant.username}
                              provider={participant.provider}
                              avatar={participant.avatar}
                            />
                          </span>
                          <span className="member-copy">
                            <MemberNameRow>
                              <MemberName
                                name={participant.username}
                                hint={memberWorkspaceCwdHint(participant, roomWorkspace)}
                              />
                              {isLeadAgent(participant) && <LeadMark />}
                              {/* 正在处理的点挨着计时；空闲不画，这一行最右边也不再留空位 */}
                              {participant.status === "busy" && <MemberBusyDot />}
                              {task?.runningSince && <MemberElapsed since={task.runningSince} />}
                              {/* 只放需要人看一眼的标签；正常状态什么都不挂。放不下时先藏计时、再收成小圆标，名字优先 */}
                              <span className="member-badges">
                                <OutdatedBadge participant={participant} />
                                <MemberWorkspaceBadge
                                  participant={participant}
                                  roomWorkspace={roomWorkspace}
                                />
                                <MemberHiveToolsBadge participant={participant} />
                                <MemberSandboxBadge participant={participant} />
                              </span>
                              {participant.type === "agent" &&
                                agentSettingsButton(participant.username)}
                              {task && (
                                <span className="guest-actions">
                                  <Pressable
                                    className="guest-actions-trigger member-mention-trigger"
                                    aria-label={t("在输入框里 @{0}", { 0: participant.username })}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      closeMobilePanel(false);
                                      appendMention(participant.username);
                                    }}
                                    onKeyDown={stopActivationKeys}
                                  >
                                    @
                                  </Pressable>
                                </span>
                              )}
                              {isOwner && authToken && participant.access && (
                                <GuestMemberActions
                                  participant={participant}
                                  base={base}
                                  adminToken={authToken}
                                  now={accessNow}
                                  rooms={guestRoomChoices}
                                  onError={setError}
                                />
                              )}
                            </MemberNameRow>
                            <small>
                              {participant.access ? (
                                <>
                                  {participant.type === "agent"
                                    ? `${agentProviderLabel(participant.provider)} · `
                                    : ""}
                                  <GuestAccessBadge participant={participant} now={accessNow} />
                                </>
                              ) : participant.type === "agent" ? (
                                <>
                                  {/* 运行时看头像就知道，不再写一遍；依次是本机 / 主机、在用的模型、上下文和缓存、自己写的角色说明 */}
                                  <span className="sr-only">
                                    {`${agentProviderLabel(participant.provider)} · `}
                                  </span>
                                  {joinDots([
                                    localAgentNames.has(
                                      participant.username.toLocaleLowerCase(),
                                    ) ? (
                                      <Tooltip
                                        key="local"
                                        content={
                                          local.mode === "device"
                                            ? t("由 {0} 上的 Hive Server 启动", {
                                                0: local.hostLabel ?? t("Server 所在电脑"),
                                              })
                                            : t("由本机 Hive Server 启动")
                                        }
                                      >
                                        <span>
                                          {local.mode === "device" ? t("主机") : t("本机")}
                                        </span>
                                      </Tooltip>
                                    ) : undefined,
                                    memberModelLabel(participant, local.agents, runtimeModels),
                                    participant.context ? (
                                      <MemberContextBadge key="context" participant={participant} />
                                    ) : undefined,
                                    memberPersonaLabel(participant),
                                  ])}
                                </>
                              ) : (
                                "Human"
                              )}
                            </small>
                          </span>
                        </div>
                      </Tooltip>
                      {memberMoreButton(participant)}
                    </div>
                  );
                })}
                {offlineGroups.map(
                  (group) =>
                    group.members.length > 0 && (
                      <Fragment key={group.label}>
                        <p className="offline-label">
                          {t(group.label, { 0: group.members.length })}
                        </p>
                        {group.members.map((participant) => (
                          <div
                            key={participant.id}
                            className="member-row"
                            {...longPress}
                            onContextMenu={(event) => openMemberMenu(event, participant)}
                          >
                            {/* 房主自己用 hive join 接进来的 Agent 离线了：悬停说清怎么连回来（Server 替不了它在那台电脑上起进程） */}
                            <Tooltip content={reconnectHint(participant)}>
                              <div className="member muted">
                                <span
                                  className={`avatar ${participant.type}`}
                                  style={
                                    participant.type === "human"
                                      ? avatarHueStyle(participant.username)
                                      : undefined
                                  }
                                  aria-hidden="true"
                                >
                                  <AvatarGlyph
                                    type={participant.type}
                                    name={participant.username}
                                    provider={participant.provider}
                                    avatar={participant.avatar}
                                  />
                                </span>
                                <span className="member-copy">
                                  <strong className="member-name-row">
                                    <MemberName name={participant.username} />
                                    {isLeadAgent(participant) && <LeadMark />}
                                    {participant.type === "agent" &&
                                      agentSettingsButton(participant.username)}
                                    {isOwner && authToken && participant.access && (
                                      <GuestMemberActions
                                        participant={participant}
                                        base={base}
                                        adminToken={authToken}
                                        now={accessNow}
                                        rooms={guestRoomChoices}
                                        onError={setError}
                                      />
                                    )}
                                  </strong>
                                  <small>
                                    {participant.access ? (
                                      <>
                                        {participant.type === "agent"
                                          ? `${agentProviderLabel(participant.provider)} · `
                                          : ""}
                                        <GuestAccessBadge
                                          participant={participant}
                                          now={accessNow}
                                        />
                                      </>
                                    ) : participant.type === "agent" ? (
                                      isRemovedMember(participant) ? (
                                        t("{0} · 已移除", {
                                          0: agentProviderLabel(participant.provider),
                                        })
                                      ) : (
                                        // 离线了也照样写身份：@ 它会排队，等它回来接着做
                                        joinDots([
                                          t("{0} · 离线", {
                                            0: agentProviderLabel(participant.provider),
                                          }),
                                          memberPersonaLabel(participant),
                                        ])
                                      )
                                    ) : (
                                      t("Human · 离线")
                                    )}
                                  </small>
                                </span>
                                {/* 能启动 / 重新接入的平时只显示离线的圈，悬停或键盘移到这一行时换成按钮 */}
                                {memberRecoveryActions(participant)}
                                <span
                                  className="status-dot offline"
                                  aria-label={
                                    isRemovedMember(participant) ? t("已移除") : t("离线")
                                  }
                                />
                              </div>
                            </Tooltip>
                            {memberMoreButton(participant)}
                          </div>
                        ))}
                      </Fragment>
                    ),
                )}
              </div>
              {/* 成员栏底部只留一行：邀请成员、接入 Agent 并排，说明放到悬停提示里 */}
              <div className="member-invite" role="group" aria-label={t("添加成员")}>
                {isOwner ? (
                  <Tooltip content={t("生成限时链接，到期后自动失效")}>
                    <Pressable
                      className="member-invite-action"
                      aria-haspopup="dialog"
                      onClick={() => setInviteDialogOpen(true)}
                    >
                      <Icon name="user-plus" size={16} />
                      <span>
                        <strong>{t("邀请成员")}</strong>
                      </span>
                    </Pressable>
                  </Tooltip>
                ) : (
                  guest && (
                    <Tooltip content={t("只能进本房间，和你同时到期")}>
                      <Pressable
                        className="member-invite-action"
                        aria-haspopup="dialog"
                        onClick={() => setGuestAgentDialogOpen(true)}
                      >
                        <Icon name="plug" size={16} />
                        <span>
                          <strong>{t("带入我的 Agent")}</strong>
                        </span>
                      </Pressable>
                    </Tooltip>
                  )
                )}
                {isOwner && (
                  <Tooltip content={t("选择运行时并复制接入命令")}>
                    <Pressable
                      className="member-invite-action sidebar-agent-entry"
                      aria-label={t("接入 Agent")}
                      aria-haspopup="dialog"
                      aria-expanded={agentDialogOpen}
                      onClick={(event) => openAgentDialog(event.currentTarget)}
                    >
                      <Icon name="plug" size={16} />
                      <span>
                        <strong>{t("接入 Agent")}</strong>
                      </span>
                    </Pressable>
                  </Tooltip>
                )}
              </div>
            </>
          )}
        </>
      )}
    </aside>
  );
}

/** 忙碌 Agent 行的悬停提示：它在做哪条、在哪个房间，并说明点击会跳过去 */
/** 名字下面那一行：有内容的几项用「 · 」连起来 */
function joinDots(items: Array<ReactNode | undefined>): ReactNode {
  const present = items.filter((item) => item !== undefined && item !== "");
  return present.map((item, index) => (
    <Fragment key={index}>
      {index > 0 && " · "}
      {item}
    </Fragment>
  ));
}

/** 副标题里的模型：显示名称，悬停看 id */
function memberModelLabel(
  participant: Participant,
  localAgents: LocalAgentsState["agents"],
  lists: RuntimeModelLists,
): ReactNode {
  const model = memberModel(participant, localAgents, lists);
  if (!model) return undefined;
  return (
    <Tooltip key="model" content={model.name === model.id ? undefined : model.id}>
      <span>{model.name}</span>
    </Tooltip>
  );
}

/**
 * 房主自己用 hive join 接进来、现在离线的 Agent：Server 替不了它在那台电脑上起进程，悬停时说清怎么连回来。
 * 本机 Agent 有「启动」，访客带进来的房主管不了，已移除的走「重新接入」，都不提示；还不知道有哪些本机 Agent 时也不提示
 */
export function offlineReconnectHint(
  participant: Participant,
  context: {
    isOwner: boolean;
    local: Pick<LocalAgentsState, "enabled" | "agentsLoaded">;
    localAgentNames: ReadonlySet<string>;
    isRemovedMember: (participant: Participant) => boolean;
  },
): string | undefined {
  if (!context.isOwner || participant.type !== "agent" || participant.access) return undefined;
  if (context.isRemovedMember(participant)) return undefined;
  const { local } = context;
  const joined =
    local.enabled === false ||
    (local.enabled === true &&
      local.agentsLoaded &&
      !context.localAgentNames.has(participant.username.toLocaleLowerCase()));
  return joined
    ? // 命令单独一行：和说明挤在一起时会在名字的连字符处折行
      `${t("到它那台电脑上，在 SuperHive 客户端的 设置 →「这台电脑」→「带到别处的 Agent」里点「重新上线」；只用命令行的，运行这条命令：")}\nnpx superhive agents start ${participant.username}`
    : undefined;
}

export { customPersona };

/**
 * 副标题里的身份（擅长什么、负责什么）：放不下会被省略号截掉，悬停看全文；在 Hive 里设过的再写一句是谁设的
 */
function memberPersonaLabel(participant: Participant): ReactNode {
  const persona = customPersona(participant.persona);
  if (!persona) return undefined;
  const edited = participant.personaEdited;
  return (
    <Tooltip
      key="persona"
      content={edited ? `${persona}\n${t("{0} 设置的身份", { 0: edited.by })}` : persona}
    >
      <span>{persona}</span>
    </Tooltip>
  );
}

export type AgentTaskSummary = {
  count: number;
  seq: number | undefined;
  roomName: string | undefined;
  /** 停下在等人处理：「等你回答」「等你放行」「等你决定」，点了先跳过去 */
  attention?: string | undefined;
  /** 正在执行的那一轮从什么时候开始 */
  runningSince?: string | undefined;
};

function memberTaskHint({ count, seq, roomName, attention }: AgentTaskSummary) {
  const where = [roomName && `#${roomName}`, seq !== undefined && `#${seq}`]
    .filter(Boolean)
    .join(" ");
  const doing = attention
    ? where
      ? `${attention} ${where}`
      : attention
    : where
      ? t("正在处理 {0}", { 0: where })
      : t("正在处理任务");
  return count > 1
    ? t("{0} 等 {1} 条 · 点击跳过去", { 0: doing, 1: count })
    : t("{0} · 点击跳过去", { 0: doing });
}
