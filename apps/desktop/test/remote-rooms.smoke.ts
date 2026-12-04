/**
 * 本机侧栏「别人的服务器」按服务器列出房间：
 * - 对方窗口里的页面把房间汇报给主进程，本机侧栏列出它们，带未读、有人 @ 你的标记；
 * - 点侧栏的房间：切到那个窗口并打开这个房间（页面不重新载入）；点系统通知走的也是这条通道；
 * - 用接入命令带进第三个房间的 Agent 也列在同一个服务器下面，点了打开设置里对应那一行。
 * 「别人的 Hive」用同一个桌面端包里的 Server 再起一份（独立端口和数据目录），从本机打开时是房主，能看到多个房间。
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
let joinsDir: string;
let remote: ChildProcess;
const port = 19_100 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://localhost:${remotePort}`;
const localOrigin = `http://127.0.0.1:${port}`;

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
}

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-rooms-"));
  joinsDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-joins-"));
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

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-rooms-"));
  app = await electron.launch({
    args: [path.join(desktopDir, ".stage/app")],
    env: {
      ...process.env,
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      SUPERHIVE_TELEMETRY: "0",
      // 带 Agent 进别人房间的那份清单放临时目录，不碰 ~/.superhive
      HIVE_REMOTE_JOINS_DIR: joinsDir,
      HIVE_NO_OPEN: "1",
    } as Record<string, string>,
  });
  const deadline = Date.now() + 60_000;
  while (!page && Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().startsWith(localOrigin));
    if (found) page = found;
    else await app.waitForEvent("window", { timeout: 5_000 }).catch(() => undefined);
  }
  await enterRoom(page, "smoke");
});

test.afterAll(async () => {
  await app?.close();
  remote?.kill();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
  rmSync(joinsDir, { recursive: true, force: true });
});

async function remoteApi<T = Record<string, unknown>>(
  pathname: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${remoteOrigin}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as T };
}

/** 本机 Server 上以房主身份调 /api/local/*（和网页的 ownerFetch 一样带房主口令） */
async function localApi<T = Record<string, unknown>>(
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const session = (await (await fetch(`${localOrigin}/api/local/session`)).json()) as {
    ownerToken?: string;
  };
  const response = await fetch(`${localOrigin}${pathname}`, {
    method: init.method ?? "GET",
    headers: { "x-hive-owner": session.ownerToken ?? "" },
    ...(init.body
      ? {
          headers: { "content-type": "application/json", "x-hive-owner": session.ownerToken ?? "" },
        }
      : {}),
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as T };
}

/** 另开一个连接，以别人的名义在对方房间里说话（Node 自带的 WebSocket） */
async function anotherMember(username: string, roomId: string, token: string) {
  const socket = new WebSocket(`${remoteOrigin.replace(/^http/, "ws")}/ws`);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("ws error")), { once: true });
  });
  const joined = new Promise<void>((resolve) => {
    socket.addEventListener("message", (event) => {
      if (JSON.parse(String(event.data)).type === "room.snapshot") resolve();
    });
  });
  socket.send(
    JSON.stringify({ type: "participant.join", username, participantType: "human", roomId, token }),
  );
  await joined;
  return {
    say: (content: string) =>
      socket.send(
        JSON.stringify({ type: "message.send", clientMessageId: `m-${Date.now()}`, content }),
      ),
    close: () => socket.close(),
  };
}

async function remoteWindow(): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    found = app.windows().find((win) => win.url().startsWith(remoteOrigin));
    return Boolean(found);
  });
  return found!;
}

/** 本机侧栏里这个服务器的组 */
const group = () => page.locator(`.remote-server-group[data-origin="${remoteOrigin}"]`);

test("the local sidebar lists the other server's rooms with unread and @-you marks; clicking opens that room in its window", async () => {
  const { body: access } = await remoteApi<{ joinToken: string }>("/api/access");
  const token = access.joinToken;
  for (const id of ["kx001", "kx002"]) {
    const created = await remoteApi("/api/rooms", {
      method: "POST",
      token,
      body: { id, name: id },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
  }

  // 粘贴地址加入：对方窗口从本机打开，是那边的房主，看得到所有房间
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const dialog = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await dialog.getByRole("textbox").fill(`${remoteOrigin}/#general`);
  await dialog.getByRole("button", { name: /^(加入|Join)$/ }).click();
  const other = await remoteWindow();
  await enterRoom(other, "smoke");
  // 对方的页面拿不到桌面端能力，汇报走的只是控制台
  expect(await other.evaluate(() => "superhiveDesktop" in window)).toBe(false);

  await expect(group().locator('[data-room="kx001"]')).toBeVisible({ timeout: 20_000 });
  await expect(group().locator('[data-room="kx002"]')).toBeVisible();
  await expect(group().locator('[data-room="general"]')).toBeVisible();
  await expect(group().locator('[aria-label="窗口已打开"]')).toBeVisible();
  // 刚打开、还没汇报多久：组头不标旧数据的时间
  await expect(group().locator(".remote-server-stale")).toHaveCount(0);

  // 标个记号：等下点房间时页面不能重新载入
  await other.evaluate(() => {
    (window as unknown as { __roomsMarker?: string }).__roomsMarker = "kept";
  });
  // 另一个人在 kx001 里 @ 我：对方窗口停在 general，本机侧栏的 kx001 要有未读和「有人 @ 你」
  const member = await anotherMember("smoke-someone", "kx001", token);
  await member.say("@smoke 看一下这个");
  const kx001 = group().locator('[data-room="kx001"]');
  await expect(kx001.locator(".room-unread")).toBeVisible({ timeout: 20_000 });
  await expect(kx001.locator(".room-task.mention")).toBeVisible();
  expect(await kx001.getByRole("button").getAttribute("aria-label")).toContain("有人 @ 你");
  await page.screenshot({ path: path.join(shotDir, "remote-rooms-sidebar.png") });

  // 点侧栏的 kx001：切到那个窗口、打开 kx001，页面没有重新载入
  await kx001.getByRole("button").click();
  await expect.poll(() => other.url()).toContain("#kx001");
  expect(
    await other.evaluate(() => (window as unknown as { __roomsMarker?: string }).__roomsMarker),
  ).toBe("kept");
  await expect(other.locator(".room-item.active .room-item-name")).toHaveText(/kx001/);
  await expect(kx001).toHaveClass(/active/);
  await other.screenshot({ path: path.join(shotDir, "remote-rooms-window.png") });
  member.close();

  // 点系统通知：页面自己切房间之外，经同一条通道让主进程把窗口提到前面
  await page.bringToFront();
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx002"}'));
  await expect.poll(() => other.url()).toContain("#kx002");
  expect(
    await other.evaluate(() => (window as unknown as { __roomsMarker?: string }).__roomsMarker),
  ).toBe("kept");
  const focused = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => ({
      url: window.webContents.getURL(),
      focused: window.isFocused(),
    })),
  );
  expect(focused.find((item) => item.url.startsWith(remoteOrigin))?.focused).toBe(true);
});

test("a room only your agent is in is listed under the same server and opens its row in settings", async () => {
  const { body: access } = await remoteApi<{ joinToken: string }>("/api/access");
  const token = access.joinToken;
  expect(
    (await remoteApi("/api/rooms", { method: "POST", token, body: { id: "kx003" } })).status,
  ).toBe(201);
  // 对方房间里的邀请允许带 Agent：用访客身份换一个 Agent 的接入令牌
  const invite = await remoteApi<{ token: string }>("/api/rooms/kx003/invites", {
    method: "POST",
    token,
    body: { expiresInMinutes: 60, allowAgents: true, showTrace: false },
  });
  expect(invite.status, JSON.stringify(invite.body)).toBe(201);
  const guest = await remoteApi<{ token: string }>("/api/invites/redeem", {
    method: "POST",
    body: { token: invite.body.token, username: "smoke-guest" },
  });
  expect(guest.status, JSON.stringify(guest.body)).toBe(200);
  const agent = await remoteApi<{ token: string }>("/api/guest-agents", {
    method: "POST",
    token: guest.body.token,
    body: { username: "smoke-bot" },
  });
  expect(agent.status, JSON.stringify(agent.body)).toBe(201);
  // 本机 Server 用接入命令（内置 Bee）把它带进 kx003：和网页上「带 Agent 加入」走同一个接口
  const joined = await localApi<{ join: { id: string; status: string } }>(
    "/api/local/remote-joins",
    {
      method: "POST",
      body: {
        server: remoteOrigin,
        roomId: "kx003",
        name: "smoke-bot",
        token: agent.body.token,
        runtime: "bee",
        access: "read-only",
      },
    },
  );
  expect(joined.status, JSON.stringify(joined.body)).toBe(201);
  const joinId = joined.body.join.id;

  // 你（那边的房主）进得去 kx003：Agent 并在这一行的名字下面，点了照样打开房间
  const merged = group().locator(`.remote-room[data-room="kx003"]`);
  await expect(merged).toBeVisible({ timeout: 20_000 });
  await expect(merged).toContainText("smoke-bot");
  await expect(merged).toContainText(/在线|连接中|Online|Connecting/);
  expect(await group().locator(`.remote-agent-room[data-room="kx003"]`).count()).toBe(0);
  await page.screenshot({ path: path.join(shotDir, "remote-rooms-agent-row.png") });

  // 忘掉这个服务器（关窗口、清掉访客身份）：Agent 还在，房间改成「只有 Agent 在」的一行，点了打开设置里它那一行
  await group().hover();
  await group().getByRole("button", { name: /^忘掉/ }).first().click();
  await group()
    .getByRole("button", { name: /^(忘掉|Forget)$/ })
    .click();
  const row = group().locator(`.remote-agent-room[data-room="kx003"]`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row).toContainText("smoke-bot");
  await expect(group().locator(".remote-room")).toHaveCount(0);
  await expect(group().getByRole("button", { name: /^忘掉/ })).toHaveCount(0);
  await page.screenshot({ path: path.join(shotDir, "remote-rooms-agent-only.png") });
  await row.getByRole("button").click();
  const settings = page.getByRole("dialog", { name: /^(偏好设置|Preferences)$/ });
  await expect(settings).toBeVisible();
  await expect(settings.locator(`[data-remote-join-id="${joinId}"]`)).toBeVisible();
  await expect
    .poll(() =>
      settings
        .locator(`[data-remote-join-id="${joinId}"] button`)
        .first()
        .evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  await page.screenshot({ path: path.join(shotDir, "remote-rooms-settings.png") });

  // 清理：让它退出房间
  const left = await localApi(`/api/local/remote-joins/${encodeURIComponent(joinId)}?leave=1`, {
    method: "DELETE",
  });
  expect(left.status, JSON.stringify(left.body)).toBe(200);
});
