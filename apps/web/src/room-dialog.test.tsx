// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomSummary } from "@superhive/protocol";
import { RoomDialog } from "./room-dialog";
import { AUTO_LEAD } from "./lead-agent";
import type { LocalAgentsState } from "./local-agents";

const room: RoomSummary = {
  id: "product",
  name: "产品群",
  createdAt: new Date(0).toISOString(),
  onlineCount: 1,
  latestSeq: 0,
  leadMode: "auto",
};
const connectionId = "11111111-1111-4111-8111-111111111111";

function dialog(overrides: Partial<ComponentProps<typeof RoomDialog>> = {}) {
  const noop = () => undefined;
  const props: ComponentProps<typeof RoomDialog> = {
    agentAvatarByName: new Map(),
    archiveConfirmOpen: false,
    authToken: "t",
    serverBase: "",
    clearConfirmOpen: false,
    clearRoom: async () => undefined,
    clearWhiteboard: false,
    closeRoomDialog: noop,
    currentRoomId: "product",
    isOwner: true,
    leadCandidates: () => [],
    local: { enabled: false } as LocalAgentsState,
    roomDialog: { mode: "manage", room },
    roomDialogBusy: false,
    roomDialogCloseRef: createRef(),
    roomDialogError: undefined,
    roomDialogGuestFiles: false,
    roomDialogId: room.id,
    roomDialogLead: AUTO_LEAD,
    roomDialogName: room.name,
    roomDialogRef: createRef(),
    roomDialogWorkspace: "",
    roomWorkspacePicking: false,
    setArchiveConfirmOpen: noop,
    setClearConfirmOpen: noop,
    setClearWhiteboard: noop,
    setRoomArchived: async () => undefined,
    setRoomDialogGuestFiles: noop,
    setRoomDialogId: noop,
    setRoomDialogLead: noop,
    setRoomDialogName: noop,
    setRoomDialogWorkspace: noop,
    setRoomWorkspacePicking: noop,
    submitCreateRoom: async () => undefined,
    submitRenameRoom: async () => undefined,
    ...overrides,
  };
  return render(<RoomDialog {...props} />);
}

describe("房间设置 → 飞书群的「更新授权」", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubGroups() {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              groups: [],
              feishu: true,
              needsRescan: true,
              rescanConnectionId: connectionId,
            }),
          ),
      ),
    );
  }

  it("没改设置：直接去 IM 连接并定位到那个连接", async () => {
    stubGroups();
    const openImConnection = vi.fn();
    dialog({ openImConnection });
    await userEvent.click(await screen.findByRole("button", { name: "更新授权" }));
    expect(openImConnection).toHaveBeenCalledWith(connectionId);
  });

  it("改了还没保存：先问一声，取消就留在房间设置", async () => {
    stubGroups();
    const user = userEvent.setup();
    const openImConnection = vi.fn();
    dialog({ openImConnection, roomDialogName: "改过的名字" });
    await user.click(await screen.findByRole("button", { name: "更新授权" }));
    let confirm = await screen.findByRole("alertdialog", { name: "放弃没保存的修改？" });
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(openImConnection).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "更新授权" }));
    confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "放弃并前往" }));
    await waitFor(() => expect(openImConnection).toHaveBeenCalledWith(connectionId));
  });
});
