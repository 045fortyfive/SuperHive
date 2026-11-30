// 文档配图演示数据里的「走查截图」：codex-4 交回的两张手机页面截图（移动端结算页、订单详情页），
// 问题处用红框标出。screens.mjs 起演示 Server 前用无头 Chrome 把这两段 HTML 画成 PNG，按截图语言各画一份。
// 纯演示画面，不是哪个真实应用的界面。

const TEXT = {
  "zh-CN": {
    checkout: "确认订单",
    order: "订单详情",
    items: [
      ["降噪耳机 Pro", "× 1"],
      ["65W 快充充电器", "× 1"],
      ["Type-C 数据线", "× 2"],
    ],
    coupon: "优惠券",
    total: "合计",
    paid: "实付",
    pay: "提交订单",
    status: "已付款 · 待发货",
    noSeparator: "没有千分位",
    noDecimals: "少了小数位",
  },
  en: {
    checkout: "Confirm order",
    order: "Order details",
    items: [
      ["Headphones Pro", "× 1"],
      ["65W charger", "× 1"],
      ["USB-C cable", "× 2"],
    ],
    coupon: "Coupon",
    total: "Total",
    paid: "Paid",
    pay: "Place order",
    status: "Paid · Awaiting shipment",
    noSeparator: "No thousands separator",
    noDecimals: "Missing decimals",
  },
};

/** 画布：手机竖屏，CSS 像素；截成 2 倍 */
export const ASSET_SIZE = { width: 390, height: 420 };

const page = (title, body) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: ${ASSET_SIZE.width}px; height: ${ASSET_SIZE.height}px; overflow: hidden;
    font: 15px/1.45 -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
    color: #1f2328; background: #f4f5f7;
  }
  header {
    height: 52px; display: flex; align-items: center; justify-content: center; position: relative;
    background: #fff; font-weight: 600; font-size: 17px; border-bottom: 1px solid #e7e8eb;
  }
  header::before { content: "‹"; position: absolute; left: 18px; font-size: 26px; font-weight: 400; color: #555; }
  .card { margin: 12px; padding: 4px 16px; background: #fff; border-radius: 12px; }
  .row { display: flex; justify-content: space-between; align-items: center; padding: 11px 0; }
  .row + .row { border-top: 1px solid #f0f1f3; }
  .item { display: flex; gap: 12px; align-items: center; }
  .thumb { width: 36px; height: 36px; border-radius: 8px; background: linear-gradient(135deg, #e5e7eb, #cfd4dc); }
  .muted { color: #8a9099; font-size: 13px; }
  .price { font-variant-numeric: tabular-nums; }
  .off { color: #e5484d; }
  .sum { font-weight: 600; font-size: 17px; }
  .status { margin: 12px 12px 0; padding: 12px 16px; border-radius: 12px; background: #fff; color: #18794e; font-weight: 600; }
  .pay { margin: 0 12px; padding: 11px; border-radius: 999px; background: #e5484d; color: #fff; font-weight: 600; text-align: center; }
  .mark { outline: 2px solid #e5484d; outline-offset: 3px; border-radius: 3px; position: relative; }
  .note {
    position: absolute; right: calc(100% + 12px); top: 50%; transform: translateY(-50%);
    white-space: nowrap; padding: 2px 8px; border-radius: 6px;
    background: #e5484d; color: #fff; font-size: 12px; font-weight: 600;
  }
</style></head><body><header>${title}</header>${body}</body></html>`;

const PRICES = [129900, 29900, 5800];
const COUPON = 2000;
const TOTAL = PRICES.reduce((sum, price) => sum + price, 0) - COUPON;
/** 移动端现在的写法：手拼「¥」+ toFixed(2)，没有千分位 */
const handmade = (cents) => `¥${(cents / 100).toFixed(2)}`;
const formatted = (cents) =>
  new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" }).format(cents / 100);

const items = (text, format) =>
  text.items
    .map(
      ([name, count], index) => `<div class="row">
        <div class="item"><div class="thumb"></div><div>${name}<div class="muted">${count}</div></div></div>
        <span class="price">${format(PRICES[index])}</span>
      </div>`,
    )
    .join("");

/** 移动端结算页：金额没有千分位 */
export function checkoutHtml(locale) {
  const text = TEXT[locale];
  return page(
    text.checkout,
    `<div class="card">${items(text, handmade)}
      <div class="row"><span>${text.coupon}</span><span class="price off">-${handmade(COUPON)}</span></div>
      <div class="row"><span>${text.total}</span><span class="sum price mark">${handmade(TOTAL)}<span class="note">${text.noSeparator}</span></span></div>
    </div>
    <div class="pay">${text.pay}</div>`,
  );
}

/** 订单详情页：优惠显示成「- ¥20」，少了小数位 */
export function orderHtml(locale) {
  const text = TEXT[locale];
  return page(
    text.order,
    `<div class="status">${text.status}</div>
    <div class="card">${items(text, formatted)}
      <div class="row"><span>${text.coupon}</span><span class="price off mark">- ¥${COUPON / 100}<span class="note">${text.noDecimals}</span></span></div>
      <div class="row"><span>${text.paid}</span><span class="sum price">${formatted(TOTAL)}</span></div>
    </div>`,
  );
}
