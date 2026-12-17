#!/usr/bin/env node
// 构建后自检：dist 产物里引用的外部包必须都声明在本包 dependencies 中。
// build:server 用 --packages=external 打包，apps/server 新增运行依赖而漏改这里时，
// npx superhive 安装后会在启动时抛 MODULE_NOT_FOUND；此脚本把问题拦在构建阶段。
import { builtinModules } from "node:module";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const distDir = path.join(pkgRoot, "dist");

async function collectJsFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectJsFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

/** 取裸导入的包名：@scope/name 取前两段，其余取第一段（子路径导入归并到包） */
function packageName(specifier) {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}

const importPattern = /(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["']([^"']+)["']/g;
// pi 的 esbuild 产物里导入没有空格、用双引号，避免把提示词里的 from "..." 当成导入。
const vendorImportPattern = /(?:\bfrom|\bimport\(|\brequire\()"([a-zA-Z@][^"]*)"/g;
// require.resolve 引用的资源也要随包装上（如 codemode 的 WASM）。不能泛匹配 .resolve：
// 除了 path 和 Promise，Server 的开发分支里还有 import.meta.resolve("tsx")。
const resolvePattern =
  /\b(?:require\d*|createRequire\d*\(\s*import\.meta\.url\s*\))\.resolve\s*\(\s*["']([^"']+)["']/g;
const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

function* externalPackages(code, vendor = false) {
  for (const pattern of [vendor ? vendorImportPattern : importPattern, resolvePattern]) {
    for (const [, spec] of code.matchAll(pattern)) {
      if (!/^[a-zA-Z@]/.test(spec) || builtins.has(spec) || spec.startsWith("node:")) continue;
      // 只有未打包的 pi 才走 getAliases() 里的 require3.resolve，bundle 用内嵌的虚拟模块。
      // 仍要检查真正的 typebox 导入。
      if (vendor && pattern === resolvePattern && PI_UNBUNDLED_ALIASES.has(spec)) continue;
      yield packageName(spec);
    }
  }
}

const pkg = JSON.parse(await readFile(path.join(pkgRoot, "package.json"), "utf8"));
// better-sqlite3 是可选依赖：只有 Server 用，npx superhive join 在装不上它（下载预编译超时、本机编译失败）时也能跑
const dependencies = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.optionalDependencies ?? {}),
]);

// 内置 Bee 的 pi bundle 需要的外部包必须在 dependencies。只有确认缺了也能跑的才放行。
const vendorDir = path.join(distDir, "vendor");
const PI_UNBUNDLED_ALIASES = new Set(["typebox", "typebox/compile", "typebox/value"]);
const VENDOR_OPTIONAL = new Set([
  // pi 用 try/catch 动态加载的可选原生包
  "@silvia-odwyer/photon-node",
  "@aws-sdk/signature-v4-crt",
  "kerberos",
  "bufferutil",
  "utf-8-validate",
]);
const allFiles = await collectJsFiles(distDir);
const files = allFiles.filter((file) => !file.startsWith(vendorDir + path.sep));
const vendorFiles = allFiles.filter((file) => file.startsWith(vendorDir + path.sep));
if (files.length === 0) {
  console.error("[check-release-deps] dist 目录为空：请先完成 pnpm build");
  process.exit(1);
}

const missing = new Map();
const found = new Map();
for (const file of files) {
  const code = await readFile(file, "utf8");
  for (const name of externalPackages(code)) {
    if (dependencies.has(name)) {
      found.set(name, (found.get(name) ?? 0) + 1);
      continue;
    }
    if (!missing.has(name)) missing.set(name, new Set());
    missing.get(name).add(path.relative(pkgRoot, file));
  }
}

const vendorExternal = new Map();
for (const file of vendorFiles) {
  const code = await readFile(file, "utf8");
  for (const name of externalPackages(code, true)) {
    if (VENDOR_OPTIONAL.has(name)) continue;
    if (Object.hasOwn(pkg.dependencies ?? {}, name)) {
      found.set(name, (found.get(name) ?? 0) + 1);
      continue;
    }
    if (!vendorExternal.has(name)) vendorExternal.set(name, new Set());
    vendorExternal.get(name).add(path.relative(pkgRoot, file));
  }
}
if (vendorExternal.size > 0) {
  console.error(
    "[check-release-deps] 内置 Bee 用的 pi bundle 引用了未声明的外部包（补进 dependencies，确认可选的才能加到 VENDOR_OPTIONAL）：",
  );
  for (const [name, refs] of vendorExternal)
    console.error(`  ${name}：${[...refs].slice(0, 3).join("、")}`);
  process.exit(1);
}
if (vendorFiles.length === 0) {
  console.error(
    "[check-release-deps] dist/vendor/pi 为空：内置 Bee 用的 pi 没拷进来（pnpm copy:pi）",
  );
  process.exit(1);
}

if (missing.size > 0) {
  console.error(
    "[check-release-deps] dist 中引用了未声明的外部包（补进 dependencies 或 optionalDependencies，版本对齐 apps/server）：",
  );
  for (const [name, refs] of missing) {
    console.error(`  ${name}`);
    for (const ref of refs) console.error(`    ${ref}`);
  }
  process.exit(1);
}

console.log(
  `[check-release-deps] OK：${allFiles.length} 个产物文件，${found.size} 个外部包均已声明`,
);
for (const [name, count] of [...found].sort()) console.log(`  ${name}（引用 ${count} 处）`);

for (const bin of Object.values(pkg.bin ?? {})) {
  if (!existsSync(path.join(pkgRoot, bin))) {
    console.error(`[check-release-deps] bin 入口不存在：${bin}`);
    process.exit(1);
  }
}
