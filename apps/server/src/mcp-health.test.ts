import { describe, expect, it } from "vitest";
import { McpHealthStore, mcpFingerprint, toHealth } from "./mcp-health.js";

describe("McpHealthStore", () => {
  it("survives a restart through the persistence and ignores garbage", () => {
    let saved: string | undefined;
    const persistence = { read: () => saved, write: (value: string) => void (saved = value) };
    const store = new McpHealthStore(persistence);
    const print = mcpFingerprint({ transport: "http", config: { url: "https://a" } });
    store.set("a", print, toHealth({ ok: false, problem: "auth", error: "401" }, 5));
    const again = new McpHealthStore(persistence);
    expect(again.get("a", [print])).toEqual({
      health: { ok: false, problem: "auth", reason: "401", checkedAt: 5 },
    });
    expect(again.get("a", ["other"])).toBeUndefined();
    // 要在浏览器里登录的：各 CLI 的登录状态一起存，重启后还在
    const signIn = {
      checkedAt: 6,
      providers: [
        { provider: "claude" as const, state: "ok" as const },
        { provider: "codex" as const, state: "needed" as const },
      ],
    };
    again.set("a", print, toHealth({ ok: false, problem: "auth", error: "401" }, 6), signIn);
    expect(new McpHealthStore(persistence).get("a", [print])?.signIn).toEqual(signIn);
    // 再测一次不需要登录了：旧的登录状态跟着去掉
    again.set("a", print, toHealth({ ok: true, tools: 3, tokens: 100 }, 7));
    expect(new McpHealthStore(persistence).get("a", [print])).toEqual({
      health: { ok: true, tools: 3, tokens: 100, checkedAt: 7 },
    });
    saved = "{not json";
    expect(new McpHealthStore(persistence).has("a")).toBe(false);
  });

  it("gives the same fingerprint regardless of key order and treats unclassified failures as failing to start", () => {
    expect(mcpFingerprint({ transport: "stdio", config: { command: "x", args: ["1"] } })).toBe(
      mcpFingerprint({ config: { args: ["1"], command: "x" }, transport: "stdio" }),
    );
    expect(toHealth({ ok: false, error: "x".repeat(400) }, 1)).toMatchObject({
      problem: "failed",
      reason: "x".repeat(300),
    });
  });
});
