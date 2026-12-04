import { packageRootOfCli } from "./code-version.js";
import type { AgentCli } from "./local-agents.js";

/**
 * 外部宿主（桌面端）指定拉起本机 Agent 的命令：HIVE_LOCAL_AGENT_CLI 是 JSON 数组，
 * 第一项是程序，其余是固定参数，后面再由 Server 接上 join 等参数。
 * 桌面端里 process.execPath 是 Electron 本身，不能当 Node 用，所以由它告诉 Server 怎么起 Agent。
 * 格式不对就报错，不悄悄退回默认（那样会拉起一个错的程序）。
 */
export function agentCliOverride(value: string | undefined): AgentCli | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("HIVE_LOCAL_AGENT_CLI must be a JSON array of strings");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("HIVE_LOCAL_AGENT_CLI must be a non-empty JSON array of strings");
  }
  const [command, ...args] = parsed as string[];
  return { command: command!, args };
}

/**
 * 桌面端的命令是程序本身加 --superhive-cli（开发时多一个应用目录），参数里没有 cli 入口：它跑的就是
 * Server 所在的这份 superhive（应用里的 superhive/dist/cli.js），随包的 pi 和代码版本按这份找，
 * 不然内置的 Bee 会被当成没装。Agent 和 Server 跑在同一个 Electron 上，Node 版本也一样。
 * 参数里带着 cli 入口的（指定了别的 node 和 cli.js）照旧按入口找、问那个 node
 */
export function withServerPackage(
  cli: AgentCli,
  server: { packageRoot: string; electron: boolean },
): AgentCli {
  if (packageRootOfCli(cli.args)) return cli;
  return {
    ...cli,
    packageRoot: server.packageRoot,
    ...(server.electron ? { sameNodeAsServer: true } : {}),
  };
}
