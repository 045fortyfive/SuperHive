/**
 * 桌面端把自己记着的访客身份同步给本机 Hive（网页版侧栏也要列出这些房间，见 apps/server/src/guest-rooms.ts）。
 *
 * - 访客身份在 REMOTE_PARTITION 里各个对方 origin 的 localStorage（对方页面自己存的），只能开一个看不见的页面去读
 *   （main.ts 的 inRemoteStoragePage），对方连不上就读不到。所以只读本机 Hive 还没有的那几台。
 * - 启动时（fill）：本机 Hive 没有的才补，忘掉过的不补；本机 Hive 上忘掉的、桌面端在那之后没再打开过的，
 *   桌面端也跟着忘掉（「忘掉」两边一起删）。
 * - 桌面端刚加入、对方页面汇报了本机 Hive 不认识的服务器：读一次补过去（joined 照桌面端的覆盖）。
 *
 * 不碰 Electron：读分区、调本机 Hive、忘掉服务器都由 main.ts 传进来，方便单测。
 */
import type { LocalHiveRequest } from "./local-hive.js";

export type GuestIdentity = { origin: string; token: string; username?: string };

export type GuestRoomsSyncDeps = {
  /** 桌面端记着的服务器（remote-servers.json） */
  servers: () => readonly { origin: string; lastOpenedAt: string }[];
  /** 读这个 origin 下对方页面存的访客身份；没有、读不了时 undefined */
  readIdentity: (origin: string) => Promise<GuestIdentity | undefined>;
  /** 调本机 Hive 的 /api/local 接口 */
  hive: LocalHiveRequest;
  /** 桌面端忘掉这台服务器（关页面、删列表、清分区里的身份） */
  forget: (origin: string) => Promise<void>;
};

const SYNC_PATH = "/api/local/guest-rooms/sync";
const TOKEN = /^[A-Za-z0-9_-]{8,256}$/;

type SyncAnswer = { forgotten: { origin: string; at: string }[]; known: Set<string> };

function parseAnswer(value: unknown): SyncAnswer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const body = value as { forgotten?: unknown; known?: unknown };
  if (!Array.isArray(body.forgotten) || !Array.isArray(body.known)) return undefined;
  const forgotten = body.forgotten.flatMap((item: unknown) => {
    const entry = item as { origin?: unknown; at?: unknown } | null;
    return entry && typeof entry.origin === "string" && typeof entry.at === "string"
      ? [{ origin: entry.origin, at: entry.at }]
      : [];
  });
  const known = new Set(
    body.known.filter((item: unknown): item is string => typeof item === "string"),
  );
  return { forgotten, known };
}

export class GuestRoomsSync {
  /** 本机 Hive 记着访客身份的服务器（上次同步时知道的） */
  private known = new Set<string>();
  /** 这次运行里已经试过补的（读不到也不一直开看不见的页面去读） */
  private readonly tried = new Set<string>();
  private running: Promise<void> | undefined;

  constructor(private readonly deps: GuestRoomsSyncDeps) {}

  private async send(
    mode: "fill" | "joined",
    servers: GuestIdentity[],
  ): Promise<SyncAnswer | undefined> {
    const answer = parseAnswer(await this.deps.hive(SYNC_PATH, { mode, servers }));
    if (answer) this.known = answer.known;
    return answer;
  }

  /** 启动时：先问本机 Hive 记着哪些、忘掉过哪些，再只读它没有的那几台补过去 */
  start(): Promise<void> {
    this.running ??= this.fill().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async fill(): Promise<void> {
    const answer = await this.send("fill", []);
    // 本机 Hive 没起好、太旧（没有这个接口）：这次不同步
    if (!answer) return;
    const forgottenAt = new Map(answer.forgotten.map((item) => [item.origin, item.at]));
    const identities: GuestIdentity[] = [];
    for (const server of this.deps.servers()) {
      const at = forgottenAt.get(server.origin);
      if (at !== undefined) {
        // 在网页上忘掉以后桌面端没再打开过：两边一起删；之后又打开过的留着（是重新加入的）
        if (Date.parse(server.lastOpenedAt) <= Date.parse(at))
          await this.deps.forget(server.origin);
        continue;
      }
      if (answer.known.has(server.origin) || this.tried.has(server.origin)) continue;
      this.tried.add(server.origin);
      const identity = await this.deps.readIdentity(server.origin).catch(() => undefined);
      if (identity && TOKEN.test(identity.token)) identities.push(identity);
    }
    if (identities.length > 0) await this.send("fill", identities);
  }

  /** 桌面端刚加入（换了或加了访客身份）：读出来照它覆盖到本机 Hive */
  async joined(origin: string): Promise<void> {
    const identity = await this.deps.readIdentity(origin).catch(() => undefined);
    if (!identity || !TOKEN.test(identity.token)) return;
    this.tried.add(origin);
    await this.send("joined", [identity]);
  }

  /**
   * 对方页面汇报了房间（这台服务器上有身份）：本机 Hive 还不知道、这次运行里也没试过，就读一次补过去。
   * 人在对方页面上自己填名字加入的，靠这里补
   */
  async noticed(origin: string): Promise<void> {
    if (this.known.has(origin) || this.tried.has(origin) || this.running) return;
    this.tried.add(origin);
    const identity = await this.deps.readIdentity(origin).catch(() => undefined);
    if (identity && TOKEN.test(identity.token)) await this.send("fill", [identity]);
  }
}
