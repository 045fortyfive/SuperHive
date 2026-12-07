// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { AgentIdentityDialog } from "./agent-identity-dialog";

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

describe("AgentIdentityDialog", () => {
  it("starts empty for the default persona and saves one line on Enter", async () => {
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();
    render(<AgentIdentityDialog participant={agent()} onSave={onSave} onClose={onClose} />);
    const input = screen.getByRole("textbox", { name: "身份" });
    expect(input).toHaveProperty("value", "");
    expect(document.activeElement).toBe(input);
    // 没改过时不显示「恢复默认」，「保存」灰着
    expect(screen.queryByRole("button", { name: "恢复默认" })).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);

    await userEvent.type(input, " 负责桌面端和发版 {Enter}");
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("负责桌面端和发版"));
    expect(onClose).toHaveBeenCalled();
  });

  it("shows who set it and resets to the reported persona", async () => {
    const onSave = vi.fn(async () => {});
    render(
      <AgentIdentityDialog
        participant={agent({
          persona: "负责 Server",
          personaEdited: { by: "rd-bee", at: "2026-12-08T01:00:00.000Z" },
        })}
        onSave={onSave}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("textbox", { name: "身份" })).toHaveProperty("value", "负责 Server");
    expect(screen.getByText(/rd-bee 设置于/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(""));
  });

  it("keeps the dialog open and shows the reason when saving fails", async () => {
    const onClose = vi.fn();
    render(
      <AgentIdentityDialog
        participant={agent()}
        onSave={async () => {
          throw new Error("只能给 Agent 设身份，人不用。");
        }}
        onClose={onClose}
      />,
    );
    await userEvent.type(screen.getByRole("textbox", { name: "身份" }), "负责测试");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toBe("只能给 Agent 设身份，人不用。");
    expect(onClose).not.toHaveBeenCalled();
  });
});
