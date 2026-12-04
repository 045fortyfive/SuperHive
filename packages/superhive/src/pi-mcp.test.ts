import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beeMcpStatus } from "./pi-mcp.js";

/** 不依赖任何包的最小 stdio MCP：回 initialize 和两个工具 */
const STDIO_SERVER = `
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1.0.0" } });
    } else if (message.method === "tools/list") {
      reply({ tools: [
        { name: "one", inputSchema: { type: "object" } },
        { name: "two", inputSchema: { type: "object" } },
      ] });
    } else {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
  }
});
`;

describe("beeMcpStatus", () => {
  let dir: string;
  let oauth: Server;
  let base: string;
  const saved = process.env.PI_CODING_AGENT_DIR;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "bee-mcp-status-"));
    writeFileSync(path.join(dir, "server.mjs"), STDIO_SERVER);
    // 要登录的远程服务：MCP 地址回 401，并按 RFC 9728 指出授权服务器（pi 据此判断要登录）
    oauth = createServer((request, response) => {
      const origin = `http://127.0.0.1:${(oauth.address() as AddressInfo).port}`;
      if (request.url?.startsWith("/.well-known/oauth-protected-resource")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }),
        );
        return;
      }
      if (request.url?.startsWith("/.well-known/oauth-authorization-server")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      response.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
      response.end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise<void>((resolve) => oauth.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(oauth.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    oauth.closeAllConnections();
    await new Promise((resolve) => oauth.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it("asks pi itself whether each server in Bee's mcp.json connects, and says why not", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const gone = `http://127.0.0.1:${(closed.address() as AddressInfo).port}/mcp`;
    await new Promise((resolve) => closed.close(resolve));
    writeFileSync(
      path.join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          tools: { command: process.execPath, args: [path.join(dir, "server.mjs")] },
          login: { url: `${base}/mcp` },
          gone: { url: gone, timeout: 5 },
          off: { command: process.execPath, args: ["-e", "process.exit(1)"], enabled: false },
          hive: { command: process.execPath, args: [path.join(dir, "server.mjs")] },
          legacy: { type: "sse", url: "https://x.example.com/sse" },
        },
      }),
    );
    const status = await beeMcpStatus({ dir, cwd: dir });
    const byName = Object.fromEntries(status.servers.map((server) => [server.name, server]));
    expect(byName.tools).toEqual({ name: "tools", state: "connected", tools: 2 });
    expect(byName.login).toMatchObject({ name: "login", state: "needs-auth", tools: 0 });
    expect(byName.gone).toMatchObject({ name: "gone", state: "failed", tools: 0 });
    expect(byName.gone?.error).toBeTruthy();
    expect(byName.off).toEqual({ name: "off", state: "disabled", tools: 0 });
    // hive 留给 Hive 自己：Bee 不加载，照实标出来
    expect(byName.hive).toEqual({ name: "hive", state: "reserved", tools: 0 });
    // pi 认不了的写法：原文照抄 pi 的说法
    expect(byName.legacy).toBeUndefined();
    expect(status.errors.join("\n")).toContain("legacy SSE transport is not supported");
    // 登录信息找的是 Bee 自己的目录，不是 ~/.pi/agent
    expect(process.env.PI_CODING_AGENT_DIR).toBe(dir);
  }, 60_000);

  it("says so when the bundled pi has no mcp command instead of guessing", async () => {
    await expect(beeMcpStatus({ dir, loadInternals: async () => ({}) })).rejects.toThrow(
      "找不到 mcp 命令",
    );
  });
});
