import { expect, type Page } from "@playwright/test";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { localAgentStatus, ownerFetch } from "./flows.js";

// 只替换模型。由成品 Server 启动自己的 Bee，经 codemode 的 WASM 沙箱调用真实 stdio MCP。
const mcp = `
import { createInterface } from "node:readline";
for await (const line of createInterface({input: process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === "initialize") result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "probe", version: "1" }
  };
  if (method === "tools/list") result = {
    tools: [{ name: "answer", description: "Answer", inputSchema: { type: "object" } }]
  };
  if (method === "tools/call" && params.name === "answer")
    result = { content: [{type: "text", text: "probe-" + 6 * 7}] };
  process.stdout.write(JSON.stringify({jsonrpc:"2.0", id, result}) + "\\n");
}
`;

export async function checkBee(page: Page, home: string): Promise<void> {
  let result: boolean | undefined;
  const model = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions") return response.writeHead(404).end();
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
    const last = messages.at(-1);
    const calling = last?.role !== "tool";
    if (!calling) result = JSON.stringify(last.content).includes("probe-42");
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta: unknown, finish: string | null) => {
      response.write(
        "data: " +
          JSON.stringify({
            id: "release",
            object: "chat.completion.chunk",
            model: "probe",
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n",
      );
    };
    send({ role: "assistant" }, null);
    if (calling) {
      send(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_probe",
              type: "function",
              function: {
                name: "codemode",
                arguments: JSON.stringify({ code: "return await tools.mcp__probe__answer({});" }),
              },
            },
          ],
        },
        null,
      );
    } else send({ content: result ? "release-bee-ok" : "release-bee-failed" }, null);
    send({}, calling ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const name = "release-bee";
  let id: string | undefined;
  try {
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("Missing model port");
    mkdirSync(home, { recursive: true });
    const config = (file: string, value: unknown) =>
      writeFileSync(path.join(home, file), JSON.stringify(value));
    config("auth.json", { custom: { type: "api_key", key: "local-test" } });
    config("models.json", {
      providers: {
        custom: {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          models: [{ id: "probe" }],
        },
      },
    });
    config("settings.json", { defaultProvider: "custom", defaultModel: "probe" });
    writeFileSync(path.join(home, "probe.mjs"), mcp);
    config("mcp.json", {
      mcpServers: { probe: { command: process.execPath, args: [path.join(home, "probe.mjs")] } },
    });
    const cwd = path.join(home, "workspace");
    mkdirSync(cwd);
    const created = await ownerFetch(page, "/api/local/agents", {
      method: "POST",
      body: { name, provider: "bee", model: "custom/probe", access: "workspace", cwd },
    });
    expect(created.status).toBe(201);
    id = (created.body as { agent: { id: string } }).agent.id;
    await expect.poll(() => localAgentStatus(page, name), { timeout: 45_000 }).toBe("running");
    await expect(page.locator(".side-panel, aside").getByText(name).first()).toBeVisible({
      timeout: 30_000,
    });
    await page
      .locator(".composer-input textarea, .composer-input [contenteditable=true]")
      .first()
      .fill(`@${name} answer`);
    await page.locator(".composer-send").click();
    await expect
      .poll(() => result, {
        timeout: 45_000,
        message: "Bee must receive probe-42 from the MCP tool",
      })
      .toBe(true);
    await expect(page.getByText("release-bee-ok", { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    model.closeAllConnections();
    model.close();
    if (id) {
      const removed = await ownerFetch(page, `/api/local/agents/${id}`, { method: "DELETE" });
      expect(removed.status).toBe(204);
    }
  }
}
