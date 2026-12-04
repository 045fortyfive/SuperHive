#!/usr/bin/env node
// 把 pi（@earendil-works/pi-coding-agent）官方预打包的 dist/bundle 拷进 dist/vendor/pi，随 superhive 一起发布，
// 内置的 Agent「Bee」跑在它上面。
// 不装 pi 的 npm 依赖树（130 个包、解包 168MB）：bundle 已经把它们打在里面，按需分块加载。
// 同时写 LICENSE（pi 本身，MIT）和 THIRD_PARTY_NOTICES.md（bundle 里打进去的各个包的许可证原文），
// 因为 bundle 压缩时去掉了这些包的版权注释。
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const target = path.join(pkgRoot, "dist", "vendor", "pi");
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

const superhivePkg = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const pinned = superhivePkg.devDependencies?.[PI_PACKAGE];
if (!/^\d+\.\d+\.\d+$/.test(pinned ?? "")) {
  console.error(
    `[vendor-pi] package.json 的 devDependencies 里 ${PI_PACKAGE} 必须写精确版本，现在是 ${pinned}`,
  );
  process.exit(1);
}

/** 按 Node 的查找规则从 fromDir 往上找 node_modules/<name>，返回真实路径 */
function findPackage(name, fromDir) {
  let dir = fromDir;
  for (;;) {
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", ...name.split("/"));
      if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const piDir = findPackage(PI_PACKAGE, pkgRoot);
if (!piDir) {
  console.error(`[vendor-pi] 找不到 ${PI_PACKAGE}：先在仓库根目录 pnpm install`);
  process.exit(1);
}
const piPkg = JSON.parse(readFileSync(path.join(piDir, "package.json"), "utf8"));
if (piPkg.version !== pinned) {
  console.error(
    `[vendor-pi] 装的是 ${piPkg.version}，package.json 锁的是 ${pinned}：先 pnpm install`,
  );
  process.exit(1);
}
const bundleDir = path.join(piDir, "dist", "bundle");
if (!existsSync(path.join(bundleDir, "index.js"))) {
  console.error(
    `[vendor-pi] ${PI_PACKAGE}@${pinned} 里没有 dist/bundle/index.js，换版本时要重新核对接入方式`,
  );
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(path.join(target, "dist"), { recursive: true });
cpSync(bundleDir, path.join(target, "dist", "bundle"), {
  recursive: true,
  filter: (source) => !source.endsWith(".map"),
});
// bundle 按 package.json 认自己的名字、版本和配置目录名；type: module 让 .js 按 ESM 加载
writeFileSync(
  path.join(target, "package.json"),
  `${JSON.stringify(
    {
      name: piPkg.name,
      version: piPkg.version,
      description: `${piPkg.description}（SuperHive 内置运行时只带 dist/bundle）`,
      type: "module",
      piConfig: piPkg.piConfig,
      license: piPkg.license,
      author: piPkg.author,
      repository: piPkg.repository,
      engines: piPkg.engines,
    },
    null,
    2,
  )}\n`,
);

const MIT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

function licenseText(dir) {
  const file = readdirSync(dir).find((name) => /^(licen[cs]e|copying)(\.|$)/i.test(name));
  return file ? readFileSync(path.join(dir, file), "utf8").trim() : undefined;
}

// pi 的 npm 包里没有 LICENSE 文件（package.json 写的是 MIT），按 MIT 原文和作者补上
const piLicense = licenseText(piDir) ?? MIT(`${piPkg.author}, Earendil Works`).trim();
writeFileSync(path.join(target, "LICENSE"), `${piLicense}\n`);

// bundle 里打进去的包：pi 运行依赖的闭包（可选依赖、没装上的跳过）
const seen = new Map();
const queue = [piDir];
while (queue.length) {
  const dir = queue.shift();
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const key = `${pkg.name}@${pkg.version}`;
  if (seen.has(key)) continue;
  seen.set(key, { dir, pkg });
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    const found = findPackage(name, dir);
    if (found) queue.push(found);
  }
}
const entries = [...seen.values()]
  .filter(({ pkg }) => pkg.name !== piPkg.name)
  .sort((a, b) => a.pkg.name.localeCompare(b.pkg.name));
const license = (pkg) =>
  typeof pkg.license === "string" ? pkg.license : (pkg.license?.type ?? "见原包");
const sections = entries.map(({ dir, pkg }) => {
  const text = licenseText(dir);
  const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
  return [
    `## ${pkg.name}@${pkg.version}`,
    "",
    `License: ${license(pkg)}${author ? ` · Author: ${author}` : ""}`,
    "",
    text
      ? "```text\n" + text + "\n```"
      : "(the package ships no license file; see its license field above)",
  ].join("\n");
});
writeFileSync(
  path.join(target, "THIRD_PARTY_NOTICES.md"),
  [
    [
      "# Third-party notices for the bundled pi (used by SuperHive's built-in Bee agent)",
      "",
      `SuperHive ships the prebuilt bundle of ${piPkg.name}@${piPkg.version} (${license(piPkg)}, see LICENSE in this directory).`,
      "The bundle includes code from the packages below; their licenses follow.",
    ].join("\n"),
    ...sections,
  ].join("\n\n") + "\n",
);

console.log(
  `[vendor-pi] ${piPkg.name}@${piPkg.version} → dist/vendor/pi（${entries.length} 个依赖的许可证写进 THIRD_PARTY_NOTICES.md）`,
);
