import { beforeEach, describe, expect, it, vi } from "vitest";

const registerApp = vi.fn();
vi.mock("@larksuiteoapi/node-sdk", () => ({
  registerApp: (options: unknown) => registerApp(options),
  // 扫码成功后查机器人名字：这里不发请求，直接没有名字
  Client: class {
    request = async () => ({});
  },
  Domain: { Feishu: "feishu", Lark: "lark" },
  LoggerLevel: { error: "error" },
}));

const { FEISHU_CAPABILITIES, feishuDriver } = await import("./feishu.js");

function callbacks(upgrade?: { config: Record<string, string> }) {
  return {
    signal: new AbortController().signal,
    onQr: () => undefined,
    onScanned: () => undefined,
    requestCode: async () => "",
    kv: { get: () => undefined, set: () => undefined, delete: () => undefined },
    ...(upgrade ? { upgrade } : {}),
  };
}

describe("飞书扫码", () => {
  beforeEach(() => {
    registerApp.mockReset();
    registerApp.mockResolvedValue({
      client_id: "cli_app",
      client_secret: "secret",
      user_info: { open_id: "ou_owner" },
    });
  });

  it("驱动声明的能力就是扫码会开通的能力，扫完每一项都记进连接配置", async () => {
    expect(feishuDriver.capabilities).toEqual(FEISHU_CAPABILITIES);
    expect(FEISHU_CAPABILITIES).toEqual(expect.arrayContaining(["groupEvents", "cardCallbacks"]));
    const result = await feishuDriver.login(callbacks());
    for (const key of FEISHU_CAPABILITIES) expect(result.config[key]).toBe("1");
    // 新扫码：不指定应用，由扫码人新建或选择
    expect(registerApp.mock.calls[0]![0]).not.toHaveProperty("appId");
  });

  it("更新授权：按原来的 appId 更新那个应用，确认页只列新增的权限", async () => {
    const result = await feishuDriver.login(callbacks({ config: { appId: "cli_app" } }));
    expect(registerApp.mock.calls[0]![0]).toMatchObject({ appId: "cli_app" });
    expect(registerApp.mock.calls[0]![0].addons.events.items.tenant).toContain(
      "im.chat.member.bot.added_v1",
    );
    expect(result.config).toMatchObject({ appId: "cli_app", groupEvents: "1" });
  });
});
