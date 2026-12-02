import type {
  ConnectMailboxRequest,
  MailChannel,
  Mailbox,
  UpdateMailboxRequest,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { localizeServerPayload, serverError } from "./server-text";

async function call<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { ...init, headers });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }));
  }
  return localizeServerPayload(payload);
}

export const MAIL_LABELS: Record<MailChannel, string> = localized(() => ({
  qqmail: t("QQ 邮箱"),
  neteasemail: t("网易邮箱"),
  gmail: "Gmail",
}));

export function fetchMailboxes(
  base: string,
  token: string,
): Promise<{ enabled: boolean; mailboxes: Mailbox[] }> {
  return call(`${base}/api/mail`, token);
}

/** 在这个房间接一个邮箱：服务端先登录收信、发信，成功才返回 */
export function connectMailbox(
  base: string,
  token: string,
  roomId: string,
  input: ConnectMailboxRequest,
): Promise<Mailbox> {
  return call(`${base}/api/rooms/${encodeURIComponent(roomId)}/mail`, token, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateMailbox(
  base: string,
  token: string,
  id: string,
  patch: UpdateMailboxRequest,
): Promise<Mailbox> {
  return call(`${base}/api/mail/${id}`, token, { method: "POST", body: JSON.stringify(patch) });
}

export function reconnectMailbox(base: string, token: string, id: string): Promise<Mailbox> {
  return call(`${base}/api/mail/${id}/reconnect`, token, { method: "POST" });
}

export function removeMailbox(base: string, token: string, id: string): Promise<unknown> {
  return call(`${base}/api/mail/${id}`, token, { method: "DELETE" });
}
