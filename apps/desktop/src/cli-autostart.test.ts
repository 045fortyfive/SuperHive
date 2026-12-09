import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  cliAutostartFiles,
  cliAutostartInstalled,
  disableCliAutostart,
  systemdStopsAgents,
} from "./cli-autostart.js";

describe("cliAutostartFiles", () => {
  it("和 hive autostart on 写的位置一致（packages/superhive/src/autostart.ts）", () => {
    expect(cliAutostartFiles({ platform: "darwin", home: "/Users/rd" })).toEqual([
      "/Users/rd/Library/LaunchAgents/dev.superhive.server.plist",
    ]);
    expect(cliAutostartFiles({ platform: "linux", home: "/home/rd" })).toEqual([
      "/home/rd/.config/systemd/user/superhive.service",
    ]);
    const startup = path.join(
      "C:\\Users\\rd\\AppData\\Roaming",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
    );
    // 老版本写的 SuperHive.cmd 也算开着
    expect(
      cliAutostartFiles({
        platform: "win32",
        home: "C:\\Users\\rd",
        appData: "C:\\Users\\rd\\AppData\\Roaming",
      }),
    ).toEqual([path.join(startup, "SuperHive.vbs"), path.join(startup, "SuperHive.cmd")]);
  });

  it("只列出真的在的", () => {
    const files = new Set(["/Users/rd/Library/LaunchAgents/dev.superhive.server.plist"]);
    expect(
      cliAutostartInstalled({ platform: "darwin", home: "/Users/rd" }, (file) => files.has(file)),
    ).toEqual([...files]);
    expect(cliAutostartInstalled({ platform: "darwin", home: "/Users/rd" }, () => false)).toEqual(
      [],
    );
  });
});

describe("disableCliAutostart", () => {
  it("macOS：删掉 LaunchAgent（下次登录不再拉起；正在跑的那个不动）", () => {
    const files = new Set(["/Users/rd/Library/LaunchAgents/dev.superhive.server.plist"]);
    const run = vi.fn();
    const removed = disableCliAutostart(
      { platform: "darwin", home: "/Users/rd" },
      { exists: (file) => files.has(file), remove: (file) => files.delete(file), run },
    );
    expect(removed).toEqual(["/Users/rd/Library/LaunchAgents/dev.superhive.server.plist"]);
    expect(files.size).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });

  it("Linux：systemctl --user disable 失败（没有用户会话）也把链接和文件删掉", () => {
    const unit = "/home/rd/.config/systemd/user/superhive.service";
    const wants = "/home/rd/.config/systemd/user/default.target.wants/superhive.service";
    const files = new Set([unit, wants]);
    const run = vi.fn((command: string, args: string[]) => {
      if (args.includes("disable")) throw new Error(`${command} failed`);
    });
    const removed = disableCliAutostart(
      { platform: "linux", home: "/home/rd" },
      { exists: (file) => files.has(file), remove: (file) => files.delete(file), run },
    );
    expect(removed).toEqual([unit]);
    expect(files.size).toBe(0);
    expect(run.mock.calls).toEqual([
      ["systemctl", ["--user", "disable", "superhive.service"]],
      ["systemctl", ["--user", "daemon-reload"]],
    ]);
  });

  it("没开着：什么都不做", () => {
    const run = vi.fn();
    const remove = vi.fn();
    expect(
      disableCliAutostart(
        { platform: "linux", home: "/home/rd" },
        {
          exists: () => false,
          remove,
          run,
        },
      ),
    ).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("systemdStopsAgents", () => {
  const unit = "/home/rd/.config/systemd/user/superhive.service";
  const cgroupV2 = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/superhive.service\n";
  const files = (entries: Record<string, string>) => (file: string) => entries[file];
  const input = { platform: "linux" as const, home: "/home/rd", pid: 42 };

  it("Linux 上 hive autostart 的 systemd 服务拉起的、服务没写 KillMode=process：交接退出时 Agent 会被一起结束", () => {
    const old = "[Service]\nType=simple\nExecStart=/usr/bin/node cli.js start\n";
    expect(systemdStopsAgents(input, files({ "/proc/42/cgroup": cgroupV2, [unit]: old }))).toBe(
      true,
    );
    // cgroup v1 的写法
    expect(
      systemdStopsAgents(
        input,
        files({
          "/proc/42/cgroup":
            "12:pids:/user.slice\n1:name=systemd:/user.slice/user@1000.service/superhive.service\n",
          [unit]: old,
        }),
      ),
    ).toBe(true);
    // 服务文件读不到：按会结束算
    expect(systemdStopsAgents(input, files({ "/proc/42/cgroup": cgroupV2 }))).toBe(true);
  });

  it("写了 KillMode=process、不是 systemd 拉起的、不是 Linux：不会", () => {
    expect(
      systemdStopsAgents(
        input,
        files({ "/proc/42/cgroup": cgroupV2, [unit]: "[Service]\nKillMode=process\n" }),
      ),
    ).toBe(false);
    // 终端里 hive start 起的
    expect(
      systemdStopsAgents(
        input,
        files({
          "/proc/42/cgroup": "0::/user.slice/user-1000.slice/session-2.scope\n",
          [unit]: "",
        }),
      ),
    ).toBe(false);
    // 别的服务（remote-join 的 superhive-joins.service 之类）
    expect(
      systemdStopsAgents(
        input,
        files({ "/proc/42/cgroup": "0::/user.slice/app.slice/superhive-joins.service\n" }),
      ),
    ).toBe(false);
    expect(systemdStopsAgents({ ...input, platform: "darwin" }, () => cgroupV2)).toBe(false);
  });
});
