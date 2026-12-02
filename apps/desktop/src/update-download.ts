/**
 * 应用内更新的下载：边下边算哈希、写进文件，大小和哈希都对上才算下好。Mac 的 zip、Windows 的 nupkg 都走这里。
 *
 * - 下载请求由调用方给（main.ts 里是按底栏「网络代理」设置好的专用 session，见 update-network.ts）；
 * - 传了 signal 就能中途取消：请求、读流、重试前的等待都停下，下了一半的文件删掉，抛 InstallError("canceled")；
 * - 写文件出错（磁盘满、目录被删）不会变成未处理的 error 事件把主进程弄崩，按 unknown 失败；
 * - 断线、卡住不从头来：
 *   - 空闲超时：idleTimeoutMs（默认 30 秒）没收到数据（连接、等响应头、读数据都算）就当断线，主动断开；
 *   - 断了以后等一会儿（间隔递增，默认 1、2、4、8、15 秒）重试，带 `Range: bytes=<已下>-` 从已下的位置接着下；
 *     第一次响应里有强 ETag 或 Last-Modified 时一起带上 If-Range，文件换过了服务器会给整个文件；
 *   - 服务器回 200（不支持 Range，或 If-Range 对不上）就清空重新从头写；回 206 但起点不对、416 也从头下；
 *   - 哈希是按顺序一块块算的，接着下的部分接着算，下完照样核对大小和 sha256 / sha1；
 *   - 一次连接下了一些（PROGRESS_RESETS_RETRIES）再断，重试次数清零：网络时好时坏但一直在往前走就一直接着下；
 *   - 重试次数用完、或者是不用重试的错（404、407、校验对不上、写不进磁盘）才失败，Windows 那边接着退回系统方式。
 */
import { createHash, type Hash } from "node:crypto";
import { rmSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { InstallError, type InstallFailure } from "./update-install.js";

export type DownloadResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
};

export type DownloadFetch = (
  url: string,
  init: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<DownloadResponse>;

/** 网络出错时算哪一类：连不上代理单独说，别的都是网络问题（main.ts 按 Chromium 的错误码判断） */
export type NetworkErrorClassifier = (error: unknown) => InstallFailure;

const defaultClassifier: NetworkErrorClassifier = () => "network";

/** 要核对的东西：大小必须有；sha256（GitHub 给的）、sha1（Squirrel 的 RELEASES 里写的）至少一个 */
export type Expected = { size: number; sha256?: string; sha1?: string };

/** 每次重试前等多久；有几项就最多重试几次 */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];
/** 这么久没收到数据就当断线 */
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
/** 一次连接至少下了这么多才算「在往前走」，重试次数清零 */
export const PROGRESS_RESETS_RETRIES = 256 * 1024;

/** 断了 / 卡住了，等 delayMs 后第 retry 次重试；received 是已经下好、接着下的起点 */
export type RetryInfo = {
  retry: number;
  delayMs: number;
  /** idle=空闲超时（卡住了）；network / proxy=连接断了、出错了 */
  cause: "idle" | "network" | "proxy";
  received: number;
  /** 出错的说明（给日志看） */
  message: string;
};

export type DownloadOptions = {
  signal?: AbortSignal;
  classify?: NetworkErrorClassifier;
  retryDelaysMs?: readonly number[];
  idleTimeoutMs?: number;
  /** 要重试了（界面写「网络卡住了，正在重试」，日志记一笔） */
  onRetry?: (info: RetryInfo) => void;
};

/** 下载的重试策略（测试里调短） */
export type DownloadPolicy = Pick<DownloadOptions, "retryDelaysMs" | "idleTimeoutMs">;

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** HTTP 状态码不对时的分类：407 是代理要账号密码（或账号密码不对） */
export function statusFailure(status: number): InstallFailure {
  return status === 407 ? "proxy" : "network";
}

/** 这些状态码是服务器、网关一时出问题，等一会儿再试可能就好了 */
function retryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/** 一次连接没走通：retry=要不要重试；idle=是空闲超时 */
class AttemptError extends InstallError {
  constructor(
    reason: InstallFailure,
    message: string,
    readonly retry: boolean,
    readonly idle = false,
  ) {
    super(reason, message);
  }
}

/** 请求、读流出的错：网络问题可以重试；连不上代理只有之前下到过数据才重试（代理本来就没开的话重试也没用） */
function connectionError(
  error: unknown,
  classify: NetworkErrorClassifier,
  hadData: boolean,
): AttemptError {
  const reason = classify(error);
  return new AttemptError(
    reason,
    String(error),
    reason === "network" || (reason === "proxy" && hadData),
  );
}

/** 给更新日志的一句：哪个文件、为什么断、已下多少、多久后第几次重试 */
export function retryLogLine(file: string, info: RetryInfo): string {
  const why = info.cause === "idle" ? "卡住了" : "断了";
  const mb = (info.received / 1_000_000).toFixed(1);
  const how = info.received > 0 ? "用 Range 接着下" : "重新连接";
  return (
    `${file} 下载${why}（${info.message.replace(/\s+/g, " ").slice(0, 200)}），已下 ${mb} MB，` +
    `${Math.round(info.delayMs / 100) / 10} 秒后第 ${info.retry} 次重试（${how}）`
  );
}

/** 等 ms 毫秒；取消时马上抛 canceled */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (aborted(signal)) return reject(new InstallError("canceled"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new InstallError("canceled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 一次连接：人点取消或空闲超时都会断开这次请求（abort 传给 fetch，读流 cancel 掉让 read() 马上返回）。
 * arm() 重新开始计空闲；read()/fetch 返回后先调 check() 看是不是被断开的
 */
function connection(signal: AbortSignal | undefined, idleTimeoutMs: number) {
  const controller = new AbortController();
  let idle = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stop = () => {
    controller.abort();
    void reader?.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", stop, { once: true });
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idle = true;
      stop();
    }, idleTimeoutMs);
  };
  return {
    signal: controller.signal,
    arm,
    track(value: ReadableStreamDefaultReader<Uint8Array>) {
      reader = value;
    },
    /** 被取消或空闲超时断开了就抛（read() 被 cancel 时返回的 done 不能当成下完了） */
    check() {
      if (aborted(signal)) throw new InstallError("canceled");
      if (idle)
        throw new AttemptError(
          "network",
          `no data for ${Math.round(idleTimeoutMs / 1000)}s`,
          true,
          true,
        );
    },
    close() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    },
  };
}

/**
 * 一次次连接直到成功：attempt 抛 AttemptError(retry) 时等一会儿再来；position() 是已下到哪，这次连接
 * 走得够多就把重试次数清零
 */
async function withRetries<T>(
  options: DownloadOptions,
  attempt: () => Promise<T>,
  position: () => number,
): Promise<T> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let retries = 0;
  for (;;) {
    if (aborted(options.signal)) throw new InstallError("canceled");
    const start = position();
    try {
      return await attempt();
    } catch (error) {
      if (aborted(options.signal)) throw new InstallError("canceled");
      if (!(error instanceof AttemptError) || !error.retry) throw error;
      if (position() - start >= PROGRESS_RESETS_RETRIES) retries = 0;
      const delayMs = delays[retries];
      if (delayMs === undefined) throw new InstallError(error.reason, error.message);
      retries += 1;
      options.onRetry?.({
        retry: retries,
        delayMs,
        cause: error.idle ? "idle" : error.reason === "proxy" ? "proxy" : "network",
        received: position(),
        message: error.message,
      });
      await sleep(delayMs, options.signal);
    }
  }
}

/** 206 的 Content-Range：「bytes 起-止/总」，总可能是 * */
export function parseContentRange(
  value: string | null,
): { start: number; total?: number } | undefined {
  const match = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(value ?? "");
  if (!match) return undefined;
  return { start: Number(match[1]), ...(match[3] !== "*" ? { total: Number(match[3]) } : {}) };
}

/** 整个文件的响应写明的大小（压缩传输时 Content-Length 是压缩后的，不算） */
function wholeSize(response: DownloadResponse): number | undefined {
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return undefined;
  const value = response.headers.get("content-length")?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** If-Range 用的标识：强 ETag 优先（弱 ETag 不能用在 If-Range 上），没有就用 Last-Modified */
function validatorOf(response: DownloadResponse): string | undefined {
  const etag = response.headers.get("etag")?.trim();
  if (etag && !etag.startsWith("W/")) return etag;
  return response.headers.get("last-modified")?.trim() || undefined;
}

async function writeAll(file: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await file.write(
      data,
      offset,
      data.byteLength - offset,
      position + offset,
    );
    offset += bytesWritten;
  }
}

/**
 * 下载到 dest；大小或哈希不对抛 checksum，网络问题（重试用完）抛 network / proxy，取消抛 canceled。
 * 失败时 dest 已删掉
 */
export async function downloadVerified(
  fetchImpl: DownloadFetch,
  url: string,
  dest: string,
  expected: Expected,
  progress: (received: number, total: number) => void,
  options: DownloadOptions = {},
): Promise<void> {
  const { signal } = options;
  const classify = options.classify ?? defaultClassifier;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (!expected.sha256 && !expected.sha1) throw new InstallError("no-package", "no checksum");
  if (aborted(signal)) throw new InstallError("canceled");

  let hashes: Array<[Hash, string]> = [];
  const resetHashes = () => {
    hashes = [];
    if (expected.sha256) hashes.push([createHash("sha256"), expected.sha256.toLowerCase()]);
    if (expected.sha1) hashes.push([createHash("sha1"), expected.sha1.toLowerCase()]);
  };
  resetHashes();
  let received = 0;
  /** 第一次（或重新从头下那次）响应里的 ETag / Last-Modified，接着下时带在 If-Range 里 */
  let validator: string | undefined;
  /** 服务器不按 Range 给（206 起点不对、416）：之后都从头下 */
  let noRange = false;
  let file: FileHandle | undefined;

  const restart = async () => {
    received = 0;
    resetHashes();
    await file!.truncate(0);
    progress(0, expected.size);
  };

  const attempt = async () => {
    const conn = connection(signal, idleTimeoutMs);
    const resume = received > 0 && !noRange;
    const headers: Record<string, string> = {};
    if (resume) {
      headers.Range = `bytes=${received}-`;
      if (validator) headers["If-Range"] = validator;
    }
    try {
      conn.arm();
      let response: DownloadResponse;
      try {
        response = await fetchImpl(url, {
          signal: conn.signal,
          ...(resume ? { headers } : {}),
        });
      } catch (error) {
        conn.check();
        throw connectionError(error, classify, received > 0);
      }
      conn.check();
      const status = response.status;
      const range =
        status === 206 ? parseContentRange(response.headers.get("content-range")) : undefined;
      if (resume && status === 206 && range?.start === received) {
        // 接着下：文件换过了（总大小不一样）就不用再下了
        if (range.total !== undefined && range.total !== expected.size) {
          void response.body?.cancel().catch(() => undefined);
          throw new InstallError("checksum", "size mismatch (Content-Range)");
        }
      } else if (resume && (status === 416 || status === 206)) {
        // 服务器不认这个 Range（416、206 但起点不对）：之后都从头下，等一会儿再来
        void response.body?.cancel().catch(() => undefined);
        noRange = true;
        await restart();
        throw new AttemptError("network", `bad range response ${status}`, true);
      } else if (response.ok && status !== 206) {
        // 第一次，或者服务器不支持 Range / If-Range 对不上，给的是整个文件：从头写
        const size = wholeSize(response);
        if (size !== undefined && size !== expected.size) {
          void response.body?.cancel().catch(() => undefined);
          throw new InstallError("checksum", "size mismatch (Content-Length)");
        }
        if (received > 0) await restart();
        validator = validatorOf(response);
      } else {
        void response.body?.cancel().catch(() => undefined);
        throw new AttemptError(statusFailure(status), `HTTP ${status}`, retryableStatus(status));
      }
      if (!response.body) throw new AttemptError("network", "empty body", true);
      const reader = response.body.getReader();
      conn.track(reader);
      try {
        for (;;) {
          conn.check();
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            conn.check();
            throw connectionError(error, classify, true);
          }
          conn.check();
          if (chunk.done) break;
          conn.arm();
          const value = chunk.value;
          // 比 Release 上写的还大，不用再下了
          if (received + value.byteLength > expected.size)
            throw new InstallError("checksum", "larger than expected");
          try {
            await writeAll(file!, value, received);
          } catch (error) {
            throw new InstallError("unknown", String(error));
          }
          for (const [hash] of hashes) hash.update(value);
          received += value.byteLength;
          progress(received, expected.size);
        }
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      }
      // 连接正常结束但没下全：服务器、代理提前断了，接着下
      if (received < expected.size)
        throw new AttemptError("network", `ended early at ${received}/${expected.size}`, true);
    } finally {
      conn.close();
    }
  };

  try {
    try {
      file = await open(dest, "w");
    } catch (error) {
      throw new InstallError("unknown", String(error));
    }
    await withRetries(options, attempt, () => received);
    if (aborted(signal)) throw new InstallError("canceled");
    try {
      await file.close();
    } finally {
      file = undefined;
    }
    if (received !== expected.size) throw new InstallError("checksum", "size mismatch");
    for (const [hash, want] of hashes) {
      if (hash.digest("hex") !== want) throw new InstallError("checksum", "hash mismatch");
    }
  } catch (error) {
    await file?.close().catch(() => undefined);
    rmSync(dest, { force: true });
    if (aborted(signal)) throw new InstallError("canceled");
    if (error instanceof InstallError) {
      // 内部用的 AttemptError 不往外漏
      throw error instanceof AttemptError ? new InstallError(error.reason, error.message) : error;
    }
    throw new InstallError(classify(error), String(error));
  }
}

/**
 * 下一个小文本（Squirrel 的 RELEASES）：最多 maxBytes，超出按更新包不对。
 * 一样有空闲超时、断了重试（文件小，每次都从头下）
 */
export async function downloadText(
  fetchImpl: DownloadFetch,
  url: string,
  maxBytes: number,
  options: DownloadOptions = {},
): Promise<string> {
  const { signal } = options;
  const classify = options.classify ?? defaultClassifier;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (aborted(signal)) throw new InstallError("canceled");
  const attempt = async (): Promise<string> => {
    const conn = connection(signal, idleTimeoutMs);
    try {
      conn.arm();
      let response: DownloadResponse;
      try {
        response = await fetchImpl(url, { signal: conn.signal });
      } catch (error) {
        conn.check();
        throw connectionError(error, classify, false);
      }
      conn.check();
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new AttemptError(
          statusFailure(response.status),
          `HTTP ${response.status}`,
          retryableStatus(response.status),
        );
      }
      const reader = response.body.getReader();
      conn.track(reader);
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            conn.check();
            throw connectionError(error, classify, true);
          }
          conn.check();
          if (chunk.done) break;
          conn.arm();
          size += chunk.value.byteLength;
          if (size > maxBytes) throw new InstallError("bad-package", "too large");
          chunks.push(chunk.value);
        }
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      }
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      conn.close();
    }
  };
  try {
    return await withRetries(options, attempt, () => 0);
  } catch (error) {
    if (aborted(signal)) throw new InstallError("canceled");
    if (error instanceof AttemptError) throw new InstallError(error.reason, error.message);
    if (error instanceof InstallError) throw error;
    throw new InstallError(classify(error), String(error));
  }
}
