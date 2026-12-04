// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Disclosure } from "./disclosure";

afterEach(cleanup);

describe("Disclosure", () => {
  it("is still a native details / summary, with our chevron instead of the browser's marker", () => {
    const onToggle = vi.fn();
    render(
      <Disclosure className="todo-completed" summary="已完成 (2)" onToggle={onToggle}>
        <p>内容</p>
      </Disclosure>,
    );
    const details = document.querySelector("details")!;
    expect(details.className).toBe("disclosure todo-completed");
    const summary = details.querySelector(":scope > summary")!;
    expect(summary.className).toBe("disclosure-summary");
    expect(summary.textContent).toBe("已完成 (2)");
    expect(summary.querySelector(".disclosure-chevron")?.getAttribute("aria-hidden")).toBe("true");
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByText("内容")).toBeTruthy();
  });

  it("keeps open as the initial state and leaves out the chevron when the row draws its own", () => {
    render(
      <Disclosure
        open
        chevron={false}
        summaryClassName="trace-step tool ok"
        summary={<span>步骤</span>}
      >
        x
      </Disclosure>,
    );
    const details = document.querySelector("details")!;
    expect(details.open).toBe(true);
    const summary = details.querySelector("summary")!;
    expect(summary.className).toBe("disclosure-summary trace-step tool ok");
    expect(summary.hasAttribute("id")).toBe(false);
    expect(summary.querySelector(".disclosure-chevron")).toBeNull();
  });

  it("lets the details be labelled by its summary", () => {
    render(
      <Disclosure aria-labelledby="dir-head" summaryId="dir-head" summary="目录登记">
        x
      </Disclosure>,
    );
    expect(screen.getByRole("group", { name: "目录登记" }).tagName).toBe("DETAILS");
  });

  it("hides the browser marker in its stylesheet and rotates the chevron when open", () => {
    const css = readFileSync(path.join(import.meta.dirname, "styles/disclosure.css"), "utf8");
    expect(css).toMatch(/\.disclosure-summary\s*\{[^}]*list-style:\s*none/);
    expect(css).toMatch(/\.disclosure-summary::-webkit-details-marker\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.disclosure\[open\] > \.disclosure-summary > \.disclosure-chevron/);
    const entry = readFileSync(path.join(import.meta.dirname, "styles.css"), "utf8");
    expect(entry).toContain('@import "./styles/disclosure.css";');
  });
});
