import { describe, expect, it } from "vitest";
import { countConnectionImpact, type ImpactConnection } from "./stop-impact.js";

const agent = (username: string, local = true): ImpactConnection => ({
  participant: { type: "agent", username },
  local,
});
const human = (local: boolean, deviceId?: string): ImpactConnection => ({
  participant: { type: "human", username: "rd" },
  principal: { kind: "admin", ...(deviceId ? { deviceId } : {}) },
  local,
});

describe("countConnectionImpact", () => {
  it("数别处接进来的 Agent（本机 Agent 不算，同名在几个房间只算一个）和别的设备上的页面（这台电脑上的不算）", () => {
    const isLocal = (name: string) => name === "rd-bee";
    expect(
      countConnectionImpact(
        [
          agent("rd-bee"),
          agent("mac-claude", false),
          // 同一个 Agent 进了两个房间
          agent("Mac-Claude", false),
          // 本机终端里手动 hive join 的也算：停了它一样断开
          agent("manual"),
          // 这台电脑上的窗口（桌面端自己）
          human(true),
          // 房主的手机开着两个页面
          human(false, "phone"),
          human(false, "phone"),
          // 访客（没有设备号）
          { participant: { type: "human", username: "guest" }, local: false },
          // 还没加入房间的连接
          { local: false },
        ],
        isLocal,
      ),
    ).toEqual({ otherAgents: 2, remoteDevices: 2 });
  });

  it("什么都没有时都是 0", () => {
    expect(countConnectionImpact([], () => false)).toEqual({ otherAgents: 0, remoteDevices: 0 });
  });
});
