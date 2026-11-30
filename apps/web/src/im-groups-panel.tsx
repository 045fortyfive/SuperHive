import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ImGroup,
  ImGroupLevel,
  ImGroupMemberPolicy,
  ImGroupsResponse,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { Button } from "./button";
import { Select } from "./select";
import { ConfirmPopover } from "./confirm-popover";
import { serverError } from "./server-text";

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
  patch: { level?: ImGroupLevel; memberPolicy?: ImGroupMemberPolicy; syncName?: boolean },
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
  { value: "room", label: t("房间里所有 Agent 回复") },
]);

const POLICIES: Array<{ value: ImGroupMemberPolicy; label: string }> = localized(() => [
  { value: "approve", label: t("第一次发言要我同意") },
  { value: "open", label: t("本群成员直接可用") },
]);

/** 侧栏房间行上的小标记：这个房间绑了飞书群 */
export function FeishuGroupGlyph({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path
        d="M5 7.5c3.2.4 6.1 2.1 8.3 4.6l1.4 1.6c1.2 1.3 3 1.8 4.6 1.2-1.4 2.6-4.6 3.8-7.4 2.6L5 14.4z"
        fill="currentColor"
      />
      <path d="M9 5h7.2c.9 1 1.5 2.2 1.8 3.5L14.5 10C13 8 11.1 6.3 9 5z" fill="currentColor" />
    </svg>
  );
}

/**
 * 房间设置里的「飞书群」：这个房间绑定了哪些群，各自推什么、群成员怎么用，可以解绑。
 * 没有任何飞书连接时整块不显示。改动立即保存（不跟着弹窗底部的「保存」）。
 */
export function RoomImGroups({
  base,
  token,
  roomId,
}: {
  base: string;
  token: string;
  roomId: string;
}) {
  const [data, setData] = useState<ImGroupsResponse>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const unbindRefs = useRef(new Map<string, HTMLButtonElement | null>());

  const refresh = useCallback(() => {
    listImGroups(base, token, roomId).then(
      (result) => {
        setData({
          groups: Array.isArray(result?.groups) ? result.groups : [],
          feishu: Boolean(result?.feishu),
          needsRescan: Boolean(result?.needsRescan),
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
    setBusy(key(group));
    try {
      await unbindImGroup(base, token, group);
      setConfirming(undefined);
      refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="room-field room-im-groups" aria-labelledby="room-im-groups-title">
      <span id="room-im-groups-title">{t("飞书群")}</span>
      {data?.groups.length ? (
        <ul className="room-im-group-list">
          {data.groups.map((group) => (
            <li key={key(group)}>
              <div className="room-im-group-head">
                <span>
                  <strong>{group.name}</strong>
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
                  ref={(node) => {
                    unbindRefs.current.set(key(group), node);
                  }}
                  disabled={busy === key(group)}
                  aria-haspopup="dialog"
                  aria-expanded={confirming === key(group)}
                  onClick={() => setConfirming(key(group))}
                >
                  {t("解绑")}
                </Button>
              </div>
              <div className="room-im-group-settings">
                <label>
                  <span>{t("推送")}</span>
                  <Select
                    value={group.level}
                    options={LEVELS}
                    disabled={busy === key(group)}
                    aria-label={t("{0} 的推送", { 0: group.name })}
                    onChange={(level) => void patch(group, { level })}
                  />
                </label>
                <label>
                  <span>{t("群成员")}</span>
                  <Select
                    value={group.memberPolicy}
                    options={POLICIES}
                    disabled={busy === key(group)}
                    aria-label={t("{0} 的群成员", { 0: group.name })}
                    onChange={(memberPolicy) => void patch(group, { memberPolicy })}
                  />
                </label>
                <label className="room-im-group-sync">
                  <input
                    type="checkbox"
                    checked={group.syncName}
                    disabled={busy === key(group)}
                    onChange={(event) => void patch(group, { syncName: event.target.checked })}
                  />
                  {t("房间名跟随群名")}
                </label>
              </div>
              {confirming === key(group) && (
                <ConfirmPopover
                  ariaLabel={t("解绑飞书群")}
                  title={t("解绑「{0}」？", { 0: group.name })}
                  message={t("群里 @机器人 的消息不再进这个房间；房间和消息都保留。")}
                  confirmLabel={t("解绑")}
                  cancelLabel={t("取消")}
                  danger
                  busy={busy === key(group)}
                  anchorRef={{ current: unbindRefs.current.get(key(group)) ?? null }}
                  onConfirm={() => void unbind(group)}
                  onCancel={() => setConfirming(undefined)}
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <small>
          {t(
            "把飞书机器人拉进群会自动建一个同名房间；要把群接到这个房间，在群里 @机器人 发 /bind {0}。",
            { 0: roomId },
          )}
        </small>
      )}
      {data?.needsRescan && (
        <small className="room-field-warning">
          {t("有飞书连接是旧版扫码的，拉进群不会自动建房间；在「IM 连接」里重新扫码即可。")}
        </small>
      )}
      {error && (
        <small className="room-field-warning" role="alert">
          {error}
        </small>
      )}
    </section>
  );
}
