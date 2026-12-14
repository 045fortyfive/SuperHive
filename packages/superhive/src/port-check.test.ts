import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostsToCheck, nextFreePort, portInUse, portTaken } from "./port-check.js";
import { portTakenError, restartService, startService } from "./service.js";

/** 让一个「别的程序」在 host 上占一个随机高位端口 */
async function occupy(host: string): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.end("not a hive\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0 }, () => resolve());
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const opened: Array<() => Promise<void>> = [];
let dir: string | undefined;
afterEach(async () => {
  await Promise.all(opened.splice(0).map((close) => close()));
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("port checks with real sockets", () => {
  it("sees a port that another program holds only on 127.0.0.1 when Hive would listen on 0.0.0.0", async () => {
    // ssh -L 端口转发、只听本机的开发服务器。Mac 上 0.0.0.0 照样绑得上，所以健康检查走的 127.0.0.1 也要试
    const other = await occupy("127.0.0.1");
    opened.push(other.close);
    expect(hostsToCheck("0.0.0.0", "127.0.0.1")).toEqual(["0.0.0.0", "127.0.0.1"]);
    await expect(portInUse(other.port, hostsToCheck("0.0.0.0", "127.0.0.1"))).resolves.toBe(true);
  });

  it("reports a free port as free", async () => {
    const other = await occupy("127.0.0.1");
    await other.close();
    await expect(portInUse(other.port, ["0.0.0.0", "127.0.0.1"])).resolves.toBe(false);
  });

  it("leaves other listen errors (address not on this computer) to the Server", async () => {
    // 192.0.2.1 是文档专用地址，不会在本机网卡上：EADDRNOTAVAIL，不是端口被占
    await expect(portTaken(45_678, "192.0.2.1")).resolves.toBe(false);
  });
});

describe("nextFreePort", () => {
  it("skips taken ports and gives up after the given number of tries", async () => {
    const taken = new Set([8788, 8789]);
    const inUse = async (port: number) => taken.has(port);
    await expect(nextFreePort(8787, ["0.0.0.0"], { inUse })).resolves.toBe(8790);
    await expect(nextFreePort(8787, ["0.0.0.0"], { inUse, tries: 2 })).resolves.toBeUndefined();
    await expect(nextFreePort(65_535, ["0.0.0.0"], { inUse })).resolves.toBeUndefined();
  });
});

describe("portTakenError", () => {
  const base = {
    port: 8787,
    hosts: ["0.0.0.0", "127.0.0.1"],
    healthUrl: "http://127.0.0.1:8787/health",
    dataDir: "/Users/me/.superhive",
    isHive: async () => false,
  };

  it("says nothing when the port is free", async () => {
    await expect(portTakenError({ ...base, inUse: async () => false })).resolves.toBeUndefined();
  });

  it("names the port and suggests one that is free now instead of switching by itself", async () => {
    const error = await portTakenError({ ...base, inUse: async (port) => port < 8789 });
    expect(error?.message).toBe(
      "端口 8787 已经被别的程序占用了，Hive 没有启动。加 --port 8789 换个端口（8789 现在空着）；想用 8787，先关掉占着它的程序。",
    );
  });

  it("still says what to do when no nearby port is free", async () => {
    const error = await portTakenError({ ...base, inUse: async () => true });
    expect(error?.message).toContain("Hive 没有启动。加 --port 换个端口；");
  });

  it("points at the Hive that already runs on the port with other data", async () => {
    const error = await portTakenError({
      ...base,
      inUse: async (port) => port === 8787,
      isHive: async () => true,
    });
    expect(error?.message).toBe(
      "端口 8787 上已经有一个 Hive 在跑，用的不是 /Users/me/.superhive 的数据，不另起一个：打开 http://127.0.0.1:8787 就是它。要用这份数据另起一个，加 --port 8788 换个端口（8788 现在空着）。",
    );
  });

  it("tells hive restart that the running Hive was left alone", async () => {
    const error = await portTakenError({
      ...base,
      port: 9000,
      healthUrl: "http://127.0.0.1:9000/health",
      keptOn: 8787,
      inUse: async (port) => port === 9000,
    });
    expect(error?.message).toBe(
      "端口 9000 已经被别的程序占用了，没有重启，Hive 还在端口 8787 上照常运行。加 --port 9001 换个端口（9001 现在空着）；想用 9000，先关掉占着它的程序。",
    );
  });
});

describe("hive start on a taken port", () => {
  it("stops with the port message before launching a Server", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-port-"));
    const other = await occupy("127.0.0.1");
    opened.push(other.close);
    await expect(
      startService(["--port", String(other.port), "--data-dir", dir, "--no-open"]),
    ).rejects.toThrow(`端口 ${other.port} 已经被别的程序占用了，Hive 没有启动。加 --port `);
  });
});

describe("hive restart onto a taken port", () => {
  it("leaves the running Hive alone instead of stopping it first", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-port-"));
    // 「正在运行的 Hive」：一个只回 /health 的假 Server，进程用一个 sleep 代替（不会去停测试进程自己）
    const shutdowns: string[] = [];
    const hive = http.createServer((request, response) => {
      if (request.url === "/health") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ status: "ok", instanceId: "running" }));
        return;
      }
      shutdowns.push(request.url ?? "");
      response.end("{}");
    });
    await new Promise<void>((resolve) => hive.listen({ host: "127.0.0.1", port: 0 }, resolve));
    opened.push(
      () =>
        new Promise<void>((resolve) => {
          hive.closeAllConnections();
          hive.close(() => resolve());
        }),
    );
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
      stdio: "ignore",
    });
    opened.push(async () => {
      sleeper.kill();
    });
    const hivePort = (hive.address() as net.AddressInfo).port;
    writeFileSync(
      path.join(dir, "server.json"),
      JSON.stringify({
        pid: sleeper.pid,
        instanceId: "running",
        healthUrl: `http://127.0.0.1:${hivePort}/health`,
        publicUrl: `http://127.0.0.1:${hivePort}`,
        dataDir: dir,
        logPath: path.join(dir, "server.log"),
        startedAt: new Date().toISOString(),
        startOptions: { host: "0.0.0.0", port: hivePort },
        shutdownToken: "token",
      }),
    );
    const other = await occupy("127.0.0.1");
    opened.push(other.close);
    await expect(
      restartService(["--data-dir", dir, "--port", String(other.port), "--force"]),
    ).rejects.toThrow(
      `端口 ${other.port} 已经被别的程序占用了，没有重启，Hive 还在端口 ${hivePort} 上照常运行。`,
    );
    expect(shutdowns).toEqual([]);
    expect(sleeper.exitCode).toBeNull();
  });
});
