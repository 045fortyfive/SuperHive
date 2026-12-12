import { renderServerText, type WireServerText } from "@superhive/protocol";
import type { FastifyServerOptions } from "fastify";

/**
 * 写进 Server 日志的错误一律先过这里：平台 SDK（飞书、个人微信）的接口出错时抛的是 axios 错误对象，
 * 里面的 config、request 带着请求头（Authorization 里有 tenant_access_token）和请求体（换 token 时有 app_secret）。
 * pino 会调它的 toJSON 或者逐个字段写出来，token 就进了日志；普通 Error 序列化出来又是 {}，看不到原因。
 * 这里只挑一句说明、HTTP 状态码、平台的错误码和说明、log_id，别的一律不带
 */

/** 一句话里每一段最长多少字：平台返回整页 HTML 时不把日志撑满 */
const MAX_PART = 500;
/** 原因（cause）最多往下找几层 */
const MAX_DEPTH = 3;
/** 这些字段名的值不往日志里写，哪怕只是一句文字（链接里可能带 access_token） */
const SENSITIVE_KEY =
  /authorization|cookie|token|secret|password|passwd|credential|header|^(url|uri|href)$/i;

type Fields = Record<string, unknown>;
type LoggerSetting = NonNullable<FastifyServerOptions["logger"]>;
/** 日志里 err 字段的样子；没有调用栈的（不是 Error 的对象）不写 stack */
type SerializedError = { type: string; message: string; stack?: string; [key: string]: unknown };

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null;
}

/** 只认文字、数字和布尔值；对象一律不认，免得把整个对象转成字符串写进去 */
function text(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.length > MAX_PART ? `${trimmed.slice(0, MAX_PART)}…` : trimmed;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** 服务端自己抛的错误带着结构化文案（HiveError、ImTextError、MailError）：按中文写出来，MailError 的 message 只是文案的 key */
function serverTextOf(value: Fields): string | undefined {
  const candidate = value.text;
  if (!isRecord(candidate) || typeof candidate.key !== "string") return undefined;
  try {
    return text(renderServerText(candidate as WireServerText, "zh-CN"));
  } catch {
    return undefined;
  }
}

function typeName(value: object): string {
  const name = (value as { name?: unknown }).name;
  if (typeof name === "string" && name) return name;
  return value.constructor?.name || "Object";
}

function summaryParts(error: unknown, depth: number): string[] {
  if (typeof error === "string") return error ? [error] : [];
  if (!isRecord(error)) return [String(error)];
  if (Array.isArray(error)) {
    return depth >= MAX_DEPTH ? [] : error.flatMap((item) => summaryParts(item, depth + 1));
  }
  const response = isRecord(error.response) ? error.response : undefined;
  const data = isRecord(response?.data) ? response.data : undefined;
  const platformError = isRecord(data?.error) ? data.error : undefined;
  // 只认数字：别的错误对象上也可能有个叫 status 的字段（如「failed」）
  const status = [response?.status, error.status].find((value) => typeof value === "number");
  const parts = [
    serverTextOf(error) ?? text(error.message) ?? text(error.msg),
    // 平台返回的说明，如飞书的「invalid param」
    text(data?.msg) ?? text(data?.message),
    status === undefined ? undefined : `HTTP ${String(status)}`,
    text(data?.code) ?? text(error.code),
    // 找飞书排查要这个 ID；不敏感
    text(error.log_id) ?? text(platformError?.log_id),
  ].filter((part): part is string => part !== undefined);
  if (error.cause !== undefined && depth < MAX_DEPTH) {
    const cause = summaryParts(error.cause, depth + 1);
    if (cause.length) parts.push(`cause: ${cause.join(" · ")}`);
  }
  return parts;
}

/**
 * 错误的一句话说明：说明文字、HTTP 状态码、平台错误码和说明、log_id、原因，用「 · 」隔开。
 * 不带请求头、请求体、请求地址；什么都认不出时只写类型名
 */
export function errorSummary(error: unknown): string {
  try {
    const parts = [...new Set(summaryParts(error, 0))];
    if (parts.length) return parts.join(" · ");
    return isRecord(error) ? `[${typeName(error)}]` : String(error);
  } catch {
    // 写日志不能因为读错误对象的字段出错而抛出去
    return "[unreadable error]";
  }
}

/** 中枢（IM、邮箱）交给日志的 detail：文字、数字原样，错误对象和别的对象先转成一句话 */
export function safeLogDetail(detail: unknown): unknown {
  if (detail === undefined || detail === null) return detail;
  if (typeof detail === "string" || typeof detail === "number" || typeof detail === "boolean") {
    return detail;
  }
  return errorSummary(detail);
}

/**
 * 代替 pino 自带的 err 序列化：自带的会把错误对象上的字段逐个写出来，axios 错误的 config、request 也在里面。
 * 这里留类型、一句话说明、调用栈，以及错误自己带的文字和数字字段（code、errno、syscall、path 这类），
 * 对象字段和看名字像凭据的字段一律不写
 */
export function safeErrorSerializer(value: unknown): SerializedError {
  if (!isRecord(value)) return { type: typeof value, message: errorSummary(value) };
  const out: SerializedError = { type: typeName(value), message: errorSummary(value) };
  try {
    const stack = (value as { stack?: unknown }).stack;
    if (typeof stack === "string") out.stack = stack;
    for (const [key, field] of Object.entries(value)) {
      if (key in out || key === "msg" || key === "name" || SENSITIVE_KEY.test(key)) continue;
      if (
        field === null ||
        typeof field === "string" ||
        typeof field === "number" ||
        typeof field === "boolean"
      ) {
        out[key] = field;
      }
    }
  } catch {
    // 读字段出错时只留类型和那句说明
  }
  return out;
}

/**
 * Fastify 的日志设置换上安全的 err 序列化。`{ err: error }`、`log.error(error)`，以及 Fastify 自己记 500 错误时
 * 都经它，不用一处处去查交进来的是不是 SDK 的错误对象
 */
export function withSafeErrorLogging(logger: LoggerSetting): LoggerSetting {
  if (!logger) return logger;
  const options = logger === true ? {} : logger;
  // Fastify 的类型要求 stack 一定有；pino 写日志时会略过 undefined，没有就不写
  const err = safeErrorSerializer as NonNullable<NonNullable<typeof options.serializers>["err"]>;
  return { ...options, serializers: { ...options.serializers, err } };
}
