/**
 * 加入别人的房间：本机页面经桌面端打开另一个 Hive，对方的页面嵌在主窗口右边（WebContentsView，不是单独的窗口）、
 * 拿不到桌面端能力；superhive:// 链接同样能打开；忘掉后那一页收掉。连不上时嵌着的和单独的窗口里都换成本地出错页。
 * 侧栏里的房间、点房间切换、「在新窗口打开」见 remote-rooms.smoke.ts。
 * 「别人的 Hive」用同一个桌面端包里的 Server 再起一份（独立端口和数据目录）。
 */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, shotDir } from "./flows.js";

let app: ElectronApplication;
let page: Page;
let dataDir: string;
let remoteDir: string;
let remote: ChildProcess;
const port = 18_700 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://localhost:${remotePort}`;

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
}

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-smoke-"));
  const superhive = path.join(desktopDir, ".stage/app/superhive");
  remote = spawn(process.execPath, [path.join(superhive, "dist/server/index.js")], {
    env: {
      ...process.env,
      HIVE_HOST: "127.0.0.1",
      HIVE_PORT: String(remotePort),
      HIVE_DATABASE: path.join(remoteDir, "hive.sqlite"),
      HIVE_STATIC_DIR: path.join(superhive, "web"),
      HIVE_LOCAL_AGENTS: "0",
    },
    stdio: "ignore",
  });
  await waitFor(async () => (await fetch(`${remoteOrigin}/health`)).ok);

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-smoke-"));
  app = await electron.launch({
    args: [path.join(desktopDir, ".stage/app")],
    env: {
      ...process.env,
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      HIVE_NO_OPEN: "1",
    } as Record<string, string>,
  });
  const deadline = Date.now() + 60_000;
  while (!page && Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().startsWith("http://127.0.0.1:"));
    if (found) page = found;
    else await app.waitForEvent("window", { timeout: 5_000 }).catch(() => undefined);
  }
  await enterRoom(page);
});

test.afterAll(async () => {
  await app?.close();
  remote?.kill();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
});

async function remoteWindow(origin: string = remoteOrigin): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    found = app.windows().find((win) => !win.isClosed() && win.url().startsWith(origin));
    return Boolean(found);
  });
  return found!;
}

const windowTitles = () =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()));

test("pasting someone else's link opens their room on the right of the main window without desktop powers", async () => {
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const dialog = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await dialog.getByRole("textbox").fill(`${remoteOrigin}/#general`);
  await expect(dialog).toContainText(/这个窗口里|in this window/);
  await page.screenshot({ path: path.join(shotDir, "remote-paste.png") });
  await dialog.getByRole("button", { name: /^(加入|Join)$/ }).click();

  const other = await remoteWindow();
  await other.waitForLoadState("domcontentloaded");
  // 对方的页面拿不到终端、选文件这些本机能力
  expect(await other.evaluate(() => "superhiveDesktop" in window)).toBe(false);
  expect(await page.evaluate(() => "superhiveDesktop" in window)).toBe(true);
  // 不开单独的窗口：嵌在主窗口里，本机页面右边换成它
  expect(await windowTitles()).toHaveLength(1);
  expect(other.url()).toContain("superhive-embed=");
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await other.screenshot({ path: path.join(shotDir, "remote-window.png") });
});

test("superhive:// links open the room too, and forgetting a server closes it", async () => {
  const other = await remoteWindow();
  // 对方页面自己没了：从主窗口上拿下来，右边切回本机房间
  await other.close();
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);
  // 主窗口在：确认在网页里弹（和主题一致），不弹系统对话框。记下有没有人调系统对话框
  await app.evaluate(({ dialog }) => {
    const seen: string[] = [];
    (globalThis as { __nativeDialogs?: string[] }).__nativeDialogs = seen;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as { message: string };
      seen.push(options.message);
      return { response: 1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  const joinLink = `superhive://join?url=${encodeURIComponent(`${remoteOrigin}/#general`)}`;
  const openLink = () =>
    app.evaluate(({ app: electronApp }, url) => {
      electronApp.emit("open-url", { preventDefault() {} }, url);
    }, joinLink);
  const confirm = page.getByRole("alertdialog", { name: /localhost:\d+|general/ });
  // 第一次点取消：什么都不做
  await openLink();
  await expect(confirm).toContainText(remoteOrigin);
  await expect(confirm).toContainText("general");
  await page.screenshot({ path: path.join(shotDir, "remote-join-confirm.png") });
  await confirm.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
  await expect(confirm).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(app.windows().some((window) => window.url().startsWith(remoteOrigin))).toBe(false);
  // 第二次点加入：打开对方的窗口
  await openLink();
  await confirm.getByRole("button", { name: /^(加入|Join)$/ }).click();
  await remoteWindow();
  expect(
    await app.evaluate(() => (globalThis as { __nativeDialogs?: string[] }).__nativeDialogs),
  ).toEqual([]);

  // 带 Agent 加入的链接让本机页面弹出选 Agent 的对话框
  await app.evaluate(
    ({ app: electronApp }, url) => {
      electronApp.emit("open-url", { preventDefault() {} }, url);
    },
    `superhive://agent-join?server=${encodeURIComponent(remoteOrigin)}&room=general&name=guest-bot&token=hvs_abcdefgh1234`,
  );
  const agentDialog = page.getByRole("dialog", { name: /带 Agent 加入|Bring an agent/ });
  await expect(agentDialog).toContainText("guest-bot");
  await page.screenshot({ path: path.join(shotDir, "remote-agent-join.png") });
  await agentDialog.getByRole("button", { name: /^(关闭|Close)$/ }).click();

  // 忘掉这个服务器：那一页收掉，右边切回本机房间
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await page.evaluate(
    (origin) =>
      (
        window as unknown as {
          superhiveDesktop: { remote: { remove(o: string): Promise<boolean> } };
        }
      ).superhiveDesktop.remote.remove(origin),
    remoteOrigin,
  );
  await waitFor(async () => !app.windows().some((win) => win.url().startsWith(remoteOrigin)));
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);
});

test("an unreachable server shows an error page in place instead of a system dialog", async () => {
  // 一个没人监听的端口
  const deadOrigin = `http://127.0.0.1:${remotePort + 1}`;
  const errorPage = async () => {
    let found: Page | undefined;
    await waitFor(async () => {
      for (const win of app.windows()) {
        if (win.isClosed() || !win.url().startsWith("data:")) continue;
        if (await win.getByRole("alert").isVisible()) found = win;
      }
      return Boolean(found);
    });
    return found!;
  };
  const desktopRemote = (method: "open" | "openWindow" | "remove", value: string) =>
    page.evaluate(
      ({ method, value }) =>
        (
          window as unknown as {
            superhiveDesktop: { remote: Record<string, (value: string) => Promise<boolean>> };
          }
        ).superhiveDesktop.remote[method]!(value),
      { method, value },
    );
  // 放在主窗口右边的：出错页就在右边那块里
  await desktopRemote("open", `${deadOrigin}/#general`);
  const embedded = await errorPage();
  const alert = embedded.getByRole("alert");
  await expect(alert).toContainText(/连不上 127\.0\.0\.1:\d+|Couldn't reach 127\.0\.0\.1:\d+/);
  await expect(alert).toContainText("ERR_CONNECTION_REFUSED");
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await embedded.screenshot({ path: path.join(shotDir, "remote-unreachable.png") });
  expect(
    await app.evaluate(() => (globalThis as { __nativeDialogs?: string[] }).__nativeDialogs),
  ).toEqual([]);
  // 「重试」还是连不上：仍停在出错页
  await alert.getByRole("button", { name: /^(重试|Retry)$/ }).click();
  await embedded.waitForTimeout(800);
  await expect(embedded.getByRole("alert")).toBeVisible();
  // 「关闭」收掉这一页，右边切回本机房间
  await embedded
    .getByRole("alert")
    .getByRole("button", { name: /^(关闭|Close)$/ })
    .click();
  await waitFor(async () => !app.windows().some((win) => win.url().startsWith("data:")));
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);

  // 「在新窗口打开」的：出错页在那个窗口里，窗口标题仍写明是哪台服务器，「关闭」关掉窗口
  await desktopRemote("openWindow", `${deadOrigin}/#general`);
  const separate = await errorPage();
  await expect(separate.getByRole("alert")).toContainText("ERR_CONNECTION_REFUSED");
  await expect.poll(windowTitles).toContainEqual(`SuperHive — 127.0.0.1:${remotePort + 1}`);
  await separate
    .getByRole("alert")
    .getByRole("button", { name: /^(关闭|Close)$/ })
    .click();
  await waitFor(async () => !app.windows().some((win) => win.url().startsWith("data:")));
  await expect.poll(windowTitles).toHaveLength(1);
  // 本机页面仍能拿到桌面端能力，忘掉这个服务器
  await desktopRemote("remove", deadOrigin);
});
