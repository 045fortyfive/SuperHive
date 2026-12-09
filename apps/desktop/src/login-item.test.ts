import { describe, expect, it } from "vitest";
import {
  desktopAutostartRecord,
  desktopEntryArg,
  loginItemApp,
  loginItemBackend,
  OPENED_AT_LOGIN_ARG,
  openedAtLogin,
  xdgAutostartEntry,
} from "./login-item.js";

const base = {
  packaged: true,
  isolated: false,
  home: "/home/rd",
};

describe("loginItemBackend", () => {
  it("开发版、测试实例不登记（不能抢正式那份的登录项）", () => {
    expect(
      loginItemBackend({ ...base, platform: "darwin", packaged: false, execPath: "/x" }),
    ).toEqual({ kind: "unsupported", reason: "dev" });
    expect(
      loginItemBackend({ ...base, platform: "darwin", isolated: true, execPath: "/x" }),
    ).toEqual({ kind: "unsupported", reason: "isolated" });
  });

  it("macOS 交给系统登录项", () => {
    expect(
      loginItemBackend({
        ...base,
        platform: "darwin",
        execPath: "/Applications/SuperHive.app/Contents/MacOS/SuperHive",
      }),
    ).toEqual({ kind: "electron" });
  });

  it("Windows（Squirrel 安装）登记 Update.exe：升级后带版本号的目录会被删", () => {
    expect(
      loginItemBackend({
        ...base,
        platform: "win32",
        execPath: "C:\\Users\\rd\\AppData\\Local\\SuperHive\\app-0.9.2\\SuperHive.exe",
        squirrel: true,
      }),
    ).toEqual({
      kind: "electron",
      path: "C:\\Users\\rd\\AppData\\Local\\SuperHive\\Update.exe",
      args: [
        "--processStart",
        '"SuperHive.exe"',
        "--process-start-args",
        `"${OPENED_AT_LOGIN_ARG}"`,
      ],
    });
    // 不是 Squirrel 装的（解压版）：登记 exe 本身
    expect(
      loginItemBackend({
        ...base,
        platform: "win32",
        execPath: "D:\\SuperHive\\SuperHive.exe",
        squirrel: false,
      }),
    ).toEqual({ kind: "electron", args: [OPENED_AT_LOGIN_ARG] });
  });

  it("Linux 写 XDG 自启动文件；AppImage 登记 $APPIMAGE，不是临时挂载目录里的", () => {
    expect(
      loginItemBackend({
        ...base,
        platform: "linux",
        execPath: "/tmp/.mount_SuperHxyz/superhive",
        appImage: "/home/rd/Apps/SuperHive.AppImage",
      }),
    ).toEqual({
      kind: "xdg",
      file: "/home/rd/.config/autostart/superhive.desktop",
      content: xdgAutostartEntry("/home/rd/Apps/SuperHive.AppImage"),
    });
    expect(
      loginItemBackend({
        ...base,
        platform: "linux",
        execPath: "/usr/lib/superhive/superhive",
        xdgConfigHome: "/home/rd/.cfg",
      }),
    ).toMatchObject({ kind: "xdg", file: "/home/rd/.cfg/autostart/superhive.desktop" });
  });
});

describe("xdgAutostartEntry", () => {
  it("带上登录后打开的参数，路径里的空格、% 按 Desktop Entry 规范转义", () => {
    const entry = xdgAutostartEntry("/opt/Super Hive/superhive");
    expect(entry).toContain(`Exec="/opt/Super Hive/superhive" ${OPENED_AT_LOGIN_ARG}\n`);
    expect(entry).toContain("Type=Application\n");
    expect(desktopEntryArg("/opt/50%/hive")).toBe("/opt/50%%/hive");
    expect(desktopEntryArg('/opt/a"b$c')).toBe('"/opt/a\\"b\\$c"');
  });
});

describe("openedAtLogin", () => {
  it("macOS 看系统给的 wasOpenedAtLogin，Windows / Linux 看登记时带的参数", () => {
    expect(openedAtLogin({ platform: "darwin", argv: [], wasOpenedAtLogin: true })).toBe(true);
    expect(openedAtLogin({ platform: "darwin", argv: [OPENED_AT_LOGIN_ARG] })).toBe(false);
    expect(openedAtLogin({ platform: "win32", argv: ["SuperHive.exe", OPENED_AT_LOGIN_ARG] })).toBe(
      true,
    );
    expect(openedAtLogin({ platform: "linux", argv: ["superhive"] })).toBe(false);
  });
});

describe("desktopAutostartRecord / loginItemApp", () => {
  it("写给 CLI 看的状态带上登记的程序；Mac 写到 .app 那一层", () => {
    const now = new Date("2026-12-09T10:00:00.000Z");
    expect(desktopAutostartRecord(true, "/Applications/SuperHive.app", now)).toEqual({
      enabled: true,
      updatedAt: "2026-12-09T10:00:00.000Z",
      app: "/Applications/SuperHive.app",
    });
    expect(
      loginItemApp({
        platform: "darwin",
        execPath: "/Applications/SuperHive.app/Contents/MacOS/SuperHive",
      }),
    ).toBe("/Applications/SuperHive.app");
    expect(
      loginItemApp({
        platform: "linux",
        execPath: "/tmp/.mount_x/superhive",
        appImage: "/home/rd/SuperHive.AppImage",
      }),
    ).toBe("/home/rd/SuperHive.AppImage");
  });
});
