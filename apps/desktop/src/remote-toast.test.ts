import { describe, expect, it } from "vitest";
import {
  REMOTE_UA_TOKEN,
  RemoteToaster,
  TOAST_BODY_MAX,
  TOAST_KEEP_PER_ORIGIN,
  TOAST_PER_MINUTE,
  TOAST_PER_ORIGIN,
  TOAST_TITLE_MAX,
  TOAST_WINDOW_MS,
  cleanToastText,
  parseToast,
  viewingRemoteRoom,
  parseToastClose,
  type RemoteToast,
  type RemoteToastTarget,
} from "./remote-toast.js";
import { ROOMS_PREFIX, parseRoomsMessage } from "./remote-rooms.js";

const ORIGIN = "http://10.253.210.185:8787";
const OTHER = "http://10.0.0.9:8787";

const toast = (patch: Partial<RemoteToast> = {}): RemoteToast => ({
  roomId: "superhive",
  title: "rd-mini-claude 在 # superhive 提到了你",
  body: "看一下这个",
  tag: "mention-superhive",
  waiting: false,
  ...patch,
});

/** 一个假的 toaster：记下弹了什么、收了什么、点了打开哪个房间 */
function harness(
  options: {
    servers?: Record<string, { name?: string; roomIds: string[]; notify?: boolean }>;
    viewing?: (origin: string, roomId: string) => boolean;
    supported?: boolean;
  } = {},
) {
  const servers = options.servers ?? {
    [ORIGIN]: { name: "小明的 Hive", roomIds: ["superhive", "general"] },
    [OTHER]: { roomIds: ["general"] },
  };
  let now = 1_000_000;
  const shown: Array<{
    title: string;
    body: string;
    waiting: boolean;
    closed: boolean;
    click: () => void;
  }> = [];
  const opened: Array<[string, string] | [string, string, RemoteToastTarget]> = [];
  const toaster = new RemoteToaster({
    server: (origin) => {
      const server = servers[origin];
      return server
        ? {
            ...(server.name ? { name: server.name } : {}),
            host: new URL(origin).host,
            roomIds: server.roomIds,
            notify: server.notify !== false,
          }
        : undefined;
    },
    viewing: options.viewing ?? (() => false),
    show: (input, onClick) => {
      if (options.supported === false) return undefined;
      const entry = { ...input, closed: false, click: onClick };
      shown.push(entry);
      return {
        close: () => {
          entry.closed = true;
        },
      };
    },
    open: (origin, roomId, target) =>
      opened.push(target ? [origin, roomId, target] : [origin, roomId]),
    now: () => now,
  });
  return {
    toaster,
    shown,
    opened,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("toast 的解析", () => {
  const line = (payload: unknown) => `${ROOMS_PREFIX} ${JSON.stringify(payload)}`;
  const fromRemote = (
    message: string,
    patch: Partial<Parameters<typeof parseRoomsMessage>[0]> = {},
  ) => parseRoomsMessage({ origin: ORIGIN, level: "debug", mainFrame: true, message, ...patch });

  it("对方窗口主框架打的一行：收下房间、标题、正文、tag、是不是在等人", () => {
    expect(
      fromRemote(
        line({
          kind: "toast",
          roomId: "superhive",
          title: "rd 在 # superhive 提到了你",
          body: "第一行\n第二行",
          tag: "mention-superhive",
          waiting: true,
          extra: "忽略",
        }),
      ),
    ).toEqual({
      kind: "toast",
      roomId: "superhive",
      title: "rd 在 # superhive 提到了你",
      body: "第一行 第二行",
      tag: "mention-superhive",
      waiting: true,
    });
    expect(fromRemote(line({ kind: "toast-close", roomId: "superhive", tag: "a:b" }))).toEqual({
      kind: "toast-close",
      roomId: "superhive",
      tag: "a:b",
    });
  });

  it("来源不对的不要：不是远程窗口、不是主框架、不是 debug 级别", () => {
    const message = line({ kind: "toast", roomId: "superhive", title: "x", tag: "t" });
    expect(fromRemote(message, { origin: undefined })).toBeUndefined();
    expect(fromRemote(message, { mainFrame: false })).toBeUndefined();
    expect(fromRemote(message, { level: "info" })).toBeUndefined();
    expect(fromRemote(message)).toMatchObject({ kind: "toast", body: "", waiting: false });
  });

  it("字段不对的整条不要", () => {
    const base = { roomId: "superhive", title: "标题", tag: "t" };
    expect(parseToast({ ...base, roomId: "../x" })).toBeUndefined();
    expect(parseToast({ ...base, tag: "有空格 的" })).toBeUndefined();
    expect(parseToast({ ...base, tag: "x".repeat(129) })).toBeUndefined();
    expect(parseToast({ ...base, title: "  \u200b " })).toBeUndefined();
    expect(parseToast({ ...base, title: 1 })).toBeUndefined();
    expect(parseToast({ ...base, body: {} })).toBeUndefined();
    expect(parseToast({ ...base, waiting: "yes" })).toBeUndefined();
    expect(parseToastClose({ roomId: "superhive" })).toBeUndefined();
  });

  it("标题、正文按字数截，去掉控制字符和零宽字符，不切开 emoji", () => {
    const parsed = parseToast({
      roomId: "superhive",
      title: `\u202e${"标".repeat(300)}`,
      body: `${"👍".repeat(500)}`,
      tag: "t",
    })!;
    expect(Array.from(parsed.title)).toHaveLength(TOAST_TITLE_MAX);
    expect(parsed.title.endsWith("…")).toBe(true);
    expect(parsed.title.includes("\u202e")).toBe(false);
    expect(Array.from(parsed.body)).toHaveLength(TOAST_BODY_MAX);
    expect(
      Array.from(parsed.body)
        .slice(0, -1)
        .every((char) => char === "👍"),
    ).toBe(true);
    expect(cleanToastText("a\u0000b\tc", 10)).toBe("a b c");
  });

  it("新版页面的 @ 我带着那一条的 ID 和序号：收下；ID 不像样当没给，序号不像样只丢序号", () => {
    const id = "6b9567d7-89f0-4568-a5b2-112bb44b117e";
    const base = { roomId: "superhive", title: "标题", tag: "mention-superhive" };
    expect(
      fromRemote(line({ kind: "toast", ...base, messageId: id, messageSeq: 205 })),
    ).toMatchObject({ kind: "toast", target: { messageId: id, messageSeq: 205 } });
    expect(parseToast({ ...base, messageId: id, messageSeq: -1 })?.target).toEqual({
      messageId: id,
    });
    expect(parseToast({ ...base, messageId: id, messageSeq: 1.5 })?.target).toEqual({
      messageId: id,
    });
    expect(parseToast({ ...base, messageId: "../../x", messageSeq: 3 })).not.toHaveProperty(
      "target",
    );
    expect(parseToast({ ...base, messageId: 7 })).not.toHaveProperty("target");
    // 老版本页面不给：和以前一样
    expect(parseToast(base)).not.toHaveProperty("target");
  });

  it("UA 里加的那一段和网页认的格式一致", () => {
    expect(REMOTE_UA_TOKEN).toMatch(/^SuperHiveRemote\/\d+$/);
  });
});

describe("RemoteToaster", () => {
  it("弹一条：标题前加服务器名和地址；点了打开那个房间", () => {
    const { toaster, shown, opened } = harness();
    expect(toaster.receive(ORIGIN, toast({ waiting: true }))).toBe("shown");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      title: "小明的 Hive (10.253.210.185:8787) · rd-mini-claude 在 # superhive 提到了你",
      body: "看一下这个",
      waiting: true,
    });
    shown[0]!.click();
    expect(opened).toEqual([[ORIGIN, "superhive"]]);
    // 点过的不再记着：再来同一个 tag 是新的一条，不是顶掉
    expect(toaster.receive(ORIGIN, toast())).toBe("shown");
  });

  it("带着那一条的：点了打开房间时一起交出去，让页面跳过去；没带的照旧只打开房间", () => {
    const { toaster, shown, opened } = harness();
    const target = { messageId: "6b9567d7-89f0-4568-a5b2-112bb44b117e", messageSeq: 205 };
    toaster.receive(ORIGIN, toast({ target }));
    toaster.receive(ORIGIN, toast({ roomId: "general", tag: "mention-general" }));
    shown[0]!.click();
    shown[1]!.click();
    expect(opened).toEqual([
      [ORIGIN, "superhive", target],
      [ORIGIN, "general"],
    ]);
  });

  it("没有名字的服务器写地址", () => {
    const { toaster, shown } = harness();
    toaster.receive(OTHER, toast({ roomId: "general", tag: "x" }));
    expect(shown[0]!.title.startsWith("10.0.0.9:8787 · ")).toBe(true);
  });

  it("不认识的服务器、没汇报过的房间不弹", () => {
    const { toaster, shown } = harness();
    expect(toaster.receive("http://10.9.9.9:8787", toast())).toBe("unknown-server");
    expect(toaster.receive(ORIGIN, toast({ roomId: "secret" }))).toBe("unknown-room");
    // 别的服务器汇报过的房间不算
    expect(toaster.receive(OTHER, toast({ roomId: "superhive" }))).toBe("unknown-room");
    expect(shown).toEqual([]);
  });

  it("侧栏菜单里关掉了这台服务器的通知：不弹，也不占频率；别的服务器照弹", () => {
    const { toaster, shown } = harness({
      servers: {
        [ORIGIN]: { roomIds: ["superhive"], notify: false },
        [OTHER]: { roomIds: ["general"] },
      },
    });
    for (let index = 0; index < TOAST_PER_ORIGIN + 2; index += 1)
      expect(toaster.receive(ORIGIN, toast())).toBe("muted");
    expect(toaster.receive(OTHER, toast({ roomId: "general" }))).toBe("shown");
    expect(shown).toHaveLength(1);
  });

  it("人正看着那台服务器的那个房间时不弹；看着别的房间照弹", () => {
    const { toaster, shown } = harness({
      viewing: (origin, roomId) => origin === ORIGIN && roomId === "superhive",
    });
    expect(toaster.receive(ORIGIN, toast())).toBe("viewing");
    expect(toaster.receive(ORIGIN, toast({ roomId: "general", tag: "g" }))).toBe("shown");
    expect(shown.map((item) => item.title)).toEqual([
      "小明的 Hive (10.253.210.185:8787) · rd-mini-claude 在 # superhive 提到了你",
    ]);
  });

  it("同一个房间、同一个 tag 合成一条：新的弹出来，旧的收掉", () => {
    const { toaster, shown } = harness();
    expect(toaster.receive(ORIGIN, toast({ body: "第一条" }))).toBe("shown");
    expect(toaster.receive(ORIGIN, toast({ body: "第二条" }))).toBe("replaced");
    expect(shown.map((item) => [item.body, item.closed])).toEqual([
      ["第一条", true],
      ["第二条", false],
    ]);
    expect(toaster.count(ORIGIN)).toBe(1);
    // tag 一样、房间不一样的不合并；别的服务器同房间同 tag 也不合并
    expect(toaster.receive(ORIGIN, toast({ roomId: "general" }))).toBe("shown");
    expect(toaster.receive(OTHER, toast({ roomId: "general" }))).toBe("shown");
    expect(shown.filter((item) => !item.closed)).toHaveLength(3);
  });

  it("页面说不用了就收掉；只收自己服务器的", () => {
    const { toaster, shown } = harness();
    toaster.receive(ORIGIN, toast({ tag: "attention-1", waiting: true }));
    expect(toaster.close(OTHER, { roomId: "superhive", tag: "attention-1" })).toBe(false);
    expect(shown[0]!.closed).toBe(false);
    expect(toaster.close(ORIGIN, { roomId: "superhive", tag: "attention-1" })).toBe(true);
    expect(shown[0]!.closed).toBe(true);
    expect(toaster.close(ORIGIN, { roomId: "superhive", tag: "attention-1" })).toBe(false);
  });

  it("每台服务器每分钟最多弹 TOAST_PER_ORIGIN 条，合并的也算；过了一分钟又能弹", () => {
    const { toaster, shown, advance } = harness();
    for (let index = 0; index < TOAST_PER_ORIGIN; index += 1)
      expect(toaster.receive(ORIGIN, toast({ tag: `t${index % 2}` }))).not.toBe("rate-limited");
    expect(toaster.receive(ORIGIN, toast({ tag: "t9" }))).toBe("rate-limited");
    // 别的服务器不受影响
    expect(toaster.receive(OTHER, toast({ roomId: "general" }))).toBe("shown");
    expect(shown).toHaveLength(TOAST_PER_ORIGIN + 1);
    advance(TOAST_WINDOW_MS + 1);
    expect(toaster.receive(ORIGIN, toast({ tag: "t9" }))).toBe("shown");
  });

  it("所有服务器加起来每分钟最多 TOAST_PER_MINUTE 条", () => {
    const servers: Record<string, { roomIds: string[] }> = {};
    for (let index = 0; index < 10; index += 1)
      servers[`http://10.0.1.${index}:8787`] = { roomIds: ["general"] };
    const { toaster, shown } = harness({ servers });
    let results: string[] = [];
    for (const origin of Object.keys(servers))
      for (let index = 0; index < 3; index += 1)
        results.push(toaster.receive(origin, toast({ roomId: "general", tag: `t${index}` })));
    expect(shown).toHaveLength(TOAST_PER_MINUTE);
    results = results.slice(TOAST_PER_MINUTE);
    expect(results.every((result) => result === "rate-limited")).toBe(true);
  });

  it("挂着的太多时先收掉最早的", () => {
    const { toaster, shown, advance } = harness();
    for (let index = 0; index <= TOAST_KEEP_PER_ORIGIN; index += 1) {
      advance(TOAST_WINDOW_MS);
      toaster.receive(ORIGIN, toast({ tag: `t${index}` }));
    }
    expect(toaster.count(ORIGIN)).toBe(TOAST_KEEP_PER_ORIGIN);
    expect(shown[0]!.closed).toBe(true);
    expect(shown.at(-1)!.closed).toBe(false);
  });

  it("系统不支持通知时什么都不记，也不占频率", () => {
    const { toaster } = harness({ supported: false });
    for (let index = 0; index < TOAST_PER_ORIGIN + 2; index += 1)
      expect(toaster.receive(ORIGIN, toast())).toBe("failed");
    expect(toaster.count(ORIGIN)).toBe(0);
  });

  it("忘掉服务器：弹着的都收掉", () => {
    const { toaster, shown } = harness();
    toaster.receive(ORIGIN, toast());
    toaster.receive(ORIGIN, toast({ roomId: "general" }));
    toaster.forget(ORIGIN);
    expect(shown.every((item) => item.closed)).toBe(true);
    expect(toaster.count(ORIGIN)).toBe(0);
  });
});

describe("viewingRemoteRoom：人正看着那个房间", () => {
  const main = (
    patch: Partial<{
      focused: boolean;
      shownOrigin: string | undefined;
      embedRoomId: string | undefined;
    }> = {},
  ) => ({
    main: { focused: true, shownOrigin: ORIGIN, embedRoomId: "superhive", ...patch },
  });

  it("嵌在主窗口里：主窗口有焦点、右边是这台服务器、房间对得上才算", () => {
    expect(viewingRemoteRoom(main(), ORIGIN, "superhive")).toBe(true);
    expect(viewingRemoteRoom(main({ focused: false }), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom(main({ shownOrigin: undefined }), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom(main({ shownOrigin: OTHER }), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom(main({ embedRoomId: "general" }), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom(main({ embedRoomId: undefined }), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom({}, ORIGIN, "superhive")).toBe(false);
  });

  it("开着单独的窗口：看那个窗口，不看主窗口", () => {
    const window = (focused: boolean, roomId: string | undefined) => ({
      ...main(),
      window: { focused, roomId },
    });
    expect(viewingRemoteRoom(window(true, "superhive"), ORIGIN, "superhive")).toBe(true);
    expect(viewingRemoteRoom(window(false, "superhive"), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom(window(true, "general"), ORIGIN, "superhive")).toBe(false);
    expect(viewingRemoteRoom(window(true, undefined), ORIGIN, "superhive")).toBe(false);
  });
});
