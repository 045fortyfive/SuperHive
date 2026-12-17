// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestServer, RemoteMention, RemoteMentionEvent } from "@superhive/protocol";
import {
  RemoteMentionToasts,
  RemoteMentionsSettingsGroup,
  listedRemoteEntry,
  remoteMentionEntry,
  remoteMentionMenuItems,
  useRemoteMentionAlerts,
  type RemoteMentionToast,
} from "./remote-mentions";
import {
  emitRemoteRoomsEvent,
  isRemoteRoomsEvent,
  onRemoteRoomsEvent,
  remoteRoomsEventsHeard,
  resetRemoteRoomsEvents,
} from "./remote-rooms-events";
import {
  buildRemoteGroups,
  remoteGuestRooms,
  type RemoteServerGroup,
} from "./remote-servers-model";
import type { RemoteShown } from "./remote-servers-list";
import type { GuestRoomsApi } from "./guest-rooms-api";
import type { LocalAgentsState } from "./local-agents";
import type { MessageNotificationMode } from "./app-storage";

const notify = vi.hoisted(() => ({
  tone: vi.fn(),
  show: vi.fn<(title: string, body: string, onClick?: () => void) => boolean>(() => true),
}));
vi.mock("./browser-notify", () => ({
  playNotificationTone: notify.tone,
  showBrowserNotification: notify.show,
}));
const looking = vi.hoisted(() => ({ value: false }));
vi.mock("./system-notify", () => ({ pageLooking: () => looking.value }));

const KEY = "6c67d0d5187e";
const ORIGIN = "http://10.0.0.2:8787";

const hive: GuestServer[] = [
  {
    origin: ORIGIN,
    key: KEY,
    host: "10.0.0.2:8787",
    name: "小明的 Hive",
    rooms: [
      { id: "design", name: "设计评审", unread: true },
      { id: "weekly", name: "周会", unread: false },
    ],
    status: "ok",
    addedAt: "2026-12-01T00:00:00Z",
    mentions: 1,
    pushMentions: true,
  },
];

let counter = 0;
function mention(roomId = "design", extra: Partial<RemoteMention> = {}): RemoteMention {
  counter += 1;
  return {
    key: KEY,
    roomId,
    messageId: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    seq: counter,
    senderName: "小明",
    preview: "@alice 这版稿子你看一下",
    createdAt: new Date(Date.UTC(2026, 11, 15, 8, counter % 60)).toISOString(),
    ...extra,
  };
}

function mentionEvent(
  item = mention(),
  extra: Partial<RemoteMentionEvent> = {},
): RemoteMentionEvent {
  return {
    type: "remote.mention",
    mention: item,
    hiveName: "小明的 Hive",
    roomName: "设计评审",
    ...extra,
  };
}

type Remote = {
  hive: GuestServer[] | undefined;
  groups: RemoteServerGroup[];
  shown: RemoteShown | undefined;
};

type Preferences = { messageNotifications: MessageNotificationMode; notificationSound: boolean };

function setup({
  preferences = { messageNotifications: "mentions", notificationSound: true } as Preferences,
  remote = { hive, groups: buildRemoteGroups([], [], hive), shown: undefined } as Remote,
} = {}) {
  const onOpen = vi.fn();
  const preferencesRef = { current: { ...preferences } };
  const hook = renderHook(
    (props: { remote: Remote }) =>
      useRemoteMentionAlerts({ remote: props.remote, preferencesRef, onOpen }),
    { initialProps: { remote } },
  );
  return { ...hook, onOpen, preferencesRef };
}

beforeEach(() => {
  notify.tone.mockClear();
  notify.show.mockClear();
  looking.value = false;
  window.location.hash = "";
});
afterEach(() => {
  cleanup();
  resetRemoteRoomsEvents();
});

describe("remote-rooms-events", () => {
  it("只认这两种；转之前按格式核一遍，不对的不转", () => {
    expect(isRemoteRoomsEvent({ type: "remote.mention" })).toBe(true);
    expect(isRemoteRoomsEvent({ type: "guest-rooms.changed" })).toBe(true);
    expect(isRemoteRoomsEvent({ type: "mention" })).toBe(false);
    const got: string[] = [];
    const off = onRemoteRoomsEvent((event) => got.push(event.type));
    emitRemoteRoomsEvent({
      ...mentionEvent(),
      mention: { ...mention(), messageId: "not-a-uuid" },
    });
    expect(got).toEqual([]);
    expect(remoteRoomsEventsHeard()).toBe(false);
    emitRemoteRoomsEvent(mentionEvent());
    emitRemoteRoomsEvent({ type: "guest-rooms.changed", server: hive[0]! });
    expect(got).toEqual(["remote.mention", "guest-rooms.changed"]);
    expect(remoteRoomsEventsHeard()).toBe(true);
    off();
    emitRemoteRoomsEvent(mentionEvent());
    expect(got).toHaveLength(2);
  });
});

describe("useRemoteMentionAlerts", () => {
  it("收到一条：右下角提示写明哪台 Hive；按设置响一声；页面不在前台时弹系统通知，点了打开那一条", () => {
    const { result, onOpen } = setup();
    const item = mention();
    act(() => emitRemoteRoomsEvent(mentionEvent(item)));
    expect(result.current.toasts).toEqual([
      {
        id: `${KEY}/${item.messageId}`,
        mention: item,
        hiveName: "小明的 Hive",
        roomName: "设计评审",
      },
    ]);
    expect(notify.tone).toHaveBeenCalledTimes(1);
    expect(notify.show).toHaveBeenCalledWith(
      "小明 在 小明的 Hive · # 设计评审 提到了你",
      "@alice 这版稿子你看一下",
      expect.any(Function),
    );
    const click = notify.show.mock.calls[0]![2] as () => void;
    const focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    act(() => click());
    expect(focus).toHaveBeenCalled();
    focus.mockRestore();
    expect(onOpen).toHaveBeenCalledWith(item);
    expect(result.current.toasts).toEqual([]);
  });

  it("页面在前台：只有提示和提示音，不弹系统通知；没起名字的 Hive 用地址", () => {
    looking.value = true;
    const { result } = setup();
    act(() => emitRemoteRoomsEvent(mentionEvent(mention(), { hiveName: undefined })));
    expect(result.current.toasts[0]!.hiveName).toBe("小明的 Hive");
    expect(notify.tone).toHaveBeenCalledTimes(1);
    expect(notify.show).not.toHaveBeenCalled();
    const unnamed = [{ ...hive[0]!, name: undefined }] as GuestServer[];
    const other = setup({
      remote: { hive: unnamed, groups: buildRemoteGroups([], [], unnamed), shown: undefined },
    });
    act(() => emitRemoteRoomsEvent(mentionEvent(mention(), { hiveName: undefined })));
    expect(other.result.current.toasts[0]!.hiveName).toBe("10.0.0.2:8787");
  });

  it("没起过名字的 Hive（默认叫 SuperHive）：提示里写地址，和设置那一组一样", () => {
    const unnamed = [{ ...hive[0]!, name: "SuperHive" }];
    const { result } = setup({
      remote: { hive: unnamed, groups: buildRemoteGroups([], [], unnamed), shown: undefined },
    });
    act(() => emitRemoteRoomsEvent(mentionEvent(mention(), { hiveName: "SuperHive" })));
    expect(result.current.toasts[0]!.hiveName).toBe("10.0.0.2:8787");
  });

  it("消息通知关了：只留提示，不响、不弹；提示音关了：不响", () => {
    const { result } = setup({
      preferences: { messageNotifications: "off", notificationSound: true },
    });
    act(() => emitRemoteRoomsEvent(mentionEvent()));
    expect(result.current.toasts).toHaveLength(1);
    expect(notify.tone).not.toHaveBeenCalled();
    expect(notify.show).not.toHaveBeenCalled();
    cleanup();
    resetRemoteRoomsEvents();
    setup({ preferences: { messageNotifications: "mentions", notificationSound: false } });
    act(() => emitRemoteRoomsEvent(mentionEvent()));
    expect(notify.tone).not.toHaveBeenCalled();
    expect(notify.show).toHaveBeenCalledTimes(1);
  });

  it("正看着那个房间（块 E 的 #@编号/房间，或桌面端放在右边的对方页面）：什么都不弹", () => {
    window.location.hash = `#@${KEY}/design`;
    const { result } = setup();
    act(() => emitRemoteRoomsEvent(mentionEvent()));
    expect(result.current.toasts).toEqual([]);
    expect(notify.tone).not.toHaveBeenCalled();
    expect(notify.show).not.toHaveBeenCalled();
    window.location.hash = "";
    cleanup();
    resetRemoteRoomsEvents();
    const shown = setup({
      remote: {
        hive,
        groups: buildRemoteGroups([], [], hive),
        shown: { origin: ORIGIN, roomId: "design" },
      },
    });
    act(() => emitRemoteRoomsEvent(mentionEvent()));
    expect(shown.result.current.toasts).toEqual([]);
    // 同一台的别的房间照常
    act(() => emitRemoteRoomsEvent(mentionEvent(mention("weekly"), { roomName: "周会" })));
    expect(shown.result.current.toasts).toHaveLength(1);
  });

  it("客户端开着对方的页面、或右键关了这台的系统通知：不再弹系统通知（对方页面自己让客户端弹）", () => {
    const desktop = [
      {
        origin: ORIGIN,
        host: "10.0.0.2:8787",
        url: `${ORIGIN}/#design`,
        lastOpenedAt: "2026-12-04T09:00:00Z",
        open: true,
        rooms: [
          {
            id: "design",
            name: "设计评审",
            unread: true,
            mention: false,
            attention: 0,
            running: 0,
            current: false,
          },
        ],
      },
    ];
    setup({ remote: { hive, groups: buildRemoteGroups(desktop, [], hive), shown: undefined } });
    act(() => emitRemoteRoomsEvent(mentionEvent()));
    expect(notify.show).not.toHaveBeenCalled();
    cleanup();
    resetRemoteRoomsEvents();
    const muted = [{ ...desktop[0]!, open: false, notify: false }];
    setup({ remote: { hive, groups: buildRemoteGroups(muted, [], hive), shown: undefined } });
    act(() => emitRemoteRoomsEvent(mentionEvent()));
    expect(notify.show).not.toHaveBeenCalled();
    expect(notify.tone).toHaveBeenCalledTimes(2);
  });

  it("那个房间在哪儿看过了、打开了那个房间、忘掉了那台：提示收起", () => {
    const { result, rerender } = setup();
    act(() => {
      emitRemoteRoomsEvent(mentionEvent(mention("design")));
      emitRemoteRoomsEvent(mentionEvent(mention("weekly"), { roomName: "周会" }));
    });
    expect(result.current.toasts).toHaveLength(2);
    // 周会本来就没有未读（@ 刚到、本机 Hive 还没推新的未读）：不收
    const read: GuestServer[] = [
      {
        ...hive[0]!,
        rooms: [
          { id: "design", name: "设计评审", unread: false },
          { id: "weekly", name: "周会", unread: false },
        ],
      },
    ];
    rerender({ remote: { hive: read, groups: [], shown: undefined } });
    expect(result.current.toasts.map((toast) => toast.mention.roomId)).toEqual(["weekly"]);
    act(() => {
      window.location.hash = `#@${KEY}/weekly`;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(result.current.toasts).toEqual([]);
    window.location.hash = "";
    act(() => emitRemoteRoomsEvent(mentionEvent(mention("design"))));
    rerender({ remote: { hive: [], groups: [], shown: undefined } });
    expect(result.current.toasts).toEqual([]);
    // 刚加进来、列表里还没有的那台：列表再变也不当忘掉
    act(() => emitRemoteRoomsEvent(mentionEvent(mention("design", { key: "abcdef012345" }))));
    rerender({ remote: { hive: [], groups: [], shown: undefined } });
    expect(result.current.toasts).toHaveLength(1);
  });

  it("本机 Hive 还不知道那个房间（写的是「# 房间ID」）：标题里不会出现两个 #", () => {
    const { result } = setup();
    act(() => emitRemoteRoomsEvent(mentionEvent(mention("fresh"), { roomName: "# fresh" })));
    expect(result.current.toasts[0]!.roomName).toBe("fresh");
    expect(notify.show.mock.calls[0]![0]).toBe("小明 在 小明的 Hive · # fresh 提到了你");
  });

  it("最多留 20 条，同一条只留一条", () => {
    const { result } = setup();
    const repeated = mention();
    act(() => {
      emitRemoteRoomsEvent(mentionEvent(repeated));
      emitRemoteRoomsEvent(mentionEvent(repeated));
      for (let index = 0; index < 25; index++) emitRemoteRoomsEvent(mentionEvent(mention()));
    });
    expect(result.current.toasts).toHaveLength(20);
    expect(result.current.toasts.some((toast) => toast.mention === repeated)).toBe(false);
  });
});

describe("RemoteMentionToasts", () => {
  const toast = (roomName: string, preview = "@alice 看一下"): RemoteMentionToast => {
    const item = mention("design", { preview });
    return { id: `${KEY}/${item.messageId}`, mention: item, hiveName: "小明的 Hive", roomName };
  };

  it("一条：整条点了打开，× 关掉；标题写谁、哪台 Hive、哪个房间", () => {
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
    const one = toast("设计评审");
    render(
      <RemoteMentionToasts
        toasts={[one]}
        onOpen={onOpen}
        onDismiss={onDismiss}
        onDismissAll={vi.fn()}
      />,
    );
    const region = screen.getByRole("region", { name: "别人的房间里 @ 你的" });
    expect(region.textContent).toContain("小明 在 小明的 Hive · # 设计评审 提到了你");
    expect(region.textContent).toContain("@alice 看一下");
    expect(screen.queryByRole("button", { name: "全部关闭" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /提到了你/ }));
    expect(onOpen).toHaveBeenCalledWith(one);
    fireEvent.click(screen.getByRole("button", { name: "关闭提醒" }));
    expect(onDismiss).toHaveBeenCalledWith(one.id);
  });

  it("多于三条：摆最新的三条，其余折成「还有 n 条」，能全部关闭；没有时整块不出", () => {
    const onDismissAll = vi.fn();
    const list = ["一", "二", "三", "四", "五"].map((name) => toast(name));
    const { container, rerender } = render(
      <RemoteMentionToasts
        toasts={list}
        onOpen={vi.fn()}
        onDismiss={vi.fn()}
        onDismissAll={onDismissAll}
      />,
    );
    expect(container.querySelectorAll(".attention-toast.mention")).toHaveLength(3);
    expect(container.textContent).toContain("还有 2 条");
    expect(container.textContent).not.toContain("# 一 提到了你");
    expect(container.textContent).toContain("# 五 提到了你");
    fireEvent.click(screen.getByRole("button", { name: "全部关闭" }));
    expect(onDismissAll).toHaveBeenCalled();
    rerender(
      <RemoteMentionToasts
        toasts={[]}
        onOpen={vi.fn()}
        onDismiss={vi.fn()}
        onDismissAll={onDismissAll}
      />,
    );
    expect(container.innerHTML).toBe("");
  });
});

describe("remoteMentionMenuItems：侧栏右键「@ 我时推到飞书私聊」", () => {
  const entry = remoteGuestRooms(buildRemoteGroups([], [], hive))[0]!;

  it("本机 Hive 记着这台：一项开关，写着现在开没开，点了翻过来", async () => {
    const setPushMentions = vi.fn(async () => undefined);
    const [item] = remoteMentionMenuItems(entry, { hive, setPushMentions }, vi.fn());
    expect(item).toMatchObject({ label: "@ 我时推到飞书私聊", hint: "现在：开" });
    (item as { onSelect: () => void }).onSelect();
    expect(setPushMentions).toHaveBeenCalledWith(KEY, false);
    const off = [{ ...hive[0]!, pushMentions: false }];
    const [again] = remoteMentionMenuItems(entry, { hive: off, setPushMentions }, vi.fn());
    expect(again).toMatchObject({ hint: "现在：关" });
    (again as { onSelect: () => void }).onSelect();
    expect(setPushMentions).toHaveBeenLastCalledWith(KEY, true);
  });

  it("没改成：把原因交给 onError", async () => {
    const onError = vi.fn();
    const [item] = remoteMentionMenuItems(
      entry,
      {
        hive,
        setPushMentions: vi.fn(async () => Promise.reject(new Error("本机 Hive 不认这台了"))),
      },
      onError,
    );
    (item as { onSelect: () => void }).onSelect();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("本机 Hive 不认这台了"));
  });

  it("本机 Hive 没记这台、太旧没编号、身份到期、不能改：没有这一项", () => {
    const setPushMentions = vi.fn();
    expect(remoteMentionMenuItems(entry, { hive: [], setPushMentions }, vi.fn())).toEqual([]);
    expect(
      remoteMentionMenuItems(entry, { hive: [{ ...hive[0]!, key: "" }], setPushMentions }, vi.fn()),
    ).toEqual([]);
    expect(
      remoteMentionMenuItems(
        entry,
        { hive: [{ ...hive[0]!, status: "ended" }], setPushMentions },
        vi.fn(),
      ),
    ).toEqual([]);
    expect(remoteMentionMenuItems(entry, { hive, setPushMentions: undefined }, vi.fn())).toEqual(
      [],
    );
  });
});

describe("remoteMentionEntry", () => {
  it("侧栏里有那一行就用它；还没列上的房间按本机 Hive 记着的那台补一行；不认识的台没有", () => {
    const guest = remoteGuestRooms(buildRemoteGroups([], [], hive));
    expect(remoteMentionEntry({ hive, guest }, KEY, "weekly")).toBe(guest[1]);
    expect(remoteMentionEntry({ hive, guest }, KEY, "fresh")).toMatchObject({
      origin: ORIGIN,
      via: "hive",
      room: { id: "fresh", name: "fresh" },
    });
    expect(remoteMentionEntry({ hive, guest }, "0123456789ab", "design")).toBeUndefined();
  });
});

describe("listedRemoteEntry", () => {
  it("只写房间的 #@编号/房间：侧栏里列着才有，不替没列上的补一行；不认识的台没有", () => {
    const guest = remoteGuestRooms(buildRemoteGroups([], [], hive));
    expect(listedRemoteEntry({ hive, guest }, KEY, "weekly")).toBe(guest[1]);
    expect(listedRemoteEntry({ hive, guest }, KEY, "fresh")).toBeUndefined();
    expect(listedRemoteEntry({ hive, guest }, "0123456789ab", "design")).toBeUndefined();
    expect(listedRemoteEntry({ hive: undefined, guest }, KEY, "weekly")).toBeUndefined();
  });
});

describe("RemoteMentionsSettingsGroup：设置 →「通知」里「别人的服务器」", () => {
  function api(list: GuestServer[]) {
    return {
      list: vi.fn(async () => list),
      inspect: vi.fn(),
      join: vi.fn(),
      remember: vi.fn(),
      open: vi.fn(),
      forget: vi.fn(),
      mentions: vi.fn(async () => []),
      setPushMentions: vi.fn(async (key: string, enabled: boolean) => ({
        ...list.find((server) => server.key === key)!,
        pushMentions: enabled,
      })),
    } satisfies Record<keyof GuestRoomsApi, unknown>;
  }
  const local = (guestRooms: ReturnType<typeof api>, ownerAccess = true) =>
    ({ ownerAccess, guestRooms }) as unknown as Pick<
      LocalAgentsState,
      "ownerAccess" | "guestRooms"
    >;
  afterEach(() => vi.unstubAllGlobals());

  it("每台一个开关，点了改本机 Hive 记的；连着飞书时能点", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ connections: [{ channel: "feishu" }] }))),
    );
    const guestRooms = api(hive);
    render(
      <RemoteMentionsSettingsGroup
        local={local(guestRooms)}
        im={{ base: "", authToken: "owner-token" }}
      />,
    );
    const toggle = await screen.findByRole("switch", { name: /小明的 Hive：@ 我时推到飞书私聊/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("group", { name: "别人的服务器" })).toBeTruthy();
    await act(async () => fireEvent.click(toggle));
    expect(guestRooms.setPushMentions).toHaveBeenCalledWith(KEY, false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect((toggle as HTMLButtonElement).disabled).toBe(false);
  });

  it("没连飞书、飞书连接都暂停了（本机 Hive 不往暂停的推）：开关灰着，写「连上飞书以后才会推」", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              connections: [
                { channel: "feishu", status: "paused" },
                { channel: "wechat", status: "connected" },
              ],
            }),
          ),
      ),
    );
    render(
      <RemoteMentionsSettingsGroup local={local(api(hive))} im={{ base: "", authToken: "t" }} />,
    );
    await vi.waitFor(() => expect(screen.getByText("连上飞书以后才会推。")).toBeTruthy());
    expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
  });

  it("没改成：开关翻回去，写原因", async () => {
    const guestRooms = api(hive);
    guestRooms.setPushMentions.mockRejectedValueOnce(new Error("本机 Hive 不认这台了"));
    render(<RemoteMentionsSettingsGroup local={local(guestRooms)} />);
    const toggle = await screen.findByRole("switch");
    await act(async () => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("本机 Hive 不认这台了");
  });

  it("本机 Hive 没记别人的服务器、不是房主：整组不出", async () => {
    const empty = api([]);
    const { container } = render(<RemoteMentionsSettingsGroup local={local(empty)} />);
    await act(async () => undefined);
    expect(container.innerHTML).toBe("");
    cleanup();
    const guest = api(hive);
    const other = render(<RemoteMentionsSettingsGroup local={local(guest, false)} />);
    await act(async () => undefined);
    expect(guest.list).not.toHaveBeenCalled();
    expect(other.container.innerHTML).toBe("");
  });
});
