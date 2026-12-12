import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { adoptProcess } from "./dev-process.mjs";
import {
  DESKTOP_PORT,
  DevError,
  DevSupervisor,
  SOURCE_ROOTS,
  describeDataDir,
  devDataDir,
  findOrphanServer,
  isWatchedFile,
  publicError,
  readGeneration,
  serverRestartDelay,
  startProcess,
  waitForHealth,
  watchWorkspace,
  writeStatus,
} from "./dev-supervisor.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function until(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail("condition did not become true");
    await delay(5);
  }
}

function fakeServer(ready = async () => {}) {
  const exit = deferred();
  return {
    stopped: false,
    exited: exit.promise,
    crash: exit.resolve,
    ready,
    async stop() {
      this.stopped = true;
      exit.resolve({ code: 0 });
    },
  };
}

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-test-"));
  const statuses = [];
  const servers = [];
  const supervisor = new DevSupervisor({
    statusPath: path.join(root, ".superhive-dev/status.json"),
    debounceMs: 20,
    build: async () => ({}),
    startServer: async () => {
      const server = fakeServer();
      servers.push(server);
      return server;
    },
    ...overrides,
  });
  supervisor.on("status", (status) => statuses.push(status));
  t.after(async () => {
    await supervisor.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ready = (generation) =>
    until(() => statuses.some((s) => s.state === "ready" && s.generation === generation));
  return { root, supervisor, statuses, servers, ready };
}

test("source allowlist excludes Vite-only changes and generated/runtime data", () => {
  for (const file of [
    "apps/server/src/app.ts",
    "packages/protocol/src/index.ts",
    "packages/superhive/src/bridge.ts",
    "tsconfig.base.json",
    "apps/server/tsconfig.json",
    "packages\\superhive\\src\\bridge.ts",
  ])
    assert.equal(isWatchedFile(file), true, file);
  for (const file of [
    "apps/web/src/App.tsx",
    ".superhive-dev/status.json",
    "apps/server/data/hive.sqlite",
    "packages/protocol/dist/index.js",
    "packages/protocol/.superhive-dev/build/index.d.ts",
    "packages/superhive/src/node_modules/x.js",
    "apps/server/src/logs/x.json",
    "README.md",
    "packages/superhive/package.json",
  ])
    assert.equal(isWatchedFile(file), false, file);
});

test("atomic status contract persists generations across supervisor restarts", async (t) => {
  const f = fixture(t);
  const statusPath = f.supervisor.statusPath;
  assert.equal(readGeneration(statusPath), 0);
  writeStatus(statusPath, { generation: 7, state: "ready", updatedAt: "now" });
  assert.equal(readGeneration(statusPath), 7);
  assert.deepEqual(fs.readdirSync(path.dirname(statusPath)), ["status.json"]);
  const resumed = new DevSupervisor({
    statusPath,
    build: async () => ({}),
    startServer: async () => fakeServer(),
    debounceMs: 1,
  });
  t.after(() => resumed.close());
  resumed.changed(["initial-start"], { immediate: true });
  await until(() => JSON.parse(fs.readFileSync(statusPath, "utf8")).state === "ready");
  assert.equal(readGeneration(statusPath), 8);
});

test("coalesces a save burst into one build and one ready generation", async (t) => {
  let builds = 0;
  const f = fixture(t, {
    build: async () => {
      builds += 1;
      return {};
    },
  });
  f.supervisor.changed(["a.ts"]);
  f.supervisor.changed(["b.ts", "a.ts"]);
  f.supervisor.changed(["c.ts"]);
  await f.ready(1);
  assert.equal(builds, 1);
  assert.equal(f.servers.length, 1);
  assert.deepEqual(f.statuses.at(-1).changedFiles, ["a.ts", "b.ts", "c.ts"]);
});

test("edits during a build are serialized and obsolete builds are never published", async (t) => {
  const gate = deferred();
  let builds = 0;
  let publishes = 0;
  let disposals = 0;
  const f = fixture(t, {
    build: async () => {
      builds += 1;
      if (builds === 1) await gate.promise;
      return {
        publish() {
          publishes += 1;
        },
        dispose() {
          disposals += 1;
        },
      };
    },
  });
  f.supervisor.changed(["a.ts"], { immediate: true });
  await until(() => builds === 1);
  f.supervisor.changed(["b.ts"]);
  await delay(35); // Debounce expires while the build still owns the queue.
  assert.equal(builds, 1);
  gate.resolve();
  await f.ready(2);
  assert.equal(builds, 2);
  assert.equal(publishes, 1);
  assert.equal(disposals, 2);
  assert.equal(
    f.statuses.some((s) => s.generation === 1 && s.state === "ready"),
    false,
  );
});

test("ready is gated on health, including edits received during startup", async (t) => {
  const gate = deferred();
  let launches = 0;
  const f = fixture(t, {
    startServer: async () => {
      launches += 1;
      return fakeServer(launches === 1 ? () => gate.promise : async () => {});
    },
  });
  f.supervisor.changed(["a.ts"], { immediate: true });
  await until(() => launches === 1);
  assert.equal(
    f.statuses.some((s) => s.state === "ready"),
    false,
  );
  f.supervisor.changed(["b.ts"]);
  gate.resolve();
  await f.ready(2);
  assert.equal(
    f.statuses.some((s) => s.generation === 1 && s.state === "ready"),
    false,
  );
});

test("failed checks leave the previous process alive; fixes recover without manual retry", async (t) => {
  let bad = false;
  const f = fixture(t, {
    build: async () => {
      if (bad) throw new DevError("检查 server 失败；请看本机终端。");
      return {};
    },
  });
  f.supervisor.changed(["start"], { immediate: true });
  await f.ready(1);
  bad = true;
  f.supervisor.changed(["broken.ts"], { immediate: true });
  await until(() => f.statuses.at(-1).state === "failed");
  assert.equal(f.servers[0].stopped, false);
  assert.equal(f.servers.length, 1);
  bad = false;
  f.supervisor.changed(["fixed.ts"], { immediate: true });
  await f.ready(3);
  assert.equal(f.servers[0].stopped, true);
  assert.equal(f.servers.length, 2);
});

test("startup health failures stop the broken replacement and retry automatically", async (t) => {
  const failed = fakeServer(async () => {
    throw new DevError("健康检查失败");
  });
  let launches = 0;
  const context = fixture(t, {
    restartDelay: () => 5,
    startServer: async () => (++launches === 1 ? failed : fakeServer()),
  });
  context.supervisor.changed(["broken.ts"], { immediate: true });
  await until(() => failed.stopped);
  await context.ready(1);
  assert.equal(launches, 2);
  context.supervisor.changed(["fixed.ts"], { immediate: true });
  await context.ready(2);
});

test("unexpected exits reuse the published build without a source edit or new generation", async (t) => {
  let builds = 0;
  const context = fixture(t, {
    restartDelay: () => 5,
    build: async () => {
      builds += 1;
      return {};
    },
  });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  context.servers[0].crash({ code: 1 });
  await until(() => context.servers.length === 2 && context.statuses.at(-1).state === "ready");
  assert.equal(builds, 1);
  assert.equal(context.supervisor.generation, 1);
  assert.equal(
    context.statuses.some((status) => status.restartAttempt === 1),
    true,
  );
  context.supervisor.changed(["fix"], { immediate: true });
  await context.ready(2);
});

test("restart backoff grows from one second to a thirty-second cap", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 100].map(serverRestartDelay),
    [1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000],
  );
});

test("five crashes in a minute stop retries with an actionable failure; edits recover", async (t) => {
  const context = fixture(t, { restartDelay: () => 5 });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  for (let index = 0; index < 5; index += 1) {
    context.servers[index].crash({ signal: "SIGTERM" });
    if (index < 4)
      await until(
        () => context.servers.length === index + 2 && context.statuses.at(-1).state === "ready",
      );
  }
  await until(() => context.statuses.at(-1).restartStopped);
  assert.match(context.statuses.at(-1).error, /60 秒内连续失败 5 次.*信号 SIGTERM/);
  await delay(30);
  assert.equal(context.servers.length, 5);
  context.supervisor.changed(["fixed.ts"], { immediate: true });
  await context.ready(2);
  assert.equal(context.servers.length, 6);
});

test("launch exceptions also obey the crash limit instead of becoming an unhandled rejection", async (t) => {
  let launches = 0;
  const context = fixture(t, {
    restartDelay: () => 5,
    startServer: async () => {
      launches += 1;
      throw new DevError("无法拉起 Server");
    },
  });
  context.supervisor.changed(["start"], { immediate: true });
  await until(() => context.statuses.at(-1).restartStopped);
  assert.equal(launches, 5);
  assert.match(context.statuses.at(-1).error, /无法拉起 Server/);
});

test("an exit before health is counted only once and never publishes ready", async (t) => {
  const gate = deferred();
  const failed = fakeServer(() => gate.promise);
  const context = fixture(t, {
    restartDelay: () => 5,
    startServer: async () => failed,
  });
  context.supervisor.changed(["start"], { immediate: true });
  await until(() => context.supervisor.server === failed);
  failed.crash({ code: 1 });
  await until(() => context.supervisor.server === undefined);
  gate.reject(new DevError("已退出"));
  await until(() => context.statuses.at(-1).restartStopped);
  assert.equal(context.supervisor.crashes.length, 5);
  assert.equal(
    context.statuses.some((status) => status.state === "ready"),
    false,
  );
});

test("a stable interval resets the crash window and retry delay", async (t) => {
  const context = fixture(t, { restartDelay: () => 1, crashWindowMs: 30 });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  context.servers[0].crash({ code: 1 });
  await until(() => context.servers.length === 2 && context.statuses.at(-1).state === "ready");
  await delay(40);
  context.servers[1].crash({ code: 1 });
  await until(() => context.servers.length === 3 && context.statuses.at(-1).state === "ready");
  assert.equal(context.supervisor.crashes.length, 1);
  assert.equal(context.supervisor.restartAttempt, 1);
});

test("edits cancel a scheduled restart and rebuild first, with no extra launch", async (t) => {
  const context = fixture(t, { restartDelay: () => 50 });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  context.servers[0].crash({ code: 1 });
  await until(() => context.statuses.at(-1).restartAttempt === 1);
  context.supervisor.changed(["fixed.ts"], { immediate: true });
  await context.ready(2);
  await delay(65);
  assert.equal(context.servers.length, 2);
});

test("recovery retains a failed source build instead of claiming the bad generation is ready", async (t) => {
  let bad = false;
  const context = fixture(t, {
    restartDelay: () => 5,
    build: async () => {
      if (bad) throw new DevError("最新代码检查失败");
      return {};
    },
  });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  bad = true;
  context.supervisor.changed(["broken.ts"], { immediate: true });
  await until(() => context.statuses.at(-1).state === "failed");
  context.servers[0].crash({ code: 1 });
  await until(() => context.servers.length === 2 && context.statuses.at(-1).state === "failed");
  assert.equal(context.supervisor.runtimeGeneration, 1);
  assert.equal(context.statuses.at(-1).generation, 2);
  assert.equal(context.statuses.at(-1).error, "最新代码检查失败");
});

test("edits during automatic recovery wait for health before rebuilding", async (t) => {
  const gate = deferred();
  let launches = 0;
  let builds = 0;
  const context = fixture(t, {
    restartDelay: () => 5,
    build: async () => {
      builds += 1;
      return {};
    },
    startServer: async () => {
      launches += 1;
      return fakeServer(launches === 2 ? () => gate.promise : async () => {});
    },
  });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  context.supervisor.server.crash({ code: 1 });
  await until(() => launches === 2);
  context.supervisor.changed(["edited.ts"], { immediate: true });
  await delay(30);
  assert.equal(builds, 1);
  gate.resolve();
  await context.ready(2);
  assert.equal(builds, 2);
  assert.equal(launches, 3);
});

test("pause and shutdown cancel retries; only resume can restart a paused server", async (t) => {
  const context = fixture(t, { restartDelay: () => 20 });
  context.supervisor.changed(["start"], { immediate: true });
  await context.ready(1);
  context.servers[0].crash({ code: 1 });
  await until(() => context.statuses.at(-1).restartAttempt === 1);
  await context.supervisor.pause();
  await delay(30);
  assert.equal(context.servers.length, 1);
  context.supervisor.resume();
  await until(() => context.servers.length === 2);
  await context.supervisor.active;
  context.servers[1].crash({ code: 1 });
  await until(() => context.statuses.at(-1).restartAttempt === 2);
  await context.supervisor.close();
  await delay(30);
  assert.equal(context.servers.length, 2);
});

test("shutdown cancels checks and never restarts a server afterwards", async (t) => {
  let cancelled = false;
  const f = fixture(t, {
    build: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            resolve({});
          },
          { once: true },
        );
      }),
  });
  f.supervisor.changed(["start"], { immediate: true });
  await until(() => f.statuses.at(-1).state === "building");
  await f.supervisor.close();
  assert.equal(cancelled, true);
  assert.equal(f.servers.length, 0);
  f.supervisor.changed(["ignored"]);
  await delay(30);
  assert.equal(f.supervisor.generation, 1);
});

test("public error summaries never include raw exception contents", () => {
  assert.doesNotMatch(publicError(new Error("private mock credential")), /private mock credential/);
  assert.equal(publicError(new DevError("编译失败")), "编译失败");
});

test("the dev loader uses cached JavaScript while keeping original source URLs and dependencies", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-loader-"));
  const sourceDir = path.join(root, "src");
  const outputDir = path.join(root, "compiled");
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(sourceDir, "index.ts"), 'throw new Error("unvalidated source");');
  fs.writeFileSync(path.join(sourceDir, "helper.ts"), 'throw new Error("unvalidated helper");');
  fs.writeFileSync(path.join(outputDir, "helper.js"), 'export const value = "cached";');
  fs.writeFileSync(
    path.join(outputDir, "index.js"),
    'import {value} from "./helper.js"; import path from "node:path"; console.log(JSON.stringify({value,dirname:import.meta.dirname,base:path.basename(import.meta.dirname)}));',
  );
  const server = startProcess(
    process.execPath,
    [
      "--import",
      new URL("./dev-server-runtime.mjs", import.meta.url).href,
      path.join(sourceDir, "index.ts"),
    ],
    {
      cwd: root,
      env: { ...process.env, HIVE_DEV_SERVER_SOURCE: sourceDir, HIVE_DEV_SERVER_OUTPUT: outputDir },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(async () => {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let stdout = "";
  let stderr = "";
  server.child.stdout.on("data", (data) => (stdout += data));
  server.child.stderr.on("data", (data) => (stderr += data));
  assert.equal((await server.exited).code, 0, stderr);
  const result = JSON.parse(stdout);
  assert.equal(result.value, "cached");
  assert.equal(fs.realpathSync(result.dirname), fs.realpathSync(sourceDir));
  assert.equal(result.base, "src");
});

test("workspace watchers see atomic saves and ignore output/status churn", async (t) => {
  const f = fixture(t);
  for (const dir of SOURCE_ROOTS) fs.mkdirSync(path.join(f.root, dir), { recursive: true });
  const events = [];
  const stop = watchWorkspace(
    f.root,
    (files) => events.push(...files),
    (error) => {
      throw error;
    },
  );
  t.after(stop);
  fs.writeFileSync(path.join(f.root, "apps/server/src/new.tmp"), "export {};");
  fs.renameSync(
    path.join(f.root, "apps/server/src/new.tmp"),
    path.join(f.root, "apps/server/src/new.ts"),
  );
  await until(() => events.includes("apps/server/src/new.ts"));
  events.length = 0;
  // Save/rename notifications can be duplicated or contain unchanged content.
  fs.writeFileSync(path.join(f.root, "apps/server/src/new.ts"), "export {};");
  await delay(80);
  assert.deepEqual(events, []);
  fs.mkdirSync(path.join(f.root, "packages/protocol/dist"));
  fs.writeFileSync(path.join(f.root, "packages/protocol/dist/index.js"), "export {};");
  writeStatus(f.supervisor.statusPath, { generation: 0, state: "pending", updatedAt: "now" });
  await delay(80);
  assert.deepEqual(events, []);
});

test("a source directory deleted in the middle of a scan does not break the source watcher", async (t) => {
  const f = fixture(t);
  for (const dir of SOURCE_ROOTS) fs.mkdirSync(path.join(f.root, dir), { recursive: true });
  fs.mkdirSync(path.join(f.root, "apps/server/src/gone"));
  fs.writeFileSync(path.join(f.root, "apps/server/src/gone/old.ts"), "export {};");
  const original = fs.readdirSync;
  // 列出时还在、去读时已经被删（切分支、移动目录）
  fs.readdirSync = function (target, ...rest) {
    if (String(target).replaceAll("\\", "/").endsWith("/apps/server/src/gone"))
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return original.call(this, target, ...rest);
  };
  t.after(() => {
    fs.readdirSync = original;
  });
  const errors = [];
  const stop = watchWorkspace(
    f.root,
    () => {},
    (error) => errors.push(error),
  );
  t.after(stop);
  assert.deepEqual(errors, []);
});

test("health checks require the new instance rather than any listener on the port", async (t) => {
  let identity = "old";
  const listener = http.createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ status: "ok", instanceId: identity }));
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const url = `http://127.0.0.1:${listener.address().port}/health`;
  const options = { signal: new globalThis.AbortController().signal, timeoutMs: 200 };
  await assert.rejects(waitForHealth(url, "new", { finished: false }, options), /健康检查/);
  identity = "new";
  await waitForHealth(url, "new", { finished: false }, options);
});

test("managed child startup errors settle and stopping is idempotent", async () => {
  const missing = startProcess("/definitely/no/hive-test-executable", []);
  await missing.exited;
  assert.ok(missing.spawnError);
  await Promise.all([missing.stop(), missing.stop()]);
});

test(
  "managed processes that ignore TERM are killed after a bounded grace period",
  { skip: process.platform === "win32" },
  async () => {
    const child = startProcess(
      process.execPath,
      ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000); console.log('started');"],
      {
        stdio: ["ignore", "pipe", "ignore"],
        stopGraceMs: 30,
      },
    );
    await new Promise((resolve) => child.child.stdout.once("data", resolve));
    await child.stop();
    const result = await child.exited;
    assert.equal(result.signal, "SIGKILL");
  },
);

test(
  "real file-watch -> process restart -> generation health, with failure and recovery",
  { timeout: 15_000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-e2e-"));
    for (const dir of SOURCE_ROOTS) fs.mkdirSync(path.join(root, dir), { recursive: true });
    const files = {
      server: "apps/server/src/app.json",
      bridge: "packages/superhive/src/bridge.json",
      protocol: "packages/protocol/src/index.json",
    };
    for (const file of Object.values(files)) fs.writeFileSync(path.join(root, file), "0");
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    let launches = 0;
    const statuses = [];
    const supervisor = new DevSupervisor({
      statusPath: path.join(root, ".superhive-dev/status.json"),
      debounceMs: 25,
      build: async () => {
        try {
          const values = Object.fromEntries(
            Object.entries(files).map(([key, file]) => [
              key,
              JSON.parse(fs.readFileSync(path.join(root, file), "utf8")),
            ]),
          );
          return {
            publish() {
              fs.writeFileSync(path.join(root, "runtime.json"), JSON.stringify(values));
            },
          };
        } catch {
          throw new DevError("fixture 编译失败");
        }
      },
      startServer: async ({ generation }) => {
        launches += 1;
        const instanceId = `generation-${generation}`;
        const code = `const http=require('node:http'),fs=require('node:fs'); const values=JSON.parse(fs.readFileSync('runtime.json','utf8')); http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({status:'ok',instanceId:${JSON.stringify(instanceId)},...values}));}).listen(${port},'127.0.0.1');`;
        const server = startProcess(process.execPath, ["-e", code], { cwd: root, stdio: "ignore" });
        server.ready = (options) =>
          waitForHealth(`http://127.0.0.1:${port}/health`, instanceId, server, options);
        return server;
      },
    });
    supervisor.on("status", (status) => statuses.push(status));
    const stopWatching = watchWorkspace(
      root,
      (changed) => supervisor.changed(changed),
      (error) => {
        throw error;
      },
    );
    t.after(async () => {
      stopWatching();
      await supervisor.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const ready = (generation) =>
      until(() => statuses.some((s) => s.generation === generation && s.state === "ready"), 5_000);
    const state = () =>
      globalThis.fetch(`http://127.0.0.1:${port}/health`).then((response) => response.json());
    supervisor.changed(["initial"], { immediate: true });
    await ready(1);
    let generation = 1;
    for (const [key, file] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, file), "1");
      await ready(++generation);
      assert.equal((await state())[key], 1);
    }
    fs.writeFileSync(path.join(root, files.protocol), "invalid-json");
    await until(() => statuses.at(-1).state === "failed");
    assert.equal(launches, 4);
    assert.equal((await state()).instanceId, "generation-4");
    fs.writeFileSync(path.join(root, files.protocol), "2");
    await ready(6);
    assert.equal((await state()).protocol, 2);
    assert.equal(launches, 5);
  },
);

test("a code update leaves a handover marker so local Agents survive; a real stop removes it", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-handover-"));
  const handoverPath = path.join(root, ".superhive-dev/agent-handover");
  const seenAtStop = [];
  const supervisor = new DevSupervisor({
    statusPath: path.join(root, ".superhive-dev/status.json"),
    handoverPath,
    debounceMs: 20,
    build: async () => ({}),
    startServer: async () => {
      const server = fakeServer();
      const stop = server.stop.bind(server);
      server.stop = async () => {
        seenAtStop.push(fs.existsSync(handoverPath));
        await stop();
      };
      return server;
    },
  });
  const statuses = [];
  supervisor.on("status", (status) => statuses.push(status));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  supervisor.changed(["initial-start"], { immediate: true });
  await until(() => statuses.some((s) => s.state === "ready"));
  supervisor.changed(["apps/server/src/app.ts"]);
  await until(() => statuses.filter((s) => s.state === "ready").length === 2);
  // 换代：停旧 Server 时标记已写好
  assert.deepEqual(seenAtStop, [true]);
  await supervisor.close();
  // 真正停止：标记已删除，本机 Agent 随 Server 一起结束
  assert.deepEqual(seenAtStop, [true, false]);
  assert.equal(fs.existsSync(handoverPath), false);
});

test("stopping pnpm dev hands local Agents over by default; only an explicit full stop takes them down", async (t) => {
  for (const [options, expected] of [
    [{ handover: true }, true],
    [{}, false],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-stop-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const handoverPath = path.join(root, ".superhive-dev/agent-handover");
    const seenAtStop = [];
    const supervisor = new DevSupervisor({
      statusPath: path.join(root, ".superhive-dev/status.json"),
      handoverPath,
      debounceMs: 20,
      build: async () => ({}),
      startServer: async () => {
        const server = fakeServer();
        const stop = server.stop.bind(server);
        server.stop = async () => {
          seenAtStop.push(fs.existsSync(handoverPath));
          fs.rmSync(handoverPath, { force: true }); // 真 Server 退出时用掉标记
          await stop();
        };
        return server;
      },
    });
    const statuses = [];
    supervisor.on("status", (status) => statuses.push(status));
    supervisor.changed(["initial-start"], { immediate: true });
    await until(() => statuses.some((s) => s.state === "ready"));
    await supervisor.close(options);
    // 交接标记在 Server 退出那一刻决定本机 Agent 留不留
    assert.deepEqual(seenAtStop, [expected]);
  }
});

test("failed replacements and automatic retries stop by handover, keeping the adopted Agents", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-failed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const handoverPath = path.join(root, ".superhive-dev/agent-handover");
  const seenAtStop = [];
  let launches = 0;
  const supervisor = new DevSupervisor({
    statusPath: path.join(root, ".superhive-dev/status.json"),
    handoverPath,
    debounceMs: 20,
    restartDelay: () => 5,
    build: async () => ({}),
    startServer: async () => {
      launches += 1;
      const server = fakeServer(
        launches === 2 || launches === 3
          ? async () => Promise.reject(new DevError("health timeout"))
          : undefined,
      );
      const stop = server.stop.bind(server);
      server.stop = async () => {
        seenAtStop.push(fs.existsSync(handoverPath));
        fs.rmSync(handoverPath, { force: true }); // 真 Server 退出时用掉标记
        await stop();
      };
      return server;
    },
  });
  const statuses = [];
  supervisor.on("status", (status) => statuses.push(status));
  t.after(() => supervisor.close());
  supervisor.changed(["initial-start"], { immediate: true });
  await until(() => statuses.some((s) => s.state === "ready"));
  supervisor.changed(["apps/server/src/app.ts"]);
  await until(() => statuses.some((status) => status.state === "ready" && status.generation === 2));
  assert.equal(launches, 4);
  assert.deepEqual(seenAtStop, [true, true, true]);
  assert.ok(statuses.some((status) => status.restartAttempt === 2));
});

test("a supervisor without its Server reclaims the old generation by handover instead of failing on the busy port", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-reclaim-"));
  const handoverPath = path.join(root, ".superhive-dev/agent-handover");
  const events = [];
  const orphan = fakeServer();
  orphan.stop = async () => {
    events.push(["stop-orphan", fs.existsSync(handoverPath)]);
  };
  let reclaims = 0;
  const supervisor = new DevSupervisor({
    statusPath: path.join(root, ".superhive-dev/status.json"),
    handoverPath,
    debounceMs: 20,
    build: async () => ({}),
    // 上一代 supervisor 意外退出，Server 还占着端口：只有手上没有 Server 时才去找
    reclaim: async () => (reclaims++ === 0 ? orphan : undefined),
    startServer: async () => {
      events.push(["start"]);
      return fakeServer();
    },
  });
  const statuses = [];
  supervisor.on("status", (status) => statuses.push(status));
  t.after(async () => {
    await supervisor.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  supervisor.changed(["initial-start"], { immediate: true });
  await until(() => statuses.some((s) => s.state === "ready"));
  // 交接标记写好后才停旧 Server，停完才起新的
  assert.deepEqual(events, [["stop-orphan", true], ["start"]]);
  supervisor.changed(["apps/server/src/app.ts"]);
  await until(() => statuses.filter((s) => s.state === "ready").length === 2);
  assert.equal(reclaims, 1);
});

/** Server 替身：记下停的时刻交接标记在不在，unref 记下有没有放手 */
function trackedServer(events, label, handoverPath) {
  const server = fakeServer();
  server.child = { unref: () => events.push(["unref", label]) };
  server.stop = async () => {
    events.push(["stop", label, fs.existsSync(handoverPath)]);
    server.stopped = true;
  };
  return server;
}

test("a supervisor self-update keeps the Server serving until the next generation's build passes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-self-update-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statusPath = path.join(root, ".superhive-dev/status.json");
  const handoverPath = path.join(root, ".superhive-dev/agent-handover");
  const events = [];
  let launches = 0;
  const startServer = async () => {
    launches += 1;
    events.push(["start", launches]);
    return trackedServer(events, launches, handoverPath);
  };
  const first = new DevSupervisor({
    statusPath,
    handoverPath,
    debounceMs: 20,
    build: async () => ({}),
    startServer,
  });
  const firstStatuses = [];
  first.on("status", (status) => firstStatuses.push(status));
  first.changed(["initial-start"], { immediate: true });
  await until(() => firstStatuses.some((s) => s.state === "ready"));
  const serving = first.server;
  // 自更新（改了 package.json、scripts）：旧 supervisor 退出，Server 不停，也不拖住它退出
  await first.close({ preserveStatus: true, handover: true, keepServer: true });
  assert.equal(serving.stopped, false);
  assert.equal(fs.existsSync(handoverPath), false);
  assert.deepEqual(events, [
    ["start", 1],
    ["unref", 1],
  ]);

  // 下一代：启动时认出端口上的旧 Server；编译期间（15:49 那次编译 tsc 跑了两分多钟）它照常服务
  const build = deferred();
  const second = new DevSupervisor({
    statusPath,
    handoverPath,
    debounceMs: 20,
    build: () => build.promise,
    reclaim: async () => assert.fail("startup already found the old Server"),
    startServer,
  });
  const statuses = [];
  second.on("status", (status) => statuses.push(status));
  t.after(() => second.close());
  second.adopt(serving);
  second.changed(["scripts/dev-reload.mjs"], { immediate: true });
  await until(() => statuses.some((s) => s.state === "building"));
  await delay(30);
  assert.equal(serving.stopped, false);
  build.resolve({});
  await until(() => statuses.some((s) => s.state === "ready"));
  // 编译通过后才写好交接标记停旧 Server，停完才起新的
  assert.deepEqual(events.slice(2), [
    ["stop", 1, true],
    ["start", 2],
  ]);
});

test("stopping pnpm dev before the first build passes also stops the Server left by the last generation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-stop-adopted-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const handoverPath = path.join(root, ".superhive-dev/agent-handover");
  const events = [];
  const supervisor = new DevSupervisor({
    statusPath: path.join(root, ".superhive-dev/status.json"),
    handoverPath,
    debounceMs: 20,
    build: ({ signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new DevError("开发更新已停止。"))),
      ),
    startServer: async () => assert.fail("nothing is published while the build is running"),
  });
  const statuses = [];
  supervisor.on("status", (status) => statuses.push(status));
  supervisor.adopt(trackedServer(events, "old", handoverPath));
  supervisor.changed(["scripts/dev-reload.mjs"], { immediate: true });
  await until(() => statuses.some((s) => s.state === "building"));
  await supervisor.close({ handover: true });
  assert.deepEqual(events, [["stop", "old", true]]);
});

test("Windows cannot recognise its old Server by ps, so only other platforms keep it across a self-update", async () => {
  // 动态导入：换回旧代码时只挂这一条
  const { selfUpdateKeepsServer } = await import("./dev-supervisor.mjs");
  assert.equal(selfUpdateKeepsServer("darwin"), true);
  assert.equal(selfUpdateKeepsServer("linux"), true);
  assert.equal(selfUpdateKeepsServer("win32"), false);
});

test("a watch failure is shown on top of the real state and clears on the next good scan", async (t) => {
  const build = deferred();
  let builds = 0;
  const f = fixture(t, {
    build: () => (++builds === 2 ? build.promise : Promise.resolve({})),
  });
  f.supervisor.changed(["initial-start"], { immediate: true });
  await f.ready(1);
  f.supervisor.watchFailed("reload", new DevError("开发启动配置监听失败；请检查本机目录权限。"));
  assert.equal(f.statuses.at(-1).state, "failed");
  assert.equal(f.statuses.at(-1).generation, 1);
  assert.match(f.statuses.at(-1).error, /开发启动配置监听失败/);
  // 失败期间照常换代：每一步都还带着这条提示
  f.supervisor.changed(["apps/server/src/app.ts"]);
  await until(() => builds === 2);
  assert.equal(f.statuses.at(-1).state, "failed");
  build.resolve({});
  await until(() => f.servers.length === 2);
  await delay(20);
  assert.equal(f.statuses.at(-1).state, "failed");
  assert.equal(f.statuses.at(-1).generation, 2);
  // 下一次扫描成功：回到真实状态，不再一直挂着失败（rd #11847）
  f.supervisor.watchRecovered("reload");
  assert.equal(f.statuses.at(-1).state, "ready");
  assert.equal(f.statuses.at(-1).generation, 2);
  assert.equal(f.statuses.at(-1).error, undefined);
  const count = f.statuses.length;
  f.supervisor.watchRecovered("reload");
  assert.equal(f.statuses.length, count);
});

test("a port held by something other than our old Server fails with its reason and starts nothing", async (t) => {
  let starts = 0;
  const f = fixture(t, {
    reclaim: async () => {
      throw new DevError("端口 8787 被其他程序占用（不是 Hive Server）");
    },
    startServer: async () => {
      starts += 1;
      return fakeServer();
    },
  });
  f.supervisor.changed(["initial-start"], { immediate: true });
  await until(() => f.statuses.some((s) => s.state === "failed"));
  assert.match(f.statuses.at(-1).error, /不是 Hive Server/);
  assert.equal(starts, 0);
});

test("a busy machine's slow health answer retries on its own instead of blaming another program", async (t) => {
  // rd #10758：负载很高时上一代 Server 来不及回健康检查，不能报成「不是 Hive Server」然后一直挂着
  let starts = 0;
  let reclaims = 0;
  const f = fixture(t, {
    transientRetryMs: 30,
    reclaim: async () => {
      reclaims += 1;
      if (reclaims === 1) {
        const error = new DevError(
          "端口 8787 上的程序 15 秒内没回健康检查，多半是这台电脑太忙；过一会儿自动重试。",
        );
        error.transient = true;
        throw error;
      }
      return undefined;
    },
    startServer: async () => {
      starts += 1;
      return fakeServer();
    },
  });
  f.supervisor.changed(["initial-start"], { immediate: true });
  await until(() => f.statuses.some((s) => s.state === "ready"));
  const failed = f.statuses.find((s) => s.state === "failed");
  assert.match(failed.error, /太忙/);
  assert.doesNotMatch(failed.error, /不是 Hive Server/);
  assert.equal(reclaims, 2);
  assert.equal(starts, 1);
});

test("transient retries stop at their limit, and other failures never retry by themselves", async (t) => {
  let reclaims = 0;
  const f = fixture(t, {
    transientRetryMs: 10,
    transientRetryLimit: 2,
    reclaim: async () => {
      reclaims += 1;
      const error = new DevError("没回健康检查");
      error.transient = true;
      throw error;
    },
  });
  f.supervisor.changed(["initial-start"], { immediate: true });
  await until(() => reclaims === 3);
  await delay(80);
  assert.equal(reclaims, 3);
  let hard = 0;
  const g = fixture(t, {
    transientRetryMs: 10,
    reclaim: async () => {
      hard += 1;
      throw new DevError("端口 8787 被其他程序占用（不是 Hive Server）");
    },
  });
  g.supervisor.changed(["initial-start"], { immediate: true });
  await until(() => g.statuses.some((s) => s.state === "failed"));
  await delay(80);
  assert.equal(hard, 1);
});

test("health checks that time out are retried and reported as a busy machine, not as another program", async (t) => {
  let answerAfter = Infinity;
  let requests = 0;
  const listener = http.createServer((_request, response) => {
    requests += 1;
    if (requests < answerAfter) return; // 不回话，等客户端超时
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ status: "ok", pid: 4243, instanceId: "old" }));
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    listener.closeAllConnections();
    return new Promise((resolve) => listener.close(resolve));
  });
  const port = listener.address().port;
  const entry = "/repo/apps/server/src/index.ts";
  const find = () =>
    findOrphanServer({
      port,
      host: "127.0.0.1",
      healthUrl: `http://127.0.0.1:${port}/health`,
      entry,
      inspect: async (pid) =>
        pid === 4243 ? { ppid: 1, pgid: 4243, command: `node --import tsx ${entry}` } : undefined,
      isUnmanaged: async () => true,
      healthAttempts: 3,
      healthTimeoutMs: 50,
      healthRetryMs: 5,
    });
  const error = await find().catch((reason) => reason);
  assert.ok(error instanceof DevError);
  assert.equal(error.transient, true);
  assert.match(error.message, /太忙/);
  assert.doesNotMatch(error.message, /不是 Hive Server/);
  assert.equal(requests, 3);
  requests = 0;
  answerAfter = 2;
  const orphan = await find();
  assert.equal(orphan.pid, 4243);
  assert.equal(requests, 2);
});

test("an old Server that is still starting is waited for, not reported as another program", async (t) => {
  // rd #10789：supervisor 自更新时上一代刚起的 Server 还在启动，/health 回 503 starting
  let readyAfter = Infinity;
  let requests = 0;
  const listener = http.createServer((_request, response) => {
    requests += 1;
    const ready = requests >= readyAfter;
    response.statusCode = ready ? 200 : 503;
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({ status: ready ? "ok" : "starting", pid: 4244, instanceId: "new" }),
    );
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const port = listener.address().port;
  const entry = "/repo/apps/server/src/index.ts";
  const find = () =>
    findOrphanServer({
      port,
      host: "127.0.0.1",
      healthUrl: `http://127.0.0.1:${port}/health`,
      entry,
      inspect: async (pid) =>
        pid === 4244 ? { ppid: 1, pgid: 4244, command: `node --import tsx ${entry}` } : undefined,
      isUnmanaged: async () => true,
      healthAttempts: 3,
      healthRetryMs: 5,
    });
  const error = await find().catch((reason) => reason);
  assert.ok(error instanceof DevError);
  assert.equal(error.transient, true);
  assert.match(error.message, /还在启动/);
  assert.doesNotMatch(error.message, /不是 Hive Server/);
  assert.equal(requests, 3);
  requests = 0;
  readyAfter = 2;
  const orphan = await find();
  assert.equal(orphan.pid, 4244);
  assert.equal(requests, 2);
});

test("only this checkout's unmanaged Hive Server is reclaimed from a busy port", async (t) => {
  let body = { status: "ok", pid: 4242, instanceId: "old" };
  const listener = http.createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const port = listener.address().port;
  const entry = "/repo/apps/server/src/index.ts";
  let command = `node --import tsx ${entry}`;
  let managed = false;
  const find = () =>
    findOrphanServer({
      port,
      host: "127.0.0.1",
      healthUrl: `http://127.0.0.1:${port}/health`,
      entry,
      inspect: async (pid) => (pid === 4242 ? { ppid: 1, pgid: 4242, command } : undefined),
      isUnmanaged: async () => !managed,
    });
  const orphan = await find();
  assert.equal(orphan.pid, 4242);
  assert.equal(orphan.adopted, true);
  managed = true;
  await assert.rejects(find(), /另一个 pnpm dev/);
  managed = false;
  command = "node /elsewhere/apps/server/src/index.ts";
  await assert.rejects(find(), /另一个 Hive Server/);
  body = "<html>not hive</html>";
  await assert.rejects(find(), /不是 Hive Server/);
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  assert.equal(
    await findOrphanServer({
      port: freePort,
      host: "127.0.0.1",
      healthUrl: `http://127.0.0.1:${freePort}/health`,
      entry,
    }),
    undefined,
  );
});

test(
  "adopted orphans are stopped with their process group, and never once they are not ours",
  { skip: process.platform === "win32" },
  async (t) => {
    const spawnOrphan = async () => {
      const child = startProcess(
        process.execPath,
        ["-e", "setInterval(()=>{},1000); console.log('started');"],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise((resolve) => child.child.stdout.once("data", resolve));
      return child;
    };
    const ours = await spawnOrphan();
    t.after(() => ours.stop());
    const adopted = adoptProcess(ours.child.pid, { isOwn: async () => true, pollMs: 10 });
    await adopted.stop();
    assert.equal(adopted.finished, true);
    assert.equal((await ours.exited).signal, "SIGTERM");
    // pid 已经不是我们的（被复用、或核对失败）：不发任何信号
    const theirs = await spawnOrphan();
    t.after(() => theirs.stop());
    const refused = adoptProcess(theirs.child.pid, { isOwn: async () => false, pollMs: 10 });
    await refused.stop();
    assert.equal(theirs.finished, false);
  },
);

test("pnpm dev on the desktop port shares ~/.superhive with the desktop app", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-data-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoRoot = path.join(tmp, "repo");
  const repoData = path.join(repoRoot, "apps/server/data");
  const shared = path.join(home, ".superhive");
  fs.mkdirSync(home, { recursive: true });
  const pick = (port, env = {}) => devDataDir({ port, repoRoot, env, home });

  // 没有旧的开发数据：和桌面端同一个目录
  assert.deepEqual(pick(DESKTOP_PORT), { kind: "shared", dir: shared });
  // 改名前的 ~/.ai-hive 还在、~/.superhive 不在：和桌面端一样用旧目录
  fs.mkdirSync(path.join(home, ".ai-hive"));
  assert.deepEqual(pick(DESKTOP_PORT), { kind: "shared", dir: path.join(home, ".ai-hive") });
  fs.mkdirSync(shared);
  assert.deepEqual(pick(DESKTOP_PORT), { kind: "shared", dir: shared });

  // 别的端口是并排的开发环境：不碰桌面端的数据
  assert.deepEqual(pick(8797), { kind: "repo", dir: repoData });
  // 显式指定的照它
  assert.equal(pick(DESKTOP_PORT, { HIVE_DATABASE: "/x/y.sqlite" }).kind, "env");

  // 仓库里还有没搬过去的旧开发数据：先接着用，不让开发版的数据「不见了」
  fs.mkdirSync(repoData, { recursive: true });
  assert.deepEqual(pick(DESKTOP_PORT), { kind: "shared", dir: shared });
  fs.writeFileSync(path.join(repoData, "hive.sqlite"), "");
  assert.deepEqual(pick(DESKTOP_PORT), { kind: "legacy", dir: repoData, shared });

  // 搬过去以后旧位置留成指向 ~/.superhive 的链接：认得出是同一份
  fs.rmSync(repoData, { recursive: true });
  fs.writeFileSync(path.join(shared, "hive.sqlite"), "");
  fs.symlinkSync(shared, repoData, "junction");
  assert.deepEqual(pick(DESKTOP_PORT), { kind: "shared", dir: shared });
  // 链过去以后换了端口的 dev 也不碰桌面端的数据：改用单独的目录，各端口一份
  const separate = (port) => ({
    kind: "separate",
    dir: path.join(repoRoot, ".superhive-dev", `data-${port}`),
  });
  assert.deepEqual(pick(8797), separate(8797));
  assert.deepEqual(pick(8798), separate(8798));
  // 链接指着的目录不在了也认得出（上面建的改名前旧目录先去掉，不然桌面端用的就是它）
  fs.rmSync(path.join(home, ".ai-hive"), { recursive: true });
  fs.renameSync(shared, `${shared}-moved`);
  assert.deepEqual(pick(8797), separate(8797));
  fs.renameSync(`${shared}-moved`, shared);
});

test("pnpm dev in an agent's terminal ignores the Server's own HIVE_DATABASE on another port", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hive-dev-data-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoRoot = path.join(tmp, "repo");
  const shared = path.join(home, ".superhive");
  fs.mkdirSync(shared, { recursive: true });
  const pick = (port, env) => devDataDir({ port, repoRoot, env, home });
  // 旧版 Server 把自己的数据库路径和实例号一起传给了本机 Agent
  const fromServer = {
    HIVE_DATABASE: path.join(shared, "hive.sqlite"),
    HIVE_INSTANCE_ID: "desktop-server",
  };

  assert.deepEqual(pick(8797, fromServer), {
    kind: "repo",
    dir: path.join(repoRoot, "apps/server/data"),
    inherited: fromServer.HIVE_DATABASE,
  });
  const note = describeDataDir(pick(8797, fromServer), { home, env: fromServer });
  assert.equal(note.warn, true);
  assert.match(note.text, /没用环境里的 HIVE_DATABASE=~\/\.superhive\/hive\.sqlite/);
  // 8787 本来就用这份
  assert.deepEqual(pick(DESKTOP_PORT, fromServer), { kind: "env", dir: shared });
  // 人自己设的照它：没有实例号，或者指的是别的库
  assert.deepEqual(pick(8797, { HIVE_DATABASE: fromServer.HIVE_DATABASE }), {
    kind: "env",
    dir: shared,
  });
  const other = path.join(tmp, "other", "hive.sqlite");
  assert.deepEqual(pick(8797, { ...fromServer, HIVE_DATABASE: other }), {
    kind: "env",
    dir: path.dirname(other),
  });
});
