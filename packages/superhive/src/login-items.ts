/**
 * 各平台的登录项（开机自启）：生成要写的文件和要执行的命令，Hive Server 的自启动（autostart.ts）
 * 和登录后把带到别人房间的 Agent 连回去（remote-join-autostart.ts）共用。只用 Node 内置模块。
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

export type AutostartPlan = {
  /** 写入的文件 */
  file: string;
  content: string;
  /** 写入后要执行的命令（Linux 要 enable 一下才会在登录时启动） */
  afterWrite: string[][];
  /** 删除前要执行的命令 */
  beforeRemove: string[][];
  /** 文件编码，默认 utf8 */
  encoding?: "utf8" | "utf16le";
  /** 旧版本写过的自启动文件：开启时换掉、关闭时一起删 */
  legacyFiles?: string[];
};

/** 写自启动文件：utf16le 带 BOM（Windows Script Host 靠它识别编码） */
export function autostartFileContent(plan: AutostartPlan): string | Buffer {
  return plan.encoding === "utf16le"
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(plan.content, "utf16le")])
    : plan.content;
}

export function xml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** systemd 的 ExecStart 参数：带空白或引号的加双引号 */
export function systemdQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `"${value.replace(/(["\\])/g, "\\$1")}"`;
}

/** Windows 当前用户的启动文件夹 */
export function windowsStartupDir(home: string, appData: string | undefined): string {
  return path.join(
    appData ?? path.join(home, "AppData", "Roaming"),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
  );
}

/**
 * 放进启动文件夹的 VBScript：以隐藏窗口（Run 的第二个参数 0）拉起命令，输出追加到日志。
 * 不直接放 .cmd：登录时会闪出一个命令行窗口
 */
export function windowsHiddenRunScript(comment: string, argv: string[], logFile: string): string {
  const command = argv.map((arg) => `"${arg.replace(/"/g, '""')}"`).join(" ");
  // cmd /s /c "…"：去掉最外层一对引号后原样执行，里面的路径引号保持不变
  const cmdLine = `cmd.exe /d /s /c "${command} >> "${logFile}" 2>&1"`;
  return `' SuperHive: ${comment}\r\nSet shell = CreateObject("WScript.Shell")\r\nshell.CurrentDirectory = shell.ExpandEnvironmentStrings("%USERPROFILE%")\r\nshell.Run "${cmdLine.replace(/"/g, '""')}", 0, False\r\n`;
}

export function runCommands(commands: string[][]): void {
  for (const [command, ...args] of commands) {
    const result = spawnSync(command!, args, { stdio: "inherit", windowsHide: true });
    if (result.status !== 0) {
      throw new Error(`${[command, ...args].join(" ")} 执行失败。`);
    }
  }
}
