import { homedir } from "node:os";
import {
  beeHome,
  loadPiInternals,
  piNodeProblem,
  pinPiEnv,
  type PiInternals,
} from "./pi-runtime.js";

/**
 * 设置页「检查连接」：Bee 的 mcp.json 里每个服务连不连得上。直接跑 pi 自己的 `pi mcp list --json`
 * （runMcpCommand，和 Bee 每一轮连 MCP 用的是同一套代码：同样的配置校验、同样存在 mcp-auth.json 里的登录信息），
 * 不另写一套连接逻辑。stdio 的服务会真的启动一次（第一次可能要下载），所以只在人点了才跑。
 * 在主目录下跑：只看全局的 mcp.json，项目里的 .pi/mcp.json 要到那个项目里才算。
 */

/**
 * connected 连上了；needs-auth 要在浏览器里登录（Bee 下一轮会在房间里发登录链接）；failed 连不上（error 写原因）；
 * disabled 停用了；reserved 名字是 hive，Bee 不会加载
 */
export type BeeMcpState = "connected" | "needs-auth" | "failed" | "disabled" | "reserved";

export type BeeMcpServerStatus = {
  name: string;
  state: BeeMcpState;
  tools: number;
  error?: string;
};

/** errors：mcp.json 里 pi 认不了的写法（整份读不懂、某一项写错了），原文照抄 pi 的说法 */
export type BeeMcpStatus = { servers: BeeMcpServerStatus[]; errors: string[] };

type PiListReport = {
  name?: unknown;
  enabled?: unknown;
  state?: unknown;
  tools?: unknown;
  error?: unknown;
};

/** hive 的工具名前缀是 mcp__hive：pi 把名字里的 - 换成 _，只有叫 hive 的会撞上（Bee 加载时跳过它） */
function reserved(name: string): boolean {
  return name.replace(/-/g, "_") === "hive";
}

function toStatus(report: PiListReport): BeeMcpServerStatus | undefined {
  if (typeof report.name !== "string") return undefined;
  const tools = Array.isArray(report.tools) ? report.tools.length : 0;
  const error = typeof report.error === "string" ? report.error.trim().slice(0, 500) : undefined;
  if (reserved(report.name)) return { name: report.name, state: "reserved", tools: 0 };
  if (report.enabled === false || report.state === "disabled") {
    return { name: report.name, state: "disabled", tools: 0 };
  }
  if (report.state === "connected") return { name: report.name, state: "connected", tools };
  if (report.state === "needs-auth") {
    return { name: report.name, state: "needs-auth", tools: 0, ...(error ? { error } : {}) };
  }
  // failed、closed、disconnected……都算没连上
  return {
    name: report.name,
    state: "failed",
    tools: 0,
    ...(error ? { error } : typeof report.state === "string" ? { error: report.state } : {}),
  };
}

export async function beeMcpStatus(
  options: {
    /** Bee 的数据目录（默认 ~/.superhive/bee，HIVE_BEE_HOME 可改） */
    dir?: string;
    /** 跑 stdio 服务时的工作目录（默认主目录） */
    cwd?: string;
    loadInternals?: () => Promise<PiInternals>;
  } = {},
): Promise<BeeMcpStatus> {
  const problem = piNodeProblem();
  if (problem) throw new Error(problem);
  const dir = options.dir ?? beeHome();
  // pi 的登录信息按 PI_CODING_AGENT_DIR 找（mcp-auth.json），和 Bee 跑起来时同一个目录
  pinPiEnv(process.env, dir);
  const internals = await (options.loadInternals ?? loadPiInternals)();
  if (!internals.runMcpCommand) {
    throw new Error("随 Hive 带的 Bee 里找不到 mcp 命令，检查不了；重新安装 superhive 试试。");
  }
  const out: string[] = [];
  const err: string[] = [];
  await internals.runMcpCommand(["list", "--json"], {
    agentDir: dir,
    cwd: options.cwd ?? homedir(),
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  });
  let parsed: { servers?: unknown; errors?: unknown };
  try {
    parsed = JSON.parse(out.join("\n")) as typeof parsed;
  } catch {
    throw new Error(err.join("\n").trim() || "Bee 的 mcp list 输出读不懂");
  }
  const servers = (Array.isArray(parsed.servers) ? (parsed.servers as PiListReport[]) : [])
    .map(toStatus)
    .filter((item): item is BeeMcpServerStatus => Boolean(item));
  const errors = Array.isArray(parsed.errors)
    ? parsed.errors.filter((item): item is string => typeof item === "string")
    : [];
  return { servers, errors };
}
