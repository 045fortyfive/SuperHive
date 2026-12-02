// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, MailNotice } from "@superhive/protocol";
import { MessageList } from "./message-list";
import { mailHandOffLines, mailNoticeOf, mailPlainText, splitSender } from "./mail-notice";
import { buildQuoteBlock } from "./message-quote";
import { buildShareMarkdown } from "./share";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));

afterEach(cleanup);
const at = "2026-12-02T04:00:00.000Z";
const base: ChatMessage = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  seq: 1,
  senderId: "rd",
  senderName: "rd",
  senderType: "human",
  content: "",
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
};

function props(
  messages: ChatMessage[],
  overrides: Partial<ComponentProps<typeof MessageList>> = {},
): ComponentProps<typeof MessageList> {
  type Props = ComponentProps<typeof MessageList>;
  return {
    scroll: {
      messageListRef: { current: null },
      messageScrollContentRef: { current: null },
      messagesEndRef: { current: null },
      setShadowHost: vi.fn(),
      setScrollContentElement: vi.fn(),
      handleMessageListScroll: vi.fn(),
      captureScrollAnchor: vi.fn(),
    } as unknown as Props["scroll"],
    win: {
      hiddenCount: 0,
      earlierTopicCount: 0,
      timeline: messages.map((message) => ({ message, grouped: false, newDay: false })),
    } as Props["win"],
    jump: {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(),
      locateMessage: vi.fn(),
      flashOrigin: vi.fn(),
      flash: { messageIds: new Set(), invocationIds: new Set() },
    } as unknown as Props["jump"],
    share: {
      shareMode: false,
      selectedMessageIds: new Set(),
      toggleMessageSelected: vi.fn(),
    } as unknown as Props["share"],
    composer: { textareaRef: { current: null } } as Props["composer"],
    actions: {
      pendingAnswers: new Set(),
      cancelInvocation: vi.fn(),
    } as unknown as Props["actions"],
    messages,
    messagesLoaded: true,
    currentRoomName: "general",
    currentRoomId: "general",
    currentRoomWorkspace: undefined,
    username: "rd",
    guest: undefined,
    isOwner: true,
    base: "",
    authToken: undefined,
    connectionState: "online",
    participants: [],
    invocations: new Map(),
    traces: new Map(),
    pendingApprovals: new Set([messages[0]!.id]),
    agentAvatarByName: new Map(),
    timeFormat: "24h",
    openMachineIds: new Set(),
    setOpenMachineIds: vi.fn(),
    openSenderMenu: vi.fn(),
    openContextMenu: vi.fn(),
    locateMessageFromMarkdown: vi.fn(),
    dockPreview: vi.fn(),
    setRetryModelFor: vi.fn(),
    localAgentFor: () => undefined,
    openAgentTerminal: vi.fn(),
    canViewWorkspace: false,
    openWorkspaceFor: vi.fn(),
    ...overrides,
  };
}

describe("邮件相关的消息", () => {
  it("新邮件提醒原样显示：主题里的图片不加载、链接不可点，原文看得见", async () => {
    const content = [
      "📬 bot@qq.com 收到新邮件",
      "发件人：Boss <boss@example.com>",
      "主题：![](https://track.example/p.png) 请 [验证账号](https://phish.example/login)",
      "",
      "要处理就 @ 一个 Agent，让它用 hive_mail_read 读这封（mailbox=bot@qq.com，id=42）。",
    ].join("\n");
    const markdown: ChatMessage = { ...base, id: "00000000-0000-4000-8000-000000000002", content };
    const notice: ChatMessage = { ...base, kind: "mail", content };
    // 对照：同样的文字当普通消息会渲染出图片和链接
    const plain = render(<MessageList {...props([markdown])} />);
    expect(await screen.findByRole("link", { name: "验证账号" })).toBeTruthy();
    expect(plain.container.querySelector("img")).not.toBeNull();
    plain.unmount();

    const view = render(<MessageList {...props([notice])} />);
    const article = view.container.querySelector("article")!;
    expect(within(article).getByText("新邮件")).toBeTruthy();
    expect(article.querySelector("img")).toBeNull();
    expect(article.querySelector("a")).toBeNull();
    // 拼不出卡片（没有结构化内容）：原样显示，只是最后那句给 Agent 的话不给人看
    const body = article.querySelector(".message-plain")!;
    expect(body.textContent).toBe(content.slice(0, content.lastIndexOf("\n\n")));
    expect(article.textContent).not.toContain("hive_mail_read");
    // 以房主名义发出，但不放进右边自己的气泡
    expect(article.classList.contains("own")).toBe(false);
    expect(article.classList.contains("mail-notice")).toBe(true);
  });

  it("代发邮件的申请：链接定义、超长收件人都原样看得见，不折叠", async () => {
    const recipients = Array.from(
      { length: 20 },
      (_, index) => `${"x".repeat(60)}${index}@example.com`,
    ).join(", ");
    const lines = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 行`);
    const content = [
      "@rd helper 想用 bot@qq.com 发一封邮件，框里就是会发出去的全部内容：",
      "```",
      `收件人：${recipients}`,
      "主题：Re: 明天的会",
      "",
      ...lines,
      "[x]: https://evil.example/?leak=SECRET",
      "[//]: # (藏起来的一行)",
      "```",
      "",
      "点「允许」才会发出；24 小时内没人批就作废。",
    ].join("\n");
    const approval: ChatMessage = {
      ...base,
      senderId: "helper",
      senderName: "helper",
      senderType: "agent",
      content,
      question: {
        options: [
          { key: "A", label: "允许" },
          { key: "B", label: "拒绝" },
        ],
        multiple: false,
      },
      approval: { requestId: "00000000-0000-4000-8000-0000000000aa", tool: "hive_mail_send" },
    };
    const view = render(<MessageList {...props([approval])} />);
    const code = await within(view.container).findByText(/leak=SECRET/, { selector: "code" });
    expect(code.textContent).toContain("[x]: https://evil.example/?leak=SECRET");
    expect(code.textContent).toContain("[//]: # (藏起来的一行)");
    expect(code.textContent).toContain(recipients);
    expect(code.textContent).toContain("第 30 行");
    // 申请比折叠阈值长也不折叠：批之前要看完
    expect(screen.queryByRole("button", { name: /展开全文/ })).toBeNull();
    expect(view.container.querySelector(".message-collapsible")).toBeNull();
    expect(screen.getByRole("button", { name: /允许/ })).toBeTruthy();
  });
});

const google: MailNotice = {
  mailbox: "rd@qq.com",
  mails: [
    {
      id: "38270",
      fromName: "Google",
      fromAddress: "no-reply@accounts.google.com",
      subject: "![](https://track.example/p.png) 请 [验证账号](https://phish.example/login)",
      snippet: "This is a copy of a security alert sent to chicfed@gmail.com. https://evil.example",
      date: at,
      hasAttachments: true,
    },
  ],
};
const noticeContent = [
  "📬 rd@qq.com 收到新邮件",
  "发件人：Google <no-reply@accounts.google.com>",
  "主题：…",
  "",
  "要处理就 @ 一个 Agent，让它用 hive_mail_read 读这封（mailbox=rd@qq.com，id=38270）。",
].join("\n");
const mailMessage = (patch: Partial<ChatMessage> = {}): ChatMessage => ({
  ...base,
  id: "00000000-0000-4000-8000-000000000010",
  seq: 10,
  kind: "mail",
  content: noticeContent,
  mail: google,
  ...patch,
});
const agentParticipant = {
  id: "00000000-0000-4000-8000-0000000000a1",
  roomId: "general",
  username: "rd-claude",
  type: "agent" as const,
  status: "online" as const,
  joinedAt: at,
  lastSeenAt: at,
};

describe("新邮件提醒的邮件卡片", () => {
  it("单封：发件人名字和地址分开、主题、摘要、附件标记；外人写的字只当纯文本，不加载图片、链接不可点", () => {
    const view = render(<MessageList {...props([mailMessage()])} />);
    const article = view.container.querySelector("article")!;
    expect(article.classList.contains("own")).toBe(false);
    const card = article.querySelector(".mail-card")!;
    expect(within(card as HTMLElement).getByText("Google")).toBeTruthy();
    expect(within(card as HTMLElement).getByText("no-reply@accounts.google.com")).toBeTruthy();
    expect(card.querySelector(".mail-subject")!.textContent).toBe(google.mails[0]!.subject);
    expect(card.querySelector(".mail-snippet")!.textContent).toBe(google.mails[0]!.snippet);
    expect(within(card as HTMLElement).getByRole("img", { name: "有附件" })).toBeTruthy();
    // 头像是首字母，不从外面拉图片
    expect(card.querySelector(".mail-avatar")!.textContent).toBe("G");
    expect(article.querySelector("img")).toBeNull();
    expect(article.querySelector("a")).toBeNull();
    expect(article.textContent).not.toContain("hive_mail_read");
    // 标题行写明是新邮件、收件邮箱
    expect(within(article).getByText("新邮件")).toBeTruthy();
    expect(within(article).getByText("rd@qq.com")).toBeTruthy();
    expect(article.querySelector(".mail-card-alert")).toBeNull();
  });

  it("发件人认证失败的：卡片顶上单独一条醒目的警告", () => {
    const forged: MailNotice = {
      ...google,
      mails: [{ ...google.mails[0]!, forged: true }],
    };
    const view = render(<MessageList {...props([mailMessage({ mail: forged })])} />);
    const alert = within(view.container).getByRole("note");
    expect(alert.textContent).toContain("发件人可能是伪造的");
    expect(view.container.querySelector(".mail-card.forged")).not.toBeNull();
  });

  it("多封：紧凑列表，新到的在前，最多 10 行，其余写成「还有 N 封」，伪造的那行标出来", () => {
    const mails = Array.from({ length: 10 }, (_, index) => ({
      id: String(200 - index),
      fromName: `发件人${index}`,
      fromAddress: `s${index}@example.com`,
      subject: index === 3 ? "" : `主题 ${index}`,
      date: at,
      ...(index === 2 ? { forged: true } : {}),
    }));
    const view = render(
      <MessageList {...props([mailMessage({ mail: { mailbox: "rd@qq.com", mails, more: 2 } })])} />,
    );
    const rows = view.container.querySelectorAll(".mail-row");
    expect(rows).toHaveLength(10);
    expect(rows[0]!.textContent).toContain("发件人0");
    expect(rows[3]!.textContent).toContain("（无主题）");
    expect(rows[2]!.classList.contains("forged")).toBe(true);
    expect(
      within(rows[2] as HTMLElement).getByRole("img", { name: "发件人可能是伪造的" }),
    ).toBeTruthy();
    expect(within(view.container).getByText("还有 2 封")).toBeTruthy();
    expect(within(view.container).getByText("12 封新邮件")).toBeTruthy();
    expect(within(view.container).getByRole("note").textContent).toContain(
      "1 封的发件人可能是伪造的",
    );
  });

  it("「交给 Agent」：引用这条提醒进输入框、@ 主 Agent，引用里带着邮箱和邮件 id", () => {
    const quoteMessage = vi.fn();
    const message = mailMessage();
    render(
      <MessageList
        {...props([message], {
          participants: [agentParticipant],
          composer: {
            textareaRef: { current: null },
            quoteMessage,
            leadAgent: "rd-claude",
          } as unknown as ComponentProps<typeof MessageList>["composer"],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /交给 rd-claude/ }));
    expect(quoteMessage).toHaveBeenCalledWith(expect.objectContaining({ id: message.id }), {
      excerpt: mailHandOffLines(google),
      mention: "rd-claude",
    });
    const block = buildQuoteBlock({
      seq: message.seq,
      senderName: "rd",
      content: message.content,
      excerpt: mailHandOffLines(google),
    });
    expect(block).toContain("> #10 · rd");
    expect(block).toContain("邮箱 rd@qq.com，邮件 id 38270");
    // 主题里的 Markdown 链接、图片在引用里只剩文字：引用卡片拆不出来时也不会变成链接、加载图片
    expect(block).not.toContain("](");
    expect(block).toContain("请 验证账号");
  });

  it("没设主 Agent 时只引用、不 @；访客不能 @ Agent、分享模式里都不显示「交给 Agent」", () => {
    const quoteMessage = vi.fn();
    const composer = {
      textareaRef: { current: null },
      quoteMessage,
    } as unknown as ComponentProps<typeof MessageList>["composer"];
    const view = render(<MessageList {...props([mailMessage()], { composer })} />);
    fireEvent.click(screen.getByRole("button", { name: /交给 Agent/ }));
    expect(quoteMessage).toHaveBeenCalledWith(expect.anything(), {
      excerpt: mailHandOffLines(google),
    });
    view.unmount();

    const guestView = render(
      <MessageList
        {...props([mailMessage()], {
          composer,
          guest: { allowAgents: false } as ComponentProps<typeof MessageList>["guest"],
        })}
      />,
    );
    expect(guestView.container.querySelector(".mail-card")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /交给/ })).toBeNull();
    guestView.unmount();

    const shareView = render(
      <MessageList
        {...props([mailMessage()], {
          composer,
          share: {
            shareMode: true,
            selectedMessageIds: new Set(),
            toggleMessageSelected: vi.fn(),
          } as unknown as ComponentProps<typeof MessageList>["share"],
        })}
      />,
    );
    expect(shareView.container.querySelector(".mail-card")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /交给/ })).toBeNull();
  });

  it("撤回后的提醒不画卡片", () => {
    const view = render(
      <MessageList {...props([mailMessage({ content: "", deletedAt: at, mail: undefined })])} />,
    );
    expect(view.container.querySelector(".mail-card")).toBeNull();
    expect(within(view.container).getByText("你撤回了一条消息")).toBeTruthy();
  });
});

describe("改版前存下的新邮件提醒", () => {
  it("单封的从结构化文案的参数里拼出卡片；没主题时写的「-」当成没主题", () => {
    const legacy: ChatMessage = {
      ...base,
      kind: "mail",
      content: noticeContent,
      text: {
        key: "mail.notice",
        params: {
          mailbox: "rd@qq.com",
          id: "38190",
          from: '"Cloudflare" <noreply@notify.cloudflare.com>',
          forged: { key: "mail.noticeForged" },
          subject: "-",
          snippet: "\n\nYour SSL/TLS certificate has been renewed.",
        },
      },
    };
    expect(mailNoticeOf(legacy)).toEqual({
      mailbox: "rd@qq.com",
      mails: [
        {
          id: "38190",
          fromName: "Cloudflare",
          fromAddress: "noreply@notify.cloudflare.com",
          subject: "",
          snippet: "Your SSL/TLS certificate has been renewed.",
          forged: true,
        },
      ],
    });
    const view = render(<MessageList {...props([legacy])} />);
    expect(view.container.querySelector(".mail-card.forged")).not.toBeNull();
    expect(within(view.container).getByText("（无主题）")).toBeTruthy();
  });

  it("多封的每行都认得出才拼成卡片，有一行对不上就退回原文（不带给 Agent 的那句）", () => {
    const lines = [
      "…（+3）",
      "38180 · GitHub <notifications@github.com> · [rd/SuperHive] 1 new commit · main",
      "⚠️ 38181 · 李娜 · 财务 <lina@corp.example.com> · 回复：报销单",
      "38182 · bot@example.com · -",
    ].join("\n");
    const many: ChatMessage = {
      ...base,
      kind: "mail",
      content: `📬 rd@qq.com 收到 6 封新邮件：\n${lines}\n\n要处理就 @ 一个 Agent，让它用 hive_mail_read 读（mailbox=rd@qq.com，id 在每行开头）。`,
      text: { key: "mail.noticeMany", params: { mailbox: "rd@qq.com", count: 6, lines } },
    };
    expect(mailNoticeOf(many)).toEqual({
      mailbox: "rd@qq.com",
      more: 3,
      mails: [
        { id: "38182", fromAddress: "bot@example.com", subject: "" },
        {
          id: "38181",
          fromName: "李娜 · 财务",
          fromAddress: "lina@corp.example.com",
          subject: "回复：报销单",
          forged: true,
        },
        {
          id: "38180",
          fromName: "GitHub",
          fromAddress: "notifications@github.com",
          subject: "[rd/SuperHive] 1 new commit · main",
        },
      ],
    });
    const broken: ChatMessage = {
      ...many,
      text: {
        key: "mail.noticeMany",
        params: {
          mailbox: "rd@qq.com",
          count: 2,
          lines: "38180 · 没有地址的发件人 · 主题\n38181 · a@b.com · x",
        },
      },
    };
    expect(mailNoticeOf(broken)).toBeUndefined();
    const view = render(<MessageList {...props([broken])} />);
    expect(view.container.querySelector(".mail-card")).toBeNull();
    expect(view.container.querySelector(".message-plain")!.textContent).toBe(
      mailPlainText(broken.content),
    );
    expect(view.container.textContent).not.toContain("hive_mail_read");
    expect(within(view.container).getByText("2 封新邮件")).toBeTruthy();
  });

  it("发件人拆名字和地址；分享成 Markdown 时也不带给 Agent 的那句", () => {
    expect(splitSender("Google <no-reply@accounts.google.com>")).toEqual({
      fromName: "Google",
      fromAddress: "no-reply@accounts.google.com",
    });
    expect(splitSender("a@b.com")).toEqual({ fromAddress: "a@b.com" });
    expect(splitSender("只有名字")).toEqual({ fromName: "只有名字" });
    const markdown = buildShareMarkdown([mailMessage()], "general");
    expect(markdown).toContain("📬 rd@qq.com 收到新邮件");
    expect(markdown).not.toContain("hive_mail_read");
  });
});
