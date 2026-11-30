// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { WechatLogo } from "./wechat-logo";

afterEach(cleanup);

// Simple Icons icons/wechat.svg 的路径开头和结尾，用来确认没被改成别的图形
const OFFICIAL_HEAD = "M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55";
const OFFICIAL_TAIL = ".976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z";

describe("WechatLogo", () => {
  it("用 Simple Icons 的官方双气泡路径，不再是手画的气泡", () => {
    const { container } = render(<WechatLogo size={22} />);
    const svg = container.querySelector("svg.wechat-logo")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("width")).toBe("22");
    const paths = svg.querySelectorAll("path");
    expect(paths).toHaveLength(1);
    const d = paths[0]!.getAttribute("d")!;
    expect(d.startsWith(OFFICIAL_HEAD)).toBe(true);
    expect(d.endsWith(OFFICIAL_TAIL)).toBe(true);
    // 白色图形放在品牌绿底上
    expect(paths[0]!.getAttribute("fill")).toBe("currentColor");
  });

  it("im-dialog 里不再留手画的微信气泡，绿底是品牌色", () => {
    const source = readFileSync(path.join(import.meta.dirname, "im-dialog.tsx"), "utf8");
    expect(source).not.toContain("M9.5 5C5.9 5 3 7.4");
    const css = readFileSync(path.join(import.meta.dirname, "styles", "im.css"), "utf8");
    expect(css).toMatch(/\.im-channel-mark\.wechat\s*\{[^}]*background:\s*#07c160/i);
  });
});
