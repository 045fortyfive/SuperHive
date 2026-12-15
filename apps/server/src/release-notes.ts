import { releaseApiUrl, summarizeNotes } from "@superhive/protocol";
import type { FetchFn } from "./proxy-fetch.js";

/** 拿到以后多久内不再去问：发版后改过说明，6 小时内跟上 */
const FRESH_MS = 6 * 60 * 60_000;
/** 没拿到（断网、被 GitHub 限流、还没有这个 Release）多久后再试：不每次请求都去撞 */
const RETRY_MS = 10 * 60_000;
const TIMEOUT_MS = 5_000;
/** 最多记几个版本（Hive 现在的、npm 上最新的、桌面端的，够用） */
const MAX_CACHED = 8;

/**
 * 某个版本的发布说明摘要，从 GitHub Release 拿（按底栏「网络代理」走），解析和桌面端更新弹窗是同一份
 * （@superhive/protocol 的 summarizeNotes）。更新后「已更新到 x」卡片要的是现在这一版的，网页版更新弹窗要的是
 * npm 上最新版的，都从这里取。拿不到时返回 null，不报错：卡片只写版本号和「看完整说明」。
 */
export class ReleaseNotes {
  /** ok=这次拿到了；没拿到时 notes 是之前拿到过的（或 null），过 RETRY_MS 再试 */
  private readonly cache = new Map<string, { notes: string[] | null; at: number; ok: boolean }>();
  private readonly pending = new Map<string, Promise<string[] | null>>();
  private readonly now: () => number;

  constructor(private readonly deps: { fetch: FetchFn; now?: () => number }) {
    this.now = deps.now ?? Date.now;
  }

  get(version: string): Promise<string[] | null> {
    const cached = this.cache.get(version);
    if (cached && this.now() - cached.at < (cached.ok ? FRESH_MS : RETRY_MS))
      return Promise.resolve(cached.notes);
    let request = this.pending.get(version);
    if (!request) {
      request = this.fetchNotes(version)
        .then((notes) => {
          // 网络一时出错时，之前拿到过的照旧用
          const value = notes ?? cached?.notes ?? null;
          this.cache.delete(version);
          this.cache.set(version, { notes: value, at: this.now(), ok: notes !== null });
          while (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
          return value;
        })
        .finally(() => this.pending.delete(version));
      this.pending.set(version, request);
    }
    return request;
  }

  private async fetchNotes(version: string): Promise<string[] | null> {
    try {
      const response = await this.deps.fetch(releaseApiUrl(version), {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: "application/vnd.github+json", "user-agent": "SuperHive" },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const release = (await response.json()) as { body?: unknown; draft?: unknown };
      if (release.draft === true) return null;
      return summarizeNotes(release.body);
    } catch {
      return null;
    }
  }
}
