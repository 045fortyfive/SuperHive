import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AGENT_CLI_MIN_VERSIONS,
  AGENT_CLI_UPGRADE_COMMANDS,
  agentCliVersionGap,
} from "./cli-min-versions.js";

describe("agentCliVersionGap", () => {
  it("is byte-for-byte the same as the copy in @superhive/protocol", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    expect(readFileSync(path.join(here, "cli-min-versions.ts"), "utf8")).toBe(
      readFileSync(path.join(here, "../../protocol/src/cli-min-versions.ts"), "utf8"),
    );
  });

  it("flags a CLI older than Hive's floor, reading the number out of --version's own wording", () => {
    expect(agentCliVersionGap("kimi", "kimi, version 2.4.9")).toEqual({
      required: "2.5.0",
      current: "2.4.9",
    });
    expect(agentCliVersionGap("kiro", "kiro-cli 3.0.12")).toEqual({
      required: "3.1.0",
      current: "3.0.12",
    });
    expect(agentCliVersionGap("codex", "codex-cli 0.104.3")).toEqual({
      required: "0.105.0",
      current: "0.104.3",
    });
  });

  it("lets the floor itself, newer versions and suffixed builds through", () => {
    expect(agentCliVersionGap("kimi", "2.5.0")).toBeUndefined();
    expect(agentCliVersionGap("qwen", "0.29.4")).toBeUndefined();
    expect(agentCliVersionGap("codebuddy", "2.189.0")).toBeUndefined();
    // 预发布、构建号后缀不看：0.16.0-preview.1 按 0.16.0 算
    expect(agentCliVersionGap("qwen", "0.16.0-preview.1")).toBeUndefined();
    expect(agentCliVersionGap("kiro", "kiro-cli 3.8.2")).toBeUndefined();
    // 比较按数字，不按字符串（0.105 > 0.99）
    expect(agentCliVersionGap("codex", "0.99.0")).toEqual({
      required: "0.105.0",
      current: "0.99.0",
    });
  });

  it("doesn't block what it can't judge: no floor, no version, or no number in it", () => {
    expect(agentCliVersionGap("claude", "0.0.1")).toBeUndefined();
    expect(agentCliVersionGap("kimi", null)).toBeUndefined();
    expect(agentCliVersionGap("kimi", "unknown")).toBeUndefined();
    expect(agentCliVersionGap("toString", "0.0.1")).toBeUndefined();
  });

  it("has an upgrade command for every floor", () => {
    expect(Object.keys(AGENT_CLI_UPGRADE_COMMANDS).sort()).toEqual(
      Object.keys(AGENT_CLI_MIN_VERSIONS).sort(),
    );
  });
});
