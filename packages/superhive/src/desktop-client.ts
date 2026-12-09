/**
 * CLI 升级 / 重启后把另一个组件拉齐（#51 的归属规则）：每个组件只有一个升级入口，升级完的那个负责提醒。
 * 这里只读本机装的桌面客户端的版本（macOS 的 Info.plist），不碰 .app——客户端由它自己的更新机制换，
 * 发现它比现在的 Server 旧就在终端里提一句「打开客户端会自动更新」。Windows / Linux 上装的位置和
 * 读版本的办法都不一样，先不读（返回 undefined，不提示）。
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareVersions } from "./update.js";

/** Info.plist 里的版本号：CFBundleShortVersionString，和 app.getVersion() 一致 */
export function plistVersion(plist: string): string | undefined {
  const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
  return match?.[1]?.trim() || undefined;
}

export function installedDesktopVersion(
  options: {
    platform?: NodeJS.Platform;
    home?: string;
    readFile?: (file: string) => string;
  } = {},
): string | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const home = options.home ?? os.homedir();
  const read = options.readFile ?? ((file: string) => readFileSync(file, "utf8"));
  for (const app of [
    "/Applications/SuperHive.app",
    path.join(home, "Applications", "SuperHive.app"),
  ]) {
    try {
      const version = plistVersion(read(path.join(app, "Contents", "Info.plist")));
      if (version) return version;
    } catch {
      // 没装在这个位置
    }
  }
  return undefined;
}

/** 终端里提示的那句；客户端不比命令行这份 superhive 旧、没装、读不到都不提示 */
export function desktopClientNotice(
  current: string,
  installed: string | undefined,
): string | undefined {
  if (!installed || compareVersions(installed, current) >= 0) return undefined;
  return `[hive] 本机的桌面客户端 SuperHive.app 是 ${installed}，比命令行这份 superhive ${current} 旧：打开客户端，它会自动检查更新。\n`;
}

/**
 * 桌面端「登录电脑后自动打开 SuperHive」的状态：系统的登录项 CLI 读不到，桌面端改开关、每次启动时写进数据目录的
 * desktop-autostart.json（见 apps/desktop/src/login-item.ts）。一台电脑只留一个登录后拉起 Hive 的入口：
 * `hive autostart on` 时它开着就提醒一句。记的程序已经不在了（客户端卸掉了）当没开
 */
export const DESKTOP_AUTOSTART_FILE = "desktop-autostart.json";

export function desktopAutostart(
  dataDir: string,
  options: { readFile?: (file: string) => string; exists?: (file: string) => boolean } = {},
): { app?: string } | undefined {
  const read = options.readFile ?? ((file: string) => readFileSync(file, "utf8"));
  const exists = options.exists ?? existsSync;
  try {
    const record = JSON.parse(read(path.join(dataDir, DESKTOP_AUTOSTART_FILE))) as {
      enabled?: unknown;
      app?: unknown;
    };
    if (record?.enabled !== true) return undefined;
    const app = typeof record.app === "string" && record.app ? record.app : undefined;
    if (app && !exists(app)) return undefined;
    return app ? { app } : {};
  } catch {
    return undefined;
  }
}

/** hive autostart on / status 时：桌面端也开着登录后自动打开，提醒留一个就够了 */
export function desktopAutostartNotice(desktop: { app?: string } | undefined): string | undefined {
  if (!desktop) return undefined;
  return (
    `[hive] 注意：桌面客户端${desktop.app ? `（${desktop.app}）` : ""}也开着「登录电脑后自动打开 SuperHive」。` +
    "两个都开着时，登录后谁先起来就用谁的 Hive，桌面端可能连回命令行这份旧版。留一个就够了：" +
    "要用命令行这份，在客户端「设置 → 这台电脑」里关掉那个开关；要交给客户端，运行 hive autostart off。"
  );
}
