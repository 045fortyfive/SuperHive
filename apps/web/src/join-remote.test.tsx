// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopPromptResult } from "./desktop-bridge";
import { installDesktopPrompts } from "./desktop-prompts";
import { desktopBridge } from "./desktop-bridge";
import { openJoinDialog } from "./join-dialog-events";
import { AGENT_DONE_CLOSE_MS, JoinRemoteHost } from "./join-remote";
import { LocalApiError, type LocalAgentsState } from "./local-agents";
import { emitNearbyEvent } from "./nearby-api";
import { PEER_SEARCH_MIN } from "./nearby";
import { setLocalePreference } from "./i18n";

const ORIGIN = "http://10.0.0.2:8787";
const LINK = `${ORIGIN}/#kx001?invite=hvi_abcdefghijklmnop`;
const fn = () => () => undefined;
/** 附近的名单：面板刚打开带 ?open=1 */
const isPeerList = (url: string) => /\/api\/nearby\/peers(\?open=1)?$/.test(url);
const terminal = {
  create: fn,
  write: fn,
  resize: fn,
  kill: fn,
  onData: fn,
  onExit: fn,
  onNewRequest: fn,
};

const inviteView = {
  origin: ORIGIN,
  host: "10.0.0.2:8787",
  roomId: "kx001",
  serverName: "小明的 Hive",
  identity: {
    kind: "invite",
    state: "valid",
    roomId: "kx001",
    roomName: "设计评审",
    expiresAt: null,
  },
  lastName: "alice",
};

const joined = (extra: Record<string, unknown> = {}) => ({
  status: "joined",
  openUrl: `${ORIGIN}/#kx001`,
  identity: { kind: "guest", username: "alice", roomId: "kx001", expiresAt: null },
  ...extra,
});

function fakeRemote(overrides: Record<string, unknown> = {}) {
  return {
    list: vi.fn(async () => []),
    open: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    onChange: fn,
    onJoinRequest: fn,
    inspect: vi.fn(async () => inviteView as unknown),
    join: vi.fn(async () => joined() as unknown),
    ...overrides,
  };
}

function fakeLocal(overrides: Partial<LocalAgentsState> = {}): LocalAgentsState {
  return {
    enabled: true,
    canManage: true,
    agents: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "claude-dev",
        provider: "claude",
      },
    ],
    providers: [{ provider: "codex", installed: true }],
    refreshAgents: vi.fn(async () => undefined),
    refreshProviders: vi.fn(async () => undefined),
    joinRemote: vi.fn(async () => ({ id: "j1", status: "starting" })),
    ...overrides,
  } as unknown as LocalAgentsState;
}

function install(remote: ReturnType<typeof fakeRemote> | undefined) {
  window.superhiveDesktop = {
    version: 1,
    platform: "darwin",
    terminal,
    ...(remote ? { remote } : {}),
  } as unknown as NonNullable<typeof window.superhiveDesktop>;
}

beforeEach(() => {
  setLocalePreference("zh-CN");
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  delete window.superhiveDesktop;
});

async function pasteLink(link = LINK) {
  act(() => openJoinDialog());
  const input = await screen.findByLabelText(/^邀请链接或接入命令/);
  fireEvent.change(input, { target: { value: link } });
}

const joinButton = () => screen.getByRole("button", { name: "加入" }) as HTMLButtonElement;

describe("一个面板加入别人的房间", () => {
  it("粘贴邀请链接：从对方服务器查到的服务器、房间、到期时间都写出来，名字先填上次的，点一次就进去", async () => {
    const remote = fakeRemote();
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    expect(await screen.findByText("# 设计评审")).toBeTruthy();
    expect(screen.getByText("10.0.0.2:8787")).toBeTruthy();
    expect(screen.getByText("永久有效")).toBeTruthy();
    expect(remote.inspect).toHaveBeenCalledWith(LINK);
    // 名字不出输入框：写着用哪个名字，要换点「改名」
    expect(screen.queryByLabelText(/^你在对方房间里的名字/)).toBeNull();
    expect(screen.getByText("alice").closest(".join-remote-name-row")).toBeTruthy();
    // 名字是上次在这台服务器上用的：说清楚，不说成「现在的名字」；原来的身份已经没了，不说「还是原来的身份」
    expect(screen.getByText("上次在这台服务器上用的名字，对方房间里的人会看到它。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "改名" }));
    const name = screen.getByLabelText(/^你在对方房间里的名字/) as HTMLInputElement;
    expect(name.value).toBe("alice");
    await waitFor(() => expect(document.activeElement).toBe(name));
    fireEvent.change(name, { target: { value: "alice2" } });
    fireEvent.click(joinButton());
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
    expect(remote.join).toHaveBeenCalledWith({ url: LINK, username: "alice2" });
    // 打开的是不带邀请的地址，对话框关上；名字记下，下次加入别的服务器先填上
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem("superhive.remote-join-name")).toBe("alice");
  });

  it("名字默认用在这台 Hive 里的名字（对方服务器上没用过名字时），不用再确认，直接点「加入」", async () => {
    localStorage.setItem("superhive.username", "rongding");
    localStorage.setItem("superhive.remote-join-name", "old-name");
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({ ...inviteView, lastName: undefined })),
      join: vi.fn(async () => joined()),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    expect(await screen.findByText("rongding")).toBeTruthy();
    expect(screen.getByText("就用你现在的名字，对方房间里的人会看到它。")).toBeTruthy();
    fireEvent.click(joinButton());
    await waitFor(() =>
      expect(remote.join).toHaveBeenCalledWith({ url: LINK, username: "rongding" }),
    );
  });

  it("没有现成的名字：输入框展开，打出能用的名字时也不收起", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({ ...inviteView, lastName: undefined })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    const name = (await screen.findByLabelText(/^你在对方房间里的名字/)) as HTMLInputElement;
    expect(name.value).toBe("");
    name.focus();
    fireEvent.change(name, { target: { value: "b" } });
    expect(screen.getByLabelText(/^你在对方房间里的名字/)).toBe(name);
    expect(document.activeElement).toBe(name);
    fireEvent.change(name, { target: { value: "bob" } });
    fireEvent.click(joinButton());
    await waitFor(() => expect(remote.join).toHaveBeenCalledWith({ url: LINK, username: "bob" }));
  });

  it("名字被占了（收着的名字）：展开输入框、写明原因，改了再加入", async () => {
    let taken = true;
    const remote = fakeRemote({
      join: vi.fn(async () => {
        if (!taken) return joined();
        taken = false;
        return { status: "failed", code: "USERNAME_TAKEN" };
      }),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    expect(screen.queryByLabelText(/^你在对方房间里的名字/)).toBeNull();
    fireEvent.click(joinButton());
    expect(await screen.findByText(/alice 这个名字在对方房间里已经有人用了/)).toBeTruthy();
    const name = screen.getByLabelText(/^你在对方房间里的名字/) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(name));
    fireEvent.change(name, { target: { value: "alice2" } });
    fireEvent.click(joinButton());
    await waitFor(() =>
      expect(remote.join).toHaveBeenLastCalledWith({ url: LINK, username: "alice2" }),
    );
  });

  it("勾上「同时带上我的 Agent」：拿到接入凭证后交给本机 Hive 在后台接进去", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () =>
        joined({
          agent: { server: ORIGIN, roomId: "kx001", name: "claude-dev", token: "hvs_agent12345" },
        }),
      ),
    });
    const local = fakeLocal();
    install(remote);
    render(<JoinRemoteHost local={local} />);
    await pasteLink();
    fireEvent.click(await screen.findByLabelText("同时带上我的 Agent"));
    const agentName = screen.getByLabelText(/^Agent 在对方房间里的名字/) as HTMLInputElement;
    expect(agentName.value).toBe("claude-dev");
    fireEvent.click(joinButton());
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
    expect(remote.join).toHaveBeenCalledWith({
      url: LINK,
      username: "alice",
      agentName: "claude-dev",
    });
    expect(local.joinRemote).toHaveBeenCalledWith({
      server: ORIGIN,
      roomId: "kx001",
      name: "claude-dev",
      token: "hvs_agent12345",
      agentId: "11111111-1111-4111-8111-111111111111",
    });
  });

  it("人进去了、Agent 没带成：面板留着说清楚，可以先打开房间，也可以只重新带 Agent", async () => {
    const join = vi
      .fn()
      .mockResolvedValueOnce(
        joined({ agentError: { code: "USERNAME_TAKEN", message: "这个名字已经有人用了" } }),
      )
      .mockResolvedValueOnce(
        joined({
          agent: { server: ORIGIN, roomId: "kx001", name: "claude-2", token: "hvs_agent12345" },
        }),
      );
    const remote = fakeRemote({ join });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    fireEvent.click(await screen.findByLabelText("同时带上我的 Agent"));
    fireEvent.click(joinButton());
    expect(await screen.findByText("你已经加入了 10.0.0.2:8787 的 # kx001。")).toBeTruthy();
    expect(
      screen.getByText("claude-dev 没带进去：这个名字在对方房间里已经有人用了，换一个再试。"),
    ).toBeTruthy();
    expect(remote.open).not.toHaveBeenCalled();
    // 换个名字只重新带 Agent：用的是不带邀请的地址，不再填人的名字
    fireEvent.change(screen.getByLabelText(/^Agent 在对方房间里的名字/), {
      target: { value: "claude-2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "重新带 Agent" }));
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
    expect(join).toHaveBeenLastCalledWith({ url: `${ORIGIN}/#kx001`, agentName: "claude-2" });
  });

  it("正在加入：Esc、点遮罩、点 × 都不关面板，结果出来后照常留在面板上", async () => {
    let finishJoin: (value: unknown) => void = () => undefined;
    const remote = fakeRemote({
      join: vi.fn(
        () =>
          new Promise((resolve) => {
            finishJoin = resolve;
          }),
      ),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    fireEvent.click(await screen.findByLabelText("同时带上我的 Agent"));
    fireEvent.click(joinButton());
    await screen.findByRole("button", { name: "正在加入…" });
    fireEvent.keyDown(document, { key: "Escape" });
    for (const button of screen.getAllByRole("button", { name: "关闭" })) fireEvent.click(button);
    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () =>
      finishJoin(
        joined({ agentError: { code: "USERNAME_TAKEN", message: "这个名字已经有人用了" } }),
      ),
    );
    expect(await screen.findByText("你已经加入了 10.0.0.2:8787 的 # kx001。")).toBeTruthy();
    // 加入完了：又能关了
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("本机 Hive 太旧、不能在后台带 Agent：给终端命令，人可以先打开房间", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () =>
        joined({
          agent: { server: ORIGIN, roomId: "kx001", name: "claude-dev", token: "hvs_agent12345" },
        }),
      ),
    });
    install(remote);
    render(
      <JoinRemoteHost
        local={fakeLocal({
          joinRemote: vi.fn(async () => {
            throw new LocalApiError("Not Found", 404, undefined, {});
          }),
        })}
      />,
    );
    await pasteLink();
    fireEvent.click(await screen.findByLabelText("同时带上我的 Agent"));
    fireEvent.click(joinButton());
    expect(await screen.findByText(/--token hvs_agent12345/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "先打开房间" }));
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
  });

  it("身份存不进对方页面：主按钮换成「打开链接」，带着邀请照原来的方式打开，不再走面板", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () => ({ status: "failed", code: "STORAGE" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    fireEvent.click(joinButton());
    expect(
      await screen.findByText(
        "已经用 alice 加入了，但身份没能存进对方的页面。点「打开链接」，在对方页面上换一个名字加入。",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开链接" }));
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(LINK));
    expect(remote.join).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("对方服务器给的原话：标明是对方说的", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () => ({ status: "failed", code: "FAILED", message: "请联系管理员" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    fireEvent.click(joinButton());
    expect(await screen.findByText("对方服务器说：请联系管理员")).toBeTruthy();
  });

  it("这台服务器上已经是别的房间的访客：醒目提示，按钮写明「换成新身份加入」", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({
        ...inviteView,
        identity: { ...inviteView.identity, previous: { roomId: "general", username: "alice" } },
      })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    const note = await screen.findByText(/已经是 # general 的访客（alice）/);
    expect(note.className).toBe("join-remote-warning");
    // 对方是老版本（没有 multiRoom）：名字下面不能说「还是原来的身份」，和上面的提醒说反
    expect(screen.queryByText(/接着用还是原来的身份/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "换成新身份加入" }));
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
  });

  it("对方能让一个身份进好几个房间：名字不变就是「加入」，改了名字才换成新身份", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({
        ...inviteView,
        lastName: "alice",
        identity: {
          ...inviteView.identity,
          previous: { roomId: "general", username: "alice", multiRoom: true },
        },
      })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    const note = await screen.findByText(/这个房间会加到这个身份上/);
    expect(note.className).toBe("join-remote-note");
    expect(
      screen.getByText("上次在这台服务器上用的就是这个名字，接着用还是原来的身份。"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "加入" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "改名" }));
    fireEvent.change(screen.getByLabelText(/你在对方房间里的名字/), { target: { value: "bob" } });
    expect((await screen.findByText(/换了名字会换成新的身份/)).className).toBe(
      "join-remote-warning",
    );
    expect(screen.getByRole("button", { name: "换成新身份加入" })).toBeTruthy();
  });

  it("名字被占了：在面板里说，不打开", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () => ({ status: "failed", code: "USERNAME_TAKEN" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    fireEvent.click(joinButton());
    expect(
      await screen.findByText("alice 这个名字在对方房间里已经有人用了，换一个吧。"),
    ).toBeTruthy();
    expect(remote.open).not.toHaveBeenCalled();
  });

  it("邀请过期：照实说，「加入」点不了", async () => {
    install(
      fakeRemote({
        inspect: vi.fn(async () => ({
          ...inviteView,
          identity: { kind: "invite", state: "expired", roomId: "kx001", expiresAt: null },
        })),
      }),
    );
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    expect(await screen.findByText("这个邀请已经过期，请向对方要一个新的。")).toBeTruthy();
    expect(joinButton().disabled).toBe(true);
    expect(screen.queryByLabelText(/^你在对方房间里的名字/)).toBeNull();
  });

  it("之前加入过：不再填名字，直接用那个身份进去", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({
        ...inviteView,
        identity: { kind: "guest", username: "alice", roomId: "kx001", expiresAt: null },
      })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    expect(await screen.findByText("你之前以 alice 加入过，会直接用这个身份进去。")).toBeTruthy();
    expect(screen.queryByLabelText(/^你在对方房间里的名字/)).toBeNull();
    fireEvent.click(joinButton());
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
    expect(remote.join).toHaveBeenCalledWith({ url: LINK });
  });

  it("对方是老版本、连不上：照原来的方式打开链接，由对方页面问名字", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({
        ...inviteView,
        identity: { kind: "unknown", reason: "legacy" },
      })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    expect(
      await screen.findByText("10.0.0.2:8787 的 Hive 版本较旧，打开后在对方页面上填名字加入。"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(LINK));
    expect(remote.join).not.toHaveBeenCalled();
  });

  it("点了加入才发现对方是老版本：照原来的方式打开", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () => ({ status: "failed", code: "UNSUPPORTED" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    fireEvent.click(joinButton());
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(LINK));
  });

  it("桌面端给的打开地址不在这台服务器上：不打开", async () => {
    const remote = fakeRemote({
      join: vi.fn(async () => ({ ...joined(), openUrl: "http://evil.example/#kx001" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    fireEvent.click(joinButton());
    expect(await screen.findByText("没能加入，请再试一次。")).toBeTruthy();
    expect(remote.open).not.toHaveBeenCalled();
  });

  it("老版本桌面端（没有 inspect / join）：照旧点「加入」打开链接", async () => {
    const remote = fakeRemote();
    delete (remote as Partial<typeof remote>).inspect;
    delete (remote as Partial<typeof remote>).join;
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink();
    expect(
      screen.getByText("会在单独的窗口里打开 10.0.0.2:8787 的房间，和本机的房间分开。"),
    ).toBeTruthy();
    fireEvent.click(joinButton());
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(LINK));
  });
});

describe("粘贴房主登录链接：以房主身份打开自己的 Hive", () => {
  const LOGIN_LINK = `${ORIGIN}/?login=hop_abcdefghijklmnop`;
  const loginView = (previous?: string, lastName?: string) => ({
    origin: ORIGIN,
    host: "10.0.0.2:8787",
    identity: { kind: "ownerLogin", ...(previous ? { previous: { username: previous } } : {}) },
    ...(lastName ? { lastName } : {}),
  });
  const ownerJoined = { status: "joined", openUrl: `${ORIGIN}/`, identity: { kind: "owner" } };
  const openAsOwner = () =>
    screen.getByRole("button", { name: "以房主身份打开" }) as HTMLButtonElement;

  it("现在是访客：说清会换成房主，名字不拿当访客时的那个；填别的名字点「以房主身份打开」，打开的地址不带票", async () => {
    localStorage.setItem("superhive.username", "mac-book");
    localStorage.setItem("superhive.remote-join-name", "mac-book");
    const remote = fakeRemote({
      inspect: vi.fn(async () => loginView("mac-book", "mac-book")),
      join: vi.fn(async () => ownerJoined),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink(LOGIN_LINK);
    expect(
      await screen.findByText(
        /这是 10\.0\.0\.2:8787 的房主登录链接。这台电脑现在在那边是访客 mac-book/,
      ),
    ).toBeTruthy();
    expect(screen.getByText("房主（登录链接 5 分钟内有效，只能用一次）")).toBeTruthy();
    // 不给带 Agent（房主在自己那边用「接入 Agent」）
    expect(screen.queryByText("同时带上我的 Agent")).toBeNull();
    const name = screen.getByLabelText(/^你在那边用的名字/) as HTMLInputElement;
    expect(name.value).toBe("");
    expect(screen.getByText(/mac-book 是你当访客时的名字，用它进去还算访客/)).toBeTruthy();
    expect(openAsOwner().disabled).toBe(true);
    // 填当访客时的名字（大小写不同也算）：点不了
    fireEvent.change(name, { target: { value: "Mac-Book" } });
    expect(openAsOwner().disabled).toBe(true);
    fireEvent.change(name, { target: { value: "rd" } });
    expect(openAsOwner().disabled).toBe(false);
    fireEvent.click(openAsOwner());
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/`));
    expect(remote.join).toHaveBeenCalledWith({ url: LOGIN_LINK, username: "rd" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // 房主的名字不记成「加入别人房间时用的名字」
    expect(localStorage.getItem("superhive.remote-join-name")).toBe("mac-book");
  });

  it("上次在那边用的不是访客名字（比如以前当过房主）：名字收着，直接点", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => loginView(undefined, "rd")),
      join: vi.fn(async () => ownerJoined),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink(LOGIN_LINK);
    expect(await screen.findByText("以房主身份用这个名字，房间里的人会看到它。")).toBeTruthy();
    fireEvent.click(openAsOwner());
    await waitFor(() =>
      expect(remote.join).toHaveBeenCalledWith({ url: LOGIN_LINK, username: "rd" }),
    );
  });

  it("票用过了、过期了：在面板里说怎么再要一个，不照原来的方式带着票打开", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => loginView(undefined, "rd")),
      join: vi.fn(async () => ({ status: "failed", code: "LOGIN_INVALID" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink(LOGIN_LINK);
    await screen.findByText(/房主登录链接/);
    fireEvent.click(openAsOwner());
    expect(
      await screen.findByText(/这个登录链接用不了了：它 5 分钟内有效，只能用一次/),
    ).toBeTruthy();
    expect(remote.open).not.toHaveBeenCalled();
  });

  it("桌面端说名字是访客的、存不进对方页面、对方太旧：照实说，都不带着票打开", async () => {
    const replies = [
      { status: "failed", code: "GUEST_NAME" },
      { status: "failed", code: "STORAGE" },
      { status: "failed", code: "UNSUPPORTED" },
    ];
    const remote = fakeRemote({
      inspect: vi.fn(async () => loginView(undefined, "rd")),
      join: vi.fn(async () => replies.shift()),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink(LOGIN_LINK);
    await screen.findByText(/房主登录链接/);
    fireEvent.click(openAsOwner());
    expect(await screen.findByText(/rd 是你在 10\.0\.0\.2:8787 上当访客时的名字/)).toBeTruthy();
    // 名字展开好改
    const name = screen.getByLabelText(/^你在那边用的名字/) as HTMLInputElement;
    fireEvent.change(name, { target: { value: "rd2" } });
    fireEvent.click(openAsOwner());
    expect(await screen.findByText(/登录成功了，但没能存进 10\.0\.0\.2:8787 的页面/)).toBeTruthy();
    fireEvent.click(openAsOwner());
    expect(
      await screen.findByText("10.0.0.2:8787 的 Hive 版本较旧，不能在这里用登录链接。"),
    ).toBeTruthy();
    expect(remote.open).not.toHaveBeenCalled();
  });

  it("带着票、却连不上：「打开」点不了，不把票放进对方页面的地址", async () => {
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({
        origin: ORIGIN,
        host: "10.0.0.2:8787",
        identity: { kind: "unknown", reason: "unreachable" },
      })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink(LOGIN_LINK);
    await screen.findByText(/现在连不上 10\.0\.0\.2:8787/);
    expect((screen.getByRole("button", { name: "打开" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("别人的房间里点了「带入我的 Agent」：一个面板带进去", () => {
  /** 桌面端转来的请求：对方页面说的房间、名字、期限 */
  const bringRequest = {
    origin: ORIGIN,
    host: "10.0.0.2:8787",
    roomId: "kx001",
    roomName: "设计评审",
    serverName: "小明的 Hive",
    username: "alice",
    expiresAt: null,
  };
  const agentJoined = (name = "claude-dev") =>
    joined({ agent: { server: ORIGIN, roomId: "kx001", name, token: "hvs_agent12345" } });

  function withBring(overrides: Record<string, unknown> = {}) {
    let listener: ((request: unknown) => void) | undefined;
    const onBringAgent = vi.fn((next: (request: unknown) => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    });
    const remote = fakeRemote({ onBringAgent, ...overrides });
    install(remote);
    return {
      remote,
      onBringAgent,
      bring: (request: unknown = bringRequest) => act(() => listener?.(request)),
    };
  }

  const bringButton = () => screen.getByRole("button", { name: "带进去" }) as HTMLButtonElement;

  it("弹出一个面板：本机 Agent 选好、名字就用它的，点「带进去」拿凭证交给本机 Hive，面板里说一句、一会儿自己关掉", async () => {
    const { remote, bring } = withBring({ join: vi.fn(async () => agentJoined() as unknown) });
    const local = fakeLocal();
    render(<JoinRemoteHost local={local} />);
    bring();
    expect(await screen.findByRole("heading", { name: "带我的 Agent 进 # 设计评审" })).toBeTruthy();
    expect(screen.getByText("小明的 Hive · 10.0.0.2:8787")).toBeTruthy();
    expect(
      screen.getByText("它只能进这个房间，和你一样永久有效；你到期或被移除时，它也会一起离开。"),
    ).toBeTruthy();
    const name = screen.getByLabelText(/^它在房间里的名字/) as HTMLInputElement;
    expect(name.value).toBe("claude-dev");
    // 不再有「生成接入命令」「下一步」：一个按钮就带进去，焦点就在它上面
    expect(screen.queryByRole("button", { name: "生成接入命令" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(bringButton()));
    fireEvent.click(bringButton());
    // 就在这个面板里说（别人的房间开着时底部提示会被桌面端摆在上面的那一页挡住），焦点在「完成」上
    expect(
      await screen.findByText("claude-dev 正在加入 # 设计评审，一会儿就出现在成员列表里。"),
    ).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "完成" }));
    expect(remote.join).toHaveBeenCalledWith({
      url: `${ORIGIN}/#kx001`,
      agentName: "claude-dev",
      exactRoom: true,
    });
    expect(local.joinRemote).toHaveBeenCalledWith({
      server: ORIGIN,
      roomId: "kx001",
      name: "claude-dev",
      token: "hvs_agent12345",
      agentId: "11111111-1111-4111-8111-111111111111",
    });
    // 人已经在房间里了：不打开、不换身份
    expect(remote.open).not.toHaveBeenCalled();
    // 不用点：一会儿自己关掉
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
      timeout: AGENT_DONE_CLOSE_MS + 1_000,
    });
  });

  it("带进去以后本机页面一直在重画（房间里有消息、状态在变）：面板照样按时自己关", async () => {
    const { bring } = withBring({ join: vi.fn(async () => agentJoined() as unknown) });
    const local = fakeLocal();
    const view = render(<JoinRemoteHost local={local} />);
    bring();
    await screen.findByRole("dialog");
    fireEvent.click(bringButton());
    await screen.findByText("claude-dev 正在加入 # 设计评审，一会儿就出现在成员列表里。");
    const shownAt = Date.now();
    // 每 300ms 换一份 local 重画一次（上层每次都给新的 onClose）
    const timer = window.setInterval(
      () => view.rerender(<JoinRemoteHost local={fakeLocal()} />),
      300,
    );
    try {
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
        timeout: AGENT_DONE_CLOSE_MS + 1_500,
      });
    } finally {
      window.clearInterval(timer);
    }
    expect(Date.now() - shownAt).toBeLessThan(AGENT_DONE_CLOSE_MS + 1_000);
  });

  it("换成直接用运行时：名字跟着换成「你在那边的名字-运行时」；人改过名字就不再替他换", async () => {
    const { remote, bring } = withBring({
      join: vi.fn(async () => agentJoined("alice-x") as unknown),
    });
    const local = fakeLocal();
    render(<JoinRemoteHost local={local} />);
    bring({ ...bringRequest, expiresAt: "2026-12-20T08:00:00.000Z" });
    await screen.findByRole("dialog");
    expect(screen.getByText(/^它只能进这个房间，和你一样.*到期；/)).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "用哪个本机 Agent" }));
    fireEvent.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    const name = screen.getByLabelText(/^它在房间里的名字/) as HTMLInputElement;
    expect(name.value).toBe("alice-codex");
    fireEvent.change(name, { target: { value: "alice-x" } });
    fireEvent.click(screen.getByRole("combobox", { name: "用哪个本机 Agent" }));
    fireEvent.click(await screen.findByRole("option", { name: /claude-dev/ }));
    expect(name.value).toBe("alice-x");
    fireEvent.click(bringButton());
    await waitFor(() =>
      expect(remote.join).toHaveBeenCalledWith({
        url: `${ORIGIN}/#kx001`,
        agentName: "alice-x",
        exactRoom: true,
      }),
    );
  });

  it("名字被占了：面板留着、说清楚，焦点回到名字上，改了再带", async () => {
    const join = vi
      .fn()
      .mockResolvedValueOnce(joined({ agentError: { code: "USERNAME_TAKEN" } }))
      .mockResolvedValueOnce(agentJoined("claude-dev2"));
    const { bring } = withBring({ join });
    const local = fakeLocal();
    render(<JoinRemoteHost local={local} />);
    bring();
    await screen.findByRole("dialog");
    fireEvent.click(bringButton());
    expect(await screen.findByText("这个名字在对方房间里已经有人用了，换一个再试。")).toBeTruthy();
    const name = screen.getByLabelText(/^它在房间里的名字/) as HTMLInputElement;
    expect(document.activeElement).toBe(name);
    expect(local.joinRemote).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: "claude-dev2" } });
    fireEvent.click(bringButton());
    fireEvent.click(await screen.findByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(join).toHaveBeenLastCalledWith({
      url: `${ORIGIN}/#kx001`,
      agentName: "claude-dev2",
      exactRoom: true,
    });
  });

  it("身份失效、进不了这个房间：照实说，不交给本机 Hive", async () => {
    const join = vi
      .fn()
      .mockResolvedValueOnce({ status: "failed", code: "INVITE_INVALID" })
      .mockResolvedValueOnce(joined({ agentError: { code: "NOT_IN_ROOM" } }));
    const { bring } = withBring({ join });
    const local = fakeLocal();
    render(<JoinRemoteHost local={local} />);
    bring();
    await screen.findByRole("dialog");
    fireEvent.click(bringButton());
    expect(
      await screen.findByText(
        "你在 10.0.0.2:8787 上的访客身份已经失效（到期或被移出了），带不了 Agent。",
      ),
    ).toBeTruthy();
    fireEvent.click(bringButton());
    expect(
      await screen.findByText("你现在进不了这个房间（可能被移出了），Agent 也带不进去。"),
    ).toBeTruthy();
    expect(local.joinRemote).not.toHaveBeenCalled();
  });

  it("本机 Hive 太旧、不能在后台带：给终端命令，按钮换成「完成」", async () => {
    const { bring } = withBring({ join: vi.fn(async () => agentJoined() as unknown) });
    render(
      <JoinRemoteHost
        local={fakeLocal({
          joinRemote: vi.fn(async () => {
            throw new LocalApiError("Not Found", 404, undefined, {});
          }),
        })}
      />,
    );
    bring();
    await screen.findByRole("dialog");
    fireEvent.click(bringButton());
    expect(await screen.findByText(/--token hvs_agent12345/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "带进去" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("转来的东西不对（地址不是 http、房间不合格）：不弹", async () => {
    const { bring } = withBring();
    render(<JoinRemoteHost local={fakeLocal()} />);
    bring({ ...bringRequest, origin: "javascript:alert(1)" });
    bring({ ...bringRequest, roomId: "../x" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("桌面端没有 join（拿不到凭证）：不登记，对方页面照旧弹它自己的对话框", () => {
    const onBringAgent = vi.fn(() => () => undefined);
    install(fakeRemote({ onBringAgent, join: undefined, inspect: undefined }));
    render(<JoinRemoteHost local={fakeLocal()} />);
    expect(onBringAgent).not.toHaveBeenCalled();
  });
});

describe("带 Agent 加入的链接、接入命令", () => {
  const AGENT_LINK = `superhive://agent-join?server=${encodeURIComponent(ORIGIN)}&room=kx001&name=bot&token=hvs_agent12345`;

  it("superhive:// 唤起：一个面板选本机 Agent，按钮是「取消」不是「返回」；带进去后在面板里说一句", async () => {
    let listener: ((request: unknown) => void) | undefined;
    install(
      fakeRemote({
        onJoinRequest: (next: (request: unknown) => void) => {
          listener = next;
          return () => undefined;
        },
      }),
    );
    const local = fakeLocal();
    render(<JoinRemoteHost local={local} />);
    act(() =>
      listener?.({
        kind: "agent",
        server: ORIGIN,
        roomId: "kx001",
        name: "bot",
        token: "hvs_agent12345",
      }),
    );
    expect(await screen.findByRole("heading", { name: "带 bot 进 # kx001" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "返回" })).toBeNull();
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "带进去" }));
    expect(
      await screen.findByText("bot 正在加入 # kx001，一会儿就出现在成员列表里。"),
    ).toBeTruthy();
    expect(local.joinRemote).toHaveBeenCalledWith({
      server: ORIGIN,
      roomId: "kx001",
      name: "bot",
      token: "hvs_agent12345",
      agentId: "11111111-1111-4111-8111-111111111111",
    });
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("粘贴接入命令后点「下一步」过来的：可以「返回」改链接", async () => {
    install(fakeRemote());
    render(<JoinRemoteHost local={fakeLocal()} />);
    await pasteLink(AGENT_LINK);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    expect(await screen.findByRole("heading", { name: "带 bot 进 # kx001" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(await screen.findByLabelText(/^邀请链接或接入命令/)).toBeTruthy();
  });
});

describe("superhive:// 链接唤起", () => {
  function fakePrompts() {
    let listener: ((prompt: unknown) => void) | undefined;
    const answers: Array<[number, DesktopPromptResult]> = [];
    return {
      api: {
        onRequest: (next: (prompt: unknown) => void) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        answer: (id: number, result: DesktopPromptResult) => answers.push([id, result]),
      },
      answers,
      request: (prompt: unknown) => act(() => listener?.(prompt)),
    };
  }

  it("面板挂着：弹出来、链接填好，等人点「加入」；回答 started", async () => {
    const remote = fakeRemote();
    const prompts = fakePrompts();
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal,
      remote,
      prompts: prompts.api,
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    render(<JoinRemoteHost local={fakeLocal()} />);
    const uninstall = installDesktopPrompts(desktopBridge());
    try {
      prompts.request({ id: 3, kind: "join", url: LINK });
      expect(prompts.answers).toEqual([[3, "started"]]);
      expect(
        await screen.findByText("这是从链接打开的。先确认服务器和房间没错，再点「加入」。"),
      ).toBeTruthy();
      expect((screen.getByLabelText(/^邀请链接或接入命令/) as HTMLTextAreaElement).value).toBe(
        LINK,
      );
      await screen.findByText("# 设计评审");
      // 名字收着（上次的能用）：焦点在「加入」上，回车就进；不会因为名字框先出来再收起掉到 body
      await waitFor(() => expect(document.activeElement).toBe(joinButton()));
      // 不替人加入：没点之前什么都没做
      expect(remote.join).not.toHaveBeenCalled();
      expect(remote.open).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });

  it("面板没挂上、桌面端没有一个面板加入的接口：交回去，桌面端照旧先问", () => {
    const prompts = fakePrompts();
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal,
      remote: fakeRemote(),
      prompts: prompts.api,
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    const uninstall = installDesktopPrompts(desktopBridge());
    try {
      prompts.request({ id: 4, kind: "join", url: LINK });
      prompts.request({ id: 5, kind: "join" });
      expect(prompts.answers).toEqual([
        [4, "unsupported"],
        [5, "unsupported"],
      ]);
    } finally {
      uninstall();
    }
  });
});

describe("加入面板里向附近的 Hive 申请加入", () => {
  const PEER_ID = "b".repeat(32);
  const pendingKnock = {
    id: "out-1",
    peerId: PEER_ID,
    peerName: "小明的 MacBook",
    address: "10.0.0.2",
    name: "rd",
    wantAgents: false,
    code: "438271",
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  };

  /** extra：再多找到几台（凑够出搜索框） */
  function stubNearby(extra = 0) {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET" });
        const body = isPeerList(url)
          ? {
              state: {
                id: "a".repeat(32),
                visibility: "off",
                name: "rd 的 Mac mini",
                defaultName: "rd 的 Mac mini",
                acceptOffers: true,
                advertising: false,
                blocked: [],
              },
              peers: [
                {
                  id: PEER_ID,
                  name: "小明的 MacBook",
                  caps: ["invite", "knock"],
                  address: "10.0.0.2",
                  port: 8787,
                  lastSeen: new Date().toISOString(),
                },
                ...Array.from({ length: extra }, (_, index) => ({
                  id: String(index + 1).padStart(32, "0"),
                  name: `会议室 ${index + 1} 号`,
                  caps: ["invite", "knock"],
                  address: `10.0.0.${index + 10}`,
                  port: 8787,
                  lastSeen: new Date().toISOString(),
                })),
              ],
              browsing: true,
            }
          : url.endsWith("/api/nearby/outgoing")
            ? { knocks: [] }
            : url.endsWith("/knock")
              ? { knock: pendingKnock }
              : {};
        return new Response(JSON.stringify(body), {
          status: url.endsWith("/knock") ? 201 : 200,
        });
      }),
    );
    return calls;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("附近的搜索框里有字时按 Esc 只清搜索，面板和粘好的链接都还在；没字时 Esc 照旧关面板", async () => {
    stubNearby(PEER_SEARCH_MIN);
    install(fakeRemote());
    render(<JoinRemoteHost local={fakeLocal()} nearby={{ base: "http://hive", authToken: "t" }} />);
    act(() => openJoinDialog());
    const link = (await screen.findByLabelText(/^邀请链接或接入命令/)) as HTMLTextAreaElement;
    fireEvent.change(link, { target: { value: LINK } });
    const search = (await screen.findByRole("searchbox", {
      name: "按名字或 IP 找附近的 SuperHive",
    })) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "会议室" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    expect(screen.getByRole("dialog", { name: "加入别人的房间" })).toBeTruthy();
    expect(link.value).toBe(LINK);
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "加入别人的房间" })).toBeNull(),
    );
  });

  it("对方批准后链接和名字自动填好、名字改不了，查完就用申请时的名字加入", async () => {
    stubNearby();
    // 申请用的是在这台 Hive 里的名字，不是上次加入别人房间时填的
    localStorage.setItem("superhive.username", "rd");
    localStorage.setItem("superhive.remote-join-name", "old-name");
    const remote = fakeRemote();
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} nearby={{ base: "http://hive", authToken: "t" }} />);
    act(() => openJoinDialog());
    fireEvent.click(await screen.findByRole("button", { name: "用 rd 申请加入" }));
    expect(await screen.findByText("438 271")).toBeTruthy();
    expect(remote.join).not.toHaveBeenCalled();

    act(() =>
      emitNearbyEvent({
        type: "nearby.outgoing",
        knocks: [{ ...pendingKnock, status: "approved", url: LINK, allowAgents: false }],
      } as never),
    );
    await waitFor(() => expect(remote.join).toHaveBeenCalledWith({ url: LINK, username: "rd" }));
    expect(remote.inspect).toHaveBeenCalledWith(LINK);
    await waitFor(() => expect(remote.open).toHaveBeenCalledWith(`${ORIGIN}/#kx001`));
  });

  it("批准回来、这台电脑在对方那边已经是别的身份：不自己加入，等人点「换成新身份加入」", async () => {
    stubNearby();
    localStorage.setItem("superhive.username", "rd");
    const remote = fakeRemote({
      inspect: vi.fn(async () => ({
        ...inviteView,
        identity: { ...inviteView.identity, previous: { roomId: "general", username: "alice" } },
      })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} nearby={{ base: "http://hive", authToken: "t" }} />);
    act(() => openJoinDialog());
    fireEvent.click(await screen.findByRole("button", { name: "用 rd 申请加入" }));
    await screen.findByText("438 271");
    act(() =>
      emitNearbyEvent({
        type: "nearby.outgoing",
        knocks: [{ ...pendingKnock, status: "approved", url: LINK, allowAgents: false }],
      } as never),
    );
    const replace = await screen.findByRole("button", { name: "换成新身份加入" });
    expect(screen.getByText(/已经是 # general 的访客（alice）/)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(replace));
    expect(remote.join).not.toHaveBeenCalled();
    fireEvent.click(replace);
    await waitFor(() => expect(remote.join).toHaveBeenCalledWith({ url: LINK, username: "rd" }));
  });

  it("加入失败（比如名字被占）停在面板上，名字定死、不给改", async () => {
    stubNearby();
    const remote = fakeRemote({
      join: vi.fn(async () => ({ status: "failed", code: "USERNAME_TAKEN" })),
    });
    install(remote);
    render(<JoinRemoteHost local={fakeLocal()} nearby={{ base: "http://hive", authToken: "t" }} />);
    act(() => openJoinDialog());
    fireEvent.click(await screen.findByRole("button", { name: "申请加入" }));
    fireEvent.change(screen.getByLabelText(/^你在对方房间里的名字/), { target: { value: "rd" } });
    fireEvent.click(screen.getByRole("button", { name: "发送申请" }));
    await screen.findByText("438 271");
    act(() =>
      emitNearbyEvent({
        type: "nearby.outgoing",
        knocks: [{ ...pendingKnock, status: "approved", url: LINK, allowAgents: false }],
      } as never),
    );
    await waitFor(() => expect(remote.join).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/rd 这个名字在对方房间里已经有人用了/)).toBeTruthy();
    // 批准的就是这个名字：只写出来，没有输入框、没有「改名」
    expect(screen.queryByLabelText(/^你在对方房间里的名字/)).toBeNull();
    expect(screen.queryByRole("button", { name: "改名" })).toBeNull();
    expect(screen.getByText("rd").closest(".join-remote-name-row")).toBeTruthy();
    expect(screen.getByText("对方批准的是这个名字，换不了。")).toBeTruthy();
  });
});

describe("浏览器里（网页版）：由本机 Hive 代查、代加入，点开不用再填名字", () => {
  /** window.open("", "_blank") 先开的空白标签页 */
  function fakeTab() {
    return {
      opener: {} as unknown,
      closed: false,
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
  }
  function guestRooms(overrides: Record<string, unknown> = {}) {
    return {
      list: vi.fn(async () => []),
      inspect: vi.fn(async () => inviteView as unknown),
      join: vi.fn(
        async () => joined({ openUrl: `${ORIGIN}/#kx001?handoff=abcdefghijklmnopqrst` }) as unknown,
      ),
      remember: vi.fn(async () => undefined),
      open: vi.fn(async () => ({
        url: `${ORIGIN}/#kx001?handoff=zzzzzzzzzzzzzzzzzzzz`,
        handoff: true,
      })),
      forget: vi.fn(async () => undefined),
      mentions: vi.fn(async () => []),
      setPushMentions: vi.fn(async () => undefined),
      ...overrides,
    };
  }

  it("粘贴邀请链接：本机 Hive 查邀请；点「加入」那一刻先开空白标签页，加入后跳到带交接码的地址", async () => {
    const tab = fakeTab();
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const api = guestRooms();
    render(<JoinRemoteHost local={fakeLocal({ ownerAccess: true, guestRooms: api })} />);
    await pasteLink();
    expect(await screen.findByText("# 设计评审")).toBeTruthy();
    expect(api.inspect).toHaveBeenCalledWith(LINK);
    expect(screen.getByText("会在新标签页里打开 10.0.0.2:8787 的房间。")).toBeTruthy();
    fireEvent.click(joinButton());
    // 空白页在点击的同一刻开出来（等本机 Hive 回来再开会被拦成弹窗），新标签页拿不到这一页
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    await waitFor(() =>
      expect(tab.location.replace).toHaveBeenCalledWith(
        `${ORIGIN}/#kx001?handoff=abcdefghijklmnopqrst`,
      ),
    );
    expect(api.join).toHaveBeenCalledWith({ url: LINK, username: "alice" });
    expect(tab.close).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    open.mockRestore();
  });

  it("名字被占了：没跳到房间，空白标签页关掉，面板留着改名", async () => {
    const tab = fakeTab();
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const api = guestRooms({
      join: vi.fn(async () => ({ status: "failed", code: "USERNAME_TAKEN" }) as unknown),
    });
    render(<JoinRemoteHost local={fakeLocal({ ownerAccess: true, guestRooms: api })} />);
    await pasteLink();
    await screen.findByText("# 设计评审");
    fireEvent.click(joinButton());
    expect(
      await screen.findByText("alice 这个名字在对方房间里已经有人用了，换一个吧。"),
    ).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
    expect(tab.location.replace).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("对方是老版本：照原来的方式在新标签页打开邀请链接，房间照样记进侧栏", async () => {
    const tab = fakeTab();
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const api = guestRooms({
      inspect: vi.fn(
        async () => ({ ...inviteView, identity: { kind: "unknown", reason: "legacy" } }) as unknown,
      ),
    });
    render(<JoinRemoteHost local={fakeLocal({ ownerAccess: true, guestRooms: api })} />);
    await pasteLink();
    expect(
      await screen.findByText(
        "10.0.0.2:8787 的 Hive 版本较旧，打开后在对方页面上填名字加入；房间会记进侧栏，之后点开由对方页面认出你。",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith(LINK));
    await waitFor(() => expect(api.remember).toHaveBeenCalledWith(LINK));
    expect(api.join).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("查不到的随手一个网址（不带邀请）：照样在新标签页打开，但不记进侧栏", async () => {
    const tab = fakeTab();
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const api = guestRooms({
      inspect: vi.fn(async () => {
        throw new Error("not a hive");
      }),
    });
    render(<JoinRemoteHost local={fakeLocal({ ownerAccess: true, guestRooms: api })} />);
    await pasteLink("https://github.com/x#readme");
    expect(await screen.findByText("没查到这个链接的情况，可以先打开看看。")).toBeTruthy();
    fireEvent.click(joinButton());
    await waitFor(() =>
      expect(tab.location.replace).toHaveBeenCalledWith("https://github.com/x#readme"),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(api.remember).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("房主登录链接不交给本机 Hive：不查，照旧在新标签页打开，由对方页面自己登录", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(fakeTab() as unknown as Window);
    const api = guestRooms();
    render(<JoinRemoteHost local={fakeLocal({ ownerAccess: true, guestRooms: api })} />);
    await pasteLink(`${ORIGIN}/?login=hop_abcdefghijklmnop`);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 900)));
    expect(api.inspect).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("不是房主（本机 Hive 不给用）：和以前一样直接在新标签页打开链接", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const api = guestRooms();
    render(<JoinRemoteHost local={fakeLocal({ ownerAccess: false, guestRooms: api })} />);
    await pasteLink();
    fireEvent.click(await screen.findByRole("button", { name: "加入" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(LINK, "_blank", "noopener,noreferrer"));
    expect(api.inspect).not.toHaveBeenCalled();
    open.mockRestore();
  });
});
