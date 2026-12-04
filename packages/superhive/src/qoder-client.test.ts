import { describe, expect, it, vi } from "vitest";
import { createQoderResponder, qoderArgs, qoderAuthHint } from "./qoder-client.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "qoder-agent",
  token: "test-token",
};

describe("Qoder ACP profile", () => {
  it("passes the permission mode explicitly so settings.json cannot loosen it", () => {
    expect(qoderArgs("read-only")).toEqual(["--acp", "--permission-mode", "default"]);
    expect(qoderArgs("workspace", "performance")).toEqual([
      "--acp",
      "--permission-mode",
      "default",
      "--model",
      "performance",
    ]);
    expect(qoderArgs("full")).toEqual(["--acp", "--permission-mode", "bypass_permissions"]);
  });

  it("tells people how to sign in to the right edition", () => {
    expect(qoderAuthHint("qoder")).toContain("qodercli login");
    expect(qoderAuthHint("qodercn")).toContain("qoderclicn login");
    expect(qoderAuthHint("qodercn")).toContain("QODERCN_PERSONAL_ACCESS_TOKEN");
  });

  it("reports a missing sign-in without retrying", async () => {
    const createTransport = vi.fn((): StdioTransport => {
      let emit: (line: string) => void = () => undefined;
      return {
        write: (line) => {
          const message = JSON.parse(line);
          const answer = (body: Record<string, unknown>) =>
            queueMicrotask(() => emit(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body })));
          if (message.method === "initialize")
            answer({ result: { protocolVersion: 1, authMethods: [{ id: "qodercli-login" }] } });
          if (message.method === "session/new")
            answer({
              error: {
                code: -32000,
                message: "Authentication required: Authentication is required.",
              },
            });
        },
        onLine: (listener) => {
          emit = listener;
        },
        onExit: () => undefined,
        kill: () => undefined,
      };
    });
    const responder = createQoderResponder(
      { edition: "qodercn", command: "qoderclicn", cwd: "/workspace", hive },
      { createTransport },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      "Qoder 国内版 还没有登录：在这台电脑的终端运行 qoderclicn login",
    );
    expect(createTransport.mock.calls[0]!.slice(0, 2)).toEqual([
      "qoderclicn",
      ["--acp", "--permission-mode", "default"],
    ]);
    await responder.close();
  });
});
