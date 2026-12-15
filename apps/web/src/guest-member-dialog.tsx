/*
 * 房主管理访客：成员右键菜单里的几项，和点了以后弹的对话框。
 *
 * - 凭邀请进来的人：续期…、也让他进别的房间…、改权限…、移出房间…；对方是 0.9.6 的 Server（成员信息里只有
 *   showFiles）时没有「改权限…」，照旧是「让他看 / 不让他看工作区文件和改动」（直接执行）；
 * - 访客带进来的 Agent、房主接入的远端 Agent：没有自己的期限，暂停 / 恢复（直接执行）、移出房间…；
 * - 已到期的人只剩续期，已被移除的只能重新邀请；到期、移除了的 Agent 没有操作。
 *
 * 菜单只看成员身上带的 access，不等网络；他还在哪些房间（决定「也让他进」能选哪些、移出时要不要问
 * 「只移出这个房间还是所有房间」）在打开对话框时再取。
 */
import { useEffect, useId, useState } from "react";
import type { GuestRoomsResponse, Participant } from "@superhive/protocol";
import {
  addGuestRoom,
  fetchGuestRooms,
  formatDeadline,
  formatRemaining,
  removeGuest,
  renewGuest,
  updateGuestPermissions,
} from "./access-api";
import { AppDialog } from "./app-dialog";
import { Button } from "./button";
import { Radio } from "./checkbox";
import type { ContextMenuItem } from "./context-menu";
import { t } from "./i18n";
import { DurationPicker, PermissionSwitch, ownerPermissionTexts } from "./invite-dialog";
import { Select } from "./select";
import "./styles/guest-member-dialog.css";

export type GuestMemberAction = "renew" | "add-room" | "permissions" | "remove";

type Access = NonNullable<Participant["access"]>;

/** 访客带进来的 Agent 和房主接入的远端 Agent：期限跟着带它的人，能暂停、单独移出 */
function isGuestAgent(access: Access) {
  return Boolean(access.sponsorName || access.remote);
}

function isEnded(access: Access, now: number) {
  return access.ended || (access.expiresAt !== null && Date.parse(access.expiresAt) <= now);
}

const PERMISSION_KEYS = ["allowAgents", "showTrace", "showFiles", "allowInvite"] as const;
type Permissions = Record<(typeof PERMISSION_KEYS)[number], boolean>;

/**
 * 他在这个房间的四项权限；成员信息里没带齐（老版本 Server：0.9.6 只有 showFiles，更早的都没有）时为空，
 * 那种 Server 的 PATCH 也改不了另外三项，菜单里不给「改权限…」
 */
function permissionsOf(access: Access): Permissions | undefined {
  const { allowAgents, showTrace, showFiles, allowInvite } = access;
  if (
    allowAgents === undefined ||
    showTrace === undefined ||
    showFiles === undefined ||
    allowInvite === undefined
  )
    return undefined;
  return { allowAgents, showTrace, showFiles, allowInvite };
}

/** 成员右键菜单里管理访客的几项；不是访客（没有 access）时为空 */
export function guestMemberMenuItems({
  participant,
  now,
  canAddRoom,
  onOpen,
  onPause,
  onShowFiles,
}: {
  participant: Participant;
  now: number;
  /** 还有别的没归档的房间能让他进：只有这一个房间时不放「也让他进别的房间…」，点了也选不了 */
  canAddRoom: boolean;
  onOpen: (action: GuestMemberAction) => void;
  /** 暂停（true）或恢复（false）访客带进来的 Agent：直接执行，不弹确认 */
  onPause: (paused: boolean) => void;
  /**
   * 对方是 0.9.6 的 Server、没有「改权限…」时：让（true）或不让（false）他在这个房间看工作区文件和改动，
   * 直接执行，不弹确认
   */
  onShowFiles?: (allowed: boolean) => void;
}): ContextMenuItem[] {
  const access = participant.access;
  if (!access) return [];
  const ended = isEnded(access, now);
  const items: ContextMenuItem[] = [];
  if (isGuestAgent(access)) {
    if (!ended) {
      items.push({
        label: access.paused ? t("恢复这个 Agent") : t("暂停这个 Agent"),
        onSelect: () => onPause(!access.paused),
      });
    }
  } else if (access.revoked) {
    // 被移除的不能续期，只能重新邀请：灰着告诉房主为什么
    items.push({
      label: t("续期…"),
      disabled: true,
      hint: t("需要重新邀请"),
      onSelect: () => undefined,
    });
  } else {
    items.push({ label: t("续期…"), onSelect: () => onOpen("renew") });
    if (!ended && canAddRoom) {
      items.push({ label: t("也让他进别的房间…"), onSelect: () => onOpen("add-room") });
    }
    // 四项权限都在成员信息里：一起在「改权限…」里改（已到期、已移出的不给）
    if (!ended && permissionsOf(access)) {
      items.push({ label: t("改权限…"), onSelect: () => onOpen("permissions") });
    } else if (!ended && onShowFiles && access.showFiles !== undefined) {
      // 0.9.6 的 Server 只能改这一项，照旧直接切；更早的不给 showFiles（那时按房间设置），不放
      const allowed = access.showFiles;
      items.push({
        label: allowed ? t("不让他看工作区文件和改动") : t("让他看工作区文件和改动"),
        onSelect: () => onShowFiles(!allowed),
      });
    }
  }
  if (!ended) {
    items.push({ label: t("移出房间…"), danger: true, onSelect: () => onOpen("remove") });
  }
  return items;
}

/** 他在各房间的访问：打开对话框时取一次；取不到时 error 写原因 */
function useGuestRooms(base: string, adminToken: string, sessionId: string, enabled: boolean) {
  const [state, setState] = useState<{ identity?: GuestRoomsResponse; error?: string }>();
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchGuestRooms(base, adminToken, sessionId)
      .then((identity) => {
        if (!cancelled) setState({ identity });
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setState({ error: reason instanceof Error ? reason.message : String(reason) });
      });
    return () => {
      cancelled = true;
    };
  }, [adminToken, base, enabled, sessionId]);
  return { loading: enabled && state === undefined, ...state };
}

/** 成员右键菜单里「续期…」「也让他进别的房间…」「改权限…」「移出房间…」弹的对话框 */
export function GuestMemberDialog({
  action,
  participant,
  base,
  adminToken,
  now,
  rooms = [],
  onClose,
}: {
  action: GuestMemberAction;
  participant: Participant;
  base: string;
  adminToken: string;
  now: number;
  /** 「也让他进」能选的房间（没归档的） */
  rooms?: Array<{ id: string; name: string }>;
  onClose: () => void;
}) {
  const access = participant.access;
  if (!access) return null;
  const props = { participant, access, base, adminToken, now, rooms, onClose };
  if (action === "renew") return <RenewDialog {...props} />;
  if (action === "add-room") return <AddRoomDialog {...props} />;
  if (action === "permissions") return <PermissionsDialog {...props} />;
  return <RemoveDialog {...props} />;
}

type DialogProps = {
  participant: Participant;
  access: Access;
  base: string;
  adminToken: string;
  now: number;
  rooms: Array<{ id: string; name: string }>;
  onClose: () => void;
};

/** 执行一个操作：成功就关掉对话框（成员列表由 Server 推来的变化刷新），失败把原因留在对话框里 */
function useRun(onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function DialogError({ error }: { error: string | undefined }) {
  if (!error) return null;
  return (
    <p className="room-dialog-error" role="alert">
      {error}
    </p>
  );
}

function RenewDialog({ participant, access, base, adminToken, now, onClose }: DialogProps) {
  const [minutes, setMinutes] = useState<number | null | undefined>(24 * 60);
  const { busy, error, run } = useRun(onClose);
  const ended = isEnded(access, now);
  return (
    <AppDialog
      size="sm"
      title={t("给 {0} 续期", { 0: participant.username })}
      className="guest-member-dialog"
      onClose={onClose}
      footer={
        <div className="dialog-actions">
          <Button disabled={busy} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button
            variant="primary"
            disabled={busy || minutes === undefined}
            onClick={() =>
              void run(() => renewGuest(base, adminToken, access.sessionId, minutes ?? null))
            }
          >
            {busy ? t("正在续期…") : t("确认续期")}
          </Button>
        </div>
      }
    >
      <p className="guest-dialog-status">
        {ended
          ? t("已于 {0} 到期", { 0: formatDeadline(access.expiresAt).replace(t(" 到期"), "") })
          : `${formatDeadline(access.expiresAt)} · ${formatRemaining(access.expiresAt, now)}`}
      </p>
      <div className="guest-dialog-field">
        <span className="guest-dialog-label">
          {ended ? t("续期后可重新进入") : t("从现在起续期")}
        </span>
        <DurationPicker onChange={setMinutes} />
      </div>
      <DialogError error={error} />
    </AppDialog>
  );
}

function AddRoomDialog({ participant, access, base, adminToken, rooms, onClose }: DialogProps) {
  const [roomId, setRoomId] = useState<string>();
  const [minutes, setMinutes] = useState<number | null | undefined>(24 * 60);
  const { busy, error, run } = useRun(onClose);
  const guestRooms = useGuestRooms(base, adminToken, access.sessionId, true);
  const roomLabelId = useId();
  const identity = guestRooms.identity;
  const activeRooms = identity?.rooms.filter((room) => room.state === "active") ?? [];
  const otherRooms = activeRooms.filter((room) => room.sessionId !== access.sessionId);
  const here = identity?.rooms.find((room) => room.sessionId === access.sessionId);
  const roomName = (id: string) => rooms.find((room) => room.id === id)?.name ?? id;
  // 他还没进的、没归档的房间
  const choices = identity?.person
    ? rooms.filter((room) => !activeRooms.some((item) => item.roomId === room.id))
    : [];
  const target = roomId ?? choices[0]?.id;
  const note = guestRooms.loading
    ? t("正在读取…")
    : guestRooms.error
      ? t("没取到他在哪些房间：{0}", { 0: guestRooms.error })
      : !identity?.person
        ? t("他不是凭邀请链接进来的，不能直接加进别的房间。")
        : choices.length === 0
          ? t("他已经在所有房间里了。")
          : undefined;
  return (
    <AppDialog
      size="sm"
      title={t("让 {0} 也进别的房间", { 0: participant.username })}
      className="guest-member-dialog"
      onClose={onClose}
      footer={
        <div className="dialog-actions">
          <Button disabled={busy} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button
            variant="primary"
            disabled={busy || !target || minutes === undefined}
            onClick={() =>
              target &&
              void run(() =>
                addGuestRoom(base, adminToken, access.sessionId, {
                  roomId: target,
                  expiresInMinutes: minutes ?? null,
                  allowAgents: here?.allowAgents ?? false,
                  showTrace: here?.showTrace ?? true,
                  showFiles: here?.showFiles ?? true,
                  allowInvite: here?.allowInvite ?? false,
                }),
              )
            }
          >
            {busy ? t("正在加入…") : t("让他进去")}
          </Button>
        </div>
      }
    >
      <p className="guest-dialog-status">
        {t(
          "能不能调 Agent、能不能看执行过程和工作区文件、能不能再邀请别人，和在这个房间一样。不用另发邀请。",
        )}
      </p>
      {note ? (
        <p className="guest-dialog-note" role="status">
          {note}
        </p>
      ) : (
        <>
          {otherRooms.length > 0 && (
            <p className="guest-dialog-note">
              {t("也在 {0}", {
                0: otherRooms.map((room) => `# ${roomName(room.roomId)}`).join(t("、")),
              })}
            </p>
          )}
          <div className="guest-dialog-field" role="group" aria-labelledby={roomLabelId}>
            <span className="guest-dialog-label" id={roomLabelId}>
              {t("房间")}
            </span>
            <Select
              aria-labelledby={roomLabelId}
              value={target ?? ""}
              options={choices.map((room) => ({ value: room.id, label: `# ${room.name}` }))}
              onChange={setRoomId}
            />
          </div>
          <div className="guest-dialog-field">
            <span className="guest-dialog-label">{t("有效期")}</span>
            <DurationPicker onChange={setMinutes} />
          </div>
        </>
      )}
      <DialogError error={error} />
    </AppDialog>
  );
}

/**
 * 「改权限…」：四个开关和发邀请时一样（写法、顺序、说明），打开时是他在这个房间的现值，只把改了的项发给 Server。
 * 保存后马上生效：成员列表里他那一行由 Server 推来，他自己的页面也跟着变。关掉以后的边界（Server 那边定的）：
 * - 直接让 Agent 干活：他已经派出去的任务照常做完，之后再 @ 你的 Agent 要你批准；
 * - 再邀请别人：他发的链接没人用过的作废、用过的不再收新人，已经凭他的链接进来的人不受影响；
 * - 他带进来的 Agent 跟着他。凭别的访客的链接进来的人打不开「再邀请别人」（邀请只往下传一层）
 */
function PermissionsDialog({ participant, access, base, adminToken, onClose }: DialogProps) {
  const current = permissionsOf(access);
  const [value, setValue] = useState<Permissions | undefined>(current);
  const { busy, error, run } = useRun(onClose);
  if (!current || !value) return null;
  const texts = ownerPermissionTexts();
  const changed = PERMISSION_KEYS.filter((key) => value[key] !== current[key]);
  const toggle = (key: keyof Permissions) =>
    setValue((before) => before && { ...before, [key]: !before[key] });
  const inviter = access.inviterName;
  const notes = [
    current.allowAgents && !value.allowAgents
      ? t("他已经让 Agent 在做的事照常做完，之后再 @ 你的 Agent 要你批准。")
      : undefined,
    current.allowInvite && !value.allowInvite
      ? t("他发的链接里，没人用过的会作废，有人用过的不再收新人；已经凭他的链接进来的人不受影响。")
      : undefined,
  ].filter((note): note is string => Boolean(note));
  return (
    <AppDialog
      size="sm"
      title={t("改 {0} 的权限", { 0: participant.username })}
      className="guest-member-dialog"
      onClose={onClose}
      footer={
        <div className="dialog-actions">
          <Button disabled={busy} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button
            variant="primary"
            disabled={busy || changed.length === 0}
            onClick={() =>
              void run(() =>
                updateGuestPermissions(
                  base,
                  adminToken,
                  access.sessionId,
                  Object.fromEntries(changed.map((key) => [key, value[key]])),
                ),
              )
            }
          >
            {busy ? t("正在保存…") : t("保存")}
          </Button>
        </div>
      }
    >
      <p className="guest-dialog-status">
        {t("只改他在这个房间的权限，保存后马上生效；他带进来的 Agent 跟着他。")}
      </p>
      <div className="guest-dialog-switches">
        <PermissionSwitch
          checked={value.allowAgents}
          onToggle={() => toggle("allowAgents")}
          {...texts.allowAgents}
        />
        <PermissionSwitch
          checked={value.showTrace}
          onToggle={() => toggle("showTrace")}
          {...texts.showTrace}
        />
        <PermissionSwitch
          checked={value.showFiles}
          onToggle={() => toggle("showFiles")}
          {...texts.showFiles}
        />
        <PermissionSwitch
          checked={value.allowInvite}
          onToggle={() => toggle("allowInvite")}
          title={texts.allowInvite.title}
          note={
            inviter
              ? t("他是凭 {0} 发的链接进来的，不能再邀请别人：邀请只往下传一层。", { 0: inviter })
              : texts.allowInvite.note
          }
          disabled={Boolean(inviter) && !value.allowInvite}
        />
      </div>
      {notes.map((note) => (
        <p key={note} className="guest-dialog-note" role="status">
          {note}
        </p>
      ))}
      <DialogError error={error} />
    </AppDialog>
  );
}

function RemoveDialog({ participant, access, base, adminToken, rooms, onClose }: DialogProps) {
  const guestAgent = isGuestAgent(access);
  const [scope, setScope] = useState<"room" | "everywhere">("room");
  const { busy, error, run } = useRun(onClose);
  // 只有凭邀请进来的人可能还在别的房间：要问只移出这里还是所有房间
  const guestRooms = useGuestRooms(base, adminToken, access.sessionId, !guestAgent);
  const name = useId();
  const activeRooms = guestRooms.identity?.rooms.filter((room) => room.state === "active") ?? [];
  const otherRooms = activeRooms.filter((room) => room.sessionId !== access.sessionId);
  const roomName = (id: string) => rooms.find((room) => room.id === id)?.name ?? id;
  const everywhere = otherRooms.length > 0 && scope === "everywhere";
  return (
    <AppDialog
      size="sm"
      title={t("把 {0} 移出房间", { 0: participant.username })}
      className="guest-member-dialog"
      onClose={onClose}
      footer={
        <div className="dialog-actions">
          <Button disabled={busy} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button
            variant="danger"
            // 还在查他在哪些房间时先不让点：查完多出一组选项，按钮会挪位置
            disabled={busy || guestRooms.loading}
            onClick={() =>
              void run(() => removeGuest(base, adminToken, access.sessionId, everywhere))
            }
          >
            {t("确认移除")}
          </Button>
        </div>
      }
    >
      {guestAgent ? (
        <p className="guest-dialog-status">
          {access.remote
            ? t("它会被立即断开；要再进来，在设置里给它重新选房间。")
            : t("它会被立即断开，之后都连不上；要再进来得由 {0} 重新带入。", {
                0: access.sponsorName,
              })}
        </p>
      ) : guestRooms.loading ? (
        <p className="guest-dialog-note" role="status">
          {t("正在读取…")}
        </p>
      ) : guestRooms.error ? (
        // 没查到他在哪些房间：只能移出这个房间，照实说，免得以为整个人都移走了
        <>
          <p className="guest-dialog-note" role="status">
            {t("没取到他在哪些房间：{0}", { 0: guestRooms.error })}
          </p>
          <p className="guest-dialog-status">{t("这次只会移出这个房间。")}</p>
        </>
      ) : otherRooms.length > 0 ? (
        <fieldset className="guest-dialog-scope">
          <legend className="guest-dialog-status">
            {t("也在 {0}", {
              0: otherRooms.map((room) => `# ${roomName(room.roomId)}`).join(t("、")),
            })}
          </legend>
          <label>
            <Radio name={name} checked={scope === "room"} onChange={() => setScope("room")} />
            <span>
              <strong>{t("移出这个房间")}</strong>
              <small>
                {t("他在这个房间的连接和带进来的 Agent 会被立即断开，别的房间不受影响。")}
              </small>
            </span>
          </label>
          <label>
            <Radio
              name={name}
              checked={scope === "everywhere"}
              onChange={() => setScope("everywhere")}
            />
            <span>
              <strong>{t("移除这个人")}</strong>
              <small>
                {t("他会被移出所有 {0} 个房间，和他带入的 Agent 一起被立即断开。", {
                  0: activeRooms.length,
                })}
              </small>
            </span>
          </label>
        </fieldset>
      ) : (
        <p className="guest-dialog-status">{t("他和他带入的 Agent 会被立即断开。")}</p>
      )}
      <DialogError error={error} />
    </AppDialog>
  );
}
