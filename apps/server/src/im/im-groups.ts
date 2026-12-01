import { createHash } from "node:crypto";
import type { ChatMessage, ImGroupLevel } from "@superhive/protocol";
import type { ImRich } from "./types.js";

/**
 * 一个飞书群对应一个房间：和平台无关的纯规则（推不推、群里能出现什么、房间 ID 和成员名怎么取）。
 * 设计说明见 docs/research/feishu-group-room.md。
 */

export type GroupDeliveryContext = {
  /** 这条消息所在的任务是从这个群里发起的 */
  fromGroup: boolean;
  /** 同一条已经按房主私聊档位推给房主了 */
  pushedPrivately: boolean;
  mentionsAgent: boolean;
  parentSenderType: ChatMessage["senderType"] | undefined;
};

/** 房间里的新消息推不推进绑定的群；只看群自己的档位，和房主私聊档位无关 */
export function decideGroupDelivery(
  level: ImGroupLevel,
  message: ChatMessage,
  context: GroupDeliveryContext,
): "now" | "batch" | "skip" {
  if (message.senderType !== "agent") return "skip";
  if (message.kind && !["progress", "question"].includes(message.kind)) return "skip";
  // 权限申请只给房主（私聊卡片），群里谁都不能批
  if (message.approval) return "skip";
  if (message.via) return "skip";
  if (message.kind === "progress") return context.fromGroup && level !== "quiet" ? "now" : "skip";
  if (message.kind === "question") return context.fromGroup ? "now" : "skip";
  // Agent 之间的往来不推（委派、子任务的回复）
  if (context.mentionsAgent || context.parentSenderType === "agent") return "skip";
  if (context.fromGroup) return "now";
  if (level === "room" && !context.pushedPrivately) return "batch";
  return "skip";
}

/** 只有房主能点的按钮：群里的卡片一律去掉（服务端另外按操作人校验） */
const GROUP_SAFE_ACTIONS = new Set(["answer"]);

const HOME_PATH = /(?:\/Users|\/home)\/[^/\s"'`)]+|[A-Za-z]:\\Users\\[^\\\s"'`)]+/g;
/** 网址里的登录票、设置令牌：群里谁点都会以房主身份进入 */
const SECRET_PARAMS = ["login", "setup", "token", "ticket"];

/** 推进群的文字：本机的用户目录换成 ~，网址里的票据参数去掉 */
export function redactForGroup(text: string): string {
  return stripSecretUrls(text.replace(HOME_PATH, "~"));
}

/** 文字里每个网址都去掉登录票、设置令牌这类参数（其余字原样） */
export function stripSecretUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"'`)]+/g, (raw) => stripSecretParams(raw));
}

export function stripSecretParams(raw: string): string {
  try {
    const url = new URL(raw);
    let changed = false;
    for (const key of SECRET_PARAMS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? url.toString() : raw;
  } catch {
    return raw;
  }
}

/** 发到群里的卡片：去掉只有房主能点的按钮、票据参数和本机路径 */
export function redactRichForGroup(rich: ImRich): ImRich {
  const next: ImRich = { ...rich, summary: redactForGroup(rich.summary) };
  if (next.body) next.body = redactForGroup(next.body);
  if (next.note) next.note = redactForGroup(next.note);
  delete next.footer;
  const safe = <T extends { value: Record<string, string> }>(items: T[] | undefined) =>
    (items ?? []).filter((item) => GROUP_SAFE_ACTIONS.has(item.value.do ?? ""));
  if (next.sections) {
    next.sections = next.sections.map((section) => {
      const { menu, ...rest } = section;
      const kept = safe(menu);
      return {
        ...rest,
        body: redactForGroup(section.body),
        ...(kept.length ? { menu: kept } : {}),
      };
    });
  }
  if (next.details) {
    next.details = next.details.map((detail) => ({ ...detail, body: redactForGroup(detail.body) }));
  }
  if (next.steps) {
    next.steps = next.steps.map((step) => ({
      ...step,
      ...(step.detail ? { detail: redactForGroup(step.detail) } : {}),
    }));
  }
  if (next.actions) {
    const actions = safe(next.actions);
    if (actions.length) next.actions = actions;
    else delete next.actions;
  }
  if (next.menu) {
    const menu = safe(next.menu);
    if (menu.length) next.menu = menu;
    else delete next.menu;
  }
  if (next.more) {
    const actions = safe(next.more.actions);
    if (actions.length) next.more = { ...next.more, actions };
    else delete next.more;
  }
  if (next.link) next.link = { ...next.link, url: stripSecretParams(next.link.url) };
  return next;
}

/** 房间 ID：群名能转成 ASCII 的用转写，中文等用 feishu-<群 ID 摘要>；撞了由调用方加后缀 */
export function roomIdForGroup(name: string, chatId: string): string {
  const ascii = name
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  if (ascii.length >= 3) return ascii;
  return `feishu-${createHash("sha256").update(chatId).digest("hex").slice(0, 8)}`;
}

/** 房间成员名：飞书名字去掉不能用的字符；空了用「飞书用户-末 4 位」 */
export function guestBaseName(name: string | undefined, openId: string): string {
  const cleaned = (name ?? "")
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}_.-]/gu, "")
    .slice(0, 24);
  return cleaned || `feishu-${openId.slice(-4)}`;
}

/** 同名时区分：加 open_id 末 4 位（还撞就再加序号） */
export function guestNameCandidates(base: string, openId: string): string[] {
  const tail = openId.replace(/[^\w]/g, "").slice(-4) || "user";
  return [
    base,
    `${base}-${tail}`.slice(0, 32),
    ...[2, 3, 4, 5].map((n) => `${base}-${tail}${n}`.slice(0, 32)),
  ];
}

/** 每个访客的发言频率上限：每分钟 6 条、每小时 60 条 */
export const GUEST_RATE = { perMinute: 6, perHour: 60 } as const;

export class GuestRateLimiter {
  private readonly hits = new Map<string, number[]>();

  /** 记一次；超限返回 false（超限的那次不计入） */
  take(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < 60 * 60_000);
    const lastMinute = recent.filter((at) => now - at < 60_000).length;
    if (lastMinute >= GUEST_RATE.perMinute || recent.length >= GUEST_RATE.perHour) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}
