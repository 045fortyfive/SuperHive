// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailFlags, MailMessageView, MailNotice } from "@superhive/protocol";
import { storedMailRemoteImagesKey } from "./app-storage";
import { emitMailFlagsChanged } from "./mail-api";
import { LiveMailNoticeCard } from "./mail-notice";
import { MailFlagStore, MailImagesSetting, MailReaderProvider } from "./mail-reader";

/**
 * 卡片上的「看全文」、已读 / 星标和阅读视图：用假的 /api/mail 接口，标记以「服务器」上的为准。
 * 服务端那一半（只读打开收件箱、写回 \Seen / \Flagged、访客 403）在 apps/server 的 mailbox.test.ts 里测
 */

const MAILBOX = "00000000-0000-4000-8000-000000050000";
const at = "2026-12-03T06:00:00.000Z";

function view(id: string, patch: Partial<MailMessageView> = {}): MailMessageView {
  return {
    mailbox: "rd@qq.com",
    id,
    validity: "7",
    fromName: "张伟",
    fromAddress: "zhangwei@163.com",
    to: ["rd@qq.com"],
    cc: [],
    subject: `主题 ${id}`,
    date: at,
    seen: false,
    flagged: false,
    forged: false,
    text: `第 ${id} 封的正文`,
    attachments: [],
    ...patch,
  };
}

type Server = {
  flags: Map<string, MailFlags | null>;
  views: Map<string, MailMessageView>;
  calls: Array<{ method: string; path: string; body?: unknown }>;
  /** 下一次改标记失败 */
  failNextSet?: boolean;
};

let server: Server;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), "http://hive.test");
  const method = init.method ?? "GET";
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  server.calls.push({ method, path: `${url.pathname}${url.search}`, ...(body ? { body } : {}) });
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.pathname === "/api/mail") {
    return Promise.resolve(
      json(200, { enabled: true, mailboxes: [{ id: MAILBOX, address: "rd@qq.com" }] }),
    );
  }
  if (parts[2] !== MAILBOX) return Promise.resolve(json(404, { error: "no" }));
  if (parts[3] === "flags") {
    const ids = url.searchParams.get("ids")!.split(",");
    return Promise.resolve(
      json(200, {
        validity: "7",
        flags: Object.fromEntries(ids.map((id) => [id, server.flags.get(id) ?? null])),
      }),
    );
  }
  const id = parts[4]!;
  if (parts[5] === "flags") {
    if (server.failNextSet) {
      server.failNextSet = false;
      return Promise.resolve(json(502, { error: "邮箱服务器没响应", code: "MAIL_FAILED" }));
    }
    const current = server.flags.get(id);
    if (!current)
      return Promise.resolve(json(404, { error: "没了", code: "MAIL_MESSAGE_NOT_FOUND" }));
    const next = { ...current, ...(body as Partial<MailFlags>) };
    delete (next as { validity?: string }).validity;
    server.flags.set(id, next);
    return Promise.resolve(json(200, next));
  }
  const found = server.views.get(id);
  if (!found || !server.flags.get(id))
    return Promise.resolve(
      json(410, {
        error: "邮箱服务器重建过收件箱，这条提醒里的邮件对不上了，请到邮箱里找这封信。",
        code: "MAIL_MESSAGE_MOVED",
      }),
    );
  return Promise.resolve(json(200, { ...found, ...server.flags.get(id)! }));
}

beforeEach(() => {
  server = { flags: new Map(), views: new Map(), calls: [] };
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  window.history.replaceState(null, "", "/#build");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem(storedMailRemoteImagesKey);
});

function notice(ids: string[], patch: Partial<MailNotice> = {}): MailNotice {
  return {
    mailbox: "rd@qq.com",
    validity: "7",
    mails: ids.map((id) => ({
      id,
      fromName: "张伟",
      fromAddress: "zhangwei@163.com",
      subject: `主题 ${id}`,
      date: at,
      snippet: `第 ${id} 封的摘要`,
    })),
    ...patch,
  };
}

function renderCards(
  notices: MailNotice[],
  options: { enabled?: boolean; provider?: boolean } = {},
) {
  const cards = notices.map((item, index) => (
    <section key={index} data-testid={`card-${index}`}>
      <LiveMailNoticeCard notice={item} timeOptions={{ now: new Date() }} interactive />
    </section>
  ));
  if (options.provider === false) return render(<>{cards}</>);
  return render(
    <MailReaderProvider base="" token="owner-token" enabled={options.enabled ?? true}>
      {cards}
    </MailReaderProvider>,
  );
}

const starOn = (button: HTMLElement) =>
  button.querySelector(".mail-star-icon")!.classList.contains("on");
const flagCalls = () => server.calls.filter((call) => call.path.includes("/flags?"));
const setCalls = () => server.calls.filter((call) => call.method === "POST");

describe("访客、没开阅读视图时", () => {
  it("卡片照旧只有摘要：没有看全文、已读 / 星标，也不去查邮箱", async () => {
    server.flags.set("10", { seen: false, flagged: false });
    for (const options of [{ provider: false }, { enabled: false }]) {
      const result = renderCards([notice(["10"]), notice(["11", "12"])], options);
      await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
      expect(result.queryByText("看全文")).toBeNull();
      expect(result.queryByRole("button", { name: /星标/ })).toBeNull();
      expect(result.queryByRole("button", { name: /^看全文/ })).toBeNull();
      expect(result.queryByText("未读")).toBeNull();
      result.unmount();
    }
    expect(server.calls).toEqual([]);
  });
});

describe("房主看到的卡片", () => {
  it("同一邮箱的几张卡片合成一次查询；未读写成「未读」、星标按下、已经不在收件箱的写明", async () => {
    server.flags.set("10", { seen: false, flagged: true });
    server.flags.set("11", { seen: true, flagged: false });
    // 12 已经不在收件箱
    renderCards([notice(["10"]), notice(["11", "12"])]);
    const single = await screen.findByTestId("card-0");
    await within(single).findByText("未读");
    expect(within(single).getByRole("button", { name: "标为已读" })).toBeTruthy();
    // 加了星：按钮写「取消星标」，星是实心的
    expect(starOn(within(single).getByRole("button", { name: "取消星标" }))).toBe(true);
    const many = screen.getByTestId("card-1");
    await within(many).findByText("已不在收件箱");
    // 已读的那行：空心圆点写「标为未读」；不在了的那行不能点开
    expect(within(many).getByRole("button", { name: "标为未读" })).toBeTruthy();
    expect(within(many).getByRole("button", { name: "看全文：主题 11" })).toBeTruthy();
    expect(within(many).queryByRole("button", { name: "看全文：主题 12" })).toBeNull();
    expect(flagCalls()).toEqual([
      { method: "GET", path: `/api/mail/${MAILBOX}/flags?ids=10,11,12&validity=7` },
    ]);
  });

  it("点星标先在界面上改，写回服务器后以它为准；失败就改回去并写明原因", async () => {
    server.flags.set("10", { seen: true, flagged: false });
    renderCards([notice(["10"])]);
    const star = await screen.findByRole("button", { name: "加星标" });
    await waitFor(() => expect(star.hasAttribute("disabled")).toBe(false));
    expect(starOn(star)).toBe(false);
    fireEvent.click(star);
    expect(starOn(screen.getByRole("button", { name: "取消星标" }))).toBe(true);
    await waitFor(() => expect(server.flags.get("10")).toEqual({ seen: true, flagged: true }));
    expect(setCalls()).toEqual([
      {
        method: "POST",
        path: `/api/mail/${MAILBOX}/messages/10/flags`,
        body: { flagged: true, validity: "7" },
      },
    ]);

    server.failNextSet = true;
    const unstar = await screen.findByRole("button", { name: "取消星标" });
    await waitFor(() => expect(unstar.hasAttribute("disabled")).toBe(false));
    fireEvent.click(unstar);
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "邮箱服务器没响应");
    // 改回去了：服务器上还是加了星
    expect(starOn(screen.getByRole("button", { name: "取消星标" }))).toBe(true);
    expect(server.flags.get("10")).toEqual({ seen: true, flagged: true });
  });

  it("整个邮箱的已读被整批改了（「全部标为已读」、撤销、Agent）：卡片马上重新查，不等一分钟；别的邮箱不查", async () => {
    server.flags.set("10", { seen: false, flagged: false });
    server.flags.set("11", { seen: false, flagged: false });
    renderCards([notice(["10"]), notice(["11"])]);
    await waitFor(() => expect(screen.getAllByText("未读")).toHaveLength(2));
    expect(flagCalls()).toHaveLength(1);

    emitMailFlagsChanged("other@163.com");
    await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(flagCalls()).toHaveLength(1);

    server.flags.set("10", { seen: true, flagged: false });
    server.flags.set("11", { seen: true, flagged: false });
    act(() => emitMailFlagsChanged("RD@qq.com"));
    await waitFor(() => expect(screen.queryByText("未读")).toBeNull());
    // 按卡片原来的 UIDVALIDITY 合成一次查询
    expect(flagCalls().at(-1)).toEqual({
      method: "GET",
      path: `/api/mail/${MAILBOX}/flags?ids=10,11&validity=7`,
    });
    expect(flagCalls()).toHaveLength(2);
  });

  it("多封的「全部标为已读」只改还没读的", async () => {
    server.flags.set("11", { seen: false, flagged: false });
    server.flags.set("12", { seen: true, flagged: false });
    server.flags.set("13", { seen: false, flagged: false });
    renderCards([notice(["11", "12", "13"])]);
    fireEvent.click(await screen.findByRole("button", { name: "全部标为已读" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "全部标为已读" })).toBeNull());
    await waitFor(() => expect(setCalls()).toHaveLength(2));
    expect(setCalls().map((call) => call.path)).toEqual([
      `/api/mail/${MAILBOX}/messages/11/flags`,
      `/api/mail/${MAILBOX}/messages/13/flags`,
    ]);
    expect(server.flags.get("13")).toEqual({ seen: true, flagged: false });
  });
});

describe("阅读视图", () => {
  it("看全文：弹层里显示整封；没读的打开就标成已读，卡片跟着变；还能再标为未读", async () => {
    server.flags.set("10", { seen: false, flagged: false });
    server.views.set(
      "10",
      view("10", {
        cc: ["李娜 <lina@corp.example.com>", "王芳 <wf@corp.example.com>", "a@x.com", "b@x.com"],
        text: "正文第一行\n线上参会：https://meeting.example.com/dm/8X\n\nOn Tue, Dec 2, 2026 rd <rd@qq.com> wrote:\n> 原文",
        attachments: [{ index: 0, name: "PRD.pdf", contentType: "application/pdf", size: 2048 }],
      }),
    );
    renderCards([notice(["10"])]);
    const card = await screen.findByTestId("card-0");
    await within(card).findByText("未读");
    fireEvent.click(within(card).getByRole("button", { name: "看全文" }));
    const dialog = await screen.findByRole("dialog", { name: "主题 10" });
    await within(dialog).findByText(/正文第一行/);
    // 链接能点、新标签页打开；引用的原文先收起来
    const link = within(dialog).getByRole("link", { name: "https://meeting.example.com/dm/8X" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(within(dialog).queryByText(/> 原文/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "显示引用的原文" }));
    expect(within(dialog).getByText(/> 原文/)).toBeTruthy();
    // 抄送超过 3 个先收起
    expect(within(dialog).getByRole("button", { name: "等 4 人" })).toBeTruthy();
    expect(within(dialog).getByText("PRD.pdf")).toBeTruthy();
    // 打开就标成已读（写回服务器），卡片上的「未读」没了
    await waitFor(() => expect(server.flags.get("10")).toEqual({ seen: true, flagged: false }));
    await waitFor(() => expect(within(card).queryByText("未读")).toBeNull());
    fireEvent.click(await within(dialog).findByRole("button", { name: "标为未读" }));
    await waitFor(() => expect(server.flags.get("10")).toEqual({ seen: false, flagged: false }));
    await within(card).findByText("未读");
    // 关上之后不会再自动标成已读
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(setCalls().map((call) => call.body)).toEqual([
      { seen: true, validity: "7" },
      { seen: false, validity: "7" },
    ]);
  });

  it("HTML 邮件：放进不许脚本的 sandbox iframe，脚本、事件属性洗掉；远程图片默认直接加载，不给提示条", async () => {
    server.flags.set("20", { seen: true, flagged: false });
    server.views.set(
      "20",
      view("20", {
        html: '<p onclick="alert(1)">Hi</p><script>parent.hacked=1</script><img src="https://track.example.com/p.gif"><a href="https://example.com/x">x</a>',
      }),
    );
    renderCards([notice(["20"])]);
    fireEvent.click(await screen.findByRole("button", { name: "看全文" }));
    const dialog = await screen.findByRole("dialog");
    const frame = (await within(dialog).findByTitle("主题 20")) as HTMLIFrameElement;
    const sandbox = frame.getAttribute("sandbox")!;
    // 不许脚本、表单、顶层跳转（allow-same-origin 只为量正文高度，有它就绝不能再有 allow-scripts）
    expect(sandbox).not.toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-forms");
    expect(sandbox).not.toContain("allow-top-navigation");
    const srcdoc = frame.getAttribute("srcdoc")!;
    expect(srcdoc).not.toContain("<script");
    expect(srcdoc).not.toContain("onclick");
    expect(srcdoc).toContain('target="_blank"');
    expect((window as unknown as { hacked?: number }).hacked).toBeUndefined();
    expect(srcdoc).toContain("https://track.example.com/p.gif");
    expect(srcdoc).toContain("img-src data: https: http:");
    expect(within(dialog).queryByRole("note")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "显示图片" })).toBeNull();
    // 已经读过的不会再写一次已读
    expect(setCalls()).toEqual([]);
  });

  it("关掉「自动显示邮件里的图片」：远程图片不加载、给提示条；点「显示图片」只对这一封、这一次", async () => {
    localStorage.setItem(storedMailRemoteImagesKey, "false");
    server.flags.set("21", { seen: true, flagged: false });
    server.views.set(
      "21",
      view("21", {
        html: '<p style="background:url(https://cdn.example.com/bg.png)">Hi</p><img src="https://track.example.com/p.gif">',
      }),
    );
    renderCards([notice(["21"])]);
    fireEvent.click(await screen.findByRole("button", { name: "看全文" }));
    let dialog = await screen.findByRole("dialog");
    const srcdoc = (await within(dialog).findByTitle("主题 21")).getAttribute("srcdoc")!;
    expect(srcdoc).not.toContain("track.example.com");
    expect(srcdoc).toContain("img-src data:;");
    expect(within(dialog).getByRole("note").textContent).toContain(
      "为防追踪，没加载信里的远程图片（2 处）。",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "显示图片" }));
    const shown = within(dialog).getByTitle("主题 21").getAttribute("srcdoc")!;
    expect(shown).toContain("https://track.example.com/p.gif");
    expect(shown).toContain("img-src data: https: http:");
    expect(within(dialog).queryByRole("note")).toBeNull();
    // 设置没被改；关上再打开，还是先不加载
    expect(localStorage.getItem(storedMailRemoteImagesKey)).toBe("false");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "看全文" }));
    dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: "显示图片" });
    expect(within(dialog).getByTitle("主题 21").getAttribute("srcdoc")).not.toContain(
      "track.example.com",
    );
  });

  it("发件人可能伪造：开关开着也不自动加载远程图片，提示条写明原因；点「仍然显示」才加载，链接照旧关着", async () => {
    server.flags.set("22", { seen: true, flagged: false });
    server.views.set(
      "22",
      view("22", {
        forged: true,
        html: '<img src="https://paypa1.example.com/open?u=rd" width="1" height="1"><a href="https://paypa1.example.com/verify">立即验证</a>',
      }),
    );
    renderCards([notice(["22"])]);
    fireEvent.click(await screen.findByRole("button", { name: "看全文" }));
    const dialog = await screen.findByRole("dialog");
    const srcdoc = (await within(dialog).findByTitle("主题 22")).getAttribute("srcdoc")!;
    expect(srcdoc).not.toContain("paypa1.example.com/open");
    expect(srcdoc).toContain("img-src data:;");
    const notes = within(dialog).getAllByRole("note");
    expect(notes.map((note) => note.textContent)).toEqual([
      expect.stringContaining("发件人可能是伪造的"),
      "这封信可能是钓鱼，没加载远程图片（1 处）：一加载，对方就知道这个地址有人在看。仍然显示",
    ]);
    expect(within(dialog).queryByRole("button", { name: "显示图片" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "仍然显示" }));
    const shown = within(dialog).getByTitle("主题 22").getAttribute("srcdoc")!;
    expect(shown).toContain("https://paypa1.example.com/open?u=rd");
    expect(shown).toContain("img-src data: https: http:");
    expect(shown).not.toContain('href="https://paypa1.example.com/verify"');
    expect(within(dialog).getAllByRole("note")).toHaveLength(1);
  });

  it("设置里的开关：默认开，改了记在这个浏览器里，开着的信当场跟着变；访客看不到这个开关", async () => {
    server.flags.set("23", { seen: true, flagged: false });
    server.views.set("23", view("23", { html: '<img src="https://cdn.example.com/a.png">' }));
    const { unmount } = render(
      <MailReaderProvider base="" token="owner-token" enabled>
        <MailImagesSetting />
        <LiveMailNoticeCard notice={notice(["23"])} timeOptions={{ now: new Date() }} interactive />
      </MailReaderProvider>,
    );
    const toggle = screen.getByRole("switch", { name: /^自动显示邮件里的图片/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem(storedMailRemoteImagesKey)).toBe("false");
    fireEvent.click(await screen.findByRole("button", { name: "看全文" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: "显示图片" });
    // 打开着信再把开关打开：不用点，图片直接加载
    fireEvent.click(toggle);
    expect(localStorage.getItem(storedMailRemoteImagesKey)).toBe("true");
    await waitFor(() =>
      expect(within(dialog).getByTitle("主题 23").getAttribute("srcdoc")).toContain(
        "https://cdn.example.com/a.png",
      ),
    );
    expect(within(dialog).queryByRole("button", { name: "显示图片" })).toBeNull();
    unmount();
    render(
      <MailReaderProvider base="" token="guest-token" enabled={false}>
        <MailImagesSetting />
      </MailReaderProvider>,
    );
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("飞书卡片带来的地址：打开那封，再把参数从地址栏去掉；邮件对不上时写明原因、不给重试", async () => {
    server.flags.set("30", null);
    window.history.replaceState(
      null,
      "",
      "/?openMail=30&openMailbox=rd%40qq.com&openMailV=7#build",
    );
    renderCards([]);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveProperty(
      "textContent",
      "邮箱服务器重建过收件箱，这条提醒里的邮件对不上了，请到邮箱里找这封信。",
    );
    expect(within(dialog).queryByRole("button", { name: "重试" })).toBeNull();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#build");
    expect(server.calls.map((call) => call.path)).toContain(
      `/api/mail/${MAILBOX}/messages/30?validity=7`,
    );
  });
});

describe("MailFlagStore", () => {
  it("一分钟内查过的不再查；查到的是 null（不在收件箱）也算查过", async () => {
    let now = 1_000;
    const flags = vi.fn(async (_mailbox: string, ids: string[]) => ({
      validity: "7",
      flags: Object.fromEntries(
        ids.map((id) => [id, id === "2" ? null : { seen: true, flagged: false }]),
      ),
    }));
    const store = new MailFlagStore({
      mailboxes: async () => [{ id: MAILBOX, address: "rd@qq.com" }],
      flags,
      setFlags: vi.fn(),
      now: () => now,
    });
    await store.loadMailboxes();
    store.request("rd@qq.com", ["1", "2"], "7");
    await waitFor(() => expect(store.state("rd@qq.com", "2").loading).toBe(false));
    expect(store.state("rd@qq.com", "2").flags).toBeNull();
    store.request("RD@qq.com", ["1", "2"], "7");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(flags).toHaveBeenCalledTimes(1);
    now += 61_000;
    store.request("rd@qq.com", ["1"], "7");
    await waitFor(() => expect(flags).toHaveBeenCalledTimes(2));
  });
});
