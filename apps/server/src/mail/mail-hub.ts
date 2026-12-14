import { randomUUID } from "node:crypto";
import {
  MAIL_NOTICE_MAX_ITEMS,
  MAIL_PRESETS,
  MAIL_UNDO_DEPTH,
  mailAddressFits,
  serverText,
  stripUnsafeCharacters,
  zhText,
  type ConnectMailboxRequest,
  type Mailbox,
  type MailFlags,
  type MailLastMark,
  type MailMarkResult,
  type MailUnreadResponse,
  type MailMessageView,
  type MailNotice,
  type MailNotify,
  type Participant,
  type ServerText,
} from "@superhive/protocol";
import { HiveError } from "../database.js";
import type { MailStore, StoredMailbox } from "./mail-store.js";
import {
  MailError,
  MailWatcher,
  countUnread,
  isAuthFailure,
  markMail,
  readMail,
  readMailAttachment,
  readMailFlags,
  readMailView,
  searchMail,
  setMailFlags,
  sendMail,
  verifyMailAccount,
  type MailAccount,
  type MailClients,
  type MailDetail,
  type MailDraft,
  type MailMarkInput,
  type MailSearch,
  type MailSummary,
  type NewMail,
} from "./mailbox.js";

export type MailHubDeps = {
  store: MailStore;
  clients: MailClients;
  /** 沙箱预览：不连邮箱、不盯收件箱 */
  disabled?: boolean;
  getRoom(
    roomId: string,
  ): { id: string; name: string; archivedAt?: string | undefined } | undefined;
  findParticipant(roomId: string, username: string): Participant | undefined;
  /** 访客不能接邮箱，也不能当邮箱的主人 */
  isGuest(participant: Participant): boolean;
  /**
   * 以房主名义在提醒房间里发一条新邮件提醒（kind=mail，不唤醒 Agent）：
   * text 是完整的提醒原文（给 Agent、旧客户端），mail 是网页画邮件卡片用的结构化内容
   */
  postNotice(owner: Participant, text: ServerText, mail: MailNotice, clientMessageId: string): void;
  /** 推到房主的飞书 / 微信 */
  pushToOwner(ownerName: string, room: { id: string; name: string }, mail: MailNotice): void;
  log(message: string, detail?: unknown): void;
};

/** 删除房间时一个邮箱怎么处理：见 MailHub.roomDeletionPlan */
export type MailRoomDeletionStep =
  | { mailbox: StoredMailbox; action: "unlink"; rooms: string[] }
  | { mailbox: StoredMailbox; action: "notifyOff"; rooms: string[]; anchor: string }
  | { mailbox: StoredMailbox; action: "disconnect"; rooms: [] };

/** 一次最多逐封列几封；再多的只给条数 */
const NOTICE_MAX_LINES = MAIL_NOTICE_MAX_ITEMS;
/** 提醒里主题、发件人最多多少字：外人写的，不让一封信把提醒撑得很长 */
const NOTICE_FIELD_CHARS = 200;

/**
 * 邮件里写的 @ 不能变成房间里的提及：只换掉会被当成提及的（邮箱地址里的 @ 不动）；
 * 去掉控制字符和改变文字方向的字符，压成一行、限长（不切开代理对）
 */
function noticeField(text: string): string {
  const flat = stripUnsafeCharacters(text)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?<![A-Za-z0-9_.])@/g, "＠");
  const chars = [...flat];
  return chars.length > NOTICE_FIELD_CHARS
    ? `${chars.slice(0, NOTICE_FIELD_CHARS - 1).join("")}…`
    : flat;
}

/**
 * 邮箱连接器：绑定到一个房间。
 * - 收件箱有新邮件：在绑定的房间里以房主名义发一条提醒（不唤醒 Agent），同时推到房主的飞书 / 微信；
 * - 这个房间的 Agent 能按需搜邮件、读邮件；代发邮件要房主在房间里批准后才由服务端发出（见 app.ts）。
 */
/**
 * 一次改的已读（撤销用）。all：是不是整箱标的；unfinished：中途断了没标完，下一次整箱标已读算接着做（合在一起撤销）；
 * undone：撤销断在半路时，前面已经改回去的封数（changed 只剩还没改回去的，接着撤）
 */
type MarkRecord = {
  validity: string;
  changed: number[];
  all: boolean;
  unfinished: boolean;
  undone: number;
  view: MailLastMark;
};

export class MailHub {
  private readonly watchers = new Map<string, MailWatcher>();
  /**
   * 每个邮箱的监听代次：每次 watch / 停止都加一。等旧连接退出的空档里又来一次 watch（比如连点两次「重连」），
   * 先来的那次醒来发现代次变了就不再建监听，不会有两个监听、其中一个关不掉
   */
  private readonly generations = new Map<string, number>();
  /** 连接状态说明的结构化文案：只在内存里，重连后会重新报 */
  private readonly detailTexts = new Map<string, ServerText>();
  private closed = false;
  private started = false;
  /** 正在整批改已读的邮箱：同一个邮箱同时只做一批 */
  private readonly marking = new Set<string>();
  /**
   * 每个邮箱最近几次改的已读（整批的、Agent 指定几封的），撤销用，只在内存里。是个小栈，最多 MAIL_UNDO_DEPTH 条，
   * 最后一条是最近一次：撤销撤最上面那条，撤完露出更早的那次；Agent 改一两封不会把房主整箱标的那次挤掉。
   * 同一个栈里的 validity 都一样，收件箱重建过（UIDVALIDITY 变了）整个栈一起清掉
   */
  private readonly lastMarks = new Map<string, MarkRecord[]>();

  constructor(private readonly deps: MailHubDeps) {}

  get enabled(): boolean {
    return !this.deps.disabled;
  }

  start(): void {
    if (this.deps.disabled) return;
    this.started = true;
    for (const mailbox of this.deps.store.list()) this.spawnWatch(mailbox);
  }

  /** 网络代理改了：盯收件箱的长连接全部按新设置重连（搜索、读信、发信每次新开连接，本来就会用上） */
  reconnectAll(): void {
    if (!this.started || this.closed || this.deps.disabled) return;
    for (const mailbox of this.deps.store.list()) this.spawnWatch(mailbox);
  }

  /** 后台开始盯收件箱：出了意料之外的错只记日志，不变成未处理的 rejection */
  private spawnWatch(mailbox: StoredMailbox): void {
    void this.watch(mailbox).catch((error: unknown) => this.deps.log("mail watch crashed", error));
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.watchers.values()].map((watcher) => watcher.close()));
    this.watchers.clear();
  }

  list(): Mailbox[] {
    return this.deps.store.list().map((mailbox) => this.view(mailbox));
  }

  /** 这个房间能用的邮箱（Agent 的邮件工具只能用这些） */
  inRoom(roomId: string): StoredMailbox[] {
    return this.deps.store
      .list()
      .filter((mailbox) => mailbox.allRooms || mailbox.rooms.includes(roomId));
  }

  private view(mailbox: StoredMailbox): Mailbox {
    const text = this.detailTexts.get(mailbox.id);
    return {
      ...mailbox,
      roomName: this.deps.getRoom(mailbox.roomId)?.name ?? mailbox.roomId,
      // 已删除的房间不再列出
      rooms: mailbox.rooms.flatMap((id) => {
        const room = this.deps.getRoom(id);
        return room ? [{ id, name: room.name }] : [];
      }),
      ...(text && mailbox.detail === zhText(text) ? { detailText: text } : {}),
    };
  }

  private require(id: string): StoredMailbox {
    const mailbox = this.deps.store.get(id);
    if (!mailbox) throw new HiveError("MAIL_NOT_FOUND", serverText("error.mail.notFound"));
    return mailbox;
  }

  /** 房主本人（不是访客的人类成员）才能接邮箱、当邮箱的主人 */
  private owner(roomId: string, username: string): Participant {
    const owner = this.deps.findParticipant(roomId, username);
    if (!owner || owner.type !== "human" || this.deps.isGuest(owner)) {
      throw new HiveError("NOT_A_MEMBER", serverText("error.mail.ownerIdentity"));
    }
    return owner;
  }

  private liveRoom(roomId: string) {
    const room = this.deps.getRoom(roomId);
    if (!room || room.archivedAt) {
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFoundOrArchived"));
    }
    return room;
  }

  /** 填邮箱地址和授权码连接：先真的登录收信、发信，成功了才保存；同一个邮箱再连一次就是更新 */
  async connect(roomId: string, input: ConnectMailboxRequest): Promise<Mailbox> {
    if (this.deps.disabled) throw new HiveError("MAIL_DISABLED", serverText("error.mail.disabled"));
    const room = this.liveRoom(roomId);
    const owner = this.owner(room.id, input.ownerName);
    if (!mailAddressFits(input.channel, input.address)) {
      throw new HiveError(
        "MAIL_WRONG_PROVIDER",
        serverText("error.mail.wrongProvider", {
          address: input.address,
          domains: MAIL_PRESETS[input.channel].domains.join(", "),
        }),
      );
    }
    const account: MailAccount = {
      channel: input.channel,
      address: input.address,
      password: input.password,
    };
    let cursor;
    try {
      cursor = await verifyMailAccount(account, this.deps.clients);
    } catch (error) {
      if (error instanceof MailError) throw new HiveError("MAIL_LOGIN_FAILED", error.text);
      throw error;
    }
    const previous = this.deps.store.byAddress(input.address);
    const mailbox = this.deps.store.save({
      roomId: room.id,
      channel: input.channel,
      address: input.address,
      ownerName: owner.username,
      notify: input.notify ?? previous?.notify ?? "all",
      secret: input.password,
      cursor,
    });
    this.spawnWatch(mailbox);
    return this.view(mailbox);
  }

  update(
    id: string,
    patch: { roomId?: string; notify?: MailNotify; rooms?: string[]; allRooms?: boolean },
  ): Mailbox {
    const mailbox = this.require(id);
    if (patch.roomId && patch.roomId !== mailbox.roomId) {
      const room = this.liveRoom(patch.roomId);
      // 提醒以这个人的名义发：换到的房间里也得有他
      this.owner(room.id, mailbox.ownerName);
    }
    // 新加的可用房间必须存在、没归档
    for (const roomId of patch.rooms ?? []) {
      if (!mailbox.rooms.includes(roomId)) this.liveRoom(roomId);
    }
    return this.view(this.deps.store.update(id, patch)!);
  }

  async remove(id: string): Promise<void> {
    this.require(id);
    await this.stopWatching(id);
    this.detailTexts.delete(id);
    this.lastMarks.delete(id);
    this.deps.store.delete(id);
  }

  /**
   * 彻底删除房间时各邮箱怎么处理（删除前的预览和真正删除用同一份）：
   * - 只是可用房间之一：从可用房间里去掉（unlink）；
   * - 新邮件提醒发在这个房间：改成不提醒，挂到它别的可用房间名下（开给所有房间的挂到 fallback），
   *   不自动换个房间接着提醒，免得邮件内容出现在房主没选过的房间（notifyOff）；
   * - 只在这个房间可用：没地方用了，断开并删掉保存的授权码（disconnect）。
   */
  roomDeletionPlan(roomId: string, fallback: string): MailRoomDeletionStep[] {
    const steps: MailRoomDeletionStep[] = [];
    for (const mailbox of this.deps.store.list()) {
      const rooms = mailbox.rooms.filter((id) => id !== roomId);
      if (mailbox.roomId !== roomId) {
        if (!mailbox.allRooms && rooms.length < mailbox.rooms.length)
          steps.push({ mailbox, action: "unlink", rooms });
        continue;
      }
      const remaining = rooms
        .map((id) => this.deps.getRoom(id))
        .filter((room) => room !== undefined)
        // 没归档的优先
        .sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)));
      const anchor = mailbox.allRooms ? fallback : remaining[0]?.id;
      steps.push(
        anchor
          ? { mailbox, action: "notifyOff", rooms, anchor }
          : { mailbox, action: "disconnect", rooms: [] },
      );
    }
    return steps;
  }

  /** 预览里给房主看的：提醒改成不提醒的、会断开的邮箱地址，以及只是不再在这里可用的个数 */
  roomDeletionPreview(roomId: string, fallback: string) {
    const steps = this.roomDeletionPlan(roomId, fallback);
    // 本来就不提醒的，对房主来说只是不再在这个房间可用
    const quiet = (step: MailRoomDeletionStep) =>
      step.action === "notifyOff" && step.mailbox.notify === "off";
    return {
      unlinked: steps.filter((step) => step.action === "unlink" || quiet(step)).length,
      notifyOff: steps
        .filter((step) => step.action === "notifyOff" && !quiet(step))
        .map((step) => step.mailbox.address),
      disconnected: steps
        .filter((step) => step.action === "disconnect")
        .map((step) => step.mailbox.address),
    };
  }

  /**
   * 在删除房间的事务里调用：只改库，返回断开的邮箱。事务提交后再用 forget 停掉它们的收件箱监听
   * （监听这期间收到新邮件也只会查不到邮箱、什么都不发）
   */
  applyRoomDeletion(roomId: string, fallback: string): string[] {
    const disconnected: string[] = [];
    for (const step of this.roomDeletionPlan(roomId, fallback)) {
      if (step.action === "disconnect") {
        this.deps.store.delete(step.mailbox.id);
        disconnected.push(step.mailbox.id);
      } else if (step.action === "notifyOff") {
        this.deps.store.update(step.mailbox.id, {
          roomId: step.anchor,
          notify: "off",
          rooms: step.rooms,
        });
      } else {
        this.deps.store.update(step.mailbox.id, { rooms: step.rooms });
      }
    }
    return disconnected;
  }

  /** 库里已经删掉的邮箱：停掉监听、忘掉状态说明 */
  async forget(ids: string[]): Promise<void> {
    await Promise.allSettled(ids.map((id) => this.stopWatching(id)));
    for (const id of ids) {
      this.detailTexts.delete(id);
      this.lastMarks.delete(id);
    }
  }

  /** 状态不对时（比如授权码失效后在邮箱里重新开了服务）手动再连一次 */
  async reconnect(id: string): Promise<Mailbox> {
    const mailbox = this.require(id);
    this.spawnWatch(mailbox);
    return this.view(this.deps.store.get(id)!);
  }

  /* ---------- Agent 的邮件工具 ---------- */

  /** 保存的授权码：解不开（密钥文件丢了、数据目录搬过）时返回 undefined，并把邮箱标成要更新授权码 */
  private secretOf(mailbox: StoredMailbox): string | undefined {
    try {
      return this.deps.store.secretOf(mailbox.id);
    } catch (error) {
      this.deps.log("mail secret unreadable", error);
      this.setStatus(mailbox.id, "error", serverText("error.mail.secretUnreadable"));
      return undefined;
    }
  }

  private account(mailbox: StoredMailbox): MailAccount {
    const password = this.secretOf(mailbox);
    if (password === undefined)
      throw new HiveError("MAIL_FAILED", serverText("error.mail.secretUnreadable"));
    return { channel: mailbox.channel, address: mailbox.address, password };
  }

  /** 工具里没指定 mailbox 时：房间只接了一个就用它 */
  pick(roomId: string, address?: string): StoredMailbox {
    const mailboxes = this.inRoom(roomId);
    if (!mailboxes.length) throw new HiveError("MAIL_NONE", serverText("error.mail.noMailbox"));
    if (address) {
      const found = mailboxes.find((item) => item.address === address.trim().toLowerCase());
      if (found) return found;
    } else if (mailboxes.length === 1) {
      return mailboxes[0]!;
    }
    throw new HiveError(
      "MAIL_WHICH",
      serverText("error.mail.whichMailbox", {
        list: mailboxes.map((item) => item.address).join(", "),
      }),
    );
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof MailError) {
        // 找不到信、收件箱重建过、没有这个附件：网页要分得出来（显示「已不在收件箱」而不是连接失败）
        const code =
          error.text.key === "error.mail.messageNotFound" ||
          error.text.key === "error.mail.attachmentNotFound"
            ? "MAIL_MESSAGE_NOT_FOUND"
            : error.text.key === "error.mail.messageMoved" ||
                error.text.key === "error.mail.markValidity"
              ? "MAIL_MESSAGE_MOVED"
              : "MAIL_FAILED";
        throw new HiveError(code, error.text);
      }
      throw error;
    }
  }

  search(mailbox: StoredMailbox, input: MailSearch): Promise<MailSummary[]> {
    return this.run(() => searchMail(this.account(mailbox), this.deps.clients, input));
  }

  read(
    mailbox: StoredMailbox,
    input: { id: string; folder?: "inbox" | "sent" | undefined },
  ): Promise<MailDetail> {
    return this.run(() => readMail(this.account(mailbox), this.deps.clients, input));
  }

  /* ---------- 网页看全文、标已读 / 星标（只给房主，路由那边已经 adminOnly） ---------- */

  /** 整封邮件（只读、不改已读）；validity 来自提醒，收件箱重建过就不认 */
  async message(
    mailbox: StoredMailbox,
    input: { id: string; validity?: string | undefined },
  ): Promise<MailMessageView> {
    const view = await this.run(() =>
      readMailView(this.account(mailbox), this.deps.clients, input),
    );
    return { mailbox: mailbox.address, ...view };
  }

  attachment(
    mailbox: StoredMailbox,
    input: { id: string; index: number; validity?: string | undefined },
  ): Promise<{ name: string; contentType: string; content: Buffer }> {
    return this.run(() => readMailAttachment(this.account(mailbox), this.deps.clients, input));
  }

  flags(
    mailbox: StoredMailbox,
    input: { ids: string[]; validity?: string | undefined },
  ): Promise<{ validity: string; flags: Record<string, MailFlags | null> }> {
    return this.run(() => readMailFlags(this.account(mailbox), this.deps.clients, input));
  }

  setFlags(
    mailbox: StoredMailbox,
    input: {
      id: string;
      validity?: string | undefined;
      seen?: boolean | undefined;
      flagged?: boolean | undefined;
    },
  ): Promise<MailFlags> {
    return this.run(() => setMailFlags(this.account(mailbox), this.deps.clients, input));
  }

  /* ---------- 整个收件箱标为已读、撤销 ---------- */

  /** 收件箱现在有几封未读（只读），带上这台 Server 记得的上一次改的已读 */
  async unread(mailbox: StoredMailbox): Promise<MailUnreadResponse> {
    const result = await this.run(() => countUnread(this.account(mailbox), this.deps.clients));
    const last = this.topMark(mailbox.id);
    // 收件箱重建过：记下的邮件 id 已经对不上，撤销不了，整个栈都不再记得
    if (last && last.validity !== result.validity) this.lastMarks.delete(mailbox.id);
    return {
      ...result,
      ...(last && last.validity === result.validity ? { lastMark: last.view } : {}),
    };
  }

  /** 最近一次改的已读（撤销用，栈顶那条）：只在内存里，Server 重启后就不记得了；收件箱重建过的不算 */
  lastMark(mailbox: StoredMailbox): (MailLastMark & { validity: string }) | undefined {
    const last = this.topMark(mailbox.id);
    return last ? { ...last.view, validity: last.validity } : undefined;
  }

  private topMark(id: string): MarkRecord | undefined {
    return this.lastMarks.get(id)?.at(-1);
  }

  /** 换掉栈顶那条（接着标完的、撤销断在半路的）；没给 record 就弹掉栈顶（撤销做完了） */
  private replaceTopMark(id: string, record?: MarkRecord): void {
    const stack = (this.lastMarks.get(id) ?? []).slice(0, -1);
    if (record) stack.push(record);
    if (stack.length > 0) this.lastMarks.set(id, stack);
    else this.lastMarks.delete(id);
  }

  /**
   * 新记录的时间：比栈顶那条晚，同一毫秒里连着改两次也不会一样（网页撤销带着 at 认是哪一次，一样就分不出来）
   */
  private stamp(id: string): string {
    const top = this.topMark(id);
    const after = top ? Date.parse(top.view.at) + 1 : 0;
    return new Date(Math.max(Date.now(), after)).toISOString();
  }

  /** 新的一次压到栈顶，最多留 MAIL_UNDO_DEPTH 条；收件箱重建过（validity 变了）的旧记录一起丢掉 */
  private pushMark(id: string, record: MarkRecord): void {
    const stack = (this.lastMarks.get(id) ?? []).filter(
      (item) => item.validity === record.validity,
    );
    stack.push(record);
    this.lastMarks.set(id, stack.slice(-MAIL_UNDO_DEPTH));
  }

  /**
   * 整批改已读（网页的「全部标为已读」、撤销，Agent 的 hive_mail_mark）。同一个邮箱同时只做一批；
   * 改好了的记下来（压到栈顶），撤销时把栈顶那次改回去、弹掉，下一次撤销撤更早的那次。
   * at：撤销时人看到的是哪一次（网页显示的 lastMark.at）；栈顶已经换了就不撤，免得撤到人没看到的那次
   */
  async mark(
    mailbox: StoredMailbox,
    input: Omit<MailMarkInput, "uids" | "seen"> & {
      seen?: boolean;
      uids?: readonly number[];
      undo?: boolean;
      at?: string;
      /** 谁做的：Agent 代做时写它的名字 */
      agent?: string;
    },
  ): Promise<MailMarkResult> {
    if (this.marking.has(mailbox.id)) {
      throw new HiveError("MAIL_BUSY", serverText("error.mail.markBusy"));
    }
    const last = this.topMark(mailbox.id);
    if (input.undo && !last) {
      throw new HiveError("MAIL_NOTHING_TO_UNDO", serverText("error.mail.markNothingToUndo"));
    }
    if (input.undo && input.at !== undefined && last?.view.at !== input.at) {
      throw new HiveError("MAIL_UNDO_CHANGED", serverText("error.mail.markUndoChanged"));
    }
    const plan: MailMarkInput =
      input.undo && last
        ? { seen: !last.view.seen, uids: last.changed, validity: last.validity }
        : {
            seen: input.seen ?? true,
            ...(input.all ? { all: input.all } : {}),
            ...(input.uids ? { uids: input.uids } : {}),
            ...(input.validity ? { validity: input.validity } : {}),
            ...(input.batchSize ? { batchSize: input.batchSize } : {}),
          };
    this.marking.add(mailbox.id);
    try {
      const outcome = await this.run(() =>
        markMail(this.account(mailbox), this.deps.clients, plan),
      ).catch((error: unknown) => {
        // 收件箱重建过：记下的邮件 id 对不上了，栈里哪一次都撤不成，整个栈都不再记得
        if (input.undo && error instanceof HiveError && error.code === "MAIL_MESSAGE_MOVED") {
          this.lastMarks.delete(mailbox.id);
        }
        throw error;
      });
      const { changed, pending, ...rest } = outcome;
      if (input.undo && last) {
        // 撤销撤栈顶那一次：撤完弹掉，露出更早的那次。断在半路时栈顶留下还没改回去的，接着撤；
        // 封数连上前面几次已经改回去的（人眼里是同一次撤销）
        const previous = last.undone;
        if (outcome.error && pending.length > 0) {
          this.replaceTopMark(mailbox.id, {
            ...last,
            changed: pending,
            unfinished: false,
            undone: previous + outcome.done,
            view: {
              ...last.view,
              done: pending.length,
              at: this.stamp(mailbox.id),
              undoStopped: true,
            },
          });
        } else {
          this.replaceTopMark(mailbox.id);
        }
        return {
          mailbox: mailbox.address,
          ...rest,
          ...(previous
            ? { total: previous + outcome.total, done: previous + outcome.done, previous }
            : {}),
        };
      }
      // 栈顶那次整箱标已读没标完，这次接着标（网页的「接着标」、Agent 再调一次）：人眼里是同一次，
      // 换掉栈顶、封数合计，撤销时连前面标好的一起改回去
      const resumed =
        input.all &&
        last?.all &&
        last.unfinished &&
        last.validity === outcome.validity &&
        last.view.seen === outcome.seen
          ? last
          : undefined;
      if (resumed) {
        const merged = [...new Set([...resumed.changed, ...changed])].sort((a, b) => a - b);
        this.replaceTopMark(mailbox.id, {
          validity: outcome.validity,
          changed: merged,
          all: true,
          unfinished: Boolean(outcome.error),
          undone: 0,
          view: {
            seen: outcome.seen,
            done: merged.length,
            at: this.stamp(mailbox.id),
            ...(input.agent ? { agent: input.agent } : {}),
          },
        });
        const previous = resumed.changed.length;
        return {
          mailbox: mailbox.address,
          ...rest,
          total: previous + outcome.total,
          done: merged.length,
          previous,
        };
      }
      if (changed.length > 0) {
        this.pushMark(mailbox.id, {
          validity: outcome.validity,
          changed,
          all: Boolean(input.all),
          unfinished: Boolean(outcome.error),
          undone: 0,
          view: {
            seen: outcome.seen,
            done: outcome.done,
            at: this.stamp(mailbox.id),
            ...(input.agent ? { agent: input.agent } : {}),
          },
        });
      }
      return { mailbox: mailbox.address, ...rest };
    } finally {
      this.marking.delete(mailbox.id);
    }
  }

  /** 按 id 取邮箱（网页的看全文、标记接口用） */
  get(id: string): StoredMailbox {
    return this.require(id);
  }

  /** 只在房主批准之后调用 */
  send(mailbox: StoredMailbox, draft: MailDraft): Promise<{ messageId: string }> {
    return this.run(() => sendMail(this.account(mailbox), this.deps.clients, draft));
  }

  /* ---------- 盯收件箱 ---------- */

  private setStatus(id: string, status: Mailbox["status"], detail?: ServerText): void {
    if (detail) this.detailTexts.set(id, detail);
    else this.detailTexts.delete(id);
    this.deps.store.setStatus(id, status, detail ? zhText(detail) : undefined);
  }

  private nextGeneration(id: string): number {
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    return generation;
  }

  private async stopWatching(id: string): Promise<void> {
    this.nextGeneration(id);
    const watcher = this.watchers.get(id);
    this.watchers.delete(id);
    await watcher?.close();
  }

  private async watch(mailbox: StoredMailbox): Promise<void> {
    if (this.closed || this.deps.disabled) return;
    const previous = this.watchers.get(mailbox.id);
    this.watchers.delete(mailbox.id);
    const generation = this.nextGeneration(mailbox.id);
    await previous?.close();
    // 等旧连接退出时又有人 watch 或停止了这个邮箱、或邮箱已经断开：这次作废
    if (this.closed || this.generations.get(mailbox.id) !== generation) return;
    if (!this.deps.store.get(mailbox.id)) return;
    const password = this.secretOf(mailbox);
    if (!password) return;
    const watcher = new MailWatcher(
      { channel: mailbox.channel, address: mailbox.address, password },
      {
        get: () => this.deps.store.cursorOf(mailbox.id),
        set: (cursor) => this.deps.store.setCursor(mailbox.id, cursor),
      },
      this.deps.clients,
      {
        onMail: (mails, validity) => {
          if (this.watchers.get(mailbox.id) !== watcher) return;
          try {
            this.announce(mailbox.id, mails, validity);
          } catch (error) {
            this.deps.log("mail notice failed", error);
          }
        },
        onStatus: (status, detail) => {
          if (this.watchers.get(mailbox.id) === watcher) this.setStatus(mailbox.id, status, detail);
        },
      },
      this.deps.log,
    );
    this.watchers.set(mailbox.id, watcher);
    this.setStatus(mailbox.id, "connecting");
    try {
      await watcher.start();
    } catch (error) {
      if (this.watchers.get(mailbox.id) !== watcher) return;
      this.watchers.delete(mailbox.id);
      await watcher.close();
      this.setStatus(
        mailbox.id,
        "error",
        error instanceof MailError ? error.text : serverText("error.mail.authFailed"),
      );
      if (!isAuthFailure(error)) this.deps.log("mail watch failed", error);
    }
  }

  /** 新邮件提醒：发到绑定的房间（不唤醒 Agent），再推到房主的飞书 / 微信 */
  private announce(id: string, mails: NewMail[], validity?: string): void {
    const mailbox = this.deps.store.get(id);
    if (!mailbox) return;
    this.deps.store.touchMail(id);
    if (mailbox.notify === "off") return;
    const room = this.deps.getRoom(mailbox.roomId);
    if (!room || room.archivedAt) return;
    const mail = noticeMail(mailbox.address, mails, validity);
    const owner = this.deps.findParticipant(room.id, mailbox.ownerName);
    if (owner?.type === "human") {
      this.deps.postNotice(
        owner,
        noticeText(mailbox.address, mails),
        mail,
        `mail-${id}-${mails.at(-1)!.id}-${randomUUID()}`,
      );
    }
    // 推到飞书 / 微信的是给人看的卡片和文字，从同一份结构化提醒按连接的语言画
    this.deps.pushToOwner(mailbox.ownerName, { id: room.id, name: room.name }, mail);
  }
}

/** ISO 时间；邮件头里的日期写坏了就不带 */
function noticeDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/** 网页画邮件卡片用的结构化提醒：和 noticeText 同样清洗、限长，新到的在前，最多逐封列 10 封 */
export function noticeMail(address: string, mails: NewMail[], validity?: string): MailNotice {
  const shown = mails.slice(-NOTICE_MAX_LINES).reverse();
  return {
    mailbox: address,
    mails: shown.map((mail) => {
      const fromName = noticeField(mail.fromName ?? "");
      const fromAddress = noticeField(mail.fromAddress ?? "");
      const snippet = noticeField(mail.snippet);
      const date = noticeDate(mail.date);
      return {
        id: mail.id,
        // 只有地址没有名字的旧数据：拿整段 from 当名字
        ...(fromName
          ? { fromName }
          : !fromAddress && mail.from
            ? { fromName: noticeField(mail.from) }
            : {}),
        ...(fromAddress ? { fromAddress } : {}),
        subject: noticeField(mail.subject),
        ...(snippet ? { snippet } : {}),
        ...(date ? { date } : {}),
        ...(mail.hasAttachments ? { hasAttachments: true } : {}),
        ...(mail.senderAuthFailed ? { forged: true } : {}),
      };
    }),
    ...(mails.length > shown.length ? { more: mails.length - shown.length } : {}),
    ...(validity && /^\d{1,20}$/.test(validity) ? { validity } : {}),
  };
}

export function noticeText(address: string, mails: NewMail[]): ServerText {
  if (mails.length === 1) {
    const mail = mails[0]!;
    return serverText("mail.notice", {
      mailbox: address,
      id: mail.id,
      from: noticeField(mail.from),
      forged: mail.senderAuthFailed ? serverText("mail.noticeForged") : "",
      subject: noticeField(mail.subject || "-"),
      snippet: mail.snippet ? `\n\n${noticeField(mail.snippet)}` : "",
    });
  }
  const shown = mails.slice(-NOTICE_MAX_LINES);
  // 发件人认证失败的在行首标 ⚠️（多封时没地方写一句话的说明）
  const lines = shown.map(
    (mail) =>
      `${mail.senderAuthFailed ? "⚠️ " : ""}${mail.id} · ${noticeField(mail.from)} · ${noticeField(mail.subject || "-")}`,
  );
  if (mails.length > shown.length) lines.unshift(`…（+${mails.length - shown.length}）`);
  return serverText("mail.noticeMany", {
    mailbox: address,
    count: mails.length,
    lines: lines.join("\n"),
  });
}
