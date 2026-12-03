import { randomUUID } from "node:crypto";
import {
  localAgentModelsResponseSchema,
  remoteAgentSettingsSchema,
  type LocalAgentModelsResponse,
  type RemoteAgentSettings,
} from "@superhive/protocol";

/**
 * 用房主凭据 hive join 接进来的 Agent（不归这台 Server 的本机 Agent 管）在网页上改的模型、思考强度。
 *
 * 存在 Server 上、按 Agent 名字（不分大小写，各房间共用一份，和本机 Agent 的设置一样跟着名字走），
 * 不存在 Bridge 那边：Bridge 每次加入房间时 Server 推一份 agent.settings，网页上改了再推给它在线的连接；
 * 所以 Bridge 重连、重启、换一台电脑接着用这个名字，设置都还在，Bridge 也不用写本机文件。
 * 只推给声明了 settings 能力（AGENT_FEATURES）、凭房主凭据加入的连接：访客带进来的 Agent 房主改不了。
 */

const SETTING_PREFIX = "remoteAgentSettings:";
const EMPTY: RemoteAgentSettings = { model: null, effort: null };

type SettingsDb = {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  deleteSetting(key: string): void;
};

export class RemoteAgentSettingsStore {
  constructor(private readonly db: SettingsDb) {}

  get(name: string): RemoteAgentSettings {
    const raw = this.db.getSetting(SETTING_PREFIX + name.toLocaleLowerCase());
    if (!raw) return { ...EMPTY };
    try {
      const parsed = remoteAgentSettingsSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : { ...EMPTY };
    } catch {
      return { ...EMPTY };
    }
  }

  /** 只改给了的；空串、null 表示恢复成启动命令里的。返回改后的 */
  set(
    name: string,
    patch: { model?: string | null | undefined; effort?: string | null | undefined },
  ): RemoteAgentSettings {
    const current = this.get(name);
    const next: RemoteAgentSettings = {
      model: patch.model === undefined ? current.model : patch.model?.trim() || null,
      effort: patch.effort === undefined ? current.effort : patch.effort?.trim() || null,
    };
    const key = SETTING_PREFIX + name.toLocaleLowerCase();
    if (next.model === null && next.effort === null) this.db.deleteSetting(key);
    else this.db.setSetting(key, JSON.stringify(next));
    return next;
  }
}

/** 等 Bridge 回 agent.models：一次请求一个 requestId，超时、连接断开都按失败收尾 */
export class RemoteModelRequests {
  private readonly pending = new Map<
    string,
    {
      owner: object;
      resolve: (list: LocalAgentModelsResponse) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(private readonly timeoutMs = 45_000) {}

  /** owner：发给的那条连接（断开时 dropFor 收尾）；send 把 requestId 发出去 */
  request(owner: object, send: (requestId: string) => void): Promise<LocalAgentModelsResponse> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new RemoteModelsError("timeout"));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { owner, resolve, reject, timer });
      send(requestId);
    });
  }

  /** Bridge 回了：只认发给它的那条连接回的；格式不对按失败收尾。返回认没认 */
  resolve(owner: object, requestId: string, list: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.owner !== owner) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    const parsed = localAgentModelsResponseSchema.safeParse(list);
    if (parsed.success) entry.resolve(parsed.data);
    else entry.reject(new RemoteModelsError("invalid"));
    return true;
  }

  /** 连接断开：发给它、还没回的都按失败收尾 */
  dropFor(owner: object): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.owner !== owner) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.reject(new RemoteModelsError("disconnected"));
    }
  }
}

export class RemoteModelsError extends Error {
  constructor(readonly reason: "timeout" | "invalid" | "disconnected") {
    super(`remote models ${reason}`);
  }
}
