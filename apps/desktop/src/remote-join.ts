/**
 * 桌面端「加入别人的房间」：查邀请、换邀请这些都在 remote-join-core.ts（和本机 Hive 那边的副本逐字相同）；
 * 这里只放桌面端自己的那一块——对方页面把访客身份存在自己的 localStorage 里（superhive.guest-token，
 * 见 apps/web/src/access-api.ts），在 REMOTE_PARTITION 的那个 origin 下。主进程没法直接读写别人页面的
 * localStorage，由 main.ts 在一个不显示、不挂在任何窗口上的页面里打开对方的一个 JSON 接口（不跑对方的网页脚本），
 * 在隔离的脚本环境里读写；core 只拿到读写的结果（RemoteStorage）。
 *
 * 不碰 Electron：脚本文本和读回来的核对放在这里，方便单测。
 */
export * from "./remote-join-core.js";

/** 读写对方存储时打开的那一页：对方的一个 JSON 接口，不是网页，不跑对方的脚本 */
export function storagePageUrl(origin: string): string {
  return `${origin}/api/access`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 一个值最长多少（字符）：令牌、名字都远没这么长，再长的当没有 */
const STORED_VALUE_MAX = 4_096;

/**
 * 在对方那一页的隔离脚本环境里读这几个键：页面不在这个 origin 上（跳走了、被 CSP sandbox 成了不透明来源）
 * 时回 null。键和 origin 都经 JSON.stringify 写进脚本，不拼接原文
 */
export function readStorageScript(origin: string, keys: readonly string[]): string {
  return `(() => {
  if (location.origin !== ${JSON.stringify(origin)}) return null;
  const out = {};
  for (const key of ${JSON.stringify(keys)}) {
    const value = localStorage.getItem(key);
    if (typeof value === "string") out[key] = value;
  }
  return out;
})()`;
}

/** 值是 null 的键删掉 */
export function writeStorageScript(origin: string, entries: Record<string, string | null>): string {
  return `(() => {
  if (location.origin !== ${JSON.stringify(origin)}) return false;
  for (const [key, value] of Object.entries(${JSON.stringify(entries)})) {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  }
  return true;
})()`;
}

/** 读回来的东西再核一遍：只要请求的键、字符串、不太长 */
export function parseStoredValues(
  value: unknown,
  keys: readonly string[],
): Record<string, string> | undefined {
  const data = record(value);
  if (!data) return undefined;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const item = data[key];
    if (typeof item === "string" && item.length <= STORED_VALUE_MAX) out[key] = item;
  }
  return out;
}
