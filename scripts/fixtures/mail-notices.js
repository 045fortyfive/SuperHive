/* global window, location, localStorage, URL, URLSearchParams, Response, MessageEvent, Blob, btoa */
// 截图用的测试替身：房间里的「📬 新邮件」提醒画成邮件卡片的样子。沙箱不连邮箱，这里在房间快照里塞进几条提醒：
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --room build \
//     --init-script scripts/fixtures/mail-notices.js --height 2400
// 有 Google 安全提醒、GitGuardian（摘要是清洗过的样子）、带附件的中文邮件、超长主题和发件人、
// 发件人认证失败（伪造）的，一次 3 封、一次 12 封（只列 10 封，其余写「还有 2 封」），
// 以及改版前存下的旧提醒（只有 text 参数，没有 mail 字段）：单封的从参数拼成卡片，多封的逐行解析也拼成卡片
// （有一行解析不了才退回原文）。还有两条改版前存下的摘要：回信带着引用的原文、GitHub 的 entry&#39;s，
// 看网页这边有没有兜底去掉引用、解码实体。
// 看全文、已读 / 星标：替身同时假装接着 rd@qq.com 这个邮箱，拦下 /api/mail 的几个接口：
// 卡片上的已读、星标有各种组合（有一封「已不在收件箱」），点「看全文」打开的阅读视图里有
// HTML 邮件（远程图片、cid 内嵌图片、想偷跑的脚本）、带引用和附件的中文纯文本、很长的英文 HTML、
// 伪造发件人的（链接点不了、远程图片不自动加载）。改标记、下载附件都在页面里假装完成；window.__mail 看得到当前标记。
// 地址加 ?mail=single|many|legacy 只放那一类（截窄屏时用），默认全放；
// 加 ?openMail=38270&openMailbox=rd@qq.com&openMailV=7 一打开就弹出那封的阅读视图（飞书卡片的「在网页看全文」就是这样）；
// 再加 &mailImages=off 先把设置里的「自动显示邮件里的图片」关掉，看远程图片没加载时的提示条。
// 房间成员补上几个在线的 Agent，主 Agent 设成 rd-claude，「交给 Agent」按钮会写「交给 rd-claude」。
(() => {
  const params = new URLSearchParams(location.search);
  const only = params.get("mail");
  if (params.get("mailImages") === "off")
    localStorage.setItem("superhive.mail-remote-images", "false");
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const MAILBOX = "rd@qq.com";
  const MAILBOX_ID = "00000000-0000-4000-8000-000000050000";
  const VALIDITY = "7";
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
    [
      27,
      {
        // 改版前存下的摘要：回信把引用的原文也带上了，网页这边兜底去掉
        id: "38278",
        fromName: "Yvette Qiao",
        fromAddress: "qywyayayaya@gmail.com",
        subject: "Re: Re: 北京 AI Agent 团队｜前端与桌面基础体验机会",
        snippet:
          "嗯嗯base在北京～薪资open可以交流～一般是给一定涨幅，咱们加一个微信聊吧～ On Thu, Dec 3, 2026 at 1:40 PM 荣顶 <fedtop@163.com> wrote: > 好的，岗位的base在北京吗？这个岗位的薪资区间是多少？ 后期可能会考虑一下 > 回复的原邮件 > 发件人 Yvette Qiao<qywyayayaya@gmail.com> <qywyay…",
        date: iso(27),
      },
    ],
    [
      25,
      {
        // 改版前存下的摘要：GitHub 纯文本里漏下来的 HTML 实体
        id: "38279",
        fromName: "GitHub",
        fromAddress: "notifications@github.com",
        subject:
          "[wangrongding] A security advisory on tar affects at least one of your repositories",
        snippet:
          "1 repository in your GitHub account might be affected by a security vulnerability found in tar node-tar async extraction deadlocks permanently when an entry&#39;s linkpath is a hierarchical relative …",
        date: iso(25),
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
      const notice = { mailbox: MAILBOX, mails: [mail], validity: VALIDITY };
      push({ sender: "rd", kind: "mail", content: contentOf(notice), mail: notice }, ago);
    }
  }
  if (want("many")) {
    for (const [ago, value] of many) {
      const notice = { mailbox: MAILBOX, ...value, validity: VALIDITY };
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

  /* ---------- 假装接着 rd@qq.com：看全文、已读 / 星标、附件 ---------- */

  /** [已读, 星标]；null 是已经不在收件箱里了 */
  const flags = new Map(
    Object.entries({
      38270: [true, false],
      38271: [false, true],
      38272: [false, false],
      38273: [true, true],
      38274: [false, false],
      38278: [false, false],
      38279: [true, false],
      38277: [false, false],
      38276: [true, false],
      38275: [false, true],
      38291: [false, false],
      38290: [true, true],
      38289: [false, false],
      38288: [true, false],
      38287: [true, false],
      38286: [true, false],
      38285: [false, false],
      38284: [true, false],
      38283: null,
      38282: [false, false],
      38190: [true, false],
      38180: [true, false],
      38181: [true, false],
    }).map(([id, value]) => [id, value && { seen: value[0], flagged: value[1] }]),
  );
  window.__mail = { flags };

  const svgLogo = btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="148" height="48" viewBox="0 0 148 48"><text x="0" y="36" font-family="Arial" font-size="38" font-weight="bold"><tspan fill="#4285F4">G</tspan><tspan fill="#EA4335">o</tspan><tspan fill="#FBBC05">o</tspan><tspan fill="#4285F4">g</tspan><tspan fill="#34A853">l</tspan><tspan fill="#EA4335">e</tspan></text></svg>',
  );
  const allMails = [...single.map(([, mail]) => mail), ...many.flatMap(([, value]) => value.mails)];
  const appleParagraphs = [
    "Your Apple Developer Program membership will expire on December 9, 2026. To continue distributing apps on the App Store, TestFlight and the Mac App Store, and to keep access to beta software, App Store Connect analytics and technical support incidents, renew your membership before it expires.",
    "If your membership expires, your apps will be removed from the App Store and you will no longer be able to submit new apps or app updates. Your TestFlight builds will stop working for both internal and external testers, and you will lose access to Certificates, Identifiers & Profiles.",
    "Renewing is quick: sign in to your account with the Apple ID associated with your membership, review the Program License Agreement, and complete the purchase. If automatic renewal is turned on, we will charge the payment method on file on the renewal date.",
    "Organizations enrolled through a legal entity may need the Account Holder to complete the renewal. If you're not the Account Holder, contact them and ask them to sign in and renew. Team members with Admin access can see the renewal status in the Membership section.",
    "Pricing: the annual fee is 688 CNY (or the equivalent in your local currency). Fee waivers are available for eligible nonprofit organizations, accredited educational institutions and government entities in certain regions.",
    "Need help? Visit the Apple Developer Support page to find answers to frequently asked questions about membership, renewals, account security and payment methods, or contact us by phone or email.",
  ];
  const views = {
    38270: {
      html: `<html><head><style>.card{max-width:520px;margin:8px auto;border:1px solid #dadce0;border-radius:8px;padding:28px 36px;font-family:Roboto,Arial,sans-serif;color:#202124}.btn{display:inline-block;background:#1a73e8;color:#fff!important;border-radius:4px;padding:10px 24px;text-decoration:none;font-weight:500}.muted{color:#5f6368;font-size:12px}</style></head><body>
<div class="card"><img src="data:image/svg+xml;base64,${svgLogo}" width="74" height="24" alt="Google">
<h1 style="font-size:22px;font-weight:400;margin:20px 0 4px">New sign-in on Mac</h1><p class="muted">chicfed@gmail.com</p>
<p>We noticed a new sign-in to your Google Account on a Mac device. If this was you, you don't need to do anything. If not, we'll help you secure your account.</p>
<p style="text-align:center;margin:28px 0"><a class="btn" href="https://accounts.google.com/AccountChooser?Email=chicfed@gmail.com">Check activity</a></p>
<p class="muted">You can also see security activity at <a href="https://myaccount.google.com/notifications">myaccount.google.com/notifications</a></p>
<img src="https://www.gstatic.com/images/branding/product/2x/googleg_48dp.png" width="24" height="24" alt="Google icon">
<script>document.body.innerHTML='<h1 style=color:red>HACKED: script ran</h1>'</script>
<img src="x" onerror="document.body.style.background='red'">
<img src="https://t.example-tracker.com/open?id=rd" width="1" height="1" alt="">
</div></body></html>`,
      text: "New sign-in on Mac. We noticed a new sign-in to your Google Account on a Mac device.",
      to: ["chicfed@gmail.com"],
    },
    38271: {
      html: `<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:24px 0;font-family:Helvetica,Arial,sans-serif"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden">
<tr><td style="background:#1b2c5e;color:#fff;padding:18px 28px;font-size:18px;font-weight:bold"><img src="https://www.gitguardian.com/hubfs/logo-white.png" height="22" alt="GitGuardian"></td></tr>
<tr><td style="padding:24px 28px;color:#1b2c5e"><p style="font-size:12px;letter-spacing:1px;color:#e84a5f;font-weight:bold">1 INTERNAL SECRET INCIDENT DETECTED</p>
<table cellpadding="6" style="font-size:14px"><tr><td style="color:#7a85a3">Secret type</td><td><b>Generic Password</b></td></tr><tr><td style="color:#7a85a3">Repository</td><td>rd/SuperHive</td></tr><tr><td style="color:#7a85a3">Pushed by</td><td>rd on main</td></tr><tr><td style="color:#7a85a3">File</td><td><code>apps/server/test/fixtures/imap.json</code></td></tr></table>
<p style="margin-top:20px"><a href="https://dashboard.gitguardian.com/workspace/1/incidents/42" style="background:#e84a5f;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none">Fix this incident</a></p></td></tr></table></td></tr></table>`,
      text: "GitGuardian 1 INTERNAL SECRET INCIDENT DETECTED",
      to: [MAILBOX],
    },
    38272: {
      text: `荣顶你好，

下周一（12 月 7 日）下午两点在 3 楼大会议室开产品评审，议程如下：

一、Q1 路线图回顾（15 分钟）
二、Agent 协作室的新功能演示：邮件卡片、飞书群推送和任务目录都要讲（40 分钟）
三、移动端的排期（20 分钟）

附件是最新版 PRD 和评审打分表，麻烦会前看一下，有问题直接回这封邮件。
线上参会：https://meeting.tencent.com/dm/8XkQ2rPz

谢谢！
张伟

在 2026年12月2日周三 18:20，荣顶 <rd@qq.com> 写道：
> 评审会定在哪天？我这周四之后都有空。
> 材料准备好了发我一份。`,
      to: [MAILBOX],
      cc: [
        "李娜 <lina@corp.example.com>",
        "王芳 <wangfang@corp.example.com>",
        "陈晨 <chenchen@163.com>",
        "赵磊 <zhaolei@corp.example.com>",
        "产品组 <product@corp.example.com>",
      ],
      attachments: [
        {
          index: 1,
          name: "PRD v3.2 - Agent 协作室.pdf",
          contentType: "application/pdf",
          size: 2_457_600,
        },
        {
          index: 2,
          name: "评审打分表.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 48_200,
        },
      ],
    },
    38273: {
      html: `<div style="max-width:640px;margin:0 auto;font-family:-apple-system,Helvetica,Arial;color:#1d1d1f;font-size:15px;line-height:1.55"><h2 style="font-weight:600">Your membership expires in 7 days</h2><p>Dear Rong Ding,</p>${Array.from({ length: 3 }, () => appleParagraphs.map((text) => `<p>${text}</p>`).join("")).join("<hr style='border:0;border-top:1px solid #d2d2d7;margin:24px 0'>")}<p><a href="https://developer.apple.com/account">Renew membership</a></p><p style="color:#86868b;font-size:12px">Apple Inc. One Apple Park Way, Cupertino, CA 95014</p></div>`,
      text: appleParagraphs.join("\n\n"),
      to: [MAILBOX],
    },
    38274: {
      html: `<div style="font-family:Arial;max-width:520px;margin:0 auto"><p><img src="https://paypa1-security.example/static/logo.png" height="28" alt="PayPal"></p><p>尊敬的用户：</p><p>我们检测到您的账户存在异常登录，为保障您的资金安全，已暂时限制部分功能。请立即点击下方按钮完成身份验证并重新设置密码，否则账户将在 24 小时后被永久冻结。</p><p style="text-align:center"><a href="https://paypa1-security.com/verify?id=rd" style="background:#0070ba;color:#fff;padding:12px 28px;border-radius:24px;text-decoration:none">立即验证身份</a></p><p style="color:#888;font-size:12px">PayPal 安全中心</p><img src="https://paypa1-security.example/open?u=rd" width="1" height="1" alt=""></div>`,
      text: "尊敬的用户：我们检测到您的账户存在异常登录",
      to: [MAILBOX],
    },
    38278: {
      text: `嗯嗯base在北京～薪资open可以交流～一般是给一定涨幅，咱们加一个微信聊吧～

On Thu, Dec 3, 2026 at 1:40 PM 荣顶 <fedtop@163.com> wrote:

> 好的，岗位的base在北京吗？这个岗位的薪资区间是多少？ 后期可能会考虑一下
>
> 回复的原邮件
> 发件人 Yvette Qiao<qywyayayaya@gmail.com>
> 日期 2026年12月02日 17:12
> 收件人 fedtop@163.com
> 主题 Re: 北京 AI Agent 团队｜前端与桌面基础体验机会`,
      to: ["荣顶 <fedtop@163.com>"],
    },
    38279: {
      html: `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial;max-width:560px;margin:0 auto;color:#24292f"><p><b>1 repository</b> in your GitHub account might be affected by a security vulnerability found in <code>tar</code>.</p><div style="border:1px solid #d0d7de;border-radius:6px;padding:12px 16px"><p style="margin:0 0 6px;font-weight:600">node-tar async extraction deadlocks permanently when an entry&#39;s linkpath is a hierarchical relative path</p><p style="margin:0;color:#57606a">High severity · tar (npm) · used in 1 repository</p></div><p><a href="https://github.com/advisories/GHSA-xxxx">Review advisory</a></p></div>`,
      text: "1 repository in your GitHub account might be affected",
      to: [MAILBOX],
    },
  };
  const viewOf = (id) => {
    const mail = allMails.find((item) => item.id === id);
    const extra = views[id] ?? {
      text: `这是「${mail?.subject || "（无主题）"}」的正文。\n\n截图替身里只写了这一句。`,
      to: [MAILBOX],
    };
    const state = flags.get(id) ?? { seen: true, flagged: false };
    return {
      mailbox: MAILBOX,
      id,
      validity: VALIDITY,
      ...(mail?.fromName ? { fromName: mail.fromName } : {}),
      ...(mail?.fromAddress ? { fromAddress: mail.fromAddress } : {}),
      to: extra.to ?? [MAILBOX],
      cc: extra.cc ?? [],
      subject: mail?.subject ?? "",
      ...(mail?.date ? { date: mail.date } : {}),
      seen: state.seen,
      flagged: state.flagged,
      forged: Boolean(mail?.forged),
      text: extra.text ?? "",
      ...(extra.html ? { html: extra.html } : {}),
      attachments: extra.attachments ?? [],
    };
  };
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const later = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  const mailApi = async (path, query, init) => {
    if (path === "/api/mail" && (!init.method || init.method === "GET")) {
      return json({
        enabled: true,
        mailboxes: [
          {
            id: MAILBOX_ID,
            channel: "qqmail",
            address: MAILBOX,
            roomId: "build",
            roomName: "build",
            rooms: [{ id: "build", name: "build" }],
            allRooms: false,
            ownerName: "rd",
            notify: "all",
            status: "connected",
            createdAt: iso(600),
          },
        ],
      });
    }
    const prefix = `/api/mail/${MAILBOX_ID}/`;
    if (!path.startsWith(prefix)) return undefined;
    const rest = path.slice(prefix.length).split("/");
    await later(180);
    if (rest[0] === "flags") {
      const ids = (query.get("ids") ?? "").split(",").filter(Boolean);
      return json({
        validity: VALIDITY,
        flags: Object.fromEntries(ids.map((id) => [id, flags.get(id) ?? null])),
      });
    }
    if (rest[0] !== "messages") return undefined;
    const id = rest[1];
    if (flags.get(id) === null)
      return json(
        { error: "找不到这封邮件，可能已被删除或移走。", code: "MAIL_MESSAGE_NOT_FOUND" },
        404,
      );
    if (rest[2] === "flags" && init.method === "POST") {
      const patch = JSON.parse(init.body);
      const next = { ...(flags.get(id) ?? { seen: true, flagged: false }) };
      if (typeof patch.seen === "boolean") next.seen = patch.seen;
      if (typeof patch.flagged === "boolean") next.flagged = patch.flagged;
      flags.set(id, next);
      return json(next);
    }
    if (rest[2] === "attachments") {
      return new Response(new Blob(["截图替身里的附件"]), {
        headers: { "content-type": "application/octet-stream" },
      });
    }
    await later(220);
    return json(viewOf(id));
  };

  // 房间摘要里补上主 Agent
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const parsed = new URL(typeof input === "string" ? input : input.url, location.href);
    const url = parsed.pathname;
    if (url.startsWith("/api/mail")) {
      const faked = await mailApi(url, parsed.searchParams, init);
      if (faked) return faked;
    }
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
