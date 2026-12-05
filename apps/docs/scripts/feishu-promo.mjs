#!/usr/bin/env node
// 飞书群宣传图（public/media/promo/feishu-group.*.png）：一条命令截界面、排版、出图。
//
//   pnpm --filter @superhive/docs promo:feishu                 # 全部重出：16:9 中英×浅深，1:1 中文浅色；之后跑 home:media 更新首页 WebP
//   pnpm --filter @superhive/docs promo:feishu --keep-raw <目录>  # 界面截图留在这个目录
//   pnpm --filter @superhive/docs promo:feishu --raw <目录>    # 不起演示 Server，用留下的界面截图只重新排版（改版式、文案时用）
//
// 右边的 SuperHive 界面是真的：和 docs:screens 同一个演示 Server（screens/demo-server.mjs）里绑了飞书群的
// 「结算改版项目群」，截侧栏和消息流；左边的飞书手机群聊是 feishu-promo/layout.mjs 画的示意，不是飞书截图。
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
import { FORMATS, promoHtml } from "./feishu-promo/layout.mjs";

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
 * 界面截图：绑了飞书群的房间。宽度不到 1100 时右侧成员栏自动收起，只剩左侧栏和消息流。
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

/** 页面里量位置：顶栏、群里别的机器人发的那条、最下面那行折起来的闲聊、输入框、侧栏和里面的飞书分组 */
const MEASURE = `(async () => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; };
  const header = await __shot.find(".chat-header");
  const bot = await __shot.find("article.message", (el) => el.querySelector(".message-via-bot"));
  const fold = await __shot.find(".chatter-fold");
  const group = await __shot.find('.room-group[data-group="feishu"]');
  const panel = await __shot.find(".rooms-panel");
  const composer = await __shot.find(".composer");
  return { header: box(header), bot: box(bot), fold: box(fold), group: box(group), panel: box(panel), composer: box(composer) };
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
      // 第一遍：视口放高，量出机器人那条离顶栏多远
      const tall = 900;
      const first = await capture(
        {
          ...baseShot(`${key} 量位置`, chat.viewport, tall),
          clip: `__shot.rect(".chat-header")`,
          marks: MEASURE,
        },
        scratch,
        output,
      );
      fs.rmSync(scratch, { force: true });
      const m = first.marks;
      // 第二遍：视口减掉多出来的高度，消息流停在最底下时，机器人那条正好挨着顶栏
      const height = Math.round(tall - (m.bot.y - (m.header.y + m.header.height) - 6));
      // 截到 claude 回复下面那行折起来的闲聊，不带进输入框
      const chatShot = {
        ...baseShot(`${key} 消息流`, chat.viewport, height),
        clip: `(async () => { const m = await ${MEASURE}; const end = m.fold; const bottom = Math.min(end.y + end.height + 12, m.composer.y - 4); return { x: m.header.x, y: m.header.y, width: m.header.width, height: bottom - m.header.y }; })()`,
        marks: MEASURE,
      };
      const chatResult = await capture(chatShot, path.join(rawDir, `${key}.chat.png`), output);
      // 侧栏：视口按桌面常见高度，截到和消息流一样高；飞书分组要在里面
      const sideShot = {
        ...baseShot(`${key} 侧栏`, chat.viewport, 900),
        clip: `(async () => { const m = await ${MEASURE}; return { x: m.panel.x, y: m.panel.y, width: m.panel.width, height: Math.max(${chatResult.clip.height}, m.group.y + m.group.height + 16 - m.panel.y) }; })()`,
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
    .png({ compressionLevel: 9, effort: 10 })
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
