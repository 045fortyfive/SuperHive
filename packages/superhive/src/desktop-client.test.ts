import { describe, expect, it } from "vitest";
import {
  desktopAutostart,
  desktopAutostartNotice,
  desktopClientNotice,
  installedDesktopVersion,
  plistVersion,
} from "./desktop-client.js";

const plist = (version: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>dev.superhive.desktop</string>
\t<key>CFBundleShortVersionString</key>
\t<string>${version}</string>
\t<key>CFBundleVersion</key>
\t<string>${version}</string>
</dict>
</plist>`;

describe("installedDesktopVersion", () => {
  it("读 /Applications 或 ~/Applications 里的 SuperHive.app 的 Info.plist", () => {
    const files: Record<string, string> = {
      "/Users/rd/Applications/SuperHive.app/Contents/Info.plist": plist("0.9.2"),
    };
    expect(
      installedDesktopVersion({
        platform: "darwin",
        home: "/Users/rd",
        readFile: (file) => files[file]!,
      }),
    ).toBe("0.9.2");
    expect(plistVersion(plist("1.2.3"))).toBe("1.2.3");
    expect(plistVersion("<plist></plist>")).toBeUndefined();
  });

  it("没装、读不到、不是 macOS：不猜", () => {
    expect(
      installedDesktopVersion({
        platform: "darwin",
        home: "/Users/rd",
        readFile: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBeUndefined();
    expect(
      installedDesktopVersion({
        platform: "win32",
        home: "C:\\Users\\rd",
        readFile: () => plist("0.9.2"),
      }),
    ).toBeUndefined();
    expect(
      installedDesktopVersion({
        platform: "linux",
        home: "/home/rd",
        readFile: () => plist("0.9.2"),
      }),
    ).toBeUndefined();
  });
});

describe("desktopClientNotice", () => {
  it("客户端比 Server 旧才提，说打开客户端会自动更新；一样、更新、没装都不提", () => {
    const notice = desktopClientNotice("0.9.2", "0.9.1");
    expect(notice).toContain("0.9.1");
    expect(notice).toContain("0.9.2");
    expect(notice).toContain("打开客户端");
    expect(desktopClientNotice("0.9.2", "0.9.2")).toBeUndefined();
    expect(desktopClientNotice("0.9.2", "0.9.3")).toBeUndefined();
    expect(desktopClientNotice("0.9.2", undefined)).toBeUndefined();
  });
});

describe("desktopAutostart", () => {
  const file = "/Users/rd/.superhive/desktop-autostart.json";
  const read = (content: string) => (target: string) => {
    if (target !== file) throw new Error("ENOENT");
    return content;
  };

  it("桌面端记着开了、登记的程序还在：开着", () => {
    const record = JSON.stringify({ enabled: true, app: "/Applications/SuperHive.app" });
    expect(
      desktopAutostart("/Users/rd/.superhive", { readFile: read(record), exists: () => true }),
    ).toEqual({ app: "/Applications/SuperHive.app" });
    expect(desktopAutostartNotice({ app: "/Applications/SuperHive.app" })).toContain(
      "桌面客户端（/Applications/SuperHive.app）也开着「登录电脑后自动打开 SuperHive」",
    );
  });

  it("关着、没写过、文件坏了、客户端已经卸掉了：当没开，不提醒", () => {
    const off = JSON.stringify({ enabled: false });
    expect(desktopAutostart("/Users/rd/.superhive", { readFile: read(off) })).toBeUndefined();
    expect(
      desktopAutostart("/Users/rd/.superhive", {
        readFile: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBeUndefined();
    expect(desktopAutostart("/Users/rd/.superhive", { readFile: read("{") })).toBeUndefined();
    const gone = JSON.stringify({ enabled: true, app: "/Applications/SuperHive.app" });
    expect(
      desktopAutostart("/Users/rd/.superhive", { readFile: read(gone), exists: () => false }),
    ).toBeUndefined();
    expect(desktopAutostartNotice(undefined)).toBeUndefined();
  });
});
