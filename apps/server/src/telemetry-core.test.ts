import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { detectOS } from "detect-browser";
import { isbot } from "isbot";
import { afterEach, describe, expect, it } from "vitest";
import { docsUrl } from "@superhive/protocol";
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  DEFAULT_TELEMETRY_SITE,
  QUEUE_LIMIT,
  TELEMETRY_DOCS_URL,
  TELEMETRY_EVENTS,
  TELEMETRY_OS,
  TELEMETRY_PAGEVIEW_EVENTS,
  TELEMETRY_USAGE_BUCKETS,
  appendTelemetryEvents,
  hourOf,
  readTelemetryQueue,
  readTelemetryState,
  requeueTelemetryEvents,
  resetTelemetryId,
  roomBucket,
  sanitizeEvent,
  setTelemetryEnabled,
  takeTelemetryQueue,
  telemetryBlocker,
  telemetryEndpoint,
  telemetryOutbox,
  telemetryRequestBody,
  telemetryRunMode,
  telemetrySite,
  telemetryUserAgent,
  usageBucket,
  usageDayToCount,
  writeTelemetryState,
  type TelemetryEvent,
  type UmamiEvent,
  type UmamiPayload,
} from "./telemetry-core.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-telemetry-core-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const context = { version: "0.4.9", runMode: "npm", os: "darwin", arch: "arm64", locale: "zh-CN" };
const event = (
  props: Record<string, unknown> = { feature: "room_create" },
  name = "feature_first_used",
) => ({
  event: name,
  time: hourOf(Date.UTC(2026, 10, 28, 4, 37)),
  context,
  props,
});

const sanitized = (input: ReturnType<typeof event>) => sanitizeEvent(input) as TelemetryEvent;
/** 请求体里的事件（去掉最后那条 identify） */
const umamiEvents = (body: UmamiPayload[]) =>
  body.filter((item): item is UmamiEvent => item.type === "event");

describe("telemetry-core", () => {
  it("is byte-identical to the copy shipped in the superhive package", () => {
    const here = readFileSync(path.join(import.meta.dirname, "telemetry-core.ts"), "utf8");
    const cli = readFileSync(
      path.resolve(import.meta.dirname, "../../../packages/superhive/src/telemetry-core.ts"),
      "utf8",
    );
    expect(cli).toBe(here);
  });

  it("links to the same docs page as the web app", () => {
    expect(TELEMETRY_DOCS_URL).toBe(docsUrl("telemetry"));
  });
});

describe("telemetryBlocker", () => {
  it("reports nothing in an ordinary environment", () => {
    expect(telemetryBlocker({})).toBeUndefined();
    expect(
      telemetryBlocker({ SUPERHIVE_TELEMETRY: "1", DO_NOT_TRACK: "0", CI: "false" }),
    ).toBeUndefined();
  });

  it.each([
    [{ SUPERHIVE_TELEMETRY: "0" }, "env"],
    [{ SUPERHIVE_TELEMETRY: "off" }, "env"],
    [{ SUPERHIVE_TELEMETRY: "false" }, "env"],
    [{ DO_NOT_TRACK: "1" }, "do_not_track"],
    [{ DO_NOT_TRACK: "true" }, "do_not_track"],
    [{ CI: "true" }, "ci"],
    [{ CI: "1" }, "ci"],
    [{ GITHUB_ACTIONS: "true" }, "ci"],
    [{ GITLAB_CI: "true" }, "ci"],
    [{ BUILDKITE: "true" }, "ci"],
    [{ JENKINS_URL: "http://jenkins" }, "ci"],
    [{ HIVE_SANDBOX: "1" }, "sandbox"],
    [{ VITEST: "true" }, "test"],
    [{ NODE_ENV: "test" }, "test"],
  ])("turns statistics off for %o", (env, blocker) => {
    expect(telemetryBlocker(env)).toBe(blocker);
  });

  it("checks the explicit opt-out before anything else", () => {
    expect(telemetryBlocker({ SUPERHIVE_TELEMETRY: "0", CI: "true" })).toBe("env");
  });
});

describe("telemetryEndpoint", () => {
  it("sends npm and desktop installs to the project's own Umami by default", () => {
    expect(DEFAULT_TELEMETRY_ENDPOINT).toBe("https://60.205.92.58");
    expect(telemetryEndpoint({}, "npm")).toBe("https://60.205.92.58/api/batch");
    expect(telemetryEndpoint({}, "desktop")).toBe("https://60.205.92.58/api/batch");
  });

  it("never uses the built-in endpoint when running from source, only an explicit one", () => {
    expect(telemetryEndpoint({}, "source")).toBeUndefined();
    expect(telemetryEndpoint({ SUPERHIVE_TELEMETRY_URL: "  " }, "source")).toBeUndefined();
    expect(
      telemetryEndpoint({ SUPERHIVE_TELEMETRY_URL: "https://stats.example.com" }, "source"),
    ).toBe("https://stats.example.com/api/batch");
  });

  it("accepts only http(s) addresses from the environment, without falling back to the built-in one", () => {
    for (const runMode of ["npm", "desktop", "source"] as const) {
      expect(
        telemetryEndpoint({ SUPERHIVE_TELEMETRY_URL: "file:///etc/passwd" }, runMode),
      ).toBeUndefined();
      expect(telemetryEndpoint({ SUPERHIVE_TELEMETRY_URL: "not a url" }, runMode)).toBeUndefined();
    }
  });

  it.each([
    ["http://60.205.92.58:3000", "http://60.205.92.58:3000/api/batch"],
    ["https://stats.example.com/", "https://stats.example.com/api/batch"],
    // Umami 挂在反向代理的子路径下
    ["https://example.com/umami", "https://example.com/umami/api/batch"],
    // 直接写成 Umami 的收数接口也认
    ["https://stats.example.com/api/send", "https://stats.example.com/api/batch"],
    ["https://stats.example.com/api/batch?x=1#y", "https://stats.example.com/api/batch"],
  ])("sends %s to Umami's batch endpoint", (base, url) => {
    expect(telemetryEndpoint({ SUPERHIVE_TELEMETRY_URL: base }, "npm")).toBe(url);
  });
});

describe("telemetryRunMode", () => {
  it.each([
    // npm、pnpm、bun、npx 装的都在 node_modules 里
    ["/usr/local/lib/node_modules/superhive/dist/server", "npm"],
    ["/Users/a/Library/pnpm/global/5/.pnpm/superhive@0.4.9/node_modules/superhive/dist", "npm"],
    ["/Users/a/.npm/_npx/1a2b/node_modules/superhive/dist/server", "npm"],
    ["C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\superhive\\dist\\server", "npm"],
    // 仓库里：tsx 跑源码、自己 build 出来的 dist
    ["/Users/a/Coding/ai-hive/apps/server/src", "source"],
    ["/Users/a/Coding/ai-hive/packages/superhive/dist/server", "source"],
    ["/Users/a/node_modules_backup/superhive/dist", "source"],
  ] as const)("counts %s as %s", (location, runMode) => {
    expect(telemetryRunMode(location, {}, false)).toBe(runMode);
  });

  it("counts only the packaged desktop app as desktop", () => {
    const location = "/Applications/SuperHive.app/Contents/Resources/app/superhive/dist/server";
    expect(telemetryRunMode(location, { HIVE_DESKTOP_PACKAGED: "1" }, true)).toBe("desktop");
    // 没打包的桌面端（开发时 pnpm dev、冒烟测试）
    expect(telemetryRunMode(location, {}, true)).toBe("source");
    // 不在 Electron 里时这个变量不算数（比如安装包里的 Agent 又在仓库里起了开发 Server）
    expect(
      telemetryRunMode(
        "/Users/a/Coding/ai-hive/apps/server/src",
        { HIVE_DESKTOP_PACKAGED: "1" },
        false,
      ),
    ).toBe("source");
  });

  it("treats this repository as running from source", () => {
    expect(telemetryRunMode(import.meta.dirname, {}, false)).toBe("source");
  });
});

describe("telemetrySite", () => {
  it("uses the built-in Umami site unless a valid website ID is given", () => {
    expect(telemetrySite({})).toBe(DEFAULT_TELEMETRY_SITE);
    expect(
      telemetrySite({ SUPERHIVE_TELEMETRY_SITE: "0F8C2A4E-1B3D-4E5F-8A9B-0C1D2E3F4A5B" }),
    ).toBe("0f8c2a4e-1b3d-4e5f-8a9b-0c1d2e3f4a5b");
    expect(telemetrySite({ SUPERHIVE_TELEMETRY_SITE: "my site" })).toBe(DEFAULT_TELEMETRY_SITE);
  });
});

describe("Umami request body", () => {
  const installId = "8d0f3c1e-2a4b-4c6d-8e9f-0a1b2c3d4e5f";
  const site = "b2d13ec6-3fa6-47bf-9cbd-7317357517fc";
  it("sends a heartbeat as a pageview plus a same-name custom event, with the install ID as distinct ID", () => {
    const body = telemetryRequestBody(site, installId, [
      sanitized(
        event({ agents: { claude: 3, codex: 1 }, rooms: "2-5", active: "yes" }, "heartbeat"),
      ),
    ]);
    const payload = {
      website: site,
      hostname: "superhive.dev",
      url: "/heartbeat",
      language: "zh-CN",
      // 整点（2026-11-28T04:00:00Z），晚发的也记在原来的时间上
      timestamp: Date.UTC(2026, 10, 28, 4) / 1000,
      id: installId,
      data: {
        schema: 1,
        version: "0.4.9",
        runMode: "npm",
        os: "darwin",
        arch: "arm64",
        locale: "zh-CN",
        agents_claude: 3,
        agents_codex: 1,
        rooms: "2-5",
        active: "yes",
      },
    };
    expect(body).toEqual([
      // pageview：没有 name，Umami 首页的访客数按它算
      { type: "event", payload },
      // 同名的自定义事件：「事件 → 属性」里才看得到版本、Agent 类型这些字段的分布
      { type: "event", payload: { ...payload, name: "heartbeat" } },
      // 最后写会话属性
      {
        type: "identify",
        payload: { website: site, timestamp: payload.timestamp, id: installId, data: context },
      },
    ]);
    // 安装 ID 只放在 payload.id，不进 data
    for (const item of body) expect(Object.values(item.payload.data)).not.toContain(installId);
  });

  it("doubles only the heartbeat as a pageview; everything else is a single named custom event", () => {
    expect(TELEMETRY_PAGEVIEW_EVENTS).toEqual(["heartbeat"]);
    const body = telemetryRequestBody(site, installId, [
      sanitized(event({ rooms: "1", active: "no" }, "heartbeat")),
      sanitized(event()),
      sanitized(event({ kind: "npm", outcome: "success" }, "update_result")),
      sanitized(
        event(
          { messages: "6-20", tasks: "1-5", delegations: "0", scheduled: "0", failed: "0" },
          "daily_usage",
        ),
      ),
    ]);
    // Umami 按有没有 name 分：没有是 pageview（event_type=1），有是自定义事件（event_type=2）
    expect(umamiEvents(body).map(({ payload }) => [payload.url, payload.name])).toEqual([
      ["/heartbeat", undefined],
      ["/heartbeat", "heartbeat"],
      ["/feature_first_used", "feature_first_used"],
      ["/update_result", "update_result"],
      ["/daily_usage", "daily_usage"],
    ]);
    expect(body[0]!.payload).not.toHaveProperty("name");
    // 两条心跳带一样的 data：公共字段和心跳字段一个不少
    expect(body[0]!.payload.data).toEqual(body[1]!.payload.data);
    expect(body[0]!.payload.data).toMatchObject({ version: "0.4.9", rooms: "1", active: "no" });
    expect(body.map((item) => item.type)).toEqual([
      "event",
      "event",
      "event",
      "event",
      "event",
      "identify",
    ]);
  });

  it("identifies the session with the common fields of the latest event, and sends nothing when empty", () => {
    expect(telemetryRequestBody(site, installId, [])).toEqual([]);
    const older = sanitized({ ...event(), context: { ...context, version: "0.6.1" } });
    const newer = sanitized({
      ...event({ kind: "npm", outcome: "success" }, "update_result"),
      time: hourOf(Date.UTC(2026, 10, 29, 9, 5)),
      context: { ...context, version: "0.7.0", locale: "en" },
    });
    const identify = telemetryRequestBody(site, installId, [newer, older]).at(-1);
    expect(identify).toEqual({
      type: "identify",
      payload: {
        website: site,
        timestamp: Date.UTC(2026, 10, 29, 9) / 1000,
        id: installId,
        data: { ...context, version: "0.7.0", locale: "en" },
      },
    });
  });

  it("stays within Umami's 500-item batch limit even with a queue full of heartbeats", () => {
    const heartbeat = sanitized(event({ rooms: "1", active: "no" }, "heartbeat"));
    const body = telemetryRequestBody(site, installId, Array(QUEUE_LIMIT).fill(heartbeat));
    expect(body.length).toBe(QUEUE_LIMIT * 2 + 1);
    expect(body.length).toBeLessThanOrEqual(500);
  });

  it("flattens counters into single-level string and number fields", () => {
    const [body] = telemetryRequestBody(site, installId, [
      sanitized(
        event({ agents: { claude: 2, opencode: 1 }, rooms: "1", active: "no" }, "heartbeat"),
      ),
    ]);
    expect(body!.payload.data).toMatchObject({
      agents_claude: 2,
      agents_opencode: 1,
      rooms: "1",
      active: "no",
    });
    for (const value of Object.values(body!.payload.data)) {
      expect(["string", "number"]).toContain(typeof value);
    }
  });

  it("leaves out the language when it is neither Chinese nor English", () => {
    const [body] = telemetryRequestBody(site, installId, [
      sanitized({ ...event(), context: { ...context, locale: "other" } }),
    ]);
    expect(body!.payload).not.toHaveProperty("language");
    expect(body!.payload.data.locale).toBe("other");
  });

  it("identifies itself with a SuperHive User-Agent whose platform token Umami can read", () => {
    expect(telemetryUserAgent({ version: "0.4.9", os: "darwin", arch: "arm64" })).toBe(
      "SuperHive/0.4.9 (Macintosh; arm64)",
    );
    expect(telemetryUserAgent({ version: "0.5.0-beta.1", os: "win32", arch: "x64" })).toBe(
      "SuperHive/0.5.0-beta.1 (Windows NT 10.0; x64)",
    );
    expect(telemetryUserAgent({ version: "0.4.9", os: "linux", arch: "x64" })).toBe(
      "SuperHive/0.4.9 (Linux; x64)",
    );
    expect(telemetryUserAgent({ version: "0.4.9", os: "other", arch: "other" })).toBe(
      "SuperHive/0.4.9 (other; other)",
    );
  });

  // 用 Umami v3.5.0 自己用的两个库（同样的版本）核对：isbot 判机器人，detect-browser 的 detectOS 认系统
  it("is not taken for a bot by Umami, which reads macOS, Windows and Linux out of it", () => {
    const expected = { darwin: "Mac OS", win32: "Windows 10", linux: "Linux", other: null };
    for (const os of TELEMETRY_OS) {
      for (const arch of ["x64", "arm64", "other"] as const) {
        for (const version of ["0.4.9", "0.5.0-beta.1"]) {
          const ua = telemetryUserAgent({ version, os, arch });
          expect(ua.startsWith(`SuperHive/${version} (`), ua).toBe(true);
          expect(isbot(ua), ua).toBe(false);
          expect(detectOS(ua), ua).toBe(expected[os]);
          // 不冒充浏览器
          expect(ua).not.toMatch(/Mozilla|AppleWebKit|Chrome|Safari|Firefox|Gecko/);
        }
      }
    }
    // 旧写法 Umami 认不出系统（所以会话的 os 是空的）；只有「产品/版本」会被当成机器人
    expect(detectOS("SuperHive/0.4.9 (darwin; arm64)")).toBeNull();
    expect(detectOS("SuperHive/0.4.9 (win32; x64)")).toBeNull();
    expect(isbot("SuperHive/0.4.9")).toBe(true);
  });
});

describe("event whitelist", () => {
  it("keeps whitelisted fields and drops everything else", () => {
    const clean = sanitizeEvent(
      event(
        {
          kind: "agent_cli",
          outcome: "failure",
          reason: "timeout",
          target: "claude",
          action: "upgrade",
          // 不在白名单里的字段、报错原文、路径：一律去掉
          error: "EACCES: permission denied, open '/Users/rd/.npmrc'",
          path: "/Users/rd/project",
        },
        "update_result",
      ),
    );
    expect(clean?.props).toEqual({
      kind: "agent_cli",
      outcome: "failure",
      reason: "timeout",
      target: "claude",
      action: "upgrade",
    });
  });

  it("drops values outside the allowed set instead of passing free text", () => {
    const clean = sanitizeEvent(
      event({ kind: "npm", outcome: "failure", reason: "npm ERR! 404 Not Found" }, "update_result"),
    );
    expect(clean?.props).toEqual({ kind: "npm", outcome: "failure" });
  });

  it("drops the whole event when a required field is missing or wrong", () => {
    expect(sanitizeEvent(event({ feature: "/Users/rd/secret" }))).toBeUndefined();
    expect(sanitizeEvent(event({}))).toBeUndefined();
    expect(sanitizeEvent(event({ rooms: "many", active: "yes" }, "heartbeat"))).toBeUndefined();
    // active 只能是 yes / no，不带条数；缺了整条丢掉
    expect(sanitizeEvent(event({ rooms: "1", active: 3 }, "heartbeat"))).toBeUndefined();
    expect(sanitizeEvent(event({ rooms: "1" }, "heartbeat"))).toBeUndefined();
  });

  it("drops unknown events, bad times and bad common fields", () => {
    expect(sanitizeEvent(event({ text: "hello" }, "message_sent"))).toBeUndefined();
    expect(sanitizeEvent({ ...event(), time: "2026-11-28T04:37:12.000Z" })).toBeUndefined();
    expect(
      sanitizeEvent({ ...event(), context: { ...context, version: "rd's build" } }),
    ).toBeUndefined();
    expect(
      sanitizeEvent({ ...event(), context: { ...context, os: "rd-macbook.local" } }),
    ).toBeUndefined();
    expect(
      sanitizeEvent({ ...event(), context: { ...context, hostname: "rd-macbook" } })?.context,
    ).toEqual(context);
  });

  it("keeps only known counter keys and caps the counts", () => {
    const clean = sanitizeEvent(
      event(
        {
          agents: { claude: 3, codex: 1000, "rd's-agent": 2, opencode: 0 },
          rooms: "6-20",
          active: "yes",
        },
        "heartbeat",
      ),
    );
    expect(clean?.props).toEqual({
      agents: { claude: 3, codex: 99 },
      rooms: "6-20",
      active: "yes",
    });
  });

  it("lists only enums and counters (no free text fields)", () => {
    for (const fields of Object.values(TELEMETRY_EVENTS)) {
      for (const field of Object.values(fields)) expect(["enum", "counts"]).toContain(field.kind);
    }
  });

  it("buckets daily usage counts", () => {
    expect(
      [0, 1, 5, 6, 20, 21, 50, 51, 100, 101, 200, 201, 500, 501, 9999].map(usageBucket),
    ).toEqual([
      "0",
      "1-5",
      "1-5",
      "6-20",
      "6-20",
      "21-50",
      "21-50",
      "51-100",
      "51-100",
      "101-200",
      "101-200",
      "201-500",
      "201-500",
      "501+",
      "501+",
    ]);
    expect(new Set([0, 3, 10, 30, 80, 150, 300, 800].map(usageBucket))).toEqual(
      new Set(TELEMETRY_USAGE_BUCKETS),
    );
  });

  it("picks the last day before today that had a heartbeat or a failed count, unless already counted", () => {
    const base = { installId: "8d0f3c1e-2a4b-4c6d-8e9f-0a1b2c3d4e5f", firstUsed: {} };
    const today = "2026-11-29";
    const pendingHeartbeat = sanitized(event({ rooms: "1", active: "no" }, "heartbeat"));
    expect(usageDayToCount(base, today)).toBeUndefined();
    expect(usageDayToCount({ ...base, heartbeatDay: "2026-11-27" }, today)).toBe("2026-11-27");
    // 今天的心跳不算：今天还没过完
    expect(usageDayToCount({ ...base, heartbeatDay: today }, today)).toBeUndefined();
    // 待定的心跳是前一天的（2026-11-28）
    expect(usageDayToCount({ ...base, heartbeatDay: "2026-11-27", pendingHeartbeat }, today)).toBe(
      "2026-11-28",
    );
    // 上一轮数出错的那天：heartbeatDay 已经是今天了也照样数
    expect(
      usageDayToCount({ ...base, heartbeatDay: today, usageRetryDay: "2026-11-28" }, today),
    ).toBe("2026-11-28");
    // 数过了
    expect(
      usageDayToCount({ ...base, heartbeatDay: "2026-11-28", usageDay: "2026-11-28" }, today),
    ).toBeUndefined();
  });

  it("takes daily usage only as buckets, never as exact counts", () => {
    const usage = {
      messages: "21-50",
      tasks: "6-20",
      delegations: "1-5",
      scheduled: "0",
      failed: "0",
    };
    expect(sanitizeEvent(event(usage, "daily_usage"))?.props).toEqual(usage);
    expect(sanitizeEvent(event({ ...usage, messages: 37 }, "daily_usage"))).toBeUndefined();
    expect(sanitizeEvent(event({ ...usage, tasks: "37" }, "daily_usage"))).toBeUndefined();
  });

  it("buckets room counts", () => {
    expect([0, 1, 2, 5, 6, 20, 21, 300].map(roomBucket)).toEqual([
      "0",
      "1",
      "2-5",
      "2-5",
      "6-20",
      "6-20",
      "21+",
      "21+",
    ]);
  });
});

describe("local queue and state", () => {
  it("keeps at most QUEUE_LIMIT events, dropping the oldest", () => {
    const dir = tempDir();
    const many = Array.from({ length: QUEUE_LIMIT + 50 }, (_, index) =>
      event({ agents: { claude: index + 1 }, rooms: "1", active: "yes" }, "heartbeat"),
    );
    for (let index = 0; index < many.length; index += 25) {
      appendTelemetryEvents(dir, many.slice(index, index + 25));
    }
    const queued = readTelemetryQueue(dir);
    expect(queued).toHaveLength(QUEUE_LIMIT);
    expect((queued.at(-1)!.props.agents as Record<string, number>).claude).toBe(99);
    expect((queued[0]!.props.agents as Record<string, number>).claude).toBe(51);
  });

  it("filters events on the way in and skips corrupted lines", () => {
    const dir = tempDir();
    appendTelemetryEvents(dir, [event(), event({ feature: "secret" }), { nope: true }]);
    writeFileSync(path.join(dir, "queue.jsonl"), "{broken\n", { flag: "a" });
    appendTelemetryEvents(dir, [event({ feature: "code_panel" })]);
    expect(readTelemetryQueue(dir).map((item) => item.props.feature)).toEqual([
      "room_create",
      "code_panel",
    ]);
  });

  it("hands out each queued event once", () => {
    const dir = tempDir();
    appendTelemetryEvents(dir, [event()]);
    expect(takeTelemetryQueue(dir)).toHaveLength(1);
    expect(takeTelemetryQueue(dir)).toEqual([]);
    expect(readTelemetryQueue(dir)).toEqual([]);
  });

  it("puts unsent events back ahead of ones appended in the meantime", () => {
    const dir = tempDir();
    appendTelemetryEvents(dir, [
      event({ feature: "room_create" }),
      event({ feature: "code_panel" }),
    ]);
    const taken = takeTelemetryQueue(dir);
    // 发送期间 CLI 又追加了一条
    appendTelemetryEvents(dir, [event({ feature: "im_connect" })]);
    expect(requeueTelemetryEvents(dir, taken)).toBe(3);
    expect(readTelemetryQueue(dir).map((item) => item.props.feature)).toEqual([
      "room_create",
      "code_panel",
      "im_connect",
    ]);
  });

  it("still keeps at most QUEUE_LIMIT events after putting some back", () => {
    const dir = tempDir();
    const failed = Array.from({ length: QUEUE_LIMIT }, () => sanitized(event()));
    appendTelemetryEvents(dir, [event({ feature: "code_panel" })]);
    requeueTelemetryEvents(dir, failed);
    const queued = readTelemetryQueue(dir);
    expect(queued).toHaveLength(QUEUE_LIMIT);
    // 丢的是最旧的（放回去的那批），新追加的留着
    expect(queued.at(-1)!.props.feature).toBe("code_panel");
  });

  it("turning off deletes what has not been sent; reset changes the ID and deletes it too", () => {
    const dir = tempDir();
    const { state } = readTelemetryState(dir);
    const unsent = {
      pendingHeartbeat: sanitized(event({ rooms: "1", active: "no" }, "heartbeat")),
      activeDay: "2026-11-28",
    };
    writeTelemetryState(dir, { ...state, ...unsent });
    appendTelemetryEvents(dir, [event()]);
    const off = setTelemetryEnabled(dir, false);
    expect(off.enabled).toBe(false);
    expect(off.noticeShownAt).toBeDefined();
    expect(readTelemetryQueue(dir)).toEqual([]);
    expect(readTelemetryState(dir).state).not.toHaveProperty("pendingHeartbeat");
    expect(readTelemetryState(dir).state).not.toHaveProperty("activeDay");

    setTelemetryEnabled(dir, true);
    writeTelemetryState(dir, { ...readTelemetryState(dir).state, ...unsent });
    appendTelemetryEvents(dir, [event()]);
    const reset = resetTelemetryId(dir);
    expect(reset.installId).not.toBe(state.installId);
    expect(readTelemetryState(dir).state.installId).toBe(reset.installId);
    expect(readTelemetryQueue(dir)).toEqual([]);
    expect(readTelemetryState(dir).state).not.toHaveProperty("pendingHeartbeat");
  });

  it("keeps the day markers and the pending heartbeat, dropping malformed ones", () => {
    const dir = tempDir();
    const { state } = readTelemetryState(dir);
    const pendingHeartbeat = sanitized(event({ rooms: "1", active: "no" }, "heartbeat"));
    writeTelemetryState(dir, {
      ...state,
      heartbeatDay: "2026-11-27",
      activeDay: "2026-11-28",
      usageDay: "2026-11-26",
      usageRetryDay: "2026-11-27",
      sentDay: "2026-11-27",
      pendingHeartbeat,
    });
    expect(readTelemetryState(dir).state).toMatchObject({
      heartbeatDay: "2026-11-27",
      activeDay: "2026-11-28",
      usageDay: "2026-11-26",
      usageRetryDay: "2026-11-27",
      sentDay: "2026-11-27",
      pendingHeartbeat,
    });
    writeFileSync(
      path.join(dir, "state.json"),
      JSON.stringify({
        ...state,
        heartbeatDay: "yesterday",
        usageDay: "2026/11/26",
        usageRetryDay: "today",
        sentDay: 3,
        // 待定的只能是心跳，字段照样按白名单校验
        pendingHeartbeat: event(),
      }),
    );
    const read = readTelemetryState(dir).state;
    expect(read).not.toHaveProperty("heartbeatDay");
    expect(read).not.toHaveProperty("usageDay");
    expect(read).not.toHaveProperty("usageRetryDay");
    expect(read).not.toHaveProperty("sentDay");
    expect(read).not.toHaveProperty("pendingHeartbeat");
  });

  it("previews the pending heartbeat with active set from whether anyone has spoken that day", () => {
    const dir = tempDir();
    const { state } = readTelemetryState(dir);
    appendTelemetryEvents(dir, [event()]);
    const pendingHeartbeat = sanitized(event({ rooms: "1", active: "no" }, "heartbeat"));
    expect(telemetryOutbox(dir, state).map((item) => item.event)).toEqual(["feature_first_used"]);
    const outbox = (activeDay?: string) =>
      telemetryOutbox(dir, { ...state, pendingHeartbeat, ...(activeDay ? { activeDay } : {}) });
    expect(outbox().map((item) => [item.event, item.props.active])).toEqual([
      ["feature_first_used", undefined],
      ["heartbeat", "no"],
    ]);
    expect(outbox("2026-11-27").at(-1)!.props.active).toBe("no");
    expect(outbox("2026-11-28").at(-1)!.props.active).toBe("yes");
  });

  it("starts over with a fresh random ID when the state file is missing or corrupted", () => {
    const dir = tempDir();
    expect(readTelemetryState(dir).stored).toBe(false);
    writeFileSync(path.join(dir, "state.json"), "{ not json");
    const { state, stored } = readTelemetryState(dir);
    expect(stored).toBe(false);
    expect(state.installId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
