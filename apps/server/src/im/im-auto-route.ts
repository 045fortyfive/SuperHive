/**
 * 私聊里不用先切房间：每条消息自己决定进哪个房间。中枢按优先级从高到低判断，前面能定下来就不往后走：
 * 1. 开头写明去处（确定）：「#房间 内容」「@Agent 内容」，只对这一条生效、不改当前房间。
 *    写在开头的去处比「引用了哪张卡片」更明确，所以排在回复路由前面（引用其他房间的卡片再写 #房间 时按 #房间）。
 * 2. 回复哪条就进哪个房间（确定）：引用回复任何一条推送（卡片、文字、文件）或自己发过的消息。
 * 3. 智能分配（猜的，连接上可关）：最近 STICKY_MS 内一直在和某个房间说话就留在那里；
 *    否则由 Server 调一次本机小模型（见 im-room-guess.ts）按房间名、工作区、Agent、最近在聊什么来判断，
 *    拿不准、超时或没有可用的 CLI 时退回关键词匹配，再不行就进当前房间。
 * 这里只放纯函数（解析、关键词匹配），读房间、发消息都在 im-hub.ts。
 */
import { matchAgents } from "./im-routing.js";

/** 可以去的房间：房主在里面、没归档 */
export type RouteRoom = {
  id: string;
  name: string;
  /** 房间里的 Agent 名 */
  agents: string[];
  workspace?: string;
  branch?: string;
  /** 最近几条消息的一行摘要（从早到晚），给小模型看在聊什么 */
  recent?: string[];
  /** 最近一条消息的时间（毫秒） */
  lastActivityAt?: number;
};

export type Directive =
  | { kind: "none" }
  /** 「#房间 内容」：content 是去掉去处后的正文，可能为空（只写了 #房间） */
  | { kind: "room"; roomId: string; content: string }
  /** 「@Agent 内容」：Agent 不在当前房间、只在一个房间里；content 里的简写已换成全名 */
  | { kind: "agent"; roomId: string; agent: string; content: string }
  /** 写了去处但对不上：照常进当前房间，回一句没找到 */
  | { kind: "missing"; sigil: "#" | "@"; token: string }
  /**
   * 对上了不止一个：#前缀 对上几个房间、@Agent 在几个房间里（roomIds，agent 为全名）、
   * 或 @简写 对上几个不同的 Agent（agents）
   */
  | {
      kind: "ambiguous";
      sigil: "#" | "@";
      token: string;
      roomIds: string[];
      agent?: string;
      agents?: string[];
      /** 选好房间后发的正文（@ 的写法已换成全名） */
      content: string;
    };

/** 最近这么久一直在和某个房间说话，没写去处的消息就留在那里 */
export const STICKY_MS = 15 * 60_000;
/** 小模型判断的置信度到这个数才直接投过去，否则留在当前房间 */
export const AUTO_ROUTE_CONFIDENCE = 0.75;
/** 这么短的消息（「好」「继续」「ok」）不去猜：留在当前房间或最近的房间 */
export const MIN_GUESS_LENGTH = 4;
/** 歧义时最多列几个候选 */
const MAX_CANDIDATES = 5;

const SEPARATORS = /^[\s,，:：]+/u;
const ROOM_TOKEN = /^[^\s,，:：#＃@＠]{1,64}/u;
const AGENT_TOKEN = /^[\p{L}\p{N}_.-]{1,64}/u;

function lower(value: string): string {
  return value.toLocaleLowerCase();
}

/** 去处后面要么结束，要么是空白、逗号、冒号 */
function boundaryAt(text: string, index: number): boolean {
  return index >= text.length || SEPARATORS.test(text.slice(index));
}

/**
 * 解析开头的去处。只看最开头：「# 标题」（# 后面直接是空格）是 Markdown 标题，「#8784」是消息编号，都不算。
 * currentRoomId 的 Agent 交给原来的简写规则（im-routing.ts），这里只处理别的房间的 Agent；
 * humans 是当前房间里的人：「@张三」不是写错了 Agent，不回「没找到」。
 */
export function parseDirective(
  text: string,
  rooms: RouteRoom[],
  currentRoomId: string,
  humans: string[] = [],
): Directive {
  const trimmed = text.trimStart();
  const sigil = trimmed[0];
  if (sigil === "#" || sigil === "＃") return roomDirective(trimmed.slice(1), rooms);
  if (sigil === "@" || sigil === "＠") {
    return agentDirective(trimmed.slice(1), rooms, currentRoomId, humans);
  }
  return { kind: "none" };
}

function roomDirective(rest: string, rooms: RouteRoom[]): Directive {
  const restLower = lower(rest);
  // 带空格的房间名（「SuperHive 开发」）：整个名字写全了就按整个名字
  const spaced = rooms
    .filter(
      (room) =>
        /\s/u.test(room.name) &&
        restLower.startsWith(lower(room.name)) &&
        boundaryAt(rest, room.name.length),
    )
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (spaced) {
    return {
      kind: "room",
      roomId: spaced.id,
      content: rest.slice(spaced.name.length).replace(SEPARATORS, ""),
    };
  }
  const token = ROOM_TOKEN.exec(rest)?.[0];
  if (!token || !boundaryAt(rest, token.length)) return { kind: "none" };
  const query = lower(token);
  const content = rest.slice(token.length).replace(SEPARATORS, "");
  const byId = rooms.filter((room) => lower(room.id) === query);
  const exact = byId.length ? byId : rooms.filter((room) => lower(room.name) === query);
  if (exact.length === 1) return { kind: "room", roomId: exact[0]!.id, content };
  // 消息编号（#8784）不是房间
  if (/^\d+$/u.test(token)) return { kind: "none" };
  // 中文习惯不打空格：「#dev帮我看下」「#文档站改下首页」，取最长的那个房间名
  const glued = rooms
    .flatMap((room) => [room.id, room.name].map((name) => ({ room, name })))
    .filter(({ name }) => {
      if (name.length >= token.length || !query.startsWith(lower(name))) return false;
      const next = token[name.length]!;
      return !/[A-Za-z0-9_-]/u.test(next) || !/[A-Za-z0-9_-]$/u.test(name);
    })
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (glued) {
    return {
      kind: "room",
      roomId: glued.room.id,
      content: `${token.slice(glued.name.length)}${rest.slice(token.length)}`.replace(
        SEPARATORS,
        "",
      ),
    };
  }
  const prefixed = rooms.filter(
    (room) => lower(room.id).startsWith(query) || lower(room.name).startsWith(query),
  );
  if (prefixed.length === 1) return { kind: "room", roomId: prefixed[0]!.id, content };
  if (prefixed.length > 1) {
    return {
      kind: "ambiguous",
      sigil: "#",
      token,
      // 最近有动静的房间排前面，一样时按名字
      roomIds: [...prefixed]
        .sort(
          (a, b) =>
            (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name),
        )
        .slice(0, MAX_CANDIDATES)
        .map((room) => room.id),
      content,
    };
  }
  return { kind: "missing", sigil: "#", token };
}

function agentDirective(
  rest: string,
  rooms: RouteRoom[],
  currentRoomId: string,
  humans: string[],
): Directive {
  const token = AGENT_TOKEN.exec(rest)?.[0];
  if (!token) return { kind: "none" };
  const current = rooms.find((room) => room.id === currentRoomId);
  // 当前房间就有：照原来的简写规则在当前房间里处理（对上几个时那边会让人选）
  if (current && matchAgents(token, current.agents, "loose").length) return { kind: "none" };
  if (humans.some((name) => lower(name) === lower(token))) return { kind: "none" };
  const others = rooms.filter((room) => room.id !== currentRoomId);
  const names = [...new Set(others.flatMap((room) => room.agents))];
  const hits = matchAgents(token, names, "loose");
  if (!hits.length) return { kind: "missing", sigil: "@", token };
  const content = `@${hits[0]}${rest.slice(token.length)}`;
  if (hits.length > 1) {
    return {
      kind: "ambiguous",
      sigil: "@",
      token,
      roomIds: [],
      agents: hits.slice(0, MAX_CANDIDATES),
      content,
    };
  }
  const agent = hits[0]!;
  const homes = others.filter((room) => room.agents.includes(agent));
  if (homes.length === 1) return { kind: "agent", roomId: homes[0]!.id, agent, content };
  return {
    kind: "ambiguous",
    sigil: "@",
    token,
    agent,
    // 最近有动静的房间排前面
    roomIds: [...homes]
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
      .slice(0, MAX_CANDIDATES)
      .map((room) => room.id),
    content,
  };
}

/* ---------- 关键词匹配：没有可用的小模型时的兜底 ---------- */

export type RoomGuess = {
  roomId: string;
  /** 0～1 */
  confidence: number;
  /** keyword：关键词匹配；model：小模型 */
  by: "keyword" | "model";
};

const ASCII_WORD = /^[A-Za-z0-9_.-]+$/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** text 里有没有把 word 当一个词写出来：英文按词边界，中文按包含 */
function mentions(text: string, word: string): boolean {
  if (!word) return false;
  if (!ASCII_WORD.test(word)) return word.length >= 2 && lower(text).includes(lower(word));
  if (word.length < 3) return false;
  return new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(word)}($|[^A-Za-z0-9_-])`, "iu").test(text);
}

function basename(dir: string | undefined): string {
  if (!dir) return "";
  const parts = dir.split(/[\\/]+/u).filter(Boolean);
  return parts.at(-1) ?? "";
}

/**
 * 消息里直接写到了某个房间（房间名、ID、工作区目录名、只在那个房间里的 Agent 名）才算，
 * 而且要明显领先第二名、也领先当前房间；其余一律不猜
 */
export function keywordGuess(
  text: string,
  rooms: RouteRoom[],
  currentRoomId: string,
): RoomGuess | undefined {
  if (rooms.length < 2) return undefined;
  const agentHomes = new Map<string, number>();
  for (const room of rooms) {
    for (const agent of room.agents) agentHomes.set(agent, (agentHomes.get(agent) ?? 0) + 1);
  }
  const scored = rooms
    .map((room) => {
      let score = 0;
      if (mentions(text, room.name) || (room.id !== room.name && mentions(text, room.id))) {
        score += 3;
      }
      const folder = basename(room.workspace);
      // 工作区目录名够长才算明确（「web」「app」这种太常见）
      if (folder && folder !== room.name && folder !== room.id && mentions(text, folder)) {
        score += folder.length >= 5 ? 3 : 2;
      }
      // 只在这个房间里的 Agent 名写全了，和写房间名一样明确
      if (room.agents.some((agent) => agentHomes.get(agent) === 1 && mentions(text, agent))) {
        score += 3;
      }
      return { room, score };
    })
    .sort((a, b) => b.score - a.score);
  const [top, second] = scored;
  if (!top || top.score < 3) return undefined;
  if (second && top.score - second.score < 2) return undefined;
  if (top.room.id === currentRoomId) return undefined;
  return { roomId: top.room.id, confidence: 0.8, by: "keyword" };
}
