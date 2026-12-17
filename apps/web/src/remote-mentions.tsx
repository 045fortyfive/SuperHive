/**
 * 别人房间里 @ 你的（块 C 网页那一半，docs/research/remote-rooms-native-ui.md「通知、未读、搜索、飞书」）：
 * - 本机 Hive 的后台连接实时收到一条，推 remote.mention 给房主页面（remote-rooms-events.ts 转过来）；
 * - 右下角一条提示，写明是哪台 Hive 的哪个房间、谁 @ 的你；提示音、系统通知和本机房间的 @ 走同一套设置
 *   （设置 →「通知」的「消息通知」「新消息提示音」）；你正看着那个房间时都不弹；
 * - 点提示、点系统通知打开那个房间（App 的 openRemoteRoute：照侧栏点那一行的方式开对方页面、跳到那一条；
 *   本机界面能发消息以后（native-remote-view.ts 的 NATIVE_REMOTE_VIEW），能用本机界面的再到 `#@编号/房间`）；
 * - 侧栏那台服务器的右键菜单、设置 →「通知」里「别人的服务器」一组：「@ 我时推到飞书私聊」开关。
 * 侧栏的 @ 角标在 useRemoteServers 里（remote-mentions-model.ts 的 withRemoteMentions）。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { GuestServer, RemoteMention } from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { Tooltip } from "./tooltip";
import { Pressable } from "./pressable";
import { SettingsSwitch } from "./settings-switch";
import { playNotificationTone, showBrowserNotification } from "./browser-notify";
import { pageLooking } from "./system-notify";
import { onRemoteRoomsEvent } from "./remote-rooms-events";
import { hiveLabel, roomsJustRead } from "./remote-mentions-model";
import { listAllImConnections } from "./im-api";
import type { ContextMenuItem } from "./context-menu";
import type { MessageNotificationMode } from "./app-storage";
import {
  hiveRemote,
  remoteGuestRoomId,
  type RemoteGuestRoom,
  type RemoteServerGroup,
} from "./remote-servers-model";
import type { RemoteShown } from "./remote-servers-list";
import type { LocalAgentsState } from "./local-agents";

export type RemoteMentionToast = {
  /** 编号/消息 ID */
  id: string;
  mention: RemoteMention;
  hiveName: string;
  roomName: string;
};

/** 最多留多少条（不自己消失，和任务提醒一样按条数封顶），同时摆出几条 */
const TOAST_LIMIT = 20;
const VISIBLE_TOASTS = 3;

/** 提示和系统通知的标题：谁、在哪台 Hive 的哪个房间 */
export function remoteMentionTitle(
  toast: Pick<RemoteMentionToast, "mention" | "hiveName" | "roomName">,
) {
  return t("{0} 在 {1} · # {2} 提到了你", {
    0: toast.mention.senderName,
    1: toast.hiveName,
    2: toast.roomName,
  });
}

/** 主窗口里正看着那个房间：桌面端放在右边的对方页面，或块 E 用本机界面打开的 `#@编号/房间` */
export function viewingRemoteRoom(
  shown: RemoteShown | undefined,
  key: string,
  origin: string | undefined,
  roomId: string,
): boolean {
  if (origin && shown?.origin === origin && shown.roomId === roomId) return true;
  return typeof window !== "undefined" && window.location.hash === `#@${key}/${roomId}`;
}

type Preferences = { messageNotifications: MessageNotificationMode; notificationSound: boolean };

/**
 * 收 remote.mention：右下角提示、提示音、系统通知。提示不自己消失：点开、点 ×、「全部关闭」，
 * 或者那个房间在哪儿看过了（本机 Hive 说它没有未读了）、你打开了那个房间、忘掉了那台服务器时收起
 */
export function useRemoteMentionAlerts({
  remote,
  preferencesRef,
  onOpen,
}: {
  remote: {
    hive: GuestServer[] | undefined;
    groups: RemoteServerGroup[];
    shown: RemoteShown | undefined;
  };
  preferencesRef: RefObject<Preferences>;
  /** 打开那个房间（App 的 openRemoteRoute） */
  onOpen: (mention: RemoteMention) => void;
}) {
  const [toasts, setToasts] = useState<RemoteMentionToast[]>([]);
  const latest = useRef({ remote, onOpen });
  latest.current = { remote, onOpen };

  const open = useCallback((toast: RemoteMentionToast) => {
    setToasts((current) => current.filter((item) => item.id !== toast.id));
    latest.current.onOpen(toast.mention);
  }, []);
  const dismiss = useCallback(
    (id: string) => setToasts((current) => current.filter((item) => item.id !== id)),
    [],
  );
  const dismissAll = useCallback(() => setToasts([]), []);

  useEffect(
    () =>
      onRemoteRoomsEvent((event) => {
        if (event.type !== "remote.mention") return;
        const { mention } = event;
        const { hive, groups, shown } = latest.current.remote;
        const server = hive?.find((item) => item.key === mention.key);
        const origin = server?.origin;
        // 你正看着那个房间：什么都不弹（和本机房间一样，在那个房间里的 @ 不另外提醒）
        if (viewingRemoteRoom(shown, mention.key, origin, mention.roomId)) return;
        const toast: RemoteMentionToast = {
          id: `${mention.key}/${mention.messageId}`,
          mention,
          // 和设置那一组一样：没起过名字（默认的 SuperHive）写地址
          hiveName: hiveLabel(
            event.hiveName ?? server?.name,
            server?.host ?? event.hiveName ?? mention.key,
          ),
          // 本机 Hive 还不知道这个房间时写的是「# 房间ID」：标题里自己加 #，这里去掉
          roomName: event.roomName.replace(/^#\s*/, "") || mention.roomId,
        };
        setToasts((current) =>
          [...current.filter((item) => item.id !== toast.id), toast].slice(-TOAST_LIMIT),
        );
        const preferences = preferencesRef.current;
        if (!preferences || preferences.messageNotifications === "off") return;
        if (preferences.notificationSound) playNotificationTone();
        if (pageLooking()) return;
        const group = origin ? groups.find((item) => item.origin === origin) : undefined;
        // 客户端开着对方的页面：它自己让客户端弹，这里不再弹一次；右键关了这台的系统通知的也不弹
        if (group?.open || group?.guest.some((entry) => entry.notify === false)) return;
        showBrowserNotification(
          remoteMentionTitle(toast),
          mention.preview || toast.hiveName,
          () => {
            window.focus();
            open(toast);
          },
        );
      }),
    [open, preferencesRef],
  );

  // 那个房间在哪儿看过了（有未读变成没有）、这台被忘掉了（上一份有、这一份没有）：提示收起。
  // 刚加进来、列表里还没有的那台不算忘掉
  const previousHive = useRef(remote.hive);
  useEffect(() => {
    const previous = previousHive.current;
    previousHive.current = remote.hive;
    if (!previous || !remote.hive) return;
    const read = roomsJustRead(previous, remote.hive);
    const keys = new Set(remote.hive.map((server) => server.key));
    const forgotten = new Set(
      previous.map((server) => server.key).filter((key) => key && !keys.has(key)),
    );
    if (read.size === 0 && forgotten.size === 0) return;
    setToasts((current) => {
      const next = current.filter(
        (toast) =>
          !forgotten.has(toast.mention.key) &&
          !read.has(`${toast.mention.key}/${toast.mention.roomId}`),
      );
      return next.length === current.length ? current : next;
    });
  }, [remote.hive]);

  // 打开了那个房间（桌面端放到右边，或切到 `#@编号/房间`）：它的提示收起
  const shown = remote.shown;
  useEffect(() => {
    const drop = () => {
      const { hive } = latest.current.remote;
      setToasts((current) => {
        const next = current.filter(
          (toast) =>
            !viewingRemoteRoom(
              shown,
              toast.mention.key,
              hive?.find((server) => server.key === toast.mention.key)?.origin,
              toast.mention.roomId,
            ),
        );
        return next.length === current.length ? current : next;
      });
    };
    drop();
    window.addEventListener("hashchange", drop);
    return () => window.removeEventListener("hashchange", drop);
  }, [shown]);

  return { toasts, open, dismiss, dismissAll };
}

/** 右下角那一列：别人房间里 @ 你的，样子和任务提醒一样（attention.css），同时摆三条，其余折成「还有 n 条」 */
export function RemoteMentionToasts({
  toasts,
  onOpen,
  onDismiss,
  onDismissAll,
}: {
  toasts: readonly RemoteMentionToast[];
  onOpen: (toast: RemoteMentionToast) => void;
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
}) {
  if (toasts.length === 0) return null;
  const shown = toasts.slice(-VISIBLE_TOASTS);
  const hidden = toasts.length - shown.length;
  return (
    <div
      className="attention-toasts remote-mention-toasts"
      role="region"
      aria-label={t("别人的房间里 @ 你的")}
      aria-live="polite"
    >
      {toasts.length > 1 && (
        <div className="attention-toasts-bar">
          <span>{hidden > 0 ? t("还有 {0} 条", { 0: hidden }) : ""}</span>
          <Button size="sm" onClick={onDismissAll}>
            {t("全部关闭")}
          </Button>
        </div>
      )}
      {shown.map((toast) => (
        <div key={toast.id} className="attention-toast mention" role="status">
          {/* 整条都能点：打开那个房间；只有右边的 × 是关闭 */}
          <Tooltip content={t("打开 {0} 的 # {1}", { 0: toast.hiveName, 1: toast.roomName })}>
            <Pressable className="attention-toast-open" onClick={() => onOpen(toast)}>
              <span className="attention-toast-icon" aria-hidden="true">
                @
              </span>
              <span className="attention-toast-text">
                <strong>{remoteMentionTitle(toast)}</strong>
                {toast.mention.preview && <span>{toast.mention.preview}</span>}
              </span>
            </Pressable>
          </Tooltip>
          <IconButton
            size="sm"
            className="attention-toast-close"
            label={t("关闭提醒")}
            onClick={() => onDismiss(toast.id)}
          >
            <Icon name="close" size={14} />
          </IconButton>
        </div>
      ))}
    </div>
  );
}

/**
 * 别人房间里 @ 你的那一条对应侧栏哪一行（App 的 openRemoteRoute 照它开对方页面；本机界面打开以后能用的用本机界面）。
 * 侧栏里还没列上的房间（刚被拉进去）按本机 Hive 记着的那台补一行，点开照样先要交接码；本机 Hive 不认这台时没有
 */
export function remoteMentionEntry(
  remote: { hive: GuestServer[] | undefined; guest: readonly RemoteGuestRoom[] },
  key: string,
  roomId: string,
): RemoteGuestRoom | undefined {
  const server = remote.hive?.find((item) => item.key === key);
  if (!server) return undefined;
  const listed = remote.guest.find(
    (entry) => entry.origin === server.origin && entry.room.id === roomId,
  );
  if (listed) return listed;
  return {
    kind: "remote",
    id: remoteGuestRoomId(server.origin, roomId),
    origin: server.origin,
    host: server.host,
    serverName: server.name ?? server.host,
    open: false,
    window: false,
    reportedAt: server.refreshedAt,
    stale: undefined,
    room: {
      id: roomId,
      name: server.rooms.find((room) => room.id === roomId)?.name ?? roomId,
      unread: true,
      mention: true,
      attention: 0,
      running: 0,
      current: false,
    },
    via: "hive",
    hiveStatus: server.status,
    ...hiveRemote(server),
  };
}

/**
 * 地址里只写了房间的 `#@编号/房间`（刷新、地址栏换过去）对应侧栏哪一行：本机 Hive 认这台、侧栏里也列着这个房间才有。
 * 不像 remoteMentionEntry 那样替没列上的补一行：不是刚 @ 过你，侧栏里没有多半是被移出了、或者忘掉了那台服务器
 */
export function listedRemoteEntry(
  remote: { hive: GuestServer[] | undefined; guest: readonly RemoteGuestRoom[] },
  key: string,
  roomId: string,
): RemoteGuestRoom | undefined {
  const server = remote.hive?.find((item) => item.key === key);
  if (!server) return undefined;
  return remote.guest.find((entry) => entry.origin === server.origin && entry.room.id === roomId);
}

/**
 * 侧栏别人的房间的右键菜单里那一项：「@ 我时推到飞书私聊」开关（本机 Hive 记着这台、有编号时才有）。
 * 放在「弹/不再弹 … 的系统通知」后面、分隔线前面
 */
export function remoteMentionMenuItems(
  entry: RemoteGuestRoom,
  remote: {
    hive: GuestServer[] | undefined;
    setPushMentions: ((key: string, enabled: boolean) => Promise<void>) | undefined;
  },
  onError: (message: string) => void,
): ContextMenuItem[] {
  const server = remote.hive?.find((item) => item.origin === entry.origin);
  const setPushMentions = remote.setPushMentions;
  if (!server?.key || !setPushMentions || server.status === "ended") return [];
  const enabled = server.pushMentions;
  return [
    {
      label: t("@ 我时推到飞书私聊"),
      hint: enabled ? t("现在：开") : t("现在：关"),
      onSelect: () =>
        void setPushMentions(server.key, !enabled).catch((error: unknown) =>
          onError(
            error instanceof Error && error.message ? error.message : t("没改成，请稍后再试"),
          ),
        ),
    },
  ];
}

/**
 * 设置 →「通知」里「别人的服务器」一组：每台一个「@ 我时推到飞书私聊」。本机 Hive 没记着别人的服务器、
 * 不是房主时整组不出；没连飞书时开关灰着，写「连上飞书以后才会推」
 */
export function RemoteMentionsSettingsGroup({
  local,
  im,
}: {
  local: Pick<LocalAgentsState, "ownerAccess" | "guestRooms">;
  /** 房主凭证：问一下连没连飞书（不给就不问，开关照常能点） */
  im?: { base: string; authToken: string } | undefined;
}) {
  const api = local.ownerAccess ? local.guestRooms : undefined;
  const [servers, setServers] = useState<GuestServer[]>();
  const [feishu, setFeishu] = useState<boolean>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!api) return;
    let alive = true;
    void api.list().then(
      (list) => alive && setServers(list.filter((server) => server.key)),
      () => alive && setServers([]),
    );
    const off = onRemoteRoomsEvent((event) => {
      if (event.type !== "guest-rooms.changed") return;
      setServers((current) =>
        current?.map((server) => (server.key === event.server.key ? event.server : server)),
      );
    });
    return () => {
      alive = false;
      off();
    };
  }, [api]);
  const base = im?.base;
  const token = im?.authToken;
  useEffect(() => {
    if (base === undefined || !token) return;
    let alive = true;
    void listAllImConnections(base, token).then(
      (connections) =>
        // 暂停了的连接本机 Hive 不往里推（ImHub 的 ownerConnections），不算连着
        alive &&
        setFeishu(
          connections.some(
            (connection) => connection.channel === "feishu" && connection.status !== "paused",
          ),
        ),
      // 问不到：不拦着，开关照常能点
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [base, token]);
  if (!api || !servers?.length) return null;
  const toggle = async (server: GuestServer, enabled: boolean) => {
    setError("");
    setServers((current) =>
      current?.map((item) => (item.key === server.key ? { ...item, pushMentions: enabled } : item)),
    );
    try {
      const next = await api.setPushMentions(server.key, enabled);
      if (next)
        setServers((current) => current?.map((item) => (item.key === next.key ? next : item)));
    } catch (reason) {
      setServers((current) => current?.map((item) => (item.key === server.key ? server : item)));
      setError(
        reason instanceof Error && reason.message ? reason.message : t("没改成，请稍后再试"),
      );
    }
  };
  return (
    <div className="settings-group divided" role="group" aria-labelledby="settings-remote-mentions">
      <div className="settings-section-heading">
        <div>
          <h4 id="settings-remote-mentions">{t("别人的服务器")}</h4>
          <p>
            {t(
              "这些服务器上有人 @ 你时，推一条到你的飞书私聊；页面里的提示和系统通知按上面的设置。",
            )}
          </p>
        </div>
      </div>
      {feishu === false && <p className="settings-local-note">{t("连上飞书以后才会推。")}</p>}
      <div className="settings-switch-list">
        {servers.map((server) => (
          <SettingsSwitch
            key={server.key}
            checked={server.pushMentions}
            disabled={feishu === false || server.status === "ended"}
            label={t("{0}：@ 我时推到飞书私聊", { 0: hiveLabel(server.name, server.host) })}
            {...(hiveLabel(server.name, server.host) !== server.host
              ? { description: server.host }
              : {})}
            onChange={(checked) => void toggle(server, checked)}
          />
        ))}
      </div>
      {error && (
        <p className="settings-local-note" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
