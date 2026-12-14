import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * 接入用户自己装的 pi（provider picli）时，每次启动用 `pi --mode rpc -e <这个文件>` 临时挂上的扩展。
 * 只活在这一个 pi 进程里，不写进用户的 ~/.pi（settings.json、mcp.json、extensions/ 都不碰）。它做三件事：
 * 1. 把 Hive 的 MCP 交给 pi 内置的 MCP 支持（pi.registerMcpServer，pi 0.99 起有），工具直接给模型（exposure direct），
 *    名字和别的运行时一样是 mcp__hive__*。地址和令牌从环境变量 SUPERHIVE_PI_HIVE 读，读完就从 process.env 删掉，
 *    pi 的 bash 跑的命令拿不到。
 * 2. 每次调工具前（tool_call）把工具名、参数和来源交给 Hive 裁决：借 RPC 模式的扩展对话框（ctx.ui.input）传过去，
 *    标题以 PI_CLI_MARK 开头，Bridge 认出来就不当成扩展问人的问题，按档位判断（decidePiToolCall），要人批的在房间里问，
 *    回 "allow" 放行，"deny:<原因>" 拦下。Bridge 没回（超时、出错）按拦下处理。
 * 3. 每轮开始时报一次 Hive 的工具连上没有（notify，消息以 PI_CLI_MARK 开头）。
 * 纯 JavaScript、不 import 任何包：用户的 pi 版本不定，只用扩展 API 里 1.1.0 起就有的东西。
 */
export const PI_CLI_MARK = "\u001fsuperhive:";
/** 把 Hive MCP 的地址和请求头交给扩展的环境变量（JSON：{ url, headers }） */
export const PI_CLI_HIVE_ENV = "SUPERHIVE_PI_HIVE";

export const PI_CLI_EXTENSION_SOURCE = `// SuperHive：Hive 接入你自己装的 pi 时临时挂上的扩展（pi --mode rpc -e 这个文件），不会写进 ~/.pi。
// 生成它的是 superhive 包里的 pi-cli-extension.ts；改了那里，这个文件会按内容换一个新名字重新生成。
const MARK = ${JSON.stringify(PI_CLI_MARK)};
const HIVE_ENV = ${JSON.stringify(PI_CLI_HIVE_ENV)};

function describeTool(pi, name) {
  try {
    const tool = pi.getAllTools().find((item) => item.name === name);
    if (!tool) return {};
    return {
      sourceInfo: tool.sourceInfo && typeof tool.sourceInfo.path === "string" ? { path: tool.sourceInfo.path } : undefined,
      namespace: tool.namespace && typeof tool.namespace.name === "string"
        ? { name: tool.namespace.name, aliases: Array.isArray(tool.namespace.aliases) ? tool.namespace.aliases : undefined }
        : undefined,
    };
  } catch {
    return {};
  }
}

function snapshot(value) {
  try {
    return JSON.stringify(value === undefined ? null : value);
  } catch {
    return "null";
  }
}

export default function superhive(pi) {
  const raw = process.env[HIVE_ENV];
  delete process.env[HIVE_ENV];
  let hive;
  try {
    hive = raw ? JSON.parse(raw) : undefined;
  } catch {
    hive = undefined;
  }
  let problem = hive && typeof hive.url === "string" ? undefined : "没有收到 Hive MCP 的地址";
  if (!problem) {
    try {
      pi.registerMcpServer("hive", {
        url: hive.url,
        headers: hive.headers && typeof hive.headers === "object" ? hive.headers : {},
        exposure: "direct",
        description: "SuperHive room tools: send messages, read the room, delegate, ask humans, whiteboard and todos.",
      });
    } catch (error) {
      problem = "登记 Hive MCP 失败：" + String((error && error.message) || error);
    }
  }

  let reported = false;
  pi.on("turn_start", (_event, ctx) => {
    if (reported) return;
    reported = true;
    let connected = false;
    try {
      const active = new Set(typeof pi.getActiveTools === "function" ? pi.getActiveTools() : []);
      connected = pi.getAllTools().some(
        (tool) =>
          tool.namespace && tool.namespace.name === "mcp__hive" &&
          tool.sourceInfo && tool.sourceInfo.path === "builtin:mcp" &&
          (active.size === 0 || active.has(tool.name)),
      );
    } catch {
      connected = false;
    }
    ctx.ui.notify(MARK + "hive-tools " + snapshot({ connected, problem }), "info");
  });

  pi.on("tool_call", async (event, ctx) => {
    const request = snapshot({ toolName: event.toolName, input: event.input, ...describeTool(pi, event.toolName) });
    let answer;
    try {
      answer = await ctx.ui.input(MARK + "tool_call", request);
    } catch {
      answer = undefined;
    }
    if (answer === "allow") return undefined;
    const reason = typeof answer === "string" && answer.startsWith("deny:")
      ? answer.slice(5)
      : "SuperHive 没能确认这次调用的权限，先不执行";
    return { block: true, reason };
  });
}
`;

/**
 * 把扩展写到 Hive 自己的目录里（文件名带内容哈希：Hive 升级改了内容就换新文件，正在跑的旧进程不受影响）。
 * 内容里没有令牌，令牌走环境变量。已经有同样内容的文件就直接用
 */
export function ensurePiCliExtension(dir: string): string {
  const hash = createHash("sha256").update(PI_CLI_EXTENSION_SOURCE).digest("hex").slice(0, 12);
  const file = path.join(dir, `superhive-hive-${hash}.mjs`);
  try {
    if (existsSync(file) && readFileSync(file, "utf8") === PI_CLI_EXTENSION_SOURCE) return file;
  } catch {
    // 读不了就重写
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, PI_CLI_EXTENSION_SOURCE, { mode: 0o600 });
  renameSync(temp, file);
  return file;
}
