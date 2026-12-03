import { imLocaleOf, imText } from "./im-texts.js";
import type { ImRich, ImRichImage, ImRichMenuItem } from "./types.js";

/** 卡片 JSON 上限约 30KB；正文留足余量，超出部分由调用方截断并给网页链接 */
export const FEISHU_CARD_BODY_LIMIT = 12_000;
/**
 * 飞书卡片的硬上限（JSON 2.0 结构文档、发送消息接口错误码 230099/11310、200860）：
 * 一张卡片最多 200 个组件和元素（plain_text 这类文本元素也算），整张卡片 JSON 不超过 30KB
 */
export const FEISHU_CARD_MAX_ELEMENTS = 200;
export const FEISHU_CARD_MAX_BYTES = 30 * 1024;
/** 下拉框最多放多少项：每项带一个文本元素，留足余量不碰 200 个元素的上限 */
export const FEISHU_SELECT_MAX_OPTIONS = 80;
/**
 * 「…」（overflow）里最多放几项：文档没写上限，但菜单长了不好找；
 * 选择类（房间、对象）的其余项走下拉框，不走这里
 */
export const FEISHU_OVERFLOW_MAX_OPTIONS = 10;
/** 主操作最多几个按钮横排，再多的收进「…」 */
export const INLINE_ACTIONS_MAX = 3;
/** 渲染时给上限留的余量：按钮回调更新卡片时超限没有退路（发送失败还能退回文字） */
const ELEMENT_BUDGET = FEISHU_CARD_MAX_ELEMENTS - 10;
const BYTE_BUDGET = FEISHU_CARD_MAX_BYTES - 1024;
/** 正文超过这么长就只放前面一段，其余收进折叠面板 */
const BODY_FOLD_AT = 1500;
const BODY_PREVIEW_MAX = 800;
/** 附件超过这么多个就收进折叠面板 */
const ATTACHMENTS_INLINE = 3;
/**
 * 卡片里一页放几张图：四宫格，手机上一屏看得完；再多的翻页（卡片回调没开时一组组往下排）。
 * 一条消息的附件最多 10 个，所以最多 3 页
 */
export const FEISHU_IMAGES_PER_PAGE = 4;
/**
 * 一行按钮的估算宽度上限（px）。分栏放不下时飞书不换行、而是把按钮文字截成「rd-…」
 * （真机把窗口拉到手机宽度时 flow 也没换行），所以按估算宽度提前分行，每行按手机卡片
 * 约 290px 的内容宽度来装；估算偏宽，320 实际约 260～280px
 */
const ROW_WIDTH = 320;
const OVERFLOW_WIDTH = 34;

// 图标 token 只用官方常用表里的精确值，写错了图标不渲染
const TONES: Record<ImRich["tone"], { template: string; tag: string; icon: string }> = {
  reply: { template: "blue", tag: "blue", icon: "ai-common_colorful" },
  mention: { template: "wathet", tag: "wathet", icon: "bell_outlined" },
  question: { template: "violet", tag: "violet", icon: "todo_colorful" },
  warning: { template: "orange", tag: "orange", icon: "warning_outlined" },
  danger: { template: "red", tag: "red", icon: "warning_outlined" },
  approval: { template: "yellow", tag: "yellow", icon: "approval_colorful" },
  digest: { template: "grey", tag: "neutral", icon: "chat_outlined" },
};

/** 处理完的卡片：成功变绿、其余（忽略、失效）变灰，按钮全部去掉 */
const RESOLVED_OK = { template: "green", tag: "green", icon: "done_outlined" };
const RESOLVED_OTHER = { template: "grey", tag: "neutral", icon: "done_outlined" };
/** 已经重新发到下面的卡片：变灰、去掉按钮，图标不换（还没处理完，不打勾） */
const MOVED = { template: "grey", tag: "neutral" };

/** 卡片上不再能操作：处理完了，或者已经重新发到下面（按钮只留在下面那张上） */
const settled = (rich: ImRich) => Boolean(rich.resolved || rich.moved);

/**
 * 卡片 Markdown 会解析 <font>、<at> 等标签：正文里的尖括号（代码块之外）转成实体，
 * 避免 Agent 回复里的 HTML/泛型被当成卡片标签吃掉或让整张卡片发送失败。
 */
export function escapeCardMarkdown(markdown: string): string {
  const parts = markdown.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g);
  return parts
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/</g, "&#60;")
            // 行首（可带缩进）的 > 是引用语法，保留
            .replace(/(^|\n)([ \t]*)>|>/g, (match, start?: string, indent?: string) =>
              start !== undefined ? `${start}${indent ?? ""}>` : "&#62;",
            ),
    )
    .join("");
}

/** 卡片标题等纯文本字段：去掉换行、限制长度 */
function plainText(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function markdown(content: string, extra: Record<string, unknown> = {}) {
  return { tag: "markdown", content, ...extra };
}

/** 灰色小字一行（说明、脚注） */
function notation(content: string) {
  return markdown(content, { text_size: "notation" });
}

const grey = (text: string) => `<font color='grey'>${text}</font>`;

/** 卡片回调里认这个字段：只处理我们自己发出的按钮 */
export const CARD_ACTION_KEY = "hive";
/** 表单里「其它答案」输入框与选项勾选框的字段名 */
export const OTHER_FIELD = "other";
export const OPTION_FIELD_PREFIX = "opt_";

const STEP_ICONS: Record<NonNullable<ImRich["steps"]>[number]["state"], string> = {
  queued: "⏳",
  running: "🔄",
  waiting: "❓",
  done: "✅",
  failed: "⚠️",
};

/** 估算一段文字在小号按钮里的宽度（px）：中文、全角约 14px，emoji 约 18px，英文数字 7.5～9px */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x1f000) width += 18;
    else if (code >= 0x2e80) width += 14;
    else if (/[A-Z0-9#@%&MW]/.test(char)) width += 9;
    else width += 7.5;
  }
  return width;
}

/** 小号按钮：左右内边距加边框约 26px */
const buttonWidth = (label: string) => textWidth(label) + 26;

function button(
  label: string,
  value: Record<string, string>,
  type: string,
): { element: Record<string, unknown>; width: number } {
  const content = plainText(label, 40);
  return {
    element: {
      tag: "button",
      text: { tag: "plain_text", content },
      type,
      size: "small",
      behaviors: [{ type: "callback", value: { [CARD_ACTION_KEY]: "1", ...value } }],
    },
    width: buttonWidth(content),
  };
}

function linkButton(link: NonNullable<ImRich["link"]>): {
  element: Record<string, unknown>;
  width: number;
} {
  const content = plainText(link.label, 40);
  return {
    element: {
      tag: "button",
      text: { tag: "plain_text", content },
      type: "primary_filled",
      size: "small",
      behaviors: [{ type: "open_url", default_url: link.url }],
    },
    width: buttonWidth(content),
  };
}

/**
 * 收起来的一组操作：选项的 value 就是按钮原本的回传值（JSON），
 * 回调里由 normalizeCardAction 还原成和点按钮一样的动作。「…」和下拉框共用这套回传
 */
function optionList(items: ImRichMenuItem[], max: number) {
  return items.slice(0, max).map((item) => ({
    text: { tag: "plain_text", content: plainText(item.label, 60) },
    value: JSON.stringify(item.value),
  }));
}

const MORE_BEHAVIORS = [{ type: "callback", value: { [CARD_ACTION_KEY]: "1", do: "more" } }];

/** 按钮行末尾的「…」：点开是一列次要操作 */
function overflow(items: ImRichMenuItem[]): Record<string, unknown> {
  return {
    tag: "overflow",
    options: optionList(items, FEISHU_OVERFLOW_MAX_OPTIONS),
    behaviors: MORE_BEHAVIORS,
  };
}

/** 选项多了收不下的放进一个下拉框 */
function moreSelect(more: NonNullable<ImRich["more"]>): Record<string, unknown> {
  return {
    tag: "select_static",
    placeholder: { tag: "plain_text", content: plainText(more.placeholder, 40) },
    width: "fill",
    behaviors: MORE_BEHAVIORS,
    options: optionList(more.actions, FEISHU_SELECT_MAX_OPTIONS),
  };
}

/** 一排紧凑按钮：放进分栏里横向排开，窄屏自动换行 */
function buttonRow(elements: Array<Record<string, unknown>>) {
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "8px",
    columns: elements.map((element) => ({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [element],
    })),
  };
}

/**
 * 按钮排成几行：按估算宽度装行，装不下另起一行；「…」跟在最后一行末尾。
 * 每行按手机宽度装，分栏再设成 flow 兜底，不会挤爆
 */
export function buttonLayout(
  buttons: Array<{ element: Record<string, unknown>; width: number }>,
  menu?: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const rows: Array<Array<Record<string, unknown>>> = [];
  let row: Array<Record<string, unknown>> = [];
  let used = 0;
  const place = (element: Record<string, unknown>, width: number) => {
    if (row.length && used + 8 + width > ROW_WIDTH) {
      rows.push(row);
      row = [];
      used = 0;
    }
    used += (row.length ? 8 : 0) + width;
    row.push(element);
  };
  for (const item of buttons) place(item.element, item.width);
  if (menu) place(menu, OVERFLOW_WIDTH);
  if (row.length) rows.push(row);
  return rows.map(buttonRow);
}

/** 折叠面板（默认收起）：标题前一个「›」，展开时转成「⌄」 */
function foldPanel(title: string, elements: Array<Record<string, unknown>>) {
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "markdown", content: title },
      vertical_align: "center",
      padding: "2px 0px 2px 0px",
      icon: { tag: "standard_icon", token: "right-small-ccm_outlined", size: "16px 16px" },
      icon_position: "left",
      icon_expanded_angle: 90,
    },
    vertical_spacing: "8px",
    padding: "4px 0px 4px 20px",
    elements,
  };
}

/**
 * 长正文分成「先看的一段」和「收起来的其余部分」：只在代码块外、表格外的行尾切，
 * 优先切在空行（段落之间），两段各自都是完整的 Markdown。切不出合适的位置就不折叠
 */
export function splitLongBody(
  text: string,
  foldAt = BODY_FOLD_AT,
  previewMax = BODY_PREVIEW_MAX,
): { head: string; rest?: string } {
  if (text.length <= foldAt) return { head: text };
  const lines = text.split("\n");
  let fence = false;
  let offset = 0;
  let paragraph = -1;
  let line = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index]!;
    if (/^\s*(```|~~~)/.test(current)) fence = !fence;
    offset += current.length + 1;
    if (offset > previewMax) break;
    // 越靠后越好：后面的切点会覆盖前面的；只有前面一段能切时（比如后面是一整块代码）也照切
    if (fence) continue;
    const next = lines[index + 1] ?? "";
    if (/^\s*\|/.test(current) && /^\s*\|/.test(next)) continue;
    if (current.trim() === "" || next.trim() === "") paragraph = offset;
    else if (!/^\s*([-*+]|\d+\.)\s/.test(next)) line = offset;
  }
  const cut = paragraph > 0 ? paragraph : line;
  if (cut <= 0) {
    // 一整段没有换行：在代码块外的句号处切
    if (/```|~~~/.test(text.slice(0, previewMax))) return { head: text };
    const window = text.slice(0, previewMax);
    const sentence = Math.max(
      ...["。", "！", "？", ". ", "! ", "? "].map((mark) => {
        const at = window.lastIndexOf(mark);
        return at >= previewMax / 4 ? at + mark.length : -1;
      }),
    );
    if (sentence <= 0) return { head: text };
    return { head: text.slice(0, sentence).trimEnd(), rest: text.slice(sentence).trimStart() };
  }
  return { head: text.slice(0, cut).trimEnd(), rest: text.slice(cut).replace(/^\n+/, "") };
}

/** 提问的选项：可作答时是按钮或勾选框（加「其它」输入），已答或不能交互时是只读列表 */
function choiceElements(rich: ImRich): Array<Record<string, unknown>> {
  const locale = imLocaleOf(rich.locale);
  const options = rich.options ?? [];
  const selected = new Set(rich.selected ?? []);
  const label = (option: { key: string; label: string }) => `${option.key}. ${option.label}`;
  if (!rich.choice || settled(rich)) {
    return [
      {
        tag: "column_set",
        flex_mode: "none",
        background_style: "violet-50",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            padding: "8px 12px 8px 12px",
            vertical_spacing: "4px",
            elements: options.map((option) =>
              markdown(
                selected.has(option.key)
                  ? `**<font color='green'>✓ ${option.key}</font>\u3000${escapeCardMarkdown(option.label)}**`
                  : `**<font color='violet'>${option.key}</font>**\u3000${escapeCardMarkdown(option.label)}`,
              ),
            ),
          },
        ],
      },
    ];
  }
  const other = {
    tag: "input",
    name: OTHER_FIELD,
    placeholder: { tag: "plain_text", content: imText(locale, "im.card.otherAnswer") },
    max_length: 1000,
    width: "fill",
  };
  const submit = (text: string) => ({
    tag: "button",
    text: { tag: "plain_text", content: text },
    type: "primary_filled",
    form_action_type: "submit",
    name: "answer_submit",
  });
  if (rich.choice.multiple) {
    return [
      {
        tag: "form",
        name: "answer_form",
        vertical_spacing: "8px",
        elements: [
          ...options.map((option) => ({
            tag: "checker",
            name: `${OPTION_FIELD_PREFIX}${option.key}`,
            checked: false,
            text: { tag: "plain_text", content: plainText(label(option), 100) },
          })),
          other,
          submit(imText(locale, "im.button.submit")),
        ],
      },
    ];
  }
  const otherForm = {
    tag: "form",
    name: "answer_form",
    direction: "horizontal",
    horizontal_spacing: "8px",
    elements: [other, submit(imText(locale, "im.button.submit"))],
  };
  // 选项都短：一排小按钮；有长的：每项一行可点的框，整句看得全
  const short = options.length <= 6 && options.every((option) => textWidth(label(option)) <= 150);
  if (short) {
    return [
      ...buttonLayout(
        options.map((option) =>
          button(label(option), { do: "answer", key: option.key }, "default"),
        ),
      ),
      otherForm,
    ];
  }
  return [
    ...options.map((option) => ({
      tag: "interactive_container",
      width: "fill",
      has_border: true,
      border_color: "grey",
      corner_radius: "8px",
      padding: "8px 12px 8px 12px",
      behaviors: [
        { type: "callback", value: { [CARD_ACTION_KEY]: "1", do: "answer", key: option.key } },
      ],
      elements: [
        markdown(
          `**<font color='violet'>${option.key}</font>**\u3000${escapeCardMarkdown(plainText(option.label, 300))}`,
        ),
      ],
    })),
    otherForm,
  ];
}

const OTHER_ROOM = { template: "orange", tag: "orange" };

/** 标题：「房间｜谁在做什么」，房间放最前，手机上一眼能分清是哪个房间的 */
export function cardTitle(rich: Pick<ImRich, "title" | "room">): string {
  if (!rich.room) return plainText(rich.title, 80);
  return `${plainText(rich.room, 24)}｜${plainText(rich.title, 56)}`;
}

/** 网页链接：飞书 Markdown 只认 http(s)；括号、空格编码掉，免得截断链接 */
function linkMarkdown(link: NonNullable<ImRich["link"]>): string | undefined {
  if (!/^https?:\/\//i.test(link.url)) return undefined;
  const url = link.url.replace(/[()\s<>]/g, (char) => encodeURIComponent(char));
  const label = plainText(link.label, 40).replace(/[[\]<>]/g, "");
  return `[${label}](${url})`;
}

/** 卡片里有几个组件和元素：凡是带 tag 的对象都算（和飞书的计数口径一致，偏保守） */
export function countCardElements(node: unknown): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, item) => sum + countCardElements(item), 0);
  if (!node || typeof node !== "object") return 0;
  // 多图混排里的每张图没有 tag，也按一个算（飞书怎么算没写明，宁可多算）
  const item = node as { tag?: unknown; img_key?: unknown };
  let count = typeof item.tag === "string" || typeof item.img_key === "string" ? 1 : 0;
  for (const value of Object.values(node)) {
    if (value && typeof value === "object") count += countCardElements(value);
  }
  return count;
}

type BuildOptions = {
  /** 合并推送每节右侧的「…」 */
  sectionMenus: boolean;
  /** 合并推送各节的图片放不下：改成只列名字 */
  dropSectionImages?: boolean;
  /** 正文后的图片也放不下（最后的退路）：改成只列名字 */
  dropImages?: boolean;
  /** 各节合成一段 Markdown（项数太多时省元素） */
  compactSections: boolean;
  /** 按字节截短后的正文、各节正文 */
  body?: string;
  sectionBodies?: string[];
  cut?: boolean;
};

/**
 * 单张竖图（高 ÷ 宽超过这个）不撑满宽度：桌面端卡片宽，撑满后一张手机截图要占好几屏。
 * 改成固定 TALL_IMAGE_WIDTH 宽、按比例的高（最高 16:9，再长从顶上裁），点开看全图
 */
const TALL_IMAGE_RATIO = 1.3;
const TALL_IMAGE_WIDTH = 240;
const TALL_IMAGE_MAX_RATIO = 16 / 9;

/** 单张图的尺寸：不知道宽高或不是竖图时撑满宽度（太长的飞书自己从顶上裁到 16:9） */
function singleImageSize(image: ImRichImage): string {
  const ratio = image.width && image.height ? image.height / image.width : 0;
  if (ratio < TALL_IMAGE_RATIO) return "stretch";
  const height = Math.round(TALL_IMAGE_WIDTH * Math.min(ratio, TALL_IMAGE_MAX_RATIO));
  return `${TALL_IMAGE_WIDTH}px ${height}px`;
}

/**
 * 一组图（不超过一页）：1 张是紧跟正文的大图（宽图撑满宽度，竖图固定宽、从顶上裁，点开看全图），
 * 3 张一大两小，2 张、4 张是等大的方格。uniform：翻页、分组时每组都用方格
 */
function imageGroup(images: ImRichImage[], uniform: boolean): Record<string, unknown> {
  if (images.length === 1 && !uniform) {
    const image = images[0]!;
    return {
      tag: "img",
      img_key: image.key,
      alt: { tag: "plain_text", content: plainText(image.name, 60) },
      scale_type: "crop_top",
      size: singleImageSize(image),
      corner_radius: "8px",
      preview: true,
    };
  }
  return {
    tag: "img_combination",
    combination_mode: images.length === 3 && !uniform ? "triple" : "bisect",
    corner_radius: "8px",
    img_list: images.map((image) => ({ img_key: image.key })),
  };
}

/** 一共几页（每页最多 FEISHU_IMAGES_PER_PAGE 张） */
export function feishuImagePages(count: number): number {
  return Math.max(1, Math.ceil(count / FEISHU_IMAGES_PER_PAGE));
}

/**
 * 分页：页数不变，张数在各页之间匀开（10 张是 4、3、3，不是 4、4、2），
 * 每页都是 3～4 张、方格都是两行，翻页时卡片高度不跳；只有 5 张时第二页 2 张、少一行
 */
function balancedPages<T>(items: T[]): T[][] {
  const pages = feishuImagePages(items.length);
  const base = Math.floor(items.length / pages);
  const extra = items.length % pages;
  const groups: T[][] = [];
  let start = 0;
  for (let page = 0; page < pages; page += 1) {
    const size = base + (page < extra ? 1 : 0);
    groups.push(items.slice(start, start + size));
    start += size;
  }
  return groups;
}

/** 不翻页的图：一页放得下就按张数排，多了按分页那样每组 3～4 张方格往下排 */
function imageGroups(images: ImRichImage[]): Array<Record<string, unknown>> {
  if (images.length <= FEISHU_IMAGES_PER_PAGE) return [imageGroup(images, false)];
  return balancedPages(images).map((group) => imageGroup(group, true));
}

/** 翻页这一行：「‹  2 / 3  ›」居中，到头的一侧按钮置灰 */
function imagePager(page: number, pages: number): Record<string, unknown> {
  const nav = (label: string, target: number, disabled: boolean) => ({
    tag: "button",
    text: { tag: "plain_text", content: label },
    type: "default",
    size: "small",
    width: "default",
    disabled,
    behaviors: [
      {
        type: "callback",
        value: { [CARD_ACTION_KEY]: "1", do: "img_page", page: String(target) },
      },
    ],
  });
  const column = (element: Record<string, unknown>) => ({
    tag: "column",
    width: "auto",
    vertical_align: "center",
    elements: [element],
  });
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "12px",
    horizontal_align: "center",
    columns: [
      column(nav("‹", page - 1, page <= 0)),
      column(markdown(grey(`${page + 1} / ${pages}`))),
      column(nav("›", page + 1, page >= pages - 1)),
    ],
  };
}

/** 正文后面的图：能翻页时一次一页加翻页按钮，否则全部排开 */
function imageElements(rich: ImRich): Array<Record<string, unknown>> {
  const images = rich.images ?? [];
  if (!images.length) return [];
  if (images.length <= FEISHU_IMAGES_PER_PAGE || !rich.imagePager) return imageGroups(images);
  const groups = balancedPages(images);
  const page = Math.min(Math.max(0, Math.trunc(rich.imagePage ?? 0)), groups.length - 1);
  return [imageGroup(groups[page]!, true), imagePager(page, groups.length)];
}

/** 放不下的图退回只列名字：和合并推送里附件那一行同样写法 */
function imageNameLines(locale: ReturnType<typeof imLocaleOf>, images: ImRichImage[]): string[] {
  return images.map(
    (image) =>
      `📎 ${imText(locale, "im.message.attachment", { name: image.name, size: image.size }).replace(/^· /, "")}`,
  );
}

function sectionTitle(section: NonNullable<ImRich["sections"]>[number]): string {
  return `**${escapeCardMarkdown(plainText(section.title, 80))}**${
    section.subtitle ? `\u3000${grey(escapeCardMarkdown(plainText(section.subtitle, 80)))}` : ""
  }`;
}

function sectionElements(
  rich: ImRich,
  options: BuildOptions,
  hasContentAbove: boolean,
): Array<Record<string, unknown>> {
  const sections = rich.sections ?? [];
  const locale = imLocaleOf(rich.locale);
  const dropImages = options.compactSections || options.dropSectionImages || options.dropImages;
  const bodyOf = (index: number) => {
    const body = options.sectionBodies?.[index] ?? sections[index]!.body;
    const images = sections[index]!.images ?? [];
    // 图片放不下：名字接在这一节正文后面
    return dropImages && images.length
      ? [body, ...imageNameLines(locale, images)].filter(Boolean).join("\n")
      : body;
  };
  if (options.compactSections) {
    if (!sections.length) return [];
    return [
      markdown(
        sections
          .map((section, index) => `${sectionTitle(section)}\n${escapeCardMarkdown(bodyOf(index))}`)
          .join("\n<hr>\n"),
      ),
    ];
  }
  const elements: Array<Record<string, unknown>> = [];
  for (const [index, section] of sections.entries()) {
    const body = escapeCardMarkdown(bodyOf(index));
    if (section.fold) {
      elements.push(foldPanel(sectionTitle(section), [markdown(body)]));
      continue;
    }
    if (index > 0 || hasContentAbove) elements.push({ tag: "hr" });
    const menu = options.sectionMenus && !settled(rich) ? (section.menu ?? []) : [];
    elements.push(
      menu.length
        ? {
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [markdown(sectionTitle(section))],
              },
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                // 只有一项（比如「继续问它」）就直接是个文字按钮，不用点开「…」再选
                elements: [
                  menu.length === 1
                    ? button(menu[0]!.label, menu[0]!.value, "primary_text").element
                    : overflow(menu),
                ],
              },
            ],
          }
        : markdown(sectionTitle(section)),
    );
    if (body.trim()) elements.push(markdown(body));
    if (!dropImages && section.images?.length) elements.push(...imageGroups(section.images));
  }
  return elements;
}

/** 卡片最底下的「还有 N 件等你处理」：分隔线下一行小字，右边一个小按钮（能收回调时） */
function pendingElements(pending: NonNullable<ImRich["pending"]>): Array<Record<string, unknown>> {
  const link = pending.link ? linkMarkdown(pending.link) : undefined;
  const line = notation(
    [grey(escapeCardMarkdown(plainText(pending.text, 120))), link]
      .filter(Boolean)
      .join(grey(" · ")),
  );
  if (!pending.action) return [{ tag: "hr" }, line];
  return [
    { tag: "hr" },
    {
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [line],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [button(pending.action.label, pending.action.value, "default").element],
        },
      ],
    },
  ];
}

function build(rich: ImRich, options: BuildOptions): Record<string, unknown> {
  const locale = imLocaleOf(rich.locale);
  const done = settled(rich);
  const base = rich.resolved
    ? rich.resolved.ok
      ? RESOLVED_OK
      : RESOLVED_OTHER
    : rich.moved
      ? { ...MOVED, icon: TONES[rich.tone].icon }
      : TONES[rich.tone];
  // 其他房间的卡片换成橙色，一眼分出不是当前房间；失败（红色）、已处理、已移到下方的颜色不变
  const tone =
    rich.otherRoom && !done && rich.tone !== "danger" ? { ...base, ...OTHER_ROOM } : base;
  const status = rich.resolved?.text ?? rich.moved?.text ?? rich.tag;
  const tags = [
    ...(rich.otherRoom ? [{ text: `#${rich.otherRoom.name}`, color: "orange" }] : []),
    ...(status ? [{ text: status, color: tone.tag }] : []),
  ];
  const elements: Array<Record<string, unknown>> = [];
  // 群里推送 @ 发起人：open_id 只含字母数字下划线和连字符，其余字符一律去掉，免得拼出别的标签
  const ats = (rich.atUsers ?? [])
    .map((user) => user.id.replace(/[^\w-]/g, ""))
    .filter(Boolean)
    .map((id) => `<at id=${id}></at>`)
    .join(" ");
  if (ats) elements.push(markdown(ats));
  const body = options.body ?? rich.body;
  if (body?.trim()) {
    // 长正文先放前面一段，其余收进折叠面板，按钮不至于沉到好几屏以下
    const { head, rest } = splitLongBody(body);
    elements.push(markdown(escapeCardMarkdown(head)));
    if (rest) {
      elements.push(
        foldPanel(grey(imText(locale, "im.card.rest", { count: rest.length })), [
          markdown(escapeCardMarkdown(rest)),
        ]),
      );
    }
  }
  // 图片紧跟正文：点了放大，多了翻页
  if (!options.dropImages) elements.push(...imageElements(rich));
  if (rich.steps?.length) {
    elements.push(
      markdown(
        rich.steps
          .map(
            (step) =>
              `${STEP_ICONS[step.state]} **${escapeCardMarkdown(plainText(step.label, 60))}**${
                step.detail ? `\u3000${grey(escapeCardMarkdown(plainText(step.detail, 120)))}` : ""
              }`,
          )
          .join("\n"),
      ),
    );
  }
  if (rich.options?.length) elements.push(...choiceElements(rich));
  elements.push(...sectionElements(rich, options, elements.length > 0));
  for (const detail of rich.details ?? []) {
    elements.push(
      foldPanel(grey(escapeCardMarkdown(plainText(detail.title, 80))), [
        markdown(escapeCardMarkdown(detail.body)),
      ]),
    );
  }
  // 放不下的图片退回到附件清单里，只列名字
  const listed = [...(rich.attachments ?? []), ...(options.dropImages ? (rich.images ?? []) : [])];
  if (listed.length) {
    // 图片已经放进卡片：剩下的都是文件，标题写「文件」
    const embedded = Boolean(rich.images?.length) && !options.dropImages;
    const title = imText(locale, embedded ? "im.card.files" : "im.card.attachments", {
      count: listed.length,
    });
    const list = listed
      .map(
        (item) =>
          `- ${escapeCardMarkdown(plainText(item.name, 120))}\u3000${grey(escapeCardMarkdown(item.size))}`,
      )
      .join("\n");
    elements.push(
      listed.length > ATTACHMENTS_INLINE
        ? foldPanel(title, [markdown(list)])
        : markdown(`${title}\n${list}`),
    );
  }
  const note = [rich.note, options.cut ? imText(locale, "im.card.cut") : undefined]
    .filter(Boolean)
    .join("\n");
  if (note) elements.push(notation(grey(escapeCardMarkdown(plainText(note, 300)))));
  if (!done) {
    const actions = rich.actions ?? [];
    // 选项（房间、对象、档位）全部铺开；主操作最多 3 个，其余和次要操作一起收进「…」
    const inline = rich.picker ? actions : actions.slice(0, INLINE_ACTIONS_MAX);
    const menu = [...(rich.picker ? [] : actions.slice(INLINE_ACTIONS_MAX)), ...(rich.menu ?? [])];
    const buttons = inline.map((action, index) =>
      button(
        action.label,
        action.value,
        action.style === "danger"
          ? "danger"
          : action.style === "primary" || (!action.style && index === 0 && !rich.picker)
            ? "primary_filled"
            : "default",
      ),
    );
    if (rich.link?.button) buttons.unshift(linkButton(rich.link));
    if (buttons.length || menu.length) {
      elements.push(...buttonLayout(buttons, menu.length ? overflow(menu) : undefined));
    }
    if (rich.more?.actions.length) elements.push(moreSelect(rich.more));
  }
  // 最底下一行淡字：当前发给谁 · 网页链接
  const foot = [
    rich.footer && !done ? grey(escapeCardMarkdown(plainText(rich.footer, 120))) : "",
    rich.link && !(rich.link.button && !done) ? (linkMarkdown(rich.link) ?? "") : "",
  ].filter(Boolean);
  if (foot.length) elements.push(notation(foot.join(grey(" · "))));
  // 再往下：还有等你处理的卡片被冲上去了，一行小字加「放到下面」
  if (rich.pending && !done) elements.push(...pendingElements(rich.pending));
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: { content: plainText(rich.summary, 100) },
    },
    header: {
      title: { tag: "plain_text", content: cardTitle(rich) },
      ...(rich.subtitle
        ? { subtitle: { tag: "plain_text", content: plainText(rich.subtitle, 80) } }
        : {}),
      template: tone.template,
      icon: { tag: "standard_icon", token: tone.icon },
      ...(tags.length
        ? {
            text_tag_list: tags.map((item) => ({
              tag: "text_tag",
              text: { tag: "plain_text", content: plainText(item.text, 20) },
              color: item.color,
            })),
          }
        : {}),
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      vertical_spacing: "8px",
      elements: elements.length ? elements : [markdown(imText(locale, "im.card.empty"))],
    },
  };
}

const byteSize = (card: unknown) => Buffer.byteLength(JSON.stringify(card));
const fits = (card: unknown) =>
  countCardElements(card) <= ELEMENT_BUDGET && byteSize(card) <= BYTE_BUDGET;

/** 按 UTF-8 字节截短：不切断多字节字符 */
function cutToBytes(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > maxBytes) break;
    end += char.length;
  }
  return end >= text.length ? text : `${text.slice(0, end).trimEnd()}…`;
}

const hasSectionImages = (rich: ImRich) =>
  Boolean(rich.sections?.some((section) => section.images?.length));
/** 卡片里有没有图片（正文后的、合并推送各节的） */
export const richHasImages = (rich: ImRich) =>
  Boolean(rich.images?.length) || hasSectionImages(rich);

/**
 * 渲染成飞书消息卡片（JSON 2.0），并保证不超过飞书的上限：
 * 先去掉合并推送每节的「…」，再把各节的图片改成只列名字、各节合成一段，
 * 最后按超出的字节截短最长的文字并注明；还放不下才把正文后的图片也改成只列名字。
 * imagesDropped：有图片没能放进卡片（只列了名字），调用方应另外发。
 * dropImages 为 true 时一开始就不放图片（带图的卡片被飞书拒了，去掉图片重发）
 */
export function renderFeishuCardInfo(
  rich: ImRich,
  dropImages = false,
): { card: Record<string, unknown>; imagesDropped: boolean } {
  let options: BuildOptions = {
    sectionMenus: true,
    compactSections: false,
    ...(dropImages ? { dropImages: true } : {}),
  };
  const done = (card: Record<string, unknown>) => ({
    card,
    imagesDropped:
      (Boolean(rich.images?.length) && Boolean(options.dropImages)) ||
      (hasSectionImages(rich) &&
        Boolean(options.dropImages || options.dropSectionImages || options.compactSections)),
  });
  let card = build(rich, options);
  if (fits(card)) return done(card);
  options = { ...options, sectionMenus: false };
  card = build(rich, options);
  if (fits(card)) return done(card);
  if (hasSectionImages(rich) && !options.dropImages) {
    options = { ...options, dropSectionImages: true };
    card = build(rich, options);
    if (fits(card)) return done(card);
  }
  if (rich.sections?.length) {
    options = { ...options, compactSections: true };
    card = build(rich, options);
    if (fits(card)) return done(card);
  }
  let body = rich.body ?? "";
  let sectionBodies = (rich.sections ?? []).map((section) => section.body);
  for (let attempt = 0; attempt < 6 && !fits(card); attempt += 1) {
    const excess = byteSize(card) - BYTE_BUDGET + 512;
    const textBytes =
      Buffer.byteLength(body) +
      sectionBodies.reduce((sum, item) => sum + Buffer.byteLength(item), 0);
    if (excess <= 0 || !textBytes) break;
    // 按比例从正文和各节里扣：转义会让字节变多，所以多扣一点再量
    const keep = Math.max(0, 1 - (excess * 1.2) / textBytes);
    body = cutToBytes(body, Math.floor(Buffer.byteLength(body) * keep));
    sectionBodies = sectionBodies.map((item) =>
      cutToBytes(item, Math.floor(Buffer.byteLength(item) * keep)),
    );
    options = { ...options, ...(rich.body ? { body } : {}), sectionBodies, cut: true };
    card = build(rich, options);
  }
  if (!fits(card) && rich.images?.length && !options.dropImages) {
    options = { ...options, dropImages: true };
    card = build(rich, options);
  }
  return done(card);
}

export function renderFeishuCard(rich: ImRich): Record<string, unknown> {
  return renderFeishuCardInfo(rich).card;
}
