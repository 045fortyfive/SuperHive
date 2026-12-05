import Database from "better-sqlite3";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  RETENTION_KEEP_RECENT,
  renderServerText,
  type ChatMessage,
  type Participant,
} from "@superhive/protocol";
import { AttachmentStore } from "./attachment-store.js";
import { HiveDatabase } from "./database.js";
import { ImStore } from "./im/im-store.js";
import { SecretBox } from "./im/secret-box.js";
import {
  dateText,
  RoomPruner,
  RoomRetentionService,
  retentionCutoff,
  type PruneOutcome,
} from "./room-retention.js";

const DAY = 24 * 60 * 60_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(
  options: {
    batchSize?: number;
    protectedIds?: string[];
    /** 用这个库（升级前的老库），不新建内存库 */
    database?: HiveDatabase;
    now?: () => number;
  } = {},
) {
  const database = options.database ?? new HiveDatabase(":memory:");
  const dir = mkdtempSync(path.join(tmpdir(), "hive-retention-"));
  cleanups.push(() => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const attachments = new AttachmentStore(database.connection(), { dir });
  const im = new ImStore(database.connection(), SecretBox.open(undefined));
  database.ensureRoom("lab", "rd");
  const rd = database.upsertParticipant({ roomId: "lab", username: "rd", type: "human" });
  const helper = database.upsertParticipant({ roomId: "lab", username: "helper", type: "agent" });
  const pruned: PruneOutcome[] = [];
  let noticeSender: Participant | undefined = rd;
  const pruner = new RoomPruner({
    database,
    attachments,
    protectedMessageIds: () => options.protectedIds ?? [],
    forgetMessages: (ids) => im.forgetMessages(ids),
    noticeSender: (_roomId, by) => by ?? noticeSender,
    pause: async () => undefined,
    batchSize: options.batchSize ?? 7,
    ...(options.now ? { now: options.now } : {}),
  });
  const logs: string[] = [];
  const notices: Array<{ roomId: string; text: string }> = [];
  const service = new RoomRetentionService({
    pruner,
    database,
    attachments,
    groupRoom: () => false,
    postNotice: (roomId, text) => {
      notices.push({ roomId, text: renderServerText(text, "zh-CN") ?? "" });
      return true;
    },
    pruneDeliveries: (before, limit) => im.pruneDeliveries(before, limit),
    onPruned: (_roomId, outcome) => pruned.push(outcome),
    attachmentQuotaBytes: 1024 * 1024,
    log: { info: (_object, message) => logs.push(message), warn: (_o, m) => logs.push(m) },
    pause: async () => undefined,
    ...(options.now ? { now: options.now } : {}),
  });
  let counter = 0;
  const db = database.connection();
  const age = (id: string, daysAgo: number) =>
    db
      .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - daysAgo * DAY).toISOString(), id);
  const say = (
    who: Participant,
    content: string,
    extra: {
      daysAgo?: number;
      passive?: boolean;
      parent?: ChatMessage;
      onInsert?: (id: string) => void;
    } = {},
  ): ChatMessage => {
    const { message } = database.createMessage(who, {
      content,
      clientMessageId: `m-${counter++}`,
      ...(extra.passive ? { via: { channel: "feishu" as const, passive: true } } : {}),
      ...(extra.parent ? { parentMessageId: extra.parent.id } : {}),
      ...(extra.onInsert ? { onInsert: extra.onInsert } : {}),
    });
    if (extra.daysAgo) age(message.id, extra.daysAgo);
    return database.getMessage(message.id)!;
  };
  /** 最近一段要留的：凑够 RETENTION_KEEP_RECENT 条新消息 */
  const recent = () => {
    for (let index = 0; index < RETENTION_KEEP_RECENT; index += 1) say(rd, `新消息 ${index}`);
  };
  const upload = async (content: string) =>
    attachments.save({
      roomId: "lab",
      uploader: "rd",
      name: "a.txt",
      stream: Readable.from(Buffer.from(content)),
      truncated: () => false,
    });
  const ids = (roomId = "lab") =>
    db
      .prepare("SELECT id FROM messages WHERE room_id = ? ORDER BY seq")
      .pluck()
      .all(roomId) as string[];
  return {
    database,
    db,
    attachments,
    im,
    pruner,
    service,
    pruned,
    notices,
    logs,
    rd,
    helper,
    say,
    age,
    recent,
    upload,
    ids,
    setSender: (p?: Participant) => (noticeSender = p),
  };
}

describe("按保留设置删旧消息", () => {
  it("删超过期限的，连同全文索引、调用、IM 记录；最近一段和当前话题留着；用量账本不删", async () => {
    const t = setup();
    const old = Array.from({ length: 20 }, (_, index) =>
      t.say(t.rd, `旧消息 猕猴桃 ${index}`, { daysAgo: 40 }),
    );
    // 一条做完的任务：触发消息、回复一起删，调用记录也删
    const trigger = t.say(t.rd, "@helper 旧任务 猕猴桃", { daysAgo: 40 });
    const invocation = t.database.createInvocation({
      message: trigger,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(invocation.id, { status: "completed" });
    t.say(t.helper, "做完了 猕猴桃", { parent: trigger, daysAgo: 40 });
    t.db
      .prepare(
        `INSERT INTO agent_usage(turn_key, invocation_id, room_id, message_id, agent_id, agent_name, usage, created_at)
         VALUES('turn-1', ?, 'lab', ?, ?, 'helper', '{}', ?)`,
      )
      .run(invocation.id, trigger.id, t.helper.id, new Date().toISOString());
    t.db
      .prepare(
        "INSERT INTO im_links(message_id, connection_id, chat_id, direction, created_at) VALUES(?, 'c1', 'chat', 'in', ?)",
      )
      .run(old[0]!.id, new Date().toISOString());
    const younger = t.say(t.rd, "29 天前 猕猴桃", { daysAgo: 29 });
    t.recent();

    const fts = () =>
      t.db
        .prepare("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH '猕猴桃'")
        .pluck()
        .get() as number;
    expect(fts()).toBe(23);
    const preview = t.service.preview({
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all",
    });
    expect(preview).toMatchObject({ messages: 22, attachments: 0, skipped: 0 });

    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runDaily();

    const left = t.ids();
    expect(left).not.toContain(old[0]!.id);
    expect(left).not.toContain(trigger.id);
    expect(left).toContain(younger.id);
    // 22 条旧的没了，留下 29 天前那条、最近 100 条和一行提示
    expect(left).toHaveLength(1 + RETENTION_KEEP_RECENT + 1);
    expect(fts()).toBe(1);
    expect(t.database.getInvocation(invocation.id)).toBeUndefined();
    expect(t.db.prepare("SELECT COUNT(*) FROM agent_usage").pluck().get()).toBe(1);
    expect(t.db.prepare("SELECT COUNT(*) FROM im_links").pluck().get()).toBe(0);
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(22);
    expect(t.pruned[0]!.removedSeqs).toEqual(expect.arrayContaining([old[0]!.seq, trigger.seq]));
    expect(t.service.storage("lab").lastRun).toMatchObject({ messages: 22 });
  });

  it("删掉的地方留一行提示，一个房间只留一行：再删时挪过去、条数累加，不是每天冒一行新的", async () => {
    const t = setup();
    const first = Array.from({ length: 5 }, (_, index) =>
      t.say(t.rd, `40 天前 ${index}`, { daysAgo: 40 }),
    );
    const second = Array.from({ length: 3 }, (_, index) =>
      t.say(t.rd, `20 天前 ${index}`, { daysAgo: 20 }),
    );
    t.recent();
    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runDaily();
    const notices = () =>
      t.db
        .prepare("SELECT seq, content, created_at FROM messages WHERE kind = 'notice' ORDER BY seq")
        .all() as Array<{ seq: number; content: string; created_at: string }>;
    expect(notices()).toHaveLength(1);
    // 提示落在删掉的那段的末尾（最后一条删掉的 seq 和时间），不是排在最新
    expect(notices()[0]!.seq).toBe(first.at(-1)!.seq);
    expect(notices()[0]!.content).toMatch(/^已按房间设置（保留 30 天）删掉 .+之前的 5 条消息$/);
    const notice = t.pruned[0]!.notice!;
    expect(renderServerText(notice.text!, "en")).toMatch(
      /^Deleted 5 messages from before .+ under the room.s retention setting \(30 days\)$/,
    );

    // 第二天改成 7 天：又删了 3 条。旧提示删掉（seq 进 removedSeqs），新提示挪到新删到的地方，条数累加
    t.database.setRoomRetention("lab", { days: 7, scope: "all" });
    await t.service.runDaily();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.seq).toBe(second.at(-1)!.seq);
    expect(notices()[0]!.content).toMatch(/^已按房间设置（保留 7 天）删掉 .+之前的 8 条消息$/);
    expect(t.pruned[1]!.removedSeqs).toContain(first.at(-1)!.seq);
    expect(t.pruned[1]!.notice?.seq).toBe(second.at(-1)!.seq);

    // 没有新的可删：提示不动、不广播
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it("没结束的任务、等回执的、还在走的定时任务、挂着的申请所在的对话都不删", async () => {
    const pendingApproval = { id: "" };
    const t = setup({ protectedIds: [] });
    // 等人回答的任务：触发消息、Agent 的中途发言（同一条对话）都留着
    const waiting = t.say(t.rd, "@helper 等回答", { daysAgo: 40 });
    const waitingRun = t.database.createInvocation({
      message: waiting,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(waitingRun.id, { status: "waiting_human" });
    const question = t.say(t.helper, "要哪个？", { parent: waiting, daysAgo: 40 });
    // 做完了但还在等子任务回执
    const parentTask = t.say(t.rd, "@helper 等回执", { daysAgo: 40 });
    const parentRun = t.database.createInvocation({
      message: parentTask,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(parentRun.id, { status: "completed" });
    t.db.prepare("UPDATE invocations SET continuation = 'pending' WHERE id = ?").run(parentRun.id);
    // 还在走的定时任务登记时的那条
    const origin = t.say(t.rd, "@helper 每天提醒", { daysAgo: 40 });
    t.database.createSchedule({
      roomId: "lab",
      agent: t.helper,
      requester: t.rd,
      origin,
      clientId: "s1",
      task: "提醒",
      runAt: new Date(Date.now() + DAY).toISOString(),
      timeZone: "Asia/Shanghai",
    });
    // 内存里挂着的权限申请（库里看不出来）
    const approval = t.say(t.rd, "申请", { daysAgo: 40 });
    pendingApproval.id = approval.id;
    const plain = t.say(t.rd, "普通的旧消息", { daysAgo: 40 });
    t.recent();

    const pruner = new RoomPruner({
      database: t.database,
      attachments: t.attachments,
      protectedMessageIds: () => [pendingApproval.id],
      noticeSender: () => t.rd,
      pause: async () => undefined,
    });
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all" as const,
    };
    expect(pruner.preview(request)).toMatchObject({ messages: 1, skipped: 5 });
    const outcome = await pruner.prune(request);
    expect(outcome).toMatchObject({ messages: 1, skipped: 5 });
    const left = t.ids();
    for (const kept of [waiting, question, parentTask, origin, approval])
      expect(left).toContain(kept.id);
    expect(left).not.toContain(plain.id);

    // 回答完、回执到了、定时任务取消了、申请批了：下次就删
    t.database.updateInvocation(waitingRun.id, { status: "completed" });
    t.db
      .prepare("UPDATE invocations SET continuation = 'delivered' WHERE id = ?")
      .run(parentRun.id);
    t.db.prepare("UPDATE schedules SET status = 'cancelled'").run();
    pendingApproval.id = "";
    expect((await pruner.prune(request)).messages).toBe(5);
  });

  it("最近 100 条和当前话题的分隔线不删，哪怕都超过了期限", async () => {
    const t = setup();
    for (let index = 0; index < 10; index += 1) t.say(t.rd, `很早 ${index}`, { daysAgo: 60 });
    const topic = t.database.createMessage(t.rd, {
      content: "新话题",
      clientMessageId: "topic",
      kind: "topic",
    }).message;
    t.age(topic.id, 60);
    const afterTopic = Array.from({ length: 30 }, (_, index) =>
      t.say(t.rd, `话题里 ${index}`, { daysAgo: 60 }),
    );
    const outcome = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
    });
    // 当前话题只有 31 条（含分隔线）：比 100 少，整个话题都在最近一段里；话题之前的 10 条删
    expect(outcome.messages).toBe(10);
    const left = t.ids();
    expect(left).toContain(topic.id);
    for (const message of afterTopic) expect(left).toContain(message.id);

    // 话题里超过 100 条：只留最近 100 条（和分隔线）
    for (let index = 0; index < RETENTION_KEEP_RECENT + 20; index += 1)
      t.say(t.rd, `又一条 ${index}`, { daysAgo: 60 });
    const second = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
    });
    expect(second.messages).toBe(30 + 20);
    const remaining = t.db
      .prepare(
        "SELECT COUNT(*) FROM messages WHERE room_id = 'lab' AND kind IS NOT 'notice' AND kind IS NOT 'topic'",
      )
      .pluck()
      .get();
    expect(remaining).toBe(RETENTION_KEEP_RECENT);
    expect(t.ids()).toContain(topic.id);
  });

  it("只删群里同步来的：网页里的对话、派活、@ 机器人发进来的都留着", async () => {
    const t = setup();
    const synced = Array.from({ length: 6 }, (_, index) =>
      t.say(t.rd, `群里闲聊 ${index}`, { daysAgo: 40, passive: true }),
    );
    const web = t.say(t.rd, "网页里说的", { daysAgo: 40 });
    const mention = t.database.createMessage(t.rd, {
      content: "@helper 群里 @ 了机器人",
      clientMessageId: "mention",
      via: { channel: "feishu" },
    }).message;
    t.age(mention.id, 40);
    t.recent();
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "passive" as const,
    };
    expect(t.pruner.preview(request).messages).toBe(6);
    const outcome = await t.pruner.prune(request);
    expect(outcome.messages).toBe(6);
    const left = t.ids();
    for (const message of synced) expect(left).not.toContain(message.id);
    expect(left).toContain(web.id);
    expect(left).toContain(mention.id);
    expect(outcome.notice?.content).toMatch(/飞书群里同步来的 6 条消息，原消息还在飞书里$/);
  });

  it("手动删：提示写操作的人；不在房间里的人不留提示也照删", async () => {
    const t = setup();
    for (let index = 0; index < 4; index += 1) t.say(t.rd, `旧 ${index}`, { daysAgo: 10 });
    t.recent();
    const outcome = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
      by: t.rd,
    });
    expect(outcome.notice?.content).toMatch(/^rd 删掉了 .+之前的 4 条消息$/);
    // 接着按设置自动删了 2 条：不把 rd 手动删的算进来，也不把自动删的算到 rd 头上；还是只有一行
    for (let index = 0; index < 2; index += 1) t.say(t.rd, `又旧 ${index}`, { daysAgo: 10 });
    t.recent();
    const auto = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
      days: 7,
    });
    expect(auto.notice?.content).toMatch(/^已按房间设置（保留 7 天）删掉 .+之前的 2 条消息$/);
    expect(auto.removedSeqs).toContain(outcome.notice!.seq);
    expect(t.db.prepare("SELECT COUNT(*) FROM messages WHERE kind = 'notice'").pluck().get()).toBe(
      1,
    );
    t.setSender(undefined);
    t.say(t.rd, "又一条旧的", { daysAgo: 10 });
    t.recent();
    const second = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
    });
    expect(second.messages).toBe(1);
    expect(second.notice).toBeUndefined();
  });

  it("附件记录和没人引用的文件一起删；别的消息还用着的同一个文件留着", async () => {
    const t = setup();
    const shared = await t.upload("同一个文件");
    const own = await t.upload("只有旧消息用");
    const oldMessage = t.say(t.rd, "带附件的旧消息", {
      daysAgo: 40,
      onInsert: (id) => t.attachments.bind([shared.id, own.id], id),
    });
    const again = await t.upload("同一个文件");
    t.say(t.rd, "新消息也带了同一个文件", { onInsert: (id) => t.attachments.bind([again.id], id) });
    t.recent();
    const sharedPath = t.attachments.get(shared.id)!.filePath;
    const ownPath = t.attachments.get(own.id)!.filePath;
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all" as const,
    };
    expect(t.pruner.preview(request)).toMatchObject({ messages: 1, attachments: 2 });
    const outcome = await t.pruner.prune(request);
    expect(outcome).toMatchObject({ messages: 1, attachments: 2 });
    expect(outcome.freedAttachmentBytes).toBe(Buffer.byteLength("只有旧消息用"));
    expect(t.ids()).not.toContain(oldMessage.id);
    expect(t.attachments.get(own.id)).toBeUndefined();
    expect(existsSync(ownPath)).toBe(false);
    expect(existsSync(sharedPath)).toBe(true);
    expect(t.attachments.get(again.id)).toBeDefined();
  });

  it("默认只留 30 天、全部消息都删，新建的房间不用等；改成永久的不动；房间设置里看得到占用和默认值", async () => {
    const t = setup();
    for (let index = 0; index < 3; index += 1)
      t.say(t.rd, `旧 ${index}`, { daysAgo: 400, passive: true });
    t.say(t.rd, "旧的网页消息", { daysAgo: 400 });
    t.recent();
    const storage = t.service.storage("lab");
    expect(storage).toMatchObject({
      retention: { days: 30, scope: "all" },
      custom: false,
      defaultRetention: { days: 30, scope: "all" },
      groupSync: true,
      messages: 4 + RETENTION_KEEP_RECENT,
      passiveMessages: 3,
      attachmentQuotaBytes: 1024 * 1024,
    });
    // 升级以后新建的房间：没有缓冲
    expect(storage.startsAt).toBeUndefined();
    expect(t.database.retentionGrace("lab")).toBeUndefined();

    t.database.setRoomRetention("lab", { days: null, scope: "all" });
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);

    t.database.setRoomRetention("lab", null);
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(4);
  });
});

/** 升级前的库：先用这一版建好房间和消息，再把升级时才加的两列删掉，重新打开时就和从老版本升级一样 */
function legacyDatabase(
  build: (database: HiveDatabase) => void,
  extra?: (raw: InstanceType<typeof Database>) => void,
): () => HiveDatabase {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-grace-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.sqlite");
  const fresh = new HiveDatabase(file);
  build(fresh);
  fresh.close();
  const raw = new Database(file);
  raw.exec("ALTER TABLE rooms DROP COLUMN retention_from");
  raw.exec("ALTER TABLE rooms DROP COLUMN retention_notice");
  extra?.(raw);
  raw.close();
  return () => new HiveDatabase(file);
}

describe("升级前就有的房间先缓 7 天", () => {
  const oldRoom = (database: HiveDatabase) => {
    database.ensureRoom("lab", "rd");
    const rd = database.upsertParticipant({ roomId: "lab", username: "rd", type: "human" });
    for (let index = 0; index < 5; index += 1) {
      const { message } = database.createMessage(rd, {
        content: `40 天前 ${index}`,
        clientMessageId: `old-${index}`,
      });
      database
        .connection()
        .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 40 * DAY).toISOString(), message.id);
    }
    for (let index = 0; index < RETENTION_KEEP_RECENT; index += 1)
      database.createMessage(rd, { content: `新消息 ${index}`, clientMessageId: `new-${index}` });
  };

  it("升级当天、第 6 天不删，第 8 天删；房间设置里写着哪天开始；提示只说一次，重启也不再说", async () => {
    const open = legacyDatabase(oldRoom);
    const upgradedAt = Date.now();
    let clock = upgradedAt;
    const t = setup({ database: open(), now: () => clock });
    const from = t.database.retentionGrace("lab")!;
    expect(Math.abs(Date.parse(from) - upgradedAt - 7 * DAY)).toBeLessThan(60_000);

    t.service.announceGrace();
    // 建库时就有的 general 也是老房间，这里只看 lab
    const labNotices = () => t.notices.filter((notice) => notice.roomId === "lab");
    expect(labNotices()).toEqual([
      {
        roomId: "lab",
        text: expect.stringMatching(
          /^这个房间从 ?\d+月\d+日起只保留最近 30 天的消息，.+改成永久保留$/,
        ),
      },
    ]);
    expect(t.service.storage("lab").startsAt).toBe(new Date(from).toISOString());
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);

    // 再说一次、重启（重新打开库）都不再说
    t.service.announceGrace();
    expect(labNotices()).toHaveLength(1);
    t.database.close();
    const reopened = open();
    cleanups.push(() => reopened.close());
    expect(reopened.retentionNoticesDue()).toEqual([]);
    expect(reopened.retentionGrace("lab")).toBe(from);

    clock = upgradedAt + 6 * DAY;
    const later = setup({ database: reopened, now: () => clock });
    later.service.announceGrace();
    expect(later.notices).toHaveLength(0);
    await later.service.runDaily();
    expect(later.pruned).toHaveLength(0);

    clock = upgradedAt + 8 * DAY;
    expect(later.service.storage("lab").startsAt).toBeUndefined();
    await later.service.runDaily();
    expect(later.pruned).toHaveLength(1);
    expect(later.pruned[0]!.messages).toBe(5);
  });

  it("缓冲期里改成永久，到期也不删；改成别的天数就按改的来，不等到期", async () => {
    const open = legacyDatabase(oldRoom);
    const upgradedAt = Date.now();
    let clock = upgradedAt;
    const t = setup({ database: open(), now: () => clock });
    t.database.setRoomRetention("lab", { days: null, scope: "all" });
    expect(t.service.storage("lab").startsAt).toBeUndefined();
    clock = upgradedAt + 8 * DAY;
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);

    clock = upgradedAt;
    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runRoom("lab");
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(5);
  });

  it("归档的、已经改过设置的房间不说，也不再说；新建的房间没有缓冲", () => {
    const open = legacyDatabase((database) => {
      oldRoom(database);
      database.ensureRoom("shelf", "rd");
      database.upsertParticipant({ roomId: "shelf", username: "rd", type: "human" });
      database.updateRoom("shelf", { archived: true });
      database.ensureRoom("custom", "rd");
      database.upsertParticipant({ roomId: "custom", username: "rd", type: "human" });
      database.setRoomRetention("custom", { days: 90, scope: "all" });
    });
    const t = setup({ database: open() });
    t.service.announceGrace();
    // general 是建库时就有的老房间，照样说
    expect(t.notices.map((notice) => notice.roomId).sort()).toEqual(["general", "lab"]);
    expect(t.database.retentionNoticesDue()).toEqual([]);
    t.database.ensureRoom("fresh", "rd");
    expect(t.database.retentionGrace("fresh")).toBeUndefined();
    expect(t.service.storage("fresh").startsAt).toBeUndefined();
  });
});

describe("老推送记录", () => {
  it("删 30 天前已有结果的；每个连接序号最大的、还没发的、卡片还要更新的留着", () => {
    const t = setup();
    const insert = (
      id: string,
      fields: {
        status?: string;
        daysAgo?: number;
        seq?: number;
        messageId?: string;
        check?: object;
      },
    ) =>
      t.db
        .prepare(
          `INSERT INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, text, status, next_at,
             check_json, created_at, updated_at, sent_seq)
           VALUES(?, 'c1', ?, ?, 'chat', 'x', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          `event-${id}`,
          fields.messageId ?? null,
          fields.status ?? "sent",
          new Date().toISOString(),
          fields.check ? JSON.stringify(fields.check) : null,
          new Date(Date.now() - (fields.daysAgo ?? 40) * DAY).toISOString(),
          new Date(Date.now() - (fields.daysAgo ?? 40) * DAY).toISOString(),
          fields.seq ?? null,
        );
    const trigger = t.say(t.rd, "@helper 还在跑");
    const running = t.database.createInvocation({
      message: trigger,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(running.id, { status: "running" });
    const asked = t.say(t.rd, "@helper 问问题");
    const askRun = t.database.createInvocation({
      message: asked,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(askRun.id, { status: "waiting_human" });
    const question = t.say(t.helper, "选哪个", { parent: asked });

    insert("old-sent", { seq: 1 });
    insert("old-skipped", { status: "skipped" });
    insert("old-latest", { seq: 2 });
    insert("old-pending", { status: "pending" });
    insert("old-running-card", { messageId: trigger.id });
    insert("old-check-invocation", { check: { kind: "invocation", id: running.id } });
    insert("old-check-question", { check: { kind: "question", messageId: question.id } });
    insert("recent", { daysAgo: 3 });
    const removed = t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1000);
    expect(removed).toBe(2);
    const left = t.db.prepare("SELECT id FROM im_deliveries ORDER BY id").pluck().all();
    expect(left).toEqual([
      "old-check-invocation",
      "old-check-question",
      "old-latest",
      "old-pending",
      "old-running-card",
      "recent",
    ]);
    // 每批最多 limit 条
    t.database.updateInvocation(running.id, { status: "completed" });
    expect(t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1)).toBe(1);
    expect(t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1)).toBe(1);
    expect(t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1)).toBe(0);
  });

  it("消息删了，推它的记录一起删；每个连接序号最大的、还没发的留着", async () => {
    const t = setup();
    const first = t.say(t.rd, "旧消息一", { daysAgo: 40 });
    const second = t.say(t.rd, "旧消息二", { daysAgo: 40 });
    t.recent();
    const insert = (id: string, messageId: string, status: string, seq: number | null) =>
      t.db
        .prepare(
          `INSERT INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, text, status, next_at,
             created_at, updated_at, sent_seq)
           VALUES(?, 'c1', ?, ?, 'chat', 'x', ?, ?, ?, ?, ?)`,
        )
        .run(id, `event-${id}`, messageId, status, ...Array(3).fill(new Date().toISOString()), seq);
    insert("sent-1", first.id, "sent", 1);
    insert("skipped", first.id, "skipped", null);
    insert("pending", first.id, "pending", null);
    insert("sent-latest", second.id, "sent", 2);

    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runDaily();

    expect(t.database.getMessage(first.id)).toBeUndefined();
    expect(t.database.getMessage(second.id)).toBeUndefined();
    // 序号最大的那条删了，下一条推送的序号会从头数；还没发的是发送队列本身
    expect(t.db.prepare("SELECT id FROM im_deliveries ORDER BY id").pluck().all()).toEqual([
      "pending",
      "sent-latest",
    ]);
  });
});

describe("删了以后文件真的变小", () => {
  it("老库第一次打开时切到增量回收，删完按页还给磁盘", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-vacuum-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "hive.sqlite");
    // 改版前的库：auto_vacuum = 0
    const legacy = new Database(file);
    legacy.exec("CREATE TABLE filler(x TEXT)");
    legacy.close();
    const database = new HiveDatabase(file);
    cleanups.push(() => database.close());
    expect(database.vacuumMigration).toMatchObject({ ms: expect.any(Number) });
    expect(database.incrementalVacuum()).toBe(true);
    // 再打开不用再整理
    database.close();
    const reopened = new HiveDatabase(file);
    cleanups.push(() => reopened.close());
    expect(reopened.vacuumMigration).toBeUndefined();

    const attachments = new AttachmentStore(reopened.connection(), {
      dir: path.join(dir, "attachments"),
    });
    reopened.ensureRoom("lab", "rd");
    const rd = reopened.upsertParticipant({ roomId: "lab", username: "rd", type: "human" });
    const big = "长消息".repeat(2000);
    for (let index = 0; index < 400; index += 1) {
      const { message } = reopened.createMessage(rd, {
        content: `${big} ${index}`,
        clientMessageId: `m${index}`,
      });
      reopened
        .connection()
        .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 40 * DAY).toISOString(), message.id);
    }
    reopened.checkpoint();
    const pruner = new RoomPruner({
      database: reopened,
      attachments,
      noticeSender: () => rd,
      pause: async () => undefined,
    });
    const service = new RoomRetentionService({
      pruner,
      database: reopened,
      attachments,
      groupRoom: () => false,
      onPruned: () => undefined,
      attachmentQuotaBytes: 0,
      log: { info: () => undefined, warn: () => undefined },
      pause: async () => undefined,
    });
    const before = statSync(file).size;
    const result = await service.prune({
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all",
      by: rd,
    });
    expect(result.messages).toBe(400 - RETENTION_KEEP_RECENT);
    expect(reopened.freeBytes()).toBe(0);
    const after = statSync(file).size;
    expect(after).toBeLessThan(before / 2);
    expect(result.freedBytes).toBeGreaterThan(before / 2);
    expect(statSync(`${file}-wal`).size).toBe(0);
  });

  it("数据目录用量：数据库、附件、日志、其他分开算，各房间按附件大小排", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-usage-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "hive.sqlite");
    const database = new HiveDatabase(file);
    cleanups.push(() => database.close());
    const attachments = new AttachmentStore(database.connection(), {
      dir: path.join(dir, "attachments"),
    });
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(path.join(dir, "agent-logs"));
    writeFileSync(path.join(dir, "agent-logs", "a.log"), "x".repeat(1000));
    writeFileSync(path.join(dir, "models.json"), "y".repeat(300));
    database.ensureRoom("lab", "rd");
    await attachments.save({
      roomId: "lab",
      uploader: "rd",
      name: "a.bin",
      stream: Readable.from(Buffer.alloc(5000)),
      truncated: () => false,
    });
    const service = new RoomRetentionService({
      pruner: new RoomPruner({ database, attachments, noticeSender: () => undefined }),
      database,
      attachments,
      groupRoom: () => false,
      onPruned: () => undefined,
      attachmentQuotaBytes: 0,
      log: { info: () => undefined, warn: () => undefined },
    });
    const usage = await service.dataUsage(dir, file);
    expect(usage.attachments).toEqual({ bytes: 5000, files: 1 });
    expect(usage.logs.bytes).toBe(1000);
    expect(usage.other.bytes).toBe(300);
    expect(usage.database.bytes).toBeGreaterThan(0);
    expect(usage.total).toBe(usage.database.bytes + 5000 + 1000 + 300);
    expect(usage.rooms[0]).toMatchObject({ id: "lab", attachmentBytes: 5000 });
  });
});

describe("提示里的日期", () => {
  it("今年的只写月日，往年的带上年份", () => {
    const now = new Date(2026, 11, 5).getTime();
    expect(renderServerText(dateText(new Date(2026, 2, 1).toISOString(), now), "zh-CN")).toBe(
      "3月1日",
    );
    expect(renderServerText(dateText(new Date(2026, 2, 1).toISOString(), now), "en")).toBe("Mar 1");
    expect(renderServerText(dateText(new Date(2025, 11, 31).toISOString(), now), "zh-CN")).toBe(
      "2025年12月31日",
    );
  });
});
