/**
 * 本机侧栏的「别人的服务器」：按服务器分组，组里一行一个房间。
 * - 你自己进去过的（有访客身份的）：房间名、未读、有人 @ 你、等你处理的标记，和本机的房间行同一套；
 *   点一下让桌面端切到那个窗口并打开这个房间。
 * - 只有你的 Agent 在的（用接入命令带进去的）：房间名旁边写哪个 Agent、在不在线；点一下打开
 *   设置 → 这台电脑 → 带到别处的 Agent 里对应那一行。你本人没有访客身份，不假装能进房间。
 * 组能折叠；窗口开着的服务器带小圆点；对方窗口没开着、或有一阵没汇报时显示的是上次记下的数，组头标明时间。
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { RemoteJoin } from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { Tooltip } from "./tooltip";
import { Chevron } from "./select";
import { desktopBridge, sanitizeRemoteServers, type DesktopRemoteRoom } from "./desktop-bridge";
import {
  buildRemoteGroups,
  remoteRoomUrl,
  reportedTimeText,
  type RemoteServerGroup,
} from "./remote-servers-model";
import type { LocalAgentsState } from "./local-agents";
import { storedRemoteGroupsCollapsedKey } from "./app-storage";

/** 「带到别处的 Agent」清单多久拉一次（和设置里那一块一样） */
const JOINS_POLL_MS = 5_000;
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

export type RemoteServerListProps = {
  /** 本机 Agent 管家：拿「带到别处的 Agent」清单；不是本机房主、或浏览器里打开时没有 */
  local: Pick<LocalAgentsState, "enabled" | "remoteJoins"> | undefined;
  /** 点了只有 Agent 在的房间：打开设置 → 这台电脑 → 带到别处的 Agent，定位到这一行 */
  openRemoteJoins?: ((joinId: string) => void) | undefined;
};

export function RemoteServerList({ local, openRemoteJoins }: RemoteServerListProps) {
  const remote = desktopBridge()?.remote;
  const [servers, setServers] = useState<ReturnType<typeof sanitizeRemoteServers>>([]);
  const [joins, setJoins] = useState<RemoteJoin[]>();
  const [now, setNow] = useState(() => Date.now());
  const collapsed = useCollapsedRemoteServers();

  useEffect(() => {
    if (!remote) return;
    let alive = true;
    void remote.list().then(
      (list) => alive && setServers(sanitizeRemoteServers(list)),
      () => undefined,
    );
    const off = remote.onChange((list) => setServers(sanitizeRemoteServers(list)));
    return () => {
      alive = false;
      off();
    };
  }, [remote]);

  const fetchJoins = local?.enabled ? local.remoteJoins : undefined;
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
    void refresh();
    const timer = window.setInterval(() => void refresh(), JOINS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [fetchJoins]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const groups = buildRemoteGroups(servers, joins);
  if (!remote || groups.length === 0) return null;
  return (
    <div className="remote-servers" role="group" aria-label={t("别人的服务器")}>
      <div className="remote-servers-title">{t("别人的服务器")}</div>
      {groups.map((group) => (
        <RemoteServerSection
          key={group.origin}
          group={group}
          now={now}
          collapsed={collapsed.isCollapsed(group.origin)}
          onToggle={() => collapsed.toggle(group.origin)}
          openRoom={(roomId) => void remote.open(remoteRoomUrl(group.origin, roomId))}
          forget={group.known ? () => void remote.remove(group.origin) : undefined}
          openRemoteJoins={openRemoteJoins}
        />
      ))}
    </div>
  );
}

const badge = (count: number) => (count > 99 ? "99+" : count);

function RemoteServerSection({
  group,
  now,
  collapsed,
  onToggle,
  openRoom,
  forget,
  openRemoteJoins,
}: {
  group: RemoteServerGroup;
  now: number;
  collapsed: boolean;
  onToggle: () => void;
  openRoom: (roomId: string) => void;
  /** 桌面端记着的服务器才能忘掉；只有 Agent 在的不在桌面端的列表里 */
  forget: (() => void) | undefined;
  openRemoteJoins: RemoteServerListProps["openRemoteJoins"];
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
  // 窗口没开和开着但页面没汇报（登录页、老版本网页）是两回事，悬停里分开说
  const staleTitle =
    group.stale === "closed"
      ? t("窗口没开着，显示的是对方页面上次汇报的")
      : group.stale === "silent"
        ? t("窗口开着，但对方页面还没汇报房间：可能停在登录页，或是旧版本的网页")
        : undefined;
  const guestRooms = group.rooms.filter((row) => row.kind === "room") as Extract<
    RemoteServerGroup["rooms"][number],
    { kind: "room" }
  >[];
  const agentRooms = group.rooms.filter((row) => row.kind === "agent") as Extract<
    RemoteServerGroup["rooms"][number],
    { kind: "agent" }
  >[];
  const parts = [
    group.summary.attention ? t("{0} 个任务需要处理", { 0: group.summary.attention }) : undefined,
    group.summary.mention ? t("{0} 个房间有人 @ 你", { 0: group.summary.mention }) : undefined,
    group.summary.unread ? t("{0} 个房间有未读消息", { 0: group.summary.unread }) : undefined,
  ].filter((part): part is string => Boolean(part));
  const name = [t("{0}，{1} 个房间", { 0: group.name, 1: group.rooms.length }), ...parts].join(
    t("，"),
  );
  const openDot = group.open ? (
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
        <button
          type="button"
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
            <span
              className="remote-server-name"
              title={group.name === group.host ? undefined : group.host}
            >
              {group.name}
            </span>
            {openDot}
            {staleText ? (
              <span className="remote-server-stale" title={staleTitle}>
                <Icon name="clock" size={11} />
                {staleText}
              </span>
            ) : (
              group.rooms.length > 0 && <span className="panel-meta">{group.rooms.length}</span>
            )}
            {collapsed && parts.length > 0 && (
              <span className="remote-server-status" aria-hidden="true">
                {group.summary.attention > 0 && (
                  <span className="room-task attention" title={parts[0]}>
                    {badge(group.summary.attention)}
                  </span>
                )}
                {group.summary.mention > 0 && (
                  <span
                    className="room-task mention"
                    title={t("{0} 个房间有人 @ 你", { 0: group.summary.mention })}
                  >
                    @
                  </span>
                )}
                {group.summary.unread > 0 && (
                  <span
                    className="room-group-unread"
                    title={t("{0} 个房间有未读消息", { 0: group.summary.unread })}
                  >
                    {badge(group.summary.unread)}
                  </span>
                )}
              </span>
            )}
          </span>
        </button>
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
          : [
              ...guestRooms.map((row) => (
                <RemoteRoomRow
                  key={row.key}
                  room={row.room}
                  host={group.host}
                  {...(row.agents ? { agents: row.agents } : {})}
                  onOpen={openRoom}
                />
              )),
              ...agentRooms.map((row) => (
                <RemoteAgentRoomRow
                  key={row.key}
                  row={row}
                  onOpen={openRemoteJoins ? () => openRemoteJoins(row.agents[0]!.id) : undefined}
                />
              )),
            ]}
      </div>
    </div>
  );
}

/** 你进去过的房间：和本机房间行同一套标记，点一下在那个窗口里打开它 */
function RemoteRoomRow({
  room,
  host,
  agents,
  onOpen,
}: {
  room: DesktopRemoteRoom;
  host: string;
  /** 你的 Agent 也在这个房间 */
  agents?: readonly RemoteJoin[] | undefined;
  onOpen: (roomId: string) => void;
}) {
  const marks = [
    room.attention ? t("{0} 个任务需要处理", { 0: room.attention }) : undefined,
    room.mention ? t("有人 @ 你") : undefined,
    room.unread ? t("有未读消息") : undefined,
    room.running ? t("{0} 个任务进行中", { 0: room.running }) : undefined,
  ].filter((part): part is string => Boolean(part));
  const open = t("在单独的窗口里打开 # {0}", { 0: room.name });
  return (
    <Tooltip content={marks.length ? [open, ...marks].join(t("，")) : open}>
      <div className={`room-item remote-room ${room.current ? "active" : ""}`} data-room={room.id}>
        <button
          type="button"
          className="room-item-main"
          aria-label={[`# ${room.name}`, ...(host ? [host] : []), ...marks].join(t("，"))}
          onClick={() => onOpen(room.id)}
        >
          <span className="room-item-label">
            <span className="room-item-title">
              <span className="room-item-name"># {room.name}</span>
            </span>
            {agents && agents.length > 0 && <AgentLine agents={agents} />}
          </span>
          {room.running > 0 && (
            <span className="room-task running" aria-hidden="true">
              <span className="room-task-spinner" />
              {room.running > 1 && room.running}
            </span>
          )}
          {room.attention > 0 && (
            <span className="room-task attention" aria-hidden="true">
              {badge(room.attention)}
            </span>
          )}
          {room.mention && <span className="room-task mention">@</span>}
          {room.unread && <span className="room-unread" aria-hidden="true" />}
        </button>
      </div>
    </Tooltip>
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

/** 只有你的 Agent 在的房间：房间名下面一行写哪个 Agent、在不在线；点一下打开设置里那一行 */
function RemoteAgentRoomRow({
  row,
  onOpen,
}: {
  row: Extract<RemoteServerGroup["rooms"][number], { kind: "agent" }>;
  onOpen: (() => void) | undefined;
}) {
  const title = row.roomId ? `# ${row.roomId}` : t("所有房间");
  const agents = row.agents
    .map((join) => `${join.name} · ${statusText(join.status)}`)
    .join(t("、"));
  return (
    <Tooltip
      content={t("只有你的 Agent 在这个房间里：{0}。点开到设置里看它、让它离线", { 0: agents })}
    >
      <div className="room-item remote-agent-room" data-room={row.roomId ?? "*"}>
        <button
          type="button"
          className="room-item-main"
          aria-label={[title, agents, t("打开设置")].join(t("，"))}
          aria-haspopup="dialog"
          onClick={onOpen}
        >
          <span className="room-item-label">
            <span className="room-item-title">
              <span className="room-item-name">{title}</span>
            </span>
            <AgentLine agents={row.agents} />
          </span>
        </button>
      </div>
    </Tooltip>
  );
}
