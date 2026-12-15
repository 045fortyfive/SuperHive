// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NpmUpdateJob } from "@superhive/protocol";
import type { DesktopUpdatesApi } from "./desktop-bridge";
import { setLocalePreference } from "./i18n";
import { NpmUpdateEntry } from "./npm-update";
import { resetUpdateCenter, showUpdateNotice, dismissUpdateNotice } from "./update-center";
import { UpdateCorner } from "./update-corner";
import {
  GUEST_SEEN_KEY,
  guestHivePending,
  OWNER_SEEN_KEY,
  ownerHivePending,
  pickWhatsNew,
  type WhatsNewOptions,
} from "./whats-new";

const BASE = "http://localhost:9999";
const NOTES = [
  "更新后右下角出一张小卡片 / A card after updating shows what's new",
  "修了几处 / Fixes",
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  resetUpdateCenter();
  setLocalePreference("zh-CN");
});

type Setup = Partial<Omit<WhatsNewOptions, "desktopApi">> & {
  /** 客户端说还没看过的版本 */
  client?: string;
  /** /api/whats-new 的回答；Error 表示连不上，number 是 HTTP 状态 */
  notes?: string[] | null | Error | number;
};

function fakeDesktop(client: string | undefined) {
  const seen = vi.fn(async () => true);
  const api: DesktopUpdatesApi = {
    get: async () => null,
    open: async () => true,
    dismiss: async () => true,
    onChange: () => () => undefined,
    whatsNew: async () => client ?? null,
    seenWhatsNew: seen,
  };
  return { api, seen };
}

function setup(options: Setup = {}) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") return Response.json({ ok: true });
    if (url.includes("/api/whats-new")) {
      const value = options.notes === undefined ? NOTES : options.notes;
      if (value instanceof Error) throw value;
      if (typeof value === "number") return new Response("", { status: value });
      const version = new URL(url).searchParams.get("version") ?? options.hiveVersion ?? "0.9.8";
      return Response.json({
        version,
        notes: value,
        releaseUrl: `https://github.com/wangrongding/SuperHive/releases/tag/v${version}`,
      });
    }
    return Response.json({ update: null });
  });
  vi.stubGlobal("fetch", fetcher);
  const desktop = options.client !== undefined ? fakeDesktop(options.client) : undefined;
  const props: Omit<WhatsNewOptions, "desktopApi"> = {
    base: BASE,
    token: "owner",
    role: "owner",
    hiveVersion: "0.9.8",
    ownerPending: "0.9.8",
    suppressed: false,
    ...options,
  };
  const view = render(
    <UpdateCorner {...(desktop ? { desktopApi: desktop.api } : {})} whatsNew={props} />,
  );
  const puts = () =>
    fetcher.mock.calls
      .filter(([, init]) => init?.method === "PUT")
      .map(([, init]) => JSON.parse(String(init!.body)) as { version: string });
  return { fetcher, desktop, puts, view, props };
}

const cards = () => document.querySelectorAll(".whats-new-card");

describe("要不要出、出哪一张", () => {
  it("客户端和 Hive 都更新了只出一张，客户端优先；访客写清是这个 Hive", () => {
    expect(pickWhatsNew({ client: "0.9.8", hive: "0.9.8", guest: false })).toEqual({
      version: "0.9.8",
      source: "client",
    });
    expect(pickWhatsNew({ client: undefined, hive: "0.9.8", guest: false })?.source).toBe("hive");
    expect(pickWhatsNew({ client: undefined, hive: "0.9.8", guest: true })?.source).toBe("guest");
    expect(pickWhatsNew({ client: undefined, hive: undefined, guest: false })).toBeUndefined();
  });

  it("房主：Hive 说没看过、这台设备上也没看过才出（Hive 上没记成时这台设备不再出）", () => {
    expect(ownerHivePending("0.9.8", localStorage)).toBe("0.9.8");
    expect(ownerHivePending(undefined, localStorage)).toBeUndefined();
    localStorage.setItem(OWNER_SEEN_KEY, "0.9.8");
    expect(ownerHivePending("0.9.8", localStorage)).toBeUndefined();
    expect(ownerHivePending("0.9.9", localStorage)).toBe("0.9.9");
  });

  it("访客：第一次打开只记下版本不出；变新了才出；一样的、降级了不出", () => {
    expect(guestHivePending("0.9.7", localStorage)).toBeUndefined();
    expect(localStorage.getItem(GUEST_SEEN_KEY)).toBe("0.9.7");
    expect(guestHivePending("0.9.7", localStorage)).toBeUndefined();
    expect(guestHivePending("0.9.6", localStorage)).toBeUndefined();
    expect(localStorage.getItem(GUEST_SEEN_KEY)).toBe("0.9.7");
    expect(guestHivePending("0.9.8", localStorage)).toBe("0.9.8");
  });
});

describe("更新后右下角的「已更新到 x」", () => {
  it("Hive 更新了：一行字和 ×，点「看看更新了什么」展开这一版的改动和完整说明，并记在 Hive 上", async () => {
    const { puts } = setup();
    const card = await screen.findByRole("region", { name: "已更新到 0.9.8" });
    expect(card.textContent).toContain("看看更新了什么");
    expect(screen.queryByText("更新后右下角出一张小卡片")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "看看更新了什么" }));
    // 一条里中英用「 / 」隔开，中文界面取前一半
    expect(await screen.findByText("更新后右下角出一张小卡片")).toBeTruthy();
    expect(screen.getByText("修了几处")).toBeTruthy();
    const link = screen.getByRole("link", { name: "看完整说明" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/wangrongding/SuperHive/releases/tag/v0.9.8",
    );
    expect(link.getAttribute("target")).toBe("_blank");
    // 展开看过一次就算看过：记在 Hive 上，这台设备也记一份；卡片还在，等人自己关
    await waitFor(() => expect(puts()).toEqual([{ version: "0.9.8" }]));
    expect(localStorage.getItem(OWNER_SEEN_KEY)).toBe("0.9.8");
    expect(cards()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(cards()).toHaveLength(0);
    expect(puts()).toHaveLength(1);
  });

  it("点 × 也算看过；之后再打开（Hive 上没记成也一样）不再出", async () => {
    const first = setup();
    await screen.findByRole("region", { name: "已更新到 0.9.8" });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(cards()).toHaveLength(0);
    await waitFor(() => expect(first.puts()).toEqual([{ version: "0.9.8" }]));
    cleanup();
    // 重新打开：Hive 还说没看过（比如上次的 PUT 没发出去），这台设备记着
    setup();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(cards()).toHaveLength(0);
  });

  it("版本没变（Hive 没说有没看过的版本）、第一次用（首次引导还在）、meta 还没拿到都不出", async () => {
    for (const options of [
      { ownerPending: undefined },
      { suppressed: true },
      { role: undefined },
      { token: undefined },
    ] satisfies Setup[]) {
      const { fetcher } = setup(options);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(cards()).toHaveLength(0);
      // 不出就不去拿说明
      expect(fetcher.mock.calls.some(([url]) => String(url).includes("/api/whats-new"))).toBe(
        false,
      );
      cleanup();
    }
  });

  it("拿不到这一版的说明（离线、被 GitHub 限流、老 Server）：只写版本号和「看完整说明」，不报错", async () => {
    for (const notes of [null, new Error("offline"), 404] as const) {
      setup({ notes });
      const link = await screen.findByRole("link", { name: "看完整说明" });
      expect(link.getAttribute("href")).toContain("/releases/tag/v0.9.8");
      expect(screen.queryByRole("button", { name: "看看更新了什么" })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      // 点了去看完整说明也算看过
      fireEvent.click(link);
      expect(localStorage.getItem(OWNER_SEEN_KEY)).toBe("0.9.8");
      localStorage.clear();
      cleanup();
    }
  });

  it("客户端和 Hive 同时更新：只出一张，看过时两边都记", async () => {
    const { desktop, puts } = setup({ client: "0.9.8" });
    await screen.findByRole("region", { name: "已更新到 0.9.8" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(cards()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(desktop!.seen).toHaveBeenCalledWith("0.9.8"));
    await waitFor(() => expect(puts()).toEqual([{ version: "0.9.8" }]));
  });

  it("只有客户端更新了（连的 Hive 版本不同）：比客户端版本，向 Hive 要客户端那一版的说明", async () => {
    const { fetcher, desktop, puts } = setup({
      client: "0.9.8",
      hiveVersion: "0.9.7",
      ownerPending: undefined,
    });
    await screen.findByRole("region", { name: "已更新到 0.9.8" });
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        `${BASE}/api/whats-new?version=0.9.8`,
        expect.anything(),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "看看更新了什么" }));
    expect(await screen.findByText("修了几处")).toBeTruthy();
    await waitFor(() => expect(desktop!.seen).toHaveBeenCalledWith("0.9.8"));
    // Hive 没更新：不去记 Hive 那边
    expect(puts()).toEqual([]);
  });

  it("访客：那边的 Hive 更新了也出一张，写清是这个 Hive；没有 Hive 上的记录，按这台设备记", async () => {
    localStorage.setItem(GUEST_SEEN_KEY, "0.9.7");
    const { puts } = setup({ role: "guest", token: "guest-token", ownerPending: undefined });
    const card = await screen.findByRole("region", { name: "这个 Hive 更新到了 0.9.8" });
    expect(card.textContent).not.toContain("重启");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(localStorage.getItem(GUEST_SEEN_KEY)).toBe("0.9.8");
    expect(puts()).toEqual([]);
    cleanup();
    // 第一次打开这个 Hive 的访客：只记下版本
    localStorage.clear();
    setup({ role: "guest", token: "guest-token", ownerPending: undefined });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(cards()).toHaveLength(0);
    expect(localStorage.getItem(GUEST_SEEN_KEY)).toBe("0.9.8");
  });

  it("英文界面：标题、按钮是英文，每条取「 / 」后面那一半", async () => {
    setLocalePreference("en");
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "See what's new" }));
    expect(await screen.findByText("A card after updating shows what's new")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Updated to 0.9.8" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Read the full release notes" })).toBeTruthy();
  });

  it("有检查更新的提示时先让位，提示关掉后回来，展开的状态还在", async () => {
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "看看更新了什么" }));
    expect(await screen.findByText("修了几处")).toBeTruthy();
    act(() => {
      showUpdateNotice("pending", "正在检查更新…");
    });
    expect(cards()).toHaveLength(0);
    act(() => dismissUpdateNotice());
    expect(screen.getByText("修了几处")).toBeTruthy();
  });

  it("网页版更新完成那张「已更新到 x」让给这一张，不叠两张", async () => {
    const job: NpmUpdateJob = {
      id: "done",
      target: "0.9.8",
      previous: "0.9.7",
      phase: "completed",
      startedAt: 1,
      updatedAt: 1,
    };
    sessionStorage.setItem(`superhive.npm-update:${BASE}`, JSON.stringify(job));
    // 更新完成后已经刷新过一次页面（就是现在这一页）
    sessionStorage.setItem(`superhive.npm-update:${BASE}:reloaded`, job.id);
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return Response.json({ ok: true });
      if (url.includes("/api/whats-new"))
        return Response.json({ version: "0.9.8", notes: NOTES, releaseUrl: "https://x" });
      if (url.endsWith("/api/local/update/session"))
        return Response.json({ enabled: true, mode: "local", ownerToken: "local-only" });
      if (url.endsWith("/api/local/update/current")) return Response.json({ job });
      return Response.json({ update: null });
    });
    vi.stubGlobal("fetch", fetcher);
    render(
      <>
        <NpmUpdateEntry base={BASE} token="owner" />
        <UpdateCorner
          whatsNew={{
            base: BASE,
            token: "owner",
            role: "owner",
            hiveVersion: "0.9.8",
            ownerPending: "0.9.8",
            suppressed: false,
          }}
        />
      </>,
    );
    await screen.findByRole("region", { name: "已更新到 0.9.8" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // 右下角只有一张；完成记录交给了新卡片，状态栏那一项也收起，不再一直写着「已更新到 0.9.8」
    expect(screen.getAllByRole("region", { name: "已更新到 0.9.8" })).toHaveLength(1);
    await waitFor(
      () => expect(screen.queryByRole("button", { name: "已更新到 0.9.8" })).toBeNull(),
      { timeout: 3_000 },
    );
    expect(sessionStorage.getItem(`superhive.npm-update:${BASE}`)).toBeNull();
    // 关掉这一张以后，也不再冒出那一张
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryAllByRole("region", { name: "已更新到 0.9.8" })).toHaveLength(0);

    // 同一个标签页刷新：Hive 已经记成看过（meta 不再带 whatsNew），旧卡片也不能按 sessionStorage 里的记录冒出来
    cleanup();
    resetUpdateCenter();
    render(
      <>
        <NpmUpdateEntry base={BASE} token="owner" />
        <UpdateCorner
          whatsNew={{
            base: BASE,
            token: "owner",
            role: "owner",
            hiveVersion: "0.9.8",
            ownerPending: undefined,
            suppressed: false,
          }}
        />
      </>,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(document.querySelectorAll(".update-card")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "已更新到 0.9.8" })).toBeNull();
  });

  it("桌面端自带的 Hive 和客户端同一版、已经在浏览器里看过：桌面窗口不再出，客户端那边也记成看过", async () => {
    const { desktop } = setup({ client: "0.9.8", hiveVersion: "0.9.8", ownerPending: undefined });
    await waitFor(() => expect(desktop!.seen).toHaveBeenCalledWith("0.9.8"));
    expect(cards()).toHaveLength(0);
  });
});
