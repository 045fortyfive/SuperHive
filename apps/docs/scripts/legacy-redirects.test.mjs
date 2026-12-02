import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  buildLegacyRedirects,
  escapeHtml,
  notFoundPage,
  redirectPage,
  routeOf,
} from "./legacy-redirects.mjs";

const TARGET = "https://superhive.dev/";
const LEGACY_BASE = "/SuperHive/";

/** 在假的 location 上跑页面里的内联脚本，返回它跳去的地址 */
function runRedirect(html, { pathname = "/SuperHive/", search = "", hash = "" } = {}) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  assert.equal(scripts.length, 1, "expected exactly one inline script");
  let destination;
  vm.runInNewContext(scripts[0], {
    location: { pathname, search, hash, replace: (url) => (destination = url) },
  });
  return destination;
}

function attribute(html, pattern) {
  return html.match(pattern)?.[1];
}

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "legacy-redirects-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeFiles(root, files) {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(
      join(root, file),
      file.endsWith(".html") ? "<!doctype html><title>x</title>" : "x",
    );
  }
}

function listFiles(root, directory = root) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? listFiles(root, join(directory, entry.name))
        : [relative(root, join(directory, entry.name)).split("\\").join("/")],
    )
    .sort();
}

test("dist paths map to site routes", () => {
  assert.equal(routeOf("index.html"), "");
  assert.equal(routeOf("start/installation/index.html"), "start/installation/");
  assert.equal(routeOf("en/index.html"), "en/");
  assert.equal(routeOf("en/reference/cli/index.html"), "en/reference/cli/");
  assert.equal(routeOf("standalone.html"), "standalone.html");
});

test("a redirect page carries meta refresh and canonical, no noindex, and keeps query and anchor", () => {
  const target = "https://superhive.dev/start/installation/";
  const html = redirectPage(target);
  assert.equal(attribute(html, /<html lang="([^"]+)"/), "zh-CN");
  assert.equal(attribute(html, /<meta http-equiv="refresh" content="0; url=([^"]+)"/), target);
  assert.equal(attribute(html, /<link rel="canonical" href="([^"]+)"/), target);
  // 要让搜索引擎把旧地址并到新地址，不能同时 noindex
  assert.ok(!html.includes('name="robots"'));
  // 脚本在 meta refresh 之前，开着脚本时先由它带上锚点跳走
  assert.ok(html.indexOf("<script>") < html.indexOf('http-equiv="refresh"'));
  // 浏览器里的 location.hash 是百分号编码过的中文锚点
  const anchor = `#${encodeURIComponent("安装客户端")}`;
  assert.equal(
    runRedirect(html, {
      pathname: "/SuperHive/start/installation/",
      search: "?from=readme",
      hash: anchor,
    }),
    `${target}?from=readme${anchor}`,
  );
  assert.equal(runRedirect(html), target);
  assert.equal(
    attribute(redirectPage("https://superhive.dev/en/", "en"), /<html lang="([^"]+)"/),
    "en",
  );
});

test("the 404 page strips the old prefix and sends any path to the new domain", () => {
  const html = notFoundPage(TARGET, LEGACY_BASE);
  assert.equal(attribute(html, /<meta name="robots" content="([^"]+)"/), "noindex");
  assert.equal(
    runRedirect(html, { pathname: "/SuperHive/guides/remote-access/", hash: "#step" }),
    "https://superhive.dev/guides/remote-access/#step",
  );
  assert.equal(
    runRedirect(html, { pathname: "/SuperHive/en/gone/page", search: "?q=1" }),
    "https://superhive.dev/en/gone/page?q=1",
  );
  assert.equal(runRedirect(html, { pathname: "/SuperHive/" }), TARGET);
  assert.equal(runRedirect(html, { pathname: "/superhive/en/" }), "https://superhive.dev/en/");
  assert.equal(runRedirect(html, { pathname: "/SuperHive//x" }), "https://superhive.dev/x");
  // 不在旧前缀下的路径一律去首页，不把任意路径拼过去
  assert.equal(runRedirect(html, { pathname: "/elsewhere/" }), TARGET);
  // 没有脚本时只在 noscript 里回首页，开着脚本时不和 location.replace 抢
  assert.match(
    html,
    /<noscript><meta http-equiv="refresh" content="0; url=https:\/\/superhive\.dev\/"><\/noscript>/,
  );
});

test("every HTML page in dist gets a redirect at the same path; assets are not copied", (t) => {
  const root = tempDirectory(t);
  const dist = join(root, "dist");
  const out = join(root, "out");
  writeFiles(dist, [
    "index.html",
    "404.html",
    "start/installation/index.html",
    "en/index.html",
    "en/guides/usage/index.html",
    "_astro/index.css",
    "media/screens/overview.png",
    "pagefind/pagefind.js",
    "sitemap-index.xml",
    "llms.txt",
  ]);
  const { pages } = buildLegacyRedirects({ dist, out, target: TARGET, legacyBase: LEGACY_BASE });
  assert.deepEqual(listFiles(out), [
    "404.html",
    "en/guides/usage/index.html",
    "en/index.html",
    "index.html",
    "start/installation/index.html",
  ]);
  assert.deepEqual(Object.fromEntries(pages.map(({ file, target }) => [file, target])), {
    "en/guides/usage/index.html": "https://superhive.dev/en/guides/usage/",
    "en/index.html": "https://superhive.dev/en/",
    "index.html": "https://superhive.dev/",
    "start/installation/index.html": "https://superhive.dev/start/installation/",
  });
  const english = readFileSync(join(out, "en/guides/usage/index.html"), "utf8");
  assert.equal(attribute(english, /<html lang="([^"]+)"/), "en");
  assert.equal(
    attribute(english, /<link rel="canonical" href="([^"]+)"/),
    "https://superhive.dev/en/guides/usage/",
  );
  // dist 自己的 404 被兜底页替换
  assert.match(readFileSync(join(out, "404.html"), "utf8"), /location\.pathname/);
});

test("refuses unsafe inputs", (t) => {
  const root = tempDirectory(t);
  const dist = join(root, "dist");
  writeFiles(dist, ["index.html"]);
  const options = { dist, out: join(root, "out"), target: TARGET, legacyBase: LEGACY_BASE };
  assert.throws(
    () => buildLegacyRedirects({ ...options, target: "http://superhive.dev/" }),
    /https/,
  );
  assert.throws(
    () => buildLegacyRedirects({ ...options, target: "https://superhive.dev/docs" }),
    /ending with/,
  );
  assert.throws(() => buildLegacyRedirects({ ...options, legacyBase: "SuperHive" }), /legacy-base/);
  assert.throws(
    () => buildLegacyRedirects({ ...options, out: join(dist, "redirects") }),
    /outside/,
  );
  assert.throws(
    () => buildLegacyRedirects({ ...options, dist: join(root, "missing") }),
    /index\.html/,
  );
  writeFiles(join(root, "out"), ["keep.txt"]);
  assert.throws(() => buildLegacyRedirects(options), /not empty/);
  assert.deepEqual(readdirSync(join(root, "out")), ["keep.txt"]);
});

test("escapes attribute and script contexts", () => {
  assert.equal(escapeHtml(`a&"<>`), "a&amp;&quot;&lt;&gt;");
  const html = redirectPage('https://superhive.dev/x"</script><b>/');
  assert.doesNotMatch(html, /<\/script><b>/);
  assert.doesNotMatch(html, /href="https:\/\/superhive\.dev\/x"</);
});
