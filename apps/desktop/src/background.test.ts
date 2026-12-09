import { describe, expect, it } from "vitest";
import {
  backgroundNotice,
  needsQuitConfirm,
  quitPromptTexts,
  trayMenuItems,
} from "./background.js";

describe("needsQuitConfirm", () => {
  const busy = { localAgents: 3, imConnections: 1 };

  it("Hive 归桌面端管、人主动退出、有东西会断：先问", () => {
    expect(needsQuitConfirm({ owned: true, reason: "user", impact: busy })).toBe(true);
    // 查不到会断掉什么：当成有
    expect(needsQuitConfirm({ owned: true, reason: "user", impact: {} })).toBe(true);
    expect(
      needsQuitConfirm({
        owned: true,
        reason: "user",
        impact: { localAgents: 0, imConnections: 2 },
      }),
    ).toBe(true);
  });

  it("连着别人起的 Hive（退出不停它）、更新重启、关机注销、什么都不会断：不问", () => {
    expect(needsQuitConfirm({ owned: false, reason: "user", impact: busy })).toBe(false);
    expect(needsQuitConfirm({ owned: true, reason: "update", impact: busy })).toBe(false);
    expect(needsQuitConfirm({ owned: true, reason: "system", impact: busy })).toBe(false);
    expect(
      needsQuitConfirm({
        owned: true,
        reason: "user",
        impact: { localAgents: 0, imConnections: 0 },
      }),
    ).toBe(false);
  });
});

describe("quitPromptTexts", () => {
  it("说清会断掉什么，按钮写具体动作", () => {
    expect(quitPromptTexts("zh", { localAgents: 3, imConnections: 1 })).toEqual({
      title: "退出后 Hive 会停止",
      message:
        "3 个本机 Agent 会下线，1 个飞书 / 微信连接会断开，定时任务不再执行，手机和其他电脑也连不上这台的 Hive。\n只关窗口的话，Hive 会留在后台照常运行。",
      confirmLabel: "退出并停止 Hive",
      cancelLabel: "只关窗口，留在后台",
    });
    expect(quitPromptTexts("en", { localAgents: 1, imConnections: 0 }).message).toBe(
      "1 local agent goes offline, scheduled tasks stop, and phones or other computers can't reach this Hive.\nIf you just close the window, the Hive keeps running in the background.",
    );
  });

  it("查不到时不报数字", () => {
    expect(
      quitPromptTexts("zh", {}).message.startsWith("本机 Agent 会下线，飞书 / 微信机器人会断开，"),
    ).toBe(true);
  });
});

describe("trayMenuItems", () => {
  it("打开、状态、登录后自动打开（勾选状态）、退出", () => {
    expect(trayMenuItems("zh", { hive: "owned", autostart: true })).toEqual([
      { id: "open", label: "打开 SuperHive" },
      { id: "separator" },
      { id: "status", label: "Hive 正在运行" },
      { id: "separator" },
      { id: "autostart", label: "登录后自动打开", checked: true },
      { id: "separator" },
      { id: "quit", label: "退出 SuperHive" },
    ]);
  });

  it("开发版、测试实例没有「登录后自动打开」", () => {
    const items = trayMenuItems("en", { hive: "connected" });
    expect(items.map((item) => item.id)).toEqual([
      "open",
      "separator",
      "status",
      "separator",
      "quit",
    ]);
    expect(items[2]).toEqual({
      id: "status",
      label: "Connected to this computer's Hive (keeps running if you quit)",
    });
  });
});

describe("backgroundNotice", () => {
  it("Windows 说托盘在右下角", () => {
    expect(backgroundNotice("zh", "win32").body).toContain("右下角托盘");
    expect(backgroundNotice("zh", "linux").body).not.toContain("右下角");
  });
});
