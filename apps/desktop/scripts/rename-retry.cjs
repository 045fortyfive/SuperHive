/**
 * Windows 上打包时给 Forge 进程的 fs.promises.rename 加退避重试。
 *
 * @electron/packager 把 Electron 解压到临时的模板目录后，马上把它 rename 成 staging 目录
 * （platform.js 的 initialize）。Defender 正在扫刚解压出来的文件时，这一下会报 EPERM（有时是
 * EBUSY / EACCES），等几秒就好；Forge 没有能插在这一步前面的钩子，所以 scripts/forge.mjs 在 Windows
 * 上用 --require 把 rename-retry-preload.cjs 预加载进 Forge 进程，由它调 installRenameRetry()。
 *
 * 只重试这几种「被别的程序占着」的错误，次数用完照常把原来的错误抛出去；别的错误（比如 packager
 * 自己要处理的 EXDEV）一次也不拦。
 */
const path = require("node:path");

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/** 每次重试前等多久，合计 12.6 秒。0.5.99 测试包在 Windows 11 上实测：重试 4 次、等了 3 秒就过了 */
const RETRY_DELAYS_MS = [200, 400, 800, 1600, 3200, 3200, 3200];

const INSTALLED = Symbol.for("superhive.renameRetry");

const PRELOAD = path.join(__dirname, "rename-retry-preload.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const logToStderr = (line) => process.stderr.write(`${line}\n`);

/**
 * @param {(from: string, to: string) => Promise<void>} rename
 * @param {string} from
 * @param {string} to
 * @param {{ delays?: number[], sleep?: (ms: number) => Promise<void>, log?: (line: string) => void }} [options]
 */
async function renameWithRetry(rename, from, to, options = {}) {
  const { delays = RETRY_DELAYS_MS, sleep: wait = sleep, log = logToStderr } = options;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = error && error.code;
      if (!RETRY_CODES.has(code)) throw error;
      if (attempt >= delays.length) {
        log(
          `[rename-retry] 重试 ${delays.length} 次仍是 ${code}，放弃：${from} -> ${to}。` +
            "一直有程序占着这个目录，见 apps/desktop/README.md「打包」",
        );
        throw error;
      }
      log(
        `[rename-retry] ${code}：${from} -> ${to}，${delays[attempt]}ms 后重试（第 ${attempt + 1}/${delays.length} 次）`,
      );
      await wait(delays[attempt]);
    }
  }
}

/**
 * 把 fsPromises.rename 换成带重试的版本；重复调用不会套两层。
 * @param {{ rename: (from: string, to: string) => Promise<void> }} fsPromises
 */
function installRenameRetry(fsPromises, options) {
  const original = fsPromises.rename;
  if (original[INSTALLED]) return;
  const rename = (from, to) =>
    renameWithRetry((a, b) => original.call(fsPromises, a, b), from, to, options);
  rename[INSTALLED] = true;
  fsPromises.rename = rename;
}

/** scripts/forge.mjs 拉起 Forge 时额外加的 node 参数：只在 Windows 上预加载重试 */
function forgeNodeArgs(platform) {
  return platform === "win32" ? ["--require", PRELOAD] : [];
}

module.exports = {
  RETRY_CODES,
  RETRY_DELAYS_MS,
  INSTALLED,
  PRELOAD,
  renameWithRetry,
  installRenameRetry,
  forgeNodeArgs,
};
