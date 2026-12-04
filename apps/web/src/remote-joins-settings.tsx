import { useCallback, useEffect, useRef, useState } from "react";
import { confirmAction } from "./confirm-dialog";
import type { RemoteJoin } from "@superhive/protocol";
import { agentProviderLabel } from "./agent-setup";
import { Button } from "./button";
import { localized, t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";
import "./styles/local-agent-updates.css";
import { Tooltip } from "./tooltip";

const POLL_MS = 5_000;

const statusText: Record<RemoteJoin["status"], string> = localized(() => ({
  online: t("在线"),
  connecting: t("连接中"),
  stopped: t("已离线"),
}));

/** 圆点沿用本机 Agent 列表的样式：在线绿、连接中黄、离线灰 */
const dotClass: Record<RemoteJoin["status"], string> = {
  online: "running",
  connecting: "starting",
  stopped: "stopped",
};

function serverLabel(server: string): string {
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
}

export function remoteJoinSummary(join: RemoteJoin): string {
  const where = `${serverLabel(join.server)} · ${join.roomId ? `#${join.roomId}` : t("所有房间")}`;
  const parts = [statusText[join.status], agentProviderLabel(join.runtime), where];
  if (join.pid) parts.push(join.background ? t("后台进程 {0}", { 0: join.pid }) : t("终端里运行"));
  return parts.join(" · ");
}

/**
 * 设置 · 这台电脑 · 带到别处的 Agent：本机用 hive join 带进别人房间的 Agent。
 * 看得到在哪个 Server、哪个房间、在不在线，能让它离线、重新上线、退出那个房间。
 */
export function RemoteJoinsGroup({
  local,
  focusId,
  onLocated,
}: {
  local: LocalAgentsState;
  /** 从侧栏「别人的服务器」点过来：滚到这一行、闪一下，键盘焦点落在它第一个按钮上 */
  focusId?: string | undefined;
  /** 定位做完了：App 清掉 focusId，之后正常打开设置、来回切分页不再滚过去、抢焦点 */
  onLocated?: (() => void) | undefined;
}) {
  const { enabled, remoteJoins } = local;
  const [joins, setJoins] = useState<RemoteJoin[]>();
  const [acting, setActing] = useState<string>();
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const focusedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusId || focusId === focusedRef.current || !joins?.some((join) => join.id === focusId))
      return;
    const row = document.querySelector<HTMLElement>(
      `#settings-remote-joins [data-remote-join-id="${CSS.escape(focusId)}"]`,
    );
    if (!row) return;
    focusedRef.current = focusId;
    row.classList.add("remote-join-flash");
    row.scrollIntoView({ block: "center" });
    row.querySelector<HTMLElement>("button:not([disabled])")?.focus({ preventScroll: true });
    onLocated?.();
    window.setTimeout(() => row.classList.remove("remote-join-flash"), 1800);
  }, [focusId, joins, onLocated]);

  const refresh = useCallback(
    () =>
      remoteJoins().then(setJoins, (reason: unknown) => {
        // 旧版 Server 没有这个接口：整块不显示
        if ((reason as { status?: number }).status === 404) setJoins(undefined);
      }),
    [remoteJoins],
  );
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  if (!enabled || !joins) return null;
  const disabled = !local.canManage;

  const run = (join: RemoteJoin, action: () => Promise<string | undefined>) => {
    setActing(join.id);
    setMessage(undefined);
    action()
      .then((text) => text && setMessage({ error: false, text }))
      .catch((reason: unknown) =>
        setMessage({
          error: true,
          text: reason instanceof Error ? reason.message : String(reason),
        }),
      )
      .finally(() => {
        setActing(undefined);
        void refresh();
      });
  };
  const stop = (join: RemoteJoin) =>
    run(join, async () => {
      await local.remoteJoinAction(join.id, "stop");
      return t("{0} 已离线。", { 0: join.name });
    });
  const start = (join: RemoteJoin) =>
    run(join, async () => {
      const next = await local.remoteJoinAction(join.id, "start");
      return next.status === "online"
        ? t("{0} 已重新上线。", { 0: join.name })
        : t("{0} 已在后台启动，还在连接。", { 0: join.name });
    });
  const leave = async (join: RemoteJoin) => {
    const confirmed = await confirmAction({
      title: t("让 {0} 退出 {1} 的房间？", { 0: join.name, 1: serverLabel(join.server) }),
      message: t("它会离线，要再加入得对方重新邀请。"),
      confirmLabel: t("退出房间"),
      danger: true,
    });
    if (!confirmed) return;
    run(join, async () => {
      const result = await local.removeRemoteJoin(join.id, true);
      return result.left
        ? t("{0} 已退出房间。", { 0: join.name })
        : t("{0} 已离线并从清单里删掉，但没能退出房间：{1}", {
            0: join.name,
            1: result.leaveError ?? "",
          });
    });
  };
  const forget = (join: RemoteJoin) =>
    run(join, async () => {
      await local.removeRemoteJoin(join.id, false);
      return undefined;
    });

  return (
    <div className="settings-group" id="settings-remote-joins">
      <div className="settings-section-heading">
        <div>
          <h4>{t("带到别处的 Agent")}</h4>
          <p>
            {t(
              "这台电脑上用 hive join 带进别人 Hive 房间的 Agent。在这里看它在不在线、让它离线或退出对方的房间。",
            )}
          </p>
        </div>
      </div>
      {joins.length === 0 ? (
        <p className="settings-note">
          {t(
            "还没有。要把 Agent 带进别人的房间，在终端里运行对方给的 hive join 命令，加上 --background 就能关掉终端也在线。",
          )}
        </p>
      ) : (
        <ul className="agent-updates" aria-label={t("带到别处的 Agent")}>
          {joins.map((join) => {
            const live = join.status !== "stopped";
            const busy = acting === join.id;
            return (
              <li
                key={join.id}
                className={`local-agent ${dotClass[join.status]}`}
                data-remote-join-id={join.id}
              >
                <span className="local-agent-dot" aria-hidden="true" />
                <span className="agent-update-main">
                  <Tooltip content={join.server}>
                    <strong>{join.name}</strong>
                  </Tooltip>
                  <Tooltip content={join.logFile ?? undefined}>
                    <small>{remoteJoinSummary(join)}</small>
                  </Tooltip>
                  {!live && join.lastError && (
                    <Tooltip content={join.lastError} overflowOnly>
                      <small className="remote-join-error">
                        {t("上次退出：{0}", { 0: join.lastError })}
                      </small>
                    </Tooltip>
                  )}
                </span>
                <span className="agent-update-actions">
                  {live ? (
                    <Button size="sm" disabled={disabled || busy} onClick={() => stop(join)}>
                      {t("让它离线")}
                    </Button>
                  ) : (
                    join.canRestart && (
                      <Button size="sm" disabled={disabled || busy} onClick={() => start(join)}>
                        {t("重新上线")}
                      </Button>
                    )
                  )}
                  <Button
                    size="sm"
                    tone="danger"
                    disabled={disabled || busy}
                    onClick={() => leave(join)}
                  >
                    {t("退出房间")}
                  </Button>
                  {!live && (
                    <Button size="sm" disabled={disabled || busy} onClick={() => forget(join)}>
                      {t("从清单删掉")}
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {joins.some((join) => join.pid && !join.background) && (
        <p className="settings-note">
          {t("「终端里运行」的 Agent 关掉终端就会离线；想一直在线，重新上线时会改成后台运行。")}
        </p>
      )}
      {message && (
        <p className={`settings-note${message.error ? " error" : ""}`} role="status">
          {message.text}
        </p>
      )}
    </div>
  );
}
