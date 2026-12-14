import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CORNER_DOCK_FRAME,
  dockBounds,
  dockVisible,
  isCornerDockOpen,
  parseDockRect,
} from "./corner-dock.js";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("isCornerDockOpen", () => {
  it("只认 about:blank 加上那个窗口名：别的地址、别的名字照旧按原来的规矩处理", () => {
    expect(isCornerDockOpen({ url: "about:blank", frameName: CORNER_DOCK_FRAME })).toBe(true);
    expect(isCornerDockOpen({ url: "about:blank", frameName: "" })).toBe(false);
    expect(isCornerDockOpen({ url: "about:blank", frameName: "other" })).toBe(false);
    // 名字对、地址不是空白页：可能是页面里的链接借了这个名字，不能放进主窗口
    expect(
      isCornerDockOpen({ url: "http://127.0.0.1:8787/#general", frameName: CORNER_DOCK_FRAME }),
    ).toBe(false);
    expect(isCornerDockOpen({ url: "https://evil.example/", frameName: CORNER_DOCK_FRAME })).toBe(
      false,
    );
  });

  it("和网页那边用的是同一个名字", () => {
    const web = readFileSync(path.join(here, "../../web/src/corner-dock.tsx"), "utf8");
    expect(web).toContain(`export const CORNER_DOCK_FRAME = "${CORNER_DOCK_FRAME}";`);
  });
});

describe("parseDockRect", () => {
  it("收本机页面报的位置；null 是没有提示、不占位", () => {
    expect(parseDockRect({ x: 826, y: 512, width: 388, height: 180 })).toEqual({
      x: 826,
      y: 512,
      width: 388,
      height: 180,
    });
    expect(parseDockRect(null)).toBeNull();
  });

  it("形状不对就整份不要（主进程不动那一块）", () => {
    expect(parseDockRect(undefined)).toBeUndefined();
    expect(parseDockRect([1, 2, 3, 4])).toBeUndefined();
    expect(parseDockRect({ x: 1, y: 2, width: 3 })).toBeUndefined();
    expect(parseDockRect({ x: "1", y: 2, width: 3, height: 4 })).toBeUndefined();
    expect(parseDockRect({ x: 1, y: 2, width: -3, height: 4 })).toBeUndefined();
    expect(parseDockRect({ x: 1, y: 2, width: 3, height: Number.NaN })).toBeUndefined();
    expect(parseDockRect({ x: 1, y: 2, width: 3, height: 1e9 })).toBeUndefined();
  });
});

describe("dockBounds", () => {
  const content = { width: 1280, height: 820 };

  it("缩放是 1 时就是本机页面里的位置（取整）", () => {
    expect(dockBounds({ x: 878.5, y: 560.25, width: 388, height: 164 }, 1, content)).toEqual({
      x: 879,
      y: 560,
      width: 388,
      height: 164,
    });
  });

  it("本机页面放大了：位置、大小一起乘上缩放", () => {
    expect(dockBounds({ x: 600, y: 400, width: 388, height: 100 }, 1.25, content)).toEqual({
      x: 750,
      y: 500,
      width: 485,
      height: 125,
    });
  });

  it("超出窗口内容区的部分裁掉：提示很多、窗口很矮时上面那截看不到", () => {
    expect(dockBounds({ x: 878, y: -60, width: 388, height: 500 }, 1, content)).toEqual({
      x: 878,
      y: 0,
      width: 388,
      height: 440,
    });
    expect(dockBounds({ x: 1100, y: 700, width: 388, height: 200 }, 1, content)).toEqual({
      x: 1100,
      y: 700,
      width: 180,
      height: 120,
    });
    // 整个在窗口外面：宽高是 0，不显示
    expect(dockBounds({ x: 1400, y: 100, width: 388, height: 200 }, 1, content)).toMatchObject({
      width: 0,
    });
  });

  it("缩放不对时按 1 算", () => {
    expect(dockBounds({ x: 10, y: 20, width: 30, height: 40 }, Number.NaN, content)).toEqual({
      x: 10,
      y: 20,
      width: 30,
      height: 40,
    });
  });
});

describe("dockVisible", () => {
  const bounds = { x: 878, y: 560, width: 388, height: 164 };
  const shown = { remoteShown: true, frameClear: true, splash: false, bounds };

  it("右边放着别人的房间、本机弹窗没盖住、有提示时才显示", () => {
    expect(dockVisible(shown)).toBe(true);
  });

  it("右边是本机房间、本机弹窗盖住了那块、盖着加载画面、没有提示时都藏起来", () => {
    expect(dockVisible({ ...shown, remoteShown: false })).toBe(false);
    expect(dockVisible({ ...shown, frameClear: false })).toBe(false);
    expect(dockVisible({ ...shown, splash: true })).toBe(false);
    expect(dockVisible({ ...shown, bounds: undefined })).toBe(false);
    expect(dockVisible({ ...shown, bounds: { ...bounds, height: 0 } })).toBe(false);
    expect(dockVisible({ ...shown, bounds: { ...bounds, width: 0 } })).toBe(false);
  });
});
