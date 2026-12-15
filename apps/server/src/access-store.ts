import { serverText } from "@superhive/protocol";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { Invite } from "@superhive/protocol";
import { HiveError } from "./database.js";

/**
 * 限时邀请与访客会话。
 * - 邀请：房主创建，带统一截止时间（null 为永久）；有效期内谁拿到链接都能用，每人各得一个会话。
 *   邀请到期、被续期或被撤销时，凭它进来的所有人一起生效。
 * - 访客会话（access_sessions 的一行）：一个人或一个 Agent 在一个房间里的访问，期限、能不能调 Agent、
 *   能不能看执行过程、能不能看工作区文件都记在这一行上。房主续期、移出、撤销邀请都按行来。
 * - 访客身份（guest_identities）：凭邀请进来的人只有一份身份、一个令牌、一个名字，可以有好几个房间，
 *   每个房间一行。已经是访客的人再兑换别的房间的邀请，是给这份身份加一行，不再另发令牌。
 * - 访客带入的 Agent、飞书群里的访客、房主接入的远端 Agent 没有身份，令牌就在那一行上，只能进那一个房间。
 *   Agent 会话没有自己的期限，始终跟随带它进来的访客在那个房间的那一行：到期、续期或被移出，它同步生效。
 * - 访客发的邀请（rd-mini #884）：房主邀请时打开「允许对方再邀请别人」的访客，可以给自己在的房间发链接，
 *   有效期、权限都不超过他自己的，凭它进来的人不能再邀请别人（只往下传一层）。凭它进来的人跟着发链接的那一行：
 *   那位被移出、到期或链接被撤销时一起失效（resolve 里按 inviter 算）。
 * 令牌明文只在创建时返回一次，库里只存 SHA-256 摘要。
 */

export type SessionKind = "human" | "agent";

export type AccessSession = {
  id: string;
  roomId: string;
  kind: SessionKind;
  username: string;
  /** 凭邀请进来的人：这一行属于哪份访客身份（同一个人在别的房间的行也是这个） */
  identityId?: string;
  sponsorId?: string;
  inviteId?: string;
  createdAt: string;
  revokedAt?: string;
  /** 房主暂停了这个访客 Agent：期间连不上，恢复后它自己会重连回来 */
  pausedAt?: string;
  /** 会话自身的截止时间；Agent 会话以带它进来的访客为准，见 ResolvedSession */
  expiresAt: string | null;
  allowAgents: boolean;
  /** 能看到 Agent 执行过程（命令、文件路径、中途说的话）；关掉时只看精简状态 */
  showTrace: boolean;
  /** 能只读查看这个房间的工作区文件与 git 变更（按每次邀请设，房主可在成员菜单里单独改） */
  showFiles: boolean;
  /** 房主允许他再邀请别人（只有凭邀请进来的人本人才会是 true；实际能不能发看 ResolvedSession.allowInvite） */
  allowInvite: boolean;
  /** 房主接入的远端 Agent（agent-tunnels.ts）：没有带它进来的访客，令牌由 Hive 经隧道交给远端 */
  remote?: true;
};

export type ResolvedSession = {
  session: AccessSession;
  /** 带入它的访客（仅 Agent 会话） */
  sponsor?: AccessSession;
  /** 实际生效的截止时间 */
  expiresAt: string | null;
  allowAgents: boolean;
  showTrace: boolean;
  /** 能看工作区文件：访客本人看自己这一行，他带入的 Agent 跟着他 */
  showFiles: boolean;
  /** 能在这个房间发邀请链接：房主打开了开关的访客本人，且他自己不是凭别的访客发的链接进来的 */
  allowInvite: boolean;
  /**
   * 凭别的访客发的链接进来的（或者是这种人带入的 Agent）：发链接的那位在这个房间的那一行现在的情况。
   * 它不能进了这边也不能进，截止时间取两边早的那个
   */
  inviter?: { session: AccessSession; state: ResolvedSession["state"]; expiresAt: string | null };
  /** paused：房主暂时请它下线，恢复后照常可用；与到期、移除不同，不会让 Agent 离开房间 */
  state: "active" | "expired" | "revoked" | "paused";
};

/** 凭邀请进来的人：一份身份、一个令牌、一个名字，每个房间一行访客会话 */
export type GuestIdentity = {
  id: string;
  username: string;
  /** 第一次加入的房间（被删了改成剩下最早加入的）：已读位置的键沿用老格式（房间 + 名字），升级前记下的接得上 */
  homeRoomId: string;
  createdAt: string;
};

/** 第一次加入的房间被删、改记到别的房间的访客身份 */
export type RehomedIdentity = { username: string; from: string; to: string };

/**
 * 一个访客令牌代表的人或 Agent，和它在各房间的访问（含已到期、已被移出的，先加入的在前）。
 * 访客本人可以有好几行；Agent、飞书群访客、远端 Agent 只有一行
 */
export type ResolvedAccess = {
  kind: SessionKind;
  username: string;
  identity?: GuestIdentity;
  grants: ResolvedSession[];
};

/** 一个房间都进不了时，按哪种原因告诉对方：都被移出算移除，Agent 被暂停算暂停，其余算到期 */
export function endedState(access: ResolvedAccess): "expired" | "revoked" | "paused" {
  const states = access.grants.map((grant) => grant.state);
  if (states.includes("paused")) return "paused";
  return states.every((state) => state === "revoked") ? "revoked" : "expired";
}

type IdentityRow = {
  id: string;
  username: string;
  home_room_id: string;
  created_at: string;
};

type InviteRow = {
  id: string;
  room_id: string;
  token_hash: string;
  created_at: string;
  expires_at: string | null;
  allow_agents: number;
  show_trace: number;
  show_files: number;
  revoked_at: string | null;
  uses?: number;
  max_uses?: number | null;
  redeem_before?: string | null;
  sent_to_id?: string | null;
  sent_to_name?: string | null;
  also_room_ids?: string | null;
  for_username?: string | null;
  allow_invite?: number;
  /** 访客发的：发链接的那位在这个房间的访客会话 */
  created_by?: string | null;
  /** 查询时连带取出的发链接的那位的名字 */
  creator_name?: string | null;
};

type SessionRow = {
  id: string;
  room_id: string;
  token_hash: string;
  kind: SessionKind;
  username: string;
  username_key: string;
  sponsor_id: string | null;
  invite_id: string | null;
  expires_at: string | null;
  allow_agents: number;
  show_trace: number;
  show_files: number;
  created_at: string;
  revoked_at: string | null;
  paused_at?: string | null;
  origin?: string | null;
  identity_id?: string | null;
  allow_invite?: number;
};

const INVITE_PREFIX = "hvi_";
const SESSION_PREFIX = "hvs_";

export function isGuestToken(token: string): boolean {
  return token.startsWith(SESSION_PREFIX);
}

function newToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function mapInvite(row: InviteRow): Invite {
  return {
    id: row.id,
    roomId: row.room_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    allowAgents: row.allow_agents === 1,
    showTrace: row.show_trace === 1,
    showFiles: row.show_files === 1,
    uses: row.uses ?? 0,
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.max_uses ? { maxUses: row.max_uses } : {}),
    ...(row.redeem_before ? { redeemBefore: row.redeem_before } : {}),
    ...(row.sent_to_id && row.sent_to_name
      ? { sentTo: { id: row.sent_to_id, name: row.sent_to_name } }
      : {}),
    ...(alsoRoomIds(row).length ? { alsoRoomIds: alsoRoomIds(row) } : {}),
    ...(row.for_username ? { forUsername: row.for_username } : {}),
    allowInvite: row.allow_invite === 1,
    ...(row.created_by
      ? { createdBy: { sessionId: row.created_by, name: row.creator_name ?? "" } }
      : {}),
  };
}

/** 读邀请时连带算出用了几次、发链接的访客叫什么 */
const INVITE_SELECT = `SELECT i.*,
  (SELECT COUNT(*) FROM access_sessions s WHERE s.invite_id = i.id AND s.kind = 'human') AS uses,
  (SELECT c.username FROM access_sessions c WHERE c.id = i.created_by) AS creator_name
  FROM invites i`;

/** 两个截止时间里早的那个；null 是永久 */
export function earlierDeadline(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right) < Date.parse(left) ? right : left;
}

/** 批准申请时一起给的别的房间（JSON 数组）；坏了就当没有 */
function alsoRoomIds(row: Pick<InviteRow, "also_room_ids">): string[] {
  if (!row.also_room_ids) return [];
  try {
    const value = JSON.parse(row.also_room_ids) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * 链接本身还能不能兑换（不看已经加入的人）：撤销、到期以外，定向邀请用满次数或过了兑换期限也不能再用。
 * uses 是已经凭它加入的人数
 */
export function inviteLinkState(
  invite: Pick<Invite, "revokedAt" | "expiresAt" | "maxUses" | "redeemBefore" | "uses">,
  now: number,
): "valid" | "revoked" | "expired" | "used" | "redeemExpired" {
  if (invite.revokedAt) return "revoked";
  if (invite.expiresAt && Date.parse(invite.expiresAt) <= now) return "expired";
  if (invite.maxUses !== undefined && invite.uses >= invite.maxUses) return "used";
  if (invite.redeemBefore && Date.parse(invite.redeemBefore) <= now) return "redeemExpired";
  return "valid";
}

function mapSession(row: SessionRow): AccessSession {
  return {
    id: row.id,
    roomId: row.room_id,
    kind: row.kind,
    username: row.username,
    ...(row.identity_id ? { identityId: row.identity_id } : {}),
    ...(row.sponsor_id ? { sponsorId: row.sponsor_id } : {}),
    ...(row.invite_id ? { inviteId: row.invite_id } : {}),
    createdAt: row.created_at,
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.paused_at ? { pausedAt: row.paused_at } : {}),
    expiresAt: row.expires_at,
    allowAgents: row.allow_agents === 1,
    showTrace: row.show_trace === 1,
    showFiles: row.show_files === 1,
    allowInvite: row.allow_invite === 1,
    ...(row.origin === "tunnel" ? { remote: true as const } : {}),
  };
}

/** 访客在一个房间的四项权限（发邀请时选的，房主之后能在成员菜单「改权限…」里改） */
export type GuestPermissions = {
  allowAgents: boolean;
  showTrace: boolean;
  showFiles: boolean;
  allowInvite: boolean;
};

const PERMISSION_COLUMNS: Record<keyof GuestPermissions, string> = {
  allowAgents: "allow_agents",
  showTrace: "show_trace",
  showFiles: "show_files",
  allowInvite: "allow_invite",
};

type NewSession = {
  roomId: string;
  kind: SessionKind;
  username: string;
  identityId?: string;
  sponsorId?: string;
  inviteId?: string;
  expiresAt: string | null;
  allowAgents: boolean;
  showTrace: boolean;
  showFiles: boolean;
  allowInvite?: boolean;
  origin?: "tunnel";
};

function mapIdentity(row: IdentityRow): GuestIdentity {
  return {
    id: row.id,
    username: row.username,
    homeRoomId: row.home_room_id,
    createdAt: row.created_at,
  };
}

const sameName = (left: string, right: string) =>
  left.toLocaleLowerCase() === right.toLocaleLowerCase();

export function expiresAtFrom(minutes: number | null, now: number): string | null {
  return minutes === null ? null : new Date(now + minutes * 60_000).toISOString();
}

export class AccessStore {
  constructor(private readonly db: Database.Database) {
    this.migrate = () => {
      const columns = db.pragma("table_info(invites)") as Array<{ name: string }>;
      // 房主要能随时再复制已发出的链接，邀请令牌的明文也保存一份（只返回给房主）
      if (!columns.some((column) => column.name === "token")) {
        db.exec("ALTER TABLE invites ADD COLUMN token TEXT");
      }
      // 访客能否看到 Agent 的执行过程：房主要求默认可以看，已有的邀请和访客也按可以看
      if (!columns.some((column) => column.name === "show_trace")) {
        db.exec("ALTER TABLE invites ADD COLUMN show_trace INTEGER NOT NULL DEFAULT 1");
      }
      const sessionColumns = db.pragma("table_info(access_sessions)") as Array<{ name: string }>;
      if (!sessionColumns.some((column) => column.name === "show_trace")) {
        db.exec("ALTER TABLE access_sessions ADD COLUMN show_trace INTEGER NOT NULL DEFAULT 1");
      }
      if (!sessionColumns.some((column) => column.name === "paused_at")) {
        db.exec("ALTER TABLE access_sessions ADD COLUMN paused_at TEXT");
      }
      // 房主允许这位访客再邀请别人（rd-mini #884）：已有的访客都不能
      if (!sessionColumns.some((column) => column.name === "allow_invite")) {
        db.exec("ALTER TABLE access_sessions ADD COLUMN allow_invite INTEGER NOT NULL DEFAULT 0");
      }
      // 会话从哪来：NULL 是邀请、访客带入、飞书群这些原有的，tunnel 是房主接入的远端 Agent
      if (!sessionColumns.some((column) => column.name === "origin")) {
        db.exec("ALTER TABLE access_sessions ADD COLUMN origin TEXT");
      }
      // 一个人一份身份、可以有多个房间：已有的凭邀请进来的访客各自成为一份只有一个房间的身份。
      // 身份就用那一行的 ID 和令牌摘要，原来存着的令牌照旧能用、已读位置的键也不变
      if (!sessionColumns.some((column) => column.name === "identity_id")) {
        db.transaction(() => {
          db.exec("ALTER TABLE access_sessions ADD COLUMN identity_id TEXT");
          db.exec(`
            INSERT OR IGNORE INTO guest_identities(id, token_hash, username, home_room_id, created_at)
              SELECT id, token_hash, username, room_id, created_at FROM access_sessions
              WHERE kind = 'human' AND invite_id IS NOT NULL;
            UPDATE access_sessions SET identity_id = id
              WHERE kind = 'human' AND invite_id IS NOT NULL;
          `);
        })();
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS access_sessions_identity ON access_sessions(identity_id, created_at)",
      );
      // 发给附近的人的定向邀请（nearby.ts）：只能用一次、30 分钟内兑换，记着发给了哪台 Hive
      for (const [name, type] of [
        ["max_uses", "INTEGER"],
        ["redeem_before", "TEXT"],
        ["sent_to_id", "TEXT"],
        ["sent_to_name", "TEXT"],
        // 批准附近的人申请加入（nearby.ts）：一次给的别的房间、只能用哪个名字兑换
        ["also_room_ids", "TEXT"],
        ["for_username", "TEXT"],
        // 凭它进来的人能不能再邀请别人；访客发的链接记着是哪一行发的（rd-mini #884）
        ["allow_invite", "INTEGER NOT NULL DEFAULT 0"],
        ["created_by", "TEXT"],
      ] as const) {
        if (!columns.some((column) => column.name === name)) {
          db.exec(`ALTER TABLE invites ADD COLUMN ${name} ${type}`);
        }
      }
      db.exec("CREATE INDEX IF NOT EXISTS invites_created_by ON invites(created_by)");
      // 能不能看工作区文件改成按每次邀请设（rd-mini #1134）：原来按房间设（rooms.workspace_files_guests，默认关）。
      // 已有的邀请和访客会话取所在房间当时的值，原来看不到的照样看不到；只有新发的邀请默认打开
      const sessionFiles = !sessionColumns.some((column) => column.name === "show_files");
      const inviteFiles = !columns.some((column) => column.name === "show_files");
      if (sessionFiles || inviteFiles) {
        const roomColumns = db.pragma("table_info(rooms)") as Array<{ name: string }>;
        const roomValue = roomColumns.some((column) => column.name === "workspace_files_guests")
          ? (table: string) =>
              `COALESCE((SELECT r.workspace_files_guests FROM rooms r WHERE r.id = ${table}.room_id), 0)`
          : () => "0";
        db.transaction(() => {
          for (const [table, missing] of [
            ["invites", inviteFiles],
            ["access_sessions", sessionFiles],
          ] as const) {
            if (!missing) continue;
            db.exec(`ALTER TABLE ${table} ADD COLUMN show_files INTEGER NOT NULL DEFAULT 0`);
            db.exec(`UPDATE ${table} SET show_files = ${roomValue(table)} <> 0`);
          }
        })();
      }
    };
    db.exec(`
      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        allow_agents INTEGER NOT NULL DEFAULT 0,
        redeemed_at TEXT,
        redeemed_by TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS invites_room ON invites(room_id, created_at);

      CREATE TABLE IF NOT EXISTS access_sessions (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK(kind IN ('human', 'agent')),
        username TEXT NOT NULL,
        username_key TEXT NOT NULL,
        sponsor_id TEXT,
        invite_id TEXT,
        expires_at TEXT,
        allow_agents INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS access_sessions_member
        ON access_sessions(room_id, username_key, created_at);
      CREATE INDEX IF NOT EXISTS access_sessions_sponsor ON access_sessions(sponsor_id);

      CREATE TABLE IF NOT EXISTS guest_identities (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL,
        home_room_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    this.migrate();
  }

  private readonly migrate: () => void;

  createInvite(input: {
    roomId: string;
    expiresAt: string | null;
    allowAgents: boolean;
    showTrace: boolean;
    showFiles: boolean;
    /** 定向邀请（发给附近的人）：只能用几次、要在什么时候之前兑换、发给了谁 */
    maxUses?: number;
    redeemBefore?: string;
    sentTo?: { id: string; name: string };
    /** 批准申请时一次选了好几个房间：兑换时这些房间也一起加到他的身份上 */
    alsoRoomIds?: string[];
    /** 批准申请时定下的名字：只能用这个名字兑换 */
    forUsername?: string;
    /** 凭它进来的人能不能再邀请别人（只有房主发的能打开） */
    allowInvite?: boolean;
    /** 访客发的：他在这个房间的访客会话。这种链接 allowInvite 一律按关 */
    createdBy?: string;
  }): {
    invite: Invite;
    token: string;
  } {
    const token = newToken(INVITE_PREFIX);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO invites(
          id, room_id, token_hash, token, created_at, expires_at, allow_agents, show_trace,
          show_files, max_uses, redeem_before, sent_to_id, sent_to_name, also_room_ids,
          for_username, allow_invite, created_by
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.roomId,
        digest(token),
        token,
        new Date().toISOString(),
        input.expiresAt,
        input.allowAgents ? 1 : 0,
        input.showTrace ? 1 : 0,
        input.showFiles ? 1 : 0,
        input.maxUses ?? null,
        input.redeemBefore ?? null,
        input.sentTo?.id ?? null,
        input.sentTo?.name ?? null,
        input.alsoRoomIds?.length ? JSON.stringify(input.alsoRoomIds) : null,
        input.forUsername ?? null,
        input.allowInvite && !input.createdBy ? 1 : 0,
        input.createdBy ?? null,
      );
    return { invite: this.getInvite(id)!, token };
  }

  getInvite(id: string): Invite | undefined {
    const row = this.db.prepare(`${INVITE_SELECT} WHERE i.id = ?`).get(id) as InviteRow | undefined;
    return row ? mapInvite(row) : undefined;
  }

  /**
   * 房间最近的邀请（含已撤销与已过期的，供核对与再次复制链接）。
   * createdBy：只要这几行访客会话发的（访客看自己发的那些）；不给是房主，全都要
   */
  listInvites(roomId: string, limit = 50, createdBy?: readonly string[]): Invite[] {
    const mine = createdBy ? ` AND i.created_by IN (SELECT value FROM json_each(?))` : "";
    const rows = this.db
      .prepare(`${INVITE_SELECT} WHERE i.room_id = ?${mine} ORDER BY i.created_at DESC LIMIT ?`)
      .all(...(createdBy ? [roomId, JSON.stringify(createdBy), limit] : [roomId, limit])) as Array<
      InviteRow & { token: string | null }
    >;
    return rows.map((row) => ({ ...mapInvite(row), ...(row.token ? { token: row.token } : {}) }));
  }

  /**
   * 这几行访客会话发的链接都撤销，凭它们进来的人一起移除（发链接的那位被移出了）。
   * 返回凭这些链接进来的人和他们带入的 Agent 的会话，调用方据此断开连接
   */
  revokeInvitesBy(sessionIds: readonly string[]): string[] {
    if (!sessionIds.length) return [];
    const ids = JSON.stringify(sessionIds);
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE invites SET revoked_at = COALESCE(revoked_at, ?)
           WHERE created_by IN (SELECT value FROM json_each(?))`,
        )
        .run(now, ids);
      this.db
        .prepare(
          `UPDATE access_sessions SET revoked_at = COALESCE(revoked_at, ?)
           WHERE invite_id IN (
             SELECT id FROM invites WHERE created_by IN (SELECT value FROM json_each(?))
           )`,
        )
        .run(now, ids);
    })();
    return this.inviteesOf(sessionIds);
  }

  /** 凭这几行访客会话发的链接进来的人，含他们带入的 Agent（发链接的那位期限变了、被移出时一起刷新） */
  inviteesOf(sessionIds: readonly string[]): string[] {
    if (!sessionIds.length) return [];
    const rows = this.db
      .prepare(
        `WITH people AS (
           SELECT s.id FROM access_sessions s JOIN invites i ON s.invite_id = i.id
           WHERE i.created_by IN (SELECT value FROM json_each(?))
         )
         SELECT id FROM people
         UNION SELECT a.id FROM access_sessions a WHERE a.sponsor_id IN (SELECT id FROM people)`,
      )
      .all(JSON.stringify(sessionIds)) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** 撤销邀请：链接失效，凭它进来的人（及其 Agent）一起被移除 */
  revokeInvite(id: string): Invite {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
        .run(now, id);
      this.db
        .prepare(
          "UPDATE access_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE invite_id = ?",
        )
        .run(now, id);
    })();
    const invite = this.getInvite(id);
    if (!invite) throw new HiveError("INVITE_NOT_FOUND", serverText("error.invite.notFound"));
    return invite;
  }

  /** 续期邀请：链接与凭它进来的所有人一起延到新的截止时间 */
  renewInvite(id: string, expiresAt: string | null): Invite {
    const invite = this.getInvite(id);
    if (!invite) throw new HiveError("INVITE_NOT_FOUND", serverText("error.invite.notFound"));
    if (invite.revokedAt)
      throw new HiveError("INVITE_REVOKED", serverText("error.invite.revokedReinvite"));
    this.db.transaction(() => {
      this.db.prepare("UPDATE invites SET expires_at = ? WHERE id = ?").run(expiresAt, id);
      this.db
        .prepare(
          "UPDATE access_sessions SET expires_at = ? WHERE invite_id = ? AND revoked_at IS NULL",
        )
        .run(expiresAt, id);
    })();
    return this.getInvite(id)!;
  }

  /** 凭某个邀请进来的访客会话 ID，含他们带入的 Agent */
  sessionsOfInvite(id: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM access_sessions WHERE invite_id = ?
         UNION SELECT a.id FROM access_sessions a
           JOIN access_sessions h ON a.sponsor_id = h.id WHERE h.invite_id = ?`,
      )
      .all(id, id) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** 兑换前预览：链接对应的房间与截止时间，不消耗邀请 */
  peekInvite(token: string): Invite | undefined {
    const row = this.db.prepare(`${INVITE_SELECT} WHERE i.token_hash = ?`).get(digest(token)) as
      InviteRow | undefined;
    return row ? mapInvite(row) : undefined;
  }

  /** 访客发的链接：发链接的那位在这个房间现在还能不能进；房主发的是 undefined */
  creatorState(
    invite: Pick<Invite, "createdBy">,
    now: number,
  ): ResolvedSession["state"] | undefined {
    return invite.createdBy ? this.sessionState(invite.createdBy.sessionId, now) : undefined;
  }

  /** 一行访客会话现在的情况；行没了（房间删了）按被移除算 */
  private sessionState(id: string, now: number): ResolvedSession["state"] {
    const session = this.getSession(id);
    return session ? this.resolve(session, now).state : "revoked";
  }

  /**
   * 兑换邀请：有效期内不限次数，每人签发一个独立的访客会话，截止时间与邀请一致。
   * isNameTaken 由调用方判断房间里是否已有同名的有效成员。
   *
   * 带着现在的访客令牌（currentToken）来、名字也一样的，是同一个人：把这个房间加到他的身份上，
   * 令牌不变（joined=added）；他在这个房间本来就还有效时什么都不改（joined=already）。
   * 令牌无效、已经一个房间都进不了，或者换了名字的，照旧新建一份身份（joined=new）。
   */
  redeemInvite(
    token: string,
    username: string,
    now: number,
    isNameTaken: (roomId: string, username: string) => boolean,
    currentToken?: string,
  ): {
    session: AccessSession;
    token: string;
    invite: Invite;
    joined: "new" | "added" | "already";
  } {
    return this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM invites WHERE token_hash = ?")
        .get(digest(token)) as InviteRow | undefined;
      if (!row) throw new HiveError("INVITE_INVALID", serverText("error.invite.invalid"));
      if (row.revoked_at) {
        // 访客发的链接可能是他自己撤的，也可能是他被移出时一起撤的：不说是房主撤的
        throw new HiveError(
          "INVITE_REVOKED",
          serverText(row.created_by ? "error.invite.revokedReinvite" : "error.invite.revoked"),
        );
      }
      if (row.expires_at && Date.parse(row.expires_at) <= now) {
        throw new HiveError("INVITE_EXPIRED", serverText("error.invite.expired"));
      }
      // 访客发的链接：发链接的那位不能进这个房间了（到期、被移出），链接跟着不能用
      const creatorSession = row.created_by ? this.getSession(row.created_by) : undefined;
      const creator = creatorSession ? this.resolve(creatorSession, now) : undefined;
      if (row.created_by) {
        const state = creator?.state ?? "revoked";
        if (state !== "active") {
          throw new HiveError(
            state === "expired" ? "INVITE_EXPIRED" : "INVITE_REVOKED",
            serverText("error.invite.inviterGone"),
          );
        }
      }
      this.checkRedeemLimits(row, now);
      // 批准申请时定下了名字：房主批准的是「小王」，进来的就得是小王
      if (row.for_username && !sameName(row.for_username, username)) {
        throw new HiveError(
          "INVITE_NAME_MISMATCH",
          serverText("error.invite.nameBound", { name: row.for_username }),
        );
      }
      const terms = {
        roomId: row.room_id,
        kind: "human" as const,
        inviteId: row.id,
        expiresAt: row.expires_at,
        // 访客发的链接：发链接时按他当时的权限封顶过，兑换时再按他现在的封一次——房主之后在「改权限…」里
        // 关掉的，他之前发的链接也不再给（不然换个名字兑换自己的旧链接，就把关掉的权限拿回来了）
        allowAgents: row.allow_agents === 1 && (!creator || creator.allowAgents),
        showTrace: row.show_trace === 1 && (!creator || creator.showTrace),
        showFiles: row.show_files === 1 && (!creator || creator.showFiles),
        // 访客发的链接进来的人不能再邀请别人（只往下传一层）
        allowInvite: row.allow_invite === 1 && !row.created_by,
      };
      const current = currentToken ? this.resolveToken(currentToken, now) : undefined;
      const identity =
        current?.identity &&
        sameName(current.identity.username, username) &&
        current.grants.some((grant) => grant.state === "active")
          ? current.identity
          : undefined;
      if (identity && currentToken) {
        const existing = current!.grants.find(
          (grant) => grant.session.roomId === row.room_id && grant.state === "active",
        );
        if (existing) {
          return {
            session: existing.session,
            token: currentToken,
            invite: this.getInvite(row.id)!,
            joined: "already" as const,
          };
        }
        if (isNameTaken(row.room_id, identity.username)) {
          throw new HiveError("USERNAME_TAKEN", serverText("error.name.takenInRoom"));
        }
        const { session } = this.insertSession({
          ...terms,
          username: identity.username,
          identityId: identity.id,
        });
        return {
          session,
          token: currentToken,
          invite: this.getInvite(row.id)!,
          joined: "added" as const,
        };
      }
      if (isNameTaken(row.room_id, username)) {
        throw new HiveError("USERNAME_TAKEN", serverText("error.name.takenInRoom"));
      }
      const created = this.createIdentity(username, terms);
      return { ...created, invite: this.getInvite(row.id)!, joined: "new" as const };
    })();
  }

  /** 新的一份访客身份和它的第一个房间：令牌记在身份上 */
  private createIdentity(
    username: string,
    terms: Omit<NewSession, "username" | "identityId">,
  ): { session: AccessSession; token: string } {
    const token = newToken(SESSION_PREFIX);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO guest_identities(id, token_hash, username, home_room_id, created_at)
         VALUES(?, ?, ?, ?, ?)`,
      )
      .run(id, digest(token), username, terms.roomId, new Date().toISOString());
    const { session } = this.insertSession({ ...terms, username, identityId: id });
    return { session, token };
  }

  /**
   * 房主让一个访客也进另一个房间（成员菜单里的「也让他进…」）：给他的身份加一行，不用另发邀请。
   * 只对凭邀请进来、现在还至少能进一个房间的人；他在那个房间本来就还有效时报错
   */
  addRoom(
    sessionId: string,
    input: {
      roomId: string;
      expiresAt: string | null;
      allowAgents: boolean;
      showTrace: boolean;
      showFiles: boolean;
      allowInvite?: boolean;
    },
    now: number,
    isNameTaken: (roomId: string, username: string) => boolean,
  ): AccessSession {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw new HiveError("SESSION_NOT_FOUND", serverText("error.guest.notFound"));
      const current = this.accessOf(session, now);
      if (!current.identity) {
        throw new HiveError("GUEST_NOT_PERSON", serverText("error.guest.notPerson"));
      }
      if (!current.grants.some((grant) => grant.state === "active")) {
        throw new HiveError("SESSION_REVOKED", serverText("error.guest.noRooms"));
      }
      if (
        current.grants.some(
          (grant) => grant.session.roomId === input.roomId && grant.state === "active",
        )
      ) {
        throw new HiveError("ALREADY_IN_ROOM", serverText("error.guest.alreadyInRoom"));
      }
      if (isNameTaken(input.roomId, current.identity.username)) {
        throw new HiveError("USERNAME_TAKEN", serverText("error.name.takenInRoom"));
      }
      return this.insertSession({
        roomId: input.roomId,
        kind: "human",
        username: current.identity.username,
        identityId: current.identity.id,
        expiresAt: input.expiresAt,
        allowAgents: input.allowAgents,
        showTrace: input.showTrace,
        showFiles: input.showFiles,
        allowInvite: input.allowInvite ?? false,
      }).session;
    })();
  }

  /**
   * 定向邀请的两道限制：用满次数、过了兑换期限都不能再兑换（和到期一样回 INVITE_EXPIRED，老客户端照样认）。
   * 兑换期限也用来给访客发的链接停收新人（房主关掉了他「再邀请别人」）。
   * 在兑换的事务里调，计数和插入会话在同一个事务里，两个人同时兑换也只有一个成功
   */
  private checkRedeemLimits(row: InviteRow, now: number): void {
    if (row.max_uses) {
      const used = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM access_sessions WHERE invite_id = ? AND kind = 'human'",
        )
        .get(row.id) as { count: number };
      if (used.count >= row.max_uses) {
        throw new HiveError("INVITE_EXPIRED", serverText("error.invite.used"));
      }
    }
    if (row.redeem_before && Date.parse(row.redeem_before) <= now) {
      // 访客发的、不是发给附近的人的：是房主关掉了他「再邀请别人」时停收新人的（见 closeInvitesBy）
      throw new HiveError(
        "INVITE_EXPIRED",
        serverText(
          row.created_by && !row.sent_to_id ? "error.invite.closed" : "error.invite.redeemExpired",
        ),
      );
    }
  }

  /** 访客为自己带入的 Agent 生成会话：同一房间，期限与权限都跟随访客 */
  createAgentSession(
    sponsor: AccessSession,
    username: string,
  ): { session: AccessSession; token: string } {
    return this.insertSession({
      roomId: sponsor.roomId,
      kind: "agent",
      username,
      sponsorId: sponsor.id,
      expiresAt: null,
      allowAgents: sponsor.allowAgents,
      showTrace: sponsor.showTrace,
      showFiles: sponsor.showFiles,
    });
  }

  /**
   * 飞书群成员的访客会话：没有邀请、不限期，令牌不交给任何人（这个人只能经群里的机器人发言）。
   * 群里的批准由机器人这一侧做，进了房间就不再二次拦 Agent（allowAgents）；执行过程、工作区文件不给看
   */
  createExternalSession(roomId: string, username: string): AccessSession {
    return this.insertSession({
      roomId,
      kind: "human",
      username,
      expiresAt: null,
      allowAgents: true,
      showTrace: false,
      showFiles: false,
    }).session;
  }

  /**
   * 房主接入的远端 Agent（设置里「接入远端 Agent」）：只能进这一个房间、不限期，没有带它进来的访客。
   * 它 @ 房主的 Agent 不用等批准（房主自己接进来的）；房主权限的工具（建房间、转发到别的房间、邮箱、任务目录）照样不给。
   * 令牌只交给隧道另一头的远端，见 agent-tunnels.ts
   */
  createRemoteAgentSession(
    roomId: string,
    username: string,
  ): { session: AccessSession; token: string } {
    return this.insertSession({
      roomId,
      kind: "agent",
      username,
      expiresAt: null,
      allowAgents: true,
      showTrace: false,
      showFiles: false,
      origin: "tunnel",
    });
  }

  /**
   * 访客本人的行（identityId）不用自己的令牌：令牌在身份上。token_hash 这一列不能空，
   * 填一个谁都不知道的随机令牌的摘要，返回的 token 调用方直接丢掉
   */
  private insertSession(input: NewSession): { session: AccessSession; token: string } {
    const token = newToken(SESSION_PREFIX);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO access_sessions(
          id, room_id, token_hash, kind, username, username_key, sponsor_id, invite_id,
          expires_at, allow_agents, show_trace, show_files, created_at, origin, identity_id,
          allow_invite
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.roomId,
        digest(token),
        input.kind,
        input.username,
        input.username.toLocaleLowerCase(),
        input.sponsorId ?? null,
        input.inviteId ?? null,
        input.expiresAt,
        input.allowAgents ? 1 : 0,
        input.showTrace ? 1 : 0,
        input.showFiles ? 1 : 0,
        new Date().toISOString(),
        input.origin ?? null,
        input.identityId ?? null,
        input.allowInvite && input.kind === "human" && input.identityId ? 1 : 0,
      );
    return { session: this.getSession(id)!, token };
  }

  getSession(id: string): AccessSession | undefined {
    const row = this.db.prepare("SELECT * FROM access_sessions WHERE id = ?").get(id) as
      SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }

  /**
   * 解析会话的实际状态；Agent 会话的期限与撤销跟随带它进来的访客。
   * 凭别的访客发的链接进来的人（和他带入的 Agent）还跟着发链接的那一行：那位到期、被移出，这边一起结束
   */
  resolve(session: AccessSession, now: number): ResolvedSession {
    return this.resolveAt(session, now, 0);
  }

  private resolveAt(session: AccessSession, now: number, depth: number): ResolvedSession {
    const sponsor = session.sponsorId ? this.getSession(session.sponsorId) : undefined;
    const owner = sponsor ?? session;
    // 只往下传一层；库坏了绕成圈也不会一直查下去
    const inviterSession = owner.inviteId && depth < 2 ? this.inviterOf(owner.inviteId) : undefined;
    const inviter = inviterSession ? this.resolveAt(inviterSession, now, depth + 1) : undefined;
    const expiresAt = earlierDeadline(owner.expiresAt, inviter?.expiresAt ?? null);
    const revoked = Boolean(
      session.revokedAt ||
      (session.sponsorId && (!sponsor || sponsor.revokedAt)) ||
      inviter?.state === "revoked",
    );
    const state = revoked
      ? "revoked"
      : (expiresAt && Date.parse(expiresAt) <= now) || inviter?.state === "expired"
        ? "expired"
        : session.pausedAt
          ? "paused"
          : "active";
    return {
      session,
      ...(sponsor ? { sponsor } : {}),
      expiresAt,
      allowAgents: owner.allowAgents,
      showTrace: owner.showTrace,
      showFiles: owner.showFiles,
      allowInvite:
        session.kind === "human" && Boolean(session.identityId) && session.allowInvite && !inviter,
      ...(inviter
        ? {
            inviter: {
              session: inviter.session,
              state: inviter.state,
              expiresAt: inviter.expiresAt,
            },
          }
        : {}),
      state,
    };
  }

  /** 访客发的链接：发链接的那一行；房主发的是 undefined */
  private inviterOf(inviteId: string): AccessSession | undefined {
    const row = this.db
      .prepare(
        `SELECT s.* FROM invites i JOIN access_sessions s ON s.id = i.created_by WHERE i.id = ?`,
      )
      .get(inviteId) as SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }

  /**
   * 令牌是谁、能进哪些房间：先当访客身份查（访客本人），查不到再当某一行自己的令牌查
   * （访客带入的 Agent、远端 Agent；升级前的访客令牌两边都对得上，按身份算）
   */
  resolveToken(token: string, now: number): ResolvedAccess | undefined {
    const hash = digest(token);
    const identity = this.db
      .prepare("SELECT * FROM guest_identities WHERE token_hash = ?")
      .get(hash) as IdentityRow | undefined;
    if (identity) return this.identityAccess(mapIdentity(identity), now);
    const row = this.db.prepare("SELECT * FROM access_sessions WHERE token_hash = ?").get(hash) as
      SessionRow | undefined;
    if (!row || row.identity_id) return undefined;
    const session = mapSession(row);
    return { kind: session.kind, username: session.username, grants: [this.resolve(session, now)] };
  }

  /** 已知的一行所属的人或 Agent 现在的情况（连接上记着的身份按它刷新） */
  accessOf(session: AccessSession, now: number): ResolvedAccess {
    const identity = session.identityId ? this.getIdentity(session.identityId) : undefined;
    if (identity) return this.identityAccess(identity, now);
    // 按库里现在的这一行算（传进来的可能是一会儿前读的）；行没了（房间删了）就一个房间都没有
    const current = this.getSession(session.id);
    return {
      kind: session.kind,
      username: session.username,
      grants: current ? [this.resolve(current, now)] : [],
    };
  }

  getIdentity(id: string): GuestIdentity | undefined {
    const row = this.db.prepare("SELECT * FROM guest_identities WHERE id = ?").get(id) as
      IdentityRow | undefined;
    return row ? mapIdentity(row) : undefined;
  }

  private identityAccess(identity: GuestIdentity, now: number): ResolvedAccess {
    const rows = this.db
      .prepare("SELECT * FROM access_sessions WHERE identity_id = ? ORDER BY created_at, rowid")
      .all(identity.id) as SessionRow[];
    return {
      kind: "human",
      username: identity.username,
      identity,
      grants: rows.map((row) => this.resolve(mapSession(row), now)),
    };
  }

  /** 一份身份在各房间的行（房主移除这个人时一起移除） */
  identitySessionIds(identityId: string): string[] {
    return (
      this.db
        .prepare("SELECT id FROM access_sessions WHERE identity_id = ?")
        .all(identityId) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  /** 房间里某个名字最近的访客会话（成员列表据此显示剩余时间） */
  latestSessionFor(roomId: string, username: string): AccessSession | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM access_sessions WHERE room_id = ? AND username_key = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(roomId, username.toLocaleLowerCase()) as SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }

  /** 这个房间的全部访客会话（含访客带入的 Agent、IM 访客）：删除房间前先断开它们的连接 */
  roomSessionIds(roomId: string): string[] {
    return (
      this.db.prepare("SELECT id FROM access_sessions WHERE room_id = ?").all(roomId) as Array<{
        id: string;
      }>
    ).map((row) => row.id);
  }

  /** 这个房间的访客链接和访客会话一共几条（删除房间前的预览） */
  countRoom(roomId: string): number {
    const count = (sql: string) => (this.db.prepare(sql).get(roomId) as { count: number }).count;
    return (
      count("SELECT COUNT(*) AS count FROM invites WHERE room_id = ?") +
      count("SELECT COUNT(*) AS count FROM access_sessions WHERE room_id = ?")
    );
  }

  /**
   * 删除房间：访客链接和凭它兑换的会话一起删掉，链接和登录凭证从此失效。
   * 访客身份在别的房间还有行的留着（令牌照旧能进那些房间），一个房间都不剩的身份一起删掉。
   * 第一次加入的就是这个房间的身份改记到剩下最早加入的房间，rehomed 列出这些人，
   * 调用方据此把按「guest:第一次加入的房间:名字」记的已读位置、个人设置换到新键上
   */
  deleteRoom(roomId: string): { count: number; rehomed: RehomedIdentity[] } {
    return this.db.transaction(() => {
      const count =
        this.db.prepare("DELETE FROM access_sessions WHERE room_id = ?").run(roomId).changes +
        this.db.prepare("DELETE FROM invites WHERE room_id = ?").run(roomId).changes;
      this.db
        .prepare(
          `DELETE FROM guest_identities WHERE NOT EXISTS (
             SELECT 1 FROM access_sessions s WHERE s.identity_id = guest_identities.id
           )`,
        )
        .run();
      const homeless = this.db
        .prepare("SELECT id, username FROM guest_identities WHERE home_room_id = ?")
        .all(roomId) as Array<{ id: string; username: string }>;
      const earliest = this.db.prepare(
        `SELECT room_id FROM access_sessions WHERE identity_id = ?
         ORDER BY created_at, rowid LIMIT 1`,
      );
      const rehome = this.db.prepare("UPDATE guest_identities SET home_room_id = ? WHERE id = ?");
      const rehomed = homeless.map(({ id, username }) => {
        const { room_id: to } = earliest.get(id) as { room_id: string };
        rehome.run(to, id);
        return { username, from: roomId, to };
      });
      return { count, rehomed };
    })();
  }

  /** 访客及其带入的 Agent 的会话 ID（撤销或到期时一起断开） */
  familyOf(sessionId: string): string[] {
    const rows = this.db
      .prepare("SELECT id FROM access_sessions WHERE id = ? OR sponsor_id = ?")
      .all(sessionId, sessionId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** 续期只改访客本人；其 Agent 自动跟随 */
  renew(sessionId: string, expiresAt: string | null): AccessSession {
    const session = this.getSession(sessionId);
    if (!session) throw new HiveError("SESSION_NOT_FOUND", serverText("error.guest.notFound"));
    if (session.kind !== "human") {
      throw new HiveError("SESSION_NOT_RENEWABLE", serverText("error.guest.agentNotRenewable"));
    }
    if (session.revokedAt)
      throw new HiveError("SESSION_REVOKED", serverText("error.guest.removed"));
    this.db
      .prepare("UPDATE access_sessions SET expires_at = ? WHERE id = ?")
      .run(expiresAt, sessionId);
    return this.getSession(sessionId)!;
  }

  revoke(sessionId: string): AccessSession {
    this.db
      .prepare("UPDATE access_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
      .run(new Date().toISOString(), sessionId);
    const session = this.getSession(sessionId);
    if (!session) throw new HiveError("SESSION_NOT_FOUND", serverText("error.guest.notFound"));
    return session;
  }

  /**
   * 房主改一位访客在这个房间的权限（成员菜单「改权限…」），没给的项不变，只改这个房间的这一行。
   * 只对凭邀请进来的人本人：他带入的 Agent 不单独算，resolve 里按带它的人的这一行，所以跟着变；
   * 飞书群访客、远端 Agent 不用网页，不能改。已被移出的不能改（要重新邀请），到期的能改（续期后按新的）。
   *
   * 关掉以后：
   * - allowAgents、showTrace、showFiles：服务端每次都按库里现在的值查（@ 房主的 Agent 要不要批准、推不推执行过程、
   *   能不能读文件），改完下一次就按新的来。已经派出去的任务（在跑的、排着队的）不收回，照常跑完；
   *   这些任务里再要开任务目录这类「开关打开的访客才行」的事，按现在的值拒绝。
   *   他之前发的链接也按他现在的权限给（redeemInvite 里封顶）；已经凭他的链接进来的人不跟着降，房主可以单独改
   * - allowInvite：他在这个房间发的、还能用的链接，没人用过的撤销；有人用过的不再收新人（兑换期限记成现在），
   *   凭它已经进来的人不受影响——他们跟着的是发链接的那位还能不能进这个房间，不是他能不能再邀请。
   *   之后再打开，这些旧链接也不会再能用，他要重新发
   * 凭别的访客发的链接进来的人不能打开 allowInvite（邀请只往下传一层）
   */
  updatePermissions(
    sessionId: string,
    changes: { [key in keyof GuestPermissions]?: boolean | undefined },
    now: number,
  ): { session: AccessSession; closedInvites: string[] } {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw new HiveError("SESSION_NOT_FOUND", serverText("error.guest.notFound"));
      if (session.kind !== "human" || !session.identityId) {
        throw new HiveError("GUEST_NOT_PERSON", serverText("error.guest.permissionsPersonOnly"));
      }
      if (session.revokedAt)
        throw new HiveError("SESSION_REVOKED", serverText("error.guest.removed"));
      const inviter = session.inviteId ? this.inviterOf(session.inviteId) : undefined;
      if (changes.allowInvite && inviter) {
        throw new HiveError(
          "INVITE_NOT_ALLOWED",
          serverText("error.guest.inviteViaGuest", { inviter: inviter.username }),
        );
      }
      for (const key of Object.keys(PERMISSION_COLUMNS) as Array<keyof GuestPermissions>) {
        const value = changes[key];
        if (value === undefined) continue;
        this.db
          .prepare(`UPDATE access_sessions SET ${PERMISSION_COLUMNS[key]} = ? WHERE id = ?`)
          .run(value ? 1 : 0, sessionId);
      }
      const closedInvites =
        changes.allowInvite === false ? this.closeInvitesBy(sessionId, now) : [];
      return { session: this.getSession(sessionId)!, closedInvites };
    })();
  }

  /**
   * 他不能再邀请别人了：他发的还能用的链接，没人用过的撤销，有人用过的把兑换期限记成现在（不再收新人，
   * 已经凭它进来的人照旧，房主还能在邀请列表里给他们续期、撤销整条链接）。返回动过的链接
   */
  private closeInvitesBy(sessionId: string, now: number): string[] {
    const rows = this.db
      .prepare(`${INVITE_SELECT} WHERE i.created_by = ? AND i.revoked_at IS NULL`)
      .all(sessionId) as InviteRow[];
    const at = new Date(now).toISOString();
    const closed: string[] = [];
    for (const row of rows) {
      const invite = mapInvite(row);
      if (inviteLinkState(invite, now) !== "valid") continue;
      if (invite.uses === 0) {
        this.db.prepare("UPDATE invites SET revoked_at = ? WHERE id = ?").run(at, invite.id);
      } else {
        this.db.prepare("UPDATE invites SET redeem_before = ? WHERE id = ?").run(at, invite.id);
      }
      closed.push(invite.id);
    }
    return closed;
  }

  /** 暂停或恢复访客带入的 Agent；只有 Agent 会话能暂停（访客本人用续期和移除管理） */
  setPaused(sessionId: string, paused: boolean): AccessSession {
    const session = this.getSession(sessionId);
    if (!session) throw new HiveError("SESSION_NOT_FOUND", serverText("error.guest.notFound"));
    if (session.kind !== "agent") {
      throw new HiveError("SESSION_NOT_PAUSABLE", serverText("error.guest.notPausable"));
    }
    if (session.revokedAt)
      throw new HiveError("SESSION_REVOKED", serverText("error.guest.removed"));
    this.db
      .prepare("UPDATE access_sessions SET paused_at = ? WHERE id = ?")
      .run(paused ? (session.pausedAt ?? new Date().toISOString()) : null, sessionId);
    return this.getSession(sessionId)!;
  }
}
