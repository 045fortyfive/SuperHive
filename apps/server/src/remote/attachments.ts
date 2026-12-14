/**
 * 别人房间里的附件经本机取（docs/research/remote-rooms-native-ui.md「附件」）：
 *
 * - 本机 Hive 带访客令牌去对方 /api/attachments/:id 取，20MB 封顶（和本机附件的上限一样）；
 * - 第一步只给 png、jpeg、gif、webp：按收到的内容认类型，不信对方说的；别的回 415；
 * - 对方在 X-Hive-Attachment-Sha256 里写了 SHA-256 的（和消息里附件的 sha256 是同一个），收完核对，
 *   对不上就不给、也不缓存。所以是收完、核对完再给网页：图片不大，局域网里很快；
 * - 按内容缓存在数据目录的 remote-cache/<编号>/<sha256>，总共 300MB、7 天，满了先删最久没用的；
 *   身份结束、忘掉服务器时（RemotePeers.purge → onPurge）整台删掉；
 * - 「附件 ID → 内容」只记在内存里，本机 Hive 重启后第一次看再取一遍。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LIMITS } from "@superhive/protocol";
import { PeerError, type RemotePeers } from "./peers.js";
import { cleanLine } from "./whitelist.js";

export const REMOTE_ATTACHMENT_MAX_BYTES = LIMITS.maxAttachmentBytes;
export const REMOTE_CACHE_MAX_BYTES = 300 * 1024 * 1024;
export const REMOTE_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
/** 收到一半断掉留下的临时文件，过了这么久就清掉 */
const PART_TTL_MS = 60 * 60_000;

const SHA256 = /^[0-9a-f]{64}$/;

/** 按文件头认图片：只认能安全直接显示的这几种 */
export function sniffImage(head: Buffer): string | undefined {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
    return "image/jpeg";
  const ascii = head.subarray(0, 12).toString("latin1");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** Content-Disposition 里的文件名（filename*=UTF-8''… 或 filename="…"），当纯文本 */
function fileNameOf(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  let name: string | undefined;
  if (star) {
    try {
      name = decodeURIComponent(star[1]!.trim());
    } catch {
      name = undefined;
    }
  }
  name ??= /filename="([^"]*)"/i.exec(header)?.[1];
  const cleaned = name ? cleanLine(name, 200).replace(/[/\\]/g, "_") : "";
  return cleaned || undefined;
}

export type RemoteAttachment = {
  file: string;
  mime: string;
  name: string;
  size: number;
  sha256: string;
};

/** 取不到时：对方回的状态（404、403、410……）照原样，或者本机的原因 */
export class RemoteAttachmentError extends Error {
  constructor(
    readonly reason: "PEER_STATUS" | "UNSUPPORTED" | "MISMATCH",
    readonly status?: number,
    readonly code?: string,
  ) {
    super(reason);
    this.name = "RemoteAttachmentError";
  }
}

export type RemoteAttachmentsOptions = {
  /** remote-cache 目录 */
  dir: string;
  peers: RemotePeers;
  now?: () => number;
  /** 测试里改小 */
  maxBytes?: number;
  capBytes?: number;
  ttlMs?: number;
};

export class RemoteAttachments {
  private readonly dir: string;
  private readonly peers: RemotePeers;
  private readonly now: () => number;
  private readonly maxBytes: number;
  private readonly capBytes: number;
  private readonly ttlMs: number;
  /** 编号/附件 ID → 内容 */
  private readonly index = new Map<string, Omit<RemoteAttachment, "file">>();
  private readonly running = new Map<string, Promise<RemoteAttachment>>();
  private readonly generations = new Map<string, number>();

  constructor(options: RemoteAttachmentsOptions) {
    this.dir = options.dir;
    this.peers = options.peers;
    this.now = options.now ?? Date.now;
    this.maxBytes = options.maxBytes ?? REMOTE_ATTACHMENT_MAX_BYTES;
    this.capBytes = options.capBytes ?? REMOTE_CACHE_MAX_BYTES;
    this.ttlMs = options.ttlMs ?? REMOTE_CACHE_TTL_MS;
    options.peers.onPurge((key) => this.purge(key));
  }

  private fileOf(key: string, sha256: string): string {
    return path.join(this.dir, key, sha256);
  }

  /** 取一个附件：缓存里有就用缓存，没有去对方取。出错抛 PeerError 或 RemoteAttachmentError */
  async get(key: string, id: string): Promise<RemoteAttachment> {
    const indexKey = `${key}/${id}`;
    const known = this.index.get(indexKey);
    if (known) {
      const file = this.fileOf(key, known.sha256);
      if (existsSync(file)) {
        this.touch(file);
        return { ...known, file };
      }
      this.index.delete(indexKey);
    }
    const inflight = this.running.get(indexKey);
    if (inflight) return inflight;
    const work = this.download(key, id).finally(() => this.running.delete(indexKey));
    this.running.set(indexKey, work);
    return work;
  }

  private async download(key: string, id: string): Promise<RemoteAttachment> {
    const generation = this.generations.get(key) ?? 0;
    const response = await this.peers.stream(key, `/api/attachments/${id}`, this.maxBytes);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteAttachmentError("PEER_STATUS", response.status);
    }
    const expected = response.headers.get("x-hive-attachment-sha256")?.toLowerCase();
    const name = fileNameOf(response.headers.get("content-disposition")) ?? id;
    const folder = path.join(this.dir, key);
    mkdirSync(folder, { recursive: true });
    const part = path.join(folder, `.part-${randomBytes(8).toString("hex")}`);
    const hash = createHash("sha256");
    let head = Buffer.alloc(0);
    let size = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        size += chunk.length;
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
        callback(null, chunk);
      },
    });
    try {
      if (!response.body) throw new PeerError("BAD_RESPONSE", response.status);
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
        tap,
        createWriteStream(part, { mode: 0o600 }),
      );
    } catch (error) {
      rmSync(part, { force: true });
      if ((this.generations.get(key) ?? 0) !== generation) throw new PeerError("ENDED");
      throw error instanceof PeerError ? error : new PeerError("UNREACHABLE");
    }
    const mime = sniffImage(head);
    const sha256 = hash.digest("hex");
    if (!mime) {
      rmSync(part, { force: true });
      throw new RemoteAttachmentError("UNSUPPORTED");
    }
    if (expected && SHA256.test(expected) && expected !== sha256) {
      rmSync(part, { force: true });
      throw new RemoteAttachmentError("MISMATCH");
    }
    // 取的时候这台被清掉了（身份结束、忘掉了）：不给也不留
    if ((this.generations.get(key) ?? 0) !== generation) {
      rmSync(part, { force: true });
      throw new PeerError("ENDED");
    }
    const file = this.fileOf(key, sha256);
    renameSync(part, file);
    this.index.set(`${key}/${id}`, { mime, name, size, sha256 });
    this.prune();
    return { file, mime, name, size, sha256 };
  }

  private touch(file: string): void {
    try {
      const at = new Date(this.now());
      utimesSync(file, at, at);
    } catch {
      // 刚被清掉：下次再取
    }
  }

  /** 过期的删掉；总量超了从最久没用的删起。收到一半留下的临时文件过一小时删 */
  prune(): void {
    const now = this.now();
    const files: { file: string; size: number; usedAt: number }[] = [];
    let folders: string[];
    try {
      folders = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const folder of folders) {
      let names: string[];
      try {
        names = readdirSync(path.join(this.dir, folder));
      } catch {
        continue;
      }
      for (const name of names) {
        const file = path.join(this.dir, folder, name);
        try {
          const stat = statSync(file);
          if (!stat.isFile()) continue;
          if (name.startsWith(".part-")) {
            if (now - stat.mtimeMs > PART_TTL_MS) unlinkSync(file);
            continue;
          }
          if (now - stat.mtimeMs > this.ttlMs) {
            unlinkSync(file);
            continue;
          }
          files.push({ file, size: stat.size, usedAt: stat.mtimeMs });
        } catch {
          // 刚被删掉
        }
      }
    }
    let total = files.reduce((sum, item) => sum + item.size, 0);
    files.sort((a, b) => a.usedAt - b.usedAt);
    for (const item of files) {
      if (total <= this.capBytes) break;
      try {
        unlinkSync(item.file);
      } catch {
        // 已经没了
      }
      total -= item.size;
    }
  }

  /** 整台删掉：身份结束、忘掉服务器 */
  purge(key: string): void {
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    for (const indexKey of [...this.index.keys()])
      if (indexKey.startsWith(`${key}/`)) this.index.delete(indexKey);
    // 只删本机自己的缓存目录 remote-cache/<编号>
    if (/^[0-9a-f]{12}$/.test(key))
      rmSync(path.join(this.dir, key), { recursive: true, force: true });
  }
}
