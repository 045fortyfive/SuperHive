import { describe, expect, it } from "vitest";
import type { MetaResponse } from "@superhive/protocol";
import { agentCommandFor, guestAgentCommand } from "./agent-setup";

const base =
  "npx --yes superhive@latest join --server http://10.0.0.2:8787 --room kx001 --name caibao-claude --token abc";

describe("guestAgentCommand", () => {
  it("adds the runtime and --background so closing the terminal keeps it online", () => {
    expect(guestAgentCommand(base, "claude")).toBe(
      "npx --yes superhive@latest join --provider claude --server http://10.0.0.2:8787 --room kx001 --name caibao-claude --token abc --background",
    );
  });

  it("keeps an explicit runtime and doesn't add --background twice", () => {
    const command = `${base} --provider agy --background`;
    expect(guestAgentCommand(command, "claude")).toBe(command);
  });

  it("configures OpenClaw's MCP", () => {
    expect(guestAgentCommand(base, "openclaw")).toContain("--openclaw-configure-mcp --background");
  });
});

describe("agentCommandFor", () => {
  const device: MetaResponse = {
    name: "Hive",
    roomId: "general",
    httpUrl: "http://localhost:8787",
    wsUrl: "ws://localhost:8787/ws",
    mcpUrl: "http://localhost:8787/mcp",
  };
  const meta: MetaResponse = { ...device, agentCommand: "hive join --name my-agent" };
  it("keeps a leading dash in the name and never builds a command without a base", () => {
    const draft = { name: "-helper", roomId: "general", identity: "测试" };
    expect(agentCommandFor(meta, "claude", "rd", "full", undefined, draft)).toContain(
      "--name=-helper ",
    );
    expect(agentCommandFor(device, "claude", "rd", "full", undefined, draft)).toBe("");
  });
  it("only adds a shell-safe room persona when filled in", () => {
    const command = (identity: string) =>
      agentCommandFor(meta, "claude", "rd", "read-only", undefined, {
        name: "Worker",
        roomId: "test_room-1",
        identity,
      });
    expect(command(" ")).toBe("hive join --provider claude --name Worker --access read-only");
    const withIdentity = command("  负责测试\n \"$HOME\" & '中文' 🐝 ");
    expect(withIdentity).toMatch(
      /^hive join --provider claude --name Worker --access read-only --room-persona=test_room-1:[A-Za-z0-9_-]+$/,
    );
    expect(Buffer.from(withIdentity.split(":")[1]!, "base64url").toString()).toBe(
      "负责测试 \"$HOME\" & '中文' 🐝",
    );
    expect(
      agentCommandFor(meta, "claude", "rd", "full", undefined, {
        name: "bad name",
        roomId: "general",
        identity: "测试",
      }),
    ).toBe("");
    expect(
      agentCommandFor(meta, "claude", "rd", "full", undefined, {
        name: "Worker",
        roomId: "bad room",
        identity: "测试",
      }),
    ).toBe("");
  });
});
