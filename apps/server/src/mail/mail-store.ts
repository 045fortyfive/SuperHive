import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { MailChannel, Mailbox, MailNotify } from "@superhive/protocol";
import type { SecretBox } from "../im/secret-box.js";
import type { MailCursor } from "./mailbox.js";

/** rooms 是房间 ID（视图里再补上房间名） */
export type StoredMailbox = Omit<Mailbox, "roomName" | "detailText" | "rooms"> & {
  rooms: string[];
};

type Row = {
  id: string;
  room_id: string;
  rooms: string;
  channel: MailChannel;
  address: string;
  owner_name: string;
  notify: MailNotify;
  status: Mailbox["status"];
  detail: string | null;
  created_at: string;
  last_mail_at: string | null;
};

/** 可用房间存成 JSON：字符串 "all" 表示所有房间，否则是房间 ID 列表；提醒房间总在里面 */
function roomsOf(raw: string, roomId: string): { rooms: string[]; allRooms: boolean } {
  try {
    const value = JSON.parse(raw) as unknown;
    if (value === "all") return { rooms: [roomId], allRooms: true };
    const rooms = Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
    return { rooms: [...new Set([roomId, ...rooms])], allRooms: false };
  } catch {
    return { rooms: [roomId], allRooms: false };
  }
}

function mapRow(row: Row): StoredMailbox {
  return {
    id: row.id,
    roomId: row.room_id,
    ...roomsOf(row.rooms, row.room_id),
    channel: row.channel,
    address: row.address,
    ownerName: row.owner_name,
    notify: row.notify,
    status: row.status,
    ...(row.detail ? { detail: row.detail } : {}),
    createdAt: row.created_at,
    ...(row.last_mail_at ? { lastMailAt: row.last_mail_at } : {}),
  };
}

/** 邮箱连接：授权码只存密文（和 IM 凭据同一把本机密钥）；沙箱副本按 mail_ 前缀整组剔除 */
export class MailStore {
  constructor(
    private readonly db: Database.Database,
    private readonly box: SecretBox,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_mailboxes (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        rooms TEXT NOT NULL DEFAULT '[]',
        channel TEXT NOT NULL,
        address TEXT NOT NULL UNIQUE,
        owner_name TEXT NOT NULL,
        notify TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        secret TEXT NOT NULL,
        cursor TEXT,
        created_at TEXT NOT NULL,
        last_mail_at TEXT
      );
    `);
  }

  list(): StoredMailbox[] {
    return (this.db.prepare("SELECT * FROM mail_mailboxes ORDER BY created_at").all() as Row[]).map(
      mapRow,
    );
  }

  get(id: string): StoredMailbox | undefined {
    const row = this.db.prepare("SELECT * FROM mail_mailboxes WHERE id = ?").get(id) as
      Row | undefined;
    return row ? mapRow(row) : undefined;
  }

  byAddress(address: string): StoredMailbox | undefined {
    const row = this.db.prepare("SELECT * FROM mail_mailboxes WHERE address = ?").get(address) as
      Row | undefined;
    return row ? mapRow(row) : undefined;
  }

  /** 同一个邮箱只保留一条：再连一次就是更新授权码、换房间，游标重新从现在算 */
  save(input: {
    roomId: string;
    channel: MailChannel;
    address: string;
    ownerName: string;
    notify: MailNotify;
    secret: string;
    cursor: MailCursor;
  }): StoredMailbox {
    const existing = this.byAddress(input.address);
    const id = existing?.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO mail_mailboxes(id, room_id, channel, address, owner_name, notify, status, secret, cursor, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 'connecting', ?, ?, ?)
         ON CONFLICT(address) DO UPDATE SET room_id = excluded.room_id, channel = excluded.channel,
           owner_name = excluded.owner_name, notify = excluded.notify, status = 'connecting', detail = NULL,
           secret = excluded.secret, cursor = excluded.cursor`,
      )
      .run(
        id,
        input.roomId,
        input.channel,
        input.address,
        input.ownerName,
        input.notify,
        this.box.seal(input.secret),
        JSON.stringify(input.cursor),
        new Date().toISOString(),
      );
    return this.get(id)!;
  }

  secretOf(id: string): string | undefined {
    const row = this.db.prepare("SELECT secret FROM mail_mailboxes WHERE id = ?").get(id) as
      { secret: string } | undefined;
    return row ? this.box.open(row.secret) : undefined;
  }

  cursorOf(id: string): MailCursor | undefined {
    const row = this.db.prepare("SELECT cursor FROM mail_mailboxes WHERE id = ?").get(id) as
      { cursor: string | null } | undefined;
    try {
      return row?.cursor ? (JSON.parse(row.cursor) as MailCursor) : undefined;
    } catch {
      return undefined;
    }
  }

  setCursor(id: string, cursor: MailCursor): void {
    this.db
      .prepare("UPDATE mail_mailboxes SET cursor = ? WHERE id = ?")
      .run(JSON.stringify(cursor), id);
  }

  setStatus(id: string, status: Mailbox["status"], detail?: string): void {
    this.db
      .prepare("UPDATE mail_mailboxes SET status = ?, detail = ? WHERE id = ?")
      .run(status, detail ?? null, id);
  }

  update(
    id: string,
    patch: { roomId?: string; notify?: MailNotify; rooms?: string[]; allRooms?: boolean },
  ): StoredMailbox | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const roomId = patch.roomId ?? current.roomId;
    const allRooms = patch.allRooms ?? current.allRooms;
    const rooms = [...new Set([roomId, ...(patch.rooms ?? current.rooms)])];
    this.db
      .prepare("UPDATE mail_mailboxes SET room_id = ?, rooms = ?, notify = ? WHERE id = ?")
      .run(roomId, JSON.stringify(allRooms ? "all" : rooms), patch.notify ?? current.notify, id);
    return this.get(id);
  }

  touchMail(id: string): void {
    this.db
      .prepare("UPDATE mail_mailboxes SET last_mail_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM mail_mailboxes WHERE id = ?").run(id);
  }
}
