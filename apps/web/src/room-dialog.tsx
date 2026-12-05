import { AUTO_LEAD, isAutoLead, leadChoiceOf } from "./lead-agent";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { ControlRow } from "./control-row";
import { Input } from "./input";
import { Select } from "./select";
import { AvatarGlyph } from "./avatar";
import { DirectoryPicker, type LocalAgentsState } from "./local-agents";
import { useRef, type RefObject, type Dispatch, type SetStateAction } from "react";
import type { RoomSummary } from "@superhive/protocol";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { RoomImGroups } from "./im-groups-panel";
import { RoomStorageSection } from "./room-storage";
import { confirmAction } from "./confirm-dialog";
import { RoomDeleteConfirmation } from "./room-delete-confirmation";
import { Checkbox } from "./checkbox";
import { Pressable } from "./pressable";

/** 新建房间 / 房间设置弹窗 */
export function RoomDialog({
  agentAvatarByName,
  archiveConfirmOpen,
  authToken,
  serverBase,
  clearConfirmOpen,
  clearRoom,
  clearWhiteboard,
  closeRoomDialog,
  currentRoomId,
  deleteConfirmOpen,
  deleteRoom,
  isOwner,
  leadCandidates,
  local,
  openImConnection,
  roomDialog,
  roomDialogBusy,
  roomDialogCloseRef,
  roomDialogError,
  roomDialogGuestFiles,
  roomDialogId,
  roomDialogLead,
  roomDialogName,
  roomDialogRef,
  roomDialogWorkspace,
  roomWorkspacePicking,
  setArchiveConfirmOpen,
  setClearConfirmOpen,
  setClearWhiteboard,
  setDeleteConfirmOpen,
  setRoomArchived,
  setRoomDialogGuestFiles,
  setRoomDialogId,
  setRoomDialogLead,
  setRoomDialogName,
  setRoomDialogWorkspace,
  setRoomWorkspacePicking,
  submitCreateRoom,
  submitRenameRoom,
  username,
}: {
  agentAvatarByName: Map<string, string | undefined>;
  archiveConfirmOpen: boolean;
  authToken: string;
  serverBase: string;
  clearConfirmOpen: boolean;
  clearRoom: (room: RoomSummary) => Promise<void>;
  clearWhiteboard: boolean;
  closeRoomDialog: () => void;
  currentRoomId: string;
  /** 「删除房间」确认是否展开 */
  deleteConfirmOpen: boolean;
  /** 彻底删除房间（不用先归档）；confirmName 是人输入的房间名 */
  deleteRoom: (room: RoomSummary, confirmName: string) => Promise<void>;
  isOwner: boolean;
  leadCandidates: (room: RoomSummary) => string[];
  local: LocalAgentsState;
  /** 打开 IM 连接弹窗并定位到这个连接（飞书群区块的「更新授权」）；会先关掉房间设置 */
  openImConnection?: (connectionId: string) => void;
  roomDialog: { mode: "create" } | { mode: "manage"; room: RoomSummary };
  roomDialogBusy: boolean;
  roomDialogCloseRef: RefObject<HTMLButtonElement | null>;
  roomDialogError: string | undefined;
  roomDialogGuestFiles: boolean;
  roomDialogId: string;
  roomDialogLead: string;
  roomDialogName: string;
  roomDialogRef: RefObject<HTMLDivElement | null>;
  roomDialogWorkspace: string;
  roomWorkspacePicking: boolean;
  setArchiveConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setClearConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setClearWhiteboard: Dispatch<SetStateAction<boolean>>;
  setDeleteConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setRoomArchived: (room: RoomSummary, archived: boolean) => Promise<void>;
  setRoomDialogGuestFiles: Dispatch<SetStateAction<boolean>>;
  setRoomDialogId: Dispatch<SetStateAction<string>>;
  setRoomDialogLead: Dispatch<SetStateAction<string>>;
  setRoomDialogName: Dispatch<SetStateAction<string>>;
  setRoomDialogWorkspace: Dispatch<SetStateAction<string>>;
  setRoomWorkspacePicking: Dispatch<SetStateAction<boolean>>;
  submitCreateRoom: () => Promise<void>;
  submitRenameRoom: (room: RoomSummary) => Promise<void>;
  /** 自己在房间里的名字：手动删除旧消息时写进房间提示 */
  username?: string;
}) {
  // 删除确认收起后焦点回到「删除房间」
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const closeDeleteConfirm = () => {
    setDeleteConfirmOpen(false);
    window.requestAnimationFrame(() => deleteTriggerRef.current?.focus());
  };

  /** 去 IM 弹窗前：房间设置里改了还没保存的，先问一声，免得悄悄丢掉 */
  async function leaveForIm(connectionId: string) {
    if (!openImConnection || roomDialog.mode !== "manage") return;
    const room = roomDialog.room;
    const dirty =
      roomDialogName.trim() !== room.name ||
      roomDialogWorkspace.trim() !== (room.workspace ?? "") ||
      roomDialogLead !== leadChoiceOf(room) ||
      roomDialogGuestFiles !== Boolean(room.workspaceFilesGuests);
    if (
      dirty &&
      !(await confirmAction({
        title: t("放弃没保存的修改？"),
        message: t("要去「IM 连接」更新授权，房间设置会关掉，刚才改的还没保存。"),
        confirmLabel: t("放弃并前往"),
      }))
    ) {
      return;
    }
    openImConnection(connectionId);
  }

  return (
    <div className="room-dialog-layer">
      <Pressable
        className="room-dialog-scrim"
        aria-label={t("关闭房间弹窗")}
        onClick={closeRoomDialog}
      />
      <div
        ref={roomDialogRef}
        className="room-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="room-dialog-title"
      >
        <header className="room-dialog-header">
          <div>
            <h2 id="room-dialog-title">
              {roomDialog.mode === "create"
                ? t("新建房间")
                : t("房间设置 · # {0}", { 0: roomDialog.room.id })}
            </h2>
          </div>
          <IconButton
            ref={roomDialogCloseRef}
            className="dialog-close"
            label={t("关闭")}
            onClick={closeRoomDialog}
          >
            <Icon name="close" />
          </IconButton>
        </header>
        <form
          className="room-dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            if (roomDialog.mode === "create") void submitCreateRoom();
            else void submitRenameRoom(roomDialog.room);
          }}
        >
          {roomDialog.mode === "create" && (
            <label className="room-field">
              <span>{t("房间 ID")}</span>
              <Input
                value={roomDialogId}
                onChange={(event) => setRoomDialogId(event.target.value)}
                maxLength={64}
                placeholder={t("例如 frontend")}
                spellCheck={false}
                autoComplete="off"
              />
              <small>{t("仅字母、数字、下划线与连字符；创建后不可修改，Agent 用它加入。")}</small>
            </label>
          )}
          <label className="room-field">
            <span>
              {t("显示名称{0}", { 0: roomDialog.mode === "create" ? t("（可选）") : "" })}
            </span>
            <Input
              value={roomDialogName}
              onChange={(event) => setRoomDialogName(event.target.value)}
              maxLength={64}
              placeholder={roomDialog.mode === "create" ? t("默认与房间 ID 相同") : ""}
            />
            <small>{t("仅影响界面展示，可随时修改。")}</small>
          </label>
          {isOwner && (
            <label className="room-field">
              <span>{t("工作区（可选）")}</span>
              <ControlRow>
                <Input
                  value={roomDialogWorkspace}
                  onChange={(event) => setRoomDialogWorkspace(event.target.value)}
                  maxLength={4096}
                  placeholder={t("例如 ~/Coding/my-project，留空用各 Agent 自己的目录")}
                  spellCheck={false}
                  autoComplete="off"
                />
                {local.enabled && (
                  <Button
                    aria-expanded={roomWorkspacePicking}
                    onClick={() => setRoomWorkspacePicking((current) => !current)}
                  >
                    {t("选择…")}
                  </Button>
                )}
              </ControlRow>
              <small>
                {local.mode === "device"
                  ? t(
                      "Server 所在电脑（{0}）上的目录。在网页上启动的本机 Agent 会在这个房间改到这里工作；用命令行手动接入的 Agent 只跟随它启动目录及其上一级（或 --allow-root 追加的目录）。修改后 Agent 等手上的任务做完再切换，并开始新会话。",
                      { 0: local.hostLabel ?? "" },
                    )
                  : t(
                      "这台电脑上的目录。在网页上启动的本机 Agent 会在这个房间改到这里工作；用命令行手动接入的 Agent 只跟随它启动目录及其上一级（或 --allow-root 追加的目录）。修改后 Agent 等手上的任务做完再切换，并开始新会话。",
                    )}
              </small>
            </label>
          )}
          {isOwner && roomDialog.mode === "manage" && (
            <div className="room-field room-field-check">
              <label>
                <Checkbox
                  checked={roomDialogGuestFiles}
                  aria-describedby="room-guest-files-hint"
                  onChange={(event) => setRoomDialogGuestFiles(event.target.checked)}
                />
                {t("允许访客查看工作区文件与改动")}
              </label>
              <small id="room-guest-files-hint">
                {t(
                  "只读：访客能浏览文件、看 git 变更与提交，不能修改；疑似密钥文件（.env、私钥等）的内容始终只有房主能看。默认关闭。",
                )}
              </small>
            </div>
          )}
          {isOwner && roomDialog.mode === "manage" && (
            <div className="room-field" role="group" aria-labelledby="room-dialog-lead-label">
              {/* 下拉不套在 <label> 里：点标签文字不该直接打开下拉 */}
              <span id="room-dialog-lead-label">{t("主 Agent（可选）")}</span>
              <Select
                aria-labelledby="room-dialog-lead-label"
                value={roomDialogLead}
                onChange={setRoomDialogLead}
                options={[
                  {
                    value: AUTO_LEAD,
                    label: isAutoLead(roomDialog.room)
                      ? t("自动（现在是 {0}）", { 0: roomDialog.room.leadAgent ?? "" })
                      : t("自动"),
                  },
                  { value: "", label: t("不设置") },
                  ...(roomDialogLead &&
                  roomDialogLead !== AUTO_LEAD &&
                  !leadCandidates(roomDialog.room).includes(roomDialogLead)
                    ? [{ value: roomDialogLead, label: roomDialogLead }]
                    : []),
                  ...leadCandidates(roomDialog.room).map((name) => ({
                    value: name,
                    label: name,
                    icon: (
                      <span className="avatar agent select-avatar" aria-hidden="true">
                        <AvatarGlyph
                          type="agent"
                          name={name}
                          avatar={agentAvatarByName.get(name.toLocaleLowerCase())}
                        />
                      </span>
                    ),
                  })),
                ]}
              />
              {roomDialogLead &&
                roomDialogLead !== AUTO_LEAD &&
                roomDialog.room.id === currentRoomId &&
                !leadCandidates(roomDialog.room).includes(roomDialogLead) && (
                  <small className="room-field-warning" role="alert">
                    {t("主 Agent {0} 已不在这个房间，不带 @ 的消息现在没人接，请重新选择。", {
                      0: roomDialogLead,
                    })}
                  </small>
                )}
              <small>
                {roomDialog.room.id === currentRoomId
                  ? t(
                      "人发的、没有 @ 任何人的消息交给它接话，由它决定自己做还是用 hive_invoke 分派给其他 Agent；带 @ 的消息照常只发给被 @ 的成员。",
                    )
                  : t("进入这个房间后才能从它的 Agent 里选择。")}
              </small>
              <small>
                {roomDialogLead === AUTO_LEAD
                  ? t(
                      "自动：第一个加入的 Agent 当主 Agent（同时进来的优先本机的）；它被删除或移出房间时换成下一个在线的，只是离线不换。",
                    )
                  : t("手动设的不会被自动换掉；选「不设置」后也不再自动设。")}
              </small>
            </div>
          )}
          {isOwner && roomDialog.mode === "manage" && !roomDialog.room.archivedAt && (
            <RoomImGroups
              base={serverBase}
              token={authToken}
              roomId={roomDialog.room.id}
              {...(openImConnection ? { onUpgrade: (id: string) => void leaveForIm(id) } : {})}
            />
          )}
          {isOwner && roomDialog.mode === "manage" && local.ownerAccess && (
            <RoomStorageSection
              local={local}
              roomId={roomDialog.room.id}
              username={username ?? ""}
            />
          )}
          {isOwner && roomWorkspacePicking && local.enabled && (
            <DirectoryPicker
              load={local.directories}
              value={roomDialogWorkspace}
              onPick={(picked) => {
                setRoomDialogWorkspace(picked);
                setRoomWorkspacePicking(false);
              }}
              onClose={() => setRoomWorkspacePicking(false)}
            />
          )}
          {roomDialogError && (
            <p className="room-dialog-error" role="alert">
              {roomDialogError}
            </p>
          )}
          {roomDialog.mode === "manage" && archiveConfirmOpen && !roomDialog.room.archivedAt && (
            <div className="room-archive-confirmation" role="alert">
              <div>
                <strong>{t("确认归档该房间？")}</strong>
                <p>{t("归档后成员无法再加入，历史消息保留；随时可以恢复，也可以再彻底删除。")}</p>
              </div>
              <div className="dialog-actions">
                <Button size="sm" onClick={() => setArchiveConfirmOpen(false)}>
                  {t("取消")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={roomDialogBusy}
                  onClick={() => void setRoomArchived(roomDialog.room, true)}
                >
                  {t("确认归档")}
                </Button>
              </div>
            </div>
          )}
          {roomDialog.mode === "manage" && clearConfirmOpen && (
            <div className="room-archive-confirmation" role="alert">
              <div>
                <strong>{t("确认清空 # {0}？", { 0: roomDialog.room.name })}</strong>
                <p>
                  {t(
                    "将删除这个房间的全部消息和 Agent 调用记录，无法恢复；房间里的 Agent 会从新会话开始。",
                  )}
                </p>
                <label>
                  <Checkbox
                    checked={clearWhiteboard}
                    disabled={roomDialogBusy}
                    onChange={(event) => setClearWhiteboard(event.target.checked)}
                  />
                  {t("同时归档当前白板（历史可恢复）")}
                </label>
                <p>
                  {clearWhiteboard
                    ? t(
                        "进行中和阻塞的事项也会一起归档；仍占用工作区的事项会阻止清空，请先清理对应 worktree。",
                      )
                    : t("仅清空聊天与调用记录，保留白板，不解除工作区占用。")}
                </p>
              </div>
              <div className="dialog-actions">
                <Button size="sm" onClick={() => setClearConfirmOpen(false)}>
                  {t("取消")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={roomDialogBusy}
                  onClick={() => void clearRoom(roomDialog.room)}
                >
                  {t("确认清空")}
                </Button>
              </div>
            </div>
          )}
          {roomDialog.mode === "manage" &&
            deleteConfirmOpen &&
            roomDialog.room.id !== "general" &&
            local.enabled && (
              <RoomDeleteConfirmation
                room={roomDialog.room}
                busy={roomDialogBusy}
                loadPreview={local.roomDeletePreview}
                onCancel={closeDeleteConfirm}
                onDelete={(confirmName) => void deleteRoom(roomDialog.room, confirmName)}
              />
            )}
          <footer className="room-dialog-footer dialog-actions">
            {roomDialog.mode === "manage" && (
              <div className="dialog-actions-start room-dialog-secondary">
                {roomDialog.mode === "manage" && local.enabled && !roomDialog.room.archivedAt && (
                  <Tooltip content={t("仅房主可用，不可恢复")}>
                    <Button
                      tone="danger"
                      disabled={roomDialogBusy || !local.canManage}
                      onClick={() => {
                        setArchiveConfirmOpen(false);
                        setDeleteConfirmOpen(false);
                        setClearWhiteboard(true);
                        setClearConfirmOpen(true);
                      }}
                    >
                      {t("清空房间")}
                    </Button>
                  </Tooltip>
                )}
                {roomDialog.room.archivedAt ? (
                  <Button
                    disabled={roomDialogBusy}
                    onClick={() => void setRoomArchived(roomDialog.room, false)}
                  >
                    {t("恢复房间")}
                  </Button>
                ) : (
                  <Tooltip
                    content={roomDialog.room.id === "general" ? t("默认房间不能归档") : undefined}
                  >
                    <Button
                      tone="danger"
                      disabled={roomDialogBusy || roomDialog.room.id === "general"}
                      onClick={() => {
                        setClearConfirmOpen(false);
                        setDeleteConfirmOpen(false);
                        setArchiveConfirmOpen(true);
                      }}
                    >
                      {t("归档房间")}
                    </Button>
                  </Tooltip>
                )}
                {/* 不用先归档：没归档的房间也能直接删，默认房间除外 */}
                {local.enabled && (
                  <Tooltip
                    content={
                      roomDialog.room.id === "general"
                        ? t("默认房间不能删除")
                        : t("仅房主可用，不可恢复")
                    }
                  >
                    <Button
                      ref={deleteTriggerRef}
                      tone="danger"
                      aria-expanded={deleteConfirmOpen}
                      disabled={
                        roomDialogBusy || !local.canManage || roomDialog.room.id === "general"
                      }
                      onClick={() => {
                        if (deleteConfirmOpen) return closeDeleteConfirm();
                        setClearConfirmOpen(false);
                        setArchiveConfirmOpen(false);
                        setDeleteConfirmOpen(true);
                      }}
                    >
                      {t("删除房间")}
                    </Button>
                  </Tooltip>
                )}
              </div>
            )}
            <Button type="submit" variant="primary" disabled={roomDialogBusy}>
              {roomDialog.mode === "create" ? t("创建房间") : t("保存")}
            </Button>
          </footer>
        </form>
      </div>
    </div>
  );
}
