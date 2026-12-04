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
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, shotDir } from "./flows.js";
import { ROOMS_OPEN_MIN_GAP_MS } from "../src/remote-rooms.js";

let app: ElectronApplication;
let page: Page;
let dataDir: string;
let remoteDir: string;
let joinsDir: string;
let remote: ChildProcess;
const port = 19_100 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://localhost:${remotePort}`;
/** 同一个对方服务器的另一个地址：桌面端按 origin 区分，算另一个服务器 */
const secondOrigin = `http://127.0.0.1:${remotePort}`;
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
  // 用例中途挂了时带进去的 Agent 还在（后台进程不随桌面端退出）：先让它退出，不留进程
  await localApi(`/api/local/remote-joins/${encodeURIComponent("smoke-bot")}?leave=1`, {
    method: "DELETE",
  }).catch(() => undefined);
  for (const join of await localApi<{ joins: { id: string }[] }>("/api/local/remote-joins")
    .then((result) => (Array.isArray(result.body.joins) ? result.body.joins : []))
    .catch(() => []))
    await localApi(`/api/local/remote-joins/${encodeURIComponent(join.id)}?leave=1`, {
      method: "DELETE",
    }).catch(() => undefined);
  // 等一会儿等不到 app.close() 就结束这个测试起的进程树（只在超时了才这样做）
  let closed = false;
  await Promise.race([
    app?.close().then(() => {
      closed = true;
    }),
    new Promise((resolve) => setTimeout(resolve, 15_000)),
  ]);
  const pid = app?.process().pid;
  if (!closed && pid) killTree(pid);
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

/** 结束这个测试自己起的 Electron 进程树（只在 app.close() 没等到时用）：按父子关系找，不按命令行匹配 */
function killTree(pid: number): void {
  let children: number[] = [];
  try {
    children = execFileSync("ps", ["-axo", "pid,ppid"], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts[1] === String(pid))
      .map((parts) => Number(parts[0]));
  } catch {
    // ps 跑不了就只结束它自己
  }
  for (const child of children) killTree(child);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // 已经退出了
  }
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

  // 记下主进程调过哪些窗口的 focus：抢没抢到焦点看系统的（别的应用在前台时 macOS 不让抢），这里只看有没有去抢
  await app.evaluate(({ BrowserWindow }) => {
    const proto = BrowserWindow.prototype as unknown as { focus: () => void };
    const original = proto.focus;
    (globalThis as unknown as { __focusCalls: unknown }).__focusCalls = [];
    proto.focus = function (this: unknown) {
      (globalThis as unknown as { __focusCalls: unknown[] }).__focusCalls.push(
        (this as { webContents: { getURL: () => string } }).webContents.getURL(),
      );
      return original.call(this);
    };
  });
  const focusCalls = () =>
    app.evaluate(() => (globalThis as unknown as { __focusCalls: string[] }).__focusCalls);
  const focusedUrl = () =>
    app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? "",
    );

  // 对方页面自己发的「打开房间」（没点过通知、应用也没刚被激活）：只切房间，不去抢焦点；5 秒内再发的也不理
  await page.bringToFront();
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx002"}'));
  await expect.poll(() => other.url()).toContain("#kx002");
  expect(
    await other.evaluate(() => (window as unknown as { __roomsMarker?: string }).__roomsMarker),
  ).toBe("kept");
  await page.waitForTimeout(300);
  expect(await focusCalls()).toEqual([]);
  expect(await focusedUrl()).not.toContain(remoteOrigin);
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx001"}'));
  await page.waitForTimeout(500);
  expect(other.url()).toContain("#kx002");

  // 点系统通知：页面弹通知时报备过，之后点通知的请求把窗口提到前面（页面里的 window.focus() 抢不到别的窗口的焦点）
  await page.waitForTimeout(ROOMS_OPEN_MIN_GAP_MS);
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"notify","roomId":"kx001"}'));
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx001"}'));
  await expect.poll(() => other.url()).toContain("#kx001");
  // focus 在导航之前调，所以记下的还是上一个房间的地址，只看是不是这个窗口、只抢了这一次
  await expect.poll(focusCalls).toHaveLength(1);
  expect((await focusCalls())[0]).toContain(remoteOrigin);
  expect(
    await other.evaluate(() => (window as unknown as { __roomsMarker?: string }).__roomsMarker),
  ).toBe("kept");
  // 对方页面刷新：新页面还没汇报时旧的数标出来，汇报完就恢复，房间不丢、页面没有重载到别的房间
  await other.reload();
  await enterRoom(other, "smoke");
  await expect(group().locator('[data-room="kx001"]')).toBeVisible({ timeout: 20_000 });
  await expect(group().locator(".remote-server-stale")).toHaveCount(0);

  // 同一个对方服务器换一个地址再打开一次（127.0.0.1 和 localhost 是两个 origin）：点了第二组里的房间，
  // 回到本机窗口时组的位置不变（以前点一下整组会跳到最上面）
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const again = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await again.getByRole("textbox").fill(`${secondOrigin}/#general`);
  await again.getByRole("button", { name: /^(加入|Join)$/ }).click();
  // 第二个地址是另一份存储：那边的页面也要过一次用户名、跳过引导才进房间
  let secondPage: Page | undefined;
  await waitFor(async () => {
    secondPage = app.windows().find((win) => win.url().startsWith(secondOrigin));
    return Boolean(secondPage);
  });
  await enterRoom(secondPage!, "smoke");
  const second = page.locator(`.remote-server-group[data-origin="${secondOrigin}"]`);
  await expect(second.locator('[data-room="kx001"]')).toBeVisible({ timeout: 20_000 });
  const order = () =>
    page
      .locator(".remote-server-group")
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-origin")));
  const before = await order();
  expect(before.indexOf(secondOrigin)).toBeGreaterThanOrEqual(0);
  expect(before.indexOf(remoteOrigin)).toBeGreaterThanOrEqual(0);
  await second.locator('[data-room="kx002"] .room-item-main').click();
  await expect
    .poll(
      () =>
        app
          .windows()
          .find((win) => win.url().startsWith(secondOrigin))
          ?.url() ?? "",
    )
    .toContain("#kx002");
  expect(await order()).toEqual(before);
  await page.screenshot({ path: path.join(shotDir, "remote-rooms-order.png") });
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
