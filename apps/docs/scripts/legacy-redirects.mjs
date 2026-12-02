// 旧文档地址的跳转页。文档站从 GitHub Pages（wangrongding.github.io/SuperHive/）搬到了 superhive.dev，
// 0.6.1 及更早的安装包、npm 上的 README 和外部文章里还是旧链接，所以 GitHub Pages 继续发布，只是内容换成这里生成的跳转页。
//
// 拿构建好的 dist，按同样的路径给每个 HTML 页面生成一个跳转页，再生成一个兜底的 404.html：
//   start/installation/index.html → 跳到 https://superhive.dev/start/installation/
//   dist 里没有的 /SuperHive/xxx    → 404.html 去掉前缀后跳到 https://superhive.dev/xxx
// 地址里的查询参数和 #锚点（README 里有 #安装客户端 这种）原样带过去。只生成 HTML，图片、css 这些不复制。
//
// 用法：node scripts/legacy-redirects.mjs <dist 目录> <输出目录> --target https://superhive.dev/ --legacy-base /SuperHive/
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// 放进 <script> 里的字符串字面量：不能出现 </script>
function scriptString(value) {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function checkTarget(target) {
  const url = new URL(target);
  if (url.protocol !== "https:" || !url.pathname.endsWith("/") || url.search || url.hash) {
    throw new Error(`--target must be an https URL ending with /, received ${target}`);
  }
  return url.href;
}

export function checkLegacyBase(legacyBase) {
  if (!/^\/(?:[\w-]+\/)+$/.test(legacyBase)) {
    throw new Error(`--legacy-base must look like /SuperHive/, received ${legacyBase}`);
  }
  return legacyBase;
}

/** dist 里的相对路径 → 站内路径：index.html → ""，start/installation/index.html → start/installation/ */
export function routeOf(file) {
  const path = file.split(sep).join("/");
  return path === "index.html" ? "" : path.replace(/(^|\/)index\.html$/, "$1");
}

const TEXT = {
  "zh-CN": {
    title: "SuperHive 文档已搬到 superhive.dev",
    moved: "SuperHive 文档已搬到新地址：",
  },
  en: {
    title: "SuperHive docs have moved to superhive.dev",
    moved: "The SuperHive documentation has moved to ",
  },
};

/**
 * 一个页面的跳转页。脚本放在 meta refresh 前面：开着脚本时由它带上查询参数和锚点跳过去，
 * 关了脚本或不跑脚本的爬虫走 meta refresh，canonical 告诉搜索引擎新地址才是正式的。
 * 不加 noindex：GitHub Pages 发不了 301，搜索引擎把 0 秒的 meta refresh 当永久跳转，
 * 再配 canonical 就能把旧地址的收录和权重并到新地址；加了 noindex 和 canonical 是互相矛盾的信号。
 */
export function redirectPage(target, lang = "zh-CN") {
  const text = TEXT[lang] ?? TEXT["zh-CN"];
  const href = escapeHtml(target);
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<title>${text.title}</title>
<link rel="canonical" href="${href}">
<script>location.replace(${scriptString(target)} + location.search + location.hash);</script>
<meta http-equiv="refresh" content="0; url=${href}">
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
<p>${text.moved}<a href="${href}">${href}</a></p>
</body>
</html>
`;
}

/** 兜底页：GitHub Pages 对不存在的 /SuperHive/xxx 返回它，去掉前缀后跳到新域名的同一路径 */
export function notFoundPage(target, legacyBase) {
  const href = escapeHtml(target);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${TEXT["zh-CN"].title}</title>
<meta name="robots" content="noindex">
<script>
(function () {
  var base = ${scriptString(legacyBase)};
  var path = location.pathname;
  var rest = path.toLowerCase().indexOf(base.toLowerCase()) === 0 ? path.slice(base.length) : "";
  location.replace(${scriptString(target)} + rest.replace(/^\\/+/, "") + location.search + location.hash);
})();
</script>
<noscript><meta http-equiv="refresh" content="0; url=${href}"></noscript>
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
<p>${TEXT["zh-CN"].moved}<a href="${href}">${href}</a></p>
<p lang="en">${TEXT.en.moved}<a href="${href}">${href}</a></p>
</body>
</html>
`;
}

function htmlFiles(directory, root = directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filepath = join(directory, entry.name);
    if (entry.isDirectory()) return htmlFiles(filepath, root);
    return entry.name.endsWith(".html") ? [relative(root, filepath)] : [];
  });
}

/** 生成全部跳转页，返回写出的文件（相对输出目录）和各自的跳转目标 */
export function buildLegacyRedirects({ dist, out, target, legacyBase }) {
  const site = checkTarget(target);
  const base = checkLegacyBase(legacyBase);
  const from = resolve(dist);
  const to = resolve(out);
  if (!existsSync(join(from, "index.html"))) {
    throw new Error(`${from} has no index.html; build the docs first`);
  }
  if (to === from || to.startsWith(from + sep) || from.startsWith(to + sep)) {
    throw new Error("The output directory must be outside the dist directory");
  }
  if (existsSync(to) && readdirSync(to).length) {
    throw new Error(`${to} is not empty; remove it first`);
  }
  const pages = [];
  for (const file of htmlFiles(from).sort()) {
    // dist 自己的 404 换成下面的兜底页
    if (file === "404.html") continue;
    const route = routeOf(file);
    const pageTarget = new URL(route, site).href;
    const lang = route === "en/" || route.startsWith("en/") ? "en" : "zh-CN";
    mkdirSync(dirname(join(to, file)), { recursive: true });
    writeFileSync(join(to, file), redirectPage(pageTarget, lang));
    pages.push({ file: file.split(sep).join("/"), target: pageTarget });
  }
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, "404.html"), notFoundPage(site, base));
  return { pages, notFound: "404.html" };
}

function parseArguments(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument.startsWith("--")) {
      const [name, inline] = argument.slice(2).split("=", 2);
      flags[name] = inline ?? argv[++index];
    } else {
      positional.push(argument);
    }
  }
  return { positional, flags };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { positional, flags } = parseArguments(process.argv.slice(2));
  if (positional.length !== 2 || !flags.target || !flags["legacy-base"]) {
    console.error(
      "Usage: node scripts/legacy-redirects.mjs <dist> <out> --target https://superhive.dev/ --legacy-base /SuperHive/",
    );
    process.exit(2);
  }
  const [dist, out] = positional;
  const { pages } = buildLegacyRedirects({
    dist,
    out,
    target: flags.target,
    legacyBase: flags["legacy-base"],
  });
  console.log(
    `Wrote ${pages.length} redirect pages and 404.html to ${out}: ${flags["legacy-base"]}… → ${checkTarget(flags.target)}…`,
  );
}
