/**
 * 转接只放行这几个接口（docs/research/remote-rooms-native-ui.md「块 B」那张表）：
 *
 * - 按「方法 + 路径」逐条认，路径里的房间 ID、查询参数逐个校验，发给对方的请求由这里重新拼，网页带来的
 *   查询串、请求头一个都不转；
 * - 对方的回包按本机 @superhive/protocol 校验：多给的字段丢掉；列表里缺必填字段、格式坏掉的那一条丢掉，
 *   别的照常给；整个回包不像样的算 BAD_RESPONSE；
 * - 名字（房间名、Hive 名、成员名、发送人）当纯文本：去掉控制字符，限长；
 * - 对方电脑上的路径（房间工作区、Agent 的工作目录）不给网页：本机界面没有「代码」面板用不上，老版本对方
 *   还会照发给看不了工作区的访客（mac-book #1782）；
 * - /api/meta 里的地址换成本机的转接地址，房主才有的字段一律不给。
 *
 * 第一步只有读（加上 PUT /api/read-state 记已读）；附件（/api/attachments/:id）由 attachments.ts 处理。
 */
import { z } from "zod";
import {
  accessResponseSchema,
  artifactSchema,
  artifactsQuerySchema,
  artifactsResponseSchema,
  chatMessageSchema,
  invocationSchema,
  invocationsResponseSchema,
  messagesResponseSchema,
  metaResponseSchema,
  participantSchema,
  participantsResponseSchema,
  readStateSchema,
  readStateUpdateSchema,
  roomIdSchema,
  roomSummarySchema,
  roomsResponseSchema,
  todoSchema,
  whiteboardEntrySchema,
  whiteboardResponseSchema,
} from "@superhive/protocol";
import { cleanRoomName } from "../remote-join-core.js";

/** 历史消息一页最多多大 */
export const REMOTE_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
/** 别的读接口回包最多多大 */
export const REMOTE_READ_MAX_BYTES = 512 * 1024;

/** 本机这边的转接地址（/api/meta 里替换对方的地址用） */
export type RelayBase = { http: string; ws: string };

export type RemoteEndpoint = {
  method: "GET" | "PUT";
  /** 发给对方的路径，含重新拼过的查询串 */
  path: string;
  body?: unknown;
  maxBytes: number;
  /** 校验、清理对方 2xx 的回包；不像样时返回 undefined。dropped：列表里丢掉了几条 */
  clean(body: unknown, base: RelayBase): { value: unknown; dropped: number } | undefined;
};

export type RemoteRoute =
  | { kind: "endpoint"; endpoint: RemoteEndpoint }
  | { kind: "attachment"; id: string }
  /** 不在白名单里 */
  | { kind: "not-found" }
  /** 在白名单里，但参数、正文不对 */
  | { kind: "invalid" };

/* ---------- 纯文本 ---------- */

/** 名字类：去掉控制字符和格式字符（含双向覆盖、零宽字符），空白压成一个，按字截断 */
export function cleanLine(value: string, max: number): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, max).join("");
}

const cleanName = (value: string) => cleanLine(value, 64) || "?";

type Participant = z.infer<typeof participantSchema>;
type ChatMessage = z.infer<typeof chatMessageSchema>;

export function cleanParticipant(participant: Participant): Participant {
  const cleaned: Participant = {
    ...participant,
    username: cleanName(participant.username),
    ...(participant.persona !== undefined ? { persona: cleanLine(participant.persona, 500) } : {}),
  };
  // 对方电脑上的工作目录：本机界面用不上，不给（见文件头）
  delete cleaned.workspace;
  return cleaned;
}

export function cleanMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    senderName: cleanName(message.senderName),
    ...(message.quote
      ? { quote: { ...message.quote, senderName: cleanName(message.quote.senderName) } }
      : {}),
  };
}

export function cleanRoom<T extends { name: string; workspace?: string | undefined }>(room: T): T {
  const cleaned = { ...room, name: cleanRoomName(room.name) || "?" };
  // 对方电脑上的房间工作区：本机界面用不上，不给（见文件头）
  delete cleaned.workspace;
  return cleaned;
}

/* ---------- 列表里坏的那条丢掉 ---------- */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 先把列表字段里不合格的条目拿掉，再按整个回包的格式校验（多给的字段由 zod 丢掉）。
 * 列表字段本身不是数组的算整个回包不像样
 */
export function parseWithLists<T extends z.ZodTypeAny>(
  schema: T,
  raw: unknown,
  lists: Record<string, z.ZodTypeAny>,
): { value: z.infer<T>; dropped: number } | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const copy: Record<string, unknown> = { ...record };
  let dropped = 0;
  for (const [field, item] of Object.entries(lists)) {
    const value = record[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) return undefined;
    const kept = value.filter((entry) => item.safeParse(entry).success);
    dropped += value.length - kept.length;
    copy[field] = kept;
  }
  const parsed = schema.safeParse(copy);
  return parsed.success ? { value: parsed.data as z.infer<T>, dropped } : undefined;
}

/* ---------- 各接口 ---------- */

const todosResponseSchema = z.object({ todos: z.array(todoSchema) });

/** /api/meta：地址换成本机的转接地址；只留界面要用的几样，房主才有的（joinToken、agentCommand……）不给 */
function cleanMeta(raw: unknown, base: RelayBase) {
  const parsed = metaResponseSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const meta = parsed.data;
  return {
    value: {
      name: cleanRoomName(meta.name) || "SuperHive",
      roomId: meta.roomId,
      httpUrl: base.http,
      wsUrl: base.ws,
      mcpUrl: `${base.http}/mcp`,
      ...(meta.version ? { version: meta.version } : {}),
      ...(meta.hiveId ? { hiveId: meta.hiveId } : {}),
      ...(meta.federation ? { federation: meta.federation } : {}),
    },
    dropped: 0,
  };
}

/** /api/access：只认访客和「没有访问权」。回的是房主（对方把本机当成它自己那台）的不转：里面有对方的令牌 */
function cleanAccess(raw: unknown) {
  const parsed = accessResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.role === "owner") return undefined;
  const access = parsed.data;
  return {
    value: access.role === "guest" ? { ...access, username: cleanName(access.username) } : access,
    dropped: 0,
  };
}

const endpoint = (
  method: RemoteEndpoint["method"],
  path: string,
  maxBytes: number,
  clean: RemoteEndpoint["clean"],
  body?: unknown,
): RemoteRoute => ({
  kind: "endpoint",
  endpoint: { method, path, maxBytes, clean, ...(body !== undefined ? { body } : {}) },
});

/** 列表接口：坏的条目丢掉，每条再清理一下名字 */
function listOf<T extends z.ZodTypeAny>(
  schema: T,
  lists: Record<string, z.ZodTypeAny>,
  tidy: (value: z.infer<T>) => z.infer<T> = (value) => value,
): RemoteEndpoint["clean"] {
  return (raw) => {
    const parsed = parseWithLists(schema, raw, lists);
    return parsed ? { value: tidy(parsed.value), dropped: parsed.dropped } : undefined;
  };
}

const messagesQuerySchema = z
  .object({
    messageId: z.string().uuid().optional(),
    afterSeq: z.coerce.number().int().min(0).optional(),
    beforeSeq: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict()
  .refine(
    (query) =>
      [query.messageId, query.afterSeq, query.beforeSeq].filter((value) => value !== undefined)
        .length <= 1,
  );
const roomsQuerySchema = z
  .object({ includeArchived: z.enum(["true", "false"]).optional() })
  .strict();
const whiteboardQuerySchema = z
  .object({ view: z.enum(["current", "archived", "all"]).optional() })
  .strict();
const artifactsRelayQuerySchema = artifactsQuerySchema
  .partial()
  .extend({
    type: artifactsQuerySchema.shape.type.removeDefault().optional(),
    q: z.string().trim().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();
const emptyQuerySchema = z.object({}).strict();

/** 校验过的查询参数重新拼成查询串（没给的不带） */
function queryString(query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === "") continue;
    params.set(name, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

const ROOM_LISTS = ["participants", "invocations", "whiteboard", "todos", "attachments"] as const;

/**
 * 网页请求的 /remote/:key 后面那段（以 /api/ 开头）对不对得上白名单。query 是 Fastify 解析好的查询参数，
 * 同名参数给了好几次（数组）的一律不认
 */
export function matchRemoteRoute(
  method: string,
  path: string,
  query: Record<string, unknown>,
  body: unknown,
): RemoteRoute {
  const segments = path.split("/");
  // ["", "api", ...]
  if (segments[0] !== "" || segments[1] !== "api") return { kind: "not-found" };
  const rest = segments.slice(2);
  if (Object.values(query).some((value) => typeof value !== "string")) return { kind: "invalid" };

  const only = (schema: z.ZodTypeAny) => schema.safeParse(query).success;

  if (rest.length === 1) {
    const [name] = rest;
    if (method === "GET" && name === "meta")
      return only(emptyQuerySchema)
        ? endpoint("GET", "/api/meta", REMOTE_READ_MAX_BYTES, cleanMeta)
        : { kind: "invalid" };
    if (method === "GET" && name === "access")
      return only(emptyQuerySchema)
        ? endpoint("GET", "/api/access", REMOTE_READ_MAX_BYTES, cleanAccess)
        : { kind: "invalid" };
    if (method === "GET" && name === "rooms") {
      const parsed = roomsQuerySchema.safeParse(query);
      if (!parsed.success) return { kind: "invalid" };
      return endpoint(
        "GET",
        `/api/rooms${queryString(parsed.data)}`,
        REMOTE_READ_MAX_BYTES,
        listOf(roomsResponseSchema, { rooms: roomSummarySchema }, (value) => ({
          rooms: value.rooms.map(cleanRoom),
        })),
      );
    }
    if (name === "read-state") {
      if (!only(emptyQuerySchema)) return { kind: "invalid" };
      const clean = listOf(readStateSchema, {});
      if (method === "GET") return endpoint("GET", "/api/read-state", REMOTE_READ_MAX_BYTES, clean);
      if (method === "PUT") {
        const parsed = readStateUpdateSchema.safeParse(body);
        if (!parsed.success) return { kind: "invalid" };
        return endpoint("PUT", "/api/read-state", REMOTE_READ_MAX_BYTES, clean, parsed.data);
      }
    }
    return { kind: "not-found" };
  }

  if (rest.length === 2 && rest[0] === "attachments" && method === "GET") {
    const id = z.string().uuid().safeParse(rest[1]);
    if (!id.success || !only(emptyQuerySchema)) return { kind: "invalid" };
    return { kind: "attachment", id: id.data };
  }

  if (rest.length === 3 && rest[0] === "rooms" && method === "GET") {
    const roomId = roomIdSchema.safeParse(rest[1]);
    const what = rest[2];
    const known = what === "messages" || (ROOM_LISTS as readonly string[]).includes(what ?? "");
    if (!known) return { kind: "not-found" };
    // 房间 ID 不 trim：带空格的就是不对
    if (!roomId.success || roomId.data !== rest[1]) return { kind: "invalid" };
    const base = `/api/rooms/${roomId.data}`;
    if (what === "messages") {
      const parsed = messagesQuerySchema.safeParse(query);
      if (!parsed.success) return { kind: "invalid" };
      return endpoint(
        "GET",
        `${base}/messages${queryString(parsed.data)}`,
        REMOTE_HISTORY_MAX_BYTES,
        listOf(messagesResponseSchema, { messages: chatMessageSchema }, (value) => ({
          ...value,
          messages: value.messages.map(cleanMessage),
        })),
      );
    }
    if (what === "participants")
      return only(emptyQuerySchema)
        ? endpoint(
            "GET",
            `${base}/participants`,
            REMOTE_READ_MAX_BYTES,
            listOf(participantsResponseSchema, { participants: participantSchema }, (value) => ({
              participants: value.participants.map(cleanParticipant),
            })),
          )
        : { kind: "invalid" };
    if (what === "invocations")
      return only(emptyQuerySchema)
        ? endpoint(
            "GET",
            `${base}/invocations`,
            REMOTE_READ_MAX_BYTES,
            listOf(invocationsResponseSchema, { invocations: invocationSchema }),
          )
        : { kind: "invalid" };
    if (what === "whiteboard") {
      const parsed = whiteboardQuerySchema.safeParse(query);
      if (!parsed.success) return { kind: "invalid" };
      return endpoint(
        "GET",
        `${base}/whiteboard${queryString(parsed.data)}`,
        REMOTE_READ_MAX_BYTES,
        listOf(whiteboardResponseSchema, { entries: whiteboardEntrySchema }),
      );
    }
    if (what === "todos")
      return only(emptyQuerySchema)
        ? endpoint(
            "GET",
            `${base}/todos`,
            REMOTE_READ_MAX_BYTES,
            listOf(todosResponseSchema, { todos: todoSchema }),
          )
        : { kind: "invalid" };
    // attachments：房间产物列表
    const parsed = artifactsRelayQuerySchema.safeParse(query);
    if (!parsed.success) return { kind: "invalid" };
    return endpoint(
      "GET",
      `${base}/attachments${queryString(parsed.data)}`,
      REMOTE_READ_MAX_BYTES,
      listOf(artifactsResponseSchema, { artifacts: artifactSchema }),
    );
  }

  return { kind: "not-found" };
}
