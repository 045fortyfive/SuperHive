// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, DataUsage, RoomPrunePreview, RoomStorage } from "@superhive/protocol";
import { DataUsageSettingsGroup, RoomStorageSection } from "./room-storage";
import { withoutRemoved } from "./use-room-connection";
import type { LocalAgentsState } from "./local-agents";

const storage: RoomStorage = {
  roomId: "zai",
  // 房主改成了永久保留（默认是只留 30 天）
  retention: { days: null, scope: "all" },
  custom: true,
  defaultRetention: { days: 30, scope: "all" },
  groupSync: true,
  messages: 863,
  passiveMessages: 749,
  textBytes: 2 * 1024 * 1024,
  attachments: 262,
  attachmentBytes: 900 * 1024 * 1024,
  attachmentQuotaBytes: 1024 * 1024 * 1024,
  oldestAt: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(),
};

const preview = (messages: number): RoomPrunePreview => ({
  before: "2026-11-05T00:00:00.000Z",
  messages,
  attachments: 3,
  attachmentBytes: 5 * 1024 * 1024,
  textBytes: 1024,
  skipped: 2,
});

function fakeLocal(overrides: Partial<LocalAgentsState> = {}) {
  return {
    enabled: true,
    canManage: true,
    ownerAccess: true,
    roomStorage: vi.fn(async () => storage),
    setRoomRetention: vi.fn(
      async (_roomId: string, retention: RoomStorage["retention"] | null) => ({
        ...storage,
        retention: retention ?? storage.defaultRetention,
        custom: Boolean(retention),
      }),
    ),
    roomPrunePreview: vi.fn(async () => preview(120)),
    pruneRoom: vi.fn(async () => ({ ...preview(120), freedBytes: 6 * 1024 * 1024 })),
    dataUsage: vi.fn(async (): Promise<DataUsage> => ({
      dir: "/Users/me/hive/data",
      database: { bytes: 129 * 1024 * 1024, freeBytes: 12 * 1024 * 1024 },
      attachments: { bytes: 975 * 1024 * 1024, files: 2983 },
      logs: { bytes: 51 * 1024 * 1024 },
      other: { bytes: 4 * 1024 * 1024 },
      total: 1159 * 1024 * 1024,
      rooms: [
        { id: "build", name: "build", messages: 4823, attachmentBytes: 683 * 1024 * 1024 },
        { id: "zai", name: "zai", messages: 863, attachmentBytes: 159 * 1024 * 1024 },
      ],
    })),
    ...overrides,
  } as unknown as LocalAgentsState;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("房间设置里的「消息保留」", () => {
  it("显示占用；附件快满了提醒；绑了群的永久保留不显示范围", async () => {
    render(<RoomStorageSection local={fakeLocal()} roomId="zai" username="rd" />);
    await waitFor(() =>
      expect(screen.getByText(/863 条消息（约 2\.0 MB），附件 900\.0 MB \/ 1\.0 GB/)).toBeTruthy(),
    );
    expect(screen.getByText(/附件快满了/)).toBeTruthy();
    // 永久保留时「只删群里同步来的」没意义，不显示
    expect(screen.queryByRole("combobox", { name: "删哪些消息" })).toBeNull();
  });

  it("改短了先说会删多少，确认后才保存；取消就不改", async () => {
    const user = userEvent.setup();
    const local = fakeLocal();
    render(<RoomStorageSection local={local} roomId="zai" username="rd" />);
    const select = await screen.findByRole("combobox", { name: "消息保留" });
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: /保留 30 天/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("改成保留 30 天？");
    expect(dialog.textContent).toContain("现在就会删掉 120 条消息、3 个附件（约 5.0 MB）");
    expect(dialog.textContent).toContain("附件跟着删，产物里也就没有了。");
    expect(local.roomPrunePreview).toHaveBeenCalledWith("zai", { days: 30, scope: "all" });
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(local.setRoomRetention).not.toHaveBeenCalled();

    await user.click(select);
    await user.click(await screen.findByRole("option", { name: /保留 30 天/ }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "删除并保存" }),
    );
    await waitFor(() =>
      expect(local.setRoomRetention).toHaveBeenCalledWith("zai", { days: 30, scope: "all" }),
    );
    // 改成有期限以后显示「删哪些」
    expect(await screen.findByRole("combobox", { name: "删哪些消息" })).toBeTruthy();
  });

  it("没有要删的就直接保存，不弹确认", async () => {
    const user = userEvent.setup();
    const local = fakeLocal({
      roomPrunePreview: vi.fn(async () => preview(0)),
    } as Partial<LocalAgentsState>);
    render(<RoomStorageSection local={local} roomId="zai" username="rd" />);
    await user.click(await screen.findByRole("combobox", { name: "消息保留" }));
    await user.click(await screen.findByRole("option", { name: /保留 180 天/ }));
    await waitFor(() =>
      expect(local.setRoomRetention).toHaveBeenCalledWith("zai", { days: 180, scope: "all" }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("手动删：预览会删多少，删完说腾出多少、焦点回到按钮；Esc 收起", async () => {
    const user = userEvent.setup();
    const local = fakeLocal();
    render(<RoomStorageSection local={local} roomId="zai" username="rd" />);
    const trigger = await screen.findByRole("button", { name: "删除旧消息…" });
    await user.click(trigger);
    const panel = screen.getByRole("group", { name: "删除多久以前的消息" });
    await waitFor(() =>
      expect(panel.textContent).toContain(
        "会删掉 120 条消息、3 个附件（约 5.0 MB），删了找不回来。附件跟着删，产物里也就没有了。",
      ),
    );
    expect(panel.textContent).toContain("另有 2 条还用得着，先留着。");
    expect(local.roomPrunePreview).toHaveBeenLastCalledWith("zai", { days: 30, scope: "all" });

    // 填错了：不预览、不能删
    const days = within(panel).getByRole("spinbutton");
    await user.clear(days);
    await user.type(days, "0");
    expect(panel.textContent).toContain("填 1 到 3650 之间的天数");
    expect(
      (within(panel).getByRole("button", { name: "删除" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.clear(days);
    await user.type(days, "7");
    await waitFor(() =>
      expect(local.roomPrunePreview).toHaveBeenLastCalledWith("zai", { days: 7, scope: "all" }),
    );

    await user.click(await within(panel).findByRole("button", { name: "删除 120 条" }));
    await waitFor(() =>
      expect(local.pruneRoom).toHaveBeenCalledWith("zai", {
        username: "rd",
        days: 7,
        scope: "all",
        before: "2026-11-05T00:00:00.000Z",
      }),
    );
    expect(await screen.findByText("删掉了 120 条消息，腾出 6.0 MB。")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "删除多久以前的消息" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // 再打开，按 Esc 收起
    await user.click(trigger);
    within(screen.getByRole("group", { name: "删除多久以前的消息" }))
      .getByRole("spinbutton")
      .focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "删除多久以前的消息" })).toBeNull();
  });

  it("默认只留 30 天；升级前就有的房间写着哪天开始清理", async () => {
    const user = userEvent.setup();
    const startsAt = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
    const local = fakeLocal({
      roomStorage: vi.fn(async () => ({
        ...storage,
        retention: { days: 30, scope: "all" } as const,
        custom: false,
        startsAt,
      })),
    } as Partial<LocalAgentsState>);
    render(<RoomStorageSection local={local} roomId="zai" username="rd" />);
    expect(await screen.findByText(/^(\d+年)?\d+月\d+日开始清理，之前一条不删。$/)).toBeTruthy();
    // 绑了群的房间默认也是全部消息，可以改成只删群里同步来的
    expect(screen.getByRole("combobox", { name: "删哪些消息" }).textContent).toContain("全部消息");
    await user.click(screen.getByRole("combobox", { name: "消息保留" }));
    expect((await screen.findByRole("option", { name: /保留 30 天/ })).textContent).toContain(
      "默认",
    );
    expect(screen.getByRole("option", { name: /永久保留/ }).textContent).not.toContain("默认");
  });

  it("不是房主（只读设备）：控件都不能用", async () => {
    render(
      <RoomStorageSection
        local={fakeLocal({ canManage: false, ownerAccess: false })}
        roomId="zai"
        username="rd"
      />,
    );
    const trigger = await screen.findByRole("button", { name: "删除旧消息…" });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("自动删暂停、本机 Agent 关着", () => {
  it("存的设置无法识别、房间里还没发出清理提示：写明暂不清理", async () => {
    const held = (hold: RoomStorage["hold"]) =>
      fakeLocal({
        roomStorage: vi.fn(async () => ({ ...storage, hold })),
      } as Partial<LocalAgentsState>);
    render(<RoomStorageSection local={held("unrecognized")} roomId="zai" username="rd" />);
    expect(await screen.findByText(/存的设置无法识别（可能是新版本改的），暂不清理/)).toBeTruthy();
    cleanup();
    render(<RoomStorageSection local={held("notice")} roomId="zai" username="rd" />);
    expect(await screen.findByText("房间里还没发出清理提示，暂不清理。")).toBeTruthy();
  });

  it("本机 Agent 关着（--no-local-agents）但确认过是房主：消息保留和数据占用照样能用", async () => {
    const user = userEvent.setup();
    const local = fakeLocal({ enabled: false, canManage: false, ownerAccess: true });
    render(<RoomStorageSection local={local} roomId="zai" username="rd" />);
    const select = await screen.findByRole("combobox", { name: "消息保留" });
    expect((select as HTMLButtonElement).disabled).toBe(false);
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: /保留 180 天/ }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "删除并保存" }),
    );
    await waitFor(() =>
      expect(local.setRoomRetention).toHaveBeenCalledWith("zai", { days: 180, scope: "all" }),
    );
    cleanup();
    render(<DataUsageSettingsGroup local={local} />);
    expect(await screen.findByText(/都存在 \/Users\/me\/hive\/data/)).toBeTruthy();
  });
});

describe("设置里的数据占用", () => {
  const usage = (compact?: NonNullable<DataUsage["database"]["compact"]>): DataUsage => ({
    dir: "/Users/me/hive/data",
    database: { bytes: 2 * 1024 ** 3, freeBytes: 0, ...(compact ? { compact } : {}) },
    attachments: { bytes: 0, files: 0 },
    logs: { bytes: 0 },
    other: { bytes: 0 },
    total: 2 * 1024 ** 3,
    rooms: [],
  });

  it("老库没自动整理：说明要停几秒、要多少空间，确认后整理；整理完按钮收起", async () => {
    const user = userEvent.setup();
    const compactDatabase = vi.fn(async () => usage());
    const local = fakeLocal({
      dataUsage: vi.fn(async () =>
        usage({ seconds: 41, requiredBytes: 5 * 1024 ** 3, availableBytes: 80 * 1024 ** 3 }),
      ),
      compactDatabase,
    } as Partial<LocalAgentsState>);
    render(<DataUsageSettingsGroup local={local} />);
    expect(await screen.findByText(/整理时 Hive 暂停约 41 秒，要 5\.0 GB 空余空间/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "整理数据库" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("整理时 Hive 会暂停约 41 秒");
    await user.click(within(dialog).getByRole("button", { name: "整理" }));
    await waitFor(() => expect(compactDatabase).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "整理数据库" })).toBeNull());
  });

  it("磁盘不够不让点；上次整理失败、做到一半被关掉的写出原因", async () => {
    const local = (compact: NonNullable<DataUsage["database"]["compact"]>) =>
      fakeLocal({ dataUsage: vi.fn(async () => usage(compact)) } as Partial<LocalAgentsState>);
    render(
      <DataUsageSettingsGroup
        local={local({
          seconds: 41,
          requiredBytes: 5 * 1024 ** 3,
          availableBytes: 1024 ** 3,
          error: { at: new Date().toISOString(), message: "database or disk is full" },
        })}
      />,
    );
    expect(await screen.findByText(/整理要 5\.0 GB 空余空间，现在只有 1\.0 GB/)).toBeTruthy();
    expect(screen.getByText("上次整理没成功：database or disk is full")).toBeTruthy();
    expect((screen.getByRole("button", { name: "整理数据库" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    cleanup();
    render(
      <DataUsageSettingsGroup
        local={local({
          seconds: 41,
          requiredBytes: 5 * 1024 ** 3,
          error: { at: new Date().toISOString(), message: "", interrupted: true },
        })}
      />,
    );
    expect(await screen.findByText("上次整理到一半 Hive 被关掉了，不会再自动整理。")).toBeTruthy();
  });

  it("数据库、附件、日志、其他各多大，占地方多的房间", async () => {
    render(<DataUsageSettingsGroup local={fakeLocal()} />);
    expect(await screen.findByText(/都存在 \/Users\/me\/hive\/data，共 1\.1 GB/)).toBeTruthy();
    expect(screen.getByText("129.0 MB")).toBeTruthy();
    expect(screen.getByText(/其中 12\.0 MB 是删掉后空出来的/)).toBeTruthy();
    expect(screen.getByText("975.0 MB")).toBeTruthy();
    expect(screen.getByText("2983 个文件".replace("2983", (2983).toLocaleString()))).toBeTruthy();
    expect(
      screen.getByText(/4,823 条消息，附件 683\.0 MB|4823 条消息，附件 683\.0 MB/),
    ).toBeTruthy();
  });
});

describe("回到缓存过的房间", () => {
  const message = (seq: number): ChatMessage =>
    ({ id: `m${seq}`, seq, roomId: "zai", content: String(seq) }) as ChatMessage;

  it("快照那一段里没有的（离开时被删了）不留着，更早的照旧", () => {
    const cached = [1, 2, 5, 6, 7].map(message);
    const snapshot = [5, 7, 8].map(message);
    expect(withoutRemoved(cached, snapshot).map((item) => item.seq)).toEqual([1, 2, 5, 7]);
    expect(withoutRemoved(cached, [])).toEqual(cached);
  });
});
