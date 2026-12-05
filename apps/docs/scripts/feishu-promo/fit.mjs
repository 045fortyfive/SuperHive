// 宣传图第 3 块（消息流 + 成员栏）截多高：feishu-promo.mjs 第一遍量出来的位置（CSS 像素，相对顶栏左上角）算第二遍的窗口高度。
// 单独放一个文件，不连浏览器就能测（scripts/feishu-promo.test.mjs）

const pick = (marks, prefix) =>
  Object.entries(marks)
    .filter(([key]) => new RegExp(`^${prefix}\\d+$`).test(key))
    .map(([, r]) => r);

/** 消息流截到哪：最下面那行闲聊下面留 12px，不带进输入框 */
export const chatBottom = (m) => Math.min(m.fold.y + m.fold.height + 12, m.composer.y - 4);

/**
 * 第二遍的窗口能取哪些高度。消息流贴底，窗口每矮 1px，消息整体往上挪 1px；成员栏从上往下排，不跟着动。
 * 从「成员栏露出最后一个在线的」那个高度往上找两边都切在空白处的：消息流顶上不露半条消息，成员栏底下不切半行。
 * 从矮到高排，连着的几个像素只留最矮的那个；bottom 是截图底边（相对第一遍的窗口顶）
 */
export function cleanHeights(m, tall) {
  // 截图底边到窗口底边的距离，窗口高矮都一样（输入框贴着窗口底）
  const below = tall - chatBottom(m);
  const items = pick(m, "item").filter((r) => r.height > 0);
  const rows = pick(m, "row").filter((r) => r.height > 0);
  const top = m.view.y;
  const start = Math.ceil(m.online.y + m.online.height + 4 + below);
  const found = [];
  let previous = false;
  for (let height = start; height < start + 600; height++) {
    const shift = tall - height;
    const bottom = chatBottom(m) - shift;
    // 消息流顶上：每一项要么整个藏在上面，要么整个露出来
    const chatClean = items.every(
      (r) => r.y + r.height - shift <= top + 4 || r.y - shift >= top + 2,
    );
    // 成员栏底下：切线不压在任何一行的头像和字上（每行上下各留 6px 空白）
    const membersClean = rows.every((r) => bottom <= r.y + 6 || bottom >= r.y + r.height - 6);
    const clean = chatClean && membersClean;
    if (clean && !previous) found.push({ height, bottom });
    previous = clean;
  }
  return found;
}

/** 最矮的那个：成员栏刚好露出最后一个在线的 */
export function pickHeight(m, tall) {
  const [first] = cleanHeights(m, tall);
  if (!first) throw new Error("找不到两边都切在空白处的窗口高度");
  return first;
}
