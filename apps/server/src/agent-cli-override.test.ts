import { describe, expect, it } from "vitest";
import { agentCliOverride, withServerPackage } from "./agent-cli-override.js";

describe("agentCliOverride", () => {
  it("is unset when the variable is missing or blank", () => {
    expect(agentCliOverride(undefined)).toBeUndefined();
    expect(agentCliOverride("  ")).toBeUndefined();
  });

  it("splits the JSON array into command and fixed args", () => {
    expect(
      agentCliOverride(
        '["/Applications/SuperHive.app/Contents/MacOS/SuperHive","--superhive-cli"]',
      ),
    ).toEqual({
      command: "/Applications/SuperHive.app/Contents/MacOS/SuperHive",
      args: ["--superhive-cli"],
    });
    expect(agentCliOverride('["node"]')).toEqual({ command: "node", args: [] });
  });

  it("rejects malformed values instead of silently falling back", () => {
    expect(() => agentCliOverride("node cli.js")).toThrow(/JSON array/);
    expect(() => agentCliOverride("[]")).toThrow(/non-empty/);
    expect(() => agentCliOverride('["node", 1]')).toThrow(/non-empty/);
    expect(() => agentCliOverride('{"command":"node"}')).toThrow(/non-empty/);
  });
});

describe("withServerPackage", () => {
  const server = { packageRoot: "/app/superhive", electron: true };

  it("points the desktop command (no cli entry in args) at the server's own superhive", () => {
    const packaged = { command: "/app/SuperHive", args: ["--superhive-cli"] };
    expect(withServerPackage(packaged, server)).toEqual({
      ...packaged,
      packageRoot: "/app/superhive",
      sameNodeAsServer: true,
    });
    // 开发时 Electron 多带一个应用目录
    const dev = {
      command: "/x/Electron",
      args: ["/repo/apps/desktop/.stage/app", "--superhive-cli"],
    };
    expect(withServerPackage(dev, server)).toMatchObject({ packageRoot: "/app/superhive" });
    // 不是 Electron 跑的 Server：Node 版本还是要问
    expect(
      withServerPackage(packaged, { ...server, electron: false }).sameNodeAsServer,
    ).toBeUndefined();
  });

  it("keeps a command that names its own cli entry as it is", () => {
    const node = { command: "/opt/node", args: ["/elsewhere/superhive/dist/cli.js"] };
    expect(withServerPackage(node, server)).toEqual(node);
  });
});
