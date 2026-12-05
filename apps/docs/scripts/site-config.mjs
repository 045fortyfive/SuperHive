export function getSiteConfig(environment = process.env) {
  const rawSite = environment.DOCS_SITE_URL?.trim();
  const site = new URL(rawSite || "https://docs.example.invalid");
  if (
    !["https:", "http:"].includes(site.protocol) ||
    site.username ||
    site.password ||
    site.search ||
    site.hash ||
    site.pathname !== "/"
  ) {
    throw new Error("DOCS_SITE_URL must be an http(s) origin, without credentials, path or query.");
  }
  const rawBase = environment.DOCS_BASE_PATH || "/";
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*$/.test(rawBase)) {
    throw new Error("DOCS_BASE_PATH must start and end with /, for example /handbook/.");
  }
  const indexable = Boolean(
    rawSite &&
    site.protocol === "https:" &&
    !["localhost", "0.0.0.0", "[::1]"].includes(site.hostname) &&
    !site.hostname.startsWith("127.") &&
    !site.hostname.endsWith(".localhost") &&
    !site.hostname.endsWith(".invalid") &&
    environment.DOCS_NOINDEX !== "true",
  );
  return { site: site.origin, base: rawBase, indexable };
}

/**
 * 文档站的访问统计：项目自部署的 Umami（和应用的匿名使用统计同一台），单独一个「SuperHive 文档」站点，
 * 不和应用每天在用的电脑数混在一起。Umami 不用 Cookie、不存 IP；浏览器设了「请勿跟踪」时不记。
 */
export const docsAnalytics = {
  src: "https://60.205.92.58/script.js",
  websiteId: "063d307e-dcb0-4efd-8855-2408b39f75e9",
  domain: "superhive.dev",
};

/**
 * 只有正式站（https://superhive.dev）的页面带统计脚本：本机预览、没配地址的构建、别人部署的副本都不带，
 * 不往我们的统计里灌数据。脚本自己再按 data-domains 核对一遍当前域名（Cloudflare 的预览地址也不记）。
 */
export function analyticsFor(site) {
  const url = new URL(site);
  return url.protocol === "https:" && url.hostname === docsAnalytics.domain
    ? docsAnalytics
    : undefined;
}

export function withBase(pathname, base) {
  return `${base}${pathname.replace(/^\//, "")}`;
}

const publicRoot = fileURLToPath(new URL("../public/", import.meta.url));
/** 按 2 倍像素截取、明暗各一张的图：真实界面截图（docs:screens）和宣传图（promo:feishu） */
export const RETINA_MEDIA = /^\/media\/(screens|promo)\//;

/** 英文页的配图：有 名字.en.扩展名 的英文版就换成它，没有就沿用中文图 */
export function localizedMedia(source, lang) {
  if (lang !== "en") return source;
  const english = source.replace(/(\.[a-z]+)$/, ".en$1");
  return existsSync(resolve(publicRoot, english.slice(1))) ? english : source;
}

// `![说明](/media/screens/名字.png)` 展开成明暗两张真实界面截图，跟随文档主题切换；
// 宣传图 `/media/promo/名字.png` 同样处理。英文页优先用 名字.en.dark.png / 名字.en.light.png 这套英文图。
export function themedScreenshot(node, lang = "zh-CN") {
  const source =
    node.type === "element" && node.tagName === "img" ? node.properties?.src : undefined;
  const match =
    typeof source === "string" && source.match(/^\/media\/(screens|promo)\/([\w-]+)\.png$/);
  if (!match) return [node];
  const [, dir, stem] = match;
  const root = resolve(publicRoot, "media", dir);
  if (!existsSync(resolve(root, `${stem}.dark.png`))) return [node];
  const name =
    lang === "en" && existsSync(resolve(root, `${stem}.en.dark.png`)) ? `${stem}.en` : stem;
  return ["light", "dark"].map((theme) => ({
    ...node,
    properties: {
      ...node.properties,
      src: `/media/${dir}/${name}.${theme}.png`,
      className: ["docs-shot", theme === "light" ? "dark:sl-hidden" : "light:sl-hidden"],
    },
  }));
}

export function prefixContentUrls(base) {
  return () => (tree, file) => {
    // 英文页在 src/content/docs/en/ 下
    const lang = /[\\/]content[\\/]docs[\\/]en[\\/]/.test(file?.path ?? "") ? "en" : "zh-CN";
    function visit(node) {
      if (node.children)
        node.children = node.children.flatMap((child) => themedScreenshot(child, lang));
      if (node.type === "element" && node.properties) {
        if (node.tagName === "img") {
          if (typeof node.properties.src === "string" && node.properties.src.startsWith("/media/"))
            node.properties.src = localizedMedia(node.properties.src, lang);
          const source = node.properties.src;
          node.properties.loading = "lazy";
          node.properties.decoding = "async";
          if (typeof source === "string" && source.startsWith("/media/")) {
            const root = resolve(publicRoot);
            const path = resolve(root, source.slice(1));
            if (path.startsWith(`${root}/`) && existsSync(path)) {
              const image = readFileSync(path);
              if (source.endsWith(".svg")) {
                const viewBox = image
                  .toString()
                  .match(/viewBox=["']\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*["']/);
                if (viewBox) {
                  node.properties.width = Number(viewBox[1]);
                  node.properties.height = Number(viewBox[2]);
                }
              } else if (source.endsWith(".png") && image.length >= 24) {
                // 界面截图、宣传图按 2 倍像素截取，按一半尺寸显示才清晰
                const scale = RETINA_MEDIA.test(source) ? 2 : 1;
                node.properties.width = image.readUInt32BE(16) / scale;
                node.properties.height = image.readUInt32BE(20) / scale;
              }
            }
          }
        }
        for (const attribute of ["href", "src"]) {
          const value = node.properties[attribute];
          if (typeof value === "string" && value.startsWith("/") && !value.startsWith("//")) {
            node.properties[attribute] = withBase(value, base);
          }
        }
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
