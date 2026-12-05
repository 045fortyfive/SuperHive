import assert from "node:assert/strict";
import test from "node:test";
import { chatBottom, cleanHeights, pickHeight } from "./feishu-promo/fit.mjs";

// 第一遍按 1000 高量的位置：顶栏 52 高，消息流从 52 开始；最下面那行闲聊 808~834，输入框从 858 开始；
// 成员栏 4 行在线（每行 52 高，到 574+51=625 为止），下面是「离线」标题和离线的一行
const tall = 1000;
const marks = {
  header: { x: 0, y: 0, width: 524, height: 52 },
  view: { x: 0, y: 52, width: 524, height: 800 },
  fold: { x: 20, y: 808, width: 484, height: 26 },
  composer: { x: 16, y: 858, width: 492, height: 118 },
  online: { x: 533, y: 574, width: 303, height: 51 },
  item0: { x: 10, y: 120, width: 504, height: 100 },
  item1: { x: 10, y: 240, width: 504, height: 40 },
  item2: { x: 10, y: 300, width: 504, height: 500 },
  item3: { x: 10, y: 808, width: 484, height: 26 },
  row0: { x: 533, y: 470, width: 303, height: 52 },
  row1: { x: 533, y: 522, width: 303, height: 52 },
  row2: { x: 533, y: 574, width: 303, height: 51 },
  row3: { x: 533, y: 625, width: 303, height: 36 },
  row4: { x: 533, y: 661, width: 303, height: 52 },
};

const visible = (r, shift) =>
  r.y - shift >= marks.view.y + 2 || r.y + r.height - shift <= marks.view.y + 4;

test("第 3 块截到成员栏最后一个在线的下面，消息流顶上不露半条", () => {
  const { height, bottom } = pickHeight(marks, tall);
  const shift = tall - height;
  assert.equal(bottom, chatBottom(marks) - shift);
  // 在线的都露出来，切线没压到「离线」那一行
  assert.ok(bottom >= marks.online.y + marks.online.height);
  assert.ok(bottom <= marks.row4.y + 6);
  for (const key of ["item0", "item1", "item2", "item3"])
    assert.ok(visible(marks[key], shift), key);
});

test("能切的高度从矮到高排，每个都是两边切在空白处", () => {
  const list = cleanHeights(marks, tall);
  assert.ok(list.length > 1);
  assert.deepEqual(list[0], pickHeight(marks, tall));
  for (const [index, { height, bottom }] of list.entries()) {
    if (index) assert.ok(bottom > list[index - 1].bottom);
    const shift = tall - height;
    for (const key of ["item0", "item1", "item2", "item3"])
      assert.ok(visible(marks[key], shift), key);
    for (const key of ["row0", "row1", "row2", "row3", "row4"]) {
      const r = marks[key];
      assert.ok(bottom <= r.y + 6 || bottom >= r.y + r.height - 6, key);
    }
  }
});
