/**
 * 别人的服务器上的房间，在本机侧栏里分两处：
 * - 你自己进去过的（有访客身份的）：并进「房间列表」，和本机房间一起按最近活跃排（见 sidebar-remote-rooms.ts）；
 *   名字右边一个小标签写对方 Hive 的名字，未读、有人 @ 你、等你处理的标记和本机的房间行同一套；
 *   点一下在主窗口右边打开（左侧栏不变，这一行标成当前房间）；右键（触屏是「⋯」、长按）的菜单里有「在新窗口打开」「忘掉这个服务器」。
 * - 只有你的 Agent 在的（用接入命令带进去的）：留在最下面「你的 Agent 在别人的服务器上」里，按服务器分组，
 *   房间名下面写哪个 Agent、在不在线；点一下（或右键、长按）弹出菜单：让它离线 / 重新上线、退出房间、在设置里查看，
 *   不用去终端。你本人没有访客身份，不假装能进房间。
 * 组能折叠；开着单独窗口的服务器带小圆点；对方页面没打开、或打开了还没汇报时显示的是上次记下的数，标明时间。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { GuestServer, RemoteJoin, RemoteMention } from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { Tooltip } from "./tooltip";
import { Chevron } from "./select";
import {
  desktopBridge,
  sanitizeRemoteServers,
  type DesktopRemoteApi,
  type DesktopRemoteServer,
} from "./desktop-bridge";
import {
  buildRemoteGroups,
  remoteAgentGroups,
  remoteGuestRooms,
  remoteRoomUrl,
  reportedTimeText,
  type RemoteAgentRoom,
  type RemoteGuestRoom,
  type RemoteServerGroup,
  type RemoteStaleKind,
} from "./remote-servers-model";
import type { LocalAgentsState } from "./local-agents";
import { storedRemoteGroupsCollapsedKey } from "./app-storage";
import { Pressable } from "./pressable";
import { useLongPress } from "./long-press";
import { onGuestRoomsChanged, sanitizeGuestServers } from "./guest-rooms-api";
import { onRemoteRoomsEvent } from "./remote-rooms-events";
import {
  hiveAllLinked,
  mergeRemoteMentions,
  replaceGuestServer,
  withRemoteMentions,
} from "./remote-mentions-model";
import { openPendingTab } from "./pending-tab";

/** 「带到别处的 Agent」清单多久拉一次（和设置里那一块一样） */
const JOINS_POLL_MS = 5_000;
/** 本机 Hive 记着的别人的房间多久拉一次（本机 Hive 每台对方服务器最多 1 分钟问一次） */
const GUEST_ROOMS_POLL_MS = 30_000;
/** 本机 Hive 会推 guest-rooms.changed（有后台连接）时：变了它会推，轮询只是兜底 */
export const GUEST_ROOMS_LIVE_POLL_MS = 2 * 60_000;
/** 旧数据的时间说明每分钟换一次 */
const CLOCK_TICK_MS = 60_000;

/** 圆点沿用本机 Agent 列表的样式：在线绿、连接中黄、离线灰；文字另写，不只靠颜色 */
const agentDotClass: Record<RemoteJoin["status"], string> = {
  online: "running",
  connecting: "starting",
  stopped: "stopped",
};

function statusText(status: RemoteJoin["status"]): string {
  switch (status) {
    case "online":
      return t("在线");
    case "connecting":
      return t("连接中");
    case "stopped":
      return t("已离线");
  }
}

/** 现在的时间：显示着旧的数的时候每分钟换一次（「5 分钟前」要跟着变），不用标旧数据时不计时 */
function useClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

/**
 * 显示的是旧的数的原因：没打开和打开了但页面没汇报（登录页、老版本网页）是两回事；
 * 本机 Hive 记着的房间（via hive）按本机 Hive 上次问对方的结果说
 */
function staleReason(
  stale: RemoteStaleKind | undefined,
  hive?: Pick<RemoteGuestRoom, "via" | "hiveStatus" | "host">,
): string | undefined {
  if (hive?.via === "hive") {
    switch (hive.hiveStatus) {
      case "unreachable":
        return t("本机 Hive 现在连不上 {0}，显示的是上次问到的", { 0: hive.host });
      case "ended":
        return t("你在那边的访客身份已到期或被移出，显示的是上次问到的");
      case "legacy":
        return t("对方是旧版本，只记下了房间；未读要打开房间才看得到");
      case "pending":
        return t("本机 Hive 正在向对方问这个房间的情况");
      default:
        // 刚问过的不算旧：不挂小时钟
        return stale ? t("本机 Hive 每分钟问一次；@ 你、等你处理要打开房间才看得到") : undefined;
    }
  }
  switch (stale) {
    case "closed":
      return t("还没打开，显示的是对方页面上次汇报的");
    case "silent":
      return t("已经打开，但对方页面还没汇报房间：可能停在登录页，或是旧版本的网页");
    default:
      return undefined;
  }
}

function readCollapsed(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(storedRemoteGroupsCollapsedKey) ?? "[]",
    );
    return Array.isArray(parsed)
      ? (parsed as unknown[]).filter((item) => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/** 哪些服务器折叠着：存在这台设备上，刷新后保持；默认都展开 */
function useCollapsedRemoteServers() {
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed);
  const toggle = useCallback((origin: string) => {
    setCollapsed((current) => {
      const next = current.includes(origin)
        ? current.filter((item) => item !== origin)
        : [...current, origin];
      try {
        localStorage.setItem(storedRemoteGroupsCollapsedKey, JSON.stringify(next));
      } catch {
        // 存不上（隐私模式、配额满）只影响刷新后的状态
      }
      return next;
    });
  }, []);
  return { isCollapsed: (origin: string) => collapsed.includes(origin), toggle };
}

/** 主窗口右边正显示的别人的房间 */
export type RemoteShown = { origin: string; roomId?: string };

export type RemoteServersState = {
  /** 桌面端「别人的服务器」的能力；浏览器里打开、或老版本桌面端没有 */
  remote: DesktopRemoteApi | undefined;
  /**
   * 主窗口右边正显示着别人的房间（新版桌面端）：左侧栏还是本机的，右边是对方的页面；没有就是本机房间。
   * 点了以后、桌面端回话之前先按点的显示，免得闪一下
   */
  shown: RemoteShown | undefined;
  /** 侧栏点了别人的房间：放在主窗口右边（老版本桌面端、或那个服务器开着单独的窗口时切到那个窗口） */
  openRoom: (entry: RemoteGuestRoom) => void;
  /** 主窗口右边切回本机房间 */
  showLocal: () => void;
  /** 右键「在新窗口打开」：在单独的窗口里打开（老版本桌面端本来就是单独的窗口） */
  openWindow: (url: string) => void;
  /** 右键「在新窗口打开」这一行：本机 Hive 记着的先要交接码；浏览器里没有窗口可开，什么都不做 */
  openEntryWindow: (entry: RemoteGuestRoom) => void;
  /**
   * 桌面端记着的服务器拉回来了（浏览器里没有桌面端，一直是）。没到之前房间列表不冻结顺序：
   * 鼠标在数据到齐前就停进了列表的话，冻住的只是当时已有的那一半（见 useRoomList 的 freezeRoomList）
   */
  ready: boolean;
  /** 按服务器合好的：你进得去的房间（guest，并进房间列表）和只有 Agent 在的房间（留在最下面） */
  groups: RemoteServerGroup[];
  /** 并进房间列表的：所有服务器上你进得去的房间 */
  guest: RemoteGuestRoom[];
  /** 马上重新拉一次「带到别处的 Agent」：侧栏菜单里让它离线、退出房间以后不用等下一次轮询 */
  refreshJoins: () => void;
  /**
   * 忘掉一台服务器：桌面端（关页面、清分区里的身份）和本机 Hive（删记着的身份和房间）两边一起删；
   * 两边都没有时什么都不做
   */
  forget: (origin: string) => Promise<void>;
  /** 有能忘掉的东西：桌面端或本机 Hive 记着别人的服务器 */
  canForget: boolean;
  /** 本机 Hive 记着的别人的服务器（undefined：还没拉到、不是房主、旧版 Server） */
  hive: GuestServer[] | undefined;
  /** 本机 Hive 的后台连接记的最近 @ 你的（含看过的，新的在前）：侧栏的 @ 角标按它和每台的条数认 */
  mentions: RemoteMention[];
  /** 这台的人 @ 你时推不推到飞书私聊（只有本机 Hive 能用时有）；做不成时抛错 */
  setPushMentions: ((key: string, enabled: boolean) => Promise<void>) | undefined;
};

type LocalAgentsStateLite = Pick<LocalAgentsState, "enabled" | "remoteJoins"> &
  Partial<Pick<LocalAgentsState, "ownerAccess" | "guestRooms">>;

/**
 * 桌面端记着的别人的服务器（对方页面汇报的房间）和本机 Hive 记着的「带到别处的 Agent」，合成侧栏要的两份：
 * 并进房间列表的你进得去的房间（给 useRoomList）、最下面按服务器分组的只有 Agent 在的房间（给 RemoteServerList）。
 * 只在桌面端的本机页面上有东西；浏览器里打开时两份都是空的
 */
export function useRemoteServers(local: LocalAgentsStateLite | undefined): RemoteServersState {
  const remote = desktopBridge()?.remote;
  const [servers, setServers] = useState<DesktopRemoteServer[]>([]);
  const [joins, setJoins] = useState<RemoteJoin[]>();
  const [listed, setListed] = useState(false);

  useEffect(() => {
    if (!remote) return;
    let alive = true;
    void remote.list().then(
      (list) => {
        if (!alive) return;
        setServers(sanitizeRemoteServers(list));
        setListed(true);
      },
      // 拉不到也不一直等着：当作到了，列表照常
      () => alive && setListed(true),
    );
    const off = remote.onChange((list) => setServers(sanitizeRemoteServers(list)));
    return () => {
      alive = false;
      off();
    };
  }, [remote]);

  const fetchJoins = local?.enabled ? local.remoteJoins : undefined;
  const refreshRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!fetchJoins) return;
    let alive = true;
    const refresh = () =>
      fetchJoins().then(
        (list) => alive && setJoins(list),
        (reason: unknown) => {
          // 旧版 Server 没有这个接口：这一块不显示
          if ((reason as { status?: number }).status === 404 && alive) setJoins([]);
        },
      );
    refreshRef.current = () => void refresh();
    void refresh();
    const timer = window.setInterval(() => void refresh(), JOINS_POLL_MS);
    return () => {
      alive = false;
      refreshRef.current = () => undefined;
      window.clearInterval(timer);
    };
  }, [fetchJoins]);
  const refreshJoins = useCallback(() => refreshRef.current(), []);

  // 本机 Hive 记着的你以访客身份加入的房间：网页版只有这一份，桌面端和自己记的按地址合并
  const guestApi = local?.ownerAccess ? local.guestRooms : undefined;
  /** undefined：还没拉到（或旧版 Server 没有这一块） */
  const [hive, setHive] = useState<GuestServer[]>();
  const [mentions, setMentions] = useState<RemoteMention[]>([]);
  /** 本机 Hive 有 @ 摘要的接口（会推 guest-rooms.changed）：每一台都连着后台连接时轮询放宽到 2 分钟 */
  const [live, setLive] = useState(false);
  const hiveRefresh = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!guestApi) {
      setHive(undefined);
      setMentions([]);
      setLive(false);
      return;
    }
    let alive = true;
    /** 旧版 Server 没有 @ 你的摘要（404）：以后不再问 */
    let mentionsMissing = false;
    const refresh = () =>
      Promise.all([
        guestApi.list().then(
          (list) => alive && setHive(sanitizeGuestServers(list)),
          // 拉不到（旧版 Server、一时连不上）：有上次的就留着，没有就当空的，房间列表照常
          () => alive && setHive((current) => current ?? []),
        ),
        // 后台连接记的最近 @ 你的：断线期间漏掉的 remote.mention 也补回来
        mentionsMissing
          ? undefined
          : guestApi.mentions().then(
              (list) => {
                if (!alive) return;
                setMentions((current) => mergeRemoteMentions(current, list));
                setLive(true);
              },
              (reason: unknown) => {
                if ((reason as { status?: number }).status === 404) mentionsMissing = true;
              },
            ),
      ]);
    hiveRefresh.current = () => void refresh();
    void refresh();
    // 回到这一页时马上拉一次：刚在别的标签页里看过对方的房间，未读变了
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    const offChanged = onGuestRoomsChanged(() => void refresh());
    // 本机 Hive 推来的：一台的全量直接换上，@ 你的记下（右下角提示在 remote-mentions.tsx）
    const offEvents = onRemoteRoomsEvent((event) => {
      if (!alive) return;
      setLive(true);
      if (event.type === "remote.mention") {
        setMentions((current) => mergeRemoteMentions(current, [event.mention]));
        return;
      }
      const [server] = sanitizeGuestServers([event.server]);
      // 列表还没到时不先放一台进去：免得列表到齐前就当到齐了
      if (server) setHive((current) => current && replaceGuestServer(current, server));
    });
    return () => {
      alive = false;
      hiveRefresh.current = () => undefined;
      document.removeEventListener("visibilitychange", onVisible);
      offChanged();
      offEvents();
    };
  }, [guestApi]);
  // 有一台没有后台连接（太旧、太新的档位，沙箱预览）：它的未读只能靠轮询，照旧 30 秒
  const relaxed = live && hiveAllLinked(hive ?? []);
  useEffect(() => {
    if (!guestApi) return;
    const timer = window.setInterval(
      () => hiveRefresh.current(),
      relaxed ? GUEST_ROOMS_LIVE_POLL_MS : GUEST_ROOMS_POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [guestApi, relaxed]);
  const setPushMentions = useMemo(
    () =>
      guestApi
        ? async (key: string, enabled: boolean) => {
            const server = await guestApi.setPushMentions(key, enabled);
            if (server) setHive((current) => replaceGuestServer(current, server));
          }
        : undefined,
    [guestApi],
  );

  const groups = useMemo(
    () =>
      withRemoteMentions(
        buildRemoteGroups(servers, joins, hive ?? [], Date.now()),
        hive ?? [],
        mentions,
      ),
    [servers, joins, hive, mentions],
  );
  const guest = useMemo(() => remoteGuestRooms(groups), [groups]);

  // 告诉桌面端这一页能把别人的房间放在右边：之后「加入别人的房间」、菜单、链接都放在主窗口里，
  // 不再开单独的窗口（老版本网页不说，桌面端照旧开窗口）
  useEffect(() => {
    remote?.frame?.(null);
  }, [remote]);

  /** 点了、桌面端还没回话时先按点的显示（null 是点了本机房间）；undefined 是没在等，按桌面端说的 */
  const [optimistic, setOptimistic] = useState<RemoteShown | null>();
  const pending = useRef(0);
  const fromDesktop = useMemo(() => {
    const server = servers.find((item) => item.shown);
    if (!server) return undefined;
    // 对方页面地址里没有房间（停在登录页）时用它汇报的当前房间
    const roomId = server.shownRoom ?? server.rooms?.find((room) => room.current)?.id;
    return { origin: server.origin, ...(roomId ? { roomId } : {}) };
  }, [servers]);
  const shown = optimistic === undefined ? fromDesktop : (optimistic ?? undefined);
  const request = useCallback(
    (target: RemoteShown | null) => {
      if (!remote?.show) return;
      pending.current += 1;
      setOptimistic(target);
      void remote
        .show(target)
        .catch(() => undefined)
        .finally(() => {
          pending.current -= 1;
          if (pending.current === 0) setOptimistic(undefined);
        });
    },
    [remote],
  );
  const openRoom = useCallback(
    (entry: RemoteGuestRoom) => {
      const url = remoteRoomUrl(entry.origin, entry.room.id);
      // 本机 Hive 记着的：先向本机 Hive 要一个带交接码的地址，对方页面凭它换回身份，不用再填名字
      if (entry.via === "hive" && guestApi) {
        if (!remote) {
          // 浏览器：新标签页要在点的这一刻开（等地址回来再开会被拦），拿到地址再跳过去
          const tab = openPendingTab();
          void guestApi.open(entry.origin, entry.room.id).then(
            (result) => tab.navigate(result.url),
            () => tab.navigate(url),
          );
          return;
        }
        const show = remote.show ? { origin: entry.origin, roomId: entry.room.id } : undefined;
        if (show) setOptimistic(show);
        void guestApi
          .open(entry.origin, entry.room.id)
          .then(
            (result) => remote.open(result.url),
            () => remote.open(url),
          )
          .catch(() => undefined)
          .finally(() => {
            if (show && pending.current === 0) setOptimistic(undefined);
          });
        return;
      }
      if (!remote) return;
      if (!remote.show) {
        void remote.open(url);
        return;
      }
      // 开着单独的窗口：桌面端切到那个窗口，主窗口右边不动
      if (servers.find((server) => server.origin === entry.origin)?.window) {
        void remote.show({ origin: entry.origin, roomId: entry.room.id });
        return;
      }
      request({ origin: entry.origin, roomId: entry.room.id });
    },
    [remote, request, servers, guestApi],
  );
  const showLocal = useCallback(() => {
    if (shown) request(null);
  }, [request, shown]);
  const openWindow = useCallback(
    (url: string) => {
      if (!remote) return;
      void (remote.openWindow ? remote.openWindow(url) : remote.open(url));
    },
    [remote],
  );
  /** 右键「在新窗口打开」：本机 Hive 记着的先要交接码 */
  const openEntryWindow = useCallback(
    (entry: RemoteGuestRoom) => {
      const url = remoteRoomUrl(entry.origin, entry.room.id);
      if (entry.via !== "hive" || !guestApi) return openWindow(url);
      void guestApi.open(entry.origin, entry.room.id).then(
        (result) => openWindow(result.url),
        () => openWindow(url),
      );
    },
    [guestApi, openWindow],
  );
  const forget = useCallback(
    async (origin: string) => {
      const hiveKnows = hive?.some((server) => server.origin === origin) === true;
      const desktopKnows = servers.some((server) => server.origin === origin);
      await Promise.all([
        desktopKnows ? remote?.remove(origin) : undefined,
        hiveKnows ? guestApi?.forget(origin) : undefined,
      ]);
      if (hiveKnows) hiveRefresh.current();
    },
    [hive, servers, remote, guestApi],
  );
  return {
    remote,
    // 桌面端的列表、本机 Hive 的列表都到了才算到齐（拉不到的当到了）
    ready: (!remote || listed) && (!guestApi || hive !== undefined),
    forget,
    canForget: Boolean(remote || guestApi),
    groups,
    guest,
    shown,
    openRoom,
    showLocal,
    openWindow,
    openEntryWindow,
    refreshJoins,
    hive,
    mentions,
    setPushMentions,
  };
}

/** 只有 Agent 在的那一行的菜单（菜单由 App 画：让它离线 / 重新上线、退出房间、在设置里查看） */
export type RemoteAgentRoomMenu = (
  event: ReactMouseEvent<HTMLElement>,
  row: RemoteAgentRoom,
  anchor?: HTMLElement,
) => void;

export type RemoteServerListProps = {
  state: RemoteServersState;
  /** 没给菜单时点了只有 Agent 在的房间：打开设置 → 这台电脑 → 带到别处的 Agent，定位到这一行 */
  openRemoteJoins?: ((joinId: string) => void) | undefined;
  /** 点一下、右键、长按只有 Agent 在的房间：弹出这一行的菜单 */
  onAgentMenu?: RemoteAgentRoomMenu | undefined;
  /** 这台设备能不能管本机（别的设备上登录的房主菜单项是灰的）：悬停说明跟着写；默认能 */
  canManage?: boolean | undefined;
};

/**
 * 最下面的「你的 Agent 在别人的服务器上」：只有你的 Agent 在的房间，按服务器分组；
 * 你进得去的都并进房间列表了，没有的不列
 */
export function RemoteServerList({
  state,
  openRemoteJoins,
  onAgentMenu,
  canManage = true,
}: RemoteServerListProps) {
  const groups = remoteAgentGroups(state.groups);
  const collapsed = useCollapsedRemoteServers();
  const now = useClock(groups.some((group) => group.stale !== undefined));
  if (!state.remote || groups.length === 0) return null;
  const title = t("你的 Agent 在别人的服务器上");
  return (
    <div className="remote-servers" role="group" aria-label={title}>
      <Tooltip content={t("这台电脑上的 Agent 被带进了别人的 Hive，你本人没进去的房间列在这里")}>
        <div className="remote-servers-title">{title}</div>
      </Tooltip>
      {groups.map((group) => (
        <RemoteServerSection
          key={group.origin}
          group={group}
          now={now}
          collapsed={collapsed.isCollapsed(group.origin)}
          onToggle={() => collapsed.toggle(group.origin)}
          forget={group.known ? () => void state.forget(group.origin) : undefined}
          openRemoteJoins={openRemoteJoins}
          onAgentMenu={onAgentMenu}
          canManage={canManage}
        />
      ))}
    </div>
  );
}

function RemoteServerSection({
  group,
  now,
  collapsed,
  onToggle,
  forget,
  openRemoteJoins,
  onAgentMenu,
  canManage,
}: {
  group: RemoteServerGroup;
  now: number;
  collapsed: boolean;
  onToggle: () => void;
  /** 桌面端记着的服务器才能忘掉；只有 Agent 在的不在桌面端的列表里 */
  forget: (() => void) | undefined;
  openRemoteJoins: RemoteServerListProps["openRemoteJoins"];
  onAgentMenu: RemoteServerListProps["onAgentMenu"];
  canManage: boolean;
}) {
  const listId = useId();
  const [confirm, setConfirm] = useState(false);
  const removeRef = useRef<HTMLButtonElement>(null);
  const wasConfirm = useRef(false);
  // 「取消」以后焦点回到忘掉那个按钮上（第一次挂载时不抢焦点；忘掉了整组都没了，就什么都不做）
  useEffect(() => {
    if (confirm) {
      wasConfirm.current = true;
      return;
    }
    if (!wasConfirm.current) return;
    wasConfirm.current = false;
    removeRef.current?.focus({ preventScroll: true });
  }, [confirm]);
  const staleText = group.stale ? reportedTimeText(group.reportedAt, now) : undefined;
  const staleTitle = staleReason(group.stale);
  const name = t("{0}，{1} 个房间只有你的 Agent 在", { 0: group.name, 1: group.agents.length });
  // 组头悬停说清这是哪儿：地址，本机端口再说一句一般是转到别的电脑的隧道
  const where = loopbackPort(group.host)
    ? t("{0} 是这台电脑上的端口，一般是转到别的电脑上的 Hive（比如 SSH 隧道）", { 0: group.host })
    : group.name === group.host
      ? undefined
      : group.host;
  const openDot = group.window ? (
    <span className="remote-server-open-dot" role="img" aria-label={t("窗口已打开")} />
  ) : undefined;
  return (
    <div
      className={`remote-server-group ${collapsed ? "collapsed" : ""}`}
      role="group"
      aria-label={group.name}
      data-origin={group.origin}
    >
      <div className="remote-server-head">
        <Pressable
          className="remote-server-toggle"
          aria-expanded={!collapsed}
          aria-controls={listId}
          aria-label={name}
          onClick={onToggle}
        >
          <span className="room-group-chevron" aria-hidden="true">
            <Chevron />
          </span>
          <span className="remote-server-title" aria-hidden="true">
            <Icon name="external" size={12} />
            <Tooltip content={where}>
              <span className="remote-server-name">{group.name}</span>
            </Tooltip>
            {openDot}
            {staleText && staleTitle ? (
              <Tooltip content={staleTitle}>
                <span className="remote-server-stale">
                  <Icon name="clock" size={11} />
                  {staleText}
                </span>
              </Tooltip>
            ) : (
              <span className="panel-meta">{group.agents.length}</span>
            )}
          </span>
        </Pressable>
        {forget &&
          (confirm ? (
            <span className="remote-server-confirm">
              <Button size="sm" onClick={() => setConfirm(false)}>
                {t("取消")}
              </Button>
              <Button size="sm" variant="danger" onClick={forget}>
                {t("忘掉")}
              </Button>
            </span>
          ) : (
            <IconButton
              ref={removeRef}
              className="remote-server-remove"
              label={t("忘掉 {0}（关掉窗口，清掉在那里的访客身份）", { 0: group.host })}
              onClick={() => setConfirm(true)}
            >
              <Icon name="close" size={13} />
            </IconButton>
          ))}
      </div>
      <div id={listId} className="remote-server-rooms">
        {collapsed
          ? null
          : group.agents.map((row) => (
              <RemoteAgentRoomRow
                key={row.key}
                row={row}
                canManage={canManage}
                onMenu={onAgentMenu}
                onOpen={openRemoteJoins ? () => openRemoteJoins(row.agents[0]!.id) : undefined}
              />
            ))}
      </div>
    </div>
  );
}

/**
 * 房间列表里别人的房间：和本机房间行同一套标记，名字右边的小标签写对方 Hive 的名字（对方页面没打开、
 * 或页面没汇报时标签里带个小时钟，显示的是上次记下的数；对方开着单独的窗口、窗口里正开着这个房间时带个小圆点）。
 * 点一下在主窗口右边打开它（左侧栏不变），这时这一行和本机房间一样标成当前房间；
 * 老版本桌面端、或那个服务器开着单独的窗口时，切到那个窗口打开它
 */
export function RemoteRoomRow({
  entry,
  active = false,
  inWindow = false,
  onOpen,
  onMenu,
}: {
  entry: RemoteGuestRoom;
  /** 主窗口右边正显示着这个房间 */
  active?: boolean;
  /** 点了会在单独的窗口里打开（老版本桌面端，或开着单独的窗口） */
  inWindow?: boolean;
  onOpen: (entry: RemoteGuestRoom) => void;
  /** 右键、触屏的「⋯」和长按打开的菜单（菜单由 App 画：在新窗口打开、忘掉这个服务器） */
  onMenu:
    | ((event: ReactMouseEvent<HTMLElement>, entry: RemoteGuestRoom, anchor?: HTMLElement) => void)
    | undefined;
}) {
  const longPress = useLongPress();
  const now = useClock(entry.stale !== undefined);
  const { room } = entry;
  const marks = [
    room.attention ? t("{0} 个任务需要处理", { 0: room.attention }) : undefined,
    room.mention ? t("有人 @ 你") : undefined,
    room.unread ? t("有未读消息") : undefined,
    room.running ? t("{0} 个任务进行中", { 0: room.running }) : undefined,
  ].filter((part): part is string => Boolean(part));
  // 本机 Hive 记的身份到期、被移出了：点开只会到对方的「需要邀请」页，改为弹出菜单（重新加入、忘掉）
  const ended = entry.via === "hive" && entry.hiveStatus === "ended";
  const open = ended
    ? t("你在那边的访客身份已到期或被移出")
    : inWindow
      ? t("在单独的窗口里打开 # {0}", { 0: room.name })
      : t("打开 # {0}", { 0: room.name });
  const reason = staleReason(entry.stale, entry);
  // 标签的悬停提示：在谁的 Hive 上；显示的是旧的数时说清原因和是什么时候的
  const tag = [
    entry.serverName === entry.host
      ? entry.host
      : t("{0}（{1}）", { 0: entry.serverName, 1: entry.host }),
    ...(reason ? [reason, reportedTimeText(entry.reportedAt, now)] : []),
  ].join(t("，"));
  const showing = Boolean(entry.window && room.current);
  return (
    <div
      className={`room-item remote-room ${active ? "active" : ""} ${ended ? "ended" : ""}`}
      data-origin={entry.origin}
      data-room={room.id}
      {...longPress}
      onContextMenu={(event) => onMenu?.(event, entry)}
    >
      <Tooltip content={marks.length ? [open, ...marks].join(t("，")) : open}>
        <Pressable
          className="room-item-main"
          aria-current={active}
          aria-label={[
            `# ${room.name}`,
            entry.serverName,
            ...(showing ? [t("窗口已打开")] : []),
            ...(ended ? [t("访客身份已到期")] : []),
            ...marks,
          ].join(t("，"))}
          {...(ended && onMenu ? { "aria-haspopup": "menu" as const } : {})}
          onClick={(event) =>
            ended && onMenu ? onMenu(event, entry, event.currentTarget) : onOpen(entry)
          }
        >
          <span className="room-item-label">
            <span className="room-item-title">
              <span className="room-item-name"># {room.name}</span>
              <Tooltip content={tag}>
                <span
                  className="room-item-remote"
                  role="img"
                  aria-label={tag}
                  {...(entry.stale ? { "data-stale": entry.stale } : {})}
                >
                  <Icon name="external" size={12} />
                  <span className="room-item-remote-name" aria-hidden="true">
                    {entry.serverName}
                  </span>
                  {showing && <span className="remote-server-open-dot" aria-hidden="true" />}
                  {reason && <Icon name="clock" size={11} />}
                </span>
              </Tooltip>
            </span>
            {entry.agents && entry.agents.length > 0 && <AgentLine agents={entry.agents} />}
          </span>
          {room.running > 0 && (
            <span className="room-task running" aria-hidden="true">
              <span className="room-task-spinner" />
              {room.running > 1 && room.running}
            </span>
          )}
          {room.attention > 0 && (
            <span className="room-task attention" aria-hidden="true">
              {room.attention > 99 ? "99+" : room.attention}
            </span>
          )}
          {room.mention && <span className="room-task mention">@</span>}
          {room.unread && <span className="room-unread" aria-hidden="true" />}
        </Pressable>
      </Tooltip>
      {/* 触屏没有右键：和本机房间行一样给一个「⋯」打开同一份菜单 */}
      {onMenu && (
        <IconButton
          className="room-item-more"
          label={t("{0} 房间的更多操作", { 0: room.name })}
          tooltip={false}
          aria-haspopup="menu"
          onClick={(event) => onMenu(event, entry, event.currentTarget)}
        >
          <Icon name="more" size={16} />
        </IconButton>
      )}
    </div>
  );
}

/** 房间名下面的一行：哪个 Agent 在这个房间里、在不在线（在线绿、连接中黄、离线灰，旁边写状态） */
function AgentLine({ agents }: { agents: readonly RemoteJoin[] }) {
  return (
    <span className="remote-agents">
      {agents.map((join) => (
        <span key={join.id} className={`remote-agent local-agent ${agentDotClass[join.status]}`}>
          <span className="local-agent-dot" aria-hidden="true" />
          <span className="remote-agent-name">{join.name}</span>
          <span className="remote-agent-status">{statusText(join.status)}</span>
        </span>
      ))}
    </span>
  );
}

/**
 * 只有你的 Agent 在的房间：房间名下面一行写哪个 Agent、在不在线。
 * 点一下在这一行下面弹出菜单（让它离线 / 重新上线、退出房间、在设置里查看），右键、长按弹出同一份；
 * 没有菜单时点一下打开设置里那一行
 */
function RemoteAgentRoomRow({
  row,
  canManage,
  onMenu,
  onOpen,
}: {
  row: RemoteAgentRoom;
  canManage: boolean;
  onMenu: RemoteAgentRoomMenu | undefined;
  onOpen: (() => void) | undefined;
}) {
  const longPress = useLongPress();
  const title = row.roomId ? `# ${row.roomId}` : t("所有房间");
  const agents = row.agents
    .map((join) => `${join.name} · ${statusText(join.status)}`)
    .join(t("、"));
  const names = row.agents.map((join) => join.name).join(t("、"));
  const hint = agentRoomHint(row, names, Boolean(onMenu), canManage);
  return (
    <Tooltip content={hint}>
      <div
        className="room-item remote-agent-room"
        data-room={row.roomId ?? "*"}
        {...(onMenu ? longPress : {})}
        onContextMenu={onMenu ? (event) => onMenu(event, row) : undefined}
      >
        <Pressable
          className="room-item-main"
          aria-label={[title, agents, onMenu ? t("更多操作") : t("打开设置")].join(t("，"))}
          aria-haspopup={onMenu ? "menu" : "dialog"}
          onClick={onMenu ? (event) => onMenu(event, row, event.currentTarget) : onOpen}
        >
          <span className="room-item-label">
            <span className="room-item-title">
              <span className="room-item-name">{title}</span>
            </span>
            <AgentLine agents={row.agents} />
          </span>
        </Pressable>
      </div>
    </Tooltip>
  );
}

/** 那一行的悬停说明：点了菜单里能做什么跟着状态写（和 remoteAgentRoomMenu 给的项一致） */
function agentRoomHint(
  row: RemoteAgentRoom,
  names: string,
  menu: boolean,
  canManage: boolean,
): string {
  if (!menu)
    return t("你的 {0} 在这个房间里，你本人没进去。点一下到设置里看它、让它离线", { 0: names });
  if (!canManage)
    return t("你的 {0} 在这个房间里，你本人没进去。这台设备管不了它，点一下可以到设置里看它", {
      0: names,
    });
  if (row.agents.some((join) => join.status !== "stopped"))
    return t("你的 {0} 在这个房间里，你本人没进去。点一下可以让它离线、退出房间", { 0: names });
  if (row.agents.some((join) => join.canRestart))
    return t("你的 {0} 在这个房间里，现在离线，你本人没进去。点一下可以让它重新上线、退出房间", {
      0: names,
    });
  return t("你的 {0} 在这个房间里，现在离线，你本人没进去。点一下可以让它退出房间", { 0: names });
}

/** 127.0.0.1、localhost 这类本机地址：带进去的服务器其实在别处，中间隔着端口转发 */
function loopbackPort(host: string): boolean {
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127\./.test(name);
}
