/**
 * 桌面端的「登录电脑后自动打开 SuperHive」（开机自启）。三类系统上其实都是「登录后自启」：
 * - macOS：系统的登录项（Electron 的 setLoginItemSettings，macOS 13 起是 SMAppService）。登录后打开时
 *   getLoginItemSettings().wasOpenedAtLogin 为 true。想让电脑重启后没人登录也起得来，要在系统设置里打开自动登录；
 * - Windows：注册表的 Run 项（也是 setLoginItemSettings）。装的是 Squirrel 安装包时 SuperHive.exe 在带版本号的目录里，
 *   升级后旧目录会被删，所以登记的是上一级的 Update.exe，由它拉起当前版本（--processStart），参数原样转过去；
 * - Linux：Electron 不管，写 XDG 自启动文件 ~/.config/autostart/superhive.desktop（GNOME、KDE 等桌面环境都认）。
 *   AppImage 运行时 execPath 在临时挂载目录里，要登记 $APPIMAGE。
 *
 * 登录后自动打开时带上 --opened-at-login（macOS 看 wasOpenedAtLogin）：桌面端在后台把 Hive 跑起来，不弹窗口。
 *
 * CLI 的 `hive autostart on` 也要知道桌面端开没开（一台电脑只留一个入口，见 cli-autostart.ts）。系统的登录项
 * CLI 读不到，所以桌面端每次改开关、每次启动时把状态写进数据目录的 desktop-autostart.json。
 *
 * 这里只有不碰 Electron 的部分，方便单测；调 Electron 的在 main.ts。
 */
import path from "node:path";

export const OPENED_AT_LOGIN_ARG = "--opened-at-login";

/** 桌面端写给 CLI 看的状态文件（在数据目录里，同 packages/superhive/src/desktop-client.ts 读的位置） */
export const DESKTOP_AUTOSTART_FILE = "desktop-autostart.json";

export type LoginItemUnsupported =
  /** 开发时跑的 Electron（没打包）：登记了也是登记 Electron 本身 */
  | "dev"
  /** 指定了别的数据目录（测试、并排跑第二份）：不能抢正式那份的登录项 */
  | "isolated";

export type LoginItemBackend =
  | { kind: "unsupported"; reason: LoginItemUnsupported }
  /** macOS / Windows：交给 Electron。path / args 只在 Windows 用，查询时要传同样的 */
  | { kind: "electron"; path?: string; args?: string[] }
  /** Linux：写 XDG 自启动文件 */
  | { kind: "xdg"; file: string; content: string };

export function loginItemBackend(input: {
  platform: NodeJS.Platform;
  packaged: boolean;
  /** 设了 SUPERHIVE_DESKTOP_DATA_DIR */
  isolated: boolean;
  execPath: string;
  home: string;
  /** $XDG_CONFIG_HOME */
  xdgConfigHome?: string | undefined;
  /** $APPIMAGE：AppImage 运行时它的真实路径 */
  appImage?: string | undefined;
  /** Windows：execPath 上一级有没有 Update.exe（Squirrel 安装的） */
  squirrel?: boolean;
}): LoginItemBackend {
  if (!input.packaged) return { kind: "unsupported", reason: "dev" };
  if (input.isolated) return { kind: "unsupported", reason: "isolated" };
  if (input.platform === "darwin") return { kind: "electron" };
  if (input.platform === "win32") {
    if (!input.squirrel) return { kind: "electron", args: [OPENED_AT_LOGIN_ARG] };
    const exe = path.win32.basename(input.execPath);
    // Electron 把 args 用空格拼进注册表的命令行，不加引号：自己加上（同 Electron 文档里 Squirrel 的写法）
    return {
      kind: "electron",
      path: path.win32.resolve(path.win32.dirname(input.execPath), "..", "Update.exe"),
      args: ["--processStart", `"${exe}"`, "--process-start-args", `"${OPENED_AT_LOGIN_ARG}"`],
    };
  }
  const configHome = input.xdgConfigHome?.trim() || path.join(input.home, ".config");
  const exec = input.appImage?.trim() || input.execPath;
  return {
    kind: "xdg",
    file: path.join(configHome, "autostart", "superhive.desktop"),
    content: xdgAutostartEntry(exec),
  };
}

/**
 * Exec 里的一个参数（Desktop Entry 规范）：带空白、引号这类保留字符的加双引号，里面的 " ` $ \ 前面加反斜杠；
 * % 是字段代码，要写成 %%
 */
export function desktopEntryArg(value: string): string {
  const escaped = value.replace(/%/g, "%%");
  if (/^[\w@%+=:,./-]+$/.test(escaped)) return escaped;
  return `"${escaped.replace(/(["`$\\])/g, "\\$1")}"`;
}

export function xdgAutostartEntry(exec: string): string {
  return `[Desktop Entry]
Type=Application
Name=SuperHive
Comment=Run the local Hive in the background after you log in (turn off in SuperHive Settings)
Exec=${desktopEntryArg(exec)} ${OPENED_AT_LOGIN_ARG}
Terminal=false
X-GNOME-Autostart-enabled=true
`;
}

/** 这次是不是登录后自动打开的：macOS 看系统给的 wasOpenedAtLogin，Windows / Linux 看登记时带的参数 */
export function openedAtLogin(input: {
  platform: NodeJS.Platform;
  argv: readonly string[];
  wasOpenedAtLogin?: boolean | undefined;
}): boolean {
  if (input.platform === "darwin") return input.wasOpenedAtLogin === true;
  return input.argv.includes(OPENED_AT_LOGIN_ARG);
}

/** 写给 CLI 看的状态（desktop-autostart.json） */
export type DesktopAutostartRecord = {
  enabled: boolean;
  /** 写的时间（ISO） */
  updatedAt: string;
  /** 登记的程序（.app、exe 或 AppImage），给人看的 */
  app?: string;
};

export function desktopAutostartRecord(
  enabled: boolean,
  app: string | undefined,
  now: Date,
): DesktopAutostartRecord {
  return { enabled, updatedAt: now.toISOString(), ...(app ? { app } : {}) };
}

/** 登记的是哪个程序（给人看）：Mac 写到 .app 那一层 */
export function loginItemApp(input: {
  platform: NodeJS.Platform;
  execPath: string;
  appImage?: string | undefined;
}): string {
  if (input.platform === "darwin") {
    const match = /^(.*?\.app)(?:\/|$)/.exec(input.execPath);
    return match?.[1] ?? input.execPath;
  }
  if (input.platform === "win32") return input.execPath;
  return input.appImage?.trim() || input.execPath;
}

export type HandOverOutcome =
  | { ok: true }
  /** desktop：桌面端的没登记上，终端那个没动；cli：桌面端的开了，终端那个没关掉（两个都开着） */
  | { ok: false; failed: "desktop" | "cli"; error: unknown };

/**
 * 把「登录后拉起 Hive」从终端的 hive autostart 换到桌面端：先登记桌面端的（enableDesktop 要回头查过确实登记上了，
 * 没成就抛错），成了再关终端那个。顺序反过来的话，登记没成时两边都没开，电脑重启后 Hive 起不来，人还以为开着
 */
export function handOverLoginItem(deps: {
  enableDesktop: () => void;
  /** 终端的 hive autostart 开着，要关掉 */
  cliOn: boolean;
  disableCli: () => void;
}): HandOverOutcome {
  try {
    deps.enableDesktop();
  } catch (error) {
    return { ok: false, failed: "desktop", error };
  }
  if (!deps.cliOn) return { ok: true };
  try {
    deps.disableCli();
  } catch (error) {
    return { ok: false, failed: "cli", error };
  }
  return { ok: true };
}
