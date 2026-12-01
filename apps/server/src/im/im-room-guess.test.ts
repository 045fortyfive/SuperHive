import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  buildGuessPrompt,
  claudeGuessArgs,
  claudeLocator,
  claudeRoomGuesser,
  parseGuessOutput,
  ROOM_GUESS_MODEL,
  type RoomGuessInput,
} from "./im-room-guess.js";

const INPUT: RoomGuessInput = {
  text: "订单接口又超时了，帮我看下",
  currentRoomId: "build",
  rooms: [
    {
      id: "build",
      name: "build",
      agents: ["rd-claude"],
      workspace: "/Users/me/code/ai-hive",
      branch: "main",
      recent: ["rd: 飞书卡片再改改", "rd-claude: 好的"],
      lastActivityAt: 30,
    },
    {
      id: "zwork",
      name: "zwork",
      agents: ["rd-codex"],
      workspace: "/Users/me/code/zwork-backend",
      recent: ["rd-codex: 订单服务的超时我加了重试\n第二行"],
      lastActivityAt: 20,
    },
    { id: "docs", name: "文档站", agents: [], lastActivityAt: 10 },
  ],
  pushes: [{ roomId: "zwork", minutesAgo: 3, summary: "rd-codex：重试已上线" }],
};

/** 假的子进程：记下写进 stdin 的内容，按给定的输出和退出码收尾 */
function fakeChild(options: { stdout?: string; code?: number | null; hang?: boolean }) {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let stdin = "";
  const kill = vi.fn(() => {
    queueMicrotask(() => child.emit("close", null));
    return true;
  });
  Object.assign(child, {
    stdout,
    stderr,
    kill,
    stdin: new Writable({
      write(chunk, _encoding, callback) {
        stdin += String(chunk);
        callback();
      },
      final(callback) {
        callback();
        if (options.hang) return;
        setTimeout(() => {
          if (options.stdout) stdout.write(options.stdout);
          stdout.end();
          stderr.end();
          child.emit("close", options.code ?? 0);
        }, 1);
      },
    }),
  });
  return { child, kill, stdin: () => stdin };
}

const launcher = { command: "/opt/bin/claude", args: [], env: { PATH: "/opt/bin" } };

describe("给小模型的提示词", () => {
  it("带房间名、工作区目录名、分支、Agent、最近几条和刚推过的消息，不带完整路径", () => {
    const prompt = buildGuessPrompt(INPUT);
    expect(prompt).toContain(
      "- id: build | name: build | workspace: ai-hive | branch: main | agents: rd-claude (current)",
    );
    expect(prompt).toContain("workspace: zwork-backend");
    expect(prompt).not.toContain("/Users/me");
    expect(prompt).toContain("recent: rd-codex: 订单服务的超时我加了重试 第二行");
    expect(prompt).toContain("- 3 min ago from zwork: rd-codex：重试已上线");
    expect(prompt.endsWith("Message:\n订单接口又超时了，帮我看下")).toBe(true);
  });

  it("刚推来的是提问：单独标出来，并叫模型别因此往那个房间分、也别因此提高把握", () => {
    const prompt = buildGuessPrompt({
      ...INPUT,
      pushes: [
        {
          roomId: "build",
          minutesAgo: 1,
          summary: "rd-claude：要不要退回系统下载？",
          question: true,
        },
        ...INPUT.pushes,
      ],
    });
    expect(prompt).toContain("- 1 min ago from build [question]: rd-claude：要不要退回系统下载？");
    expect(prompt).toContain("- 3 min ago from zwork: rd-codex：重试已上线");
    const system = claudeGuessArgs()[claudeGuessArgs().indexOf("--system-prompt") + 1]!;
    expect(system).toContain("[question]");
    expect(system).toMatch(/Do not pick its room, or raise your confidence/u);
  });

  it("房间太多时当前房间和刚推过的排前面，消息和摘要截短", () => {
    const rooms = Array.from({ length: 30 }, (_, index) => ({
      id: `room-${index}`,
      name: `room-${index}`,
      agents: [],
      lastActivityAt: index,
    }));
    const prompt = buildGuessPrompt({
      text: "x".repeat(2000),
      currentRoomId: "room-0",
      rooms,
      pushes: [{ roomId: "room-1", minutesAgo: 1, summary: "y".repeat(500) }],
    });
    const listed = prompt.match(/^- id: /gmu) ?? [];
    expect(listed).toHaveLength(20);
    expect(prompt.indexOf("id: room-0 ")).toBeLessThan(prompt.indexOf("id: room-1 "));
    expect(prompt.indexOf("id: room-1 ")).toBeLessThan(prompt.indexOf("id: room-29 "));
    expect(prompt).not.toContain("id: room-10 ");
    expect(prompt).toContain(`${"y".repeat(79)}…`);
    expect(prompt).toContain(`${"x".repeat(599)}…`);
  });
});

describe("读模型的输出", () => {
  const ids = ["build", "zwork"];
  const envelope = (result: string, isError = false) =>
    JSON.stringify({ type: "result", is_error: isError, result });

  it("给出房间和置信度", () => {
    expect(parseGuessOutput(envelope('{"room":"zwork","confidence":0.9}'), ids)).toEqual({
      roomId: "zwork",
      confidence: 0.9,
      by: "model",
    });
    // 包在代码块里、大小写不同、置信度超出范围
    expect(
      parseGuessOutput(envelope('```json\n{"room":"ZWork","confidence":3}\n```'), ids),
    ).toEqual({ roomId: "zwork", confidence: 1, by: "model" });
  });

  it("none、不在候选里的房间、置信度不是数：拿不准", () => {
    expect(parseGuessOutput(envelope('{"room":"none","confidence":0.2}'), ids)).toBe("unsure");
    expect(parseGuessOutput(envelope('{"room":"other","confidence":0.9}'), ids)).toBe("unsure");
    expect(parseGuessOutput(envelope('{"room":"zwork","confidence":"high"}'), ids)).toBe("unsure");
  });

  it("报错、没有 JSON、空房间：没判断成", () => {
    expect(parseGuessOutput(envelope("API Error: 401", true), ids)).toBeUndefined();
    expect(parseGuessOutput(envelope("I think it is zwork"), ids)).toBeUndefined();
    expect(parseGuessOutput(envelope('{"room":"","confidence":1}'), ids)).toBeUndefined();
    expect(parseGuessOutput("", ids)).toBeUndefined();
  });
});

describe("调本机 Claude Code", () => {
  it("参数：显式模型、不给工具、不连 MCP、不跑钩子和斜杠命令、不留会话", () => {
    const args = claudeGuessArgs();
    expect(args.slice(0, 3)).toEqual(["-p", "--model", ROOM_GUESS_MODEL]);
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toEqual(
      expect.arrayContaining([
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--system-prompt",
      ]),
    );
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({ disableAllHooks: true });
    expect(args.slice(-2)).toEqual(["--output-format", "json"]);
  });

  it("提示词走标准输入，判断结果原样返回", async () => {
    const fake = fakeChild({
      stdout: JSON.stringify({ is_error: false, result: '{"room":"zwork","confidence":0.88}' }),
    });
    const spawn = vi.fn(() => fake.child);
    const guess = claudeRoomGuesser({ locate: async () => launcher, spawn });
    await expect(guess(INPUT, new AbortController().signal)).resolves.toEqual({
      roomId: "zwork",
      confidence: 0.88,
      by: "model",
    });
    const [command, args, options] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv; cwd: string },
    ];
    expect(command).toBe("/opt/bin/claude");
    expect(args.join(" ")).not.toContain("订单接口");
    expect(fake.stdin()).toContain("订单接口又超时了");
    expect(options.env).toBe(launcher.env);
  });

  it("没有 Claude Code、退出码非 0、输出读不懂：返回 undefined 并说明原因（不含输出内容）", async () => {
    const errors: string[] = [];
    const onError = (reason: string) => errors.push(reason);
    const signal = new AbortController().signal;
    await expect(
      claudeRoomGuesser({ locate: async () => undefined, onError })(INPUT, signal),
    ).resolves.toBeUndefined();
    const failed = fakeChild({ stdout: "secret output", code: 1 });
    await expect(
      claudeRoomGuesser({ locate: async () => launcher, spawn: () => failed.child, onError })(
        INPUT,
        signal,
      ),
    ).resolves.toBeUndefined();
    const garbled = fakeChild({ stdout: "secret output" });
    await expect(
      claudeRoomGuesser({ locate: async () => launcher, spawn: () => garbled.child, onError })(
        INPUT,
        signal,
      ),
    ).resolves.toBeUndefined();
    expect(errors).toEqual(["exit 1", "unreadable output"]);
  });

  it("超时：杀掉子进程，返回 undefined", async () => {
    const fake = fakeChild({ hang: true });
    const controller = new AbortController();
    const pending = claudeRoomGuesser({ locate: async () => launcher, spawn: () => fake.child })(
      INPUT,
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    expect(fake.kill).toHaveBeenCalledWith("SIGKILL");
  });
});

describe("找 Claude Code", () => {
  it("在登录 shell 的 PATH 里找第一个能执行的 claude，结果缓存 5 分钟", async () => {
    let now = 0;
    const loginPath = vi.fn(async () => "/a/bin:/b/bin:/c/bin");
    const locate = claudeLocator({
      loginPath,
      env: { HOME: "/home/me", PATH: "/usr/bin" },
      platform: "darwin",
      now: () => now,
      isExecutable: (file) => file === "/b/bin/claude" || file === "/c/bin/claude",
    });
    await expect(locate()).resolves.toEqual({
      command: "/b/bin/claude",
      args: [],
      env: { HOME: "/home/me", PATH: "/a/bin:/b/bin:/c/bin" },
    });
    now = 60_000;
    await locate();
    expect(loginPath).toHaveBeenCalledTimes(1);
    now = 6 * 60_000;
    await locate();
    expect(loginPath).toHaveBeenCalledTimes(2);
  });

  it("哪里都没有：undefined", async () => {
    const locate = claudeLocator({
      loginPath: async () => "/a/bin",
      env: {},
      platform: "linux",
      isExecutable: () => false,
    });
    await expect(locate()).resolves.toBeUndefined();
  });
});
