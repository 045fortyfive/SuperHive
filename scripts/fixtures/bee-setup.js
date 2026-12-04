/* global window, location, URL, URLSearchParams, Response */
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
// ?node=old 假装跑 Agent 的 Node 太旧（Bee 卡片标「跑不起来」）。
(() => {
  const params = new URLSearchParams(location.search);
  const start = params.get("bee") ?? "empty";
  // key、models、ready 用哪家（默认 DeepSeek；anthropic 模型多，下拉里有过滤框）
  const chosen = params.get("provider") ?? "deepseek";
  const nodeGap = params.get("node") === "old" ? { required: "22.19.0", current: "20.18.1" } : null;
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
  const state = (window.__bee = {
    provider: start === "empty" ? null : start === "custom" ? "custom" : chosen,
    keys: start === "models" || start === "ready" ? { [chosen]: `sk-${chosen[0]}••••6789` } : {},
    urls: {},
    model: start === "ready" ? (MODELS[chosen]?.[0]?.id ?? null) : null,
    thinking: null,
  });
  const versions = {
    codex: "codex-cli 0.173.0",
    claude: "2.1.332 (Claude Code)",
    copilot: "GitHub Copilot CLI 1.0.119.",
    opencode: "1.19.6",
    omp: "omp/19.4.1",
    gemini: "0.72.0",
    agy: "1.5.22",
    grok: "grok 1.0.98 (11c359439e88)",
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
      supported: false,
      file: "",
      canToggle: false,
      servers: [],
      note: "内置的 Bee 只连 Hive 自己的 MCP，不连第三方 MCP 服务。",
    },
    prompt: { id: "prompt", path: "~/.superhive/bee/AGENTS.md", format: "markdown", exists: false },
    rawFiles: [
      { id: "settings", path: "~/.superhive/bee/settings.json", format: "json", exists: true },
      { id: "models", path: "~/.superhive/bee/models.json", format: "json", exists: false },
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
    status: nodeGap ? "broken" : "ok",
    version: "1.8.0",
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
          { provider: "bee", command: "", installed: !nodeGap, version: "1.8.0" },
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
