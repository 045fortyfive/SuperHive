/**
 * 打包版冒烟：启动 electron-forge 打出来的应用（fuses 已开：不能 --inspect，也不能当 Node 用），
 * 用 Chromium 的远程调试端口连上窗口，走一遍进房间、开终端执行命令、接入本机 Agent。
 *
 *   SUPERHIVE_DESKTOP_APP=out/SuperHive-darwin-arm64/SuperHive.app/Contents/MacOS/SuperHive pnpm test:smoke
 *
 * 没设 SUPERHIVE_DESKTOP_APP 时跳过。
 */
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  desktopDir,
  enterRoom,
  expectDefaultCwdIsHome,
  launchLocalAgent,
  runTerminalCommand,
  serverAlive,
} from "./flows.js";

const executable = process.env.SUPERHIVE_DESKTOP_APP;
test.skip(!executable, "set SUPERHIVE_DESKTOP_APP to a packaged SuperHive executable");

let child: ChildProcess;
let browser: Browser;
let page: Page;
let dataDir: string;
/** 应用自己的 cwd：不是主目录，用来确认新建 Agent 的默认目录不会落在这里（打包版里是安装目录或 /） */
let launchCwd: string;
const port = 18_900 + Math.floor(Math.random() * 90);
const debugPort = 19_300 + Math.floor(Math.random() * 90);

test.beforeAll(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-packaged-"));
  launchCwd = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-cwd-"));
  const inherited = { ...process.env };
  delete inherited.HIVE_LAUNCH_DIR;
  child = spawn(path.resolve(desktopDir, executable!), [`--remote-debugging-port=${debugPort}`], {
    cwd: launchCwd,
    env: {
      ...inherited,
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      HIVE_NO_OPEN: "1",
    },
    stdio: "ignore",
  });
  await expect.poll(() => serverAlive(port), { timeout: 60_000 }).toBe(true);
  await expect
    .poll(
      () =>
        fetch(`http://127.0.0.1:${debugPort}/json/version`).then(
          () => true,
          () => false,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
  await expect
    .poll(
      () =>
        browser
          .contexts()
          .flatMap((context) => context.pages())
          .some((p) => p.url().startsWith(`http://127.0.0.1:${port}`)),
      { timeout: 30_000 },
    )
    .toBe(true);
  page = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((p) => p.url().startsWith(`http://127.0.0.1:${port}`))!;
});

test.afterAll(async () => {
  await browser?.close().catch(() => undefined);
  // 正常退出（等同菜单里的退出）：要把自己起的 Server 和本机 Agent 一起停掉
  const exited =
    child && child.exitCode === null && child.signalCode === null ? once(child, "exit") : undefined;
  child?.kill("SIGTERM");
  await expect.poll(() => serverAlive(port), { timeout: 20_000 }).toBe(false);
  await exited;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(launchCwd, { recursive: true, force: true });
});

test("packaged app: terminal and local agents work with fuses on", async () => {
  expect(
    await page.evaluate(
      () => typeof (window as unknown as { superhiveDesktop?: unknown }).superhiveDesktop,
    ),
  ).toBe("object");
  await enterRoom(page);
  // 没有系统标题栏：网页内容就是整个窗口的高度，顶栏可拖动
  if (process.platform !== "linux") {
    const size = await page.evaluate(() => ({ inner: innerHeight, outer: outerHeight }));
    expect(size.inner).toBe(size.outer);
  }
  await expect(page.locator("html")).toHaveAttribute(
    "data-titlebar",
    process.platform === "darwin" ? "mac" : "overlay",
  );
  expect(
    await page
      .locator(".chat-header")
      .evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region")),
  ).toBe("drag");
  await expectDefaultCwdIsHome(page);
  await runTerminalCommand(page, "packaged-terminal.png");
  await launchLocalAgent(page, "packaged-agent");
});

test("packaged CLI starts a remote Agent in the background and can bring it back online", async () => {
  const server = `http://127.0.0.1:${port}`;
  const { joinToken } = (await (await fetch(`${server}/api/meta`)).json()) as {
    joinToken?: string;
  };
  expect(joinToken).toBeTruthy();
  const name = `remote-agent-${port}`;
  // 在 Hive 拉起的 Agent 终端里跑时会继承 HIVE_SUPERVISOR_PID：带着它 join 会被当成本机 Server 管的 Agent，
  // --background 不生效、前台一直跑，这条用例就卡到超时
  const inherited = { ...process.env };
  delete inherited.HIVE_SUPERVISOR_PID;
  const runCli = (...args: string[]) =>
    promisify(execFile)(path.resolve(desktopDir, executable!), ["--superhive-cli", ...args], {
      cwd: launchCwd,
      env: {
        ...inherited,
        SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
        HIVE_AGENT_TOKEN: joinToken,
        HIVE_REMOTE_JOINS_DIR: path.join(dataDir, "remote-joins"),
      },
      timeout: 45_000,
    });
  const expectOnline = async () => {
    const { stdout } = await runCli("agents", "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      joins: [
        {
          name,
          status: "online",
          background: true,
          rooms: [{ roomId: "general", connected: true }],
        },
      ],
    });
  };
  try {
    await runCli(
      "join",
      "--server",
      server,
      "--room",
      "general",
      "--name",
      name,
      "--provider",
      "echo",
      "--state-dir",
      path.join(dataDir, "remote-agent-state"),
      "--background",
    );
    await expectOnline();
    await runCli("leave", name);
    await runCli("agents", "start", name);
    await expectOnline();
  } finally {
    await runCli("leave", name).catch(() => undefined);
  }
});
