import { describe, expect, it, vi } from "vitest";
import { RemoteAgentControl, ownerCredential } from "./remote-settings.js";
import type { ModelList } from "./models-command.js";

const list = (models: ModelList["models"]): ModelList => ({
  provider: "claude",
  source: "runtime",
  models,
  efforts: ["low", "high"],
});

describe("RemoteAgentControl（hive join 接进来的 Agent 在网页上改的设置）", () => {
  it("只认房主凭据：访客邀请、访客会话不认", () => {
    expect(ownerCredential("join-token-abc")).toBe(true);
    expect(ownerCredential("hod_device")).toBe(true);
    expect(ownerCredential("hvs_guest")).toBe(false);
    expect(ownerCredential("hvi_invite")).toBe(false);
  });

  it("收到设置记下来；同样的再推（多个房间各推一份）不重复打日志", () => {
    const log = vi.fn();
    const control = new RemoteAgentControl({ provider: "claude", log });
    expect(control.current()).toBeUndefined();
    // 第一次收到、没设过：不打扰
    expect(control.apply({ model: null, effort: null })).toBe(true);
    expect(log).not.toHaveBeenCalled();
    expect(control.apply({ model: "claude-opus-5-5", effort: "high" })).toBe(true);
    expect(control.apply({ model: "claude-opus-5-5", effort: "high" })).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("模型 claude-opus-5-5，思考强度 high，下一轮起生效");
    expect(control.current()).toEqual({ model: "claude-opus-5-5", effort: "high" });
    control.apply({ model: null, effort: null });
    expect(log.mock.calls[1]![0]).toContain("模型 （按启动参数）");
  });

  it("模型列表缓存 10 分钟，refresh 时重查；失败的不缓存", async () => {
    let now = 0;
    const listModels = vi
      .fn()
      .mockRejectedValueOnce(new Error("claude: command not found"))
      .mockResolvedValue(list([{ id: "claude-opus-5-5", isDefault: true }]));
    const control = new RemoteAgentControl({
      provider: "claude",
      command: "claude",
      cwd: "/work",
      listModels,
      now: () => now,
    });
    const failed = await control.models();
    expect(failed.error).toContain("command not found");
    expect(failed.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    await control.models();
    await control.models();
    expect(listModels).toHaveBeenCalledTimes(2);
    expect(listModels).toHaveBeenLastCalledWith({
      provider: "claude",
      command: "claude",
      cwd: "/work",
    });
    await control.models(true);
    expect(listModels).toHaveBeenCalledTimes(3);
    now += 11 * 60_000;
    await control.models();
    expect(listModels).toHaveBeenCalledTimes(4);
  });

  it("启动时带了 --model：列表里把它标成默认（不在列表里的补上）", async () => {
    const listed = new RemoteAgentControl({
      provider: "claude",
      launchModel: "claude-sonnet-5-5",
      listModels: async () =>
        list([{ id: "claude-opus-5-5", isDefault: true }, { id: "claude-sonnet-5-5" }]),
    });
    expect((await listed.models()).models).toEqual([
      { id: "claude-opus-5-5" },
      { id: "claude-sonnet-5-5", isDefault: true },
    ]);
    const missing = new RemoteAgentControl({
      provider: "claude",
      launchModel: "my-gateway-model",
      listModels: async () => list([{ id: "claude-opus-5-5", isDefault: true }]),
    });
    expect((await missing.models()).models).toEqual([
      { id: "my-gateway-model", isDefault: true },
      { id: "claude-opus-5-5" },
    ]);
  });
});
