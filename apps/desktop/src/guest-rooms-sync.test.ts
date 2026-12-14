import { describe, expect, it, vi } from "vitest";
import { GuestRoomsSync, type GuestIdentity } from "./guest-rooms-sync.js";
import { rememberedUrl } from "./remote-servers.js";

const A = "http://10.0.0.8:8787";
const B = "http://10.0.0.9:8787";
const C = "http://10.0.0.10:8787";

/** 假的本机 Hive：记着哪些服务器有身份、忘掉过哪些 */
function fakeHive(state: { known: string[]; forgotten: { origin: string; at: string }[] }) {
  const calls: Array<{ mode: string; servers: GuestIdentity[] }> = [];
  const hive = vi.fn(async (pathname: string, body?: unknown) => {
    expect(pathname).toBe("/api/local/guest-rooms/sync");
    const request = body as { mode: string; servers: GuestIdentity[] };
    calls.push(request);
    for (const server of request.servers)
      if (!state.known.includes(server.origin)) state.known.push(server.origin);
    return { known: [...state.known], forgotten: state.forgotten };
  });
  return { hive, calls };
}

describe("桌面端把访客身份同步给本机 Hive", () => {
  it("启动时只读本机 Hive 还没有的那几台；在网页上忘掉、之后没再打开过的桌面端也跟着忘掉", async () => {
    const { hive, calls } = fakeHive({
      known: [A],
      forgotten: [{ origin: B, at: "2026-12-14T10:00:00.000Z" }],
    });
    const readIdentity = vi.fn(async (origin: string) =>
      origin === C ? { origin, token: "hvs_ccccccccc", username: "rd" } : undefined,
    );
    const forget = vi.fn(async () => undefined);
    const sync = new GuestRoomsSync({
      servers: () => [
        { origin: A, lastOpenedAt: "2026-12-14T09:00:00.000Z" },
        { origin: B, lastOpenedAt: "2026-12-14T09:30:00.000Z" },
        { origin: C, lastOpenedAt: "2026-12-14T09:30:00.000Z" },
      ],
      readIdentity,
      hive,
      forget,
    });
    await sync.start();
    expect(readIdentity.mock.calls.map(([origin]) => origin)).toEqual([C]);
    expect(forget).toHaveBeenCalledWith(B);
    expect(calls).toEqual([
      { mode: "fill", servers: [] },
      { mode: "fill", servers: [{ origin: C, token: "hvs_ccccccccc", username: "rd" }] },
    ]);
    // 对方页面再报房间：本机 Hive 已经知道了，不再开看不见的页面去读
    await sync.noticed(C);
    expect(readIdentity).toHaveBeenCalledTimes(1);
  });

  it("网页上忘掉以后又在桌面端打开过：是重新加入的，留着，也不补给本机 Hive（fill 不补忘掉过的）", async () => {
    const { hive } = fakeHive({
      known: [],
      forgotten: [{ origin: B, at: "2026-12-14T10:00:00.000Z" }],
    });
    const forget = vi.fn(async () => undefined);
    const readIdentity = vi.fn(async () => undefined);
    await new GuestRoomsSync({
      servers: () => [{ origin: B, lastOpenedAt: "2026-12-14T11:00:00.000Z" }],
      readIdentity,
      hive,
      forget,
    }).start();
    expect(forget).not.toHaveBeenCalled();
    expect(readIdentity).not.toHaveBeenCalled();
  });

  it("本机 Hive 没起好、太旧：这次什么都不做，不去读分区", async () => {
    const readIdentity = vi.fn(async () => undefined);
    const forget = vi.fn(async () => undefined);
    await new GuestRoomsSync({
      servers: () => [{ origin: A, lastOpenedAt: "2026-12-14T09:00:00.000Z" }],
      readIdentity,
      hive: async () => undefined,
      forget,
    }).start();
    expect(readIdentity).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  it("桌面端刚加入：读出来照它覆盖（joined）；读不到、令牌不像样的不发", async () => {
    const { hive, calls } = fakeHive({ known: [], forgotten: [] });
    const identities: Record<string, GuestIdentity | undefined> = {
      [A]: { origin: A, token: "hvs_aaaaaaaaa" },
      [B]: { origin: B, token: "bad token" },
    };
    const sync = new GuestRoomsSync({
      servers: () => [],
      readIdentity: async (origin) => identities[origin],
      hive,
      forget: async () => undefined,
    });
    await sync.joined(A);
    await sync.joined(B);
    await sync.joined(C);
    expect(calls).toEqual([{ mode: "joined", servers: [{ origin: A, token: "hvs_aaaaaaaaa" }] }]);
  });

  it("对方页面报了房间、本机 Hive 不认识：读一次补过去；这次运行里不再重复读", async () => {
    const { hive, calls } = fakeHive({ known: [], forgotten: [] });
    const readIdentity = vi.fn(async (origin: string) => ({ origin, token: "hvs_bbbbbbbbb" }));
    const sync = new GuestRoomsSync({
      servers: () => [],
      readIdentity,
      hive,
      forget: async () => undefined,
    });
    await sync.noticed(B);
    await sync.noticed(B);
    expect(readIdentity).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([{ mode: "fill", servers: [{ origin: B, token: "hvs_bbbbbbbbb" }] }]);
  });
});

describe("记进列表的地址", () => {
  it("去掉只能用一次的交接码，房间和别的参数留着", () => {
    expect(rememberedUrl(`${A}/#kx001?handoff=abcdefghijklmnop`)).toBe(`${A}/#kx001`);
    expect(rememberedUrl(`${A}/#kx001?handoff=abcdefghijklmnop&x=1`)).toBe(`${A}/#kx001?x=1`);
    expect(rememberedUrl(`${A}/#kx001?invite=hvi_abc`)).toBe(`${A}/#kx001?invite=hvi_abc`);
    expect(rememberedUrl(`${A}/?login=hop_abc#kx001?handoff=abcdefghijklmnop`)).toBe(`${A}/#kx001`);
  });
});
