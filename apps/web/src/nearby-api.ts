/**
 * 附近的 SuperHive（docs/research/lan-nearby.md）：网页这边的接口和事件。
 * 接口只给房主（总令牌或房主设备令牌，房主的别的设备也能用），老版本 Server 没有这些接口，回 404 时整块不显示。
 * Server 推来的 nearby.* 事件经这里转给邀请面板、设置页和收到邀请的卡片，不用一层层往下传。
 */
import type {
  Invite,
  NearbyOffer,
  NearbyPeer,
  NearbyResponse,
  NearbyState,
  NearbyStateResponse,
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
export function fetchNearby(base: string, token: string): Promise<NearbyResponse> {
  return call<NearbyResponse>(base, token, "/api/nearby/peers");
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

export async function fetchNearbyOffers(base: string, token: string): Promise<NearbyOffer[]> {
  const result = await call<{ offers: NearbyOffer[] }>(base, token, "/api/nearby/incoming");
  return result.offers;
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

/* ---------- Server 推来的事件 ---------- */

export type NearbyEvent = Extract<
  ServerEvent,
  { type: "nearby.peers" } | { type: "nearby.offers" } | { type: "nearby.state" }
>;

const listeners = new Set<(event: NearbyEvent) => void>();

export function isNearbyEvent(event: { type: string }): event is NearbyEvent {
  return (
    event.type === "nearby.peers" || event.type === "nearby.offers" || event.type === "nearby.state"
  );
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
