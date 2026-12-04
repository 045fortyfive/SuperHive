import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers";
import { publicError, runCheck } from "./dev-process.mjs";

export const RESTART_EXIT_CODE = 75;
export const DEPENDENCY_ROOT_FILES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
const IGNORED = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  "data",
  "logs",
  ".superhive-dev",
]);

/** 扫描期间目录、文件可能正被别的程序删掉重建（打包、切分支）：读不到就当它不在，不算监听失败 */
function vanished(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function listDirectory(repoRoot, relative) {
  try {
    return fs.readdirSync(path.join(repoRoot, relative), { withFileTypes: true });
  } catch (error) {
    if (vanished(error)) return [];
    throw error;
  }
}

function collect(repoRoot, directory, accept) {
  const result = [];
  const visit = (relative) => {
    for (const entry of listDirectory(repoRoot, relative)) {
      if (IGNORED.has(entry.name)) continue;
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && accept(file)) result.push(file);
    }
  };
  visit(directory);
  return result;
}

/** pnpm-workspace.yaml 读不到或没写 packages 时，按本仓库的布局 */
const DEFAULT_WORKSPACE_GLOBS = ["apps/*", "packages/*"];

/** pnpm-workspace.yaml 里 packages: 列表的每一项（只认 `- 'glob'` 这种写法） */
export function workspaceGlobs(repoRoot) {
  let text;
  try {
    text = fs.readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  } catch {
    return DEFAULT_WORKSPACE_GLOBS;
  }
  const globs = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^[\s-]/.test(line)) {
      inPackages = /^packages:\s*(#.*)?$/.test(line);
      continue;
    }
    const item = inPackages && line.match(/^\s*-\s+(["']?)([^"'#\s]+)\1\s*(#.*)?$/);
    if (item) globs.push(item[2].replace(/\/+$/, ""));
  }
  return globs.some((glob) => !glob.startsWith("!")) ? globs : DEFAULT_WORKSPACE_GLOBS;
}

/** 按 workspace glob 找包目录：每段可以带 *（不匹配 . 开头的目录），** 匹配任意层；不进 node_modules 等目录 */
function workspaceDirectories(repoRoot, glob) {
  let directories = [""];
  const join = (base, name) => (base ? `${base}/${name}` : name);
  const subdirectories = (base) =>
    listDirectory(repoRoot, base || ".").filter(
      (entry) => entry.isDirectory() && !IGNORED.has(entry.name) && !entry.name.startsWith("."),
    );
  for (const segment of glob.split("/").filter((part) => part && part !== ".")) {
    const next = [];
    for (const base of directories) {
      if (segment === "**") {
        const visit = (relative) => {
          next.push(relative);
          for (const entry of subdirectories(relative)) visit(join(relative, entry.name));
        };
        visit(base);
      } else if (segment.includes("*")) {
        const pattern = new RegExp(
          `^${segment
            .split("*")
            .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
            .join("[^/]*")}$`,
        );
        for (const entry of subdirectories(base))
          if (pattern.test(entry.name)) next.push(join(base, entry.name));
      } else next.push(join(base, segment));
    }
    directories = next;
  }
  return directories.filter(Boolean);
}

/**
 * pnpm install 只读根目录和各 workspace 包自己的 package.json。组装、打包目录（apps/desktop/.stage、out）、
 * 发布产物、测试夹具里的 package.json 和安装无关：不算依赖输入，也不逐层去扫那些目录。
 */
export function workspaceManifests(repoRoot) {
  const globs = workspaceGlobs(repoRoot);
  const excluded = new Set(
    globs
      .filter((glob) => glob.startsWith("!"))
      .flatMap((glob) => workspaceDirectories(repoRoot, glob.slice(1))),
  );
  const manifests = new Set();
  for (const glob of globs.filter((item) => !item.startsWith("!")))
    for (const directory of workspaceDirectories(repoRoot, glob))
      if (!excluded.has(directory)) manifests.add(`${directory}/package.json`);
  return [...manifests].filter((file) => fs.existsSync(path.join(repoRoot, file))).sort();
}

export function runtimeScripts(repoRoot) {
  return collect(
    repoRoot,
    "scripts",
    (file) =>
      file !== "scripts/dev.mjs" &&
      /\.[cm]?js$/.test(file) &&
      !/\.(test|smoke)\.[cm]?js$/.test(file),
  );
}

export function requiresInstall(file) {
  return DEPENDENCY_ROOT_FILES.includes(file) || file.endsWith("/package.json");
}

export function fileDigest(repoRoot, file) {
  try {
    return createHash("sha256")
      .update(fs.readFileSync(path.join(repoRoot, file)))
      .digest("hex");
  } catch (error) {
    if (vanished(error) || error.code === "EISDIR") return undefined;
    throw error;
  }
}

/**
 * package.json 去掉 version 再比：只改版本号（发版）不用 pnpm install，也不用重启 supervisor。
 * workspace 包之间按路径链接（workspace:* → link:），锁文件里没有它们自己的版本号；
 * Server 显示的版本、本机 Agent 的代码版本都是用到时现读，Agent 空闲后按代码版本自己重启。
 * 解析不了的（编辑到一半、写坏了）按原文比，照样去安装、报出错误。
 */
export function manifestDigest(repoRoot, file) {
  let text;
  try {
    text = fs.readFileSync(path.join(repoRoot, file), "utf8");
  } catch (error) {
    if (vanished(error) || error.code === "EISDIR") return undefined;
    throw error;
  }
  let content = text;
  try {
    const manifest = JSON.parse(text);
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
      delete manifest.version;
      content = JSON.stringify(manifest);
    }
  } catch {
    /* 按原文比 */
  }
  return createHash("sha256").update(content).digest("hex");
}

export function reloadSnapshot(repoRoot) {
  const manifests = ["package.json", ...workspaceManifests(repoRoot)];
  const files = [
    ...DEPENDENCY_ROOT_FILES.filter((file) => file !== "package.json"),
    ...runtimeScripts(repoRoot),
  ];
  return new Map([
    ...manifests.map((file) => [file, manifestDigest(repoRoot, file)]),
    ...files.map((file) => [file, fileDigest(repoRoot, file)]),
  ]);
}

export function changedInputs(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .sort();
}

/**
 * Polling content hashes also handles atomic replacement, new packages and imported helpers.
 * onRecover：出过错之后再扫描成功时调用一次，让状态从「监听失败」恢复，不一直挂着。
 */
export function watchReloadInputs(
  repoRoot,
  onChange,
  onError,
  { intervalMs = 500, onRecover = () => {} } = {},
) {
  let baseline = reloadSnapshot(repoRoot);
  let failing = false;
  const poll = () => {
    try {
      const next = reloadSnapshot(repoRoot);
      const changed = changedInputs(baseline, next);
      baseline = next;
      if (failing) {
        failing = false;
        onRecover();
      }
      if (changed.length) onChange(changed);
    } catch (error) {
      failing = true;
      onError(error);
    }
  };
  const timer = setInterval(poll, intervalMs);
  return {
    poll,
    acknowledgeInstallLock() {
      baseline.set("pnpm-lock.yaml", fileDigest(repoRoot, "pnpm-lock.yaml"));
    },
    close() {
      clearInterval(timer);
    },
  };
}

/** Validate ESM links/evaluation in an owned child; --eval leaves argv[1] unset. */
export async function verifySupervisorImports(repoRoot, { signal, timeoutMs = 10_000 }) {
  const url = pathToFileURL(path.join(repoRoot, "scripts/dev-supervisor.mjs")).href;
  await runCheck(
    process.execPath,
    ["--input-type=module", "--eval", `await import(${JSON.stringify(url)});`],
    "检查 supervisor 模块加载",
    { cwd: repoRoot, signal, timeoutMs },
  );
}

/** Dependency installation and supervisor handoff never overlap application builds. */
export class SelfReload {
  constructor({
    supervisor,
    install,
    checkScripts,
    restart,
    acknowledgeInstallLock,
    refreshInputs = () => {},
    debounceMs = 1_500,
  }) {
    Object.assign(this, {
      supervisor,
      install,
      checkScripts,
      restart,
      acknowledgeInstallLock,
      refreshInputs,
      debounceMs,
    });
    this.pending = new Set();
    this.installDirty = false;
    this.dependencyRevision = 0;
    this.installing = false;
    this.closed = false;
    this.abort = new globalThis.AbortController();
  }

  changed(files) {
    if (this.closed) return;
    const accepted = files.filter((file) => !(this.installing && file === "pnpm-lock.yaml"));
    if (!accepted.length) return;
    for (const file of accepted) this.pending.add(file);
    if (accepted.some(requiresInstall)) {
      this.installDirty = true;
      this.dependencyRevision += 1;
    }
    this.lastChange = Date.now();
    // Stop scheduling source rebuilds immediately, but let an in-flight check settle.
    void this.supervisor.pause();
    if (!this.active) this.supervisor.status("pending", [...this.pending].sort());
    this.schedule(this.debounceMs);
  }

  schedule(wait) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.closed || this.active || !this.pending.size) return;
      const files = [...this.pending].sort();
      this.pending.clear();
      this.active = this.update(files).finally(() => {
        this.active = undefined;
        if (!this.closed && this.pending.size)
          this.schedule(Math.max(0, this.lastChange + this.debounceMs - Date.now()));
      });
    }, wait);
  }

  async update(files) {
    let handedOff = false;
    try {
      await this.supervisor.pause();
      if (this.closed) return;
      this.supervisor.status("building", files);
      if (this.installDirty) {
        const revision = this.dependencyRevision;
        this.installing = true;
        try {
          await this.install({ signal: this.abort.signal });
          if (this.dependencyRevision === revision) this.installDirty = false;
        } finally {
          // pnpm owns lockfile writes while it runs. Do not swallow package/script edits.
          try {
            this.acknowledgeInstallLock();
          } finally {
            this.installing = false;
          }
          this.refreshInputs();
        }
      }
      if (this.closed || this.pending.size) return;
      await this.checkScripts({ signal: this.abort.signal });
      this.refreshInputs();
      if (this.closed || this.pending.size) return;
      this.supervisor.status("restarting", files);
      await this.restart(files);
      handedOff = true;
    } catch (error) {
      if (!this.closed) this.supervisor.setControlFailure(files, error);
      // No timed retry or crash loop: another real edit schedules the next attempt.
      this.lastError = publicError(error);
    } finally {
      // Keep ownership only when a newer control update is queued or handoff won.
      // A failed install/check must not permanently disable ordinary source updates.
      if (!this.closed && !handedOff && !this.pending.size) this.supervisor.resume();
    }
  }

  stop({ wait = true } = {}) {
    this.closed = true;
    clearTimeout(this.timer);
    this.abort.abort();
    return wait ? this.active : undefined;
  }
}
