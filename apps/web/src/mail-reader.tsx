import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import {
  MAIL_FLAGS_MAX_IDS,
  MAIL_OPEN_PARAMS,
  parseMailOpenQuery,
  splitMailQuote,
  type MailAttachmentView,
  type MailFlags,
  type MailFlagsResponse,
  type MailMessageView,
  type MailNotice,
  type MailOpenTarget,
} from "@superhive/protocol";
import { AppDialog } from "./app-dialog";
import { Icon } from "./app-icons";
import { avatarHueStyle } from "./avatar";
import { Button, IconButton } from "./button";
import { formatBytes } from "./attachments";
import { getLocale, t } from "./i18n";
import {
  MailApiError,
  downloadMailAttachment,
  fetchMailFlags,
  fetchMailMessage,
  fetchMailboxes,
  onMailFlagsChanged,
  setMailFlags,
} from "./mail-api";
import { MAIL_FRAME_SANDBOX, prepareMailHtml } from "./mail-html";
import { setMailRemoteImagesEnabled, useMailRemoteImages } from "./mail-images-preference";
import { SettingsSwitch } from "./settings-switch";
import { Tooltip } from "./tooltip";

/**
 * 房间里新邮件卡片的「看全文」和「已读 / 星标」：只给房主（访客、分享导出的卡片照旧只有摘要）。
 *
 * - 标记以邮箱服务器上的为准：卡片出现在列表里时查一次（同一个邮箱的几张卡片合成一次请求，
 *   一分钟内不重复查），打开阅读视图时再取一次；在别的邮件客户端改过的，下次看到卡片就对上了。
 * - 改标记先在界面上改掉，服务器回来以它的结果为准；失败就改回去，在按钮旁边写原因。
 * - 打开全文就标成已读（和常见的邮件客户端一样），可以再「标为未读」。
 *   Agent 用 hive_mail_read 读信不会改已读：服务端只读打开收件箱、用 BODY.PEEK 取正文。
 * - 阅读视图是弹层：长邮件在弹层里滚动，不把房间时间线撑开、不让列表跳；HTML 邮件放进 sandbox iframe，见 mail-html.ts。
 */

export type MailFlagState = {
  /** 服务器上的已读、星标；null：这封已经不在收件箱里了；undefined：还没查到（或查失败了） */
  flags?: MailFlags | null;
  loading: boolean;
  /** 正在把改动写回服务器 */
  saving: boolean;
  /** 上一次改标记失败的原因 */
  error?: string;
};

export type MailStoreApi = {
  mailboxes(): Promise<Array<{ id: string; address: string }>>;
  flags(mailboxId: string, ids: string[], validity?: string): Promise<MailFlagsResponse>;
  setFlags(
    mailboxId: string,
    id: string,
    patch: Partial<MailFlags> & { validity?: string },
  ): Promise<MailFlags>;
  now(): number;
};

/** 卡片上的标记查过之后，多久之内再出现不重查 */
const FLAGS_FRESH_MS = 60_000;
/** 邮箱列表多久之内找不到某个地址不重新拉 */
const MAILBOXES_FRESH_MS = 30_000;
/** 同时出现的几张卡片攒一下再一起查 */
const FLAGS_BATCH_MS = 40;

const EMPTY: MailFlagState = { loading: false, saving: false };

/** 卡片和阅读视图共用的标记状态（不放进 React state：只让用到它的卡片重画） */
export class MailFlagStore {
  private entries = new Map<string, MailFlagState>();
  private fetchedAt = new Map<string, number>();
  /** 每张卡片查标记时带的 UIDVALIDITY：整批改过以后按原样重新查 */
  private validities = new Map<string, string | undefined>();
  private listeners = new Set<() => void>();
  private pending = new Map<string, { mailbox: string; validity?: string; ids: Set<string> }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private addresses: Map<string, string> | undefined;
  private addressesAt = 0;
  private addressesLoading: Promise<Map<string, string> | undefined> | undefined;
  private version = 0;

  constructor(private readonly api: MailStoreApi) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  private key(mailbox: string, id: string): string {
    return `${mailbox.toLowerCase()}\n${id}`;
  }

  state(mailbox: string, id: string): MailFlagState {
    return this.entries.get(this.key(mailbox, id)) ?? EMPTY;
  }

  private update(mailbox: string, id: string, patch: Partial<MailFlagState>): void {
    const key = this.key(mailbox, id);
    this.entries.set(key, { ...(this.entries.get(key) ?? EMPTY), ...patch });
  }

  /** 服务器上的结果（阅读视图取到整封时也用它） */
  apply(mailbox: string, id: string, flags: MailFlags | null): void {
    this.update(mailbox, id, { flags, loading: false });
    this.fetchedAt.set(this.key(mailbox, id), this.api.now());
    this.emit();
  }

  /** 邮箱地址 → 邮箱 id；连接已经断开（列表里没有）返回 undefined */
  async mailboxId(address: string): Promise<string | undefined> {
    const normalized = address.toLowerCase();
    const cached = this.addresses?.get(normalized);
    if (cached) return cached;
    if (this.addresses && this.api.now() - this.addressesAt < MAILBOXES_FRESH_MS) return undefined;
    return (await this.loadMailboxes())?.get(normalized);
  }

  /** 卡片要知道这个邮箱还接着没有：断开了就不给「看全文」和标记 */
  mailboxStatus(address: string): "unknown" | "connected" | "missing" {
    if (!this.addresses) return "unknown";
    return this.addresses.has(address.toLowerCase()) ? "connected" : "missing";
  }

  loadMailboxes(): Promise<Map<string, string> | undefined> {
    this.addressesLoading ??= this.api
      .mailboxes()
      .then(
        (list) => {
          this.addresses = new Map(list.map((item) => [item.address.toLowerCase(), item.id]));
          this.addressesAt = this.api.now();
          return this.addresses;
        },
        () => this.addresses,
      )
      .finally(() => {
        this.addressesLoading = undefined;
        this.emit();
      });
    return this.addressesLoading;
  }

  /** 卡片出现时查标记：同一邮箱、同一 validity 的攒一批，一分钟内查过的、正在改的不再查 */
  request(mailbox: string, ids: string[], validity?: string): void {
    const now = this.api.now();
    let added = false;
    for (const id of ids) {
      const key = this.key(mailbox, id);
      this.validities.set(key, validity);
      const entry = this.entries.get(key);
      if (entry?.loading || entry?.saving) continue;
      if (now - (this.fetchedAt.get(key) ?? -Infinity) < FLAGS_FRESH_MS) continue;
      const group = `${mailbox.toLowerCase()}\n${validity ?? ""}`;
      const batch = this.pending.get(group) ?? {
        mailbox,
        ...(validity ? { validity } : {}),
        ids: new Set<string>(),
      };
      batch.ids.add(id);
      this.pending.set(group, batch);
      this.update(mailbox, id, { loading: true });
      added = true;
    }
    if (!added) return;
    this.emit();
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, FLAGS_BATCH_MS);
  }

  private async flush(): Promise<void> {
    const batches = [...this.pending.values()];
    this.pending.clear();
    await Promise.all(
      batches.map(async (batch) => {
        const ids = [...batch.ids];
        const done = (id: string, flags?: MailFlags | null) => {
          if (flags === undefined) this.update(batch.mailbox, id, { loading: false });
          else {
            this.update(batch.mailbox, id, { flags, loading: false });
            this.fetchedAt.set(this.key(batch.mailbox, id), this.api.now());
          }
        };
        const mailboxId = await this.mailboxId(batch.mailbox);
        if (!mailboxId) {
          ids.forEach((id) => done(id));
          return;
        }
        for (let start = 0; start < ids.length; start += MAIL_FLAGS_MAX_IDS) {
          const chunk = ids.slice(start, start + MAIL_FLAGS_MAX_IDS);
          try {
            const result = await this.api.flags(mailboxId, chunk, batch.validity);
            chunk.forEach((id) => done(id, result.flags[id] ?? null));
          } catch {
            // 连不上邮箱：不显示状态（不瞎猜），按钮照样能点，点了再报错
            chunk.forEach((id) => done(id));
          }
        }
      }),
    );
    this.emit();
  }

  /**
   * 这个邮箱的已读被整批改了（「全部标为已读」、撤销、Agent 的 hive_mail_mark）：
   * 已经出现过的卡片不等一分钟，马上按各自的 validity 重新查一次
   */
  refresh(mailbox: string): void {
    const prefix = `${mailbox.toLowerCase()}\n`;
    const groups = new Map<string, { validity: string | undefined; ids: string[] }>();
    for (const key of this.entries.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.fetchedAt.delete(key);
      const validity = this.validities.get(key);
      const group = groups.get(validity ?? "") ?? { validity, ids: [] };
      group.ids.push(key.slice(prefix.length));
      groups.set(validity ?? "", group);
    }
    for (const group of groups.values()) this.request(mailbox, group.ids, group.validity);
  }

  /** 改已读 / 星标：先改界面，服务器回来以它为准；失败改回去并记下原因 */
  async change(
    mailbox: string,
    id: string,
    validity: string | undefined,
    patch: Partial<MailFlags>,
  ): Promise<void> {
    const before = this.state(mailbox, id);
    const previous = before.flags;
    this.update(mailbox, id, {
      saving: true,
      error: undefined,
      ...(previous ? { flags: { ...previous, ...patch } } : {}),
    });
    this.emit();
    try {
      const mailboxId = await this.mailboxId(mailbox);
      if (!mailboxId) throw new Error(t("这个邮箱已经断开，到左侧「连接器」里重新接上就能用。"));
      const flags = await this.api.setFlags(mailboxId, id, {
        ...patch,
        ...(validity ? { validity } : {}),
      });
      this.update(mailbox, id, { flags, saving: false });
      this.fetchedAt.set(this.key(mailbox, id), this.api.now());
    } catch (error) {
      const gone = error instanceof MailApiError && error.gone;
      this.update(mailbox, id, {
        saving: false,
        ...(gone ? { flags: null } : previous === undefined ? {} : { flags: previous }),
        ...(gone ? {} : { error: error instanceof Error ? error.message : String(error) }),
      });
    }
    this.emit();
  }
}

type MailReaderContextValue = {
  store: MailFlagStore;
  open(target: MailOpenTarget): void;
};

const MailReaderContext = createContext<MailReaderContextValue | undefined>(undefined);

/** 房主才有：提供标记状态和阅读视图；访客、没登录时只渲染 children */
export function MailReaderProvider({
  base,
  token,
  enabled,
  children,
}: {
  base: string;
  token: string | undefined;
  /** 房主本人（不是访客）才开 */
  enabled: boolean;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<MailOpenTarget>();
  const store = useMemo(
    () =>
      enabled && token
        ? new MailFlagStore({
            mailboxes: () => fetchMailboxes(base, token).then((result) => result.mailboxes),
            flags: (mailboxId, ids, validity) =>
              fetchMailFlags(base, token, mailboxId, ids, validity),
            setFlags: (mailboxId, id, patch) => setMailFlags(base, token, mailboxId, id, patch),
            now: () => Date.now(),
          })
        : undefined,
    [base, token, enabled],
  );
  // 邮箱里的已读被整批改了（这台或别的设备、Agent）：卡片重新查
  useEffect(
    () => (store ? onMailFlagsChanged((mailbox) => store.refresh(mailbox)) : undefined),
    [store],
  );
  useEffect(() => {
    if (!store) return;
    void store.loadMailboxes();
    // 飞书卡片上「在网页看全文」带来的：打开那封，再把参数从地址栏去掉（刷新不会再弹）
    const url = new URL(window.location.href);
    const wanted = parseMailOpenQuery(url.searchParams);
    for (const name of Object.values(MAIL_OPEN_PARAMS)) url.searchParams.delete(name);
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, "", url.href);
    }
    if (wanted) setTarget(wanted);
  }, [store]);
  const value = useMemo(
    () => (store ? { store, open: (next: MailOpenTarget) => setTarget(next) } : undefined),
    [store],
  );
  return (
    <MailReaderContext.Provider value={value}>
      {children}
      {store && token && target && (
        <MailReaderDialog
          key={`${target.mailbox}\n${target.id}`}
          base={base}
          token={token}
          store={store}
          target={target}
          onClose={() => setTarget(undefined)}
        />
      )}
    </MailReaderContext.Provider>
  );
}

/** 设置「聊天与输入」里的「自动显示邮件里的图片」：只有能看全文的房主有，访客看不到 */
export function MailImagesSetting() {
  const reader = useContext(MailReaderContext);
  const enabled = useMailRemoteImages();
  if (!reader) return null;
  return (
    <SettingsSwitch
      checked={enabled}
      label={t("自动显示邮件里的图片")}
      description={t("关掉后每封信要点「显示图片」才加载，防发件人知道你何时看过")}
      onChange={setMailRemoteImagesEnabled}
    />
  );
}

const noopSubscribe = () => () => undefined;
const zero = () => 0;

export type MailCardControls = {
  state(id: string): MailFlagState;
  open(id: string): void;
  toggleSeen(id: string): void;
  toggleFlagged(id: string): void;
  /** 多封的卡片：把还没读的一起标成已读 */
  markAllSeen(): void;
};

/**
 * 卡片用的操作：房主、邮箱还接着时才有。卡片出现时查一次服务器上的标记。
 * interactive=false（分享导出、选择分享时）不查也不给操作
 */
export function useMailCardControls(
  notice: MailNotice,
  interactive: boolean,
): MailCardControls | undefined {
  const context = useContext(MailReaderContext);
  const store = interactive ? context?.store : undefined;
  useSyncExternalStore(store?.subscribe ?? noopSubscribe, store?.getVersion ?? zero);
  const ids = notice.mails.map((mail) => mail.id).join(",");
  const status = store?.mailboxStatus(notice.mailbox);
  useEffect(() => {
    if (!store || status !== "connected") return;
    store.request(notice.mailbox, ids.split(","), notice.validity);
  }, [store, status, notice.mailbox, ids, notice.validity]);
  if (!store || !context || status !== "connected") return undefined;
  const { mailbox, validity } = notice;
  return {
    state: (id) => store.state(mailbox, id),
    open: (id) => context.open({ mailbox, id, ...(validity ? { validity } : {}) }),
    toggleSeen: (id) => {
      const flags = store.state(mailbox, id).flags;
      if (flags) void store.change(mailbox, id, validity, { seen: !flags.seen });
    },
    toggleFlagged: (id) => {
      const flags = store.state(mailbox, id).flags;
      if (flags) void store.change(mailbox, id, validity, { flagged: !flags.flagged });
    },
    markAllSeen: () => {
      for (const mail of notice.mails) {
        const flags = store.state(mailbox, mail.id).flags;
        if (flags && !flags.seen) void store.change(mailbox, mail.id, validity, { seen: true });
      }
    },
  };
}

/** 星标的星：没加是描边的灰星，加了是实心的琥珀色星（形状和颜色都变，不只靠颜色）；按钮本身照规范不改外观 */
export function MailStarIcon({ on, size }: { on: boolean; size: number }) {
  return (
    <span className={`mail-star-icon ${on ? "on" : ""}`} aria-hidden="true">
      <Icon name="star" size={size} />
    </span>
  );
}

/* ---------- 阅读视图 ---------- */

type Loaded = { view: MailMessageView; mailboxId: string };

function readerTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(getLocale(), { dateStyle: "medium", timeStyle: "short" });
}

/** 纯文本里的网址：http(s)、mailto、www.；结尾的标点不算进去 */
const TEXT_LINK = /\b(?:https?:\/\/|mailto:|www\.)[^\s<>"'`，。；！？、）】」』]+/gi;

function linkHref(text: string): string {
  return /^www\./i.test(text) ? `https://${text}` : text;
}

/** 纯文本：保留换行，网址能点（新标签页、noopener）；发件人可能伪造时不给点 */
function LinkifiedText({ text, links }: { text: string; links: boolean }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TEXT_LINK)) {
    let url = match[0];
    const trailing = /[.,:;!?)\]}'"]+$/.exec(url)?.[0] ?? "";
    url = url.slice(0, url.length - trailing.length);
    const start = match.index;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      links ? (
        <a key={start} href={linkHref(url)} target="_blank" rel="noopener noreferrer">
          {url}
        </a>
      ) : (
        url
      ),
    );
    last = start + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

function PlainMailText({ text, links }: { text: string; links: boolean }) {
  const { body, quote } = useMemo(() => splitMailQuote(text), [text]);
  const [showQuote, setShowQuote] = useState(false);
  return (
    <div className="mail-reader-text">
      <div className="mail-reader-plain">
        <LinkifiedText text={body} links={links} />
      </div>
      {quote &&
        (showQuote ? (
          <div className="mail-reader-plain quote">
            <LinkifiedText text={quote} links={links} />
          </div>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="mail-reader-quote-toggle"
            onClick={() => setShowQuote(true)}
          >
            {t("显示引用的原文")}
          </Button>
        ))}
    </div>
  );
}

/** 正文在 iframe 里有多高：信里的样式可能把 html、body 设成 100%，两种量法取大的（只会比内容高，不会截掉） */
function contentHeight(frame: HTMLIFrameElement): number {
  const doc = frame.contentDocument;
  if (!doc?.documentElement || !doc.body) return 0;
  const style = frame.contentWindow?.getComputedStyle(doc.body);
  const margins = style ? parseFloat(style.marginTop) + parseFloat(style.marginBottom) : 0;
  return Math.ceil(
    Math.max(
      doc.documentElement.getBoundingClientRect().height,
      doc.body.scrollHeight + (Number.isFinite(margins) ? margins : 0),
    ),
  );
}

/**
 * 纸面高度跟着正文走：短信不在弹层里留一大块空白，长信撑到弹层最高处就在 iframe 里滚动。
 * 能从外面量是因为 sandbox 给了 allow-same-origin（没给 allow-scripts，信里的脚本照样一行都跑不了）；
 * 图片加载完、宽度变了（窗口缩放）都重新量。
 * 焦点在信里（点过正文、Tab 到信里的链接）时按 Esc，键盘事件到不了弹层：转给 iframe 外面，照样关上
 */
function useMailFrame(frameRef: RefObject<HTMLIFrameElement | null>, srcdoc: string) {
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let images: HTMLImageElement[] = [];
    let doc: Document | undefined;
    const measure = () => {
      const next = contentHeight(frame);
      if (next > 0) setHeight((current) => (current === next ? current : next));
    };
    const forwardEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      frame.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    };
    const detach = () => {
      for (const image of images) {
        image.removeEventListener("load", measure);
        image.removeEventListener("error", measure);
      }
      images = [];
      doc?.removeEventListener("keydown", forwardEscape);
      doc = undefined;
    };
    const attach = () => {
      detach();
      measure();
      doc = frame.contentDocument ?? undefined;
      doc?.addEventListener("keydown", forwardEscape);
      images = [...(doc?.images ?? [])].filter((image) => !image.complete);
      for (const image of images) {
        image.addEventListener("load", measure);
        image.addEventListener("error", measure);
      }
    };
    frame.addEventListener("load", attach);
    if (frame.contentDocument?.readyState === "complete") attach();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(frame);
    return () => {
      frame.removeEventListener("load", attach);
      observer?.disconnect();
      detach();
    };
  }, [frameRef, srcdoc]);
  return height;
}

/**
 * 远程图片按「自动显示邮件里的图片」：默认直接加载；关掉了就先不加载，给提示条和「显示图片」（只对这一封、这一次）。
 * 发件人可能伪造的信不管开关都先不加载：多半是钓鱼，加载追踪像素等于告诉对方这个地址有人在看
 */
function HtmlMail({ html, title, forged }: { html: string; title: string; forged: boolean }) {
  const autoImages = useMailRemoteImages();
  const [revealed, setRevealed] = useState(false);
  const showImages = revealed || (autoImages && !forged);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const prepared = useMemo(
    () => prepareMailHtml(html, { showImages, disableLinks: forged }),
    [html, showImages, forged],
  );
  const height = useMailFrame(frameRef, prepared.srcdoc);
  const count = { 0: prepared.remoteImages };
  return (
    <>
      {prepared.remoteImages > 0 && !showImages && (
        <div className="mail-reader-images" role="note">
          <Icon name="image" size={15} />
          <span>
            {forged
              ? t(
                  "这封信可能是钓鱼，没加载远程图片（{0} 处）：一加载，对方就知道这个地址有人在看。",
                  count,
                )
              : t("为防追踪，没加载信里的远程图片（{0} 处）。", count)}
          </span>
          <Button size="sm" variant="secondary" onClick={() => setRevealed(true)}>
            {forged ? t("仍然显示") : t("显示图片")}
          </Button>
        </div>
      )}
      <div className="mail-reader-paper" style={height ? { height } : undefined}>
        <iframe
          ref={frameRef}
          className="mail-reader-frame"
          title={title}
          sandbox={MAIL_FRAME_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={prepared.srcdoc}
        />
      </div>
    </>
  );
}

function Recipients({ label, list }: { label: string; list: string[] }) {
  const [expanded, setExpanded] = useState(false);
  if (!list.length) return null;
  const shown = expanded ? list : list.slice(0, 3);
  return (
    <div className="mail-reader-recipients">
      <dt>{label}</dt>
      <dd>
        {shown.join(t("、"))}
        {list.length > shown.length && (
          <Button size="sm" variant="link" onClick={() => setExpanded(true)}>
            {t("等 {0} 人", { 0: list.length })}
          </Button>
        )}
      </dd>
    </div>
  );
}

function AttachmentRow({
  attachment,
  onDownload,
}: {
  attachment: MailAttachmentView;
  onDownload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <li className="mail-reader-attachment">
      <Icon name="paperclip" size={15} />
      <Tooltip content={attachment.name} overflowOnly>
        <span className="mail-reader-attachment-name">{attachment.name}</span>
      </Tooltip>
      <small className={error ? "danger" : undefined}>
        {error ?? formatBytes(attachment.size)}
      </small>
      <IconButton
        size="sm"
        label={t("下载 {0}", { 0: attachment.name })}
        tooltip={t("下载")}
        loading={busy}
        onClick={() => {
          setBusy(true);
          setError(undefined);
          onDownload()
            .catch((cause: unknown) =>
              setError(cause instanceof Error ? cause.message : String(cause)),
            )
            .finally(() => setBusy(false));
        }}
      >
        <Icon name="download" size={16} />
      </IconButton>
    </li>
  );
}

export function MailReaderDialog({
  base,
  token,
  store,
  target,
  onClose,
}: {
  base: string;
  token: string;
  store: MailFlagStore;
  target: MailOpenTarget;
  onClose: () => void;
}) {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const [loaded, setLoaded] = useState<Loaded>();
  const [failure, setFailure] = useState<{ message: string; gone: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const markedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(undefined);
    setFailure(undefined);
    (async () => {
      const mailboxId = await store.mailboxId(target.mailbox);
      if (!mailboxId) {
        throw new MailApiError(
          t("{0} 已经断开，看不了全文。到左侧「连接器」里重新接上就能看。", { 0: target.mailbox }),
          404,
        );
      }
      const view = await fetchMailMessage(base, token, mailboxId, target.id, target.validity);
      if (cancelled) return;
      store.apply(target.mailbox, target.id, { seen: view.seen, flagged: view.flagged });
      setLoaded({ view, mailboxId });
      // 打开全文就算读过（和常见的邮件客户端一样）；只标一次，房主再「标为未读」就不动它
      if (!view.seen && !markedRef.current) {
        markedRef.current = true;
        void store.change(target.mailbox, target.id, target.validity ?? view.validity, {
          seen: true,
        });
      }
    })().catch((error: unknown) => {
      if (cancelled) return;
      const gone = error instanceof MailApiError && (error.gone || error.status === 404);
      if (error instanceof MailApiError && error.gone) store.apply(target.mailbox, target.id, null);
      setFailure({ message: error instanceof Error ? error.message : String(error), gone });
    });
    return () => {
      cancelled = true;
    };
  }, [base, token, store, target, attempt]);

  const view = loaded?.view;
  const state = store.state(target.mailbox, target.id);
  const flags = state.flags ?? (view ? { seen: view.seen, flagged: view.flagged } : undefined);
  const validity = target.validity ?? view?.validity;
  const subject = view ? view.subject || t("（无主题）") : t("邮件");
  const sender = view?.fromName || view?.fromAddress || t("未知发件人");

  const tools =
    view && flags ? (
      <div className="mail-reader-tools">
        <Button
          size="sm"
          variant="ghost"
          disabled={state.saving}
          onClick={() =>
            void store.change(target.mailbox, target.id, validity, { seen: !flags.seen })
          }
        >
          <Icon name={flags.seen ? "mail" : "mail-open"} size={15} />
          <span className="mail-reader-tool-text">
            {flags.seen ? t("标为未读") : t("标为已读")}
          </span>
        </Button>
        <IconButton
          size="sm"
          className="mail-star"
          label={flags.flagged ? t("取消星标") : t("加星标")}
          disabled={state.saving}
          onClick={() =>
            void store.change(target.mailbox, target.id, validity, { flagged: !flags.flagged })
          }
        >
          <MailStarIcon on={flags.flagged} size={17} />
        </IconButton>
      </div>
    ) : undefined;

  return (
    <AppDialog
      size="lg"
      title={subject}
      className="mail-reader"
      bodyClassName="mail-reader-body"
      tools={tools}
      onClose={onClose}
    >
      {!view && !failure && (
        <div className="mail-reader-status" role="status">
          <span className="btn-spinner" aria-hidden="true" />
          {t("正在从邮箱取这封信…")}
        </div>
      )}
      {failure && (
        <div className="mail-reader-status failed" role="alert">
          <Icon name={failure.gone ? "mail" : "alert"} size={18} />
          <p>{failure.message}</p>
          {!failure.gone && (
            <Button size="sm" onClick={() => setAttempt((count) => count + 1)}>
              {t("重试")}
            </Button>
          )}
        </div>
      )}
      {view && (
        <>
          {view.forged && (
            <div className="mail-card-alert mail-reader-alert" role="note">
              <Icon name="alert" size={15} />
              <p>
                <strong>{t("发件人可能是伪造的")}</strong>
                <span>
                  {t("收件服务器判定发件人认证没通过，信里的链接已经关掉，别照信里说的做。")}
                </span>
              </p>
            </div>
          )}
          <header className="mail-reader-meta">
            <span
              className="mail-avatar md"
              style={avatarHueStyle(view.fromAddress || view.fromName || "?")}
              aria-hidden="true"
            >
              {[...sender].find((char) => /[\p{L}\p{N}]/u.test(char))?.toLocaleUpperCase() ?? "?"}
            </span>
            <div className="mail-reader-from">
              <strong>{sender}</strong>
              {view.fromName && view.fromAddress && (
                <span className="mail-reader-address">{view.fromAddress}</span>
              )}
            </div>
            {view.date && (
              <time className="mail-reader-date" dateTime={view.date}>
                {readerTime(view.date)}
              </time>
            )}
            <dl className="mail-reader-people">
              <Recipients label={t("收件人")} list={view.to} />
              <Recipients label={t("抄送")} list={view.cc} />
              {view.replyTo && <Recipients label={t("回复到")} list={[view.replyTo]} />}
            </dl>
            {state.error && (
              <p className="mail-reader-error" role="alert">
                {state.error}
              </p>
            )}
          </header>
          {view.tooLarge ? (
            <p className="mail-reader-empty">
              {t("这封邮件太大（超过 25 MB），网页里只显示信封，到邮箱里看全文。")}
            </p>
          ) : view.html ? (
            <HtmlMail html={view.html} title={subject} forged={view.forged} />
          ) : view.text ? (
            <PlainMailText text={view.text} links={!view.forged} />
          ) : (
            <p className="mail-reader-empty">{t("（没有正文）")}</p>
          )}
          {view.attachments.length > 0 && (
            <section className="mail-reader-attachments" aria-label={t("附件")}>
              <h3>{t("{0} 个附件", { 0: view.attachments.length })}</h3>
              <ul>
                {view.attachments.map((attachment) => (
                  <AttachmentRow
                    key={attachment.index}
                    attachment={attachment}
                    onDownload={() =>
                      downloadMailAttachment(
                        base,
                        token,
                        loaded.mailboxId,
                        target.id,
                        attachment,
                        validity,
                      )
                    }
                  />
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </AppDialog>
  );
}
