/**
 * 应用内更新的下载：边下边算哈希、写进文件，大小和哈希都对上才算下好。Mac 的 zip、Windows 的 nupkg 都走这里。
 *
 * - 下载请求由调用方给（main.ts 里是按底栏「网络代理」设置好的专用 session，见 update-network.ts）；
 * - 传了 signal 就能中途取消：请求、读流都停下，下了一半的文件删掉，抛 InstallError("canceled")；
 * - 写文件出错（磁盘满、目录被删）不能变成未处理的 error 事件把主进程弄崩，记下来按 unknown 失败。
 */
import { createHash, type Hash } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import { InstallError, type InstallFailure } from "./update-install.js";

export type DownloadResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
};

export type DownloadFetch = (
  url: string,
  init: { signal?: AbortSignal },
) => Promise<DownloadResponse>;

/** 网络出错时算哪一类：连不上代理单独说，别的都是网络问题（main.ts 按 Chromium 的错误码判断） */
export type NetworkErrorClassifier = (error: unknown) => InstallFailure;

const defaultClassifier: NetworkErrorClassifier = () => "network";

/** 要核对的东西：大小必须有；sha256（GitHub 给的）、sha1（Squirrel 的 RELEASES 里写的）至少一个 */
export type Expected = { size: number; sha256?: string; sha1?: string };

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** HTTP 状态码不对时的分类：407 是代理要账号密码（或账号密码不对） */
export function statusFailure(status: number): InstallFailure {
  return status === 407 ? "proxy" : "network";
}

/** 下载到 dest；大小或哈希不对抛 checksum，网络问题抛 network / proxy，取消抛 canceled。失败时 dest 已删掉 */
export async function downloadVerified(
  fetchImpl: DownloadFetch,
  url: string,
  dest: string,
  expected: Expected,
  progress: (received: number, total: number) => void,
  signal?: AbortSignal,
  classify: NetworkErrorClassifier = defaultClassifier,
): Promise<void> {
  if (!expected.sha256 && !expected.sha1) throw new InstallError("no-package", "no checksum");
  if (aborted(signal)) throw new InstallError("canceled");
  let response: DownloadResponse;
  try {
    response = await fetchImpl(url, signal ? { signal } : {});
  } catch (error) {
    if (aborted(signal)) throw new InstallError("canceled");
    throw new InstallError(classify(error), String(error));
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new InstallError(statusFailure(response.status), `HTTP ${response.status}`);
  }
  const hashes: Array<[Hash, string]> = [];
  if (expected.sha256) hashes.push([createHash("sha256"), expected.sha256.toLowerCase()]);
  if (expected.sha1) hashes.push([createHash("sha1"), expected.sha1.toLowerCase()]);
  const out = createWriteStream(dest);
  let writeError: Error | undefined;
  out.on("error", (error) => {
    writeError = error;
  });
  let received = 0;
  const reader = response.body.getReader();
  // 取消时读流可能一直卡在 read() 上（数据没来）：主动 cancel 一下，让它马上返回
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (writeError) throw new InstallError("unknown", String(writeError));
      if (aborted(signal)) throw new InstallError("canceled");
      const { done, value } = await reader.read();
      if (aborted(signal)) throw new InstallError("canceled");
      if (done) break;
      received += value.byteLength;
      // 比 Release 上写的还大，不用再下了
      if (received > expected.size) throw new InstallError("checksum", "larger than expected");
      for (const [hash] of hashes) hash.update(value);
      if (!out.write(value)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            out.off("drain", done);
            out.off("close", done);
            resolve();
          };
          out.on("drain", done);
          out.on("close", done);
        });
      }
      progress(received, expected.size);
    }
    await new Promise<void>((resolve, reject) => {
      if (writeError) return reject(writeError);
      out.once("error", reject);
      out.end(() => resolve());
    });
    if (received !== expected.size) throw new InstallError("checksum", "size mismatch");
    for (const [hash, want] of hashes) {
      if (hash.digest("hex") !== want) throw new InstallError("checksum", "hash mismatch");
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    out.destroy();
    rmSync(dest, { force: true });
    if (aborted(signal)) throw new InstallError("canceled");
    if (error instanceof InstallError) throw error;
    throw new InstallError(writeError ? "unknown" : classify(error), String(error));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** 下一个小文本（Squirrel 的 RELEASES）：最多 maxBytes，超出按更新包不对 */
export async function downloadText(
  fetchImpl: DownloadFetch,
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
  classify: NetworkErrorClassifier = defaultClassifier,
): Promise<string> {
  if (aborted(signal)) throw new InstallError("canceled");
  let response: DownloadResponse;
  try {
    response = await fetchImpl(url, signal ? { signal } : {});
  } catch (error) {
    if (aborted(signal)) throw new InstallError("canceled");
    throw new InstallError(classify(error), String(error));
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new InstallError(statusFailure(response.status), `HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (aborted(signal)) throw new InstallError("canceled");
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new InstallError("bad-package", "too large");
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    if (aborted(signal)) throw new InstallError("canceled");
    if (error instanceof InstallError) throw error;
    throw new InstallError(classify(error), String(error));
  }
  return Buffer.concat(chunks).toString("utf8");
}
