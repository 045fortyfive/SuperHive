/**
 * 生成飞书卡片里发送者行用的头像图（apps/server/src/im/avatar-images.ts）：和网页一样，Agent 用
 * apps/web/src/provider-logos.tsx 里的各家标识（浅灰圆底、居中 60%），认不出的 Agent 写「AI」，人类用一张
 * 中性的人像。用仓库自带的隔离无头 Chrome（scripts/screenshot.mjs）把每张截成 100×100 的 PNG，再写成 base64
 * 模块：Server 会被 esbuild 打成单文件，放成模块就不用另外拷资源。改了标识后重跑：
 *
 *   pnpm --filter @superhive/server im:avatars
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { AGENT_AVATARS } from "@superhive/protocol";

const ROOT = path.resolve(import.meta.dirname, "../../..");
// react、react-dom 是网页的依赖：从 apps/web 解析。标识组件里的 JSX 按经典写法编译，要全局的 React
const webRequire = createRequire(path.join(ROOT, "apps/web/package.json"));
const React = webRequire("react") as typeof import("react");
const { renderToStaticMarkup } = webRequire(
  "react-dom/server",
) as typeof import("react-dom/server");
(globalThis as { React?: unknown }).React = React;
const { ProviderLogo } = await import("../../web/src/provider-logos.tsx");

/** 截图脚本的视口至少 200×200、缩放至少 0.5：按 200 画、0.5 倍截，得到 100×100 的图（手机 3 倍屏上 32px 够清楚） */
const CSS_SIZE = 200;
const SCALE = 0.5;
const SIZE = CSS_SIZE * SCALE;
const BACKGROUND = "#eff0f1";
const INK = "#1f2329";
const PERSON =
  '<svg viewBox="0 0 24 24" fill="#8f959e"><circle cx="12" cy="8.2" r="4.2"/><path d="M3.8 20.4c0-4.2 3.7-7 8.2-7s8.2 2.8 8.2 7v.6H3.8z"/></svg>';

const glyphs: Record<string, string> = {
  ...Object.fromEntries(
    AGENT_AVATARS.map((name) => [
      name,
      renderToStaticMarkup(React.createElement(ProviderLogo, { provider: name })),
    ]),
  ),
  agent: `<span class="text">AI</span>`,
  human: PERSON,
};

const work = fs.mkdtempSync(path.join(os.tmpdir(), "hive-im-avatars-"));
try {
  const html = path.join(work, "avatars.html");
  fs.writeFileSync(
    html,
    `<!doctype html><meta charset="utf-8"><style>
      html, body { margin: 0; width: ${CSS_SIZE}px; height: ${CSS_SIZE}px; overflow: hidden; background: ${BACKGROUND}; }
      .box { width: ${CSS_SIZE}px; height: ${CSS_SIZE}px; display: grid; place-items: center; color: ${INK}; }
      .box svg { display: block; width: 60%; height: 60%; }
      .box[data-name="mimo"] svg { width: 80%; }
      .box[data-name="human"] svg { width: 66%; height: 66%; margin-top: 10%; }
      .text { font: 600 ${Math.round(CSS_SIZE * 0.32)}px/1 -apple-system, "PingFang SC", sans-serif; letter-spacing: 0.02em; color: #646a73; }
    </style><div class="box app-shell" id="box"></div><script>
      const glyphs = ${JSON.stringify(glyphs)};
      const render = () => {
        const name = decodeURIComponent(location.hash.slice(1));
        const box = document.getElementById("box");
        box.dataset.name = name;
        box.innerHTML = glyphs[name] ?? "";
      };
      addEventListener("hashchange", render);
      render();
    </script>`,
  );
  const images: Record<string, string> = {};
  for (const name of Object.keys(glyphs)) {
    const out = path.join(work, `${name}.png`);
    execFileSync(
      process.execPath,
      [
        path.join(ROOT, "scripts/screenshot.mjs"),
        "--url",
        `file://${html}`,
        "--room",
        name,
        "--width",
        String(CSS_SIZE),
        "--height",
        String(CSS_SIZE),
        "--scale",
        String(SCALE),
        "--settle",
        "200",
        "--out",
        out,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    images[name] = fs.readFileSync(out).toString("base64");
  }
  const target = path.join(ROOT, "apps/server/src/im/avatar-images.ts");
  fs.writeFileSync(
    target,
    `// 由 apps/server/scripts/render-im-avatars.ts 生成，不要手改：飞书卡片发送者行的头像（${SIZE}×${SIZE} PNG，base64）\n` +
      `export const IM_AVATAR_IMAGES: Record<string, string> = {\n${Object.entries(images)
        .map(([name, data]) => `  ${JSON.stringify(name)}:\n    "${data}",`)
        .join("\n")}\n};\n`,
  );
  console.log(
    `${target}：${Object.keys(images).length} 张，共 ${Math.round(
      Object.values(images).reduce((sum, data) => sum + data.length, 0) / 1024,
    )} KB`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
