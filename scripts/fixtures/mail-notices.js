/* global window, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身：房间里的「📬 新邮件」提醒画成邮件卡片的样子。沙箱不连邮箱，这里在房间快照里塞进几条提醒：
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --room build \
//     --init-script scripts/fixtures/mail-notices.js --height 2400
// 有 Google 安全提醒、GitGuardian（摘要是清洗过的样子）、带附件的中文邮件、超长主题和发件人、
// 发件人认证失败（伪造）的，一次 3 封、一次 12 封（只列 10 封，其余写「还有 2 封」），
// 以及改版前存下的旧提醒（只有 text 参数，没有 mail 字段）：单封的从参数拼成卡片，多封的逐行解析也拼成卡片
// （有一行解析不了才退回原文）。
// 地址加 ?mail=single|many|legacy 只放那一类（截窄屏时用），默认全放。
// 房间成员补上几个在线的 Agent，主 Agent 设成 rd-claude，「交给 Agent」按钮会写「交给 rd-claude」。
(() => {
  const params = new URLSearchParams(location.search);
  const only = params.get("mail");
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const MAILBOX = "rd@qq.com";
  const LEAD = "rd-claude";
  const agents = ["rd-claude", "rd-claude2", "rd-claude3"];

  const noticeLine = (mailbox, id) =>
    `\n\n要处理就 @ 一个 Agent，让它用 hive_mail_read 读这封（mailbox=${mailbox}，id=${id}）。`;
  const contentOf = (mail) =>
    mail.mails.length === 1 && !mail.more
      ? `📬 ${mail.mailbox} 收到新邮件\n发件人：${mail.mails[0].fromName ? `${mail.mails[0].fromName} <${mail.mails[0].fromAddress}>` : mail.mails[0].fromAddress}${mail.mails[0].forged ? "（⚠️ 收件服务器判定发件人认证失败，很可能是伪造的）" : ""}\n主题：${mail.mails[0].subject || "-"}${mail.mails[0].snippet ? `\n\n${mail.mails[0].snippet}` : ""}${noticeLine(mail.mailbox, mail.mails[0].id)}`
      : `📬 ${mail.mailbox} 收到 ${mail.mails.length + (mail.more ?? 0)} 封新邮件：\n${[
          ...mail.mails,
        ]
          .reverse()
          .map(
            (item) =>
              `${item.forged ? "⚠️ " : ""}${item.id} · ${item.fromName ? `${item.fromName} <${item.fromAddress}>` : item.fromAddress} · ${item.subject || "-"}`,
          )
          .join(
            "\n",
          )}\n\n要处理就 @ 一个 Agent，让它用 hive_mail_read 读（mailbox=${mail.mailbox}，id 在每行开头）。`;

  /** [分钟前, 结构化提醒] */
  const single = [
    [
      58,
      {
        id: "38270",
        fromName: "Google",
        fromAddress: "no-reply@accounts.google.com",
        subject: "Security alert for chicfed@gmail.com",
        snippet:
          "This is a copy of a security alert sent to chicfed@gmail.com. rd@qq.com is the recovery email for this account. If you don't recognize this account, remove it. New sign-in on Mac. We noticed a new sign-in to your Google Account on a Mac device. If this was you, you don't need to do anything.",
        date: iso(58),
      },
    ],
    [
      51,
      {
        id: "38271",
        fromName: "GitGuardian Team",
        fromAddress: "support@gitguardian.com",
        subject: "[GitGuardian] Secret detected in rd/SuperHive",
        snippet:
          "GitGuardian 1 INTERNAL SECRET INCIDENT DETECTED Generic Password Repository rd/SuperHive Pushed by rd on main Secret detected in apps/server/test/fixtures/imap.json Fix this incident View incident details",
        date: iso(51),
      },
    ],
    [
      44,
      {
        id: "38272",
        fromName: "张伟",
        fromAddress: "zhangwei@163.com",
        subject: "下周一产品评审会的议程和材料，请提前看一下（附件是最新版 PRD）",
        snippet:
          "荣顶你好，下周一下午两点在 3 楼大会议室开产品评审，议程如下：一、Q1 路线图回顾；二、Agent 协作室的新功能演示，邮件卡片、飞书群推送和任务目录都要讲；三、移动端的排期。附件是最新版 PRD 和评审打分表，麻烦会前看一下，有问题直接回这封邮件。",
        date: iso(44),
        hasAttachments: true,
      },
    ],
    [
      37,
      {
        id: "38273",
        fromName:
          "Apple Developer Program Notifications and Account Services (International Team, do not reply)",
        fromAddress: "developer-program-notifications-no-reply@insideapple.apple.com",
        subject:
          "Action required: Your Apple Developer Program membership expires in 7 days. Renew now to keep distributing your apps on the App Store, TestFlight and Mac App Store, and to keep access to beta software, App Store Connect analytics and technical support incidents",
        snippet:
          "Dear Rong Ding, Your Apple Developer Program membership will expire on December 9, 2026. To continue distributing apps and accessing membership benefits, renew your membership before it expires. If your membership expires, your apps will be removed from the App Store and you will lose access to TestFlight, App Store Connect and Certificates, Identifiers & Profiles.",
        date: iso(37),
      },
    ],
    [
      30,
      {
        id: "38274",
        fromName: "PayPal 安全中心",
        fromAddress: "service@paypa1-security.com",
        subject: "【紧急】您的账户已被限制，请在 24 小时内完成身份验证",
        snippet:
          "尊敬的用户：我们检测到您的账户存在异常登录，为保障您的资金安全，已暂时限制部分功能。请立即点击下方按钮完成身份验证并重新设置密码，否则账户将在 24 小时后被永久冻结。",
        date: iso(30),
        forged: true,
      },
    ],
  ];
  const many = [
    [
      21,
      {
        mails: [
          {
            id: "38277",
            fromName: "Vercel",
            fromAddress: "notifications@vercel.com",
            subject: "Deployment failed for superhive-docs (main)",
            date: iso(21),
          },
          {
            id: "38276",
            fromName: "Linear",
            fromAddress: "notifications@linear.app",
            subject: "HIVE-482 邮件提醒做成卡片 was assigned to you",
            date: iso(22),
          },
          {
            id: "38275",
            fromName: "GitHub",
            fromAddress: "notifications@github.com",
            subject: "[rd/SuperHive] feat(web): 新邮件提醒画成邮件卡片 (PR #412)",
            date: iso(23),
            hasAttachments: true,
          },
        ],
      },
    ],
    [
      12,
      {
        more: 2,
        mails: [
          [
            "38291",
            "GitHub",
            "notifications@github.com",
            "[rd/SuperHive] CI 失败：web 测试 1 条没过 (#415)",
            12,
          ],
          [
            "38290",
            "李娜",
            "lina@corp.example.com",
            "回复：周五团建改到下周三，地点不变",
            13,
            { hasAttachments: true },
          ],
          [
            "38289",
            "Microsoft 帐户团队",
            "account-security-noreply@accountprotection.micros0ft.com",
            "Microsoft 帐户异常登录活动",
            15,
            { forged: true },
          ],
          ["38288", "Figma", "no-reply@figma.com", "王芳 commented on 「Hive 邮件卡片 v3」", 18],
          ["38287", "", "billing@aliyun.com", "【阿里云】您的云服务器 ECS 将于 3 天后到期", 22],
          [
            "38286",
            "Notion Team",
            "team@makenotion.com",
            "Your December workspace digest: 12 pages updated, 4 new comments",
            26,
          ],
          [
            "38285",
            "招商银行",
            "creditcard@cmbchina.com",
            "招商银行信用卡电子账单（2026 年 11 月）",
            31,
            { hasAttachments: true },
          ],
          ["38284", "Stripe", "receipts@stripe.com", "Your receipt from Acme Cloud #1834-2290", 35],
          ["38283", "陈晨", "chenchen@163.com", "", 40],
          [
            "38282",
            "Google Calendar",
            "calendar-notification@google.com",
            "Invitation: 产品评审会 @ Mon Dec 7, 2026 2pm - 3:30pm (CST)",
            44,
          ],
        ].map(([id, fromName, fromAddress, subject, ago, extra]) => ({
          id,
          ...(fromName ? { fromName } : {}),
          fromAddress,
          subject,
          date: iso(ago),
          ...(extra ?? {}),
        })),
      },
    ],
  ];

  const messages = [];
  let seq = 900;
  const push = (item, minutesAgo) =>
    messages.push({
      id: uuid(20_000 + messages.length),
      roomId: "build",
      seq: ++seq,
      traceId: uuid(30_000 + messages.length),
      hopCount: 0,
      mentions: [],
      createdAt: iso(minutesAgo),
      ...item,
    });

  const want = (kind) => !only || only === kind;
  if (want("single")) {
    push({ sender: "rd", content: "邮箱接好了，有新邮件会在这里提醒。" }, 62);
    for (const [ago, mail] of single) {
      const notice = { mailbox: MAILBOX, mails: [mail] };
      push({ sender: "rd", kind: "mail", content: contentOf(notice), mail: notice }, ago);
    }
  }
  if (want("many")) {
    for (const [ago, value] of many) {
      const notice = { mailbox: MAILBOX, ...value };
      push({ sender: "rd", kind: "mail", content: contentOf(notice), mail: notice }, ago);
    }
  }
  if (want("legacy")) {
    // 改版前存下的单封提醒：只有结构化文案的参数，没有 mail 字段
    const legacy = {
      mailbox: MAILBOX,
      id: "38190",
      from: "Cloudflare <noreply@notify.cloudflare.com>",
      forged: "",
      subject: "superhive.dev 的 SSL 证书已续期",
      snippet: "\n\nYour SSL/TLS certificate for superhive.dev has been renewed and is now active.",
    };
    push(
      {
        sender: "rd",
        kind: "mail",
        content: `📬 ${MAILBOX} 收到新邮件\n发件人：${legacy.from}\n主题：${legacy.subject}${legacy.snippet}${noticeLine(MAILBOX, legacy.id)}`,
        text: { key: "mail.notice", params: legacy },
      },
      8,
    );
    // 改版前的多封提醒：逐行解析「id · 发件人 · 主题」拼成卡片
    const lines = [
      "38180 · GitHub <notifications@github.com> · [rd/SuperHive] 1 new commit",
      "38181 · Linear <notifications@linear.app> · HIVE-470 状态改成 Done",
    ];
    push(
      {
        sender: "rd",
        kind: "mail",
        content: `📬 ${MAILBOX} 收到 2 封新邮件：\n${lines.join("\n")}\n\n要处理就 @ 一个 Agent，让它用 hive_mail_read 读（mailbox=${MAILBOX}，id 在每行开头）。`,
        text: {
          key: "mail.noticeMany",
          params: { mailbox: MAILBOX, count: 2, lines: lines.join("\n") },
        },
      },
      6,
    );
  }
  if (!only) {
    push(
      {
        sender: LEAD,
        senderType: "agent",
        content:
          "GitGuardian 那封我看过了：泄露的是测试夹具里的假授权码，不是真密码。我把它换成了占位符，提交在任务线上。",
      },
      3,
    );
  }

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot" || data.self?.roomId !== "build")
            return listener.call(this, event);
          const self = data.self;
          // 几个在线的 Agent：主 Agent 是 rd-claude
          const extra = agents
            .filter((name) => !data.participants.some((item) => item.username === name))
            .map((username, index) => ({
              id: uuid(40_000 + index),
              roomId: "build",
              username,
              type: "agent",
              status: "online",
              provider: "claude",
              joinedAt: iso(600),
              lastSeenAt: iso(1),
            }));
          data.participants = [...data.participants, ...extra];
          const idOf = (name) =>
            name === self.username
              ? self.id
              : (data.participants.find((item) => item.username === name)?.id ?? uuid(1));
          const base = data.latestSeq;
          data.messages = [
            ...data.messages,
            ...messages.map(({ sender, senderType, ...item }) => ({
              ...item,
              seq: base + item.seq - 900,
              senderId: idOf(sender === "rd" ? self.username : sender),
              senderName: sender === "rd" ? self.username : sender,
              senderType: senderType ?? "human",
            })),
          ];
          data.latestSeq = base + messages.length;
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };

  // 房间摘要里补上主 Agent
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const response = await original(input, init);
    if (url !== "/api/rooms" || (init.method && init.method !== "GET")) return response;
    const body = await response.json();
    for (const room of body.rooms ?? []) if (room.id === "build") room.leadAgent = LEAD;
    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  };
})();
