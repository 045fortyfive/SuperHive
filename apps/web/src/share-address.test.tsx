// @vitest-environment jsdom

import type { ShareUrl } from "@superhive/protocol";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCommandFor } from "./agent-setup";
import { desktopBridge, type DesktopLanState } from "./desktop-bridge";
import { normalizePublicUrl, OwnerDevicesPanel } from "./host-settings";
import { InviteDialog } from "./invite-dialog";
import type { LocalAgentsState } from "./local-agents";
import { resolveShareBase } from "./server-url";
import {
  pickShareUrl,
  ShareAddressContext,
  ShareAddressPicker,
  storedShareAddressKey,
  useShareAddressState,
  withServerUrl,
  type ShareAddress,
} from "./share-address";

const URLS: ShareUrl[] = [
  { kind: "lan", url: "http://192.168.1.110:8787" },
  { kind: "tailscale", url: "http://rd-mac.tail1234.ts.net:8787" },
  { kind: "tailscale-ip", url: "http://100.101.102.103:8787" },
];

const fn = () => () => undefined;
const terminal = {
  create: fn,
  write: fn,
  resize: fn,
  kill: fn,
  onData: fn,
  onExit: fn,
  onNewRequest: fn,
};

function okJson(body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  delete window.superhiveDesktop;
  vi.unstubAllGlobals();
});

/** 测试里自己拼一份上下文：urls 和记住的选择 */
function address(urls: ShareUrl[], kind?: string): ShareAddress {
  const selected = pickShareUrl(urls, kind);
  return {
    urls,
    selected,
    chosen: Boolean(selected && selected !== urls[0]),
    select: vi.fn(),
    refresh: vi.fn(),
  };
}

describe("候选地址和记住的选择", () => {
  it("记住的种类还在就用它，不在了（比如关了 Tailscale）退回默认", () => {
    expect(pickShareUrl(URLS, "tailscale")).toEqual(URLS[1]);
    expect(pickShareUrl(URLS, null)).toEqual(URLS[0]);
    expect(pickShareUrl([URLS[0]!], "tailscale")).toEqual(URLS[0]);
    expect(pickShareUrl([], "lan")).toBeUndefined();
  });

  it("房主才去取候选；选了按浏览器记住，存的是种类", async () => {
    const fetcher = vi.fn(() => okJson({ urls: URLS }));
    const { result } = renderHook(() =>
      useShareAddressState({
        base: "http://localhost:8787",
        authToken: "join-token",
        enabled: true,
        fetcher: fetcher as unknown as typeof fetch,
      }),
    );
    await waitFor(() => expect(result.current.urls).toHaveLength(3));
    expect(fetcher).toHaveBeenCalledWith("http://localhost:8787/api/share-urls", {
      headers: { Authorization: "Bearer join-token" },
    });
    expect(result.current.selected).toEqual(URLS[0]);
    expect(result.current.chosen).toBe(false);
    act(() => result.current.select("tailscale"));
    expect(result.current.selected).toEqual(URLS[1]);
    expect(result.current.chosen).toBe(true);
    expect(localStorage.getItem(storedShareAddressKey)).toBe("tailscale");
  });

  it("访客、还没确定身份时不取；老版本 Server 没有接口时照旧用默认", async () => {
    const fetcher = vi.fn(() => okJson({ urls: URLS }));
    const guest = renderHook(() =>
      useShareAddressState({
        base: "http://x",
        authToken: undefined,
        enabled: false,
        fetcher: fetcher as unknown as typeof fetch,
      }),
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(guest.result.current.selected).toBeUndefined();

    const old = vi.fn(() => Promise.resolve(new Response("not found", { status: 404 })));
    const { result } = renderHook(() =>
      useShareAddressState({
        base: "http://x",
        authToken: "t",
        enabled: true,
        fetcher: old as unknown as typeof fetch,
      }),
    );
    await waitFor(() => expect(old).toHaveBeenCalled());
    expect(result.current.urls).toEqual([]);
    expect(result.current.selected).toBeUndefined();
  });
});

describe("地址选择", () => {
  const wrap = (value: ShareAddress) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return <ShareAddressContext.Provider value={value}>{children}</ShareAddressContext.Provider>;
    };

  it("只有一个候选时什么都不显示", () => {
    render(<ShareAddressPicker />, { wrapper: wrap(address([URLS[0]!])) });
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("不止一个时给一个小下拉，写种类和主机名；选了就通知上层；打开时重新取一次候选", async () => {
    const user = userEvent.setup();
    const value = address(URLS);
    render(<ShareAddressPicker />, { wrapper: wrap(value) });
    const select = screen.getByRole("combobox", { name: "地址" });
    expect([...(select as HTMLSelectElement).options].map((option) => option.text)).toEqual([
      "局域网 · 192.168.1.110",
      "Tailscale · rd-mac.tail1234.ts.net",
      "Tailscale IP · 100.101.102.103",
    ]);
    expect(value.refresh).toHaveBeenCalledTimes(1);
    await user.selectOptions(select, "tailscale");
    expect(value.select).toHaveBeenCalledWith("tailscale");
  });
});

describe("选了地址后链接和命令用它", () => {
  const location = {
    protocol: "http:",
    hostname: "localhost",
    port: "8787",
    pathname: "/",
    origin: "http://localhost:8787",
  };

  it("邀请链接、房间链接：正式环境直接用挑的地址", () => {
    expect(
      resolveShareBase({
        development: false,
        location,
        advertisedUrl: "http://rd-mac.tail1234.ts.net:8787",
        chosen: true,
      }),
    ).toBe("http://rd-mac.tail1234.ts.net:8787");
    expect(
      resolveShareBase({
        development: false,
        location,
        advertisedUrl: "https://rd-mac.tail1234.ts.net/",
        chosen: true,
      }),
    ).toBe("https://rd-mac.tail1234.ts.net");
  });

  it("开发时页面开在局域网 IP 上，挑了 Tailscale 也换成它的主机名、端口仍是 Vite 的", () => {
    const lanPage = {
      protocol: "http:",
      hostname: "192.168.1.110",
      port: "5188",
      pathname: "/",
      origin: "http://192.168.1.110:5188",
    };
    expect(
      resolveShareBase({
        development: true,
        location: lanPage,
        advertisedUrl: "http://100.101.102.103:8787",
        chosen: true,
      }),
    ).toBe("http://100.101.102.103:5188");
    // 没挑（默认）时和以前一样，沿用页面地址
    expect(
      resolveShareBase({
        development: true,
        location: lanPage,
        advertisedUrl: "http://192.168.1.110:8787",
      }),
    ).toBe("http://192.168.1.110:5188");
  });

  it("接入 Agent 的命令把 --server 换成挑的地址", () => {
    const meta = {
      name: "SuperHive",
      roomId: "general",
      httpUrl: "http://192.168.1.110:8787",
      wsUrl: "ws://192.168.1.110:8787/ws",
      mcpUrl: "http://192.168.1.110:8787/mcp",
      joinToken: "join-token",
      agentCommand:
        "npx --yes superhive@latest join --server http://192.168.1.110:8787 --name my-agent --token join-token",
    };
    const command = agentCommandFor(meta, "claude", "rd", "full");
    expect(withServerUrl(command, meta.httpUrl, "http://rd-mac.tail1234.ts.net:8787")).toBe(
      "npx --yes superhive@latest join --provider claude --server http://rd-mac.tail1234.ts.net:8787 --name rd-claude --token join-token --access full --cwd .",
    );
    // 没挑、还没取到候选：原样
    expect(withServerUrl(command, meta.httpUrl, undefined)).toBe(command);
    expect(withServerUrl(command, meta.httpUrl, meta.httpUrl)).toBe(command);
  });

  it("邀请弹窗：生成后换了地址，显示和复制的链接跟着换", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST")
          return new Response(
            JSON.stringify({
              token: "inv_abc",
              invite: {
                id: "i1",
                roomId: "general",
                createdAt: new Date().toISOString(),
                expiresAt: null,
                uses: 0,
                allowAgents: false,
              },
            }),
          );
        expect(url).toContain("/invites");
        return new Response(JSON.stringify({ invites: [] }));
      }),
    );
    let value = address(URLS);
    const linkFor = (token: string) => `${value.selected!.url}/#general?invite=${token}`;
    const view = (
      <ShareAddressContext.Provider value={value}>
        <InviteDialog
          base="http://localhost:8787"
          adminToken="join-token"
          roomId="general"
          linkFor={linkFor}
          onClose={() => undefined}
        />
      </ShareAddressContext.Provider>
    );
    const { rerender } = render(view);
    await user.click(screen.getByRole("button", { name: "生成并复制链接" }));
    await screen.findByText("http://192.168.1.110:8787/#general?invite=inv_abc");
    value = address(URLS, "tailscale");
    rerender(
      <ShareAddressContext.Provider value={value}>
        <InviteDialog
          base="http://localhost:8787"
          adminToken="join-token"
          roomId="general"
          linkFor={(token) => `${value.selected!.url}/#general?invite=${token}`}
          onClose={() => undefined}
        />
      </ShareAddressContext.Provider>,
    );
    expect(
      screen.getByText("http://rd-mac.tail1234.ts.net:8787/#general?invite=inv_abc"),
    ).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "地址" })).toBeTruthy();
  });

  it("登录二维码：挑了别的地址时把它交给 Server；开着二维码时换地址就重新生成", async () => {
    const user = userEvent.setup();
    const pairOwnerDevice = vi.fn(async (origin?: string) => ({
      url: `${origin ?? "http://192.168.1.110:8787"}/?login=hop_x`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      qrDataUrl: "data:image/png;base64,",
    }));
    const local = {
      enabled: true,
      mode: "local",
      canManage: true,
      ownerDevices: async () => [],
      hostApprovers: async () => [],
      ownerPasswordStatus: async () => ({ set: false }),
      pairOwnerDevice,
    } as unknown as LocalAgentsState;
    const panel = (value: ShareAddress) => (
      <ShareAddressContext.Provider value={value}>
        <OwnerDevicesPanel local={local} />
      </ShareAddressContext.Provider>
    );
    const { rerender } = render(panel(address(URLS)));
    await user.click(screen.getByRole("button", { name: "显示登录二维码" }));
    // 默认的那个：照旧交给 Server 按页面地址定
    expect(pairOwnerDevice).toHaveBeenLastCalledWith(undefined);
    rerender(panel(address(URLS, "tailscale")));
    await waitFor(() => expect(pairOwnerDevice).toHaveBeenCalledTimes(2));
    // jsdom 里 import.meta.env.DEV 为 true：主机名换成挑的，端口沿用页面的
    const origin = pairOwnerDevice.mock.calls[1]![0]!;
    expect(new URL(origin).hostname).toBe("rd-mac.tail1234.ts.net");
  });
});

describe("对外访问地址", () => {
  function installBridge(state: DesktopLanState, setPublicUrl?: unknown) {
    let current = state;
    const lan = {
      get: vi.fn(async () => current),
      set: vi.fn(async () => current),
      firewall: vi.fn(async () => null),
      onChange: vi.fn(() => () => undefined),
      ...(setPublicUrl === undefined
        ? {
            setPublicUrl: vi.fn(async (url: string) => {
              current = { ...current, ...(url ? { publicUrl: url } : { publicUrl: undefined }) };
              if (!url) delete current.publicUrl;
              return current;
            }),
          }
        : setPublicUrl === null
          ? {}
          : { setPublicUrl }),
    };
    window.superhiveDesktop = { version: 1, platform: "darwin", terminal, lan };
    return lan;
  }

  const local = {
    enabled: true,
    mode: "local",
    canManage: true,
    ownerDevices: async () => [],
    hostApprovers: async () => [],
    ownerPasswordStatus: async () => ({ set: false }),
    pairOwnerDevice: vi.fn(),
  } as unknown as LocalAgentsState;

  it("只收 http(s) 的协议加主机；空的是清掉", () => {
    expect(normalizePublicUrl("https://rd-mac.tail1234.ts.net/")).toEqual({
      url: "https://rd-mac.tail1234.ts.net",
    });
    expect(normalizePublicUrl("")).toEqual({ url: undefined });
    for (const bad of [
      "rd-mac.tail1234.ts.net",
      "ftp://x.example.com",
      "javascript:alert(1)",
      "https://x.example.com/hive",
      "https://x.example.com/?a=1",
      "https://u:p@x.example.com",
    ]) {
      expect(normalizePublicUrl(bad), bad).toBeUndefined();
    }
  });

  it("设置里填好按回车保存；格式不对就提示、不重启", async () => {
    const user = userEvent.setup();
    const lan = installBridge({ enabled: true, managed: true, restarting: false });
    render(<OwnerDevicesPanel local={local} showPublicUrl />);
    const input = await screen.findByRole("textbox", { name: "对外访问地址" });
    await user.type(input, "rd-mac.tail1234.ts.net{Enter}");
    expect(screen.getByText("要以 http:// 或 https:// 开头，只写地址，不带路径。")).toBeTruthy();
    expect(lan.setPublicUrl).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, "https://rd-mac.tail1234.ts.net/");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(lan.setPublicUrl).toHaveBeenCalledWith("https://rd-mac.tail1234.ts.net");
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存" })).toBeNull());
    expect((input as HTMLInputElement).value).toBe("https://rd-mac.tail1234.ts.net");
  });

  it("用户菜单里的登录弹窗、老版本桌面端都不显示这一项", async () => {
    installBridge({ enabled: true, managed: true, restarting: false });
    const { unmount } = render(<OwnerDevicesPanel local={local} />);
    await screen.findByRole("switch", { name: /允许局域网设备访问/ });
    expect(screen.queryByRole("textbox", { name: "对外访问地址" })).toBeNull();
    unmount();
    installBridge({ enabled: true, managed: true, restarting: false }, null);
    render(<OwnerDevicesPanel local={local} showPublicUrl />);
    await screen.findByRole("switch", { name: /允许局域网设备访问/ });
    expect(screen.queryByRole("textbox", { name: "对外访问地址" })).toBeNull();
  });

  it("关着局域网但设了对外访问地址时，二维码照样能出", async () => {
    installBridge({
      enabled: false,
      managed: true,
      restarting: false,
      publicUrl: "https://rd-mac.tail1234.ts.net",
    });
    render(<OwnerDevicesPanel local={local} />);
    expect(await screen.findByRole("button", { name: "显示登录二维码" })).toBeTruthy();
  });

  it("改对外地址的方法形状不对时只去掉它，局域网开关照常", () => {
    installBridge({ enabled: true, managed: true, restarting: false }, "not a function");
    const bridge = desktopBridge();
    expect(bridge?.lan).toBeTruthy();
    expect(bridge?.lan?.setPublicUrl).toBeUndefined();
  });
});
