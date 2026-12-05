#!/usr/bin/env node
// 飞书群宣传图（public/media/promo/feishu-group.*.png）：一条命令截界面、排版、出图。
//
//   pnpm --filter @superhive/docs promo:feishu                 # 全部重出：16:9 中英×浅深，1:1 中文浅色；之后跑 home:media 更新首页 WebP
//   pnpm --filter @superhive/docs promo:feishu --keep-raw <目录>  # 界面截图留在这个目录
//   pnpm --filter @superhive/docs promo:feishu --raw <目录>    # 不起演示 Server，用留下的界面截图只重新排版（改版式、文案时用）
//
// 右边的 SuperHive 界面是真的：和 docs:screens 同一个演示 Server（screens/demo-server.mjs）里绑了飞书群的
// 「结算改版项目群」，截侧栏，和消息流连同右边的成员栏（房间里在线的 Agent 和人）；左边的飞书手机群聊是
// feishu-promo/layout.mjs 画的示意，不是飞书截图。
// 版式、文案都在 layout.mjs；用同一个无头 Chrome 按 2 倍像素拍下来。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { findChrome, launchChrome } from "../../../scripts/screenshot.mjs";
import { checkoutHtml, orderHtml } from "./screens/demo-assets.mjs";
import { SCALE, TIME_ZONE, captureShot, renderAsset, startDemo } from "./screens.mjs";
import { cleanHeights } from "./feishu-promo/fit.mjs";
import { FORMATS, PHONE_MIN_HEIGHT, promoHtml, stackLayout } from "./feishu-promo/layout.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const OUT_DIR = path.resolve(import.meta.dirname, "../public/media/promo");

/** 出哪几张：16:9 中英、浅深各一张；1:1 只要中文浅色 */
const OUTPUTS = [
  ...["zh-CN", "en"].flatMap((locale) =>
    ["light", "dark"].map((theme) => ({ format: "wide", locale, theme })),
  ),
  { format: "square", locale: "zh-CN", theme: "light" },
];

/**
 * 界面截图：绑了飞书群的房间。窗口宽过 1100 才有右侧成员栏，所以按 1100 出头截（layout.mjs 的 chat.viewport）。
 * 房主在演示数据里叫「荣顶」，宣传图里换成另一个演示名字（房间里没有的），不出现真实的人名
 */
const baseShot = (name, width, height) => ({
  name,
  room: "checkout-group",
  width,
  height,
  rename: { pairs: [["荣顶", "沈川"]], exact: { 荣: "沈" } },
  forbid: ["荣顶", "Rong", "汪"],
  palette: false,
});

/**
 * 页面里量位置：顶栏、消息流可见范围和里面的每一项、最下面那行折起来的闲聊、输入框、侧栏和里面的飞书分组、
 * 成员栏和里面的每一行（在线的排在「离线」前面，最后几个是人）。消息流贴底时会跟着排版挪一会儿，量到两次一样为止
 */
const MEASURE = `(async () => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; };
  const header = await __shot.find(".chat-header");
  const view = await __shot.find(".message-list");
  const content = await __shot.find(".message-scroll-content");
  const group = await __shot.find('.room-group[data-group="feishu"]');
  const panel = await __shot.find(".rooms-panel");
  const composer = await __shot.find(".composer");
  const list = await __shot.find(".members-panel .member-list");
  await __shot.find(".chatter-fold");
  const read = () => {
    const folds = [...content.querySelectorAll(".chatter-fold")];
    const rows = [...list.querySelectorAll(".member-row, .offline-label")];
    const online = rows.filter((row) => row.matches(".member-row") && !row.querySelector(".member.muted"));
    if (!online.length) throw new Error("成员栏里没有在线的成员：窗口宽度不到 1100 时成员栏会收起");
    return {
      header: box(header), view: box(view), fold: box(folds[folds.length - 1]), composer: box(composer),
      group: box(group), panel: box(panel), members: box(list.closest(".members-panel")),
      online: box(online[online.length - 1]),
      ...Object.fromEntries([...content.children].map((el, i) => ["item" + i, box(el)])),
      ...Object.fromEntries(rows.map((el, i) => ["row" + i, box(el)])),
    };
  };
  let last = JSON.stringify(read());
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const now = JSON.stringify(read());
    if (now === last) break;
    last = now;
  }
  return JSON.parse(last);
})()`;

export function fileName({ format, locale, theme }) {
  const base = format === "square" ? "feishu-group.square" : "feishu-group";
  return `${base}${locale === "en" ? ".en" : ""}.${theme}.png`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      raw: { type: "string" },
      "keep-raw": { type: "string" },
      out: { type: "string", default: OUT_DIR },
      chrome: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(
      fs
        .readFileSync(import.meta.filename, "utf8")
        .split("\n")
        .slice(1, 10)
        .join("\n"),
    );
    return;
  }
  if (!values.raw && !fs.existsSync(path.join(ROOT, "apps/web/dist/index.html")))
    throw new Error("没有网页构建产物（apps/web/dist），先跑 pnpm --filter @superhive/web build");

  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hive-feishu-promo-")));
  const rawDir = values.raw
    ? path.resolve(values.raw)
    : (values["keep-raw"] ?? path.join(home, "raw"));
  let chrome;
  try {
    chrome = await launchChrome(findChrome(values.chrome));
    const { cdp } = chrome;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: TIME_ZONE });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });

    if (!values.raw) await captureRaw(cdp, home, path.resolve(rawDir));

    fs.mkdirSync(path.resolve(values.out), { recursive: true });
    for (const output of OUTPUTS) {
      const key = rawKey(output);
      const raw = JSON.parse(fs.readFileSync(path.join(rawDir, `${key}.json`), "utf8"));
      for (const part of ["chat", "side"]) {
        const png = fs.readFileSync(path.join(rawDir, `${key}.${part}.png`));
        raw[part].src = `data:image/png;base64,${png.toString("base64")}`;
      }
      const file = path.join(path.resolve(values.out), fileName(output));
      await renderPromo(cdp, promoHtml({ ...output, ...raw }), FORMATS[output.format], file);
    }
    cdp.close();
  } finally {
    await chrome?.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** 界面截图按「版式 · 语言 · 主题」各截一张：两种版式要的窗口大小不一样 */
const rawKey = ({ format, locale, theme }) => `${format}.${locale}.${theme}`;

async function captureRaw(cdp, home, rawDir) {
  fs.mkdirSync(rawDir, { recursive: true });
  // 演示 Server 起来时要上传两张走查截图（web 房间里的，宣传图用不到），照常画好
  await renderAsset(cdp, checkoutHtml("zh-CN"), path.join(home, "assets/checkout.png"));
  await renderAsset(cdp, orderHtml("zh-CN"), path.join(home, "assets/order.png"));
  const demo = await startDemo(home);
  const capture = async (shot, file, output) => {
    try {
      return await captureShot(cdp, demo, shot, output.theme, file, output.locale);
    } catch (error) {
      if (/本机路径/.test(error?.message)) throw error;
      console.warn(`[promo] ${shot.name} 重截一次：${error?.message ?? error}`);
      return await captureShot(cdp, demo, shot, output.theme, file, output.locale);
    }
  };
  try {
    for (const output of OUTPUTS) {
      const { chat } = FORMATS[output.format];
      const key = rawKey(output);
      const scratch = path.join(rawDir, `${key}.measure.png`);
      // 第一遍：视口放高，量出消息流和成员栏里每一项的位置
      const tall = 1000;
      const measure = async (viewport) => {
        const result = await capture(
          {
            ...baseShot(`${key} 量位置`, viewport, tall),
            clip: `__shot.rect(".chat-header")`,
            marks: MEASURE,
          },
          scratch,
          output,
        );
        fs.rmSync(scratch, { force: true });
        return result.marks;
      };
      // 第二遍的窗口多大：三块一排的（16:9）按 chat.viewport 宽、两边都切在空白处的最矮高度；
      // 1:1 的右栏再试几个宽一点的窗口（消息换行跟着变，能切的高度也变），取缩放最大、手机还放得下的那个
      let plan;
      const widths = FORMATS[output.format].stack
        ? Array.from({ length: 13 }, (_, i) => chat.viewport + i * 8)
        : [chat.viewport];
      for (const viewport of widths) {
        const m = await measure(viewport);
        const width = m.members.x + m.members.width - m.header.x;
        for (const target of cleanHeights(m, tall)) {
          const fit = stackLayout(
            output.format,
            { width, height: target.bottom - m.header.y },
            { width: m.panel.width, height: m.group.height + 22 },
          );
          if (!fit) {
            plan ??= { viewport, target };
            break;
          }
          if (fit.phoneHeight < PHONE_MIN_HEIGHT) continue;
          if (!plan || fit.chatScale > plan.scale + 1e-6)
            plan = { viewport, target, scale: fit.chatScale };
        }
      }
      if (!plan) throw new Error(`${key} 找不到两边都切在空白处、手机也放得下的截图高度`);
      const { viewport, target } = plan;
      // 第二遍：按算好的大小截，从顶栏截到最下面那行闲聊，左边消息流、右边成员栏一起
      const chatShot = {
        ...baseShot(`${key} 消息流和成员栏`, viewport, target.height),
        clip: `(async () => { const m = await ${MEASURE}; return { x: m.header.x, y: m.header.y, width: m.members.x + m.members.width - m.header.x, height: Math.min(m.fold.y + m.fold.height + 12, m.composer.y - 4) - m.header.y }; })()`,
        marks: MEASURE,
      };
      const chatResult = await capture(chatShot, path.join(rawDir, `${key}.chat.png`), output);
      // 和第一遍算的对不上（比如消息还在挪），切线就可能压在字上：停下来，不出一张切坏的图
      if (Math.abs(chatResult.clip.height - target.bottom) > 2)
        throw new Error(
          `${key} 消息流截到 ${chatResult.clip.height}，和算好的 ${Math.round(target.bottom)} 对不上`,
        );
      // 侧栏：视口按桌面常见高度，截到和消息流一样高，飞书分组要在里面；
      // 叠在手机下面的（1:1）只截飞书分组那一段，上下留一点，框得下高亮的圈
      const sideClip = FORMATS[output.format].stack
        ? `{ x: m.panel.x, y: m.group.y - 12, width: m.panel.width, height: m.group.height + 22 }`
        : `{ x: m.panel.x, y: m.panel.y, width: m.panel.width, height: Math.max(${chatResult.clip.height}, m.group.y + m.group.height + 16 - m.panel.y) }`;
      const sideShot = {
        ...baseShot(`${key} 侧栏`, viewport, 900),
        clip: `(async () => { const m = await ${MEASURE}; return ${sideClip}; })()`,
        marks: MEASURE,
      };
      const sideResult = await capture(sideShot, path.join(rawDir, `${key}.side.png`), output);
      fs.writeFileSync(
        path.join(rawDir, `${key}.json`),
        JSON.stringify({ chat: chatResult, side: sideResult }),
      );
    }
  } finally {
    await demo.stop();
  }
}

/** 把排好的版式拍成 PNG */
async function renderPromo(cdp, html, size, file) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: size.width,
    height: size.height,
    deviceScaleFactor: SCALE,
    mobile: false,
  });
  await cdp.send("Page.navigate", { url: "about:blank" });
  await cdp.send("Page.navigate", {
    url: `data:text/html;base64,${Buffer.from(html).toString("base64")}`,
  });
  await cdp.evaluate(`(async () => {
    while (document.readyState !== "complete") await new Promise((r) => setTimeout(r, 50));
    await document.fonts.ready;
    await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
  })()`);
  const overflow = await cdp.evaluate(`window.__overflow ? window.__overflow() : []`);
  // 字放不下就停下来，不出一张被截断的图：改短文案或调 layout.mjs 的尺寸
  if (overflow?.length)
    throw new Error(`${path.basename(file)} 有字放不下：${JSON.stringify(overflow)}`);
  const shot = await cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
  });
  await sharp(Buffer.from(shot.data, "base64"))
    // 不转 256 色调色板（sharp 的 effort 会打开它）：大片白底会被量化成一块灰的，1:1 成员栏下半截出现过
    .png({ compressionLevel: 9 })
    .toFile(file);
  console.log(
    `${path.relative(process.cwd(), file)}  ${size.width * SCALE}×${size.height * SCALE}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main();
  } catch (error) {
    console.error(`[promo] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
