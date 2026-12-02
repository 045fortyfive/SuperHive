/**
 * scripts/forge.mjs 在 Windows 上用 --require 预加载进 Forge 进程：给 fs.promises.rename 加退避重试，
 * 原因见 rename-retry.cjs。预加载早于所有 ESM 模块，`import { rename } from "node:fs/promises"`
 * 拿到的本来就是换过的这一份（单测核对过）；保险起见再同步一次内置模块的 ESM 导出。
 */
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { installRenameRetry } = require("./rename-retry.cjs");

installRenameRetry(fs.promises);
syncBuiltinESMExports();
