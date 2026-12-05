import { describe, expect, it } from "vitest";
import { CliVersionGate, cliTooOldMessage, isGatedCli } from "./cli-version-gate.js";
import { AgentNonRetryableError, type AgentResponder } from "./responder.js";

function inner(steer?: boolean): AgentResponder & { replies: number; closed: boolean } {
  const responder = {
    replies: 0,
    closed: false,
    reply: async () => {
      responder.replies += 1;
      return { text: "ok" };
    },
    close: async () => {
      responder.closed = true;
    },
    ...(steer ? { steer: async () => true } : {}),
  };
  return responder;
}

describe("CliVersionGate", () => {
  it("gates the runtimes with a floor except Codex, which checks itself", () => {
    expect(["kimi", "qwen", "codebuddy", "kiro"].every(isGatedCli)).toBe(true);
    expect(["codex", "claude", "bee", "toString"].some(isGatedCli)).toBe(false);
  });

  it("refuses a turn on a too-old CLI with how to upgrade, then lets it through once upgraded", async () => {
    const versions = ["kiro-cli 3.8.2"];
    const current = inner();
    const gate = new CliVersionGate(current, {
      provider: "kiro",
      label: "Kiro",
      command: "kiro-cli",
      cwd: "/w",
      initial: "kiro-cli 3.0.9\n",
      probe: async () => versions.shift(),
    });
    const refused = gate.reply({ instructions: "", prompt: "hi" });
    await expect(refused).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(refused).rejects.toThrow(
      "Kiro 的版本是 3.0.9，Hive 需要 3.1.0 或更新。在这台电脑的终端运行 kiro-cli update 升级",
    );
    expect(current.replies).toBe(0);
    // 不缓存「太旧」：下一轮重新看，升级了就照常回复，之后不再每轮跑 --version
    await expect(gate.reply({ instructions: "", prompt: "hi" })).resolves.toEqual({ text: "ok" });
    await expect(gate.reply({ instructions: "", prompt: "hi" })).resolves.toEqual({ text: "ok" });
    expect(current.replies).toBe(2);
    expect(versions).toEqual([]);
  });

  it("doesn't block when the version can't be read", async () => {
    const current = inner();
    const gate = new CliVersionGate(current, {
      provider: "qwen",
      label: "Qwen Code",
      command: "qwen",
      cwd: "/w",
      probe: async () => undefined,
    });
    await expect(gate.reply({ instructions: "", prompt: "hi" })).resolves.toEqual({ text: "ok" });
  });

  it("keeps steer only when the wrapped runtime can steer, and closes it", async () => {
    const options = { provider: "kimi", label: "Kimi Code", command: "kimi", cwd: "/w" } as const;
    expect(new CliVersionGate(inner(), options).steer).toBeUndefined();
    const steering = new CliVersionGate(inner(true), options);
    await expect(steering.steer?.("more")).resolves.toBe(true);
    const current = inner();
    await new CliVersionGate(current, options).close();
    expect(current.closed).toBe(true);
  });

  it("names the upgrade command of each runtime", () => {
    const gap = { required: "2.5.0", current: "2.4.1" };
    expect(cliTooOldMessage("kimi", "Kimi Code", gap)).toContain("kimi upgrade --yes");
    expect(cliTooOldMessage("codebuddy", "CodeBuddy", gap)).toContain("codebuddy update");
    expect(cliTooOldMessage("qwen", "Qwen Code", gap)).toContain("qwen update");
  });
});
