// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { AgentIdentitySettings } from "./agent-identity";

afterEach(cleanup);

const agent = (patch: Partial<Participant> = {}): Participant => ({
  id: "00000000-0000-4000-8000-0000000000a1",
  roomId: "general",
  username: "rd-claude",
  type: "agent",
  status: "online",
  joinedAt: "2026-12-08T00:00:00.000Z",
  lastSeenAt: "2026-12-08T00:00:00.000Z",
  persona: "通用协作 Agent",
  ...patch,
});

describe("AgentIdentitySettings", () => {
  it("starts empty for the default persona and saves one line on Enter", async () => {
    const onSave = vi.fn(async () => {});
    render(<AgentIdentitySettings participant={agent()} onSave={onSave} />);
    const input = screen.getByRole("textbox", { name: "身份" });
    expect(input).toHaveProperty("value", "");
    expect(input).toHaveProperty("maxLength", 200);
    // 没有可保存的修改时不额外占用一行按钮。
    expect(screen.queryByRole("button", { name: "恢复默认" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存身份" })).toBeNull();

    await userEvent.type(input, " 负责桌面端和发版 {Enter}");
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("负责桌面端和发版"));
    expect(await screen.findByText("已保存")).toBeTruthy();
  });

  it("shows who set it and resets to the reported persona", async () => {
    const onSave = vi.fn(async () => {});
    render(
      <AgentIdentitySettings
        participant={agent({
          persona: "负责 Server",
          personaEdited: { by: "rd-bee", at: "2026-12-08T01:00:00.000Z" },
        })}
        onSave={onSave}
      />,
    );
    expect(screen.getByRole("textbox", { name: "身份" })).toHaveProperty("value", "负责 Server");
    expect(screen.getByText(/rd-bee 设置于/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(""));
  });

  it("keeps the draft and shows the reason when saving fails", async () => {
    render(
      <AgentIdentitySettings
        participant={agent()}
        onSave={async () => {
          throw new Error("只能给 Agent 设身份，人不用。");
        }}
      />,
    );
    await userEvent.type(screen.getByRole("textbox", { name: "身份" }), "负责测试");
    await userEvent.click(screen.getByRole("button", { name: "保存身份" }));
    expect((await screen.findByRole("alert")).textContent).toBe("只能给 Agent 设身份，人不用。");
    expect(screen.getByRole("textbox", { name: "身份" })).toHaveProperty("value", "负责测试");
  });

  it("tracks member updates without clobbering a draft, cancels on Esc and respects IME", async () => {
    const onSave = vi.fn(async () => {});
    const view = (persona: string) => (
      <AgentIdentitySettings participant={agent({ persona })} onSave={onSave} />
    );
    const { rerender } = render(view("测试"));
    const input = screen.getByRole("textbox", { name: "身份" });
    rerender(view("开发"));
    expect(input).toHaveProperty("value", "开发");
    fireEvent.change(input, { target: { value: "负责桌面端\n 和发版" } });
    rerender(view("安全"));
    expect(input).toHaveProperty("value", "负责桌面端 和发版");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveProperty("value", "安全");
    await userEvent.clear(input);
    await userEvent.click(screen.getByRole("button", { name: "保存身份" }));
    expect(onSave).toHaveBeenCalledWith("");
  });
});
