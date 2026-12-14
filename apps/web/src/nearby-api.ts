/**
 * 附近的 SuperHive（docs/research/lan-nearby.md）：网页这边的接口和事件。
 * 接口只给房主（总令牌或房主设备令牌，房主的别的设备也能用），老版本 Server 没有这些接口，回 404 时整块不显示。
 * Server 推来的 nearby.* 事件经这里转给邀请面板、设置页和收到邀请的卡片，不用一层层往下传。
 */
import type {
  ApproveNearbyKnockRequest,
  Invite,
  NearbyKnock,
  NearbyOffer,
  NearbyOutgoingKnock,
  NearbyPeer,
  NearbyResponse,
  NearbyState,
  NearbyStateResponse,
  SendNearbyKnockRequest,
  SendNearbyOfferRequest,
  ServerEvent,
  UpdateNearbySettingsRequest,
} from "@superhive/protocol";
import { localizeServerPayload, serverError } from "./server-text";
import { t } from "./i18n";

export class NearbyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

/** 老版本 Server、沙箱预览、HIVE_NEARBY=0：没有这块功能 */
export function nearbyUnavailable(error: unknown): boolean {
  return (
    error instanceof NearbyApiError &&
    error.status === 404 &&
    (error.code === "NEARBY_DISABLED" || error.code === undefined)
  );
}

async function call<T>(base: string, token: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
  });
  const payload = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    throw new NearbyApiError(
      serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }),
      response.status,
      typeof payload.code === "string" ? payload.code : undefined,
    );
  }
  return localizeServerPayload(payload) as T;
}

/**
 * 只取这台的设置，不找附近的人（设置页用：打开设置页不能就开 mDNS，Mac 上会弹本地网络权限）
 */
export function fetchNearbyState(base: string, token: string): Promise<NearbyStateResponse> {
  return call<NearbyStateResponse>(base, token, "/api/nearby");
}

/** 看附近的人：调一次 Server 就开始（或接着）找，最后一次调用后约 2 分钟停。只有邀请面板调 */
/** open：面板刚打开，让 Server 扫一遍本网段；面板开着时每 45 秒的保活不带，不重扫 */
export function fetchNearby(
  base: string,
  token: string,
  { open = false }: { open?: boolean } = {},
): Promise<NearbyResponse> {
  return call<NearbyResponse>(base, token, open ? "/api/nearby/peers?open=1" : "/api/nearby/peers");
}

/** 按地址加一台（组播被挡、网段太大扫不完时）：问到了返回那一台，名单也经 nearby.peers 推过来 */
export async function addNearbyPeer(
  base: string,
  token: string,
  address: string,
): Promise<NearbyPeer> {
  const result = await call<{ peer: NearbyPeer }>(base, token, "/api/nearby/peers", {
    method: "POST",
    body: JSON.stringify({ address }),
  });
  return result.peer;
}

/** 「再扫一遍」本网段：扫的进度经 nearby.state 推过来 */
/** 再扫一遍：返回 Server 是不是在扫（只听本机地址、关掉了时不扫） */
export async function scanNearby(base: string, token: string): Promise<boolean> {
  const result = await call<{ scanning?: boolean }>(base, token, "/api/nearby/scan", {
    method: "POST",
    body: "{}",
  });
  return result.scanning !== false;
}

/**
 * 「扫更多网段」：在后台挨个问本机所在的整个 /16。正在扫时再点只回现在的状态；刚扫过（10 分钟内）报错。
 * 返回 Server 现在的设置（wideScan 里是进度），之后的进度经 nearby.state 推过来
 */
export async function startWideScan(base: string, token: string): Promise<NearbyState> {
  const result = await call<{ state: NearbyState }>(base, token, "/api/nearby/wide-scan", {
    method: "POST",
    body: "{}",
  });
  return result.state;
}

/** 停下「扫更多网段」：扫到一半的也算扫过，10 分钟内不能再开 */
export async function stopWideScan(base: string, token: string): Promise<NearbyState> {
  const result = await call<{ state: NearbyState }>(base, token, "/api/nearby/wide-scan", {
    method: "DELETE",
  });
  return result.state;
}

export async function updateNearbySettings(
  base: string,
  token: string,
  patch: UpdateNearbySettingsRequest,
): Promise<NearbyState> {
  const result = await call<{ state: NearbyState }>(base, token, "/api/nearby/settings", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  return result.state;
}

export async function sendNearbyOffer(
  base: string,
  token: string,
  peerId: string,
  request: SendNearbyOfferRequest,
): Promise<Invite> {
  const result = await call<{ invite: Invite }>(
    base,
    token,
    `/api/nearby/peers/${encodeURIComponent(peerId)}/invite`,
    { method: "POST", body: JSON.stringify(request) },
  );
  return result.invite;
}

/** 收到的邀请和申请（老版本 Server 没有申请，给空的） */
export async function fetchNearbyIncoming(
  base: string,
  token: string,
): Promise<{ offers: NearbyOffer[]; knocks: NearbyKnock[] }> {
  const result = await call<{ offers?: NearbyOffer[]; knocks?: NearbyKnock[] }>(
    base,
    token,
    "/api/nearby/incoming",
  );
  return {
    offers: Array.isArray(result.offers) ? result.offers : [],
    knocks: Array.isArray(result.knocks) ? result.knocks : [],
  };
}

export async function resolveNearbyOffer(
  base: string,
  token: string,
  id: string,
  action: "accept" | "dismiss" | "block",
): Promise<void> {
  await call(base, token, `/api/nearby/incoming/${encodeURIComponent(id)}`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

/* ---------- 申请加入 ---------- */

/** 替页面向附近的那台申请加入：返回配对码，之后的结果经 nearby.outgoing 推过来 */
export async function sendNearbyKnock(
  base: string,
  token: string,
  peerId: string,
  request: SendNearbyKnockRequest,
): Promise<NearbyOutgoingKnock> {
  const result = await call<{ knock: NearbyOutgoingKnock }>(
    base,
    token,
    `/api/nearby/peers/${encodeURIComponent(peerId)}/knock`,
    { method: "POST", body: JSON.stringify(request) },
  );
  return result.knock;
}

export async function fetchNearbyOutgoing(
  base: string,
  token: string,
): Promise<NearbyOutgoingKnock[]> {
  const result = await call<{ knocks?: NearbyOutgoingKnock[] }>(
    base,
    token,
    "/api/nearby/outgoing",
  );
  return Array.isArray(result.knocks) ? result.knocks : [];
}

/** 撤回还在等的申请，或者关掉已经有结果的那条 */
export async function dismissNearbyOutgoing(base: string, token: string, id: string) {
  await call(base, token, `/api/nearby/outgoing/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function approveNearbyKnock(
  base: string,
  token: string,
  id: string,
  request: ApproveNearbyKnockRequest,
): Promise<void> {
  await call(base, token, `/api/nearby/knocks/${encodeURIComponent(id)}/approve`, {
    method: "POST",
    body: JSON.stringify(request),
  });
}

export async function rejectNearbyKnock(
  base: string,
  token: string,
  id: string,
  block: boolean,
): Promise<void> {
  await call(base, token, `/api/nearby/knocks/${encodeURIComponent(id)}/reject`, {
    method: "POST",
    body: JSON.stringify(block ? { block: true } : {}),
  });
}

/** 配对码分成两段念：438 271 */
export function formatKnockCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/* ---------- Server 推来的事件 ---------- */

export type NearbyEvent = Extract<
  ServerEvent,
  | { type: "nearby.peers" }
  | { type: "nearby.offers" }
  | { type: "nearby.knocks" }
  | { type: "nearby.outgoing" }
  | { type: "nearby.state" }
>;

const listeners = new Set<(event: NearbyEvent) => void>();

const NEARBY_EVENTS = new Set([
  "nearby.peers",
  "nearby.offers",
  "nearby.knocks",
  "nearby.outgoing",
  "nearby.state",
]);

export function isNearbyEvent(event: { type: string }): event is NearbyEvent {
  return NEARBY_EVENTS.has(event.type);
}

/** use-room-connection 收到 nearby.* 时调 */
export function emitNearbyEvent(event: NearbyEvent): void {
  for (const listener of listeners) listener(event);
}

export function onNearbyEvent(listener: (event: NearbyEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 名单里给人看的第二行：IP 和 Hive ID 的前 4 位（名字能冒充，这两样不好冒充） */
export function peerDetail(peer: Pick<NearbyPeer, "address" | "id">): string {
  return `${peer.address} · ${peer.id.slice(0, 4)}`;
}
