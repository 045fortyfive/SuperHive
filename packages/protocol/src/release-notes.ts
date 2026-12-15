/**
 * 发布说明摘要：更新前的弹窗（桌面端、网页版）和更新后右下角的「已更新到 x」卡片用同一份解析，两边显示一样。
 * 桌面端主进程（apps/desktop/src/update-check.ts）和 Server（apps/server/src/release-notes.ts）都从这里取。
 *
 * Release 说明最前面写一节「本版改动 / What's changed」，最多 8 条短句，一条里中英文用「 / 」隔开，
 * 网页按界面语言取一半（apps/web/src/desktop-update.tsx 的 noteForLocale）。
 */

export const RELEASE_REPO = { owner: "wangrongding", name: "SuperHive" } as const;
const RELEASES_PAGE = `https://github.com/${RELEASE_REPO.owner}/${RELEASE_REPO.name}/releases`;

/** 说明摘要最多几条、每条多长：只是提示，完整说明点「完整发布说明」去看 */
export const MAX_RELEASE_NOTES = 8;
export const MAX_RELEASE_NOTE_CHARS = 160;

/** 某个版本的 GitHub Release 页（「看完整说明」链到这里） */
export function releasePageUrl(version: string): string {
  return `${RELEASES_PAGE}/tag/v${version.replace(/^v/, "")}`;
}

/** GitHub API 上某个版本的 Release（拿这一版的说明，不是最新版的） */
export function releaseApiUrl(version: string): string {
  return `https://api.github.com/repos/${RELEASE_REPO.owner}/${RELEASE_REPO.name}/releases/tags/v${version.replace(/^v/, "")}`;
}

function stripMarkdown(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 一条说明超过 160 字时截断，末尾加「…」（按字符算，不拆开中文和表情） */
export function clipReleaseNote(value: string): string {
  const chars = Array.from(value);
  return chars.length > MAX_RELEASE_NOTE_CHARS
    ? `${chars.slice(0, MAX_RELEASE_NOTE_CHARS - 1).join("")}…`
    : value;
}

/**
 * 发布说明摘要：优先取「本版改动 / What's changed」那一节的列表项（一条里中英文用 / 隔开，网页按语言取一半）；
 * 没有这一节就取正文里的列表项。最多 8 条、每条 160 字，纯文本，不带链接和 HTML。
 */
export function summarizeNotes(body: unknown): string[] {
  if (typeof body !== "string") return [];
  const lines = body.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^#{1,6}\s.*(本版改动|what'?s changed)/i.test(line));
  let scope = lines;
  if (heading >= 0) {
    const next = lines.findIndex((line, index) => index > heading && /^#{1,6}\s/.test(line));
    scope = lines.slice(heading + 1, next >= 0 ? next : lines.length);
  }
  const notes: string[] = [];
  for (const line of scope) {
    const item = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (!item) continue;
    const text = stripMarkdown(item[1]!);
    if (text) notes.push(clipReleaseNote(text));
    if (notes.length >= MAX_RELEASE_NOTES) break;
  }
  return notes;
}
