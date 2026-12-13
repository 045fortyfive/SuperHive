#!/usr/bin/env node
// 记下 superhive 包（dist、web、skills）是用哪份源码构建的，供桌面端开发时的 stage 判断要不要重新构建。
//
//   node scripts/build-inputs.mjs begin   构建开头：算一遍源码指纹，记成「构建中」
//   node scripts/build-inputs.mjs end     构建结尾：再算一遍，和开头一致才记成「已构建」，并记下产物的大小和修改时间
//
// 指纹按文件内容算（不看修改时间），切分支、git pull 以后照样对得上；改了测试文件不算。
// 记录放在 packages/superhive/.build-inputs.json：在 dist 外面，不进 npm 包，也不进桌面端的包。
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = 1;

/** 构建会读到的源码（相对仓库根目录）。目录整个算，跳过 SKIPPED_DIRS、点开头的、测试文件。 */
export const BUILD_INPUTS = [
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "skills",
  "packages/protocol/src",
  "packages/protocol/package.json",
  "packages/protocol/tsconfig.json",
  "packages/superhive/src",
  "packages/superhive/scripts",
  "packages/superhive/package.json",
  "packages/superhive/tsconfig.json",
  // esbuild 打包 Server 时会读 tsconfig（target、useDefineForClassFields 等）
  "apps/server/src",
  "apps/server/package.json",
  "apps/server/tsconfig.json",
  // 网页：src、public、index.html，还有 vite 配置和它引用的插件
  "apps/web",
];

/** 构建产物：缺一个就要重新构建；上次构建以后哪个被单独重写过（大小或修改时间变了），也不再信这条记录 */
export const BUILD_OUTPUTS = [
  "packages/superhive/dist/cli.js",
  "packages/superhive/dist/server/index.js",
  // 内置的 Bee 用的 pi bundle（scripts/vendor-pi.mjs 拷进来）
  "packages/superhive/dist/vendor/pi/dist/bundle/index.js",
  "packages/superhive/web/index.html",
  "packages/superhive/skills",
];

export const STAMP_FILE = "packages/superhive/.build-inputs.json";

const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage"]);
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

function skipped(name) {
  return name.startsWith(".") || name.endsWith(".tsbuildinfo") || TEST_FILE.test(name);
}

/** 读出 BUILD_INPUTS 里每个文件的 sha256，键是相对仓库根目录、用 / 分隔的路径，按路径排好 */
export function collectBuildInputs(repoRoot) {
  const files = {};
  const add = (rel) => {
    let content;
    try {
      content = readFileSync(path.join(repoRoot, rel));
    } catch (error) {
      // 列出来以后、读之前被删了（编辑器存盘时先删后写）：当作没有这个文件
      if (error?.code === "ENOENT") return;
      throw error;
    }
    files[rel] = createHash("sha256").update(content).digest("hex");
  };
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      if (skipped(entry.name)) continue;
      const child = `${rel}/${entry.name}`;
      // 链接只认指向文件的，不跟进目录（免得绕圈或跑到仓库外面）
      const isFile =
        entry.isFile() ||
        (entry.isSymbolicLink() &&
          statSync(path.join(repoRoot, child), { throwIfNoEntry: false })?.isFile());
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(child);
      } else if (isFile) add(child);
    }
  };
  for (const rel of BUILD_INPUTS) {
    const stat = statSync(path.join(repoRoot, rel), { throwIfNoEntry: false });
    if (stat?.isDirectory()) walk(rel);
    else if (stat?.isFile()) add(rel);
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function outputStats(repoRoot) {
  const outputs = {};
  for (const rel of BUILD_OUTPUTS) {
    const stat = statSync(path.join(repoRoot, rel), { throwIfNoEntry: false });
    if (stat) outputs[rel] = { size: stat.isDirectory() ? 0 : stat.size, mtimeMs: stat.mtimeMs };
  }
  return outputs;
}

function readStamp(repoRoot) {
  try {
    const stamp = JSON.parse(readFileSync(path.join(repoRoot, STAMP_FILE), "utf8"));
    return stamp?.version === VERSION ? stamp : undefined;
  } catch {
    return undefined;
  }
}

function writeStamp(repoRoot, stamp) {
  writeFileSync(
    path.join(repoRoot, STAMP_FILE),
    `${JSON.stringify({ version: VERSION, ...stamp })}\n`,
  );
}

/** 两份指纹的差别，按「改了、新增、删了」排，给人看的 */
export function diffBuildInputs(before, after) {
  const changed = [];
  const added = [];
  const removed = [];
  for (const [file, hash] of Object.entries(after)) {
    if (!(file in before)) added.push(file);
    else if (before[file] !== hash) changed.push(file);
  }
  for (const file of Object.keys(before)) if (!(file in after)) removed.push(file);
  return { changed, added, removed };
}

function describeDiff({ changed, added, removed }) {
  const all = [
    ...changed.map((file) => `${file}（改了）`),
    ...added.map((file) => `${file}（新增）`),
    ...removed.map((file) => `${file}（删了）`),
  ];
  const shown = all.slice(0, 3).join("、");
  return all.length > 3 ? `${shown} 等 ${all.length} 个文件` : shown;
}

/** 构建开头：先把旧记录换成「构建中」，构建中途失败的话下次照样会重新构建 */
export function beginBuild(repoRoot) {
  writeStamp(repoRoot, { state: "building", inputs: collectBuildInputs(repoRoot) });
}

/**
 * 构建结尾：源码和开头一样才记成「已构建」；构建期间改过源码就删掉记录，下次 stage 会重新构建。
 * 返回 { recorded, reason? }。
 */
export function endBuild(repoRoot) {
  const stamp = readStamp(repoRoot);
  const inputs = collectBuildInputs(repoRoot);
  if (stamp?.state !== "building") {
    rmSync(path.join(repoRoot, STAMP_FILE), { force: true });
    return { recorded: false, reason: "构建开头没有记下源码指纹（没跑 begin）" };
  }
  const diff = diffBuildInputs(stamp.inputs ?? {}, inputs);
  if (diff.changed.length || diff.added.length || diff.removed.length) {
    rmSync(path.join(repoRoot, STAMP_FILE), { force: true });
    return { recorded: false, reason: `构建期间源码改了：${describeDiff(diff)}` };
  }
  writeStamp(repoRoot, { state: "built", inputs, outputs: outputStats(repoRoot) });
  return { recorded: true };
}

/**
 * 现在的 dist 还能不能用：返回 { fresh: true }，或 { fresh: false, reason } 说明为什么要重新构建。
 */
export function buildStatus(repoRoot) {
  const missing = BUILD_OUTPUTS.find((rel) => !existsSync(path.join(repoRoot, rel)));
  if (missing) return { fresh: false, reason: `构建产物不全，缺 ${missing}` };
  const stamp = readStamp(repoRoot);
  if (!stamp) return { fresh: false, reason: "没有构建记录，不知道现在的 dist 是用哪份源码构建的" };
  if (stamp.state !== "built") return { fresh: false, reason: "上次构建没有正常做完" };
  const outputs = outputStats(repoRoot);
  const rewritten = BUILD_OUTPUTS.find(
    (rel) =>
      outputs[rel]?.size !== stamp.outputs?.[rel]?.size ||
      outputs[rel]?.mtimeMs !== stamp.outputs?.[rel]?.mtimeMs,
  );
  if (rewritten) return { fresh: false, reason: `${rewritten} 在上次完整构建之后被单独重新生成过` };
  const diff = diffBuildInputs(stamp.inputs ?? {}, collectBuildInputs(repoRoot));
  if (diff.changed.length || diff.added.length || diff.removed.length)
    return { fresh: false, reason: `源码比构建产物新：${describeDiff(diff)}` };
  return { fresh: true };
}

/**
 * 桌面端 stage 用：构建产物和源码对不上（或 force）就调 build() 重新构建，并说明为什么。
 * build() 要跑完整的 build:distribution（它会写构建记录）。返回这次有没有构建。
 */
export function ensureBuild(
  repoRoot,
  { force = false, build, log = console.log, warn = console.warn },
) {
  const status = force ? { fresh: false, reason: "带了 --rebuild" } : buildStatus(repoRoot);
  if (status.fresh) {
    log("[stage] superhive 的构建产物和源码一致，不重新构建");
    return false;
  }
  log(`[stage] 重新构建 superhive：${status.reason}`);
  build();
  // 构建期间又改了源码，或者构建没写记录：照样用这次的产物，但要说出来，下次 stage 还会重新构建
  const after = buildStatus(repoRoot);
  if (!after.fresh) warn(`[stage] superhive 构建完还是对不上：${after.reason}`);
  return true;
}

/** 是不是直接用 node 跑的这个文件（被 stage.mjs、测试 import 时不是）。比真实路径：/tmp 这类链接下也认得出 */
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? invoked.toLowerCase() === self.toLowerCase()
      : invoked === self;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const command = process.argv[2];
  if (command === "begin") {
    beginBuild(repoRoot);
  } else if (command === "end") {
    const result = endBuild(repoRoot);
    if (!result.recorded)
      console.warn(
        `[build-inputs] 这次构建不记录：${result.reason}。下次桌面端 stage 会重新构建。`,
      );
  } else {
    console.error("用法：node scripts/build-inputs.mjs begin|end");
    process.exit(1);
  }
}
