/**
 * 运行时 CLI 的 stderr：原样进这个 Agent 的日志（Bridge 的 stderr 由 Hive Server 收进「日志」），
 * 退出时从末尾挑出最能说明原因的那一行放进报错，人在调用详情和日志里看到的是同一句。
 */

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
/** 明确在说出错原因的行：参数不认、命令找不到、没权限、登录失败、连不上…… */
const REASON =
  /\b(?:error|fatal|panic|unrecognized|unknown (?:option|flag|argument|command|arguments?)|unexpected argument|invalid (?:option|argument|value)|not found|no such file|ENOENT|EACCES|EPERM|permission denied|denied|cannot|could not|couldn't|failed|unauthori[sz]ed|forbidden|ENOTFOUND|ECONNREFUSED|ETIMEDOUT)\b|错误|失败|找不到|无法/i;
/** 不是原因的行：调用栈、帮助文字的分隔线、空的框线 */
const NOISE = /^(?:at\s|[-─━═=*~_|│┃╭╮╰╯┌┐└┘\s]+$|Usage:|Options:|Commands:|Positionals:)/i;

const HEADLINE_MAX = 300;

/**
 * stderr 末尾里最能说明原因的一行：优先找最后一条明确写着出错的行，没有就用最后一行有字的。
 * 去掉终端颜色，太长截断；没有内容返回空串。
 */
export function stderrHeadline(stderr: string): string {
  const lines = stderr
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !NOISE.test(line));
  if (lines.length === 0) return "";
  const picked = [...lines].reverse().find((line) => REASON.test(line)) ?? lines.at(-1)!;
  return picked.length > HEADLINE_MAX ? `${picked.slice(0, HEADLINE_MAX - 1)}…` : picked;
}

const TAIL_LIMIT = 4_000;

/** 保留 stderr 最近的一段（字符数上限），退出时拿来挑原因 */
export function appendTail(tail: string, chunk: string): string {
  return (tail + chunk).slice(-TAIL_LIMIT);
}
