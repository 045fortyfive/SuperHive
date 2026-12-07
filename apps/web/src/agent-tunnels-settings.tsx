import { useCallback, useEffect, useState } from "react";
import type { AgentTunnel } from "@superhive/protocol";
import { agentProviderLabel } from "./agent-setup";
import { Button } from "./button";
import { confirmAction } from "./confirm-dialog";
import { localized, t } from "./i18n";
import { Input } from "./input";
import type { LocalAgentsState } from "./local-agents";
import { Select, type SelectOption } from "./select";
import { serverString } from "./server-text";
import "./styles/local-agent-updates.css";
import { Tooltip } from "./tooltip";

const POLL_MS = 5_000;

const stateText: Record<AgentTunnel["state"], string> = localized(() => ({
  connecting: t("正在连"),
  connected: t("已连接"),
  retrying: t("重连中"),
  unauthorized: t("远端不认了"),
  replaced: t("被另一个 Hive 顶替"),
  disabled: t("已断开"),
}));

const bridgeText: Record<NonNullable<AgentTunnel["bridge"]>["state"], string> = localized(() => ({
  waiting: t("等房间"),
  starting: t("启动中"),
  running: t("在跑"),
  restarting: t("重启中"),
  stopped: t("已停止"),
}));

/** 圆点沿用本机 Agent 列表的样式：在跑绿、连接中黄（闪）、出错红、其余灰 */
function dotClass(tunnel: AgentTunnel): string {
  switch (tunnel.state) {
    case "connected":
      switch (tunnel.bridge?.state) {
        case "starting":
        case "restarting":
          return "starting";
        case "waiting":
          return "stopped";
        case "stopped":
          return tunnel.bridge.error ? "crashed" : "stopped";
        default:
          return "running";
      }
    case "connecting":
      return "starting";
    case "retrying":
      return "restarting";
    case "unauthorized":
    case "replaced":
      return "crashed";
    case "disabled":
      return "stopped";
  }
}

/** 接入串里的名字（name= 参数）：贴进来时预填名字框 */
export function connectionName(connection: string): string | undefined {
  const query = connection.trim().split("?")[1];
  if (!query) return undefined;
  const name = new URLSearchParams(query.split("#")[0]).get("name")?.trim();
  return name || undefined;
}

export function agentTunnelSummary(tunnel: AgentTunnel): string {
  const status =
    tunnel.state === "connected" && tunnel.bridge
      ? `${stateText.connected} · ${bridgeText[tunnel.bridge.state]}`
      : stateText[tunnel.state];
  const runtime = tunnel.provider
    ? [agentProviderLabel(tunnel.provider), tunnel.model].filter(Boolean).join(" ")
    : undefined;
  return [status, runtime, tunnel.address].filter(Boolean).join(" · ");
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * 设置 · 这台电脑 · 接入远端 Agent：公网机器上运行 hive join --listen，把它打印的接入串贴进来，
 * 这台电脑主动连过去、转发它的请求；它在选定的房间里和访客带入的 Agent 一样，只能进这一个房间。
 */
export function AgentTunnelsGroup({
  local,
  rooms,
  defaultRoomId,
}: {
  local: LocalAgentsState;
  /** 能选的房间（不含已归档的） */
  rooms: readonly { id: string; name: string }[];
  /** 新接入时默认选的房间：当前所在的房间 */
  defaultRoomId?: string | undefined;
}) {
  const { enabled, agentTunnels } = local;
  const [tunnels, setTunnels] = useState<AgentTunnel[]>();
  const [connection, setConnection] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [roomId, setRoomId] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string>();
  const [acting, setActing] = useState<string>();
  const [message, setMessage] = useState<string>();

  const refresh = useCallback(
    () =>
      agentTunnels().then(setTunnels, (reason: unknown) => {
        // Server 没开这个功能（沙箱、旧版）：整块不显示
        if ((reason as { status?: number }).status === 404) setTunnels(undefined);
      }),
    [agentTunnels],
  );
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  if (!enabled || !tunnels) return null;
  const disabled = !local.canManage;
  const roomOptions: SelectOption[] = rooms.map((room) => ({ value: room.id, label: room.name }));
  const selectedRoom =
    roomId ??
    (defaultRoomId && rooms.some((room) => room.id === defaultRoomId)
      ? defaultRoomId
      : rooms[0]?.id) ??
    "";

  const changeConnection = (value: string) => {
    setConnection(value);
    setAddError(undefined);
    if (!nameEdited) setName(connectionName(value) ?? "");
  };
  const add = () => {
    const text = connection.trim();
    if (!text || !selectedRoom) return;
    const custom = name.trim();
    setAdding(true);
    setAddError(undefined);
    setMessage(undefined);
    local
      .createAgentTunnel({
        connection: text,
        roomId: selectedRoom,
        ...(custom && custom !== connectionName(text) ? { name: custom } : {}),
      })
      .then(
        () => {
          setConnection("");
          setName("");
          setNameEdited(false);
        },
        (reason: unknown) => setAddError(errorMessage(reason)),
      )
      .finally(() => {
        setAdding(false);
        void refresh();
      });
  };

  const run = (tunnel: AgentTunnel, action: () => Promise<unknown>) => {
    setActing(tunnel.id);
    setMessage(undefined);
    action()
      .catch((reason: unknown) => setMessage(errorMessage(reason)))
      .finally(() => {
        setActing(undefined);
        void refresh();
      });
  };
  const remove = async (tunnel: AgentTunnel) => {
    const confirmed = await confirmAction({
      title: t("删除 {0}？", { 0: tunnel.name }),
      message: t("它会离开房间；要再接入，得在远端重新生成接入串。"),
      confirmLabel: t("删除"),
      danger: true,
    });
    if (!confirmed) return;
    run(tunnel, () => local.removeAgentTunnel(tunnel.id));
  };

  return (
    <div className="settings-group" id="settings-agent-tunnels">
      <div className="settings-section-heading">
        <div>
          <h4>{t("接入远端 Agent")}</h4>
          <p>{t("公网机器上运行 hive join --listen 端口，把打印的接入串贴到这里")}</p>
        </div>
      </div>
      {tunnels.length > 0 && (
        <ul className="agent-updates" aria-label={t("接入远端 Agent")}>
          {tunnels.map((tunnel) => {
            const busy = acting === tunnel.id;
            const live =
              tunnel.state === "connected" ||
              tunnel.state === "connecting" ||
              tunnel.state === "retrying";
            const error =
              tunnel.state === "connected"
                ? tunnel.bridge?.error
                : tunnel.lastError
                  ? serverString(tunnel.lastErrorText, tunnel.lastError)
                  : undefined;
            const retryAt =
              tunnel.state === "retrying" && tunnel.nextRetryAt
                ? t("{0} 再连", {
                    0: new Date(tunnel.nextRetryAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    }),
                  })
                : undefined;
            return (
              <li
                key={tunnel.id}
                className={`local-agent ${dotClass(tunnel)}`}
                data-agent-tunnel-id={tunnel.id}
              >
                <span className="local-agent-dot" aria-hidden="true" />
                <span className="agent-update-main">
                  <Tooltip content={tunnel.remoteHost ?? undefined}>
                    <strong>{tunnel.name}</strong>
                  </Tooltip>
                  <Tooltip content={retryAt}>
                    <small>{agentTunnelSummary(tunnel)}</small>
                  </Tooltip>
                  {error && (
                    <Tooltip content={error} overflowOnly>
                      <small className="remote-join-error">{error}</small>
                    </Tooltip>
                  )}
                </span>
                <span className="agent-update-actions">
                  <Select
                    size="sm"
                    className="agent-tunnel-room"
                    aria-label={t("{0} 所在的房间", { 0: tunnel.name })}
                    value={tunnel.roomId ?? ""}
                    placeholder={t("选房间")}
                    options={roomOptions}
                    disabled={disabled || busy}
                    onChange={(next) => {
                      if (next !== tunnel.roomId)
                        run(tunnel, () => local.updateAgentTunnel(tunnel.id, { roomId: next }));
                    }}
                  />
                  {live ? (
                    <Button
                      size="sm"
                      disabled={disabled || busy}
                      onClick={() =>
                        run(tunnel, () => local.updateAgentTunnel(tunnel.id, { enabled: false }))
                      }
                    >
                      {t("断开")}
                    </Button>
                  ) : (
                    tunnel.state !== "unauthorized" && (
                      <Button
                        size="sm"
                        disabled={disabled || busy}
                        onClick={() =>
                          run(tunnel, () => local.updateAgentTunnel(tunnel.id, { enabled: true }))
                        }
                      >
                        {t("重新连接")}
                      </Button>
                    )
                  )}
                  <Button
                    size="sm"
                    tone="danger"
                    disabled={disabled || busy}
                    onClick={() => void remove(tunnel)}
                  >
                    {t("删除")}
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <div className="agent-tunnel-form">
        <Input
          monospace
          aria-label={t("接入串")}
          autoComplete="off"
          spellCheck={false}
          placeholder="superhive-agent://…"
          value={connection}
          disabled={disabled || adding}
          invalid={Boolean(addError)}
          onChange={(event) => changeConnection(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            add();
          }}
        />
        <div className="agent-tunnel-form-row">
          <div className="agent-tunnel-field">
            <Select
              aria-label={t("房间")}
              value={selectedRoom}
              options={roomOptions}
              disabled={disabled || adding}
              onChange={setRoomId}
            />
          </div>
          <div className="agent-tunnel-field">
            <Input
              aria-label={t("名字")}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("名字（可选）")}
              value={name}
              disabled={disabled || adding}
              onChange={(event) => {
                setName(event.target.value);
                setNameEdited(event.target.value.trim() !== "");
              }}
            />
          </div>
          <Button
            variant="primary"
            disabled={disabled || adding || !connection.trim() || !selectedRoom}
            onClick={add}
          >
            {adding ? t("正在配对…") : t("连接")}
          </Button>
        </div>
        {addError && (
          <p className="settings-note error" role="alert">
            {addError}
          </p>
        )}
      </div>
      {message && (
        <p className="settings-note error" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
