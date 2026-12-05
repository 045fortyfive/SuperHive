// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomDeletePreview, RoomSummary } from "@superhive/protocol";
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

function dialogProps(
  overrides: Partial<ComponentProps<typeof RoomDialog>> = {},
): ComponentProps<typeof RoomDialog> {
  const noop = () => undefined;
  return {
    agentAvatarByName: new Map(),
    archiveConfirmOpen: false,
    authToken: "t",
    serverBase: "",
    clearConfirmOpen: false,
    clearRoom: async () => undefined,
    clearWhiteboard: false,
    closeRoomDialog: noop,
    currentRoomId: "product",
    deleteConfirmOpen: false,
    deleteRoom: async () => undefined,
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
    setDeleteConfirmOpen: noop,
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
}

function dialog(overrides: Partial<ComponentProps<typeof RoomDialog>> = {}) {
  return render(<RoomDialog {...dialogProps(overrides)} />);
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

describe("删除房间", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  const archived: RoomSummary = { ...room, archivedAt: new Date(0).toISOString() };
  const preview: RoomDeletePreview = {
    counts: {
      messages: 12,
      attachments: 0,
      invocations: 3,
      whiteboard: 0,
      todos: 0,
      schedules: 1,
      members: 4,
      invites: 0,
      imGroups: 1,
    },
    active: 1,
    worktrees: { moved: 1, released: 2, movedTo: { id: "proj", name: "项目" } },
    imConnections: { count: 1, movedTo: { id: "general", name: "general" } },
    mailboxes: {
      unlinked: 2,
      notifyOff: ["me@qq.com"],
      disconnected: ["a@163.com", "b@gmail.com"],
    },
  };
  const localState = (canManage = true) =>
    ({
      enabled: true,
      canManage,
      roomDeletePreview: async () => preview,
      // 「消息保留」那块自己去取占用：这里不关心，一直取不回来就不显示
      roomStorage: () => new Promise(() => undefined),
    }) as unknown as LocalAgentsState;

  /** 确认框的开合放在 App 的 state 里：这里用一个 state 代替 */
  function Harness(overrides: Partial<ComponentProps<typeof RoomDialog>>) {
    const [open, setOpen] = useState(false);
    return (
      <RoomDialog
        {...dialogProps({ roomDialog: { mode: "manage", room: archived }, ...overrides })}
        deleteConfirmOpen={open}
        setDeleteConfirmOpen={setOpen}
      />
    );
  }

  it("写清删什么、不动什么，输入房间名才能删；回车不会提交成「保存」", async () => {
    const user = userEvent.setup();
    const deleteRoom = vi.fn(async () => undefined);
    const submitRenameRoom = vi.fn(async () => undefined);
    render(
      <Harness local={localState()} deleteRoom={deleteRoom} submitRenameRoom={submitRenameRoom} />,
    );
    await user.click(screen.getByRole("button", { name: "删除房间" }));
    const confirm = screen.getByRole("alert");
    expect(within(confirm).getByText("彻底删除 # 产品群？")).toBeTruthy();
    expect(
      await within(confirm).findByText("12 条消息、3 次 Agent 调用、1 个定时任务、4 个成员"),
    ).toBeTruthy();
    expect(within(confirm).getByText("工作区目录、仓库和任务线里的代码")).toBeTruthy();
    expect(
      within(confirm)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "1 个任务还没结束，会先停下。",
      "绑定的 1 个 IM 群会解绑。",
      "默认发到这里的 IM 消息改发到 # general。",
      "1 个任务目录改登记到 # 项目。",
      "2 个任务目录只解除登记，目录和分支留着。",
      "邮箱 me@qq.com 的新邮件提醒发在这里，会改成不提醒。",
      "邮箱 a@163.com、b@gmail.com 只在这个房间可用，会断开，保存的授权码一起删除。",
      "2 个邮箱不再在这个房间可用。",
    ]);
    const remove = within(confirm).getByRole("button", { name: "彻底删除" });
    const input = within(confirm).getByLabelText("输入房间名「产品群」确认");
    expect((remove as HTMLButtonElement).disabled).toBe(true);
    await user.type(input, "product{Enter}");
    expect((remove as HTMLButtonElement).disabled).toBe(true);
    expect(deleteRoom).not.toHaveBeenCalled();
    expect(submitRenameRoom).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, " 产品群 {Enter}");
    expect(deleteRoom).toHaveBeenCalledWith(archived, " 产品群 ");
    expect(submitRenameRoom).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alert")).toBeNull();
    const trigger = screen.getByRole("button", { name: "删除房间" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    // 再点一次「删除房间」也能收起
    await user.click(trigger);
    expect(screen.getByRole("alert")).toBeTruthy();
    await user.click(trigger);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("统计没拉到：说明原因，删除按钮不可用", async () => {
    const user = userEvent.setup();
    const local = {
      ...localState(),
      roomDeletePreview: async () => {
        throw new Error("这是最后一个没归档的房间，不能删除。");
      },
    } as unknown as LocalAgentsState;
    render(<Harness local={local} />);
    await user.click(screen.getByRole("button", { name: "删除房间" }));
    expect(await screen.findByText("这是最后一个没归档的房间，不能删除。")).toBeTruthy();
    await user.type(screen.getByLabelText("输入房间名「产品群」确认"), "产品群");
    expect((screen.getByRole("button", { name: "彻底删除" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("没归档的房间也能直接删，和清空、归档的确认只开一个", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ groups: [], feishu: false }))),
    );
    const user = userEvent.setup();
    const deleteRoom = vi.fn(async () => undefined);
    const setClearConfirmOpen = vi.fn();
    const setArchiveConfirmOpen = vi.fn();
    render(
      <Harness
        roomDialog={{ mode: "manage", room }}
        local={localState()}
        deleteRoom={deleteRoom}
        setClearConfirmOpen={setClearConfirmOpen}
        setArchiveConfirmOpen={setArchiveConfirmOpen}
      />,
    );
    expect(screen.getByRole("button", { name: "归档房间" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "清空房间" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "删除房间" }));
    expect(setClearConfirmOpen).toHaveBeenLastCalledWith(false);
    expect(setArchiveConfirmOpen).toHaveBeenLastCalledWith(false);
    const confirm = screen.getByRole("alert");
    await within(confirm).findByText("12 条消息、3 次 Agent 调用、1 个定时任务、4 个成员");
    await user.type(within(confirm).getByLabelText("输入房间名「产品群」确认"), "产品群");
    await user.click(within(confirm).getByRole("button", { name: "彻底删除" }));
    expect(deleteRoom).toHaveBeenCalledWith(room, "产品群");
    // 改去归档：删除确认收起
    await user.click(screen.getByRole("button", { name: "归档房间" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(setArchiveConfirmOpen).toHaveBeenLastCalledWith(true);
  });

  it("默认房间不能删；只能查看的设备上删除按钮不可用；不是房主的看不到", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ groups: [], feishu: false }))),
    );
    const general: RoomSummary = { ...room, id: "general", name: "general" };
    const disabled = () =>
      (screen.getByRole("button", { name: "删除房间" }) as HTMLButtonElement).disabled;
    const { unmount } = render(
      <Harness roomDialog={{ mode: "manage", room: general }} local={localState()} />,
    );
    expect(disabled()).toBe(true);
    unmount();
    const viewer = render(<Harness local={localState(false)} />);
    expect(disabled()).toBe(true);
    viewer.unmount();
    render(<Harness roomDialog={{ mode: "manage", room }} local={localState()} />);
    expect(disabled()).toBe(false);
    cleanup();
    dialog({ local: { enabled: false } as LocalAgentsState });
    expect(screen.queryByRole("button", { name: "删除房间" })).toBeNull();
  });
});
