/**
 * 可选的真实 CLI 兼容性检查。仓库根目录执行
 * pnpm --filter superhive exec tsx ../../scripts/codex-app-server.smoke.ts
 * 使用独立 CODEX_HOME、回环 Responses 和 MCP 服务，不需要已登录的账号。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  CodexAppServerResponder,
  spawnAppServerTransport,
} from "../packages/superhive/src/codex-app-server-client.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  type AgentReplyInput,
} from "../packages/superhive/src/responder.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "superhive-codex-")));
const requests: { model: string; effort?: string }[] = [];
const toolResults = new Map<string, unknown>();
const exits: Promise<void>[] = [];
let answerPhase = "final_answer";
let zeroTotal = false;
let formResult: unknown;
let finishForm: (() => void) | undefined;
let interrupt: AbortController | undefined;
let retired = 0;
let threadId: string | undefined;
let responder: CodexAppServerResponder | undefined;

function mcp(body: any, res: ServerResponse) {
  if (body.method === "tools/call") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data: object) =>
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...data })}\n\n`);
    finishForm = () => {
      send({ id: body.id, result: { content: [{ type: "text", text: "form received" }] } });
      res.end();
    };
    send({
      id: "form",
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Choose an environment",
        requestedSchema: {
          type: "object",
          required: ["target"],
          properties: { target: { type: "string", enum: ["test", "local"] } },
        },
      },
    });
    return;
  }
  if (body.id === "form") {
    formResult = body.result;
    res.writeHead(202).end();
    finishForm?.();
    return;
  }
  if (body.id == null) {
    res.writeHead(202).end();
    return;
  }
  const result =
    body.method === "initialize"
      ? {
          protocolVersion: body.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1.0" },
        }
      : body.method === "tools/list"
        ? {
            tools: [
              {
                name: "hive_probe",
                description: "local fixture",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          }
        : {};
  res
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
}

function output(n: number) {
  const call = (name: string, args: object, namespace?: string) => ({
    type: "function_call",
    id: `fc_${n}`,
    call_id: `call_${n}`,
    name,
    namespace,
    arguments: JSON.stringify(args),
  });
  if (n === 1)
    return call(
      "request_user_input",
      {
        questions: [
          {
            id: "color",
            header: "Palette",
            question: "Choose a color",
            options: [
              { label: "Blue", description: "Cool" },
              { label: "Red", description: "Warm" },
            ],
          },
        ],
      },
      "message_user",
    );
  if (n === 2)
    return call("request_permissions", {
      permissions: { file_system: { read: [root] } },
      reason: "Local fixture",
    });
  if (n === 3) return call("hive_probe", {}, "mcp__hive");
  if (!answerPhase) return;
  return {
    type: "message",
    id: `msg_${n}`,
    role: "assistant",
    phase: answerPhase,
    status: "completed",
    content: [{ type: "output_text", text: "fixture", annotations: [] }],
  };
}

const server = createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (req.url === "/mcp") return mcp(body, res);
  if (req.url !== "/v1/responses") {
    res.writeHead(404).end();
    return;
  }
  for (const item of body.input) {
    if (item.type !== "function_call_output" || !["call_1", "call_2"].includes(item.call_id))
      continue;
    try {
      toolResults.set(item.call_id, JSON.parse(item.output));
    } catch {
      // 断言在调用完成后做，异常也走服务和进程的清理流程。
    }
  }
  const n = requests.push({ model: body.model, effort: body.reasoning?.effort });
  if (interrupt) {
    interrupt.abort();
    return;
  }
  const id = `resp_${n}`;
  const item = output(n);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("response.created", { response: { id, status: "in_progress" } });
  if (item?.type === "message") {
    send("response.output_item.added", {
      item: { ...item, status: "in_progress", content: [] },
      output_index: 0,
    });
    send("response.output_text.delta", {
      delta: "fixture",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
    });
  }
  if (item) send("response.output_item.done", { item, output_index: 0 });
  send("response.completed", {
    response: {
      id,
      status: "completed",
      output: item ? [item] : [],
      usage: {
        input_tokens: n * 50,
        output_tokens: 4,
        total_tokens: zeroTotal ? 0 : n * 50 + 4,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });
  res.end();
});

function open(url: string, compact = false) {
  return new CodexAppServerResponder(
    {
      command: "codex",
      access: "workspace",
      cwd: root,
      hive: { serverUrl: url, token: "fixture", roomId: "fixture", username: "fixture" },
      log: () => {},
    },
    {
      requestTimeoutMs: 10000,
      idleTimeoutMs: 125,
      createTransport(command, args, options) {
        const flags = compact ? [...args, "-c", "model_auto_compact_token_limit=100"] : args;
        const transport = spawnAppServerTransport(command, flags, {
          ...options,
          env: { ...options.env, CODEX_HOME: root, OPENAI_API_KEY: "", CODEX_API_KEY: "" },
        });
        exits.push(new Promise((resolve) => transport.onExit(() => resolve())));
        return {
          ...transport,
          kill() {
            retired++;
            transport.kill();
          },
        };
      },
    },
  );
}

async function check(url: string) {
  responder = open(url);
  const questions: string[] = [];
  const grants: string[] = [];
  const ask = (options: Partial<AgentReplyInput> = {}) =>
    responder!.reply({
      instructions: "Local CLI compatibility test",
      prompt: "fixture",
      ...(threadId ? { threadId } : {}),
      onSession: (id) => {
        if (!threadId) threadId = id;
      },
      signal: AbortSignal.timeout(20000),
      askHuman: async (q) => {
        questions.push(q.tool);
        return q.choices?.[0];
      },
      requestApproval: async (q) => {
        grants.push(q.tool);
        return q.tool === "permissions" && q.detail?.split("\n").includes(`读取 ${root}`) === true;
      },
      ...options,
    });
  const first = await ask();
  assert.deepEqual(questions, ["Codex", "mcp:hive"]);
  assert.deepEqual(grants, ["permissions"]);
  assert.deepEqual(toolResults.get("call_1"), { answers: { color: { answers: ["Blue"] } } });
  assert.deepEqual(toolResults.get("call_2"), {
    permissions: { network: null, file_system: { read: [root] } },
    scope: "turn",
  });
  assert.deepEqual(formResult, { action: "accept", content: { target: "test" } });
  assert.equal(first.usage?.requests, 4);
  assert.equal(first.usage?.inputTokens, 500);
  const normal = async (options: Partial<AgentReplyInput> = {}) => {
    const count = requests.length;
    const reply = await ask(options);
    assert.equal(reply.threadId, threadId);
    assert.equal(reply.text, "fixture");
    assert.equal(requests.length, count + 1);
    assert.deepEqual(requests.at(-1), {
      model: options.model ?? "hive-custom",
      effort: options.effort,
    });
    assert.equal(reply.usage?.requests, 1);
    assert.equal(reply.usage?.inputTokens, requests.length * 50);
  };
  const temporary = { model: "hive-temp", effort: "high" };
  await normal(temporary);
  await normal();
  // 网关临时将单次总数置零时，CLI 的累计总数不变，但分项照常增长。
  zeroTotal = true;
  await normal();
  zeroTotal = false;
  await normal(temporary);
  for (let i = 0; i < 10; i++) {
    const previous = retired;
    for (let j = 0; j < 100 && previous === retired; j++) await delay(30);
    assert.ok(retired > previous, "Expected the idle CLI to retire");
    await normal();
    await normal();
  }
  await normal(temporary);
  await responder.close();
  responder = open(url);
  await normal();
  for (answerPhase of ["commentary", "partial_answer", ""]) {
    const count = requests.length;
    await assert.rejects(ask(), (e) => e instanceof AgentExecutionUncertainError && e.settled);
    assert.equal(requests.length, count + 1);
  }
  answerPhase = "final_answer";
  await normal();
  interrupt = new AbortController();
  await assert.rejects(
    ask({ signal: AbortSignal.any([interrupt.signal, AbortSignal.timeout(20000)]) }),
    AgentCancelledError,
  );
  assert.ok(interrupt.signal.aborted);
  interrupt = undefined;
  await normal();

  // 先冷续接，再在同一进程压缩。每轮只算实际发到回环服务的压缩和回答两次请求。
  await responder.close();
  responder = open(url, true);
  const compressed = async () => {
    const count = requests.length;
    const reply = await ask();
    assert.equal(reply.threadId, threadId);
    assert.equal(reply.compacted, true);
    assert.equal(reply.text, "fixture");
    assert.equal(requests.length, count + 2);
    assert.equal(reply.usage?.requests, 2);
    assert.equal(reply.usage?.inputTokens, (count + 1) * 50 + (count + 2) * 50);
    assert.equal(reply.usage?.outputTokens, 8);
  };
  await compressed();
  await compressed();
  // 同一轮里压缩和回答都返回零总数，也要分别计入一次。
  zeroTotal = true;
  await compressed();
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(
    join(root, "config.toml"),
    `model = "hive-custom"
model_provider = "fixture"
cli_auth_credentials_store = "file"
check_for_update_on_startup = false
[features]
default_mode_request_user_input = true
request_permissions_tool = true
[analytics]
enabled = false
[model_providers.fixture]
name = "Local fixture"
base_url = "${url}/v1"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
`,
  );
  await check(url);
  process.stdout.write(
    `Codex app-server smoke passed (${requests.length} loopback model requests).\n`,
  );
} finally {
  await responder?.close();
  server.close();
  server.closeAllConnections();
  await Promise.all(exits);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
