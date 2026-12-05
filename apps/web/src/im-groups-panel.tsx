import { useCallback, useEffect, useState } from "react";
import type {
  ImGroup,
  ImGroupLevel,
  ImGroupMemberPolicy,
  ImGroupsResponse,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { Button } from "./button";
import { FeishuLogo } from "./feishu-logo";
import { Select } from "./select";
import { confirmAction } from "./confirm-dialog";
import { serverError } from "./server-text";
import { Checkbox } from "./checkbox";
import { Tooltip } from "./tooltip";

async function call<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { ...init, headers });
  const payload = (await response.json().catch(() => ({}))) as T;
  if (!response.ok) {
    throw new Error(serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }));
  }
  return payload;
}

export function listImGroups(base: string, token: string, roomId: string) {
  return call<ImGroupsResponse>(`${base}/api/rooms/${encodeURIComponent(roomId)}/im/groups`, token);
}

export function updateImGroup(
  base: string,
  token: string,
  group: Pick<ImGroup, "connectionId" | "chatId">,
  patch: {
    level?: ImGroupLevel;
    memberPolicy?: ImGroupMemberPolicy;
    syncName?: boolean;
    syncAll?: boolean;
  },
) {
  return call<ImGroup>(
    `${base}/api/im/groups/${group.connectionId}/${encodeURIComponent(group.chatId)}`,
    token,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}

export function unbindImGroup(
  base: string,
  token: string,
  group: Pick<ImGroup, "connectionId" | "chatId">,
) {
  return call<{ ok: true }>(
    `${base}/api/im/groups/${group.connectionId}/${encodeURIComponent(group.chatId)}`,
    token,
    { method: "DELETE" },
  );
}

const LEVELS: Array<{ value: ImGroupLevel; label: string }> = localized(() => [
  { value: "tasks", label: t("群里发起的任务") },
  { value: "quiet", label: t("只推结果和提问") },
  { value: "room", label: t("所有 Agent 回复") },
]);

const POLICIES: Array<{ value: ImGroupMemberPolicy; label: string }> = localized(() => [
  { value: "approve", label: t("第一次发言要我同意") },
  { value: "open", label: t("本群成员直接可用") },
]);

/**
 * 房间设置里的「飞书群」：这个房间绑定了哪些群，各自推什么、群成员怎么用，可以解绑。
 * 没有任何飞书连接时整块不显示。改动立即保存（不跟着弹窗底部的「保存」）。
 */
export function RoomImGroups({
  base,
  token,
  roomId,
  onUpgrade,
}: {
  base: string;
  token: string;
  roomId: string;
  /** 「更新授权」：打开 IM 连接弹窗并定位到这个连接 */
  onUpgrade?: (connectionId: string) => void;
}) {
  const [data, setData] = useState<ImGroupsResponse>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const refresh = useCallback(() => {
    listImGroups(base, token, roomId).then(
      (result) => {
        setData({
          groups: Array.isArray(result?.groups) ? result.groups : [],
          feishu: Boolean(result?.feishu),
          needsRescan: Boolean(result?.needsRescan),
          ...(result?.rescanConnectionId ? { rescanConnectionId: result.rescanConnectionId } : {}),
        });
        setError(undefined);
      },
      (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)),
    );
  }, [base, token, roomId]);

  useEffect(() => refresh(), [refresh]);

  if (!data && !error) return null;
  if (data && !data.feishu && !data.groups.length) return null;
  const key = (group: ImGroup) => `${group.connectionId}:${group.chatId}`;

  async function patch(group: ImGroup, change: Parameters<typeof updateImGroup>[3]) {
    setBusy(key(group));
    try {
      const updated = await updateImGroup(base, token, group, change);
      setData((current) =>
        current
          ? {
              ...current,
              groups: current.groups.map((item) => (key(item) === key(group) ? updated : item)),
            }
          : current,
      );
      setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(undefined);
    }
  }

  async function unbind(group: ImGroup) {
    const ok = await confirmAction({
      title: t("解绑「{0}」？", { 0: group.name }),
      message: t("群里的消息不再进这个房间；房间和消息都保留。"),
      confirmLabel: t("解绑"),
      danger: true,
    });
    if (!ok) return;
    setBusy(key(group));
    try {
      await unbindImGroup(base, token, group);
      refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="room-field room-im-groups" aria-labelledby="room-im-groups-title">
      <span id="room-im-groups-title" className="room-im-groups-title">
        <FeishuLogo />
        {t("飞书群")}
      </span>
      {data?.groups.length ? (
        <ul className="room-im-group-list">
          {data.groups.map((group) => (
            <li key={key(group)}>
              <div className="room-im-group-head">
                <span>
                  <Tooltip content={group.name} overflowOnly>
                    <strong>{group.name}</strong>
                  </Tooltip>
                  <small>
                    {group.approvedMembers
                      ? t("{0} · 已允许 {1} 人", {
                          0: group.connectionLabel,
                          1: group.approvedMembers,
                        })
                      : group.connectionLabel}
                  </small>
                </span>
                <Button
                  size="sm"
                  tone="danger"
                  disabled={busy === key(group)}
                  onClick={() => void unbind(group)}
                >
                  {t("解绑")}
                </Button>
              </div>
              <div className="room-im-group-settings">
                <div className="room-im-group-field">
                  <span aria-hidden="true">{t("推送")}</span>
                  <Select
                    value={group.level}
                    options={LEVELS}
                    disabled={busy === key(group)}
                    aria-label={t("{0} 的推送", { 0: group.name })}
                    onChange={(level) => void patch(group, { level })}
                  />
                </div>
                <div className="room-im-group-field">
                  <span aria-hidden="true">{t("群成员")}</span>
                  <Select
                    value={group.memberPolicy}
                    options={POLICIES}
                    disabled={busy === key(group)}
                    aria-label={t("{0} 的群成员", { 0: group.name })}
                    onChange={(memberPolicy) => void patch(group, { memberPolicy })}
                  />
                </div>
                <label className="room-im-group-sync">
                  <Checkbox
                    checked={group.syncName}
                    disabled={busy === key(group)}
                    onChange={(event) => void patch(group, { syncName: event.target.checked })}
                  />
                  {t("房间名跟随群名")}
                </label>
                <Tooltip
                  content={t("没 @机器人 的消息也记进房间，只给人看、给 Agent 当上下文，不派活")}
                >
                  <label className="room-im-group-sync">
                    <Checkbox
                      checked={group.syncAll !== false}
                      disabled={busy === key(group)}
                      onChange={(event) => void patch(group, { syncAll: event.target.checked })}
                    />
                    {t("同步群里全部消息")}
                  </label>
                </Tooltip>
              </div>
              {group.syncAll !== false && group.allMessages === "needs_upgrade" && (
                <div className="room-im-groups-upgrade">
                  <small>
                    {t(
                      "现在只收 @机器人 的消息。要同步全部消息，先更新授权，再等企业管理员批准「获取群组中所有消息」。",
                    )}
                  </small>
                  {onUpgrade && (
                    <Button size="sm" onClick={() => onUpgrade(group.connectionId)}>
                      {t("更新授权")}
                    </Button>
                  )}
                </div>
              )}
              {group.syncAll !== false && group.allMessages === "awaiting_approval" && (
                <div className="room-im-groups-upgrade">
                  <small>
                    {t(
                      "已申请「获取群组中所有消息」，等企业管理员批准；批下来之前只收 @机器人 的消息。",
                    )}
                  </small>
                </div>
              )}
              {/* 全部消息那项还没好时先说那项（更新授权会一起补上这项）；好了再说群里其他机器人的消息 */}
              {group.syncAll !== false &&
                !group.allMessages &&
                group.botMessages === "needs_upgrade" && (
                  <div className="room-im-groups-upgrade">
                    <small>
                      {t(
                        "群里其他机器人（智能体）发的消息还看不到。要同步它们，先更新授权，再等企业管理员批准「获取群组中用户和机器人发送的消息」。",
                      )}
                    </small>
                    {onUpgrade && (
                      <Button size="sm" onClick={() => onUpgrade(group.connectionId)}>
                        {t("更新授权")}
                      </Button>
                    )}
                  </div>
                )}
              {group.syncAll !== false &&
                !group.allMessages &&
                group.botMessages === "awaiting_approval" && (
                  <div className="room-im-groups-upgrade">
                    <small>
                      {t(
                        "已申请「获取群组中用户和机器人发送的消息」，等企业管理员批准；批下来之前看不到群里其他机器人发的消息。",
                      )}
                    </small>
                  </div>
                )}
            </li>
          ))}
        </ul>
      ) : (
        <small>
          {/* 旧版扫码的机器人拉进群不会自动建房：不说「会自动建」，免得和下面的说明打架 */}
          {data?.needsRescan
            ? t("要把群接到这个房间，在群里 @机器人 发 /bind {0}。", { 0: roomId })
            : t(
                "把飞书机器人拉进群会自动建一个同名房间；要把群接到这个房间，在群里 @机器人 发 /bind {0}。",
                { 0: roomId },
              )}
        </small>
      )}
      {data?.needsRescan && (
        <div className="room-im-groups-upgrade">
          <small>
            {t(
              "机器人是旧版扫码连的，拉进群不会自动建房间；在群里 @机器人 一次、私聊里确认，照样能接进来。",
            )}
          </small>
          {onUpgrade && data.rescanConnectionId && (
            <Button size="sm" onClick={() => onUpgrade(data.rescanConnectionId!)}>
              {t("更新授权")}
            </Button>
          )}
        </div>
      )}
      {error && (
        <small className="room-field-warning" role="alert">
          {error}
        </small>
      )}
    </section>
  );
}
