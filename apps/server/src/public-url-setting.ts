import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizePublicUrl, type PublicUrlLock, type PublicUrlState } from "@superhive/protocol";

/**
 * 「对外访问地址」从哪来（含义同 HIVE_PUBLIC_URL，见 protocol 的 public-url.ts）：
 * 1. 启动参数（HIVE_PUBLIC_URL / --public-url）：以它为准，网页上只读
 * 2. 桌面端起的 Server（HIVE_PUBLIC_URL_MANAGED=1）：桌面端用自己那份设置、经 HIVE_PUBLIC_URL 传进来，
 *    这里不读也不写数据目录里的文件（npm 版和桌面端共用 ~/.superhive，免得两边各有一个值）
 * 3. 设置 → 设备里填的：存在数据目录的 public-url.json，存好马上生效
 * 都没有时 current() 是 undefined，链接按网卡和浏览器地址推算（见 app.ts 的 requestPublicUrl）。
 */
export class PublicUrlSetting {
  private saved: string | undefined;
  private readonly launch: string | undefined;

  constructor(
    private readonly options: {
      /** 存在哪；不给（内存数据库、测试）就只记在内存里 */
      file?: string | undefined;
      /** 启动参数给的地址 */
      launch?: string | undefined;
      /** 由启动它的程序（桌面端）管 */
      managed?: boolean;
    } = {},
  ) {
    this.launch = options.launch ? options.launch.trim().replace(/\/+$/, "") : undefined;
    this.saved = options.file && !options.managed ? loadPublicUrl(options.file) : undefined;
  }

  /** 网页上改不了的原因 */
  private locked(): PublicUrlLock | undefined {
    if (this.options.managed) return "host";
    if (this.launch) return "launch";
    return undefined;
  }

  /** 现在生效的对外地址 */
  current(): string | undefined {
    return this.launch ?? this.saved;
  }

  state(): PublicUrlState {
    const url = this.current();
    const locked = this.locked();
    return { ...(url ? { url } : {}), ...(locked ? { locked } : {}) };
  }

  /** 改（空字符串是清掉）。改不了、格式不对、存不下来都抛 PublicUrlError，原来的值不变 */
  set(input: string): PublicUrlState {
    const locked = this.locked();
    if (locked) throw new PublicUrlError(locked);
    const normalized = normalizePublicUrl(input);
    if (!normalized) throw new PublicUrlError("invalid");
    if (normalized.url !== this.saved && this.options.file) {
      try {
        savePublicUrl(this.options.file, normalized.url);
      } catch (error) {
        throw new PublicUrlError(
          "saveFailed",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    this.saved = normalized.url;
    return this.state();
  }
}

/**
 * 交给 buildApp 的三项，index.ts 和测试共用一种接法：生效的对外地址（设置里的优先，没有时按网卡推算）、
 * 现在是不是推算的（推算的才改用浏览器当前访问的地址，见 app.ts 的 requestPublicUrl）、设置本身。
 * 都是每次用到现取，房主在设置里改了，下一次生成链接就是新地址
 */
export function publicUrlOptions(setting: PublicUrlSetting, detected: () => string) {
  return {
    publicUrl: () => setting.current() ?? detected(),
    publicUrlDetected: () => !setting.current(),
    publicUrlSetting: setting,
  };
}

export class PublicUrlError extends Error {
  constructor(
    readonly reason: "invalid" | "launch" | "host" | "saveFailed",
    readonly detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

/** 存下来的地址；没存过、文件坏了、存的不对都是 undefined（照没设过处理） */
export function loadPublicUrl(file: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown };
    return typeof value?.url === "string" ? normalizePublicUrl(value.url)?.url : undefined;
  } catch {
    return undefined;
  }
}

/** 先写临时文件再改名：写到一半断电不会留下半个文件 */
function savePublicUrl(file: string, url: string | undefined): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(url ? { url } : {})}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}
