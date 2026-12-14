/**
 * 「加入别人的房间」里不碰 Electron、不碰文件的那部分：解析链接，向对方服务器查邀请、查你在那边是谁，
 * 换邀请、给自己的访客身份带 Agent、用房主登录链接换房主设备。网络请求和「对方页面用的存储」都由调用方传进来。
 *
 * 这一份有两个一模一样的副本：
 * - apps/desktop/src/remote-join-core.ts：桌面端主进程用，存储是 REMOTE_PARTITION 里对方页面的 localStorage
 *   （见 remote-join.ts、main.ts）；
 * - apps/server/src/remote-join-core.ts：本机 Hive 替网页版用，存储是数据目录里的 guest-rooms.json
 *   （见 guest-rooms.ts）。
 * 两份由 apps/server/src/remote-join-core.test.ts 核对逐字相同：改的时候两边一起改。所以这里不 import 任何东西。
 *
 * - 对方的服务器不可信：只取校验过的字段，名字、房间名只当纯文本；房主凭证（/api/access 给房主的 joinToken）
 *   不往外传。
 * - 对方是老版本（没有查邀请的接口、回的不像 Hive）、跳到了别的地址、连不上时不硬来：调用方照旧打开链接，
 *   由对方页面问名字。
 * - 粘贴的是那台 Hive 的房主登录链接（`/?login=<票>`，「在其他设备登录」里生成）：点了以后拿票换一个
 *   房主设备会话，存进对方页面用的存储，换掉原来的访客身份。票只 POST 给链接里那台服务器（不跟着跳转），
 *   不放进任何页面的地址，也不记进打开过的服务器列表；查链接时不用票（只能用一次）。
 */

/* ---------- 面板和调用方之间的数据形状 ---------- */

/**
 * 面板里显示的「这个链接会把你带到哪里」：都是从对方服务器上查的，不看链接里另写的说明文字。
 * 对方的服务器不可信：房间名、名字只当纯文本显示
 */
export type JoinInspectView = {
  origin: string;
  host: string;
  /** 链接里写的房间（# 后面的）；有邀请时以 identity 里邀请的房间为准 */
  roomId?: string;
  /** 对方 Hive 的名字：以前打开过、对方页面汇报过的 */
  serverName?: string;
  identity: JoinIdentity;
  /** 上次在这台服务器上用的名字（对方页面自己存的） */
  lastName?: string;
};

export type JoinIdentity =
  /**
   * 用链接里的邀请加入：填名字，点「加入」。state 是邀请现在的状态，不是 valid 的加入不了。
   * previous：这台客户端在那边已经有一个访客身份（另一个房间的）。multiRoom 时对方能让一个身份进好几个房间：
   * 名字不变就把这个房间加到原来的身份上，换了名字才换成新身份；没有 multiRoom（老版本对方）加入后总是换成新的
   */
  | {
      kind: "invite";
      state: "valid" | "expired" | "revoked" | "invalid";
      roomId?: string;
      /** 对方给的房间名（新版对方 Hive 查邀请时才给） */
      roomName?: string;
      /** null 是永久 */
      expiresAt?: string | null;
      previous?: { username: string; roomId: string; multiRoom?: boolean };
    }
  /** 之前加入过（这个房间、或链接里没有邀请）：直接用那个身份进去，还能带 Agent */
  | { kind: "guest"; username: string; roomId: string; expiresAt: string | null }
  /** 这台客户端在那边登录的是房主（房主设备），或者其实是本机 Hive：直接打开 */
  | { kind: "owner" }
  /**
   * 链接是那台 Hive 的房主登录链接（`/?login=<票>`，「在其他设备登录」里生成的）：点了以后这台客户端在那边
   * 换成房主设备。previous：现在在那边是这个名字的访客，换成房主后不再用这个访客身份；
   * 这个名字在那边还算访客，房主要用另一个名字
   */
  | { kind: "ownerLogin"; previous?: { username: string } }
  /** 没邀请也没身份：照旧打开，由对方页面要求登录 */
  | { kind: "none" }
  /**
   * 查不下去：unreachable=连不上；legacy=对方不像能这么加入的 Hive（老版本、跳到了别的地址）。
   * 面板照旧打开链接，由对方页面问名字
   */
  | { kind: "unknown"; reason: "unreachable" | "legacy" };

/**
 * 面板里点了「加入」：username 是自己在对方房间里的名字（用邀请加入、用房主登录链接登录时必填），
 * agentName 是要带进去的 Agent 的名字
 */
export type JoinRunRequest = {
  url: string;
  username?: string;
  agentName?: string;
  /**
   * 「带入我的 Agent」：Agent 只进链接里的房间，这个身份进不去就回 NOT_IN_ROOM。粘贴链接加入的面板不带：
   * 那边按身份能进的房间显示、人也进那个房间，Agent 跟着进
   */
  exactRoom?: boolean;
};

export type JoinErrorCode =
  | "USERNAME_TAKEN"
  | "INVALID_NAME"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_REVOKED"
  /** 要带 Agent，可是你在那边是房主（只有访客能这样带 Agent） */
  | "GUEST_ONLY"
  | "UNREACHABLE"
  /** 对方是老版本，不支持这一步 */
  | "UNSUPPORTED"
  /** 身份没能存进对方页面的存储 */
  | "STORAGE"
  /** 「带入我的 Agent」（exactRoom）要进的房间，你在那边的身份现在进不去（被移出了这个房间） */
  | "NOT_IN_ROOM"
  /** 房主登录链接用不了：用过了、过期了、不对，或者试错太多次暂时不让登 */
  | "LOGIN_INVALID"
  /** 房主登录时填的名字是你在那边当访客时的名字：用它进去还算访客 */
  | "GUEST_NAME"
  | "FAILED";

export type JoinError = { code: JoinErrorCode; message?: string };

export type JoinRunResult =
  | {
      status: "joined";
      /** 打开这个地址就是已加入的状态（不带邀请） */
      openUrl: string;
      identity:
        | { kind: "guest"; username: string; roomId: string; expiresAt: string | null }
        | {
            kind: "owner";
          };
      /** 带 Agent 用的接入凭证：交给本机 Hive 在后台接入（POST /api/local/remote-joins） */
      agent?: { server: string; roomId: string; name: string; token: string };
      /** 人加入了，Agent 的凭证没拿到 */
      agentError?: JoinError;
    }
  | ({ status: "failed" } & JoinError);

/* ---------- 地址和房间名 ---------- */

/**
 * 外部服务器地址只认 http(s)，不带用户名密码；返回规范化后的 origin 和完整地址。
 * 「完整地址」只保留路径和 hash（邀请令牌在 hash 里，不会发给服务器日志）。
 */
export function normalizeRemoteUrl(input: string): { origin: string; url: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!parsed.hostname) return undefined;
  return {
    origin: parsed.origin,
    url: `${parsed.origin}${parsed.pathname}${parsed.search}${parsed.hash}`,
  };
}

const ROOM_NAME_MAX = 64;

/** 房间名：去掉控制字符和零宽字符，多余空白压成一个空格，太长的截掉（按字数截，不切开 emoji） */
export function cleanRoomName(value: string): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, ROOM_NAME_MAX).join("");
}

/* ---------- 查链接、加入 ---------- */

/** 对方页面存访客身份、房主设备身份和名字用的键（和 apps/web/src 里的一致） */
export const GUEST_TOKEN_KEY = "superhive.guest-token";
export const OWNER_TOKEN_KEY = "superhive.owner-token";
export const USERNAME_KEY = "superhive.username";
export const STORED_KEYS = [GUEST_TOKEN_KEY, OWNER_TOKEN_KEY, USERNAME_KEY] as const;

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** 房间里的名字：和对方服务器的规则一致（字母、数字、_ . -，最多 32 个字） */
const NAME = /^[\p{L}\p{N}_.-]{1,32}$/u;
const TOKEN = /^[A-Za-z0-9_-]{8,256}$/;
/** 房主登录票：扫码的是 hop_ 加一段 base64url，飞书卡片的是 hoi_ 加「载荷.签名」 */
const LOGIN_TICKET = /^[A-Za-z0-9_.-]{8,1024}$/;
const MESSAGE_MAX = 300;

/** 对方服务器的一次请求；连不上、超时、跳到别的地址时抛错 */
export type RemoteFetch = (
  url: string,
  init?: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; json(): Promise<unknown> }>;

/**
 * 读写对方页面用的存储：桌面端是 REMOTE_PARTITION 里那个 origin 的 localStorage，
 * 本机 Hive 是 guest-rooms.json 里这台服务器的那一条
 */
export type RemoteStorage = {
  /** 读不了（连不上、跳到了别处）返回 undefined；没有的键不出现 */
  read(origin: string, keys: readonly string[]): Promise<Record<string, string> | undefined>;
  /** 写不了返回 false；值是 null 的键删掉 */
  write(origin: string, entries: Record<string, string | null>): Promise<boolean>;
};

export type RemoteJoinDeps = {
  fetch: RemoteFetch;
  storage: RemoteStorage;
  /** 这个地址其实是本机 Hive：直接打开，不用加入 */
  isLocal?: (origin: string) => boolean;
  /** 以前打开过、对方页面汇报过的 Hive 名字 */
  serverName?: (origin: string) => string | undefined;
  /** 换了一个新的访客身份（或换成了房主设备）存进去了：开着的对方页面要重新载入才认 */
  onIdentityChanged?: (origin: string) => void;
  /** 用房主登录链接登录时报给对方的设备名（对方「已登录的设备」里显示） */
  deviceName?: string;
};

/** 链接里能用的几样：规范化后的地址、# 后面的房间、邀请令牌、房主登录票（`?login=`） */
export type JoinLink = {
  origin: string;
  url: string;
  roomId?: string;
  invite?: string;
  login?: string;
};

export function parseJoinLink(input: string): JoinLink | undefined {
  const target = normalizeRemoteUrl(input);
  if (!target) return undefined;
  const parsed = new URL(target.url);
  const [room = "", query = ""] = parsed.hash.replace(/^#/, "").split("?", 2);
  const invite = new URLSearchParams(query).get("invite") ?? "";
  const login = parsed.searchParams.get("login") ?? "";
  return {
    ...target,
    ...(ROOM_ID.test(room) ? { roomId: room } : {}),
    ...(TOKEN.test(invite) ? { invite } : {}),
    ...(LOGIN_TICKET.test(login) ? { login } : {}),
  };
}

/** 用房主登录链接登录时报给对方的设备名：和对方网页自己登录时一样是「系统 · 程序」 */
export function clientDeviceName(platform: NodeJS.Platform): string {
  const os = platform === "darwin" ? "Mac" : platform === "win32" ? "Windows" : "Linux";
  return `${os} · SuperHive`;
}

/** 名字合不合对方的规则（前后空白不算） */
export function validJoinName(name: string | undefined): name is string {
  return typeof name === "string" && NAME.test(name);
}

type GuestSession = {
  token: string;
  username: string;
  roomId: string;
  expiresAt: string | null;
  /** 对方能让一个访客身份进好几个房间时，现在能进的房间；老版本对方没有 */
  rooms?: string[];
};
type Session = { kind: "owner" } | ({ kind: "guest" } & GuestSession) | { kind: "none" };
type Failure = { failure: "unreachable" | "legacy" };
type InvitePreview = {
  state: "valid" | "expired" | "revoked" | "invalid";
  roomId?: string;
  roomName?: string;
  expiresAt?: string | null;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function expiry(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(Date.parse(value)).toISOString();
}

/** 对方的错误说明：去掉控制字符，截短；只当纯文本 */
function message(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? Array.from(cleaned).slice(0, MESSAGE_MAX).join("") : undefined;
}

async function call(
  deps: RemoteJoinDeps,
  url: string,
  init?: Parameters<RemoteFetch>[1],
): Promise<{ status: number; body: Record<string, unknown> | undefined } | Failure> {
  let response: Awaited<ReturnType<RemoteFetch>>;
  try {
    response = await deps.fetch(url, init);
  } catch {
    return { failure: "unreachable" };
  }
  const body = record(await response.json().catch(() => undefined));
  return { status: response.status, body };
}

const failed = (value: unknown): value is Failure =>
  Boolean(value && typeof value === "object" && "failure" in value);

/** 对方 /api/access 给的访客会话（只认人本人的，不认带进去的 Agent 的） */
function guestOf(body: Record<string, unknown>, token: string): GuestSession | undefined {
  const expiresAt = expiry(body.expiresAt);
  if (
    body.role !== "guest" ||
    (body.kind !== undefined && body.kind !== "human") ||
    typeof body.username !== "string" ||
    !NAME.test(body.username) ||
    typeof body.roomId !== "string" ||
    !ROOM_ID.test(body.roomId) ||
    expiresAt === undefined
  )
    return undefined;
  const rooms = Array.isArray(body.rooms)
    ? body.rooms.flatMap((item) => {
        const roomId = record(item)?.roomId;
        return typeof roomId === "string" && ROOM_ID.test(roomId) ? [roomId] : [];
      })
    : undefined;
  return {
    token,
    username: body.username,
    roomId: body.roomId,
    expiresAt,
    ...(rooms ? { rooms } : {}),
  };
}

/** 这个访客身份现在能不能进这个房间 */
function canEnter(guest: GuestSession, roomId: string): boolean {
  return guest.rooms ? guest.rooms.includes(roomId) : guest.roomId === roomId;
}

const sameName = (left: string, right: string) =>
  left.toLocaleLowerCase() === right.toLocaleLowerCase();

/**
 * 这台客户端在对方那边现在是谁：和对方页面一样，先拿访客身份问，没有再拿房主设备身份问
 * （都没有也问一次：其实是开在 Server 那台电脑上的地址时，对方会说是房主）
 */
async function currentSession(
  deps: RemoteJoinDeps,
  origin: string,
  stored: Record<string, string>,
): Promise<Session | Failure> {
  const guestToken = stored[GUEST_TOKEN_KEY];
  const ownerToken = stored[OWNER_TOKEN_KEY];
  const token = guestToken ?? ownerToken;
  const result = await call(
    deps,
    `${origin}/api/access`,
    token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  );
  if (failed(result)) return result;
  if (result.status !== 200 || !result.body) return { failure: "legacy" };
  const role = result.body.role;
  if (role === "owner") return { kind: "owner" };
  if (role === "guest" && guestToken) {
    const guest = guestOf(result.body, guestToken);
    return guest ? { kind: "guest", ...guest } : { kind: "none" };
  }
  if (role === "guest" || role === "none") return { kind: "none" };
  return { failure: "legacy" };
}

async function previewInvite(
  deps: RemoteJoinDeps,
  origin: string,
  invite: string,
): Promise<InvitePreview | Failure> {
  const result = await call(
    deps,
    `${origin}/api/invites/preview?token=${encodeURIComponent(invite)}`,
  );
  if (failed(result)) return result;
  const { status, body } = result;
  if (status === 404 && body?.code === "INVITE_INVALID") return { state: "invalid" };
  if (status !== 200 || !body) return { failure: "legacy" };
  const state = body.state;
  const expiresAt = expiry(body.expiresAt);
  if (
    (state !== "valid" && state !== "expired" && state !== "revoked") ||
    typeof body.roomId !== "string" ||
    !ROOM_ID.test(body.roomId) ||
    expiresAt === undefined
  )
    return { failure: "legacy" };
  const roomName = typeof body.roomName === "string" ? cleanRoomName(body.roomName) : "";
  return { state, roomId: body.roomId, expiresAt, ...(roomName ? { roomName } : {}) };
}

function inviteError(state: InvitePreview["state"]): JoinErrorCode {
  return state === "expired"
    ? "INVITE_EXPIRED"
    : state === "revoked"
      ? "INVITE_REVOKED"
      : "INVITE_INVALID";
}

const KNOWN_CODES: readonly JoinErrorCode[] = [
  "USERNAME_TAKEN",
  "INVALID_NAME",
  "INVITE_INVALID",
  "INVITE_EXPIRED",
  "INVITE_REVOKED",
  "GUEST_ONLY",
];

/** 对方说房主登录票不能用（401 无效、429 试错太多次） */
const LOGIN_REFUSED = ["OWNER_LOGIN_INVALID", "OWNER_LOGIN_RATE_LIMITED"];

/** 对方回的错误：认得的 code 原样给，别的算 FAILED，带上对方的说明 */
function remoteError(status: number, body: Record<string, unknown> | undefined): JoinError {
  const code = KNOWN_CODES.find((known) => known === body?.code);
  const text = message(body?.error);
  if (code) return { code, ...(text ? { message: text } : {}) };
  if (status === 404) return { code: "UNSUPPORTED" };
  return { code: "FAILED", ...(text ? { message: text } : {}) };
}

function failureError(failure: Failure): JoinError {
  return { code: failure.failure === "unreachable" ? "UNREACHABLE" : "UNSUPPORTED" };
}

function roomUrl(origin: string, roomId: string | undefined): string {
  return roomId ? `${origin}/#${roomId}` : `${origin}/`;
}

/** 面板里显示的「这个链接会把你带到哪里」；地址不是 http(s) 时返回 undefined */
export async function inspectJoin(
  deps: RemoteJoinDeps,
  input: string,
): Promise<JoinInspectView | undefined> {
  const link = parseJoinLink(input);
  if (!link) return undefined;
  const serverName = deps.serverName?.(link.origin);
  const view = (identity: JoinIdentity, lastName?: string): JoinInspectView => ({
    origin: link.origin,
    host: new URL(link.origin).host,
    ...(link.roomId ? { roomId: link.roomId } : {}),
    ...(serverName ? { serverName } : {}),
    identity,
    ...(lastName ? { lastName } : {}),
  });
  if (deps.isLocal?.(link.origin)) return view({ kind: "owner" });
  const stored = await deps.storage.read(link.origin, STORED_KEYS);
  if (!stored) return view({ kind: "unknown", reason: "unreachable" });
  const storedName = stored[USERNAME_KEY]?.trim();
  const lastName = validJoinName(storedName) ? storedName : undefined;
  const session = await currentSession(deps, link.origin, stored);
  if (failed(session)) return view({ kind: "unknown", reason: session.failure });
  // 已经是房主：登录链接用不着，票留着不用
  if (session.kind === "owner") return view({ kind: "owner" });
  const guest = session.kind === "guest" ? session : undefined;
  // 房主登录链接：这里只说会怎样，不用票（只能用一次，点了才用）
  if (link.login) {
    return view(
      { kind: "ownerLogin", ...(guest ? { previous: { username: guest.username } } : {}) },
      lastName,
    );
  }
  const asGuest = (current: GuestSession) =>
    view(
      {
        kind: "guest",
        username: current.username,
        roomId: current.roomId,
        expiresAt: current.expiresAt,
      },
      current.username,
    );
  if (!link.invite) {
    if (!guest) return view({ kind: "none" }, lastName);
    return asGuest(
      link.roomId && canEnter(guest, link.roomId) ? { ...guest, roomId: link.roomId } : guest,
    );
  }
  const preview = await previewInvite(deps, link.origin, link.invite);
  if (failed(preview)) return view({ kind: "unknown", reason: preview.failure });
  // 已经是这个房间的访客：邀请过没过期都不要紧，直接用原来的身份进去
  if (guest && preview.roomId && canEnter(guest, preview.roomId)) {
    return asGuest({ ...guest, roomId: preview.roomId });
  }
  return view(
    {
      kind: "invite",
      ...preview,
      ...(guest
        ? {
            previous: {
              username: guest.username,
              roomId: guest.roomId,
              // 对方能让一个身份进好几个房间：名字不变就是把这个房间加上，原来的房间照旧能进
              ...(guest.rooms ? { multiRoom: true } : {}),
            },
          }
        : {}),
    },
    guest?.username ?? lastName,
  );
}

/** 给自己在那边的访客身份带一个 Agent：对方签一个只能进同一房间的接入凭证 */
async function createGuestAgent(
  deps: RemoteJoinDeps,
  origin: string,
  guest: GuestSession,
  name: string,
): Promise<
  { agent: NonNullable<Extract<JoinRunResult, { status: "joined" }>["agent"]> } | JoinError
> {
  if (!validJoinName(name)) return { code: "INVALID_NAME" };
  const result = await call(deps, `${origin}/api/guest-agents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${guest.token}`, "Content-Type": "application/json" },
    // 访客能进好几个房间时说清带进哪个；老版本对方不认这个字段，带进它唯一的那个房间
    body: JSON.stringify({ username: name, roomId: guest.roomId }),
  });
  if (failed(result)) return failureError(result);
  const { status, body } = result;
  if (status !== 200 && status !== 201) return remoteError(status, body);
  // 老一点的对方只在命令里给令牌：从 --token 后面取
  const token =
    typeof body?.token === "string"
      ? body.token
      : typeof body?.command === "string"
        ? (/--token\s+(\S+)/.exec(body.command)?.[1] ?? "")
        : "";
  const username = typeof body?.username === "string" ? body.username : name;
  const roomId = typeof body?.roomId === "string" ? body.roomId : guest.roomId;
  if (!TOKEN.test(token) || !NAME.test(username) || roomId !== guest.roomId)
    return { code: "UNSUPPORTED" };
  return { agent: { server: origin, roomId, name: username, token } };
}

/**
 * 用房主登录链接里的票换一个房主设备会话，存进对方页面的存储：房主设备令牌和名字写进去，访客身份删掉。
 * 名字不能是现在这个访客身份的名字：对方按名字认人，用它进去还算访客。成功回 undefined
 */
async function ownerLogin(
  deps: RemoteJoinDeps,
  origin: string,
  ticket: string,
  name: string | undefined,
  guest: GuestSession | undefined,
): Promise<Extract<JoinRunResult, { status: "failed" }> | undefined> {
  const username = name?.trim();
  if (!validJoinName(username)) return { status: "failed", code: "INVALID_NAME" };
  if (guest && sameName(guest.username, username)) return { status: "failed", code: "GUEST_NAME" };
  const result = await call(deps, `${origin}/api/owner-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket, deviceName: deps.deviceName ?? "SuperHive" }),
  });
  if (failed(result)) return { status: "failed", ...failureError(result) };
  const { status, body } = result;
  if (status !== 200) {
    if (typeof body?.code === "string" && LOGIN_REFUSED.includes(body.code)) {
      const text = message(body.error);
      return { status: "failed", code: "LOGIN_INVALID", ...(text ? { message: text } : {}) };
    }
    return { status: "failed", ...remoteError(status, body) };
  }
  const token = body?.token;
  if (typeof token !== "string" || !TOKEN.test(token)) return { status: "failed", code: "FAILED" };
  // 票已经用掉了：存不进去先再试一次
  const entries = { [OWNER_TOKEN_KEY]: token, [USERNAME_KEY]: username, [GUEST_TOKEN_KEY]: null };
  const saved =
    (await deps.storage.write(origin, entries)) || (await deps.storage.write(origin, entries));
  if (!saved) return { status: "failed", code: "STORAGE" };
  deps.onIdentityChanged?.(origin);
  return undefined;
}

/** 面板里点了「加入」 */
export async function runJoin(
  deps: RemoteJoinDeps,
  request: JoinRunRequest,
): Promise<JoinRunResult> {
  const link = parseJoinLink(request.url);
  if (!link) return { status: "failed", code: "FAILED" };
  const agentName = request.agentName?.trim();
  const ownerResult = (): JoinRunResult => ({
    status: "joined",
    openUrl: roomUrl(link.origin, link.roomId),
    identity: { kind: "owner" },
    ...(agentName ? { agentError: { code: "GUEST_ONLY" } } : {}),
  });
  if (deps.isLocal?.(link.origin)) return ownerResult();
  const stored = await deps.storage.read(link.origin, STORED_KEYS);
  if (!stored) return { status: "failed", code: "UNREACHABLE" };
  const session = await currentSession(deps, link.origin, stored);
  if (failed(session)) return { status: "failed", ...failureError(session) };
  if (session.kind === "owner") return ownerResult();
  let guest = session.kind === "guest" ? (session as GuestSession) : undefined;
  if (link.login) {
    const failure = await ownerLogin(deps, link.origin, link.login, request.username, guest);
    return failure ?? ownerResult();
  }
  // 链接里的房间这个身份本来就能进：就进那个房间（对方说的默认房间可能是别的）
  if (guest && link.roomId && canEnter(guest, link.roomId))
    guest = { ...guest, roomId: link.roomId };
  if (link.invite) {
    const preview = await previewInvite(deps, link.origin, link.invite);
    if (failed(preview)) return { status: "failed", ...failureError(preview) };
    if (guest && preview.roomId && canEnter(guest, preview.roomId)) {
      guest = { ...guest, roomId: preview.roomId };
    }
    if (!guest || !preview.roomId || !canEnter(guest, preview.roomId)) {
      if (preview.state !== "valid") return { status: "failed", code: inviteError(preview.state) };
      const username = request.username?.trim();
      if (!validJoinName(username)) return { status: "failed", code: "INVALID_NAME" };
      // 同一个名字就是同一个人：对方支持时带上现在的身份，把这个房间加上去，令牌不变
      const keep = guest?.rooms && sameName(guest.username, username) ? guest : undefined;
      const redeemed = await call(deps, `${link.origin}/api/invites/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: link.invite,
          username,
          ...(keep ? { currentToken: keep.token } : {}),
        }),
      });
      if (failed(redeemed)) return { status: "failed", ...failureError(redeemed) };
      if (redeemed.status !== 200) {
        return { status: "failed", ...remoteError(redeemed.status, redeemed.body) };
      }
      const token = redeemed.body?.token;
      const next =
        typeof token === "string" && TOKEN.test(token) && redeemed.body
          ? guestOf(redeemed.body, token)
          : undefined;
      // 邀请已经换掉了、回包却对不上（v0.3.0 起老版本的回包都是这个形状，只有不规范的服务器会到这里）：
      // 不能当老版本带着邀请再打开一次，那个名字已经被占了
      if (!next) return { status: "failed", code: "FAILED" };
      // 加到原来的身份上（令牌没变）：对方页面存的不用动，开着的页面侧栏自己会多出这个房间
      if (next.token !== guest?.token) {
        // 和对方页面自己兑换后存的一样：访客身份和名字。邀请已经换掉了（同名再换会被说名字已占用），
        // 存不进去先再试一次
        const entries = { [GUEST_TOKEN_KEY]: next.token, [USERNAME_KEY]: next.username };
        const saved =
          (await deps.storage.write(link.origin, entries)) ||
          (await deps.storage.write(link.origin, entries));
        if (!saved) return { status: "failed", code: "STORAGE" };
        deps.onIdentityChanged?.(link.origin);
      }
      guest = next;
    }
  }
  // 没有邀请也没有身份：面板不会走到这里（照旧打开链接），走到了就当邀请无效
  if (!guest) return { status: "failed", code: "INVITE_INVALID" };
  const identity = {
    kind: "guest" as const,
    username: guest.username,
    roomId: guest.roomId,
    expiresAt: guest.expiresAt,
  };
  const base = { status: "joined" as const, openUrl: roomUrl(link.origin, guest.roomId), identity };
  if (!agentName) return base;
  // 「带入我的 Agent」（exactRoom，不带邀请）：这个身份进不去链接里的房间时不往别的房间带，
  // 不然 Agent 会被带进他默认的那个房间。粘贴链接加入的面板不这样查：那边显示的、人进的都是身份能进的房间，Agent 跟着进
  if (request.exactRoom && !link.invite && link.roomId && guest.roomId !== link.roomId)
    return { ...base, agentError: { code: "NOT_IN_ROOM" } };
  const agent = await createGuestAgent(deps, link.origin, guest, agentName);
  return "agent" in agent ? { ...base, agent: agent.agent } : { ...base, agentError: agent };
}
