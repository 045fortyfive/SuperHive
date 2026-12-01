import * as lark from "@larksuiteoapi/node-sdk";
import type { ImConfig } from "./im-store.js";
import { CARD_ACTION_KEY, FEISHU_CARD_BODY_LIMIT, renderFeishuCard } from "./feishu-card.js";
import { Readable } from "node:stream";
import { serverText } from "@superhive/protocol";
import { imLocaleOf, imText } from "./im-texts.js";
import {
  CARD_CALLBACKS_CONFIG,
  GROUP_ALL_MESSAGES_CONFIG,
  GROUP_EVENTS_CONFIG,
  ImHistoryDeniedError,
  ImTextError,
  USER_TARGET,
  type ImChannelDriver,
  type ImAction,
  type ImGroupEvent,
  type ImInbound,
  type ImInboundFile,
  type ImRich,
  type ImLoginCallbacks,
  type ImLoginResult,
  type ImTransport,
  type ImTransportEvents,
} from "./types.js";

/**
 * 飞书（含 Lark）：扫码时由官方 SDK 的 registerApp 引导创建或选择一个企业自建应用，
 * 返回应用凭据和扫码人的 open_id；之后用 WSClient 长连接收消息，本机不需要公网回调地址。
 * 只申请收发消息、群和房间对应所需的权限。
 */
const GROUP_EVENTS = [
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
  "im.chat.disbanded_v1",
  "im.chat.updated_v1",
];

const ADDONS: lark.AppAddons = {
  scopes: {
    tenant: [
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:message:send_as_bot",
      "im:message:readonly",
      "im:chat:read",
      // 卡片原地更新、处理中/完成的表情回应、收发图片和文件
      "im:message:update",
      "im:message.reactions:write_only",
      "im:resource",
      // 一个群对应一个房间：群名、群成员的名字
      "im:chat.members:read",
      // 群里没 @ 机器人的消息也收、能补群里的历史消息（敏感权限，扫完要企业管理员批准）
      "im:message.group_msg",
    ],
  },
  events: {
    items: {
      tenant: [
        "im.message.receive_v1",
        "application.bot.menu_v6",
        // 机器人进群 / 被移出、群解散、群改名：自动绑定房间、解绑、同步房间名
        ...GROUP_EVENTS,
      ],
    },
  },
  // 卡片上的按钮回调经同一条长连接送达
  callbacks: { items: ["card.action.trigger"] },
};

/**
 * 现在扫码会开通的能力。以后 ADDONS 里加了要新权限或新事件的功能，就在这里加一项：
 * 新扫码的连接自动记上，旧连接在网页上自动显示「更新授权」（网页 im-capabilities.ts 写这项缺了什么、怎么替代）
 */
export const FEISHU_CAPABILITIES = [
  GROUP_EVENTS_CONFIG,
  CARD_CALLBACKS_CONFIG,
  GROUP_ALL_MESSAGES_CONFIG,
] as const;

function sdkDomain(domain: string | undefined): lark.Domain {
  return domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
}

type PostNode = { tag?: string; text?: string; user_name?: string; href?: string };

/** 富文本（post）里的文字按行拼起来；图片等节点忽略 */
function postText(content: unknown): string {
  const body = content as {
    title?: string;
    content?: PostNode[][];
    zh_cn?: { title?: string; content?: PostNode[][] };
  };
  const post = body.content ? body : (body.zh_cn ?? Object.values(body)[0]);
  const rows = (post as { content?: PostNode[][] } | undefined)?.content ?? [];
  const lines = rows.map((row) =>
    row
      .map((node) =>
        node.tag === "text" || node.tag === "a"
          ? (node.text ?? "")
          : node.tag === "at"
            ? `@${node.user_name ?? ""}`
            : "",
      )
      .join(""),
  );
  const title = (post as { title?: string } | undefined)?.title;
  return [title, ...lines].filter(Boolean).join("\n");
}

type ReceiveEvent = Parameters<NonNullable<lark.EventHandles["im.message.receive_v1"]>>[0];

/** 把飞书消息事件归一成纯文本；机器人自己的 @ 去掉，提到的其他人换成 @名字 */
export function normalizeFeishuMessage(
  event: ReceiveEvent,
  botOpenId: string | undefined,
): ImInbound | undefined {
  const message = event.message;
  const senderId = event.sender?.sender_id?.open_id;
  if (!message?.message_id || !message.chat_id || !senderId) return undefined;
  let text = "";
  let unsupported = false;
  const files: ImInboundFile[] = [];
  try {
    const content = JSON.parse(message.content) as {
      text?: string;
      image_key?: string;
      file_key?: string;
      file_name?: string;
    };
    if (message.message_type === "text") text = content.text ?? "";
    else if (message.message_type === "post") {
      text = postText(content);
      files.push(...postImages(content));
    } else if (message.message_type === "image" && content.image_key) {
      files.push({ key: content.image_key, kind: "image" });
    } else if (message.message_type === "file" && content.file_key) {
      files.push({
        key: content.file_key,
        kind: "file",
        ...(content.file_name ? { name: content.file_name } : {}),
      });
    } else unsupported = true;
  } catch {
    unsupported = true;
  }
  let mentionsBot = false;
  for (const mention of message.mentions ?? []) {
    // 拿不到机器人自己的 open_id 时：按 @ 的是不是机器人算；平台没说时沿用老办法（只收 @ 它的消息时，有 @ 就是 @ 它）
    const isBot = botOpenId
      ? mention.id?.open_id === botOpenId
      : mention.mentioned_type
        ? mention.mentioned_type === "bot"
        : true;
    if (isBot) mentionsBot = true;
    text = text.split(mention.key).join(isBot ? "" : `@${mention.name}`);
  }
  return {
    externalId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type === "p2p" ? "p2p" : "group",
    senderId,
    text: text.trim(),
    ...(message.parent_id ? { replyToExternalId: message.parent_id } : {}),
    ...(files.length ? { files: files.slice(0, 10) } : {}),
    ...(unsupported ? { unsupported } : {}),
    ...(mentionsBot ? { mentionsBot } : {}),
    ...(event.sender?.sender_type && event.sender.sender_type !== "user" ? { fromApp: true } : {}),
  };
}

/** 消息列表接口（获取会话历史消息）返回的一条 */
export type FeishuHistoryItem = {
  message_id?: string;
  parent_id?: string;
  msg_type?: string;
  create_time?: string;
  deleted?: boolean;
  chat_id?: string;
  sender?: { id?: string; id_type?: string; sender_type?: string };
  body?: { content?: string };
  mentions?: Array<{ key?: string; id?: string; name?: string }>;
};

/** 历史消息归一：字段换成和收消息事件一样的形状再走同一套归一；撤回的、拿不到发送人的不要 */
export function normalizeHistoryMessage(
  item: FeishuHistoryItem,
  chatId: string,
  botOpenId: string | undefined,
): ImInbound | undefined {
  if (item.deleted || !item.message_id || !item.msg_type) return undefined;
  const sentAt = Number(item.create_time);
  const inbound = normalizeFeishuMessage(
    {
      sender: {
        sender_id: item.sender?.id_type === "open_id" ? { open_id: item.sender.id } : {},
        sender_type: item.sender?.sender_type ?? "user",
      },
      message: {
        message_id: item.message_id,
        ...(item.parent_id ? { parent_id: item.parent_id } : {}),
        create_time: item.create_time ?? "",
        chat_id: item.chat_id ?? chatId,
        chat_type: "group",
        message_type: item.msg_type,
        content: item.body?.content ?? "{}",
        mentions: (item.mentions ?? []).flatMap((mention) =>
          mention.key
            ? [{ key: mention.key, id: { open_id: mention.id }, name: mention.name ?? "" }]
            : [],
        ),
      },
    } as ReceiveEvent,
    // 认不出机器人时谁都不当成机器人：被 @ 的人照样换成 @名字（补进来的反正都不派活）
    botOpenId ?? "-",
  );
  if (!inbound) return undefined;
  return Number.isFinite(sentAt) && sentAt > 0
    ? { ...inbound, sentAt: new Date(sentAt).toISOString() }
    : inbound;
}

/** 飞书说没权限的错误码：应用缺权限（含敏感权限还没批下来） */
const HISTORY_DENIED_CODES = new Set([230027, 99991672, 99991679]);

function feishuErrorCode(error: unknown): number | undefined {
  const value = error as { code?: unknown; response?: { data?: { code?: unknown } } } | undefined;
  const code = value?.response?.data?.code ?? value?.code;
  return typeof code === "number" ? code : undefined;
}

type ChatEvent = {
  chat_id?: string;
  operator_id?: { open_id?: string };
  name?: string;
  after_change?: { name?: string };
};

/** 群事件归一：只要群 ID，其余尽量带上 */
export function normalizeGroupEvent(
  kind: ImGroupEvent["kind"],
  data: ChatEvent,
): ImGroupEvent | undefined {
  if (!data.chat_id) return undefined;
  const name = kind === "renamed" ? data.after_change?.name : data.name;
  if (kind === "renamed" && !name) return undefined;
  return {
    kind,
    chatId: data.chat_id,
    ...(data.operator_id?.open_id ? { operatorId: data.operator_id.open_id } : {}),
    ...(name ? { name } : {}),
  };
}

/** 富文本里插的图片 */
function postImages(content: unknown): ImInboundFile[] {
  const body = content as { content?: PostNode[][]; zh_cn?: { content?: PostNode[][] } };
  const post = body.content ? body : (body.zh_cn ?? Object.values(body as object)[0]);
  const rows = (post as { content?: Array<Array<PostNode & { image_key?: string }>> } | undefined)
    ?.content;
  return (rows ?? [])
    .flat()
    .filter((node) => node.tag === "img" && node.image_key)
    .map((node) => ({ key: node.image_key!, kind: "image" as const }));
}

type CardActionEvent = {
  context?: { open_message_id?: string; open_chat_id?: string };
  open_message_id?: string;
  open_chat_id?: string;
  operator?: { open_id?: string };
  action?: {
    value?: unknown;
    form_value?: unknown;
    name?: string;
    tag?: string;
    /** 下拉框选中的那一项的 value */
    option?: unknown;
  };
};

function parseOption(option: unknown): Record<string, string> | undefined {
  if (typeof option !== "string") return undefined;
  try {
    const parsed = JSON.parse(option) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const value: Record<string, string> = {};
    for (const [key, item] of Object.entries(parsed as Record<string, unknown>)) {
      // 标记字段只认按钮自己的，不让选项值改写
      if (key !== CARD_ACTION_KEY && typeof item === "string") value[key] = item.slice(0, 200);
    }
    return value.do ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 卡片回调归一：只认带我们标记的按钮 / 表单 / 下拉框 */
export function normalizeCardAction(event: CardActionEvent): ImAction | undefined {
  const externalId = event.context?.open_message_id ?? event.open_message_id;
  const chatId = event.context?.open_chat_id ?? event.open_chat_id;
  const operatorId = event.operator?.open_id;
  if (!externalId || !chatId || !operatorId) return undefined;
  const raw = event.action?.value;
  const value: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof item === "string") value[key] = item.slice(0, 200);
    }
  }
  // 「更多」下拉框：选项的 value 是按钮原本的回传值，还原成点了那个按钮
  if (value[CARD_ACTION_KEY] && value.do === "more") {
    const picked = parseOption(event.action?.option);
    if (!picked) return undefined;
    delete value.do;
    Object.assign(value, picked);
  }
  const form =
    event.action?.form_value && typeof event.action.form_value === "object"
      ? (event.action.form_value as Record<string, unknown>)
      : undefined;
  // 表单里的提交按钮没有 value，靠表单字段识别
  if (!value[CARD_ACTION_KEY] && !form) return undefined;
  if (form && !value.do) value.do = "answer_form";
  return { externalId, chatId, operatorId, value, ...(form ? { form } : {}) };
}

class FeishuTransport implements ImTransport {
  private readonly client: lark.Client;
  private socket: lark.WSClient | undefined;
  private botOpenId: string | undefined;

  constructor(
    private readonly config: ImConfig,
    private readonly appSecret: string,
  ) {
    this.client = new lark.Client({
      appId: config.appId!,
      appSecret,
      domain: sdkDomain(config.domain),
      loggerLevel: lark.LoggerLevel.error,
    });
  }

  async start(events: ImTransportEvents): Promise<void> {
    this.botOpenId = await this.fetchBotOpenId();
    const dispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": (data) => {
        // 开着「群里全部消息」时要靠它分辨是不是 @ 了机器人：启动时没拿到就再试一次（这条先按 mentioned_type 判断）
        if (!this.botOpenId) {
          void this.fetchBotOpenId().then((id) => {
            this.botOpenId ??= id;
          });
        }
        const inbound = normalizeFeishuMessage(data, this.botOpenId);
        // 平台要求 3 秒内确认：这里只把事件交出去，入库与派发都是同步的轻量操作
        if (inbound) events.onMessage(inbound);
      },
      // 机器人菜单（在开发者后台配置，事件 key 写命令名，如 who、level、room、status、help）：当作对应命令处理
      "application.bot.menu_v6": (data: {
        event_key?: string;
        timestamp?: number | string;
        operator?: { operator_id?: { open_id?: string } };
      }) => {
        const openId = data.operator?.operator_id?.open_id;
        const key = data.event_key?.trim().replace(/^\//, "");
        if (!openId || !key || !/^[a-z]+$/i.test(key)) return;
        events.onMessage({
          externalId: `menu:${key}:${String(data.timestamp ?? Date.now())}`,
          chatId: `${USER_TARGET}${openId}`,
          chatType: "p2p",
          senderId: openId,
          text: `/${key}`,
        });
      },
      ...Object.fromEntries(
        (
          [
            ["im.chat.member.bot.added_v1", "bot_added"],
            ["im.chat.member.bot.deleted_v1", "bot_removed"],
            ["im.chat.disbanded_v1", "disbanded"],
            ["im.chat.updated_v1", "renamed"],
          ] as const
        ).map(([key, kind]) => [
          key,
          (data: ChatEvent) => {
            const event = normalizeGroupEvent(kind, data);
            if (event) events.onGroupEvent?.(event);
          },
        ]),
      ),
      // 返回值就是给飞书的应答：弹提示，并把卡片原地换成处理后的样子
      "card.action.trigger": (data: CardActionEvent) => {
        const action = normalizeCardAction(data);
        const result = action ? events.onAction?.(action) : undefined;
        if (!result) return undefined;
        return {
          ...(result.toast
            ? { toast: { type: result.toast.type, content: result.toast.text } }
            : {}),
          ...(result.rich ? { card: { type: "raw", data: renderFeishuCard(result.rich) } } : {}),
        };
      },
    } as Record<string, (data: never) => unknown>);
    this.socket = new lark.WSClient({
      appId: this.config.appId!,
      appSecret: this.appSecret,
      domain: sdkDomain(this.config.domain),
      loggerLevel: lark.LoggerLevel.error,
      source: "superhive",
      onReady: () => events.onStatus("connected"),
      onReconnected: () => events.onStatus("connected"),
      onError: (error) => events.onStatus("error", error.message),
    });
    await this.socket.start({ eventDispatcher: dispatcher });
  }

  private async fetchBotOpenId(): Promise<string | undefined> {
    try {
      const result = (await this.client.request({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      })) as { bot?: { open_id?: string } };
      return result.bot?.open_id;
    } catch {
      return undefined;
    }
  }

  async chatType(chatId: string): Promise<"p2p" | "group" | undefined> {
    try {
      const result = await this.client.im.chat.get({ path: { chat_id: chatId } });
      const mode = (result.data as { chat_mode?: string } | undefined)?.chat_mode;
      if (mode === "p2p") return "p2p";
      return mode ? "group" : undefined;
    } catch {
      return undefined;
    }
  }

  async chatName(chatId: string): Promise<string | undefined> {
    try {
      const result = await this.client.im.chat.get({ path: { chat_id: chatId } });
      return result.data?.name || undefined;
    } catch {
      return undefined;
    }
  }

  /** 群成员的名字：翻群成员列表（最多翻 10 页），拿不到就算了，由调用方起个默认名 */
  async memberName(chatId: string, userId: string): Promise<string | undefined> {
    try {
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await this.client.im.chatMembers.get({
          path: { chat_id: chatId },
          params: {
            member_id_type: "open_id",
            page_size: 100,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
        const hit = result.data?.items?.find((item) => item.member_id === userId);
        if (hit?.name) return hit.name;
        if (!result.data?.has_more || !result.data.page_token) return undefined;
        pageToken = result.data.page_token;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** 群里最近的消息（补历史）：从新往旧翻页，拿够 limit 条或翻到 sinceMs 为止，再按时间从早到晚返回 */
  async groupHistory(chatId: string, sinceMs: number, limit: number): Promise<ImInbound[]> {
    const items: FeishuHistoryItem[] = [];
    let pageToken: string | undefined;
    try {
      while (items.length < limit) {
        const result = (await this.client.request({
          method: "GET",
          url: "/open-apis/im/v1/messages",
          params: {
            container_id_type: "chat",
            container_id: chatId,
            start_time: String(Math.floor(sinceMs / 1000)),
            sort_type: "ByCreateTimeDesc",
            page_size: 50,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        })) as {
          code?: number;
          msg?: string;
          data?: { items?: FeishuHistoryItem[]; has_more?: boolean; page_token?: string };
        };
        if (result.code !== undefined && result.code !== 0) throw result;
        items.push(...(result.data?.items ?? []));
        if (!result.data?.has_more || !result.data.page_token) break;
        pageToken = result.data.page_token;
      }
    } catch (error) {
      const code = feishuErrorCode(error);
      const message =
        (error as { msg?: string; message?: string } | undefined)?.msg ??
        (error instanceof Error ? error.message : String(error));
      if (code !== undefined && HISTORY_DENIED_CODES.has(code)) {
        throw new ImHistoryDeniedError(`${code} ${message}`);
      }
      throw error instanceof Error ? error : new Error(message);
    }
    return items
      .slice(0, limit)
      .reverse()
      .flatMap((item) => normalizeHistoryMessage(item, chatId, this.botOpenId) ?? []);
  }

  async sendText(chatId: string, text: string, replyTo?: string): Promise<string | undefined> {
    return this.send(chatId, "text", JSON.stringify({ text }), replyTo);
  }

  /** 发消息卡片；卡片被拒（客户端或格式不支持等）时退回纯文本，消息不丢 */
  async sendRich(
    chatId: string,
    rich: ImRich,
    fallback: string,
    replyTo?: string,
  ): Promise<string | undefined> {
    try {
      return await this.send(
        chatId,
        "interactive",
        JSON.stringify(renderFeishuCard(rich)),
        replyTo,
      );
    } catch (error) {
      console.warn(
        `[im] 飞书卡片发送失败，已改发文字：${error instanceof Error ? error.message : String(error)}`,
      );
      return this.sendText(chatId, fallback, replyTo);
    }
  }

  private async send(
    chatId: string,
    msgType: "text" | "interactive" | "image" | "file",
    content: string,
    replyTo?: string,
  ): Promise<string | undefined> {
    // 菜单点击等没有原消息可引用
    if (replyTo && !replyTo.startsWith("menu:")) {
      try {
        const result = await this.client.im.message.reply({
          path: { message_id: replyTo },
          data: { msg_type: msgType, content },
        });
        if (result.code === 0) return result.data?.message_id;
      } catch {
        // 原消息被撤回等情况下退回到直接发到会话；内容本身有问题时下面会再报错
      }
    }
    // user: 前缀表示发到这个人的私聊：按 open_id 直接发，不要求对方先在私聊里说过话
    const toUser = chatId.startsWith(USER_TARGET);
    const result = await this.client.im.message.create({
      params: { receive_id_type: toUser ? "open_id" : "chat_id" },
      data: {
        receive_id: toUser ? chatId.slice(USER_TARGET.length) : chatId,
        msg_type: msgType,
        content,
      },
    });
    if (result.code !== 0)
      throw result.msg
        ? new Error(result.msg)
        : new ImTextError(serverText("error.im.feishuCode", { code: String(result.code) }));
    return result.data?.message_id;
  }

  async updateRich(externalId: string, rich: ImRich): Promise<void> {
    const result = await this.client.im.message.patch({
      path: { message_id: externalId },
      data: { content: JSON.stringify(renderFeishuCard(rich)) },
    });
    if (result.code !== 0)
      throw result.msg
        ? new Error(result.msg)
        : new ImTextError(serverText("error.im.feishuCode", { code: String(result.code) }));
  }

  async react(externalId: string, emoji: string): Promise<string | undefined> {
    const result = await this.client.im.messageReaction.create({
      path: { message_id: externalId },
      data: { reaction_type: { emoji_type: emoji } },
    });
    if (result.code !== 0)
      throw result.msg
        ? new Error(result.msg)
        : new ImTextError(serverText("error.im.feishuCode", { code: String(result.code) }));
    return result.data?.reaction_id;
  }

  async unreact(externalId: string, reactionId: string): Promise<void> {
    await this.client.im.messageReaction.delete({
      path: { message_id: externalId, reaction_id: reactionId },
    });
  }

  async sendFile(
    chatId: string,
    file: { name: string; mime: string; kind: "image" | "file"; data: Buffer },
    replyTo?: string,
  ): Promise<string | undefined> {
    if (file.kind === "image") {
      const uploaded = (await this.client.im.image.create({
        data: { image_type: "message", image: file.data },
      })) as { image_key?: string; data?: { image_key?: string } } | null;
      const key = uploaded?.image_key ?? uploaded?.data?.image_key;
      if (!key) throw new ImTextError(serverText("error.im.feishuNoImageKey"));
      return this.send(chatId, "image", JSON.stringify({ image_key: key }), replyTo);
    }
    const uploaded = (await this.client.im.file.create({
      data: {
        file_type: feishuFileType(file.name),
        file_name: file.name,
        // 上传用流的 path 作为文件名
        file: Object.assign(Readable.from(file.data), { path: file.name }) as unknown as Buffer,
      },
    })) as { file_key?: string; data?: { file_key?: string } } | null;
    const key = uploaded?.file_key ?? uploaded?.data?.file_key;
    if (!key) throw new ImTextError(serverText("error.im.feishuNoFileKey"));
    return this.send(chatId, "file", JSON.stringify({ file_key: key }), replyTo);
  }

  async download(externalId: string, file: ImInboundFile): Promise<{ name: string; data: Buffer }> {
    const resource = await this.client.im.messageResource.get({
      params: { type: file.kind === "image" ? "image" : "file" },
      path: { message_id: externalId, file_key: file.key },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of resource.getReadableStream()) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      if (size > 20 * 1024 * 1024) throw new ImTextError(serverText("error.im.fileTooLarge"));
      chunks.push(buffer);
    }
    return {
      name: file.name ?? (file.kind === "image" ? `飞书图片-${file.key.slice(-8)}.png` : file.key),
      data: Buffer.concat(chunks),
    };
  }

  async close(): Promise<void> {
    this.socket?.close({ force: true });
    this.socket = undefined;
  }
}

async function botName(
  appId: string,
  appSecret: string,
  domain: string,
): Promise<string | undefined> {
  try {
    const client = new lark.Client({
      appId,
      appSecret,
      domain: sdkDomain(domain),
      loggerLevel: lark.LoggerLevel.error,
    });
    const result = (await client.request({ method: "GET", url: "/open-apis/bot/v3/info" })) as {
      bot?: { app_name?: string };
    };
    return result.bot?.app_name;
  } catch {
    return undefined;
  }
}

/** 飞书文件上传要求的类型：常见办公格式按扩展名，其余一律 stream */
function feishuFileType(name: string): "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream" {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf") return "pdf";
  if (ext === "doc" || ext === "docx") return "doc";
  if (ext === "xls" || ext === "xlsx" || ext === "csv") return "xls";
  if (ext === "ppt" || ext === "pptx") return "ppt";
  if (ext === "mp4") return "mp4";
  if (ext === "opus") return "opus";
  return "stream";
}

export const feishuDriver: ImChannelDriver = {
  channel: "feishu",
  maxTextLength: 4000,
  richTextLength: FEISHU_CARD_BODY_LIMIT,
  capabilities: FEISHU_CAPABILITIES,
  async login(callbacks: ImLoginCallbacks): Promise<ImLoginResult> {
    let domain = "feishu";
    const upgradeAppId = callbacks.upgrade?.config.appId;
    const result = await lark.registerApp({
      source: "superhive",
      signal: callbacks.signal,
      addons: ADDONS,
      // 更新授权：扫码后更新这个已有应用（确认页列出新增的权限和事件），不新建、也不用自己选应用
      ...(upgradeAppId ? { appId: upgradeAppId } : {}),
      appPreset: {
        name: imText(imLocaleOf(callbacks.locale), "im.feishu.appName"),
        desc: imText(imLocaleOf(callbacks.locale), "im.feishu.appDesc"),
      },
      onQRCodeReady: (info) => callbacks.onQr(info.url, info.expireIn),
      onStatusChange: (info) => {
        if (info.status === "domain_switched") domain = "lark";
      },
    });
    const ownerActorId = result.user_info?.open_id;
    if (!ownerActorId) throw new ImTextError(serverText("error.im.noIdentity"));
    if (result.user_info?.tenant_brand === "lark") domain = "lark";
    const name = await botName(result.client_id, result.client_secret, domain);
    return {
      ownerActorId,
      label: name ?? imText(imLocaleOf(callbacks.locale), "im.feishu.label"),
      config: {
        appId: result.client_id,
        domain,
        ...Object.fromEntries(FEISHU_CAPABILITIES.map((key) => [key, "1"])),
      },
      secret: result.client_secret,
      identityKey: "appId",
    };
  },
  createTransport({ config, secret }) {
    return new FeishuTransport(config, secret);
  },
};
