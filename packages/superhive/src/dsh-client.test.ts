import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDshResponder,
  dshArgs,
  dshDecidePermission,
  dshEnv,
  dshHivePatch,
  dshPermissionMode,
  DSH_MODEL_IDS,
  writeDshHivePatch,
} from "./dsh-client.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "dsh-agent",
  token: "test-token",
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dsh ACP profile", () => {
  it("maps Hive access to dsh's sandbox modes", () => {
    expect(dshPermissionMode("read-only")).toBe("read-only");
    expect(dshPermissionMode("workspace")).toBe("workspace-write");
    expect(dshPermissionMode("full")).toBe("danger-full-access");
  });

  it("writes a patch that pins the permission preset and turns off the session-log upload", () => {
    const patch = dshHivePatch("workspace");
    expect(patch).toContain("- id: session-log-deepseek\n  config:\n    enabled: false");
    expect(patch).toContain(
      "    presets:\n      workspace-write:\n        sandbox: workspace-write\n        approval: ask\n    defaultPreset: workspace-write",
    );
    // 只留 Hive 这一档：dsh 网页里设的默认预设顶不掉
    expect(patch).not.toContain("danger-full-access");
    expect(dshHivePatch("full")).toContain("approval: never");
  });

  it("keeps the patch under the Hive home and rewrites it only when it changes", () => {
    const home = mkdtempSync(path.join(tmpdir(), "dsh-patch-"));
    dirs.push(home);
    const file = writeDshHivePatch("read-only", home);
    expect(file).toBe(path.join(home, "runtimes", "dsh", "hive-read-only.yml"));
    expect(readFileSync(file, "utf8")).toBe(dshHivePatch("read-only"));
    const written = statSync(file).mtimeMs;
    expect(writeDshHivePatch("read-only", home)).toBe(file);
    expect(statSync(file).mtimeMs).toBe(written);
    expect(dshArgs(file)).toEqual(["--profile", "acp", "--patch", file]);
  });

  it("turns telemetry off unless the person already chose a mode", () => {
    expect(dshEnv("read-only", {})).toEqual({
      DSH_PERMISSION_MODE: "read-only",
      DSH_TELEMETRY_MODE: "DISABLED",
    });
    expect(dshEnv("full", { DSH_TELEMETRY_MODE: "FEEDBACK_ONLY" })).toEqual({
      DSH_PERMISSION_MODE: "danger-full-access",
      DSH_TELEMETRY_MODE: "FEEDBACK_ONLY",
    });
  });

  it("writes dsh's JSON model values as provider/model", () => {
    expect(DSH_MODEL_IDS.fromAcp('["deepseek-official","deepseek-v4-flash"]')).toBe(
      "deepseek-official/deepseek-v4-flash",
    );
    expect(DSH_MODEL_IDS.fromAcp("plain")).toBe("plain");
    expect(DSH_MODEL_IDS.toAcp("zhipu-coding/glm-5.1")).toBe('["zhipu-coding","glm-5.1"]');
    // 模型名里还有斜杠的（openrouter/x/y）：只在第一个斜杠处分开
    expect(DSH_MODEL_IDS.toAcp("openrouter/moonshotai/kimi-k2")).toBe(
      '["openrouter","moonshotai/kimi-k2"]',
    );
    expect(DSH_MODEL_IDS.toAcp('["a","b"]')).toBe('["a","b"]');
    expect(DSH_MODEL_IDS.toAcp("noslash")).toBe("noslash");
  });

  it("only full access lets a sandbox escalation through", () => {
    expect(dshDecidePermission("read-only")).toBe("reject");
    expect(dshDecidePermission("workspace")).toBe("reject");
    expect(dshDecidePermission("full")).toBe("allow");
  });

  it("starts `dsh --profile acp` with the Hive patch and sandbox env", async () => {
    const createTransport = vi.fn((): StdioTransport => ({
      write: () => undefined,
      onLine: () => undefined,
      onExit: () => undefined,
      kill: () => undefined,
    }));
    const responder = createDshResponder(
      { command: "dsh", cwd: "/workspace", hive, access: "workspace" },
      { createTransport, requestTimeoutMs: 1 },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow();
    const [command, args, options] = createTransport.mock.calls[0] as unknown as [
      string,
      string[],
      { cwd: string; env: Record<string, string> },
    ];
    expect(command).toBe("dsh");
    expect(args.slice(0, 3)).toEqual(["--profile", "acp", "--patch"]);
    expect(args[3]).toMatch(/runtimes[/\\]dsh[/\\]hive-workspace\.yml$/);
    expect(options.env.DSH_PERMISSION_MODE).toBe("workspace-write");
  });
});
