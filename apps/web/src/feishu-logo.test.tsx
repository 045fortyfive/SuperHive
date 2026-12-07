// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FeishuLogo, RoomFeishuTag } from "./feishu-logo";
import { hoverTooltip } from "./test-hover";

afterEach(cleanup);

describe("飞书标识", () => {
  it("用官方三色，不跟随主题，也不再是单色 currentColor", () => {
    const { container } = render(<FeishuLogo />);
    const fills = [...container.querySelectorAll("path")].map((path) => path.getAttribute("fill"));
    expect(fills).toEqual(["#00D6B9", "#3370FF", "#133C9A"]);
    expect(container.innerHTML).not.toContain("currentColor");
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("侧栏标签：一个群只写「飞书」，多个群带数量；悬停提示写群数", async () => {
    render(
      <>
        <RoomFeishuTag count={1} />
        <RoomFeishuTag count={2} />
      </>,
    );
    const one = screen.getByRole("img", { name: "绑定了 1 个飞书群" });
    expect(one.textContent).toBe("飞书");
    expect(await hoverTooltip(one)).toBe("绑定了 1 个飞书群");
    const two = screen.getByRole("img", { name: "绑定了 2 个飞书群" });
    expect(two.textContent).toBe("飞书 2");
    expect(two.querySelector(".feishu-logo")).toBeTruthy();
  });

  it("房间名太长时先省略名字：标签不收缩，名字可收缩", () => {
    const css = readFileSync(path.resolve(import.meta.dirname, "styles/shell.css"), "utf8");
    const rule = (selector: string) =>
      css.match(new RegExp(`\\n${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`))?.[1] ?? "";
    // 别人服务器上的房间名右边的标签和飞书标签同一个样子（同一条规则）
    expect(rule(".room-item-feishu,\n.room-item-remote")).toMatch(/flex: 0 0 auto/);
    // 对方 Hive 的名字（或地址）可能很长：放不下时省略标签里的字，房间名至少留 5 个字宽
    expect(css.match(/\n\.room-item-remote \{\n\s+flex: 0 1 auto;[^}]*\}/)?.[0]).toMatch(
      /min-width: 0/,
    );
    expect(rule(".room-item-title > .room-item-name")).toMatch(/min-width: 5em/);
    expect(rule(".room-item-remote-name")).toMatch(/text-overflow: ellipsis/);
    expect(rule(".room-item-name")).toMatch(/min-width: 0/);
    expect(rule(".room-item-name")).toMatch(/text-overflow: ellipsis/);
  });
});
