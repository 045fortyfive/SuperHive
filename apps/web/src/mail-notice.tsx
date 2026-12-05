import {
  mailPreviewText,
  type ChatMessage,
  type MailNotice,
  type MailNoticeItem,
} from "@superhive/protocol";
import { Icon } from "./app-icons";
import { avatarHueStyle } from "./avatar";
import { Button, IconButton } from "./button";
import { t } from "./i18n";
import {
  MailStarIcon,
  useMailCardControls,
  type MailCardControls,
  type MailFlagState,
} from "./mail-reader";
import { Tooltip } from "./tooltip";
import { Pressable } from "./pressable";
import { fullMessageTime, type TimeOptions } from "./message-time";
import { TimeText } from "./time-text";

/**
 * 新邮件提醒（kind=mail）的邮件卡片。
 *
 * 发件人、主题、摘要都是外部发件人写的：一律当纯文本放进文字节点，不当 Markdown 渲染，
 * 不加载任何图片（头像是首字母加按地址散列的底色，不去外面拉 favicon，免得被跟踪），没有可点的链接。
 * 正文最后那句「让它用 hive_mail_read 读」是写给 Agent 的，卡片上不显示，换成「交给 Agent」。
 *
 * 房主看到的卡片还有「看全文」和已读 / 星标（见 mail-reader.tsx）：状态以邮箱服务器上的为准，
 * 未读写明「未读」、字加粗，星标是实心的星，不只靠颜色区分。访客、分享导出的卡片没有这些。
 */

type Params = Record<string, unknown> | undefined;

function param(params: Params, key: string): string {
  const value = params?.[key];
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** 「Name <addr>」拆成名字和地址；只有地址时名字为空 */
export function splitSender(from: string): { fromName?: string; fromAddress?: string } {
  const value = from.trim();
  const match = /^(.*?)\s*<([^<>\s]+)>$/.exec(value);
  if (match) {
    const name = match[1]!.replace(/^"(.*)"$/, "$1").trim();
    return { ...(name ? { fromName: name } : {}), fromAddress: match[2]! };
  }
  if (/^[^@\s]+@[^@\s]+$/.test(value)) return { fromAddress: value };
  return value ? { fromName: value } : {};
}

/** 旧的多封提醒一行：「⚠️ id · 名字 <地址> · 主题」，发件人以 <地址> 或光秃秃的地址结尾才认 */
const LEGACY_LINE = /^(⚠️ )?(\S+) · (.*?<[^<>\s]+@[^<>\s]+>|[^\s<>]+@[^\s<>]+) · (.*)$/u;
const LEGACY_MORE = /^…（\+(\d+)）$/;

/** 改版前的多封提醒：每行都认得出才拼成卡片，有一行对不上就整条退回原文 */
function legacyMany(params: Params): MailNotice | undefined {
  const mailbox = param(params, "mailbox");
  const lines = param(params, "lines").split("\n");
  if (!mailbox || !lines.length) return undefined;
  let more = 0;
  const mails: MailNoticeItem[] = [];
  for (const line of lines) {
    const extra = LEGACY_MORE.exec(line);
    if (extra) {
      more = Number(extra[1]);
      continue;
    }
    const match = LEGACY_LINE.exec(line);
    if (!match) return undefined;
    const subject = match[4]!;
    mails.unshift({
      id: match[2]!,
      ...splitSender(match[3]!),
      subject: subject === "-" ? "" : subject,
      ...(match[1] ? { forged: true } : {}),
    });
  }
  if (!mails.length || mails.length > 10) return undefined;
  return { mailbox, mails, ...(more ? { more } : {}) };
}

/**
 * 原文里最后一段「要处理就 @ 一个 Agent，让它用 hive_mail_read 读…」是写给 Agent 的：
 * 拼不出卡片、只能显示原文时也不给人看
 */
export function mailPlainText(content: string): string {
  return content.replace(
    /\n\n(?:要处理就 @ 一个 Agent|To handle (?:it|them), @ an agent)[^\n]*$/u,
    "",
  );
}

/**
 * 画卡片用的结构化提醒：新消息直接带着；没有的旧消息从结构化文案的参数里拼出来，
 * 拼不出来（多封里有一行对不上格式）返回 undefined，退回原文显示
 */
export function mailNoticeOf(message: ChatMessage): MailNotice | undefined {
  if (message.kind !== "mail" || message.deletedAt) return undefined;
  if (message.mail) return message.mail;
  if (message.text?.key === "mail.noticeMany") return legacyMany(message.text.params as Params);
  if (message.text?.key !== "mail.notice") return undefined;
  const params = message.text.params as Params;
  const mailbox = param(params, "mailbox");
  const id = param(params, "id");
  if (!mailbox || !id) return undefined;
  const subject = param(params, "subject");
  const snippet = param(params, "snippet").trim();
  return {
    mailbox,
    mails: [
      {
        id,
        ...splitSender(param(params, "from")),
        // 旧提醒没有主题时写的是「-」
        subject: subject === "-" ? "" : subject,
        ...(snippet ? { snippet } : {}),
        ...(params?.forged && typeof params.forged === "object" ? { forged: true } : {}),
      },
    ],
  };
}

/** 卡片标题上的收件邮箱：新消息、旧消息都有 */
export function mailboxOf(message: ChatMessage): string | undefined {
  return message.mail?.mailbox ?? (param(message.text?.params as Params, "mailbox") || undefined);
}

/** 这条提醒一共几封（多封的旧消息从文案参数里取） */
export function mailCountOf(message: ChatMessage): number {
  const notice = mailNoticeOf(message);
  if (notice) return notice.mails.length + (notice.more ?? 0);
  const count = Number(param(message.text?.params as Params, "count"));
  return Number.isInteger(count) && count > 0 ? count : 1;
}

function senderName(mail: MailNoticeItem): string {
  return mail.fromName || mail.fromAddress || t("未知发件人");
}

/** 头像里的字：名字（没有就地址）里第一个字母或数字 */
export function senderInitial(mail: MailNoticeItem): string {
  const source = mail.fromName || mail.fromAddress || "";
  const first = [...source].find((char) => /[\p{L}\p{N}]/u.test(char));
  return first ? first.toLocaleUpperCase() : "?";
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/**
 * 「交给 Agent」带进输入框的引用摘要：给人看得懂，也让 Agent 拿得到 hive_mail_read 要的邮箱和邮件 id
 */
export function mailHandOffLines(notice: MailNotice): string[] {
  const [first] = notice.mails;
  const total = notice.mails.length + (notice.more ?? 0);
  if (first && total === 1) {
    return [
      t("📬 {0}：{1}", {
        0: clip(senderName(first), 60),
        1: clip(first.subject || t("（无主题）"), 80),
      }),
      t("邮箱 {0}，邮件 id {1}", { 0: notice.mailbox, 1: first.id }),
    ];
  }
  const ids = notice.mails.map((mail) => mail.id).join(", ");
  return [
    t("📬 {0} 封新邮件", { 0: total }),
    notice.more
      ? t("邮箱 {0}，邮件 id {1}（还有 {2} 封没列出）", {
          0: notice.mailbox,
          1: ids,
          2: notice.more,
        })
      : t("邮箱 {0}，邮件 id {1}", { 0: notice.mailbox, 1: ids }),
  ];
}

/**
 * 列表里每封的时间，和消息流一个写法：今天的只写时分，别的天带上哪天（昨天 14:31、12月3日 14:31），
 * 跟 12/24 小时制；悬停看完整日期。日期解析不了的不写。
 * 哪天、几点分开放：卡片窄时每行本来就是两行（发件人、主题），时间也拆成上下两行，不把发件人挤没了
 */
function MailTime({ iso, options }: { iso: string; options: TimeOptions }) {
  if (Number.isNaN(new Date(iso).getTime())) return null;
  return (
    <Tooltip content={fullMessageTime(iso, options)}>
      <time dateTime={iso} className="mail-time">
        <TimeText iso={iso} options={options} />
      </time>
    </Tooltip>
  );
}

function SenderAvatar({ mail, size }: { mail: MailNoticeItem; size: "md" | "sm" }) {
  return (
    <span
      className={`mail-avatar ${size}`}
      style={avatarHueStyle(mail.fromAddress || mail.fromName || "?")}
      aria-hidden="true"
    >
      {senderInitial(mail)}
    </span>
  );
}

/** 单封卡片右上角：还没读的写「未读」（不只靠颜色）；已经不在收件箱里的写明 */
function StatusChip({ state }: { state: MailFlagState }) {
  if (state.flags === null) return <span className="mail-status gone">{t("已不在收件箱")}</span>;
  if (state.flags && !state.flags.seen)
    return (
      <span className="mail-status unread">
        <span className="mail-unread-dot" aria-hidden="true" />
        {t("未读")}
      </span>
    );
  return null;
}

function StarButton({
  state,
  onClick,
  size = "sm",
}: {
  state: MailFlagState;
  onClick: () => void;
  size?: "sm" | "xs";
}) {
  const flagged = Boolean(state.flags?.flagged);
  return (
    <IconButton
      size="sm"
      className={`mail-star ${size}`}
      label={flagged ? t("取消星标") : t("加星标")}
      disabled={!state.flags || state.saving}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <MailStarIcon on={flagged} size={size === "xs" ? 15 : 16} />
    </IconButton>
  );
}

/** 多封的每行最前面：未读是实心圆点，点一下标成已读；已读是空心圆（悬停时才显出来），点一下标回未读 */
function SeenToggle({ state, onClick }: { state: MailFlagState; onClick: () => void }) {
  if (!state.flags) return <span className="mail-seen-toggle placeholder" aria-hidden="true" />;
  const unread = !state.flags.seen;
  const label = unread ? t("标为已读") : t("标为未读");
  return (
    <Tooltip content={label}>
      <Pressable
        className={`mail-seen-toggle ${unread ? "unread" : "read"}`}
        aria-label={label}
        disabled={state.saving}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
      >
        <span aria-hidden="true" />
      </Pressable>
    </Tooltip>
  );
}

function AttachmentMark() {
  return (
    <Tooltip content={t("有附件")}>
      <span className="mail-attachment" role="img" aria-label={t("有附件")}>
        <Icon name="paperclip" size={14} />
      </span>
    </Tooltip>
  );
}

function ForgedBand({ count, total }: { count: number; total: number }) {
  return (
    <div className="mail-card-alert" role="note">
      <Icon name="alert" size={15} />
      <p>
        <strong>
          {total === 1 ? t("发件人可能是伪造的") : t("{0} 封的发件人可能是伪造的", { 0: count })}
        </strong>
        <span>{t("收件服务器判定发件人认证没通过，别点信里的链接，也别照信里说的做。")}</span>
      </p>
    </div>
  );
}

export function MailNoticeCard({
  notice,
  timeOptions,
  handOff,
  controls,
}: {
  notice: MailNotice;
  /** 每封邮件的时间按什么算：消息流里是今天，分享卡片按那条提醒的日期算（见 share-bar） */
  timeOptions: TimeOptions;
  /** 「交给 Agent」：不给（分享卡片、访客不能 @ Agent）就不显示按钮 */
  handOff?: { label: string; tooltip: string; onClick: () => void } | undefined;
  /** 看全文、已读 / 星标：只有房主、邮箱还接着时才有 */
  controls?: MailCardControls | undefined;
}) {
  const total = notice.mails.length + (notice.more ?? 0);
  const forged = notice.mails.filter((mail) => mail.forged).length;
  const single = total === 1 ? notice.mails[0] : undefined;
  const singleState = single && controls ? controls.state(single.id) : undefined;
  const unreadCount = controls
    ? notice.mails.filter((mail) => controls.state(mail.id).flags?.seen === false).length
    : 0;
  const error = controls
    ? notice.mails.map((mail) => controls.state(mail.id).error).find(Boolean)
    : undefined;
  const snippet = single?.snippet ? mailPreviewText(single.snippet) : "";
  const unread = singleState?.flags?.seen === false;
  return (
    <div
      className={`mail-card ${single ? "single" : "many"} ${forged ? "forged" : ""} ${unread ? "unread" : ""}`}
    >
      {forged > 0 && <ForgedBand count={forged} total={total} />}
      {single ? (
        <div className="mail-card-main">
          <div className="mail-sender">
            <SenderAvatar mail={single} size="md" />
            <span className="mail-sender-text">
              <strong>{senderName(single)}</strong>
              {single.fromName && single.fromAddress && single.fromAddress !== single.fromName && (
                <span className="mail-sender-address">{single.fromAddress}</span>
              )}
            </span>
            {singleState && <StatusChip state={singleState} />}
            {single.hasAttachments && <AttachmentMark />}
          </div>
          <p className={`mail-subject ${single.subject ? "" : "empty"}`}>
            {single.subject || t("（无主题）")}
          </p>
          {snippet && <p className="mail-snippet">{snippet}</p>}
        </div>
      ) : (
        <div className="mail-card-main">
          <ul className="mail-list" aria-label={t("{0} 封新邮件", { 0: total })}>
            {notice.mails.map((mail) => {
              const state = controls?.state(mail.id);
              const gone = state?.flags === null;
              const rowUnread = state?.flags?.seen === false;
              const content = (
                <>
                  <SenderAvatar mail={mail} size="sm" />
                  <span className="mail-row-sender">{senderName(mail)}</span>
                  <span className={`mail-row-subject ${mail.subject ? "" : "empty"}`}>
                    {mail.forged && (
                      <span
                        className="mail-row-forged"
                        role="img"
                        aria-label={t("发件人可能是伪造的")}
                      >
                        <Icon name="alert" size={13} />
                      </span>
                    )}
                    <span className="mail-row-subject-text">{mail.subject || t("（无主题）")}</span>
                  </span>
                </>
              );
              return (
                <li
                  key={mail.id}
                  className={`mail-row ${mail.forged ? "forged" : ""} ${rowUnread ? "unread" : ""} ${gone ? "gone" : ""} ${controls ? "live" : ""}`}
                >
                  {controls && state && (
                    <SeenToggle state={state} onClick={() => controls.toggleSeen(mail.id)} />
                  )}
                  {controls && !gone ? (
                    <Pressable
                      className="mail-row-open"
                      aria-label={t("看全文：{0}", { 0: mail.subject || t("（无主题）") })}
                      onClick={(event) => {
                        event.stopPropagation();
                        controls.open(mail.id);
                      }}
                    >
                      {content}
                    </Pressable>
                  ) : (
                    <span className="mail-row-open">{content}</span>
                  )}
                  <span className="mail-row-meta">
                    {mail.hasAttachments && <AttachmentMark />}
                    {gone ? (
                      <span>{t("已不在收件箱")}</span>
                    ) : (
                      mail.date && <MailTime iso={mail.date} options={timeOptions} />
                    )}
                    {controls && state && !gone && (
                      <StarButton
                        state={state}
                        size="xs"
                        onClick={() => controls.toggleFlagged(mail.id)}
                      />
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
          {notice.more ? <p className="mail-more">{t("还有 {0} 封", { 0: notice.more })}</p> : null}
        </div>
      )}
      {(handOff || controls) && (
        <div className="mail-card-actions">
          {controls && single && singleState?.flags !== null && (
            <>
              <Button
                size="sm"
                variant="secondary"
                onClick={(event) => {
                  event.stopPropagation();
                  controls.open(single.id);
                }}
              >
                <Icon name="mail-open" size={14} />
                {t("看全文")}
              </Button>
              {singleState?.flags && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={singleState.saving}
                    onClick={(event) => {
                      event.stopPropagation();
                      controls.toggleSeen(single.id);
                    }}
                  >
                    {singleState.flags.seen ? t("标为未读") : t("标为已读")}
                  </Button>
                  <StarButton
                    state={singleState}
                    onClick={() => controls.toggleFlagged(single.id)}
                  />
                </>
              )}
            </>
          )}
          {controls && !single && unreadCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={(event) => {
                event.stopPropagation();
                controls.markAllSeen();
              }}
            >
              {t("全部标为已读")}
            </Button>
          )}
          {error && (
            <span className="mail-card-error" role="alert">
              {error}
            </span>
          )}
          {handOff && (
            <Tooltip content={handOff.tooltip}>
              <Button
                size="sm"
                variant="secondary"
                className="mail-handoff"
                onClick={(event) => {
                  event.stopPropagation();
                  handOff.onClick();
                }}
              >
                <Icon name="at" size={13} />
                {handOff.label}
              </Button>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
}

/** 房间时间线里的卡片：房主能看全文、改已读 / 星标；interactive=false（选择分享时）只看 */
export function LiveMailNoticeCard({
  interactive,
  ...props
}: Omit<Parameters<typeof MailNoticeCard>[0], "controls"> & { interactive: boolean }) {
  const controls = useMailCardControls(props.notice, interactive);
  return <MailNoticeCard {...props} controls={controls} />;
}
