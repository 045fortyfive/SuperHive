import { describe, expect, it } from "vitest";
import {
  backgroundNotice,
  currentQuitReason,
  needsQuitConfirm,
  SYSTEM_QUIT_WINDOW_MS,
  quitPromptTexts,
  trayMenuItems,
  updateHiveBlockedText,
  updateHiveConfirmTexts,
} from "./background.js";

describe("needsQuitConfirm", () => {
  const none = {
    localAgents: 0,
    imConnections: 0,
    otherAgents: 0,
    remoteDevices: 0,
    schedules: 0,
  };
  const busy = { ...none, localAgents: 3, imConnections: 1 };

  it("Hive 归桌面端管、人主动退出、有东西会断：先问", () => {
    expect(needsQuitConfirm({ owned: true, reason: "user", impact: busy })).toBe(true);
    // 查不到会断掉什么：当成有
    expect(needsQuitConfirm({ owned: true, reason: "user", impact: {} })).toBe(true);
    expect(
      needsQuitConfirm({ owned: true, reason: "user", impact: { ...none, schedules: undefined } }),
    ).toBe(true);
    expect(
      needsQuitConfirm({ owned: true, reason: "user", impact: { ...none, imConnections: 2 } }),
    ).toBe(true);
  });

  it("本机什么都没跑，但别的电脑接进来的 Agent、手机上开着的页面、定时任务会断：也要问（mac mini 当主机）", () => {
    for (const key of ["otherAgents", "remoteDevices", "schedules"] as const)
      expect(needsQuitConfirm({ owned: true, reason: "user", impact: { ...none, [key]: 1 } })).toBe(
        true,
      );
  });

  it("连着别人起的 Hive（退出不停它）、更新重启、关机注销、什么都不会断：不问", () => {
    expect(needsQuitConfirm({ owned: false, reason: "user", impact: busy })).toBe(false);
    expect(needsQuitConfirm({ owned: true, reason: "update", impact: busy })).toBe(false);
    expect(needsQuitConfirm({ owned: true, reason: "system", impact: busy })).toBe(false);
    expect(needsQuitConfirm({ owned: true, reason: "user", impact: none })).toBe(false);
  });
});

describe("currentQuitReason", () => {
  it("关机、注销的标记只认一小会儿：关机被取消后人再退出，按人退出算（照样先问）", () => {
    const at = 1_000_000;
    expect(currentQuitReason("system", at, at + 5_000)).toBe("system");
    expect(currentQuitReason("system", at, at + SYSTEM_QUIT_WINDOW_MS + 1)).toBe("user");
    expect(currentQuitReason("system", undefined, at)).toBe("user");
    expect(currentQuitReason("update", at, at + SYSTEM_QUIT_WINDOW_MS * 10)).toBe("update");
    expect(currentQuitReason("user", at, at)).toBe("user");
  });
});

describe("quitPromptTexts", () => {
  const none = { otherAgents: 0, remoteDevices: 0, schedules: 0 };

  it("说清会断掉什么，按钮写具体动作", () => {
    expect(quitPromptTexts("zh", { ...none, localAgents: 3, imConnections: 1 })).toEqual({
      title: "退出后 Hive 会停止",
      message:
        "3 个本机 Agent 会下线，1 个飞书 / 微信连接会断开。手机和其他电脑也连不上这台的 Hive。\n只关窗口的话，Hive 会留在后台照常运行。",
      confirmLabel: "退出并停止 Hive",
      cancelLabel: "只关窗口，留在后台",
    });
    expect(quitPromptTexts("en", { ...none, localAgents: 1, imConnections: 0 }).message).toBe(
      "1 local agent goes offline. Phones and other computers can't reach this Hive either.\nIf you just close the window, the Hive keeps running in the background.",
    );
  });

  it("别的电脑接进来的 Agent、开着页面的设备、定时任务也写上", () => {
    expect(
      quitPromptTexts("zh", {
        localAgents: 0,
        imConnections: 0,
        otherAgents: 2,
        remoteDevices: 1,
        schedules: 3,
      }).message.split("。")[0],
    ).toBe(
      "2 个接进来的 Agent 会断开（hive join），1 台设备上开着的页面会断开，3 个定时任务到点不会执行",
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

describe("托盘里的版本偏差", () => {
  it("连着的 Hive 比客户端旧：写一行，给「更新 Hive…」；自带的、没比出来时不写", () => {
    const behind = { server: "0.9.1", app: "0.10.0" };
    expect(trayMenuItems("zh", { hive: "connected", behind }).slice(2, 5)).toEqual([
      { id: "status", label: "已连上本机的 Hive（退出不会停止它）" },
      { id: "status", label: "Hive 0.9.1 比客户端 0.10.0 旧" },
      { id: "updateHive", label: "更新 Hive…" },
    ]);
    expect(
      trayMenuItems("zh", { hive: "owned", behind }).some((item) => item.id === "updateHive"),
    ).toBe(false);
    expect(
      trayMenuItems("zh", { hive: "connected" }).some((item) => item.id === "updateHive"),
    ).toBe(false);
  });

  it("能换成自带的：确认框说清换完 Hive 归客户端管、终端自启怎么处理", () => {
    const texts = updateHiveConfirmTexts("zh", {
      server: "0.9.1",
      app: "0.10.0",
      handover: true,
      cliAutostart: true,
      loginItem: true,
    });
    expect(texts.title).toBe("换成客户端自带的 Hive 0.10.0？");
    expect(texts.message).toContain("本机 Agent 不下线");
    expect(texts.message).toContain("退出 SuperHive 才会停止");
    expect(texts.message).toContain("hive autostart：会把它关掉");
    expect(
      updateHiveConfirmTexts("zh", {
        ...{ server: "0.9.1", app: "0.10.0" },
        handover: false,
        cliAutostart: false,
        loginItem: true,
      }).message,
    ).not.toContain("不下线");
  });

  it("换不了：说为什么，给终端里的命令（开着自启、systemd 拉起的给三步）", () => {
    const plain = updateHiveBlockedText("zh", { reason: "no-handover", cliAutostart: false });
    expect(plain).toContain("不支持交接");
    expect(plain).toContain("npx superhive@latest restart");
    expect(plain).toContain("hive update");
    const steps = updateHiveBlockedText("zh", {
      reason: "systemd",
      cliAutostart: false,
      dataDir: "/tmp/my hive",
    });
    expect(steps).toContain('hive autostart on --data-dir "/tmp/my hive"');
    expect(steps.indexOf("hive autostart on")).toBeLessThan(steps.indexOf("hive restart"));
    expect(updateHiveBlockedText("zh", { reason: "server-newer", cliAutostart: true })).toBe(
      "这个 Hive 不比客户端旧，不用更新。",
    );
    // 开发版由开发环境管：不附 npx / hive update
    expect(updateHiveBlockedText("zh", { reason: "dev", cliAutostart: false })).not.toContain(
      "npx",
    );
  });
});

describe("backgroundNotice", () => {
  it("Windows 说托盘在右下角", () => {
    expect(backgroundNotice("zh", "win32").body).toContain("右下角托盘");
    expect(backgroundNotice("zh", "linux").body).not.toContain("右下角");
  });
});
