import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  DEVICE_IDLE_MS,
  DEVICE_MAX_AGE_MS,
  IM_TICKET_TTL_MS,
  OwnerDevices,
  PAIR_TICKET_TTL_MS,
} from "./owner-devices.js";

function setup() {
  let now = Date.parse("2026-11-01T10:00:00.000Z");
  const devices = new OwnerDevices(new Database(":memory:"), {
    secret: randomBytes(32),
    now: () => now,
  });
  return { devices, advance: (ms: number) => (now += ms) };
}

describe("房主在其他设备上登录", () => {
  it("配对票只能用一次、5 分钟后失效；换到的设备令牌可以单独退出", () => {
    const { devices, advance } = setup();
    const { ticket } = devices.createPairTicket();
    const login = devices.redeem(ticket, "iPhone · Safari", () => true);
    expect(login?.token).toMatch(/^hod_/);
    expect(login?.device).toMatchObject({ name: "iPhone · Safari", source: "pair" });
    expect(devices.redeem(ticket, "again", () => true)).toBeUndefined();
    expect(devices.resolve(login!.token)).toBe(login!.device.id);

    const late = devices.createPairTicket().ticket;
    advance(PAIR_TICKET_TTL_MS + 1);
    expect(devices.redeem(late, "x", () => true)).toBeUndefined();

    expect(devices.list()).toHaveLength(1);
    expect(devices.revoke(login!.device.id)).toBe(true);
    expect(devices.resolve(login!.token)).toBeUndefined();
    expect(devices.list()).toHaveLength(0);
  });

  it("飞书票 24 小时内有效、只能兑换一次，绑定连接；篡改、过期、连接已断开都无效", () => {
    const { devices, advance } = setup();
    const valid = (id: string) => id === "conn-1";
    expect(devices.redeem(devices.createImTicket("conn-1"), "飞书", () => false)).toBeUndefined();
    const ticket = devices.createImTicket("conn-1");
    expect(devices.redeem(ticket, "飞书", valid)?.device.source).toBe("im");
    // 同一张票不能再换出第二个会话：泄露的链接不能无限派生设备
    expect(devices.redeem(ticket, "飞书 2", valid)).toBeUndefined();
    // 加尾巴、换一种等价编码也不行
    expect(devices.redeem(`${ticket}.extra`, "x", valid)).toBeUndefined();
    const [encoded, signature] = ticket.slice(4).split(".");
    expect(devices.redeem(`hoi_${encoded}=.${signature}`, "x", valid)).toBeUndefined();
    const forged = ticket.replace(/.$/, (char) => (char === "A" ? "B" : "A"));
    expect(devices.redeem(forged, "x", valid)).toBeUndefined();
    const other = devices.createImTicket("conn-2");
    expect(devices.redeem(other, "x", valid)).toBeUndefined();
    const late = devices.createImTicket("conn-1");
    advance(IM_TICKET_TTL_MS + 1);
    expect(devices.redeem(late, "x", valid)).toBeUndefined();
    expect(devices.redeem("hod_not-a-ticket", "x", valid)).toBeUndefined();
  });

  it("退出一台经飞书登录的设备后，这个连接之前发出的票全部作废，新发的票照常可用", () => {
    const { devices, advance } = setup();
    const valid = () => true;
    const ticket = devices.createImTicket("conn-1");
    const other = devices.createImTicket("conn-2");
    const login = devices.redeem(ticket, "iPhone · 飞书", valid)!;
    advance(1_000);
    expect(devices.revoke(login.device.id)).toBe(true);
    expect(devices.redeem(ticket, "again", valid)).toBeUndefined();
    // 别的连接不受影响
    expect(devices.redeem(other, "x", valid)).toBeDefined();
    advance(1_000);
    expect(devices.redeem(devices.createImTicket("conn-1"), "new", valid)).toBeDefined();
  });

  it("设备会话闲置 7 天或满 30 天失效", () => {
    const { devices, advance } = setup();
    const idle = devices.redeem(devices.createPairTicket().ticket, "idle", () => true)!;
    const busy = devices.redeem(devices.createPairTicket().ticket, "busy", () => true)!;
    advance(DEVICE_IDLE_MS - 60_000);
    expect(devices.resolve(busy.token)).toBe(busy.device.id);
    advance(120_000);
    expect(devices.resolve(idle.token)).toBeUndefined();
    expect(devices.list().map((device) => device.name)).toEqual(["busy"]);
    // 一直在用也有上限
    for (let at = DEVICE_IDLE_MS; at < DEVICE_MAX_AGE_MS; at += DEVICE_IDLE_MS / 2) {
      expect(devices.resolve(busy.token)).toBe(busy.device.id);
      advance(DEVICE_IDLE_MS / 2);
    }
    expect(devices.resolve(busy.token)).toBeUndefined();
  });

  it("全部退出保留发起的这台", () => {
    const { devices } = setup();
    const a = devices.redeem(devices.createPairTicket().ticket, "a", () => true)!;
    const b = devices.redeem(devices.createPairTicket().ticket, "b", () => true)!;
    expect(devices.revokeAll(a.device.id)).toEqual([b.device.id]);
    expect(devices.resolve(b.token)).toBeUndefined();
    expect(devices.resolve(a.token)).toBe(a.device.id);
  });

  it("旧版库里的管理权列和可批准 IM 账号表：列留着不读，表删掉", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE owner_devices (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, source TEXT NOT NULL,
        created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, revoked_at TEXT,
        connection_id TEXT, manage_until TEXT
      );
      CREATE TABLE owner_host_approvers (connection_id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    const devices = new OwnerDevices(db, { secret: randomBytes(32) });
    const created = devices.create("password", "laptop");
    expect(devices.get(created.device.id)).not.toHaveProperty("manageUntil");
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'owner_host_approvers'").get(),
    ).toBeUndefined();
  });
});

