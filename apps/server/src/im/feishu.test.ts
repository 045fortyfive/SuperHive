import { beforeEach, describe, expect, it, vi } from "vitest";

const registerApp = vi.fn();
const request = vi.fn<(options: unknown) => Promise<unknown>>(async () => ({}));
vi.mock("@larksuiteoapi/node-sdk", () => ({
  registerApp: (options: unknown) => registerApp(options),
  // 扫码成功后查机器人名字：默认不发请求，直接没有名字
  Client: class {
    request = (options: unknown) => request(options);
  },
  Domain: { Feishu: "feishu", Lark: "lark" },
  LoggerLevel: { error: "error" },
}));

const { FEISHU_CAPABILITIES, feishuDriver } = await import("./feishu.js");
const { ImHistoryDeniedError } = await import("./types.js");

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
    expect(FEISHU_CAPABILITIES).toEqual(
      expect.arrayContaining(["groupEvents", "cardCallbacks", "groupAllMessages"]),
    );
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

  it("申请「获取群组中所有消息」：读群里没 @ 机器人的消息、补历史都靠它", async () => {
    const result = await feishuDriver.login(callbacks({ config: { appId: "cli_app" } }));
    expect(registerApp.mock.calls[0]![0].addons.scopes.tenant).toContain("im:message.group_msg");
    expect(result.config.groupAllMessages).toBe("1");
  });
});

describe("飞书补群历史", () => {
  const transport = () =>
    feishuDriver.createTransport({
      config: { appId: "cli_app" },
      secret: "secret",
      kv: { get: () => undefined, set: () => undefined, delete: () => undefined },
    });
  const item = (id: string, at: number) => ({
    message_id: id,
    msg_type: "text",
    create_time: String(at),
    sender: { id: "ou_1", id_type: "open_id", sender_type: "user" },
    body: { content: JSON.stringify({ text: id }) },
  });

  beforeEach(() => request.mockReset());

  it("从新往旧翻页拿够条数，按时间从早到晚返回；参数是这个群、起始时间（秒）", async () => {
    request
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [item("m4", 4000), item("m3", 3000)], has_more: true, page_token: "p2" },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [item("m2", 2000), item("m1", 1000)], has_more: true, page_token: "p3" },
      });
    const messages = await transport().groupHistory!("oc_1", 1_700_000_000_500, 3);
    expect(messages.map((message) => message.externalId)).toEqual(["m2", "m3", "m4"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]![0]).toMatchObject({
      method: "GET",
      url: "/open-apis/im/v1/messages",
      params: {
        container_id_type: "chat",
        container_id: "oc_1",
        start_time: "1700000000",
        sort_type: "ByCreateTimeDesc",
      },
    });
    expect(request.mock.calls[1]![0]).toMatchObject({ params: { page_token: "p2" } });
  });

  it("没权限（敏感权限还没批）抛 ImHistoryDeniedError；别的错误原样抛", async () => {
    request.mockRejectedValueOnce({ response: { data: { code: 230027, msg: "no permission" } } });
    await expect(transport().groupHistory!("oc_1", 0, 10)).rejects.toBeInstanceOf(
      ImHistoryDeniedError,
    );
    request.mockResolvedValueOnce({ code: 99991672, msg: "scope not granted" });
    await expect(transport().groupHistory!("oc_1", 0, 10)).rejects.toBeInstanceOf(
      ImHistoryDeniedError,
    );
    request.mockRejectedValueOnce(new Error("network down"));
    const error = await transport().groupHistory!("oc_1", 0, 10).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ImHistoryDeniedError);
  });
});
