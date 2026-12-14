/** 连对方出错时回给网页的：HTTP 状态、错误码、说给人听的话（HTTP 转接和 WebSocket 转接共用） */
import type { ServerTextKey } from "@superhive/protocol";
import type { PeerErrorCode } from "./peers.js";

export const REMOTE_ERRORS: Record<
  PeerErrorCode,
  { status: number; code: string; text: ServerTextKey }
> = {
  UNKNOWN_PEER: { status: 404, code: "REMOTE_UNKNOWN", text: "error.guestRooms.notFound" },
  NO_IDENTITY: { status: 409, code: "REMOTE_LEGACY", text: "error.remote.legacy" },
  ENDED: { status: 410, code: "REMOTE_ENDED", text: "error.remote.ended" },
  BAD_PATH: { status: 404, code: "REMOTE_NOT_FOUND", text: "error.remote.notFound" },
  UNRESOLVABLE: { status: 502, code: "REMOTE_UNREACHABLE", text: "error.remote.unreachable" },
  BLOCKED: { status: 403, code: "REMOTE_BLOCKED", text: "error.remote.blocked" },
  SELF: { status: 403, code: "REMOTE_BLOCKED", text: "error.remote.blocked" },
  UNREACHABLE: { status: 502, code: "REMOTE_UNREACHABLE", text: "error.remote.unreachable" },
  TIMEOUT: { status: 504, code: "REMOTE_TIMEOUT", text: "error.remote.timeout" },
  REDIRECT: { status: 502, code: "REMOTE_BAD_RESPONSE", text: "error.remote.badResponse" },
  TOO_LARGE: { status: 502, code: "REMOTE_TOO_LARGE", text: "error.remote.tooLarge" },
  BAD_RESPONSE: { status: 502, code: "REMOTE_BAD_RESPONSE", text: "error.remote.badResponse" },
  RATE_LIMITED: { status: 429, code: "REMOTE_RATE_LIMITED", text: "error.remote.rateLimited" },
};
