import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  disableLoginRestore,
  enableLoginRestore,
  ensureLoginRestore,
  loginRestoreNote,
  loginRestorePlan,
  loginRestoreState,
  restoreRemoteJoins,
  withLaunchEnv,
  type LoginRestoreInput,
} from "./remote-join-autostart.js";
import { RemoteJoinTracker, launchEnv } from "./remote-join-tracker.js";
import {
  readRecord,
  remoteJoinId,
  shouldRestore,
  stopRemoteJoin,
  writeRecord,
  type RemoteJoinRecord,
  type RemoteJoinStopReason,
} from "./remote-joins.js";

let home: string;
let dir: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "hive-login-restore-"));
  dir = path.join(home, ".superhive", "remote-joins");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const NODE_CLI = ["/opt/node/bin/node", "/opt/lib/node_modules/superhive/dist/cli.js"];

function record(name: string, patch: Partial<RemoteJoinRecord> = {}): RemoteJoinRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const server = patch.server ?? "https://hive.example.com";
  return {
    version: 1,
    id: remoteJoinId(server, null, name),
    server,
    roomId: null,
    name,
    runtime: "claude",
    access: "read-only",
    cwd: null,
    model: null,
    pid: null,
    background: true,
    startedAt: at,
    updatedAt: at,
    stoppedAt: at,
    stopReason: "system",
    logFile: null,
    rooms: {},
    launch: { command: "node", args: ["cli.js", "join"], cwd: "/" },
    lastError: null,
    ...patch,
  };
}

describe("shouldRestore", () => {
  const dead = { isAlive: () => false };
  it("brings back background agents that weren't stopped by a person", () => {
    expect(shouldRestore(record("a", { stopReason: "system" }), dead)).toBe(true);
    expect(shouldRestore(record("a", { stopReason: "error" }), dead)).toBe(true);
    // 断电、强制结束：进程没来得及记下停止，心跳过期了
    expect(shouldRestore(record("a", { stoppedAt: null, stopReason: null, pid: 4242 }), dead)).toBe(
      true,
    );
  });

  it("leaves alone what a person stopped, what lost its room, foreground runs and running ones", () => {
    expect(shouldRestore(record("a", { stopReason: "user" }), dead)).toBe(false);
    expect(shouldRestore(record("a", { stopReason: "gone" }), dead)).toBe(false);
    expect(shouldRestore(record("a", { background: false }), dead)).toBe(false);
    expect(shouldRestore(record("a", { launch: null }), dead)).toBe(false);
    // 旧版本记下的正常退出：分不清是不是人停的，不拉起
    const legacy: RemoteJoinRecord = record("a");
    delete legacy.stopReason;
    expect(shouldRestore(legacy, dead)).toBe(false);
    const running = record("a", {
      pid: 4242,
      stoppedAt: null,
      stopReason: null,
      updatedAt: new Date().toISOString(),
    });
    expect(shouldRestore(running, { isAlive: () => true })).toBe(false);
  });
});

describe("stop reasons", () => {
  const input = () => ({
    dir,
    server: "https://hive.example.com",
    roomId: null,
    name: "mac-claude",
    runtime: "claude",
    access: "read-only",
    cwd: null,
    model: null,
    token: "secret-token",
    background: true,
    logFile: null,
    launch: { command: "node", args: ["cli.js", "join"], cwd: "/" },
  });

  it("records why the join process exited", () => {
    const cases: [RemoteJoinStopReason | undefined, boolean, RemoteJoinStopReason][] = [
      // 关机时系统发的 SIGTERM
      ["system", false, "system"],
      // 终端里按 Ctrl+C
      ["user", false, "user"],
      // 房间归档、Agent 被移除
      ["gone", true, "gone"],
      // 什么都没记：出错退出算 error，正常退出算 system
      [undefined, true, "error"],
      [undefined, false, "system"],
    ];
    for (const [noted, failed, reason] of cases) {
      const tracker = new RemoteJoinTracker(input());
      tracker.start(() => undefined);
      expect(readRecord(dir, tracker.id)?.stopReason).toBeNull();
      if (noted) {
        tracker.noteStopReason(noted);
        // 后记的不覆盖先记的：先按了 Ctrl+C、之后又收到 SIGTERM 的，仍然算人停的
        tracker.noteStopReason(noted === "system" ? "user" : "system");
      }
      tracker.markStopped(failed);
      expect(readRecord(dir, tracker.id)?.stopReason).toBe(reason);
    }
  });

  it("a stop request counts as stopped by a person", () => {
    vi.useFakeTimers();
    try {
      const tracker = new RemoteJoinTracker(input());
      tracker.start(() => undefined);
      writeFileSync(path.join(dir, `${tracker.id}.stop`), "now");
      vi.advanceTimersByTime(1_100);
      tracker.noteStopReason("system");
      tracker.markStopped(false);
      expect(readRecord(dir, tracker.id)?.stopReason).toBe("user");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hive leave / the web page's offline button mark it stopped by a person, even when already stopped", async () => {
    const saved = record("mac-claude", { stopReason: "system" });
    writeRecord(dir, saved);
    await stopRemoteJoin(dir, saved.id, { isAlive: () => false });
    expect(readRecord(dir, saved.id)?.stopReason).toBe("user");
    expect(shouldRestore(readRecord(dir, saved.id)!, { isAlive: () => false })).toBe(false);
  });
});

describe("loginRestorePlan", () => {
  const base: LoginRestoreInput = {
    platform: "darwin",
    home: "/Users/me",
    command: NODE_CLI,
    pathEnv: "/opt/homebrew/bin:/usr/bin",
    logFile: "/Users/me/.superhive/remote-joins/restore.log",
  };

  it("runs hive agents restore at login on macOS and keeps the agents it starts", () => {
    const plan = loginRestorePlan(base);
    expect(plan.file).toBe("/Users/me/Library/LaunchAgents/dev.superhive.remote-joins.plist");
    expect(plan.content).toContain(
      [
        "<string>/opt/node/bin/node</string>",
        "<string>/opt/lib/node_modules/superhive/dist/cli.js</string>",
        "<string>agents</string>",
        "<string>restore</string>",
      ].join("\n    "),
    );
    expect(plan.content).toContain("<key>RunAtLoad</key>\n  <true/>");
    // restore 退出后 launchd 不把它拉起的 Agent 一起结束
    expect(plan.content).toContain("<key>AbandonProcessGroup</key>\n  <true/>");
    expect(plan.content).toContain("<string>/opt/homebrew/bin:/usr/bin</string>");
    expect(plan.content).not.toContain("KeepAlive");
  });

  it("keeps the started agents alive under systemd on Linux", () => {
    const plan = loginRestorePlan({ ...base, platform: "linux", home: "/home/me" });
    expect(plan.file).toBe("/home/me/.config/systemd/user/superhive-agents.service");
    expect(plan.content).toContain(
      "ExecStart=/opt/node/bin/node /opt/lib/node_modules/superhive/dist/cli.js agents restore",
    );
    expect(plan.content).toContain("RemainAfterExit=yes");
    expect(plan.content).toContain("KillMode=process");
    expect(plan.afterWrite).toContainEqual([
      "systemctl",
      "--user",
      "enable",
      "superhive-agents.service",
    ]);
    expect(plan.beforeRemove).toEqual([
      ["systemctl", "--user", "disable", "superhive-agents.service"],
    ]);
  });

  it("drops a hidden launcher into the Startup folder on Windows, next to the server's", () => {
    const plan = loginRestorePlan({
      ...base,
      platform: "win32",
      home: "C:\\Users\\me",
      appData: "C:\\Users\\me\\AppData\\Roaming",
      command: [
        "C:\\Users\\me\\AppData\\Local\\superhive\\app-0.8.1\\SuperHive.exe",
        "--superhive-cli",
      ],
      logFile: "C:\\Users\\me\\.superhive\\remote-joins\\restore.log",
    });
    expect(plan.file).toMatch(/Startup[\\/]SuperHive Agents\.vbs$/);
    expect(plan.content).toContain(
      'shell.Run "cmd.exe /d /s /c """"C:\\Users\\me\\AppData\\Local\\superhive\\app-0.8.1\\SuperHive.exe"" ""--superhive-cli"" ""agents"" ""restore"" >> ""',
    );
    expect(plan.content).toMatch(/2>&1""", 0, False\r\n$/);
    expect(plan.encoding).toBe("utf16le");
  });
});

describe("ensureLoginRestore", () => {
  const env = () => ({ platform: "linux" as const, home, pathEnv: "/usr/bin", run: vi.fn() });
  const unit = () => path.join(home, ".config", "systemd", "user", "superhive-agents.service");

  it("registers once, rewrites when the superhive path changes, and can be turned off and on", () => {
    const options = env();
    expect(ensureLoginRestore(dir, NODE_CLI, options)).toEqual({
      status: "registered",
      file: unit(),
    });
    expect(options.run).toHaveBeenCalledWith([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "superhive-agents.service"],
    ]);
    expect(ensureLoginRestore(dir, NODE_CLI, options).status).toBe("unchanged");
    expect(options.run).toHaveBeenCalledTimes(1);
    // 升级后路径变了：跟着重写
    const upgraded = ["/opt/node/bin/node", "/opt/lib/node_modules/superhive-next/dist/cli.js"];
    expect(ensureLoginRestore(dir, upgraded, options).status).toBe("registered");
    expect(readFileSync(unit(), "utf8")).toContain("superhive-next");
    expect(loginRestoreNote(dir, upgraded, options)).toContain("hive agents autostart off");

    expect(disableLoginRestore(dir, upgraded, options).removed).toBe(unit());
    expect(existsSync(unit())).toBe(false);
    expect(options.run).toHaveBeenLastCalledWith([
      ["systemctl", "--user", "disable", "superhive-agents.service"],
    ]);
    // 关掉以后，后台再启动也不再登记，终端里也不提
    expect(ensureLoginRestore(dir, upgraded, options)).toEqual({ status: "off" });
    expect(existsSync(unit())).toBe(false);
    expect(loginRestoreNote(dir, upgraded, options)).toBeUndefined();
    expect(loginRestoreState(dir, upgraded, options)).toMatchObject({
      off: true,
      installed: false,
    });

    expect(enableLoginRestore(dir, upgraded, options).status).toBe("registered");
    expect(loginRestoreState(dir, upgraded, options)).toMatchObject({
      off: false,
      installed: true,
    });
  });

  it("writes the Windows launcher as UTF-16 with a BOM", () => {
    const appData = path.join(home, "AppData", "Roaming");
    const result = ensureLoginRestore(dir, NODE_CLI, {
      platform: "win32",
      home,
      appData,
      pathEnv: "C:\\node",
      run: vi.fn(),
    });
    expect(result.status).toBe("registered");
    const file = (result as { file: string }).file;
    expect(file).toBe(
      path.join(
        appData,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Startup",
        "SuperHive Agents.vbs",
      ),
    );
    const bytes = readFileSync(file);
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    expect(bytes.subarray(2).toString("utf16le")).toContain('""agents"" ""restore""');
  });

  it("doesn't touch login items for other list directories (tests, scratch setups) or source checkouts", () => {
    const options = env();
    expect(ensureLoginRestore(path.join(home, "elsewhere"), NODE_CLI, options).status).toBe(
      "skipped",
    );
    const source = ["/usr/bin/node", "--import", "tsx", "/repo/packages/superhive/src/cli.ts"];
    expect(ensureLoginRestore(dir, source, options).status).toBe("skipped");
    expect(loginRestoreNote(dir, source, options)).toBeUndefined();
    expect(existsSync(unit())).toBe(false);
    // 默认目录登记过的登录项，别的目录关不掉、也不算它的
    ensureLoginRestore(dir, NODE_CLI, options);
    const elsewhere = path.join(home, "elsewhere");
    expect(loginRestoreState(elsewhere, NODE_CLI, options).installed).toBe(false);
    expect(disableLoginRestore(elsewhere, NODE_CLI, options).removed).toBeUndefined();
    expect(existsSync(unit())).toBe(true);
    expect(options.run).toHaveBeenCalledTimes(1);
  });

  it("warns when the CLI lives in the npx cache", () => {
    const options = env();
    const npx = [
      "/usr/bin/node",
      path.join(home, ".npm", "_npx", "abc", "node_modules", "superhive", "dist", "cli.js"),
    ];
    ensureLoginRestore(dir, npx, options);
    expect(loginRestoreNote(dir, npx, options)).toContain("npx 临时缓存");
  });
});

describe("restoreRemoteJoins", () => {
  const quiet = () => undefined;
  const bootTime = Date.now() - 600_000;

  it("waits until the server is reachable, then restarts what should come back with its own PATH and proxy", async () => {
    const back = record("back", {
      launch: {
        command: "node",
        args: ["cli.js", "join"],
        cwd: "/",
        env: { PATH: "/opt/claude/bin", HTTPS_PROXY: "http://127.0.0.1:7890" },
      },
    });
    writeRecord(dir, back);
    writeRecord(dir, record("left", { stopReason: "user" }));
    writeRecord(dir, record("terminal", { background: false }));
    let checks = 0;
    const slept: number[] = [];
    const restart = vi.fn<(dir: string, id: string, env: NodeJS.ProcessEnv) => Promise<number>>(
      async () => 777,
    );
    const result = await restoreRemoteJoins({
      dir,
      log: quiet,
      bootTime,
      isAlive: () => false,
      reachable: async () => ++checks >= 3,
      sleep: async (ms) => {
        slept.push(ms);
      },
      restart,
      waitOnline: async () => "online",
    });
    expect(result).toEqual({ restored: ["back"], failed: [] });
    expect(slept).toEqual([2_000, 4_000]);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart.mock.calls[0]![1]).toBe(back.id);
    expect(restart.mock.calls[0]![2]).toMatchObject({
      PATH: "/opt/claude/bin",
      HTTPS_PROXY: "http://127.0.0.1:7890",
    });
    // 跑完把锁放掉，下次登录还能跑
    expect(existsSync(path.join(dir, "restore.lock"))).toBe(false);
  });

  it("gives up on a server that never comes back and reports the agents that exited at once", async () => {
    writeRecord(dir, record("offline-server", { server: "https://gone.example.com" }));
    writeRecord(dir, record("crashes"));
    let clock = 0;
    const result = await restoreRemoteJoins({
      dir,
      log: quiet,
      bootTime: -1,
      isAlive: () => false,
      waitMs: 60_000,
      now: () => clock,
      reachable: async (server) => server === "https://hive.example.com",
      sleep: async (ms) => {
        clock += ms;
      },
      restart: async () => 888,
      waitOnline: async () => "exited",
    });
    expect(result.restored).toEqual([]);
    expect(result.failed.map((item) => item.name).sort()).toEqual(["crashes", "offline-server"]);
    expect(result.failed.find((item) => item.name === "offline-server")?.error).toContain(
      "gone.example.com",
    );
  });

  it("doesn't start a second copy of one that may still be running after sleep, or while another restore runs", async () => {
    // 这次开机后还有心跳、进程也在：只是睡眠后心跳过期了
    writeRecord(
      dir,
      record("asleep", {
        pid: 4242,
        stoppedAt: null,
        stopReason: null,
        updatedAt: new Date(Date.now() - 120_000).toISOString(),
      }),
    );
    const restart = vi.fn(async () => 1);
    const result = await restoreRemoteJoins({
      dir,
      log: quiet,
      bootTime,
      isAlive: (pid) => pid === 4242,
      reachable: async () => true,
      restart,
    });
    expect(result).toEqual({ restored: [], failed: [] });
    expect(restart).not.toHaveBeenCalled();

    writeRecord(dir, record("back"));
    writeFileSync(path.join(dir, "restore.lock"), "4343");
    const busy = await restoreRemoteJoins({
      dir,
      log: quiet,
      bootTime,
      isAlive: (pid) => pid === 4343,
      reachable: async () => true,
      restart,
    });
    expect(busy.busy).toBe(true);
    expect(restart).not.toHaveBeenCalled();
    // 留下锁的进程已经不在了：照常跑
    const stale = await restoreRemoteJoins({
      dir,
      log: quiet,
      bootTime,
      isAlive: () => false,
      reachable: async () => true,
      restart,
      waitOnline: async () => "online",
    });
    // 进程也不在了：睡眠前那个也一起拉起
    expect(stale.restored.sort()).toEqual(["asleep", "back"]);
  });

  it("brings one back whose heartbeat is under a minute old but from before this boot", async () => {
    // Windows 快速启动：关机到登录不到一分钟，心跳还没过期；旧进程号已经被别的程序占用。
    // 只看「心跳没过期、进程号还在」会当成它还在运行，这次就不拉起了
    writeRecord(
      dir,
      record("fast-boot", {
        pid: 4242,
        stoppedAt: null,
        stopReason: null,
        updatedAt: new Date(Date.now() - 20_000).toISOString(),
      }),
    );
    const restart = vi.fn(async () => 1);
    const result = await restoreRemoteJoins({
      dir,
      log: quiet,
      // 10 秒前才开的机：那条心跳是关机前写的
      bootTime: Date.now() - 10_000,
      isAlive: (pid) => pid === 4242,
      reachable: async () => true,
      restart,
      waitOnline: async () => "online",
    });
    expect(result.restored).toEqual(["fast-boot"]);
    expect(restart).toHaveBeenCalledTimes(1);
  });
});

describe("launch environment", () => {
  it("keeps only PATH and proxy settings", () => {
    expect(
      launchEnv({
        PATH: "/bin",
        https_proxy: "http://p:1",
        NO_PROXY: "localhost",
        HIVE_AGENT_TOKEN: "secret",
        HOME: "/Users/me",
        ALL_PROXY: "",
      }),
    ).toEqual({ PATH: "/bin", https_proxy: "http://p:1", NO_PROXY: "localhost" });
  });

  it("lays the recorded values over the current environment, case-insensitively on Windows", () => {
    expect(withLaunchEnv({ Path: "C:\\old", HOME: "x" }, { PATH: "C:\\new" }, "win32")).toEqual({
      PATH: "C:\\new",
      HOME: "x",
    });
    expect(withLaunchEnv({ PATH: "/old", path: "keep" }, { PATH: "/new" }, "linux")).toEqual({
      PATH: "/new",
      path: "keep",
    });
    expect(withLaunchEnv({ PATH: "/old" }, undefined, "darwin")).toEqual({ PATH: "/old" });
  });
});
