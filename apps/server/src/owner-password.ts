import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * 房主密码：云服务器上没有「本机浏览器」，房主从任何地址打开网页，输密码换一个房主设备会话。
 * - 只存 scrypt 加盐哈希（N=2^15, r=8, p=3，OWASP 推荐档之一），明文不落盘、不进日志；
 * - 还没设密码时，每次启动生成一个一次性设置令牌（像 Jupyter 的 token），终端打印带它的链接；
 *   用它设好密码后立即作废，之后只能在设置里或 hive owner password 改；
 * - 校验失败按来源地址退避，另有全局上限和并发上限：防在线猜密码，也防用 scrypt 把内存打满。
 * 没设密码时一切照旧：只有本机、扫码、飞书能以房主身份进入。
 */

export const OWNER_PASSWORD_MIN = 8;
export const OWNER_PASSWORD_MAX = 256;

const HASH_KEY = "ownerPasswordHash";
const UPDATED_KEY = "ownerPasswordUpdatedAt";
const KEY_LENGTH = 32;
const DEFAULT_PARAMS = { N: 2 ** 15, r: 8, p: 3 };

export type SettingsStore = {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  deleteSetting(key: string): void;
};

function derive(password: string, salt: Buffer, params: typeof DEFAULT_PARAMS): Promise<Buffer> {
  const options: ScryptOptions = {
    ...params,
    // 128 * N * r 字节，再留些余量
    maxmem: 256 * params.N * params.r,
  };
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, options, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
}

export async function hashOwnerPassword(
  password: string,
  params = DEFAULT_PARAMS,
): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyOwnerPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, expected] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !expected) return false;
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  if (!Object.values(params).every((value) => Number.isSafeInteger(value) && value > 0))
    return false;
  const want = Buffer.from(expected, "base64");
  const got = await derive(password, Buffer.from(salt, "base64"), params);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** 密码不合格时的原因；合格时 undefined */
export function ownerPasswordProblem(password: unknown): "short" | "long" | "invalid" | undefined {
  if (typeof password !== "string") return "invalid";
  if ([...password].length < OWNER_PASSWORD_MIN) return "short";
  if (password.length > OWNER_PASSWORD_MAX) return "long";
  return undefined;
}

/* ---------- 失败退避 ---------- */

/** 同一来源连续失败这么多次以后开始退避 */
const FREE_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;
/** 失败记录保留多久：这么久没再失败就清零 */
const FAILURE_MEMORY_MS = 60 * 60_000;
/** 所有来源加起来：10 分钟内最多失败这么多次（换 IP 猜也有上限） */
const GLOBAL_WINDOW_MS = 10 * 60_000;
const GLOBAL_LIMIT = 50;
/** 同时最多算几个哈希：每个约 32MB 内存 */
const MAX_CONCURRENT = 4;

export type PasswordCheck =
  | { ok: true }
  | { ok: false; reason: "wrong" | "unset" }
  | { ok: false; reason: "limited"; retryAfterMs: number };

export class OwnerPassword {
  private setupToken: string | undefined;
  private readonly failures = new Map<string, { count: number; last: number }>();
  private globalFailures: number[] = [];
  private inFlight = 0;
  private readonly now: () => number;

  constructor(
    private readonly store: SettingsStore,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
    if (!this.isSet()) this.setupToken = randomBytes(24).toString("base64url");
  }

  isSet(): boolean {
    return Boolean(this.store.getSetting(HASH_KEY));
  }

  updatedAt(): string | undefined {
    return this.isSet() ? this.store.getSetting(UPDATED_KEY) : undefined;
  }

  /** 还没设密码时的一次性设置令牌；设过以后为 undefined */
  setupTokenValue(): string | undefined {
    return this.isSet() ? undefined : this.setupToken;
  }

  setupTokenValid(token: unknown): boolean {
    const current = this.setupTokenValue();
    if (!current || typeof token !== "string") return false;
    const want = Buffer.from(current);
    const got = Buffer.from(token);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  async set(password: string): Promise<void> {
    const hashed = await hashOwnerPassword(password);
    this.store.setSetting(HASH_KEY, hashed);
    this.store.setSetting(UPDATED_KEY, new Date(this.now()).toISOString());
    this.setupToken = undefined;
  }

  /** 用设置令牌设第一个密码：令牌只能用一次，两个请求同时到也只有一个成功 */
  async setWithSetupToken(token: unknown, password: string): Promise<boolean> {
    if (!this.setupTokenValid(token)) return false;
    this.setupToken = undefined;
    try {
      await this.set(password);
      return true;
    } catch (error) {
      this.setupToken = token as string;
      throw error;
    }
  }

  /** 去掉密码：回到只有本机、扫码、飞书能进的状态，并生成新的设置令牌 */
  clear(): void {
    this.store.deleteSetting(HASH_KEY);
    this.store.deleteSetting(UPDATED_KEY);
    this.setupToken = randomBytes(24).toString("base64url");
  }

  /** 环境变量预置：和已存的不同时才重算，避免每次启动都改「更新时间」 */
  async ensure(password: string): Promise<boolean> {
    const stored = this.store.getSetting(HASH_KEY);
    if (stored && (await verifyOwnerPassword(password, stored).catch(() => false))) return false;
    await this.set(password);
    return true;
  }

  private retryAfter(source: string): number {
    const now = this.now();
    this.globalFailures = this.globalFailures.filter((at) => now - at < GLOBAL_WINDOW_MS);
    if (this.globalFailures.length >= GLOBAL_LIMIT) {
      return GLOBAL_WINDOW_MS - (now - this.globalFailures[0]!);
    }
    const entry = this.failures.get(source);
    if (!entry) return 0;
    if (now - entry.last > FAILURE_MEMORY_MS) {
      this.failures.delete(source);
      return 0;
    }
    if (entry.count < FREE_ATTEMPTS) return 0;
    const wait = Math.min(BACKOFF_BASE_MS * 2 ** (entry.count - FREE_ATTEMPTS), BACKOFF_MAX_MS);
    return Math.max(0, entry.last + wait - now);
  }

  private fail(source: string): void {
    const now = this.now();
    const entry = this.failures.get(source);
    this.failures.set(source, { count: (entry?.count ?? 0) + 1, last: now });
    this.globalFailures.push(now);
    // 别让来源表无限长：清掉很久没失败的
    if (this.failures.size > 1_000) {
      for (const [key, value] of this.failures)
        if (now - value.last > FAILURE_MEMORY_MS) this.failures.delete(key);
    }
  }

  /** 校验密码（登录、用密码批准、改密码时核对旧密码共用同一套退避）；source 是来源地址 */
  async check(password: unknown, source: string): Promise<PasswordCheck> {
    const stored = this.store.getSetting(HASH_KEY);
    if (!stored) return { ok: false, reason: "unset" };
    const wait = this.retryAfter(source);
    if (wait > 0) return { ok: false, reason: "limited", retryAfterMs: wait };
    if (this.inFlight >= MAX_CONCURRENT)
      return { ok: false, reason: "limited", retryAfterMs: 1_000 };
    if (typeof password !== "string" || !password || password.length > OWNER_PASSWORD_MAX) {
      this.fail(source);
      return { ok: false, reason: "wrong" };
    }
    this.inFlight += 1;
    try {
      if (await verifyOwnerPassword(password, stored)) {
        this.failures.delete(source);
        return { ok: true };
      }
    } finally {
      this.inFlight -= 1;
    }
    this.fail(source);
    return { ok: false, reason: "wrong" };
  }
}
