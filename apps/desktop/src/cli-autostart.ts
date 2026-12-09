/**
 * 终端里 `hive autostart on` 开的开机自启：登录后由系统拉起 CLI 的 Hive Server（写的文件见
 * packages/superhive/src/autostart.ts 的 autostartPlan，两边的路径要一致）。
 *
 * 一台电脑只留一个「登录后拉起 Hive」的入口：桌面端的「登录后自动打开」和它同时开着时，登录后谁先起来就用谁的
 * Server，桌面端可能又连回 CLI 起的旧版，版本偏差就回来了。所以桌面端打开自己的自启、接管 CLI 起的 Server 时，
 * 要先知道它开没开，经人同意后把它关掉（同 `hive autostart off`）。
 *
 * 文件按当前系统用户算（不带 --data-dir）：
 * - macOS：~/Library/LaunchAgents/dev.superhive.server.plist（launchd 登录时加载）
 * - Windows：启动文件夹里的 SuperHive.vbs（更老的版本写的是 SuperHive.cmd，也算开着）
 * - Linux：~/.config/systemd/user/superhive.service（systemctl --user enable 过）
 */
import path from "node:path";

export type CliAutostartInput = {
  platform: NodeJS.Platform;
  home: string;
  /** Windows 的 %APPDATA% */
  appData?: string | undefined;
};

/** 和 autostart.ts 的 LAUNCHD_LABEL 一致 */
const LAUNCHD_LABEL = "dev.superhive.server";
const SYSTEMD_UNIT = "superhive.service";

function windowsStartupDir(home: string, appData: string | undefined): string {
  return path.join(
    appData ?? path.join(home, "AppData", "Roaming"),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
  );
}

/** CLI 的自启动可能写过的文件（第一个是现在写的，后面是老版本写的） */
export function cliAutostartFiles(input: CliAutostartInput): string[] {
  if (input.platform === "darwin")
    return [path.join(input.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)];
  if (input.platform === "win32") {
    const startup = windowsStartupDir(input.home, input.appData);
    return [path.join(startup, "SuperHive.vbs"), path.join(startup, "SuperHive.cmd")];
  }
  return [path.join(input.home, ".config", "systemd", "user", SYSTEMD_UNIT)];
}

/** 开着的那几个文件；空数组就是没开 */
export function cliAutostartInstalled(
  input: CliAutostartInput,
  exists: (file: string) => boolean,
): string[] {
  return cliAutostartFiles(input).filter((file) => exists(file));
}

export type CliAutostartDeps = {
  exists: (file: string) => boolean;
  remove: (file: string) => void;
  /** 跑一条命令；失败时抛错 */
  run: (command: string, args: string[]) => void;
};

/**
 * 关掉 CLI 的开机自启（同 `hive autostart off`）。Linux 先 systemctl --user disable（没装 systemd、
 * 用户会话没起来时会失败：照样删文件，连 default.target.wants 里的链接一起删，登录时就不会再拉起）。
 * 不停正在运行的那个 Server：它归接管流程管（交接退出），这里只管下次登录。返回删掉的文件
 */
export function disableCliAutostart(input: CliAutostartInput, deps: CliAutostartDeps): string[] {
  const installed = cliAutostartInstalled(input, deps.exists);
  if (!installed.length) return [];
  const systemd = input.platform !== "darwin" && input.platform !== "win32";
  if (systemd) {
    try {
      deps.run("systemctl", ["--user", "disable", SYSTEMD_UNIT]);
    } catch {
      // 下面直接删链接和文件
    }
    const wants = path.join(
      input.home,
      ".config",
      "systemd",
      "user",
      "default.target.wants",
      SYSTEMD_UNIT,
    );
    if (deps.exists(wants)) deps.remove(wants);
  }
  for (const file of installed) deps.remove(file);
  if (systemd) {
    try {
      deps.run("systemctl", ["--user", "daemon-reload"]);
    } catch {
      // 文件已经删了，下次登录不会再拉起
    }
  }
  return installed;
}

/**
 * Linux：这个 Server 是不是 hive autostart 的 systemd 服务拉起的，而且服务没写 KillMode=process（老版本写的）。
 * 是的话它交接退出时 systemd 看到主进程退了，会把它拉起的本机 Agent 一起结束：接管不能说「Agent 不下线」。
 * 看 /proc/<pid>/cgroup 在不在 superhive.service 里；服务文件读不到（已经删了、没权限）也按会结束算
 */
export function systemdStopsAgents(
  input: CliAutostartInput & { pid: number },
  read: (file: string) => string | undefined,
): boolean {
  if (input.platform !== "linux") return false;
  const cgroup = read(`/proc/${input.pid}/cgroup`);
  if (!cgroup || !/\/superhive\.service(?:\/|\s*$)/m.test(cgroup)) return false;
  const unit = read(cliAutostartFiles(input)[0]!);
  return !unit || !/^\s*KillMode\s*=\s*process\s*$/m.test(unit);
}
