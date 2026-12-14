import {
  accessResponseSchema,
  metaResponseSchema,
  remoteSourceSchema,
  type MetaResponse,
  type RemoteSource,
} from "@superhive/protocol";
import type { GuestAccess } from "./access-gate";
import { t } from "./i18n";
import { serverError } from "./server-text";

/**
 * 用本机界面画别人的房间时，这台对方的「来源」：本机 Hive 回的 RemoteSource（对方地址、你在那边的名字、档位、能力），
 * 经本机转接的对方 /api/meta（地址已换成本机的 /remote/编号）和 /api/access（你在那边的访客权限）。
 * 三样都经本机 Hive 的 /remote/编号/…，带本机房主凭据，见 docs/research/remote-rooms-native-ui.md「块 E」
 */
export type RemoteRoomSource = {
  remote: RemoteSource;
  meta: MetaResponse;
  /** 你在那边的访客权限（照它画按钮），令牌留在本机 Hive，这里是空串 */
  guest: GuestAccess;
};

/** 打开失败的原因：code 是本机 Hive 回的 REMOTE_…（连不上、身份结束、编号不对……），拿不到时是 HTTP_状态码 */
export class RemoteSourceError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RemoteSourceError";
  }
}

/** 这台对方经本机转接的地址前缀：接口、实时连接、附件都在它下面 */
export function remoteRoomBase(localBase: string, key: string): string {
  return `${localBase.replace(/\/$/, "")}/remote/${key}`;
}

/** RoomSource.id：房间缓存、右侧栏标签页按它分开记 */
export function remoteSourceId(key: string): string {
  return `remote:${key}`;
}

/** 身份已经结束：不再自动重试，给「重新加入」「忘掉这个服务器」 */
export function remoteEnded(error: unknown): boolean {
  return (
    error instanceof RemoteSourceError &&
    (error.code === "REMOTE_ENDED" || error.code === "REMOTE_UNKNOWN" || error.status === 410)
  );
}

async function get(url: string, token: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    ...(signal ? { signal } : {}),
  });
  const payload = (await response.json().catch(() => undefined)) as unknown;
  if (!response.ok) {
    const code =
      typeof payload === "object" && payload !== null && "code" in payload
        ? String((payload as { code: unknown }).code)
        : `HTTP_${response.status}`;
    throw new RemoteSourceError(
      serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }),
      code,
      response.status,
    );
  }
  return payload;
}

function invalid(): RemoteSourceError {
  return new RemoteSourceError(t("对方回的不像 SuperHive"), "REMOTE_BAD_RESPONSE", 502);
}

/** 同一台的三样在页面里记住（按本机地址、凭据、编号），换房间、切回来都不再问；出错的不记 */
const loaded = new Map<string, Promise<RemoteRoomSource>>();

/** 测试用：清掉记住的来源 */
export function forgetRemoteSources() {
  loaded.clear();
}

/**
 * 拿到这台对方的来源。source、meta、access 三个请求一起发（本机 Hive 每台每秒限 10 个，三个不会排队）；
 * refresh 为 true 时不用记住的（「重试」）
 */
export function loadRemoteSource(
  localBase: string,
  token: string,
  key: string,
  options: { refresh?: boolean } = {},
): Promise<RemoteRoomSource> {
  const cacheKey = `${localBase}\n${token}\n${key}`;
  const known = options.refresh ? undefined : loaded.get(cacheKey);
  if (known) return known;
  const base = remoteRoomBase(localBase, key);
  const pending = Promise.all([
    get(`${base}/source`, token),
    get(`${base}/api/meta`, token),
    get(`${base}/api/access`, token),
  ]).then(([sourcePayload, metaPayload, accessPayload]) => {
    const remote = remoteSourceSchema.safeParse(sourcePayload);
    const meta = metaResponseSchema.safeParse(metaPayload);
    const access = accessResponseSchema.safeParse(accessPayload);
    if (!remote.success || !meta.success || !access.success) throw invalid();
    if (remote.data.key !== key) throw invalid();
    if (access.data.role !== "guest")
      throw new RemoteSourceError(
        t("你在 {0} 的访客身份已经结束", { 0: remote.data.hiveName ?? remote.data.origin }),
        "REMOTE_ENDED",
        410,
      );
    return {
      remote: remote.data,
      // 实时连接走 `${base}/ws`：本机 Hive 已把 wsUrl 换成本机的 /remote/编号/ws，这里再按 base 定一次，
      // 不会因为对方报的地址连到本机自己的 /ws
      meta: { ...meta.data, wsUrl: `${base.replace(/^http/, "ws")}/ws` },
      guest: { ...access.data, token: "" },
    };
  });
  loaded.set(cacheKey, pending);
  pending.catch(() => {
    if (loaded.get(cacheKey) === pending) loaded.delete(cacheKey);
  });
  return pending;
}

/** 悬停标签上的期限：永久 / 到什么时候 */
export function remoteExpiryText(expiresAt: string | null | undefined): string | undefined {
  if (expiresAt === undefined) return undefined;
  if (expiresAt === null) return t("永久");
  const at = new Date(expiresAt);
  return Number.isNaN(at.getTime()) ? undefined : at.toLocaleString();
}
