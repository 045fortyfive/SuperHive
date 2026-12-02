// @vitest-environment jsdom

import { normalizePublicUrl, type PublicUrlState, type ShareUrl } from "@superhive/protocol";
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCommandFor } from "./agent-setup";
import { desktopBridge, type DesktopLanState } from "./desktop-bridge";
import { OwnerDevicesPanel } from "./host-settings";
import { InviteDialog } from "./invite-dialog";
import type { LocalAgentsState } from "./local-agents";
import { resolveShareBase } from "./server-url";
import {
  pickShareUrl,
  ShareAddressContext,
  ShareAddressField,
  ShareAddressRow,
  ShareAddressSelect,
  ShareAddressTailscaleTip,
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
  const LAN = URLS[0]!;
  const PUBLIC: ShareUrl = { kind: "public", url: "https://rd-mac.tail1234.ts.net" };

  it("只有一个候选时不给选；打开时照样重新取一次候选", () => {
    const value = address([LAN]);
    render(
      <>
        <ShareAddressField />
        <ShareAddressSelect />
        <ShareAddressRow />
      </>,
      { wrapper: wrap(value) },
    );
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(value.refresh).toHaveBeenCalledTimes(3);
  });

  it("邀请弹窗：和「有效期」一样的分段按钮，顺序固定，下面写选中的地址和谁能打开", async () => {
    const user = userEvent.setup();
    // Server 给的第一项是现在默认用的（这里房主从 Tailscale 打开），按钮仍按 局域网 → Tailscale → IP → 对外地址 排
    const value = address([URLS[1]!, PUBLIC, LAN, URLS[2]!]);
    render(<ShareAddressField />, { wrapper: wrap(value) });
    const group = screen.getByRole("radiogroup", { name: "地址" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual([
      "局域网",
      "Tailscale",
      "Tailscale IP",
      "对外地址",
    ]);
    const tailscale = within(group).getByRole("radio", { name: "Tailscale" });
    expect(tailscale.getAttribute("aria-checked")).toBe("true");
    // Tab 只停在选中的那一项
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(group.getAttribute("aria-describedby")).toBeTruthy();
    const hint = document.getElementById(group.getAttribute("aria-describedby")!)!;
    expect(hint.textContent).toContain("http://rd-mac.tail1234.ts.net:8787");
    expect(hint.textContent).toContain(
      "对方也得装 Tailscale，并加入你的网络或接受你共享的这台电脑",
    );
    // 选了 Tailscale：带一个「怎么共享」，链到远程访问指南的第一步
    const share = within(hint).getByRole("link", { name: /怎么共享/ });
    expect(share.getAttribute("href")).toBe(
      `https://wangrongding.github.io/SuperHive/guides/remote-access/#${encodeURIComponent("第一步把伙伴接进来")}`,
    );
    expect(share.getAttribute("target")).toBe("_blank");

    await user.click(within(group).getByRole("radio", { name: "对外地址" }));
    expect(value.select).toHaveBeenLastCalledWith("public");
    // 键盘：←→ 换选项
    tailscale.focus();
    await user.keyboard("{ArrowRight}");
    expect(value.select).toHaveBeenLastCalledWith("tailscale-ip");
    await user.keyboard("{ArrowLeft}");
    expect(value.select).toHaveBeenLastCalledWith("lan");
    expect(value.refresh).toHaveBeenCalledTimes(1);
  });

  it("选了局域网时写同一网络，不带 Tailscale 的链接", () => {
    render(<ShareAddressField />, { wrapper: wrap(address(URLS)) });
    const group = screen.getByRole("radiogroup", { name: "地址" });
    const hint = document.getElementById(group.getAttribute("aria-describedby")!)!;
    expect(hint.textContent).toContain("http://192.168.1.110:8787");
    expect(hint.textContent).toContain("对方要和这台电脑在同一网络里");
    expect(within(hint).queryByRole("link")).toBeNull();
  });

  it("只有局域网时给一行 Tailscale 提示；有别的地址、访客（没有候选）都不给", () => {
    const { rerender } = render(<ShareAddressTailscaleTip />, { wrapper: wrap(address([LAN])) });
    const link = screen.getByRole("link", { name: /用 Tailscale/ });
    expect(link.getAttribute("href")).toBe(
      "https://wangrongding.github.io/SuperHive/guides/remote-access/",
    );
    expect(link.closest(".share-address-tip")?.textContent).toContain("不在同一局域网？");
    for (const urls of [
      [LAN, PUBLIC],
      URLS,
      [],
      [{ kind: "current", url: "http://1.2.3.4:8787" }],
    ]) {
      rerender(
        <ShareAddressContext.Provider value={address(urls as ShareUrl[])}>
          <ShareAddressTailscaleTip />
        </ShareAddressContext.Provider>,
      );
      expect(screen.queryByRole("link")).toBeNull();
    }
  });

  it("接入命令：终端标题栏用自绘下拉，选项下面写哪些设备连得上", async () => {
    const user = userEvent.setup();
    const value = address(URLS);
    render(<ShareAddressSelect />, { wrapper: wrap(value) });
    const trigger = screen.getByRole("combobox", { name: "地址" });
    expect(trigger.textContent).toContain("局域网");
    await user.click(trigger);
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "局域网同一网络里的设备能连上",
      "Tailscale登录了你 Tailscale 的设备能连上",
      "Tailscale IPTailscale 域名打不开时用这个",
    ]);
    await user.click(screen.getByRole("option", { name: /Tailscale IP/ }));
    expect(value.select).toHaveBeenCalledWith("tailscale-ip");
    expect(screen.queryByRole("listbox")).toBeNull();
    // 键盘也能选；Esc 收起、焦点回到触发框
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(value.select).toHaveBeenLastCalledWith("tailscale");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("listbox")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("设置 · 设备：一行标题和哪些设备连得上，右边小号分段", async () => {
    const user = userEvent.setup();
    const value = address(URLS, "tailscale");
    render(<ShareAddressRow />, { wrapper: wrap(value) });
    const group = screen.getByRole("radiogroup", { name: "二维码里的地址" });
    expect(group.className).toContain("compact-choice");
    expect(within(group).getByRole("radio", { name: "Tailscale" }).className).toBe("active");
    expect(screen.getByText("登录了你 Tailscale 的设备能连上")).toBeTruthy();
    await user.click(within(group).getByRole("radio", { name: "局域网" }));
    expect(value.select).toHaveBeenCalledWith("lan");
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

  it("开发时选的是对外地址：原样用它，不换成 Vite 的端口（Funnel 转到的是 Server）", () => {
    const localPage = {
      protocol: "http:",
      hostname: "localhost",
      port: "5188",
      pathname: "/",
      origin: "http://localhost:5188",
    };
    // 默认就是对外地址（没挑过）也一样
    for (const chosen of [false, true]) {
      expect(
        resolveShareBase({
          development: true,
          location: localPage,
          advertisedUrl: "https://rd-mac.tail1234.ts.net",
          chosen,
          external: true,
        }),
      ).toBe("https://rd-mac.tail1234.ts.net");
    }
    // 局域网、Tailscale 照旧走页面的端口
    expect(
      resolveShareBase({
        development: true,
        location: localPage,
        advertisedUrl: "http://rd-mac.tail1234.ts.net:8787",
        chosen: true,
        external: false,
      }),
    ).toBe("http://rd-mac.tail1234.ts.net:5188");
    // 还没取到地址时照旧
    expect(
      resolveShareBase({
        development: true,
        location: localPage,
        advertisedUrl: undefined,
        external: true,
      }),
    ).toBe("http://localhost:5188");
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
    expect(screen.getByRole("radiogroup", { name: "地址" })).toBeTruthy();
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

  it("二维码说明：能选地址时上面那行写了哪些设备连得上，不再说「同一个网络」；只有局域网时照旧", async () => {
    const user = userEvent.setup();
    const local = {
      enabled: true,
      mode: "local",
      canManage: true,
      ownerDevices: async () => [],
      hostApprovers: async () => [],
      ownerPasswordStatus: async () => ({ set: false }),
      pairOwnerDevice: async () => ({
        url: "http://192.168.1.110:8787/?login=hop_x",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        qrDataUrl: "data:image/png;base64,",
      }),
    } as unknown as LocalAgentsState;
    const panel = (value: ShareAddress) => (
      <ShareAddressContext.Provider value={value}>
        <OwnerDevicesPanel local={local} />
      </ShareAddressContext.Provider>
    );
    const { rerender } = render(panel(address(URLS, "tailscale")));
    await user.click(screen.getByRole("button", { name: "显示登录二维码" }));
    await screen.findByText("用手机相机或飞书扫码，5 分钟内有效，只能用一次。");
    expect(screen.getByText("登录了你 Tailscale 的设备能连上")).toBeTruthy();
    rerender(panel(address([URLS[0]!])));
    expect(
      screen.getByText(
        "用手机相机或飞书扫码，5 分钟内有效，只能用一次。设备要和这台电脑在同一个网络里。",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "二维码里的地址" })).toBeNull();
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

  /** npm、开发模式：没有桌面端，对外访问地址存在 Server 里 */
  function runtimeLocal(
    state: PublicUrlState | undefined,
    update?: LocalAgentsState["updatePublicUrl"],
  ) {
    return {
      ...local,
      publicUrl: state,
      updatePublicUrl: update ?? vi.fn(async (url: string) => (url ? { url } : {})),
    } as unknown as LocalAgentsState;
  }

  it("npm、开发模式：在设置里填好按回车保存，存好就生效，不用重启", async () => {
    const user = userEvent.setup();
    const update = vi.fn(async (url: string) => (url ? { url } : {}));
    const { rerender } = render(
      <OwnerDevicesPanel local={runtimeLocal({}, update)} showPublicUrl />,
    );
    const input = screen.getByRole("textbox", { name: "对外访问地址" });
    expect(screen.queryByRole("switch", { name: /允许局域网设备访问/ })).toBeNull();
    await user.type(input, "rd-mac.tail1234.ts.net{Enter}");
    expect(screen.getByText("要以 http:// 或 https:// 开头，只写地址，不带路径。")).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, "https://rd-mac.tail1234.ts.net/{Enter}");
    expect(update).toHaveBeenCalledWith("https://rd-mac.tail1234.ts.net");
    // useLocalAgents 存好后把新状态交回来
    rerender(
      <OwnerDevicesPanel
        local={runtimeLocal({ url: "https://rd-mac.tail1234.ts.net" }, update)}
        showPublicUrl
      />,
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存" })).toBeNull());
    expect((input as HTMLInputElement).value).toBe("https://rd-mac.tail1234.ts.net");
    // jsdom 里 DEV 为 true：提醒对外地址打开的是打包好的网页
    expect(screen.getByText(/pnpm --filter @superhive\/web build/)).toBeTruthy();
    // 清空保存就是去掉
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(update).toHaveBeenLastCalledWith("");
  });

  it("Server 不收（地址不对、存不下来）时把原因写在输入框下面，保存中不能再改", async () => {
    const user = userEvent.setup();
    let reject: (reason: Error) => void = () => undefined;
    const update = vi.fn(
      () =>
        new Promise<PublicUrlState>((_, fail) => {
          reject = fail;
        }),
    );
    render(<OwnerDevicesPanel local={runtimeLocal({}, update)} showPublicUrl />);
    const input = screen.getByRole("textbox", { name: "对外访问地址" });
    await user.type(input, "https://hive.example.com{Enter}");
    expect((input as HTMLInputElement).disabled).toBe(true);
    act(() => reject(new Error("对外访问地址存不下来：EACCES")));
    expect(await screen.findByText("对外访问地址存不下来：EACCES")).toBeTruthy();
    expect((input as HTMLInputElement).disabled).toBe(false);
  });

  it("启动参数设的、桌面端管的：只显示，写明在哪改，没有输入框", () => {
    const { rerender } = render(
      <OwnerDevicesPanel
        local={runtimeLocal({ url: "https://hive.example.com", locked: "launch" })}
        showPublicUrl
      />,
    );
    expect(screen.queryByRole("textbox", { name: "对外访问地址" })).toBeNull();
    expect(screen.getByText("https://hive.example.com")).toBeTruthy();
    expect(screen.getByText(/HIVE_PUBLIC_URL 或 --public-url 设的/)).toBeTruthy();
    // 在浏览器里打开桌面端起的 Server（没有桌面端的设置可改）
    rerender(<OwnerDevicesPanel local={runtimeLocal({ locked: "host" })} showPublicUrl />);
    expect(screen.queryByRole("textbox", { name: "对外访问地址" })).toBeNull();
    expect(screen.getByText("由桌面端管，在桌面端的设置 → 设备里改。")).toBeTruthy();
  });

  it("桌面端里只有桌面端那一个输入框；在别的设备上、老版本 Server、用户菜单的弹窗都不显示", async () => {
    const lan = installBridge({ enabled: true, managed: true, restarting: false });
    const { unmount } = render(
      <OwnerDevicesPanel local={runtimeLocal({ locked: "host" })} showPublicUrl />,
    );
    await screen.findByRole("switch", { name: /允许局域网设备访问/ });
    expect(screen.getAllByRole("textbox", { name: "对外访问地址" })).toHaveLength(1);
    expect(screen.queryByText(/由桌面端管/)).toBeNull();
    expect(lan.setPublicUrl).toBeDefined();
    unmount();
    delete window.superhiveDesktop;
    for (const [value, menu] of [
      [{ ...runtimeLocal({}), mode: "device" }, false],
      [runtimeLocal(undefined), false],
      [runtimeLocal({}), true],
    ] as const) {
      const view = render(
        <OwnerDevicesPanel
          local={value as unknown as LocalAgentsState}
          {...(menu ? {} : { showPublicUrl: true })}
        />,
      );
      expect(screen.queryByRole("textbox", { name: "对外访问地址" })).toBeNull();
      view.unmount();
    }
  });

  it("改对外地址的方法形状不对时只去掉它，局域网开关照常", () => {
    installBridge({ enabled: true, managed: true, restarting: false }, "not a function");
    const bridge = desktopBridge();
    expect(bridge?.lan).toBeTruthy();
    expect(bridge?.lan?.setPublicUrl).toBeUndefined();
  });
});
