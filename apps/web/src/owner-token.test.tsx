// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessGate } from "./access-gate";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const OWNER_TOKEN_KEY = "superhive.owner-token";

/**
 * 假 Server：接入令牌是 join-token，换出来的设备令牌是 hod_from_token。
 * local=true 时假装页面开在 Server 所在电脑上（换令牌回 local，不带凭证也是房主）。
 */
function fakeServer(options: { local?: boolean; exchange?: "ok" | "down" } = {}) {
  const exchanges: Array<{ token: string; deviceName: string }> = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), "http://hive.test").pathname;
    if (path === "/api/owner-token/login") {
      if (options.exchange === "down") throw new TypeError("Failed to fetch");
      const body = JSON.parse(String(init?.body)) as { token: string; deviceName: string };
      exchanges.push(body);
      if (body.token !== "join-token")
        return json({ error: "接入令牌不对。", code: "OWNER_TOKEN_INVALID" }, 401);
      return json(options.local ? { local: true } : { token: "hod_from_token" });
    }
    if (path === "/api/access") {
      const auth = new Headers(init?.headers).get("authorization");
      if (options.local) return json({ role: "owner", joinToken: "join-token" });
      if (auth === "Bearer hod_from_token")
        return json({ role: "owner", joinToken: "hod_from_token" });
      if (auth === "Bearer join-token") return json({ role: "owner", joinToken: "join-token" });
      return json({ role: "none", reason: "no_invite" });
    }
    // 进了房间以后 App 自己的请求：这里不关心
    return json({}, 503);
  });
  return { fetch, exchanges };
}

describe("房主接入令牌登录", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("粘贴接入令牌：换成房主设备会话，浏览器里只存设备令牌，不存令牌原文", async () => {
    const user = userEvent.setup();
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    render(<AccessGate />);
    // 令牌是备用入口：先点常驻的「房主登录」，再「改用房主接入令牌」
    await user.click(await screen.findByRole("button", { name: "房主登录" }));
    expect(
      screen.getByText(
        "设置 → 设备 → 房主密码 → 设置密码。已经扫码或飞书登录的手机、iPad 上也能设。",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "改用房主接入令牌" }));
    const input = screen.getByLabelText("房主接入令牌");
    expect(input.getAttribute("type")).toBe("password");
    await user.type(input, "  join-token {Enter}");
    await waitFor(() => expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe("hod_from_token"));
    expect(server.exchanges).toEqual([
      { token: "join-token", deviceName: expect.stringContaining(" · ") },
    ]);
    expect(JSON.stringify({ ...localStorage })).not.toContain("join-token");
  });

  it("令牌不对：表单里说明原因，什么都不存", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", fakeServer().fetch);
    render(<AccessGate />);
    await user.click(await screen.findByRole("button", { name: "房主登录" }));
    await user.click(screen.getByRole("button", { name: "改用房主接入令牌" }));
    await user.type(screen.getByLabelText("房主接入令牌"), "not-the-token{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe("接入令牌不对。");
    expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBeNull();
    // 改对了还能再提交
    await user.clear(screen.getByLabelText("房主接入令牌"));
    await user.type(screen.getByLabelText("房主接入令牌"), "join-token{Enter}");
    await waitFor(() => expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe("hod_from_token"));
  });

  it("旧版网页存着令牌原文：下次打开自动换成设备会话", async () => {
    localStorage.setItem(OWNER_TOKEN_KEY, "join-token");
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    render(<AccessGate />);
    await waitFor(() => expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe("hod_from_token"));
    expect(server.exchanges).toHaveLength(1);
    // 进房间用的是设备令牌
    const accessCalls = server.fetch.mock.calls.filter(([url]) =>
      String(url).endsWith("/api/access"),
    );
    expect(new Headers(accessCalls.at(-1)?.[1]?.headers).get("authorization")).toBe(
      "Bearer hod_from_token",
    );
  });

  it("换不成（一时连不上换令牌的接口）也照常用原文进入，下次再换", async () => {
    localStorage.setItem(OWNER_TOKEN_KEY, "join-token");
    const server = fakeServer({ exchange: "down" });
    vi.stubGlobal("fetch", server.fetch);
    render(<AccessGate />);
    await waitFor(() =>
      expect(
        server.fetch.mock.calls.some(
          ([url, init]) =>
            String(url).endsWith("/api/access") &&
            new Headers(init?.headers).get("authorization") === "Bearer join-token",
        ),
      ).toBe(true),
    );
    expect(screen.queryByText("需要邀请")).toBeNull();
    expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe("join-token");
  });

  it("在 Server 所在电脑上：不换成设备会话，删掉存着的令牌原文，照旧是本机房主", async () => {
    localStorage.setItem(OWNER_TOKEN_KEY, "join-token");
    const server = fakeServer({ local: true });
    vi.stubGlobal("fetch", server.fetch);
    render(<AccessGate />);
    await waitFor(() => expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBeNull());
    await waitFor(() =>
      expect(server.fetch.mock.calls.some(([url]) => String(url).endsWith("/api/access"))).toBe(
        true,
      ),
    );
    expect(screen.queryByText("需要邀请")).toBeNull();
  });

  it("已经是设备令牌的不再去换", async () => {
    localStorage.setItem(OWNER_TOKEN_KEY, "hod_from_token");
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    render(<AccessGate />);
    await waitFor(() =>
      expect(server.fetch.mock.calls.some(([url]) => String(url).endsWith("/api/access"))).toBe(
        true,
      ),
    );
    expect(server.exchanges).toEqual([]);
  });
});
