import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { beeHome } from "./pi-runtime.js";
import { commandFor } from "./windows-command.js";

/**
 * 要在浏览器里登录的远程 MCP：问 CLI 自己登录了没有（`hive mcp signin`）。
 * 登录由人在 CLI 里完成，token 由 CLI 自己保存（钥匙串或它自己的文件），Hive 拿不到也不去读，
 * 所以只能跑 CLI 自己的命令看它怎么说。按本机实际版本核对过的输出：
 * - Claude Code 2.1.332：`claude mcp get <名字>` 的 Status 行：✔ Connected / ! Needs authentication / ✗ Failed to connect
 * - Codex 0.173.0：`codex mcp list --json` 每项的 auth_status：not_logged_in / unsupported / bearer_token / o_auth
 * - opencode 1.19.6：`opencode mcp list` 每个名字后面：connected / needs authentication /
 *   needs client registration / failed / disabled
 * - omp、Copilot 没有不进界面就能查的命令，回 unknown
 * - 内置的 Bee（pi 1.8.0）：Hive 自己就是这个 CLI，直接看 Bee 数据目录里 pi 存登录信息的 mcp-auth.json
 *   有没有这个服务的 token（只看有没有，不读出来）
 */

export type SignInState = "ok" | "needed" | "failed" | "unknown";
export type SignInResult = { state: SignInState; reason?: string };
export type SignInProvider =
  "claude" | "codex" | "opencode" | "omp" | "copilot" | "openclaw" | "bee";

/** 跑一条命令，退出码不为 0 也照样给输出（claude mcp get 连不上时退出码可能不是 0） */
export type SignInRunner = (
  command: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const TIMEOUT_MS = 45_000;

const LABELS: Record<SignInProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
  omp: "omp",
  copilot: "Copilot",
  openclaw: "OpenClaw",
  bee: "Bee",
};

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `claude mcp get <名字>` 的输出 */
export function parseClaudeGet(output: string): SignInResult {
  const status = /^\s*Status:\s*(.+)$/im.exec(stripAnsi(output))?.[1]?.trim();
  if (!status) {
    return { state: "failed", reason: "Claude Code 的配置里没有找到它" };
  }
  if (/needs auth/i.test(status)) return { state: "needed" };
  if (/fail|error/i.test(status)) return { state: "failed", reason: status.replace(/^\W+/, "") };
  if (/connected/i.test(status)) return { state: "ok" };
  // 停用了、待批准之类：不是登录的问题
  return { state: "unknown", reason: status.replace(/^\W+/, "") };
}

/** `codex mcp list --json` 的输出里找这个名字 */
export function parseCodexList(output: string, name: string): SignInResult {
  let list: unknown;
  try {
    list = JSON.parse(output);
  } catch {
    return { state: "failed", reason: "Codex 的输出读不懂" };
  }
  const item = Array.isArray(list)
    ? (list as Array<{ name?: unknown; auth_status?: unknown }>).find((row) => row?.name === name)
    : undefined;
  if (!item) return { state: "failed", reason: "Codex 的配置里没有找到它" };
  const status = typeof item.auth_status === "string" ? item.auth_status : "";
  if (status === "not_logged_in") return { state: "needed" };
  // Codex 探测不到这个服务的登录方式：在 Codex 里登不上
  if (status === "unsupported" || !status) {
    return { state: "failed", reason: "Codex 认不出这个服务的登录方式" };
  }
  // o_auth、bearer_token：已经有登录信息
  return { state: "ok" };
}

/** `opencode mcp list` 的输出（给人看的格式）里找这个名字 */
export function parseOpencodeList(output: string, name: string): SignInResult {
  const text = stripAnsi(output);
  const match = new RegExp(
    `(?:^|\\s)${escapeRegExp(name)}\\s+(connected|disabled|failed|needs authentication|needs client registration)(.*)$`,
    "im",
  ).exec(text);
  if (!match) return { state: "failed", reason: "opencode 的配置里没有找到它" };
  switch (match[1]!.toLowerCase()) {
    case "connected":
      return { state: "ok" };
    case "needs authentication":
      return { state: "needed" };
    case "needs client registration":
      return { state: "failed", reason: "这个服务不支持自动注册，opencode 登不上" };
    case "disabled":
      return { state: "unknown", reason: "在 opencode 里停用了" };
    default: {
      const detail = match[2]?.trim();
      return { state: "failed", reason: detail || "opencode 连不上它" };
    }
  }
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Bee 登录了没有：pi 1.8.0 把每个远程 MCP 的 OAuth 状态存在 <数据目录>/mcp-auth.json，
 * 键是 `mcp__<名字里 - 换成 _>|<地址>`，更老的版本只用地址（照 pi dist/extensions/mcp/oauth.js 的 storeKeys，
 * 升级 pi 时核对）。有 tokens 就算登录了（过期了 pi 会自己用 refresh token 续）
 */
export function beeSignIn(name: string, dir = beeHome()): SignInResult {
  const servers = readJson(path.join(dir, "mcp.json"))?.mcpServers;
  const entry =
    servers && typeof servers === "object"
      ? (servers as Record<string, { url?: unknown; headers?: unknown; auth?: unknown }>)[name]
      : undefined;
  if (!entry || typeof entry.url !== "string") {
    return { state: "failed", reason: "Bee 的 mcp.json 里没有找到它" };
  }
  let url: string;
  try {
    url = String(new URL(entry.url));
  } catch {
    return { state: "failed", reason: "Bee 的 mcp.json 里它的地址写得不对" };
  }
  const headers =
    entry.headers && typeof entry.headers === "object" ? Object.keys(entry.headers) : [];
  if (entry.auth || headers.some((key) => key.toLowerCase() === "authorization")) {
    // 带了自己的凭据（请求头或 pi 的 auth.provider）：pi 不走浏览器登录
    return { state: "unknown", reason: "在 Bee 的配置里自带了凭据，不用在浏览器里登录" };
  }
  const states = readJson(path.join(dir, "mcp-auth.json")) ?? {};
  const state = (states[`mcp__${name.replace(/-/g, "_")}|${url}`] ?? states[url]) as
    { tokens?: { access_token?: unknown } } | undefined;
  return typeof state?.tokens?.access_token === "string" ? { state: "ok" } : { state: "needed" };
}

const defaultRunner: SignInRunner = (command, args) =>
  new Promise((resolve, reject) => {
    const target = commandFor(command, args);
    execFile(
      target.command,
      target.args,
      {
        timeout: TIMEOUT_MS,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        // 在主目录下问：免得某个项目自己的 .mcp.json 里有同名的
        cwd: homedir(),
      },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        // 进程跑完了只是退出码不为 0：照样看输出
        if (!failure || (typeof failure.code === "number" && !failure.killed)) {
          resolve({ stdout, stderr });
          return;
        }
        reject(failure);
      },
    );
  });

function runFailure(provider: SignInProvider, command: string, error: unknown): SignInResult {
  const failure = error as NodeJS.ErrnoException & { killed?: boolean };
  if (failure?.code === "ENOENT") {
    return { state: "failed", reason: `没找到 ${command} 命令` };
  }
  if (failure?.killed) {
    return { state: "failed", reason: `${TIMEOUT_MS / 1000} 秒内 ${LABELS[provider]} 没查完` };
  }
  return {
    state: "failed",
    reason: (failure instanceof Error ? failure.message : String(error)).slice(0, 200),
  };
}

/** 问这个 CLI：名字叫 name 的远程 MCP 登录了没有 */
export async function checkSignIn(
  provider: SignInProvider,
  name: string,
  options: { run?: SignInRunner; command?: string; beeDir?: string } = {},
): Promise<SignInResult> {
  // 以 - 开头的名字会被当成选项
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(name)) {
    return { state: "failed", reason: "名字里有 CLI 认不了的字符" };
  }
  if (provider === "bee") return beeSignIn(name, options.beeDir);
  const run = options.run ?? defaultRunner;
  const command = options.command ?? provider;
  try {
    switch (provider) {
      case "claude": {
        const { stdout, stderr } = await run(command, ["mcp", "get", name]);
        return parseClaudeGet(`${stdout}\n${stderr}`);
      }
      case "codex":
        return parseCodexList((await run(command, ["mcp", "list", "--json"])).stdout, name);
      case "opencode": {
        const { stdout, stderr } = await run(command, ["mcp", "list"]);
        return parseOpencodeList(`${stdout}\n${stderr}`, name);
      }
      default:
        return { state: "unknown" };
    }
  } catch (error) {
    return runFailure(provider, command, error);
  }
}
