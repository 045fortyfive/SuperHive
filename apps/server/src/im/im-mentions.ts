import { maskNonMentionText } from "@superhive/protocol";

/**
 * 推进飞书群的消息里，Agent 写的 @名字 换成飞书里真正的提及：对得上房主、群里的访客或群里别的机器人（智能体）时，
 * 按平台 ID 提及（对方会收到通知，被 @ 的机器人会被唤醒）。token 是正文里 @ 后面那段原文（大小写照原文）
 */
export type ImMention = { id: string; name: string; token: string };

/** 和 Hive 认提及同一条规则：@ 前紧贴 ASCII 字母数字或点（邮箱）不算，名字最多 32 个字符 */
const MENTION = /(?<![A-Za-z0-9_.])@([\p{L}\p{N}_.-]{1,32})/gu;

/**
 * 推到 IM 的正文：@ 一律换成全角 ＠（只是转述，不在 IM 里变成提及），只留下 tokens 里那几处半角 @
 * （名字后面紧跟英文句点、连字符的去掉再比），
 * 之后由 linkMentions 换成平台的提及写法。代码、引号、引用行里的照样换成全角（和 Hive 认提及同一套规则），
 * 原文本来就写成全角 ＠ 的也不会变成提及
 */
export function plainExcept(text: string, tokens: readonly string[] = []): string {
  if (!tokens.length || !text.includes("@")) return text.replace(/@/g, "＠");
  const wanted = new Set(tokens.map((token) => token.toLocaleLowerCase()));
  const keep = new Set<number>();
  for (const match of maskNonMentionText(text).matchAll(MENTION)) {
    const token = match[1]!.toLocaleLowerCase();
    if (wanted.has(token) || wanted.has(trimMentionToken(token))) keep.add(match.index);
  }
  return text.replace(/@/g, (at: string, index: number) => (keep.has(index) ? at : "＠"));
}

/** 把留下的半角 @token 换成平台的提及写法；对不上的照原样 */
export function linkMentions(
  text: string,
  mentions: readonly ImMention[] | undefined,
  render: (mention: ImMention) => string,
): string {
  if (!mentions?.length || !text.includes("@")) return text;
  const byToken = new Map(mentions.map((mention) => [mention.token.toLocaleLowerCase(), mention]));
  return text.replace(MENTION, (whole: string, token: string) => {
    const exact = byToken.get(token.toLocaleLowerCase());
    if (exact) return render(exact);
    // @zwork. 认的是 zwork：句点留在提及后面
    const trimmed = trimMentionToken(token);
    const mention = trimmed ? byToken.get(trimmed.toLocaleLowerCase()) : undefined;
    return mention ? render(mention) + token.slice(trimmed.length) : whole;
  });
}

/**
 * 名字后面紧跟的英文句点、连字符（「问下 @zwork.」）：Hive 认提及时算进名字里，
 * 推进群时整个名字对不上就去掉它们再认（见 groupMentions）
 */
export function trimMentionToken(token: string): string {
  return token.replace(/[.-]+$/u, "");
}

/** 平台 ID 只含字母数字下划线和连字符：其余字符一律去掉，免得拼出别的标签 */
const safeId = (id: string) => id.replace(/[^\w-]/g, "");

/** 飞书文字消息里的提及：<at user_id="ou_x">名字</at> */
export function feishuTextAt(mention: Pick<ImMention, "id" | "name">): string {
  return `<at user_id="${safeId(mention.id)}">${mention.name.replace(/[<>"]/g, "")}</at>`;
}

/** 飞书文字消息里原文写的 <at …> 标签换成全角 ＜：只有认出来的 @名字 才变成提及，原文拼不出 @所有人 */
export function escapeTextAt(text: string): string {
  return text.replace(/<(at\b)/gi, "＜$1");
}

/** 截断后的文字结尾落在飞书提及 <at user_id="…">名字</at> 中间时，把这半截提及去掉：半截标签会原样显示出来 */
export function dropBrokenAt(text: string): string {
  const open = text.lastIndexOf("<at ");
  return open >= 0 && !text.includes("</at>", open) ? text.slice(0, open) : text;
}

/** 飞书卡片 Markdown 里的提及：<at id=ou_x></at>（名字由飞书按 ID 显示） */
export function feishuCardAt(mention: Pick<ImMention, "id">): string {
  return `<at id=${safeId(mention.id)}></at>`;
}
