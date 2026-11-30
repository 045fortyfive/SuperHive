#!/usr/bin/env node
/**
 * 仓库的 Git 钩子：提交前拒绝任何 node_modules 路径（2026-11-19 曾把软链的 node_modules
 * 提交进 main，合入后主目录依赖指向自己、网页白屏）。
 *
 *   node scripts/git-hooks.mjs install     pnpm install 时自动跑（package.json 的 prepare）：
 *                                          core.hooksPath 没设过就指向 .githooks，设过的不改
 *   node scripts/git-hooks.mjs pre-commit  .githooks/pre-commit 调用：检查暂存区
 *   node scripts/git-hooks.mjs check       检查已提交的文件（pnpm test 里也会跑）
 *   node scripts/git-hooks.mjs pre-push    .githooks/pre-push 调用：推 main 且改到 TS 时先跑 pnpm typecheck
 *                                          （2026-12-01 309a9912 没跑 superhive 的 tsc 就进了 main，dev 换代卡在类型检查）
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOOKS_PATH = ".githooks";

/** 路径里任何一段是 node_modules 就不许进提交（目录、同名软链、里面的文件都算） */
export function forbiddenPaths(paths) {
  return paths.filter((file) => file.split(/[\\/]/).includes("node_modules"));
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function list(output) {
  return output.split("\0").filter(Boolean);
}

export function stagedPaths(cwd) {
  return list(git(cwd, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRT"]));
}

export function trackedPaths(cwd) {
  return list(git(cwd, ["ls-files", "-z"]));
}

function report(found, where) {
  console.error(`✖ ${where}有 node_modules 路径，拒绝提交：`);
  for (const file of found.slice(0, 20)) console.error(`    ${file}`);
  if (found.length > 20) console.error(`    …共 ${found.length} 个`);
  console.error(
    "  依赖目录（包括软链过来的）不能进仓库。用 git restore --staged <路径> 撤出暂存区，只 git add 具体改动文件。",
  );
}

const ZERO = /^0+$/;
/** 会影响类型检查的文件：TS 源码、tsconfig、package.json（依赖或脚本变了） */
export function affectsTypes(file) {
  return (
    /\.(ts|tsx|mts|cts)$/.test(file) || /(^|\/)(tsconfig[^/]*\.json|package\.json)$/.test(file)
  );
}

/**
 * 解析 pre-push 的标准输入（每行 <本地 ref> <本地 sha> <远端 ref> <远端 sha>），
 * 返回推到 main 的那些更新；删除 main 不算
 */
export function mainUpdates(input) {
  return input
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length === 4 && parts[2] === "refs/heads/main" && !ZERO.test(parts[1]))
    .map(([, localSha, , remoteSha]) => ({ localSha, remoteSha }));
}

/** 这次推送改到的文件；远端还没有这个分支或旧提交本地没有时，按全部文件算 */
function pushedFiles(cwd, { localSha, remoteSha }) {
  if (ZERO.test(remoteSha)) return trackedPaths(cwd);
  try {
    return list(git(cwd, ["diff", "--name-only", "-z", remoteSha, localSha]));
  } catch {
    return trackedPaths(cwd);
  }
}

function prePush(cwd, input) {
  if (process.env.HIVE_SKIP_PUSH_TYPECHECK === "1") return 0;
  const updates = mainUpdates(input).filter((update) =>
    pushedFiles(cwd, update).some(affectsTypes),
  );
  if (!updates.length) return 0;
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  if (updates.some(({ localSha }) => localSha !== head)) {
    console.error(
      "✖ pre-push：推到 main 的提交不是当前检出的 HEAD，没法在工作区里做类型检查。先检出要推的提交再推。",
    );
    return 1;
  }
  const dirty = list(git(cwd, ["diff", "HEAD", "--name-only", "-z"])).filter(affectsTypes);
  if (dirty.length)
    console.warn(
      `⚠ pre-push：工作区还有 ${dirty.length} 个没提交的 TS 相关改动（如 ${dirty[0]}），这次类型检查会把它们算进去。`,
    );
  console.error(
    "pre-push：推 main 前跑 pnpm typecheck（protocol/server/superhive/web/desktop，约半分钟）…",
  );
  const result = spawnSync("pnpm", ["-s", "typecheck"], {
    cwd,
    stdio: ["ignore", "inherit", "inherit"],
    shell: process.platform === "win32",
  });
  if (result.status === 0) return 0;
  console.error(
    "✖ pre-push：类型检查没过，拒绝推送 main。dev 换代前也做同样的检查，推上去会卡住更新。修好再推；单测（vitest）不查类型，全过也不算数。",
  );
  return 1;
}

/** 返回要提示的话；没设过 core.hooksPath 才设，用户自己的钩子不覆盖 */
export function installHooks(cwd) {
  if (process.env.HIVE_SKIP_GIT_HOOKS === "1") return "skipped";
  let common;
  try {
    common = path.resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"]).trim());
  } catch {
    return "not-a-repository";
  }
  let current = "";
  try {
    current = git(cwd, ["config", "--get", "core.hooksPath"]).trim();
  } catch {
    // 没设过
  }
  if (current === HOOKS_PATH) return "installed";
  if (current) return "custom-hooks-path";
  const hooks = path.join(common, "hooks");
  const own = fs.existsSync(hooks)
    ? fs.readdirSync(hooks).filter((name) => !name.endsWith(".sample"))
    : [];
  if (own.length) return "custom-hooks";
  // 相对路径：每个 worktree 用自己检出的 .githooks
  git(cwd, ["config", "core.hooksPath", HOOKS_PATH]);
  return "installed";
}

function main(command) {
  const cwd = process.cwd();
  if (command === "install") {
    const result = installHooks(cwd);
    if (result === "custom-hooks-path" || result === "custom-hooks")
      console.warn(
        `已有自己的 Git 钩子，没有启用 ${HOOKS_PATH}/pre-commit（提交前拒绝 node_modules）。需要的话在你的钩子里调用 node scripts/git-hooks.mjs pre-commit。`,
      );
    return 0;
  }
  if (command === "pre-commit" || command === "check") {
    const found = forbiddenPaths(command === "check" ? trackedPaths(cwd) : stagedPaths(cwd));
    if (!found.length) return 0;
    report(found, command === "check" ? "仓库里" : "暂存区里");
    return 1;
  }
  if (command === "pre-push") return prePush(cwd, fs.readFileSync(0, "utf8"));
  console.error("用法：node scripts/git-hooks.mjs install | pre-commit | check | pre-push");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv[2]);
