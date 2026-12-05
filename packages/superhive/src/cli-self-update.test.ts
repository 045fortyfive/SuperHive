import { describe, expect, it } from "vitest";
import { noSelfUpdateEnv } from "./cli-self-update.js";

describe("noSelfUpdateEnv", () => {
  it("turns off the self-updates that swap a CLI under a running agent", () => {
    expect(noSelfUpdateEnv("kimi", {})).toEqual({
      KIMI_CODE_NO_AUTO_UPDATE: "1",
      KIMI_CLI_NO_AUTO_UPDATE: "1",
    });
    expect(noSelfUpdateEnv("grok", {})).toEqual({ GROK_DISABLE_AUTOUPDATER: "1" });
    // agy 只认小写的 true，1 不算
    expect(noSelfUpdateEnv("agy", {})).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  });

  it("leaves Claude's and Copilot's switches alone (they also stop plugin updates)", () => {
    for (const provider of [
      "claude",
      "copilot",
      "codex",
      "gemini",
      "opencode",
      "omp",
      "qoder",
      "dsh",
      "bee",
    ])
      expect(noSelfUpdateEnv(provider, {})).toEqual({});
  });

  it("follows the person's own setting for that runtime, even one that keeps updates on", () => {
    expect(noSelfUpdateEnv("kimi", { KIMI_CLI_NO_AUTO_UPDATE: "0" })).toEqual({});
    expect(noSelfUpdateEnv("grok", { GROK_DISABLE_AUTOUPDATER: "" })).toEqual({});
    expect(noSelfUpdateEnv("grok", { KIMI_CODE_NO_AUTO_UPDATE: "0" })).toEqual({
      GROK_DISABLE_AUTOUPDATER: "1",
    });
  });
});
