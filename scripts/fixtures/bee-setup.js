/* global window, location, URL, URLSearchParams, Response, setTimeout */
// 截图用的测试替身：内置的 Bee（接入向导第 1 步就地配置、设置 → Agent 运行时里的 Bee 卡片）。假装页面开在
// Server 所在电脑上，替换本机接口里 Bee 用到的那几个（会话、运行时检测、Agent CLI 列表、Bee 的配置、模型列表、
// 运行时密钥），保存只改页面里的 window.__bee，不写任何文件：
//   pnpm screenshot --url "$SANDBOX_URL/?bee=empty" --init-script scripts/fixtures/bee-setup.js \
//     --action 'click:.sidebar-agent-entry' --action 'click:[data-provider="bee"]' --action 'wait-for:.bee-setup'
// 地址加 ?bee= 选开始时的状态：
//   empty（默认） 还没选服务商
//   key          选了 DeepSeek、还没填 key
//   models       DeepSeek 填好了 key、还没选模型
//   ready        DeepSeek、key、模型都有了（向导里收成一行摘要）
//   custom       自定义 OpenAI 兼容地址，地址和 key 都没填
// ?provider=anthropic 让 key、models、ready 换成 Anthropic（16 个模型，模型下拉里有过滤框）。
// ?also=anthropic 另外几家也填好了 key（逗号分隔）：模型下拉里列出这几家的模型（和 pi 一样，默认服务商的在前）。
// 要看「未安装」一组时再叠加 scripts/fixtures/agent-setup.js（放在后面，它接管运行时检测，OpenClaw 没装）。
// ?node=old 假装跑 Agent 的 Node 太旧，?pi=missing 假装安装包里缺了随包的 pi：设置里的 Bee 卡片标「跑不起来」，
// 接入向导第 1 步的 Bee 照样在最上面一行、写明原因，不能选。
// Bee 的 MCP（设置 → Agent 运行时 → Bee → 配置 → MCP）：默认 5 个服务（连上的、要登录的、连不上的、停用的），
// 点「检查连接」过 1.2 秒回结果；?mcp=none 一个都没有，?mcp=errors 再加一个叫 hive 的和一条 pi 认不了的写法。
(() => {
  const params = new URLSearchParams(location.search);
  const start = params.get("bee") ?? "empty";
  // key、models、ready 用哪家（默认 DeepSeek；anthropic 模型多，下拉里有过滤框）
  const chosen = params.get("provider") ?? "deepseek";
  const nodeGap = params.get("node") === "old" ? { required: "22.19.0", current: "20.18.1" } : null;
  const piMissing = params.get("pi") === "missing";
  const beeVersion = piMissing ? null : "1.8.0";
  const beeUsable = !nodeGap && !piMissing;
  const PROVIDERS = [
    "anthropic",
    "openai",
    "openrouter",
    "deepseek",
    "moonshotai-cn",
    "moonshotai",
    "kimi-coding",
    "zai-coding-cn",
    "zai",
    "google",
    "xai",
    "mistral",
    "groq",
    "minimax-cn",
    "minimax",
    "custom",
  ];
  // pi 1.8.0 自带模型表里的真实条目（listPiModels 离线读出，deepseek 2 个、anthropic 16 个）；custom 是自定义地址 /models 的样子
  const MODELS = {
    deepseek: [
      {
        id: "deepseek-flash",
        label: "DeepSeek V4.1 Flash",
        contextWindow: 1000000,
        efforts: ["off", "low", "high", "max"],
      },
      {
        id: "deepseek-v4-pro",
        label: "DeepSeek V4 Pro",
        contextWindow: 1000000,
        efforts: ["off", "high", "max"],
      },
    ],
    anthropic: [
      {
        id: "claude-fable-5",
        label: "Claude Fable 5",
        contextWindow: 1000000,
        efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-fable-5-1",
        label: "Claude Fable 5.1",
        contextWindow: 1000000,
        efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-fable-5-2",
        label: "Claude Fable 5.2",
        contextWindow: 1000000,
        efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-haiku-4-5",
        label: "Claude Haiku 4.5 (latest)",
        contextWindow: 200000,
        efforts: ["off", "minimal", "low", "medium", "high"],
      },
      {
        id: "claude-haiku-4-5-20251001",
        label: "Claude Haiku 4.5",
        contextWindow: 200000,
        efforts: ["off", "minimal", "low", "medium", "high"],
      },
      {
        id: "claude-haiku-5-5",
        label: "Claude Haiku 5.5",
        contextWindow: 1000000,
        efforts: ["off", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-opus-4-5",
        label: "Claude Opus 4.5 (latest)",
        contextWindow: 200000,
        efforts: ["off", "minimal", "low", "medium", "high"],
      },
      {
        id: "claude-opus-4-5-20251101",
        label: "Claude Opus 4.5",
        contextWindow: 200000,
        efforts: ["off", "minimal", "low", "medium", "high"],
      },
      {
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        contextWindow: 1000000,
        efforts: ["off", "minimal", "low", "medium", "high", "max"],
      },
      {
        id: "claude-opus-4-7",
        label: "Claude Opus 4.7",
        contextWindow: 1000000,
        efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-opus-4-8",
        label: "Claude Opus 4.8",
        contextWindow: 1000000,
        efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-opus-5",
        label: "Claude Opus 5",
        contextWindow: 1000000,
        efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        contextWindow: 1000000,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        contextWindow: 1000000,
        efforts: ["off", "minimal", "low", "medium", "high", "max"],
      },
      {
        id: "claude-sonnet-5",
        label: "Claude Sonnet 5",
        contextWindow: 1000000,
        efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
        contextWindow: 1000000,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ],
    custom: [
      { id: "qwen3-coder-plus", efforts: ["off"] },
      { id: "glm-4.6", efforts: ["off"] },
    ],
  };
  const also = (params.get("also") ?? "").split(",").filter(Boolean);
  const state = (window.__bee = {
    provider: start === "empty" ? null : start === "custom" ? "custom" : chosen,
    keys: Object.fromEntries(
      [...(start === "models" || start === "ready" ? [chosen] : []), ...also].map((id) => [
        id,
        `sk-${id[0]}••••6789`,
      ]),
    ),
    urls: {},
    model: start === "ready" ? (MODELS[chosen]?.[0]?.id ?? null) : null,
    thinking: null,
    mcp: [],
  });
  const mcpMode = params.get("mcp") ?? "some";
  // 服务和「检查连接」的结果：名字、地址照 Hive 的 MCP 清单；工具数是这几个服务实际的数量
  const MCP_SERVERS = [
    {
      name: "chrome-devtools",
      transport: "stdio",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.14.0"],
      envKeys: [],
      enabled: true,
      check: { state: "connected", tools: 26 },
    },
    {
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
      envKeys: [],
      enabled: true,
      check: { state: "connected", tools: 2 },
    },
    {
      name: "notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      envKeys: [],
      enabled: true,
      check: { state: "needs-auth", tools: 0 },
    },
    {
      name: "figma",
      transport: "http",
      url: "http://127.0.0.1:3845/mcp",
      envKeys: [],
      enabled: true,
      check: { state: "failed", tools: 0, error: "fetch failed" },
    },
    {
      name: "memory",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory@2026.7.1"],
      envKeys: ["MEMORY_FILE_PATH"],
      enabled: false,
      check: { state: "disabled", tools: 0 },
    },
    ...(mcpMode === "errors"
      ? [
          {
            name: "hive",
            transport: "http",
            url: "http://127.0.0.1:8787/mcp",
            envKeys: [],
            enabled: true,
            check: { state: "reserved", tools: 0 },
          },
        ]
      : []),
  ];
  state.mcp = mcpMode === "none" ? [] : MCP_SERVERS.map((server) => ({ ...server }));
  const MCP_ERRORS =
    mcpMode === "errors"
      ? [
          '/Users/rd/.superhive/bee/mcp.json: server "jira": legacy SSE transport is not supported; use the streamable HTTP URL',
        ]
      : [];
  const versions = {
    codex: "codex-cli 0.173.0",
    claude: "2.1.332 (Claude Code)",
    copilot: "GitHub Copilot CLI 1.0.119.",
    opencode: "1.19.6",
    omp: "omp/19.4.1",
    gemini: "0.72.0",
    agy: "1.5.22",
    grok: "grok 1.0.98 (11c359439e88)",
    qoder: "1.1.106",
    qodercn: "1.1.106",
    kimi: "2.9.0",
    dsh: "0.2.2-rc.5",
    qwen: "0.29.4",
    codebuddy: "2.189.0",
    kiro: "kiro-cli 3.8.2",
    openclaw: "2026.11.30",
  };
  const names = {
    codex: "Codex",
    claude: "Claude Code",
    copilot: "GitHub Copilot CLI",
    opencode: "OpenCode",
    omp: "Oh My Pi",
    openclaw: "OpenClaw",
    gemini: "Gemini CLI",
    agy: "Antigravity CLI",
    grok: "Grok Build",
    qoder: "Qoder CLI",
    qodercn: "Qoder CLI (CN)",
    kimi: "Kimi Code",
    dsh: "DeepSeek Harness",
    qwen: "Qwen Code",
    codebuddy: "CodeBuddy Code",
    kiro: "Kiro CLI",
  };
  const field = (set, masked, location) => ({
    set,
    masked: set ? masked : null,
    editable: true,
    location,
  });
  const credentials = () => {
    const id = state.provider;
    if (!id)
      return {
        provider: "bee",
        files: ["~/.superhive/bee/auth.json", "~/.superhive/bee/models.json"],
        configured: false,
        note: "还没选服务商：在下面「服务商」里选一个，再填它的 API key。",
        effect: "nextTurn",
        baseUrl: field(false, null, "~/.superhive/bee/models.json"),
        apiKey: field(false, null, "~/.superhive/bee/auth.json"),
      };
    return {
      provider: "bee",
      files: ["~/.superhive/bee/auth.json", "~/.superhive/bee/models.json"],
      configured: true,
      providerId: id,
      effect: "nextTurn",
      baseUrl: field(
        Boolean(state.urls[id]),
        state.urls[id] &&
          state.urls[id].replace(/^(https?:\/\/[^/]{4})[^/]*([^/]{4})(\/.*)?$/, "$1••••$2/…"),
        `~/.superhive/bee/models.json → providers.${id}.baseUrl`,
      ),
      apiKey: field(
        Boolean(state.keys[id]),
        state.keys[id],
        `~/.superhive/bee/auth.json → ${id}.key`,
      ),
    };
  };
  const config = () => ({
    provider: "bee",
    credentials: credentials(),
    fields: [
      {
        id: "provider",
        group: "access",
        kind: "select",
        options: PROVIDERS,
        value: state.provider,
        editable: true,
        location: "~/.superhive/bee/settings.json → defaultProvider",
      },
      {
        id: "model",
        group: "access",
        kind: "model",
        value: state.provider && state.model ? `${state.provider}/${state.model}` : null,
        editable: true,
        location: "~/.superhive/bee/settings.json → defaultProvider + defaultModel",
      },
      {
        id: "thinking",
        group: "behavior",
        kind: "select",
        options: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        value: state.thinking,
        editable: true,
        location: "~/.superhive/bee/settings.json → defaultThinkingLevel",
      },
    ],
    mcp: {
      supported: true,
      file: "~/.superhive/bee/mcp.json",
      canToggle: true,
      canCheck: true,
      // 「检查连接」的结果只在替身里用，不在配置里
      servers: state.mcp.map((server) => {
        const view = { ...server };
        delete view.check;
        return view;
      }),
      note: "改了下一轮生效。只读档每次调用这些服务的工具都要人批准",
    },
    prompt: { id: "prompt", path: "~/.superhive/bee/AGENTS.md", format: "markdown", exists: false },
    rawFiles: [
      { id: "settings", path: "~/.superhive/bee/settings.json", format: "json", exists: true },
      { id: "models", path: "~/.superhive/bee/models.json", format: "json", exists: false },
      {
        id: "mcp",
        path: "~/.superhive/bee/mcp.json",
        format: "json",
        exists: state.mcp.length > 0,
      },
    ],
  });
  const result = () => ({ config: config(), agents: [] });
  const models = () => {
    const providers = [state.provider, ...Object.keys(state.keys)].filter(
      (id, index, all) => id && state.keys[id] && all.indexOf(id) === index,
    );
    return {
      provider: "bee",
      source: "runtime",
      efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      models: providers.flatMap((id) =>
        (MODELS[id] ?? []).map((model) => ({
          ...model,
          id: `${id}/${model.id}`,
          ...(id === state.provider && model.id === state.model ? { isDefault: true } : {}),
        })),
      ),
    };
  };
  const beeTool = () => ({
    tool: "bee",
    name: "Bee",
    package: "",
    status: beeUsable ? "ok" : "broken",
    version: beeVersion,
    installations: [],
    conflict: false,
    latest: null,
    updateAvailable: false,
    builtin: true,
    ...(nodeGap ? { nodeGap } : {}),
    agents: [],
  });
  const tool = (name) => ({
    tool: name,
    name: names[name],
    package: name,
    status: "ok",
    version: versions[name],
    installations: [
      {
        path: `/Users/rd/.nvm/versions/node/v22.12.0/bin/${name}`,
        realPath: `/Users/rd/.nvm/versions/node/v22.12.0/bin/${name}`,
        version: versions[name],
        runnable: true,
        source: "nvm",
        pathDefault: true,
      },
    ],
    conflict: false,
    latest: versions[name],
    updateAvailable: false,
    agents: [],
  });
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const body = (init) => {
    try {
      return JSON.parse(init.body ?? "{}");
    } catch {
      return {};
    }
  };
  const previous = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    if (url === "/api/local/session") {
      return json({ enabled: true, mode: "local", ownerToken: "fixture", hostLabel: "sandbox" });
    }
    if (url === "/api/local/agents" && method === "GET") return json({ agents: [] });
    if (url === "/api/local/providers") {
      return json({
        providers: [
          {
            provider: "bee",
            command: "",
            installed: beeUsable,
            version: beeVersion,
            ...(nodeGap ? { nodeGap } : {}),
          },
          ...Object.keys(versions).map((name) => ({
            provider: name,
            command: name,
            installed: true,
            version: versions[name],
          })),
        ],
      });
    }
    if (url === "/api/local/agent-clis" && method === "GET") {
      return json({ tools: [beeTool(), ...Object.keys(versions).map(tool)], job: null, jobs: [] });
    }
    if (url === "/api/local/agent-clis/current") return json({ job: null, jobs: [] });
    if (url === "/api/local/runtime-credentials" && method === "GET") {
      return json({ runtimes: [{ ...credentials(), agents: [] }] });
    }
    if (url === "/api/local/runtime-credentials/bee" && method === "PUT") {
      const input = body(init);
      const id = state.provider;
      if (id && input.apiKey) {
        const key = String(input.apiKey);
        state.keys[id] = key.length <= 12 ? "••••" : `${key.slice(0, 4)}••••${key.slice(-4)}`;
      }
      if (id && input.baseUrl) state.urls[id] = String(input.baseUrl);
      return json({ runtime: { ...credentials(), agents: [] } });
    }
    if (url === "/api/local/runtime-config/bee" && method === "GET") return json(result());
    if (url === "/api/local/runtime-config/bee/models") return json(models());
    if (url === "/api/local/runtime-config/bee/mcp/status" && method === "POST") {
      return new Promise((resolve) => setTimeout(resolve, 1200)).then(() =>
        json({
          status: {
            checkedAt: Date.now(),
            servers: state.mcp.map((server) => ({ name: server.name, ...server.check })),
            errors: MCP_ERRORS,
          },
        }),
      );
    }
    const toggle = /^\/api\/local\/runtime-config\/bee\/mcp\/([^/]+)\/toggle$/.exec(url);
    if (toggle && method === "POST") {
      const server = state.mcp.find((item) => item.name === decodeURIComponent(toggle[1]));
      if (server) {
        server.enabled = Boolean(body(init).enabled);
        server.check = server.enabled
          ? { state: "connected", tools: 9 }
          : { state: "disabled", tools: 0 };
      }
      return json(result());
    }
    const removed = /^\/api\/local\/runtime-config\/bee\/mcp\/([^/]+)$/.exec(url);
    if (removed && method === "DELETE") {
      state.mcp = state.mcp.filter((item) => item.name !== decodeURIComponent(removed[1]));
      return json(result());
    }
    if (url === "/api/local/runtime-config/bee/mcp" && method === "PUT") {
      const { name, server, previousName } = body(init);
      const old = state.mcp.find((item) => item.name === (previousName ?? name));
      const next = {
        name,
        transport: server.transport,
        ...(server.transport === "stdio"
          ? { command: server.command, args: server.args ?? [] }
          : { url: server.url }),
        envKeys: Object.keys(server.env ?? {}),
        enabled: server.enabled ?? true,
        check: { state: "connected", tools: 4 },
      };
      state.mcp = old
        ? state.mcp.map((item) => (item === old ? next : item))
        : [...state.mcp, next];
      return json(result());
    }
    if (url === "/api/local/runtime-config/bee/fields" && method === "PUT") {
      const { values = {} } = body(init);
      const entries = Object.entries(values).sort(([a], [b]) => (a === "model") - (b === "model"));
      for (const [key, value] of entries) {
        if (key === "provider") {
          if (value !== state.provider) state.model = null;
          state.provider = value;
        } else if (key === "model") {
          if (typeof value === "string" && value.includes("/")) {
            const slash = value.indexOf("/");
            state.provider = value.slice(0, slash);
            state.model = value.slice(slash + 1);
          } else state.model = value;
        } else if (key === "thinking") state.thinking = value;
      }
      return json(result());
    }
    return previous(input, init);
  };
})();
