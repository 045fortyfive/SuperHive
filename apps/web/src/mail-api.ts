import type {
  ConnectMailboxRequest,
  MailChannel,
  MailFlags,
  MailFlagsResponse,
  MailMarkResult,
  MailMessageView,
  MailUnreadResponse,
  Mailbox,
  MarkMailRequest,
  UpdateMailboxRequest,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { localizeServerPayload, serverError } from "./server-text";

/** 邮箱接口的错误：带 HTTP 状态和错误码，网页分得出「信已经不在了」和连不上 */
export class MailApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "MailApiError";
  }

  /** 这封信已经不在收件箱里了（删了、移走了），或收件箱重建过、id 对不上了 */
  get gone(): boolean {
    return this.code === "MAIL_MESSAGE_NOT_FOUND" || this.code === "MAIL_MESSAGE_MOVED";
  }
}

async function call<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { ...init, headers });
  const payload = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    throw new MailApiError(
      serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }),
      response.status,
      typeof payload.code === "string" ? payload.code : undefined,
    );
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

/* ---------- 看全文、已读 / 星标（只给房主） ---------- */

function messageUrl(base: string, mailboxId: string, id: string): string {
  return `${base}/api/mail/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(id)}`;
}

function validityQuery(validity: string | undefined, prefix: "?" | "&" = "?"): string {
  return validity ? `${prefix}validity=${encodeURIComponent(validity)}` : "";
}

/** 整封邮件：服务端用只读连接取，不会因此标成已读 */
export function fetchMailMessage(
  base: string,
  token: string,
  mailboxId: string,
  id: string,
  validity?: string,
): Promise<MailMessageView> {
  return call(`${messageUrl(base, mailboxId, id)}${validityQuery(validity)}`, token);
}

/** 几封邮件现在的已读、星标；null 是已经不在收件箱里了 */
export function fetchMailFlags(
  base: string,
  token: string,
  mailboxId: string,
  ids: string[],
  validity?: string,
): Promise<MailFlagsResponse> {
  return call(
    `${base}/api/mail/${encodeURIComponent(mailboxId)}/flags?ids=${ids.map(encodeURIComponent).join(",")}${validityQuery(validity, "&")}`,
    token,
  );
}

/** 标已读 / 未读、加 / 取消星标：写回邮箱服务器，返回改完后服务器上的样子 */
export function setMailFlags(
  base: string,
  token: string,
  mailboxId: string,
  id: string,
  patch: Partial<MailFlags> & { validity?: string },
): Promise<MailFlags> {
  return call(`${messageUrl(base, mailboxId, id)}/flags`, token, {
    method: "POST",
    body: JSON.stringify(patch),
  });
}

/* ---------- 整个收件箱标为已读、撤销（只给房主） ---------- */

/** 收件箱现在有几封未读（服务端只读打开，不改标记），带上这台 Server 记得的上一次改的已读 */
export function fetchMailUnread(
  base: string,
  token: string,
  mailboxId: string,
): Promise<MailUnreadResponse> {
  return call(`${base}/api/mail/${encodeURIComponent(mailboxId)}/unread`, token);
}

/** 「全部标为已读」或「撤销」：写回邮箱服务器；中途断了照样返回，带 error 和已经改好的封数 */
export function markMailbox(
  base: string,
  token: string,
  mailboxId: string,
  request: MarkMailRequest,
): Promise<MailMarkResult> {
  return call(`${base}/api/mail/${encodeURIComponent(mailboxId)}/mark`, token, {
    method: "POST",
    body: JSON.stringify(request),
  });
}

/**
 * 某个邮箱的已读被整批改了（这台或别的设备上点了「全部标为已读」、撤销，Agent 用 hive_mail_mark 改了）：
 * use-room-connection 收到服务端的 mail.flags.changed 时调（网页自己点的也靠这个事件，不另外调，免得同一页数好几次）。
 * 房间里的邮件卡片重新查已读，开着的「连接器」重新数未读
 */
const mailFlagsListeners = new Set<(mailbox: string) => void>();

export function emitMailFlagsChanged(mailbox: string): void {
  for (const listener of mailFlagsListeners) listener(mailbox);
}

export function onMailFlagsChanged(listener: (mailbox: string) => void): () => void {
  mailFlagsListeners.add(listener);
  return () => {
    mailFlagsListeners.delete(listener);
  };
}

/** 下载附件：带着登录凭证取回来，再用本地地址存盘（服务端一律按下载返回，不在网页里打开） */
export async function downloadMailAttachment(
  base: string,
  token: string,
  mailboxId: string,
  id: string,
  attachment: { index: number; name: string },
  validity?: string,
): Promise<void> {
  const response = await fetch(
    `${messageUrl(base, mailboxId, id)}/attachments/${attachment.index}${validityQuery(validity)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { code?: string };
    throw new MailApiError(
      serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }),
      response.status,
      typeof payload.code === "string" ? payload.code : undefined,
    );
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = attachment.name;
  link.rel = "noopener";
  link.click();
  // 给浏览器一点时间开始存盘再收回
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
