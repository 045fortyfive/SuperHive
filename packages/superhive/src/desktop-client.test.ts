import { describe, expect, it } from "vitest";
import { desktopClientNotice, installedDesktopVersion, plistVersion } from "./desktop-client.js";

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
