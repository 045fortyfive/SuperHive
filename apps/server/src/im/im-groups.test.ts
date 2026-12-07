import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import {
  GuestRateLimiter,
  decideGroupDelivery,
  guestBaseName,
  guestNameCandidates,
  isHiveOwnerToken,
  redactForGroup,
  redactRichForGroup,
  roomIdForGroup,
  stripHiveTickets,
} from "./im-groups.js";
import { renderFeishuCard } from "./feishu-card.js";
import {
  normalizeFeishuMessage,
  normalizeGroupEvent,
  normalizeHistoryMessage,
  type FeishuHistoryItem,
} from "./feishu.js";

function agentMessage(patch: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m1",
    roomId: "r",
    seq: 1,
    senderId: "a1",
    senderName: "helper",
    senderType: "agent",
    content: "好了",
    mentions: [],
    traceId: "t",
    hopCount: 1,
    clientMessageId: "c",
    createdAt: new Date(0).toISOString(),
    ...patch,
  } as ChatMessage;
}

const base = { fromGroup: true, pushedPrivately: false, mentionsAgent: false, reportsBack: false };

describe("群推送档位", () => {
  it("群里发起的任务：回复、提问、进度都推；人发的、系统提示、回执、权限申请不推", () => {
    expect(
      decideGroupDelivery("tasks", agentMessage(), { ...base, parentSenderType: "human" }),
    ).toBe("now");
    expect(
      decideGroupDelivery("tasks", agentMessage({ kind: "question" }), {
        ...base,
        parentSenderType: "human",
      }),
    ).toBe("now");
    expect(
      decideGroupDelivery("tasks", agentMessage({ kind: "progress" }), {
        ...base,
        parentSenderType: "human",
      }),
    ).toBe("now");
    for (const kind of ["notice", "receipt", "delegation", "schedule", "topic"] as const) {
      expect(
        decideGroupDelivery("tasks", agentMessage({ kind }), {
          ...base,
          parentSenderType: "human",
        }),
      ).toBe("skip");
    }
    expect(
      decideGroupDelivery("tasks", agentMessage({ senderType: "human" }), {
        ...base,
        parentSenderType: undefined,
      }),
    ).toBe("skip");
    expect(
      decideGroupDelivery(
        "tasks",
        agentMessage({ kind: "question", approval: { requestId: "x", tool: "Bash" } }),
        { ...base, parentSenderType: "human" },
      ),
    ).toBe("skip");
    // Agent 之间的往来
    expect(
      decideGroupDelivery("tasks", agentMessage(), { ...base, parentSenderType: "agent" }),
    ).toBe("skip");
  });

  it("quiet 不推进度；room 把别处的 Agent 回复合并推进群，已推过房主私聊的不再推", () => {
    expect(
      decideGroupDelivery("quiet", agentMessage({ kind: "progress" }), {
        ...base,
        parentSenderType: "human",
      }),
    ).toBe("skip");
    const elsewhere = { ...base, fromGroup: false, parentSenderType: "human" as const };
    expect(decideGroupDelivery("tasks", agentMessage(), elsewhere)).toBe("skip");
    expect(decideGroupDelivery("room", agentMessage(), elsewhere)).toBe("batch");
    expect(
      decideGroupDelivery("room", agentMessage(), { ...elsewhere, pushedPrivately: true }),
    ).toBe("skip");
    expect(decideGroupDelivery("room", agentMessage({ kind: "question" }), elsewhere)).toBe("skip");
  });

  it("委派出去的子任务回执唤醒后，被人直接派活的那个 Agent 交给人的汇报按直接回复推；子 Agent、中间 Agent 的仍不推", () => {
    const back = { ...base, parentSenderType: "agent" as const, reportsBack: true };
    // 群里发起的：回到群里
    expect(decideGroupDelivery("tasks", agentMessage(), back)).toBe("now");
    expect(decideGroupDelivery("quiet", agentMessage(), back)).toBe("now");
    // 别处发起的：和直接回复一样，只有 room 档合并推、推过私聊的不再推
    const elsewhere = { ...back, fromGroup: false };
    expect(decideGroupDelivery("tasks", agentMessage(), elsewhere)).toBe("skip");
    expect(decideGroupDelivery("room", agentMessage(), elsewhere)).toBe("batch");
    expect(
      decideGroupDelivery("room", agentMessage(), { ...elsewhere, pushedPrivately: true }),
    ).toBe("skip");
    // 汇报里 @ 了别的 Agent：和直接回复一样算 Agent 之间的往来
    expect(decideGroupDelivery("tasks", agentMessage(), { ...back, mentionsAgent: true })).toBe(
      "skip",
    );
    // 回执本身、委派消息照旧不推
    for (const kind of ["receipt", "delegation"] as const) {
      expect(decideGroupDelivery("tasks", agentMessage({ kind }), back)).toBe("skip");
    }
    // 不是交给人的汇报（子 Agent 回上游、中间 Agent 收到回执后回给上游）
    expect(decideGroupDelivery("tasks", agentMessage(), { ...back, reportsBack: false })).toBe(
      "skip",
    );
  });
});

describe("群里不出现的内容", () => {
  it("本机用户目录换成 ~，网址里的登录票、设置令牌去掉", () => {
    expect(redactForGroup("看 /Users/rd/Coding/a.ts 和 /home/bob/x")).toBe(
      "看 ~/Coding/a.ts 和 ~/x",
    );
    expect(redactForGroup("C:\\Users\\rd\\code\\a.ts")).toBe("~\\code\\a.ts");
    expect(redactForGroup("打开 http://10.0.0.8:5188/?login=hoi_x#general 看")).toBe(
      "打开 http://10.0.0.8:5188/#general 看",
    );
    expect(redactForGroup("https://hive.test/setup?setup=abc&x=1")).toBe(
      "https://hive.test/setup?x=1",
    );
    expect(redactForGroup("普通链接 https://example.com/a?b=1")).toBe(
      "普通链接 https://example.com/a?b=1",
    );
    // 网址后面紧跟的中文不被转成 %E7…，参数顺序、其余参数原样
    expect(redactForGroup("见 http://h.test/a?x=1&login=hoi_x&y=%E4%B8%AD#build，看看")).toBe(
      "见 http://h.test/a?x=1&y=%E4%B8%AD#build，看看",
    );
  });

  // 和 owner-devices.ts 签发的一样的形状
  const b64 = (value: string) => Buffer.from(value).toString("base64url");
  const sig = "S".repeat(43);
  const hoi = `hoi_${b64("4f1c2d3e-aaaa-bbbb-cccc-0123456789ab.1764612000000.1764698400000.Zx9_ab-c")}.${sig}`;
  const hop = `hop_${"p".repeat(43)}`;
  const hod = `hod_${"d".repeat(42)}-`;

  it("Hive 签发的房主登录票：飞书票、配对票、设备令牌认得出来；形状不对的、访客邀请不算", () => {
    expect(isHiveOwnerToken(hoi)).toBe(true);
    expect(isHiveOwnerToken(hop)).toBe(true);
    expect(isHiveOwnerToken(hod)).toBe(true);
    // 载荷不是「连接.签发时间.到期时间.随机数」、签名长度不对、太短的
    expect(isHiveOwnerToken(`hoi_${b64("not-a-ticket-payload-at-all")}.${sig}`)).toBe(false);
    expect(isHiveOwnerToken(`${hoi.slice(0, -1)}`)).toBe(false);
    expect(isHiveOwnerToken("hoi_secret")).toBe(false);
    expect(isHiveOwnerToken(`hvi_${"i".repeat(43)}`)).toBe(false);
  });

  it("进房间的文字不管谁发的都去掉 Hive 房主登录票；别的应用的 token、ticket 参数原样", () => {
    expect(stripHiveTickets(`网页查看：http://10.0.0.8:5188/?login=${hoi}#build，帮我看看`)).toBe(
      "网页查看：http://10.0.0.8:5188/#build，帮我看看",
    );
    expect(stripHiveTickets(`[打开](https://h.test/?room=build&login=${hop}&x=1)`)).toBe(
      "[打开](https://h.test/?room=build&x=1)",
    );
    // 不在网址参数里的（单独贴的、放在 # 后面的）换成前缀加 ***
    expect(stripHiveTickets(`票是 ${hoi}，令牌 ${hod}`)).toBe("票是 hoi_***，令牌 hod_***");
    expect(stripHiveTickets(`http://h.test/#login=${hoi}`)).toBe("http://h.test/#login=hoi_***");
    const others = [
      "下载 https://dl.test/f?token=t_keep&x=1",
      "https://ci.test/job?ticket=abc123 和 https://h.test/?login=alice",
      `邀请链接 https://h.test/?invite=hvi_${"i".repeat(43)}`,
      '代码里的 hoi_secret、IM_PREFIX = "hoi_"',
    ];
    for (const text of others) expect(stripHiveTickets(text)).toBe(text);
  });

  it("群卡片只留作答按钮，链接去票，底部「当前发给谁」去掉", () => {
    const rich = redactRichForGroup({
      title: "t",
      tone: "reply",
      body: "/Users/rd/a",
      footer: "当前发给 helper",
      actions: [
        { label: "重试", value: { do: "retry" } },
        { label: "A", value: { do: "answer", key: "A" } },
        { label: "停止", value: { do: "stop" } },
      ],
      more: {
        placeholder: "其余 2 个房间",
        actions: [
          { label: "build", value: { do: "room", room: "build" } },
          { label: "dev", value: { do: "room", room: "dev" } },
        ],
      },
      link: { label: "网页", url: "http://h/?login=hoi_1#r" },
      summary: "s",
    });
    // 切房间这类只有房主能点的，收在下拉框里也一样去掉
    expect(rich.more).toBeUndefined();
    expect(rich.body).toBe("~/a");
    expect(rich.footer).toBeUndefined();
    expect(rich.actions).toEqual([{ label: "A", value: { do: "answer", key: "A" } }]);
    expect(rich.link!.url).toBe("http://h/#r");
  });

  it("群卡片的灰底块、字段、发送者那行灰字和合并推送每节的灰字一起去掉本机路径", () => {
    const rich = redactRichForGroup({
      title: "t",
      tone: "danger",
      sender: { name: "helper", meta: "/Users/rd/build · #1 · 10:00" },
      quote: { label: "任务", text: "看下 /Users/rd/a.txt" },
      fields: [
        { label: "原因", value: "打不开 /Users/rd/b" },
        { label: "交给", value: "helper" },
      ],
      sections: [
        {
          title: "helper",
          sender: { name: "helper", meta: "/Users/rd/c · #2 · 10:01" },
          body: "一",
        },
      ],
      summary: "s",
    });
    expect(rich.sender).toEqual({ name: "helper", meta: "~/build · #1 · 10:00" });
    expect(rich.quote).toEqual({ label: "任务", text: "看下 ~/a.txt" });
    expect(rich.fields).toEqual([
      { label: "原因", value: "打不开 ~/b" },
      { label: "交给", value: "helper" },
    ]);
    expect(rich.sections![0]!.sender!.meta).toBe("~/c · #2 · 10:01");
  });
});

describe("房间 ID 与访客名", () => {
  it("群名能转写就转写，中文用 feishu-摘要", () => {
    expect(roomIdForGroup("Product Team!", "oc_1")).toBe("product-team");
    expect(roomIdForGroup("产品群", "oc_1")).toMatch(/^feishu-[0-9a-f]{8}$/);
    expect(roomIdForGroup("产品群", "oc_1")).toBe(roomIdForGroup("产品群", "oc_1"));
    expect(roomIdForGroup("产品群", "oc_2")).not.toBe(roomIdForGroup("产品群", "oc_1"));
  });

  it("飞书名字去掉不能用的字符；同名时加 open_id 末 4 位区分", () => {
    expect(guestBaseName("张 三", "ou_abcd")).toBe("张_三");
    expect(guestBaseName("<>", "ou_abcd")).toBe("feishu-abcd");
    expect(guestBaseName(undefined, "ou_abcd")).toBe("feishu-abcd");
    expect(guestNameCandidates("张三", "ou_9f2e").slice(0, 2)).toEqual(["张三", "张三-9f2e"]);
  });

  it("访客频率：每分钟 6 条、每小时 60 条", () => {
    const limiter = new GuestRateLimiter();
    for (let index = 0; index < 6; index += 1) expect(limiter.take("u", 1000 + index)).toBe(true);
    expect(limiter.take("u", 2000)).toBe(false);
    expect(limiter.take("other", 2000)).toBe(true);
    expect(limiter.take("u", 62_000)).toBe(true);
  });
});

describe("飞书群事件与 @", () => {
  it("群消息记下有没有 @ 机器人；机器人的 @ 从正文里去掉", () => {
    const event = {
      sender: { sender_id: { open_id: "ou_1" } },
      message: {
        message_id: "om_1",
        chat_id: "oc_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 帮我看下 @_user_2" }),
        mentions: [
          { key: "@_user_1", id: { open_id: "ou_bot" }, name: "机器人" },
          { key: "@_user_2", id: { open_id: "ou_2" }, name: "李四" },
        ],
      },
    } as unknown as Parameters<typeof normalizeFeishuMessage>[0];
    expect(normalizeFeishuMessage(event, "ou_bot")).toMatchObject({
      chatType: "group",
      text: "帮我看下 @李四",
      mentionsBot: true,
    });
    const plain = {
      ...event,
      message: { ...event.message, content: JSON.stringify({ text: "闲聊" }), mentions: [] },
    } as typeof event;
    expect(normalizeFeishuMessage(plain, "ou_bot")?.mentionsBot).toBeUndefined();
  });

  it("拿不到机器人 open_id 时按 mentioned_type 认 @ 机器人；机器人、应用发的消息标成 fromBot，自己发的再标 fromSelf", () => {
    const event = {
      sender: { sender_id: { open_id: "ou_1" }, sender_type: "user" },
      message: {
        message_id: "om_2",
        chat_id: "oc_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 问下 @_user_2" }),
        mentions: [
          { key: "@_user_1", id: { open_id: "ou_x" }, name: "张三", mentioned_type: "user" },
          { key: "@_user_2", id: { open_id: "ou_y" }, name: "机器人", mentioned_type: "bot" },
        ],
      },
    } as unknown as Parameters<typeof normalizeFeishuMessage>[0];
    expect(normalizeFeishuMessage(event, undefined)).toMatchObject({
      text: "@张三 问下",
      mentionsBot: true,
    });
    const onlyUser = {
      ...event,
      message: { ...event.message, mentions: [event.message.mentions![0]!] },
    } as typeof event;
    expect(normalizeFeishuMessage(onlyUser, undefined)?.mentionsBot).toBeUndefined();
    expect(normalizeFeishuMessage(event, undefined)?.fromBot).toBeUndefined();
    // 认得出机器人自己时，@ 的另一个机器人是群里别的智能体：记下来，冲着它问的不当闲聊
    expect(normalizeFeishuMessage(event, "ou_bot")).toMatchObject({
      text: "@张三 问下 @机器人",
      mentionedIds: ["ou_x", "ou_y"],
      mentionsOtherBot: true,
    });
    expect(normalizeFeishuMessage(event, "ou_y")?.mentionsOtherBot).toBeUndefined();
    // 别的机器人：sender_type 是 app（文档写 bot，两个都认），不是自己
    for (const type of ["app", "bot"]) {
      const other = {
        ...event,
        sender: { sender_id: { open_id: "ou_other_bot" }, sender_type: type },
      } as unknown as typeof event;
      const inbound = normalizeFeishuMessage(other, "ou_self");
      expect(inbound).toMatchObject({ senderId: "ou_other_bot", fromBot: true });
      expect(inbound?.fromSelf).toBeUndefined();
    }
    // 自己：open_id 是机器人自己的，或 app_id 是这个应用的
    const self = {
      ...event,
      sender: { sender_id: { open_id: "ou_self" }, sender_type: "app" },
    } as unknown as typeof event;
    expect(normalizeFeishuMessage(self, "ou_self")).toMatchObject({
      fromBot: true,
      fromSelf: true,
    });
    const byAppId = {
      ...event,
      sender: { sender_id: { app_id: "cli_self" }, sender_type: "app" },
    } as unknown as typeof event;
    expect(normalizeFeishuMessage(byAppId, undefined, { appId: "cli_self" })).toMatchObject({
      senderId: "cli_self",
      fromBot: true,
      fromSelf: true,
    });
    // 匿名、未知的发送人不记
    const anonymous = {
      ...event,
      sender: { sender_id: { open_id: "ou_anon" }, sender_type: "anonymous" },
    } as unknown as typeof event;
    expect(normalizeFeishuMessage(anonymous, "ou_self")).toBeUndefined();
  });

  it("历史消息归一：走同一套归一，带上原本的发送时间；撤回的、拿不到发送人的不要；机器人发的按 open_bot_id 认人、带上名字", () => {
    const item = {
      message_id: "om_h1",
      parent_id: "om_h0",
      msg_type: "text",
      create_time: "1764547200000",
      chat_id: "oc_1",
      sender: { id: "ou_1", id_type: "open_id", sender_type: "user" },
      body: { content: JSON.stringify({ text: "@_user_1 早 @_user_2" }) },
      mentions: [
        { key: "@_user_1", id: "ou_bot", name: "机器人" },
        { key: "@_user_2", id: "ou_2", name: "李四" },
      ],
    };
    expect(normalizeHistoryMessage(item, "oc_1", "ou_bot")).toEqual({
      externalId: "om_h1",
      chatId: "oc_1",
      chatType: "group",
      senderId: "ou_1",
      text: "早 @李四",
      replyToExternalId: "om_h0",
      mentionsBot: true,
      // @ 的人（机器人除外）记 open_id：认是不是 @ 了房主，不靠群里的显示名
      mentionedIds: ["ou_2"],
      // 名字和 ID 一起记下：Agent 之后在群里写 @李四 时能换成真 @
      mentioned: [{ id: "ou_2", name: "李四" }],
      sentAt: new Date(1764547200000).toISOString(),
    });
    // 认不出机器人时谁都不当成机器人：@ 的人都换成名字
    expect(normalizeHistoryMessage(item, "oc_1", undefined)).toMatchObject({
      text: "@机器人 早 @李四",
    });
    expect(normalizeHistoryMessage(item, "oc_1", undefined)?.mentionsBot).toBeUndefined();
    // 图片：要下载的文件照样带上
    expect(
      normalizeHistoryMessage(
        { ...item, msg_type: "image", body: { content: JSON.stringify({ image_key: "img_1" }) } },
        "oc_1",
        "ou_bot",
      )?.files,
    ).toEqual([{ key: "img_1", kind: "image" }]);
    expect(normalizeHistoryMessage({ ...item, deleted: true }, "oc_1", "ou_bot")).toBeUndefined();
    // 别的机器人发的（2026-12-05 真机核对的形状：id 是 app_id，open_bot_id 是它的 open_id，带 sender_name）
    const fromOther = normalizeHistoryMessage(
      {
        ...item,
        sender: {
          id: "cli_other",
          id_type: "app_id",
          sender_type: "app",
          sender_name: "日报助手",
          open_bot_id: "ou_other_bot",
        },
      },
      "oc_1",
      "ou_bot",
      { appId: "cli_self" },
    );
    expect(fromOther).toMatchObject({
      senderId: "ou_other_bot",
      fromBot: true,
      senderName: "日报助手",
      text: "早 @李四",
    });
    expect(fromOther?.fromSelf).toBeUndefined();
    // 没给 open_bot_id 的旧形状：按 app_id 认
    expect(
      normalizeHistoryMessage(
        { ...item, sender: { id: "cli_other", id_type: "app_id", sender_type: "app" } },
        "oc_1",
        "ou_bot",
        { appId: "cli_self" },
      ),
    ).toMatchObject({ senderId: "cli_other", fromBot: true });
    // 这个机器人自己发的：按 app_id 认出来（拿不到自己的 open_id 时也认得），不带名字
    const own = normalizeHistoryMessage(
      {
        ...item,
        sender: {
          id: "cli_self",
          id_type: "app_id",
          sender_type: "app",
          sender_name: "Hive",
          open_bot_id: "ou_bot",
        },
      },
      "oc_1",
      undefined,
      { appId: "cli_self" },
    );
    expect(own).toMatchObject({ fromBot: true, fromSelf: true });
    expect(own?.senderName).toBeUndefined();
    const noType: FeishuHistoryItem = { ...item };
    delete noType.msg_type;
    expect(normalizeHistoryMessage(noType, "oc_1", "ou_bot")).toBeUndefined();
  });

  it("进群、移出、改名事件归一；改名没给新名字的忽略", () => {
    expect(
      normalizeGroupEvent("bot_added", {
        chat_id: "oc_1",
        operator_id: { open_id: "ou_1" },
        name: "群",
      }),
    ).toEqual({ kind: "bot_added", chatId: "oc_1", operatorId: "ou_1", name: "群" });
    expect(
      normalizeGroupEvent("renamed", { chat_id: "oc_1", after_change: { name: "新" } }),
    ).toEqual({ kind: "renamed", chatId: "oc_1", name: "新" });
    expect(normalizeGroupEvent("renamed", { chat_id: "oc_1" })).toBeUndefined();
    expect(normalizeGroupEvent("bot_removed", {})).toBeUndefined();
  });

  it("卡片最前面 @ 发起人；open_id 里的怪字符去掉，拼不出别的标签", () => {
    const card = renderFeishuCard({
      title: "t",
      tone: "reply",
      body: "好了",
      atUsers: [
        { id: "ou_abc", name: "Li" },
        { id: "ou_x></at><font>", name: "x" },
      ],
      summary: "s",
    }) as { body: { elements: Array<{ content?: string }> } };
    expect(card.body.elements[0]!.content).toBe("<at id=ou_abc></at> <at id=ou_xatfont></at>");
  });

  it("正文和合并推送各段里的 @名字（mentions）换成 <at id>，尖括号照旧转义；没列出的 @ 不动", () => {
    const mentions = [{ id: "ou_zw", name: "ZWork", token: "zwork" }];
    const card = renderFeishuCard({
      title: "t",
      tone: "reply",
      body: "@zwork 看下 <b> 和 ＠别人",
      mentions,
      summary: "s",
    }) as { body: { elements: Array<{ content?: string }> } };
    expect(JSON.stringify(card)).toContain("<at id=ou_zw></at> 看下 &#60;b&#62; 和 ＠别人");
    const digest = renderFeishuCard({
      title: "合并",
      tone: "digest",
      sections: [
        { title: "helper", body: "问 @ZWork 留存" },
        { title: "worker", body: "没有提及" },
      ],
      mentions,
      summary: "s",
    });
    expect(JSON.stringify(digest)).toContain("问 <at id=ou_zw></at> 留存");
  });
});
