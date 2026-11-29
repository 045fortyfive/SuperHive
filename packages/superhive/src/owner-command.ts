import { parseArgs } from "node:util";
import { readServiceState } from "./service.js";
import { superhiveHome } from "./home-dir.js";
import path from "node:path";

const usage = `
用法：
  hive owner password [--data-dir PATH] [--stdin]

说明：
  设置或修改房主密码。设好后从任何地址打开网页（例如云服务器的 http://公网IP:8787），
  在「需要邀请」页点「房主登录」输入密码即可进入。改密码后，之前用旧密码登录的设备会退出。
  要先用 hive start 启动 Server。密码至少 8 个字符。

选项：
  --data-dir PATH  Server 的数据目录（默认 ~/.superhive）
  --stdin          从标准输入读密码（一行），方便脚本里用；不写时在终端里输入两次，不回显
`;

/** 在终端里读一行，不回显（密码） */
async function promptHidden(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) throw new Error("没有可交互的终端；脚本里请加 --stdin 从标准输入传密码。");
  process.stdout.write(question);
  input.setRawMode(true);
  input.resume();
  input.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const done = (error?: Error) => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return done();
        if (char === "\u0003") return done(new Error("已取消。"));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    input.on("data", onData);
  });
}

async function readStdinLine(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? "";
}

export async function ownerCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub !== "password") {
    console.log(usage);
    if (sub && sub !== "--help" && sub !== "-h") throw new Error(`未知子命令：“${sub}”。`);
    return;
  }
  const parsed = parseArgs({
    args: rest,
    options: {
      "data-dir": { type: "string" },
      stdin: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(usage);
    return;
  }
  const dataDir = path.resolve(parsed.values["data-dir"] ?? superhiveHome());
  const state = readServiceState(dataDir);
  if (!state?.shutdownToken) {
    throw new Error(
      "没有找到由 hive start 启动、正在运行的 Server。先运行 npx superhive 启动；用 HIVE_OWNER_PASSWORD 环境变量启动也能预置密码。",
    );
  }
  let password: string;
  if (parsed.values.stdin) {
    password = await readStdinLine();
  } else {
    password = await promptHidden("新的房主密码：");
    const again = await promptHidden("再输入一次：");
    if (again !== password) throw new Error("两次输入的不一样，密码没有改。");
  }
  let response: Response;
  try {
    response = await fetch(new URL("/api/local/launcher/owner-password", state.healthUrl), {
      method: "PUT",
      headers: { "content-type": "application/json", "x-hive-shutdown": state.shutdownToken },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`连不上 Server：${(error as Error).message}`, { cause: error });
  }
  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    revoked?: number;
  };
  if (response.status === 404) {
    throw new Error(
      "正在运行的 Server 版本太旧，不支持房主密码。先运行 npx superhive@latest update。",
    );
  }
  if (!response.ok) throw new Error(payload.error ?? `Server 返回 ${response.status}`);
  console.log("[hive] 房主密码已设好。从任何地址打开网页，点「房主登录」输入密码即可进入。");
  if (payload.revoked) console.log(`[hive] 之前用旧密码登录的 ${payload.revoked} 台设备已退出。`);
}
