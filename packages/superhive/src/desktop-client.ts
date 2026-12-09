/**
 * CLI 升级 / 重启后把另一个组件拉齐（#51 的归属规则）：每个组件只有一个升级入口，升级完的那个负责提醒。
 * 这里只读本机装的桌面客户端的版本（macOS 的 Info.plist），不碰 .app——客户端由它自己的更新机制换，
 * 发现它比现在的 Server 旧就在终端里提一句「打开客户端会自动更新」。Windows / Linux 上装的位置和
 * 读版本的办法都不一样，先不读（返回 undefined，不提示）。
 */
import { readFileSync } from "node:fs";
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
