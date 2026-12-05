import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import path from "node:path";
import {
  DEFAULT_ROOM_RETENTION,
  RETENTION_KEEP_RECENT,
  serverText,
  zhText,
  type ChatMessage,
  type DataUsage,
  type Participant,
  type RoomPrunePreview,
  type RoomPruneResult,
  type RoomRetention,
  type RoomRetentionScope,
  type RoomStorage,
  type ServerText,
} from "@superhive/protocol";
import type { AttachmentStore } from "./attachment-store.js";
import type { HiveDatabase } from "./database.js";
import { userFsPromises } from "./user-fs.js";

/**
 * 房间的消息保留：按设置每天删掉旧消息，房主也可以手动删 N 天前的（先预览）。
 * 没改过设置的房间只留 30 天（DEFAULT_ROOM_RETENTION）；升级前就有的房间先缓 RETENTION_GRACE_DAYS 天，
 * 房间里说一声从哪天起删、怎么改成永久（见 graceUntil、announceGrace）。
 *
 * 不删的（就算超过了期限）：
 * - 还没结束的调用（排队、执行中、停止中、等人回答）、还在等子任务回执的调用：它们所在的整条对话（trace），
 *   包括触发消息、提问、中间的委派，任务做完、回答完再删；
 * - 还在走的定时任务（待执行、暂停、正在发出）登记时的那条对话：到点要引用它，周期任务靠它登记下一次；
 * - 还挂着的权限申请（只在内存里，由调用方给）；
 * - 当前话题里最近 RETENTION_KEEP_RECENT 条，和当前话题的分隔线：Agent 下一轮的上下文不会被删空；
 * - 删除留下的那行房间提示（它自己挪到新删的地方）。
 *
 * 删的时候一起删：以这些消息为触发的调用、替房主转来的记录、附件记录（文件没人引用了就删）、
 * IM 那边对应它们的记录，全文索引由触发器删。用量账本不删。
 * 分批删（每批一个事务，批与批之间让出主线程），一次不会把库锁太久。
 */

const DAY_MS = 24 * 60 * 60_000;
const BATCH = 500;
/**
 * 删除一批占主线程多久：真实数据上 500 条一批最长卡 350 毫秒（大头是全文索引按三字切词删旧条目，
 * 长回复尤其慢），所以从 50 条起步，按上一批花的时间调，让每批大约这么久
 */
const BATCH_TARGET_MS = 30;
const FIRST_DELETE_BATCH = 50;
const MIN_DELETE_BATCH = 10;
const UNFINISHED = "('queued', 'running', 'cancelling', 'waiting_human')";

export type PruneRequest = {
  roomId: string;
  /** 这个时间之前的消息（ISO） */
  before: string;
  scope: RoomRetentionScope;
  /** 手动删的人（写进房间提示）；按保留设置自动删时不给 */
  by?: Participant;
  /** 按保留设置删：保留几天（写进房间提示） */
  days?: number;
};

export type PruneOutcome = RoomPrunePreview & {
  /** 删掉的消息的 seq（含被挪走的旧提示），客户端据此从已载入的消息里去掉 */
  removedSeqs: number[];
  /** 删掉的地方留的那行提示（新插的或原地改的）；一条都没删时没有 */
  notice?: ChatMessage;
  /** 删完房间里最早一条的 seq */
  firstSeq: number;
  /** 附件文件实际删掉了多少字节 */
  freedAttachmentBytes: number;
};

type Candidate = { seq: number; id: string; trace_id: string; created_at: string };

/**
 * 一条提示里记的东西（存在消息元数据的 retention 里，不进 ChatMessage）：
 * by 是手动删的人（自动删的没有），同一个人、同样范围再删时条数接着加
 */
type NoticeMeta = { before: string; count: number; scope: RoomRetentionScope; by?: string };

export type RoomPrunerDeps = {
  database: HiveDatabase;
  attachments: AttachmentStore;
  /** 内存里还挂着、库里看不出来的（权限申请）：这些消息不删 */
  protectedMessageIds?: (roomId: string) => Iterable<string>;
  /** 删消息的同一个事务里：IM 那边对这些消息的记录一起删 */
  forgetMessages?: (ids: string[]) => void;
  /** 留提示用谁的名义：手动删的是操作的人；自动删时调用方挑房主。找不到就不留 */
  noticeSender: (roomId: string, by?: Participant) => Participant | undefined;
  /** 批与批之间让出主线程；测试里可以换掉 */
  pause?: () => Promise<void>;
  batchSize?: number;
  now?: () => number;
};

export class RoomPruner {
  /** 同一时间只删一个房间（自动和手动排队），删除和整理空间不交叉 */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly busy = new Set<string>();

  constructor(private readonly deps: RoomPrunerDeps) {}

  private get db() {
    return this.deps.database.connection();
  }

  /** 这个房间有没有正在删 */
  pruning(roomId: string): boolean {
    return this.busy.has(roomId);
  }

  /** 预览：会删多少条、多少个附件、大约多大（只读，不改库） */
  preview(request: PruneRequest): RoomPrunePreview {
    let messages = 0;
    let skipped = 0;
    let textBytes = 0;
    const ids: string[] = [];
    let after = 0;
    for (;;) {
      const batch = this.nextBatch(request, after);
      if (!batch) break;
      skipped += batch.skipped;
      after = batch.lastSeq;
      if (!batch.rows.length) continue;
      messages += batch.rows.length;
      ids.push(...batch.rows.map((row) => row.id));
      textBytes += this.textBytes(batch.rows.map((row) => row.id));
    }
    let attachments = 0;
    let attachmentBytes = 0;
    const blobs = new Set<string>();
    for (let index = 0; index < ids.length; index += BATCH) {
      const slice = ids.slice(index, index + BATCH);
      const list = slice.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT blob, size FROM attachments WHERE message_id IN (${list})`)
        .all(...slice) as Array<{ blob: string; size: number }>;
      attachments += rows.length;
      for (const row of rows) {
        if (blobs.has(row.blob)) continue;
        blobs.add(row.blob);
        attachmentBytes += row.size;
      }
    }
    return { before: request.before, messages, attachments, attachmentBytes, textBytes, skipped };
  }

  /** 删：排在前面的删完再开始；结果里带上要广播的 seq 和提示 */
  prune(request: PruneRequest): Promise<PruneOutcome> {
    const run = this.queue.then(() => this.run(request));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** 排在所有删除之后做（整理空间这类要等删完的事） */
  after<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async run(request: PruneRequest): Promise<PruneOutcome> {
    const { database, attachments } = this.deps;
    this.busy.add(request.roomId);
    try {
      const removedSeqs: number[] = [];
      let messages = 0;
      let skipped = 0;
      let textBytes = 0;
      let attachmentCount = 0;
      let attachmentBytes = 0;
      let freedAttachmentBytes = 0;
      let boundary: { seq: number; createdAt: string } | undefined;
      let after = 0;
      const remove = this.db.transaction((rows: Candidate[]) => {
        const ids = rows.map((row) => row.id);
        const files = attachments.deleteForMessages(ids);
        this.deps.forgetMessages?.(ids);
        const deleted = database.deleteMessagesById(ids);
        return { files, deleted };
      });
      let limit = this.deps.batchSize ?? FIRST_DELETE_BATCH;
      for (;;) {
        // 每批重新算一遍哪些不能删：删的这一会儿可能有新任务开始、提问被回答
        const started = performance.now();
        const batch = this.nextBatch(request, after, limit);
        if (!batch) break;
        skipped += batch.skipped;
        after = batch.lastSeq;
        if (batch.rows.length) {
          const { files, deleted } = remove(batch.rows);
          messages += deleted.messages;
          textBytes += deleted.textBytes;
          attachmentCount += files.rows;
          attachmentBytes += files.bytes;
          removedSeqs.push(...batch.rows.map((row) => row.seq));
          const last = batch.rows.at(-1)!;
          if (!boundary || last.seq > boundary.seq)
            boundary = { seq: last.seq, createdAt: last.created_at };
          // 事务已提交：没人引用的文件删掉
          freedAttachmentBytes += this.removeFiles(files.blobs);
          // 按这一轮（挑、删、删文件）一共占了主线程多久调下一批的大小
          if (!this.deps.batchSize) {
            const elapsed = Math.max(1, performance.now() - started);
            // 每条多长差得很多（一句话和一大段回复），一批花的时间忽高忽低：往大调一次最多 1.5 倍
            limit = Math.min(
              BATCH,
              Math.round(limit * 1.5),
              Math.max(MIN_DELETE_BATCH, Math.round((limit * BATCH_TARGET_MS) / elapsed)),
            );
          }
        }
        await (this.deps.pause ?? defaultPause)();
      }
      // 删完的文件真从磁盘上没了再返回（腾出多少空间才算得准）
      await Promise.all(this.fileRemovals.splice(0));
      const notice =
        messages && boundary
          ? this.placeNotice(request, messages, boundary, removedSeqs)
          : undefined;
      return {
        before: request.before,
        messages,
        attachments: attachmentCount,
        attachmentBytes,
        textBytes,
        skipped,
        removedSeqs,
        ...(notice ? { notice } : {}),
        firstSeq: database.firstSeq(request.roomId),
        freedAttachmentBytes,
      };
    } finally {
      this.busy.delete(request.roomId);
    }
  }

  /** 后台还在删的文件（见 AttachmentStore.moveOutUnreferencedFiles） */
  private fileRemovals: Array<Promise<void>> = [];

  /**
   * 按引用计数删文件（别的消息、别的房间还用着同一个文件就留着），返回删掉的字节数。
   * 文件先挪走、后台删，不占主线程
   */
  private removeFiles(blobs: string[]): number {
    if (!blobs.length) return 0;
    const { bytes, done } = this.deps.attachments.moveOutUnreferencedFiles(blobs);
    this.fileRemovals.push(done);
    return bytes;
  }

  private textBytes(ids: string[]): number {
    if (!ids.length) return 0;
    const list = ids.map(() => "?").join(", ");
    return this.db
      .prepare(
        `SELECT COALESCE(SUM(length(CAST(content AS BLOB)) + COALESCE(length(CAST(meta AS BLOB)), 0)), 0)
           FROM messages WHERE id IN (${list})`,
      )
      .pluck()
      .get(...ids) as number;
  }

  /**
   * 下一批能删的（seq 在 after 之后）：先按时间、范围、最近一段挑，再去掉还用得着的。
   * 没有更多了返回 undefined；skipped 是这一段里本来要删、因为还用得着留下的
   */
  private nextBatch(
    request: PruneRequest,
    after: number,
    limit = this.deps.batchSize ?? BATCH,
  ): { rows: Candidate[]; skipped: number; lastSeq: number } | undefined {
    const keepFrom = this.keepFrom(request.roomId);
    const topicSeq = this.deps.database.currentTopicSeq(request.roomId);
    const passive =
      request.scope === "passive"
        ? `AND meta IS NOT NULL AND instr(meta, '"passive":true') > 0 AND json_valid(meta)
           AND json_extract(meta, '$.via.passive') = 1`
        : "";
    const rows = this.db
      .prepare(
        `SELECT seq, id, trace_id, created_at FROM messages
          WHERE room_id = ? AND seq > ? AND seq < ? AND seq <> ? AND created_at < ?
            AND NOT (kind = 'notice' AND meta IS NOT NULL AND instr(meta, '"retention":') > 0)
            ${passive}
          ORDER BY seq LIMIT ?`,
      )
      .all(request.roomId, after, keepFrom, topicSeq, request.before, limit) as Candidate[];
    if (!rows.length) return undefined;
    const traces = this.protectedTraces(request.roomId);
    const ids = new Set(this.deps.protectedMessageIds?.(request.roomId) ?? []);
    const kept = rows.filter((row) => !traces.has(row.trace_id) && !ids.has(row.id));
    return { rows: kept, skipped: rows.length - kept.length, lastSeq: rows.at(-1)!.seq };
  }

  /**
   * 从这个 seq 起都留着：当前话题里最近 RETENTION_KEEP_RECENT 条。
   * 话题比这短时整个话题都在里面（更早话题的消息本来就不进 Agent 的上下文）
   */
  private keepFrom(roomId: string): number {
    const recent = this.db
      .prepare("SELECT seq FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?")
      .pluck()
      .get(roomId, RETENTION_KEEP_RECENT - 1) as number | undefined;
    const topicSeq = this.deps.database.currentTopicSeq(roomId);
    // 不到这么多条：全都在最近一段里
    if (recent === undefined) return topicSeq || 0;
    return Math.max(recent, topicSeq);
  }

  /** 还没结束的调用、还在走的定时任务所在的对话（trace） */
  private protectedTraces(roomId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.trace_id FROM invocations i JOIN messages t ON t.id = i.message_id
          WHERE i.room_id = ? AND (i.status IN ${UNFINISHED} OR i.continuation = 'pending')
         UNION
         SELECT t.trace_id FROM schedules s JOIN messages t ON t.id = s.origin_message_id
          WHERE s.room_id = ? AND s.status IN ('scheduled', 'paused', 'firing')`,
      )
      .pluck()
      .all(roomId, roomId) as string[];
    return new Set(rows);
  }

  /**
   * 删掉的地方留一行提示，一个房间只留一行：以前留过的挪到这次删到的地方（seq 就用这次删掉的最后一条的，
   * 时间也用它的），条数在范围相同时累加；以前那行还在这次删到的地方之后时原地改。
   * 返回新的提示，以前那行被挪走时它的 seq 记进 removedSeqs
   */
  private placeNotice(
    request: PruneRequest,
    count: number,
    boundary: { seq: number; createdAt: string },
    removedSeqs: number[],
  ): ChatMessage | undefined {
    const { database } = this.deps;
    const sender = this.deps.noticeSender(request.roomId, request.by);
    if (!sender) return undefined;
    const previous = this.db
      .prepare(
        `SELECT seq, id, meta FROM messages
          WHERE room_id = ? AND kind = 'notice' AND meta IS NOT NULL AND instr(meta, '"retention":') > 0
          ORDER BY seq DESC`,
      )
      .all(request.roomId) as Array<{ seq: number; id: string; meta: string }>;
    const latest = previous[0];
    const before = latest ? noticeMetaOf(latest.meta) : undefined;
    // 上次也是同一个人（或都是按设置自动删）、同样范围删的：条数接着加，说的还是「这个日期之前删了多少」。
    // 不一样的不加，免得把自动删的算到手动删的人头上；以前那行照样挪走，一个房间只留一行
    const same = before && before.scope === request.scope && before.by === request.by?.username;
    const total = (same ? before.count : 0) + count;
    const text = noticeText(request, total, this.deps.now?.() ?? Date.now());
    const meta = JSON.stringify({
      text,
      retention: {
        before: request.before,
        count: total,
        scope: request.scope,
        ...(request.by ? { by: request.by.username } : {}),
      } satisfies NoticeMeta,
    });
    const content = zhText(text);
    return this.db.transaction(() => {
      if (latest && latest.seq > boundary.seq) {
        // 以前那行还在这次删到的地方之后（比如这次只删了更早的群消息）：原地改
        this.db
          .prepare("UPDATE messages SET content = ?, meta = ? WHERE id = ?")
          .run(content, meta, latest.id);
        for (const extra of previous.slice(1)) this.deleteNotice(extra, removedSeqs);
        return database.getMessage(latest.id);
      }
      for (const old of previous) this.deleteNotice(old, removedSeqs);
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO messages(seq, id, room_id, sender_id, sender_name, sender_type, content, mentions,
             reply_to_message_id, trace_id, parent_message_id, hop_count, client_message_id, created_at, kind, meta)
           VALUES(?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, NULL, 0, ?, ?, 'notice', ?)`,
        )
        .run(
          boundary.seq,
          id,
          request.roomId,
          sender.id,
          sender.username,
          sender.type,
          content,
          randomUUID(),
          `retention-${id}`,
          boundary.createdAt,
          meta,
        );
      return database.getMessage(id);
    })();
  }

  private deleteNotice(row: { seq: number; id: string }, removedSeqs: number[]): void {
    this.db.prepare("DELETE FROM messages WHERE id = ?").run(row.id);
    removedSeqs.push(row.seq);
  }
}

function noticeMetaOf(raw: string): NoticeMeta | undefined {
  try {
    const parsed = JSON.parse(raw) as { retention?: Partial<NoticeMeta> };
    const value = parsed.retention;
    if (
      !value ||
      typeof value.count !== "number" ||
      (value.scope !== "passive" && value.scope !== "all")
    )
      return undefined;
    return {
      before: String(value.before ?? ""),
      count: value.count,
      scope: value.scope,
      ...(typeof value.by === "string" ? { by: value.by } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 「12月5日」「Dec 5」；不是今年的带上年份。按 Server 所在电脑的时区（本机 Hive 就是用的人的时区） */
export function dateText(iso: string, now: number): ServerText {
  const date = new Date(iso);
  const month = serverText(`date.month.${date.getMonth() + 1}` as "date.month.1");
  if (date.getFullYear() === new Date(now).getFullYear())
    return serverText("date.monthDay", { month, day: date.getDate() });
  return serverText("date.yearMonthDay", { year: date.getFullYear(), month, day: date.getDate() });
}

function noticeText(request: PruneRequest, count: number, now: number): ServerText {
  const date = dateText(request.before, now);
  const passive = request.scope === "passive";
  if (request.by)
    return serverText(passive ? "notice.retention.manualPassive" : "notice.retention.manual", {
      name: request.by.username,
      date,
      count,
    });
  return serverText(passive ? "notice.retention.autoPassive" : "notice.retention.auto", {
    days: request.days ?? 0,
    date,
    count,
  });
}

function defaultPause(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 房间现在按什么保留：手动设过的照设的，没设过的按默认值（绑没绑飞书群都一样） */
export function effectiveRetention(custom: RoomRetention | undefined): {
  retention: RoomRetention;
  custom: boolean;
  defaultRetention: RoomRetention;
} {
  return {
    retention: custom ?? DEFAULT_ROOM_RETENTION,
    custom: Boolean(custom),
    defaultRetention: DEFAULT_ROOM_RETENTION,
  };
}

/** 保留 days 天：这个时间之前的删 */
export function retentionCutoff(days: number, now: number): string {
  return new Date(now - days * DAY_MS).toISOString();
}

type Log = {
  info: (object: Record<string, unknown>, message: string) => void;
  warn: (object: Record<string, unknown>, message: string) => void;
};

export type RoomRetentionServiceDeps = {
  pruner: RoomPruner;
  database: HiveDatabase;
  attachments: AttachmentStore;
  /** 房间绑没绑飞书等 IM 群（决定要不要显示「只删群里同步来的」） */
  groupRoom: (roomId: string) => boolean;
  /**
   * 在房间里发一行提示（kind=notice，不派活、不算未读）：升级前就有的房间说一声从哪天起只留 30 天。
   * 发不出去（房间里没有能代表房主的人）返回 false
   */
  postNotice?: (roomId: string, text: ServerText) => boolean;
  /** 删掉用不着的老推送记录（见 ImStore.pruneDeliveries），一次最多 limit 条 */
  pruneDeliveries?: (before: string, limit: number) => number;
  /** 删完一个房间：通知正在看它的网页 */
  onPruned: (roomId: string, outcome: PruneOutcome) => void;
  /** 房间附件上限（显示用） */
  attachmentQuotaBytes: number;
  log: Log;
  now?: () => number;
  pause?: () => Promise<void>;
};

/** 老推送记录留多久：比用到它们的最长窗口（7 天）多留出余量，见 ImStore.pruneDeliveries */
export const DELIVERY_KEEP_DAYS = 30;
/** 每次还给磁盘多少空闲页（4 KB 一页，约 4 MB；真实数据上 2048 页一次要 50 毫秒） */
const RELEASE_PAGES = 1024;
const LAST_RUNS_KEY = "retention-runs";

/**
 * 消息保留的整套流程：每天（和启动后不久）按各房间的设置删旧消息，顺手删老推送记录，
 * 最后把空出来的空间还给磁盘；手动删除走同一条队列。房间设置里的占用、数据目录用量也从这里出
 */
export class RoomRetentionService {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly deps: RoomRetentionServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private pause(): Promise<void> {
    return (this.deps.pause ?? defaultPause)();
  }

  /** 启动后 delayMs 跑第一次，之后每 intervalMs 跑一次；定时器不拖住进程退出 */
  start(delayMs: number, intervalMs: number): void {
    this.stop();
    this.announceGrace();
    const tick = () => {
      void this.runDaily().catch((error: unknown) =>
        this.deps.log.warn({ err: error }, "room retention failed"),
      );
    };
    this.timer = setTimeout(() => {
      tick();
      this.timer = setInterval(tick, intervalMs);
      this.timer.unref();
    }, delayMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 房间现在按什么保留 */
  retentionOf(roomId: string) {
    return effectiveRetention(this.deps.database.roomRetention(roomId));
  }

  /**
   * 升级前就有的房间按默认值走时，从这个时间起才开始删；还没到就返回它。房主改过设置（永久或别的天数）
   * 就按房主选的来，不再缓
   */
  graceUntil(roomId: string): string | undefined {
    if (this.deps.database.roomRetention(roomId)) return undefined;
    const from = this.deps.database.retentionGrace(roomId);
    return from && Date.parse(from) > this.now() ? from : undefined;
  }

  /**
   * 升级前就有的房间各说一声「从哪天起只留 30 天、怎么改成永久」，每个房间只说一次（重启不再说）。
   * 已经改过设置的、归档了的不说（归档的照样按日子删，同改名提示不打扰归档房间）
   */
  announceGrace(): void {
    const { database } = this.deps;
    for (const due of database.retentionNoticesDue()) {
      try {
        if (!due.archived && !database.roomRetention(due.roomId) && DEFAULT_ROOM_RETENTION.days) {
          const text = serverText("notice.retention.grace", {
            date: dateText(due.from, this.now()),
            days: DEFAULT_ROOM_RETENTION.days,
          });
          this.deps.postNotice?.(due.roomId, text);
        }
        database.markRetentionNoticed(due.roomId);
      } catch (error) {
        this.deps.log.warn({ err: error, roomId: due.roomId }, "retention notice failed");
      }
    }
  }

  /** 房间设置里「消息保留」那一块要显示的 */
  storage(roomId: string): RoomStorage {
    const db = this.deps.database.connection();
    const { retention, custom, defaultRetention } = this.retentionOf(roomId);
    const counts = db
      .prepare(
        `SELECT COUNT(*) AS messages,
                COALESCE(SUM(CASE WHEN meta IS NOT NULL AND instr(meta, '"passive":true') > 0 AND json_valid(meta)
                  AND json_extract(meta, '$.via.passive') = 1 THEN 1 END), 0) AS passive,
                COALESCE(SUM(length(CAST(content AS BLOB)) + COALESCE(length(CAST(meta AS BLOB)), 0)), 0) AS bytes,
                MIN(created_at) AS oldest
           FROM messages WHERE room_id = ?`,
      )
      .get(roomId) as { messages: number; passive: number; bytes: number; oldest: string | null };
    const files = this.deps.attachments.roomStats(roomId);
    const lastRun = this.lastRuns()[roomId];
    const startsAt = this.graceUntil(roomId);
    return {
      roomId,
      retention,
      custom,
      defaultRetention,
      groupSync: this.deps.groupRoom(roomId) || counts.passive > 0,
      messages: counts.messages,
      passiveMessages: counts.passive,
      textBytes: counts.bytes,
      attachments: files.count,
      attachmentBytes: files.bytes,
      attachmentQuotaBytes: this.deps.attachmentQuotaBytes,
      ...(counts.oldest ? { oldestAt: new Date(counts.oldest).toISOString() } : {}),
      ...(lastRun ? { lastRun } : {}),
      ...(startsAt ? { startsAt: new Date(startsAt).toISOString() } : {}),
    };
  }

  /** 改保留设置（null 回到默认）；改短了的不用等到明天，马上按新设置删一次 */
  setRetention(roomId: string, retention: RoomRetention | null): RoomStorage {
    this.deps.database.setRoomRetention(roomId, retention);
    void this.runRoom(roomId)
      .then((deleted) => (deleted ? this.releaseSpace() : 0))
      .catch((error: unknown) =>
        this.deps.log.warn({ err: error, roomId }, "room retention failed"),
      );
    return this.storage(roomId);
  }

  /** 手动删除前的预览 */
  preview(request: PruneRequest): RoomPrunePreview {
    return this.deps.pruner.preview(request);
  }

  /** 手动删除：删完通知网页、把空间还给磁盘，返回删了多少、一共腾出多少 */
  async prune(request: PruneRequest): Promise<RoomPruneResult> {
    const databaseBefore = this.deps.database.fileBytes();
    const outcome = await this.deps.pruner.prune(request);
    if (outcome.messages || outcome.removedSeqs.length) this.deps.onPruned(request.roomId, outcome);
    if (outcome.messages) await this.releaseSpace();
    const shrunk = Math.max(0, databaseBefore - this.deps.database.fileBytes());
    return {
      before: outcome.before,
      messages: outcome.messages,
      attachments: outcome.attachments,
      attachmentBytes: outcome.attachmentBytes,
      textBytes: outcome.textBytes,
      skipped: outcome.skipped,
      freedBytes: shrunk + outcome.freedAttachmentBytes,
    };
  }

  /** 按保留设置删这一个房间（永久保留的、升级前就有还在缓冲期里的不动），返回删了几条 */
  async runRoom(roomId: string): Promise<number> {
    const { retention } = this.retentionOf(roomId);
    if (retention.days === null || this.graceUntil(roomId)) return 0;
    const outcome = await this.deps.pruner.prune({
      roomId,
      before: retentionCutoff(retention.days, this.now()),
      scope: retention.scope,
      days: retention.days,
    });
    if (outcome.messages || outcome.removedSeqs.length) this.deps.onPruned(roomId, outcome);
    if (outcome.messages) this.recordRun(roomId, outcome.messages);
    return outcome.messages;
  }

  /** 每天一次：各房间按设置删、删老推送记录、空间还给磁盘。上一次还没跑完就不重复开 */
  runDaily(): Promise<void> {
    this.running ??= this.daily().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async daily(): Promise<void> {
    const started = this.now();
    let messages = 0;
    for (const room of this.deps.database.listRooms(true)) {
      try {
        messages += await this.runRoom(room.id);
      } catch (error) {
        this.deps.log.warn({ err: error, roomId: room.id }, "room retention failed");
      }
    }
    let deliveries = 0;
    if (this.deps.pruneDeliveries) {
      const before = retentionCutoff(DELIVERY_KEEP_DAYS, this.now());
      for (;;) {
        const removed = await this.deps.pruner.after(async () =>
          this.deps.pruneDeliveries!(before, 1000),
        );
        deliveries += removed;
        if (removed < 1000) break;
        await this.pause();
      }
    }
    const released = messages || deliveries ? await this.releaseSpace() : 0;
    if (messages || deliveries)
      this.deps.log.info(
        { messages, deliveries, releasedBytes: released, ms: this.now() - started },
        "room retention done",
      );
  }

  /**
   * 删掉的数据留下的空闲页还给磁盘：每次还一小段，段与段之间让出主线程；最后做一次检查点，
   * 把 -wal 文件也截回去。排在删除后面做，不和删除交叉。返回数据库文件小了多少
   */
  releaseSpace(): Promise<number> {
    const { database } = this.deps;
    return this.deps.pruner.after(async () => {
      const before = database.fileBytes();
      try {
        while (database.releaseFreePages(RELEASE_PAGES) > 0) await this.pause();
        database.checkpoint();
      } catch (error) {
        this.deps.log.warn({ err: error }, "release free pages failed");
      }
      return Math.max(0, before - database.fileBytes());
    });
  }

  private lastRuns(): Record<string, { at: string; messages: number }> {
    try {
      const raw = this.deps.database.getSetting(LAST_RUNS_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, { at: string; messages: number }>)
        : {};
    } catch {
      return {};
    }
  }

  private recordRun(roomId: string, messages: number): void {
    const runs = this.lastRuns();
    runs[roomId] = { at: new Date(this.now()).toISOString(), messages };
    this.deps.database.setSetting(LAST_RUNS_KEY, JSON.stringify(runs));
  }

  /** 数据目录里各部分多大（设置 →「这台电脑」）：数据库、附件、Agent 日志、其他 */
  async dataUsage(dir: string, databasePath: string): Promise<DataUsage> {
    const { database, attachments } = this.deps;
    const databaseFiles = new Set(
      ["", "-wal", "-shm"].map((suffix) => path.resolve(databasePath + suffix)),
    );
    const root = path.resolve(dir);
    const inside = (child: string) => {
      const relative = path.relative(root, child);
      return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
    };
    let databaseBytes = 0;
    let databaseInside = 0;
    for (const file of databaseFiles) {
      const size = await fileSize(file);
      databaseBytes += size;
      if (inside(file)) databaseInside += size;
    }
    const attachmentsDir = path.resolve(attachments.directory);
    const logsDir = path.resolve(root, "agent-logs");
    const files = await directorySize(attachmentsDir);
    const logs = await directorySize(logsDir);
    const all = await directorySize(root);
    // 数据目录里除了数据库、附件、日志以外的（上传的文件、Agent 设置、模型列表缓存……）
    const other = Math.max(
      0,
      all.bytes -
        databaseInside -
        (inside(attachmentsDir) ? files.bytes : 0) -
        (inside(logsDir) ? logs.bytes : 0),
    );
    const sizes = attachments.roomsUsage();
    const counts = new Map(
      (
        database
          .connection()
          .prepare("SELECT room_id, COUNT(*) AS count FROM messages GROUP BY room_id")
          .all() as Array<{ room_id: string; count: number }>
      ).map((row) => [row.room_id, row.count]),
    );
    const rooms = database
      .listRooms(true)
      .map((room) => ({
        id: room.id,
        name: room.name,
        messages: counts.get(room.id) ?? 0,
        attachmentBytes: sizes.get(room.id) ?? 0,
      }))
      .filter((room) => room.messages || room.attachmentBytes)
      .sort((a, b) => b.attachmentBytes - a.attachmentBytes || b.messages - a.messages);
    return {
      dir: root,
      database: { bytes: databaseBytes, freeBytes: database.freeBytes() },
      attachments: { bytes: files.bytes, files: files.files },
      logs: { bytes: logs.bytes },
      other: { bytes: other },
      total: databaseBytes + files.bytes + logs.bytes + other,
      rooms,
    };
  }
}

async function fileSize(file: string): Promise<number> {
  try {
    return (await userFsPromises.stat(file)).size;
  } catch {
    return 0;
  }
}

/** 目录里所有文件加起来多大（不跟符号链接），读不到的跳过 */
async function directorySize(dir: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const pending = [dir];
  while (pending.length) {
    const current = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = await userFsPromises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) {
        bytes += await fileSize(full);
        files += 1;
      }
    }
  }
  return { bytes, files };
}
