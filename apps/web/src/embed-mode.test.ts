// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyEmbedMarks,
  embedMode,
  parseEmbedHost,
  readEmbedMode,
  resetEmbedModeForTest,
  useEmbedHost,
} from "./embed-mode";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

afterEach(() => {
  resetEmbedModeForTest();
  const root = document.documentElement;
  delete root.dataset.embedded;
  delete root.dataset.titlebar;
  root.style.removeProperty("--titlebar-inset-left");
  root.style.removeProperty("--titlebar-inset-right");
  delete (window as { __superhiveHost?: unknown }).__superhiveHost;
  delete window.superhiveDesktop;
  sessionStorage.clear();
});

describe("readEmbedMode", () => {
  it("地址上带着参数就是嵌着，记进这个页面的 sessionStorage；页面自己去掉参数以后照样算嵌着", () => {
    const storage = memoryStorage();
    expect(readEmbedMode({ search: "?superhive-embed=mac" }, storage)).toBe("mac");
    expect(storage.data.get("superhive.embedded")).toBe("mac");
    expect(readEmbedMode({ search: "" }, storage)).toBe("mac");
  });

  it("不认识的值、浏览器里直接打开都不算嵌着", () => {
    expect(readEmbedMode({ search: "?superhive-embed=evil" }, memoryStorage())).toBeUndefined();
    expect(readEmbedMode({ search: "" }, memoryStorage())).toBeUndefined();
    expect(
      readEmbedMode({ search: "" }, memoryStorage({ "superhive.embedded": "nope" })),
    ).toBeUndefined();
    // 存不上（隐私模式）：地址上带着照样算
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(readEmbedMode({ search: "?superhive-embed=overlay" }, broken)).toBe("overlay");
  });
});

describe("parseEmbedHost", () => {
  it("只收形状对的：让位 0～400 像素、左侧栏收没收、深浅色", () => {
    expect(
      parseEmbedHost({ insetLeft: 78.4, insetRight: 0, roomsCollapsed: true, theme: "dark" }),
    ).toEqual({
      insetLeft: 78,
      insetRight: 0,
      roomsCollapsed: true,
      theme: "dark",
      bringAgent: false,
    });
    expect(parseEmbedHost(null)).toBeUndefined();
    expect(
      parseEmbedHost({ insetLeft: -1, insetRight: 0, roomsCollapsed: true, theme: "dark" }),
    ).toBeUndefined();
    expect(
      parseEmbedHost({ insetLeft: 0, insetRight: 9999, roomsCollapsed: true, theme: "dark" }),
    ).toBeUndefined();
    expect(
      parseEmbedHost({ insetLeft: 0, insetRight: 0, roomsCollapsed: "yes", theme: "dark" }),
    ).toBeUndefined();
    expect(
      parseEmbedHost({ insetLeft: 0, insetRight: 0, roomsCollapsed: false, theme: "blue" }),
    ).toBeUndefined();
  });

  it("桌面端说接着「带入我的 Agent」才算；老版本桌面端不发、发的不是 true 都不算", () => {
    const host = { insetLeft: 0, insetRight: 0, roomsCollapsed: false, theme: "dark" };
    expect(parseEmbedHost({ ...host, bringAgent: true })?.bringAgent).toBe(true);
    expect(parseEmbedHost(host)?.bringAgent).toBe(false);
    expect(parseEmbedHost({ ...host, bringAgent: "yes" })?.bringAgent).toBe(false);
  });
});

describe("嵌着的页面", () => {
  it("在 html 上打标记：data-embedded，标题栏模式；让位先按 0，等桌面端发来", () => {
    resetEmbedModeForTest("mac");
    applyEmbedMarks();
    const root = document.documentElement;
    expect(root.dataset.embedded).toBe("");
    expect(root.dataset.titlebar).toBe("mac");
    expect(root.style.getPropertyValue("--titlebar-inset-left")).toBe("0px");
    expect(root.style.getPropertyValue("--titlebar-inset-right")).toBe("0px");
  });

  it("系统自己的标题栏（native）不用让位也不拖动：只标 data-embedded", () => {
    resetEmbedModeForTest("native");
    applyEmbedMarks();
    expect(document.documentElement.dataset.embedded).toBe("");
    expect(document.documentElement.dataset.titlebar).toBeUndefined();
  });

  it("不是嵌着的什么都不标", () => {
    applyEmbedMarks();
    expect(document.documentElement.dataset.embedded).toBeUndefined();
  });

  it("有 preload 的是桌面端自己的本机页面：地址上带了参数也不算嵌着", () => {
    window.superhiveDesktop = {} as never;
    window.history.replaceState(null, "", "/?superhive-embed=mac");
    expect(embedMode()).toBeUndefined();
    window.history.replaceState(null, "", "/");
  });

  it("桌面端发来的让位：页面起来前发的读 window.__superhiveHost，之后的听事件；形状不对的不要", () => {
    resetEmbedModeForTest("mac");
    (window as { __superhiveHost?: unknown }).__superhiveHost = {
      insetLeft: 78,
      insetRight: 0,
      roomsCollapsed: true,
      theme: "dark",
    };
    const { result } = renderHook(() => useEmbedHost());
    expect(result.current).toEqual({
      insetLeft: 78,
      insetRight: 0,
      roomsCollapsed: true,
      theme: "dark",
      bringAgent: false,
    });
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--titlebar-inset-left")).toBe("78px");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("superhive:host", {
          detail: { insetLeft: 0, insetRight: 12, roomsCollapsed: false, theme: "light" },
        }),
      );
    });
    expect(result.current?.theme).toBe("light");
    expect(root.style.getPropertyValue("--titlebar-inset-left")).toBe("0px");
    expect(root.style.getPropertyValue("--titlebar-inset-right")).toBe("12px");
    act(() => {
      window.dispatchEvent(new CustomEvent("superhive:host", { detail: { insetLeft: "x" } }));
    });
    expect(result.current?.theme).toBe("light");
  });

  it("不是嵌着的：不听桌面端的事件", () => {
    const { result } = renderHook(() => useEmbedHost());
    act(() => {
      window.dispatchEvent(
        new CustomEvent("superhive:host", {
          detail: { insetLeft: 0, insetRight: 0, roomsCollapsed: false, theme: "dark" },
        }),
      );
    });
    expect(result.current).toBeUndefined();
  });
});
