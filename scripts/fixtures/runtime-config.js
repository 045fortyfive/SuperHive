/* global window, location, URL, URLSearchParams, Response, setTimeout */
// 截图用的测试替身：「Agent 运行时」里 Claude Code 的配置面板（接入、行为、MCP、技能、提示词、高级）。
// 沙箱里 /api/local/* 是关的，也不会碰这台电脑上真的 ~/.claude：地址、key、模型、MCP、技能都是造的。
// 和 local-agents.js、agent-clis.js 一起用，放在它们后面：
//   pnpm screenshot --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/agent-clis.js --init-script scripts/fixtures/runtime-config.js \
//     --url "$SANDBOX_URL/?clis=latest" --action settings:runtimes
// 查询参数：
//   cfg=unsaved（默认）：现在的地址和 key 不属于任何一套（和 rd #14551 截图里一样），cc-switch 有 5 套可导入
//   cfg=profiles：存了 4 套，其中一套在用；cfg=official：用官方订阅（已登录）；cfg=empty：没配地址和 key
//   cfgDelay=毫秒：CLI 检测和读配置都晚这么久才回来，用来截「正在加载」
(() => {
  const query = new URLSearchParams(location.search);
  const scene = query.get("cfg") ?? "unsaved";
  const delay = Number(query.get("cfgDelay") ?? 0);
  const json = (body, status = 200) =>
    new Promise((resolve) =>
      setTimeout(
        () =>
          resolve(
            new Response(JSON.stringify(body), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        0,
      ),
    );
  const later = (ms, make) => new Promise((resolve) => setTimeout(() => resolve(make()), ms));
  const body = (init) => JSON.parse(String(init.body ?? "{}"));
  const settings = "~/.claude/settings.json";
  const mask = (value) =>
    value.length <= 12 ? "••••" : `${value.slice(0, 5)}••••${value.slice(-4)}`;
  const maskUrl = (value) => {
    const url = new URL(value);
    const host = url.host;
    return `${url.protocol}//${host.slice(0, 4)}••••${host.slice(-4)}`;
  };

  const state = {
    baseUrl:
      scene === "official" || scene === "empty" ? null : "https://api-gateway.example-ai.com",
    apiKey: scene === "official" || scene === "empty" ? null : "sk-wq8Hn2KcLdTx0pR7vYdxKi",
    values: {
      model: "claude-opus-5-5",
      fableModel: "claude-fable-5-1[1M]",
      opusModel: "claude-opus-5-5",
      sonnetModel: "claude-sonnet-5-5",
      haikuModel: null,
      subagentModel: null,
      permissionMode: "bypassPermissions",
    },
    profiles:
      scene === "profiles"
        ? [
            {
              id: "p1",
              name: "公司网关",
              baseUrl: "https://api-gateway.example-ai.com",
              apiKey: "sk-wq8Hn2KcLdTx0pR7vYdxKi",
              source: "hive",
            },
            {
              id: "p2",
              name: "claude-opus-5",
              baseUrl: "https://relay.example.net/claude",
              apiKey: "sk-ant-4hY2mP9wQeR1tZ0aB3Lk",
              source: "cc-switch",
            },
            {
              id: "p3",
              name: "备用中转（香港）",
              baseUrl: "https://hk.proxy-example.org",
              apiKey: "sk-hk-8Jd2Kq0Pz5Wm1Xc7Vb9Na",
              source: "hive",
            },
            {
              id: "p4",
              name: "原配置",
              baseUrl: "https://old.example-ai.com",
              apiKey: "sk-old-1Aa2Bb3Cc4Dd5Ee6Ff",
              source: "current",
            },
          ]
        : [],
    official: scene === "official",
    mcp: [
      {
        name: "chrome-devtools",
        transport: "stdio",
        command: "npx",
        args: ["chrome-devtools-mcp@latest"],
        envKeys: [],
        enabled: true,
      },
      {
        name: "figma",
        transport: "http",
        url: "https://mcp.figma.com/mcp",
        envKeys: [],
        enabled: true,
      },
      {
        name: "lark",
        transport: "stdio",
        command: "lark-mcp",
        args: ["mcp", "-a", "cli_a1b2c3d4"],
        envKeys: ["LARK_APP_SECRET"],
        enabled: true,
      },
    ],
    prompt: "## 回复语言\n\n所有会话里，面向我的文字一律用中文。\n",
  };
  const ccProviders = [
    ["claude-opus-5", "https://relay.example.net/claude", "sk-ant-4hY2mP9wQeR1tZ0aB3Lk"],
    ["DeepSeek", "https://api.deepseek.com/anthropic", "sk-ds-9f8e7d6c5b4a3f2e1d0c"],
    ["Kimi K3", "https://api.moonshot.cn/anthropic", "sk-kimi-1q2w3e4r5t6y7u8i9o"],
    ["智谱 GLM-5", "https://open.bigmodel.cn/api/anthropic", "sk-glm-0p9o8i7u6y5t4r3e"],
    ["OpenRouter", "https://openrouter.ai/api", "sk-or-v1-a1b2c3d4e5f6a7b8c9"],
  ];
  const imported = new Set(
    state.profiles.filter((item) => item.source === "cc-switch").map((item) => item.name),
  );

  const credentials = () => ({
    provider: "claude",
    files: [settings],
    configured: true,
    effect: "nextTurn",
    baseUrl: {
      set: Boolean(state.baseUrl),
      masked: state.baseUrl ? maskUrl(state.baseUrl) : null,
      editable: true,
      location: `${settings} → env.ANTHROPIC_BASE_URL`,
    },
    apiKey: {
      set: Boolean(state.apiKey),
      masked: state.apiKey ? mask(state.apiKey) : null,
      editable: true,
      location: `${settings} → env.ANTHROPIC_AUTH_TOKEN`,
    },
  });
  const env = {
    model: "ANTHROPIC_MODEL",
    fableModel: "ANTHROPIC_DEFAULT_FABLE_MODEL",
    opusModel: "ANTHROPIC_DEFAULT_OPUS_MODEL",
    sonnetModel: "ANTHROPIC_DEFAULT_SONNET_MODEL",
    haikuModel: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    subagentModel: "CLAUDE_CODE_SUBAGENT_MODEL",
  };
  const config = () => ({
    provider: "claude",
    credentials: credentials(),
    fields: [
      ...Object.entries(env).map(([id, name]) => ({
        id,
        group: "access",
        kind: "model",
        value: state.values[id],
        editable: true,
        location: `${settings} → env.${name}`,
      })),
      {
        id: "permissionMode",
        group: "behavior",
        kind: "select",
        options: ["default", "acceptEdits", "plan", "bypassPermissions"],
        value: state.values.permissionMode,
        editable: true,
        location: `${settings} → permissions.defaultMode`,
        note: "只影响终端里的 CLI：Hive 拉起 Agent 时按它的权限档位传参",
      },
    ],
    mcp: {
      supported: true,
      file: "~/.claude.json",
      canToggle: false,
      servers: state.mcp,
    },
    prompt: { id: "prompt", path: "~/.claude/CLAUDE.md", format: "markdown", exists: true },
    rawFiles: [{ id: "settings", path: settings, format: "json", exists: true }],
  });
  const agents = [
    { id: "c1", name: "rd-claude", status: "running" },
    { id: "c2", name: "rd-claude2", status: "running" },
    { id: "c3", name: "rd-claude3", status: "stopped" },
  ];
  const result = () => ({ config: config(), agents });
  const profiles = () => {
    const list = state.profiles.map((item) => ({
      id: item.id,
      name: item.name,
      baseUrl: item.baseUrl,
      apiKey: mask(item.apiKey),
      active: !state.official && item.baseUrl === state.baseUrl && item.apiKey === state.apiKey,
      source: item.source,
      updatedAt: "2026-12-08T10:00:00.000Z",
    }));
    const unsaved = !state.official && Boolean(state.baseUrl) && !list.some((item) => item.active);
    return {
      provider: "claude",
      profiles: list,
      official: {
        active: state.official,
        login: "yes",
        loginCommand: "claude /login",
        leftover: state.official && state.values.model ? ["ANTHROPIC_MODEL"] : [],
      },
      unsaved,
      ccSwitch: {
        current: "claude-opus-5",
        currentProfile: imported.has("claude-opus-5") ? "claude-opus-5" : null,
        providers: ccProviders.map(([name, baseUrl, apiKey], index) => ({
          id: `cc${index}`,
          name,
          baseUrl,
          apiKey: mask(apiKey),
          current: index === 0,
          imported: imported.has(name),
        })),
      },
    };
  };
  const profilesResult = (extra = {}) => ({ ...result(), profiles: profiles(), ...extra });
  const models = () => ({
    source: "runtime",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", contextWindow: 1_000_000 },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", contextWindow: 1_000_000 },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 200_000 },
      { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000 },
      { id: "claude-fable-5-1[1M]", label: "Claude Fable 5.1 (1M)", contextWindow: 1_000_000 },
      { id: "claude-opus-5-1", label: "Claude Opus 5.1", contextWindow: 200_000 },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5", contextWindow: 200_000 },
      { id: "claude-opus-4-7", label: "Claude Opus 4.7", contextWindow: 200_000 },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindow: 200_000 },
    ],
  });
  const skill = (name, description, extra = {}) => ({
    id: `user/${name}`,
    name,
    description,
    source: "user",
    path: `~/.claude/skills/${name}`,
    enabled: true,
    canToggle: true,
    canDelete: true,
    canSync: true,
    sharedWith: [],
    ...extra,
  });
  const skills = {
    provider: "claude",
    toggleLocation: `${settings} → skillOverrides`,
    dirs: [{ path: "~/.claude/skills", exists: true, source: "user" }],
    skills: [
      skill("superhive", "在 Hive 房间里协作：读写消息、白板、待办和定时任务", {
        source: "superhive",
        canDelete: false,
      }),
      skill("frontend-design", "做网页界面时按设计规范出稿：版式、配色、组件和交互状态"),
      skill("lark-doc", "飞书云文档：读取、创建、编辑文档，插入图片和附件", { enabled: false }),
      skill("release-notes", "按提交记录写中文发版说明，避开 GitHub 的 @ 提醒"),
    ],
  };

  const previous = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    // 检测 CLI 和第一次读配置慢一点：截「正在加载」
    if (delay && url === "/api/local/agent-clis" && method === "GET") {
      return later(delay, () => previous(input, init));
    }
    if (url === "/api/local/runtime-config/claude" && method === "GET") {
      return delay ? later(delay, () => json(result())) : json(result());
    }
    if (url === "/api/local/runtime-config/claude/models") return later(600, () => json(models()));
    if (url === "/api/local/runtime-config/claude/profiles" && method === "GET") {
      return json(profilesResult());
    }
    if (url === "/api/local/runtime-config/claude/profiles/switch" && method === "POST") {
      const target = body(init);
      let saved;
      if (profiles().unsaved) {
        saved = "原配置";
        state.profiles.push({
          id: `p${state.profiles.length + 10}`,
          name: saved,
          baseUrl: state.baseUrl,
          apiKey: state.apiKey,
          source: "current",
        });
      }
      if (target.official) {
        state.official = true;
      } else {
        const profile = state.profiles.find((item) => item.id === target.profileId);
        state.official = false;
        state.baseUrl = profile.baseUrl;
        state.apiKey = profile.apiKey;
      }
      return later(500, () => json(profilesResult(saved ? { saved } : {})));
    }
    if (url === "/api/local/runtime-config/claude/profiles/import" && method === "POST") {
      const ids = body(init).ids ?? [];
      for (const id of ids) {
        const [name, baseUrl, apiKey] = ccProviders[Number(id.slice(2))];
        imported.add(name);
        state.profiles.push({ id: `cc-${id}`, name, baseUrl, apiKey, source: "cc-switch" });
      }
      return json(profilesResult({ imported: ids.length }));
    }
    if (url === "/api/local/runtime-config/claude/profiles" && method === "POST") {
      const input = body(init);
      state.profiles.push({
        id: `p${state.profiles.length + 20}`,
        name: input.name,
        baseUrl: input.baseUrl ?? state.baseUrl,
        apiKey: input.apiKey ?? state.apiKey,
        source: "hive",
      });
      return json(profilesResult());
    }
    const profile = /^\/api\/local\/runtime-config\/claude\/profiles\/([^/]+)$/.exec(url);
    if (profile && method === "PUT") {
      const item = state.profiles.find((entry) => entry.id === decodeURIComponent(profile[1]));
      Object.assign(item, body(init));
      return json(profilesResult());
    }
    if (profile && method === "DELETE") {
      state.profiles = state.profiles.filter(
        (entry) => entry.id !== decodeURIComponent(profile[1]),
      );
      return json(profilesResult());
    }
    if (url === "/api/local/runtime-config/claude/fields" && method === "PUT") {
      Object.assign(state.values, body(init).values ?? {});
      return later(300, () => json(result()));
    }
    if (url === "/api/local/runtime-credentials/claude/reveal" && method === "POST") {
      const field = body(init).field;
      return json({ value: field === "baseUrl" ? state.baseUrl : state.apiKey });
    }
    if (url === "/api/local/runtime-credentials/claude" && method === "PUT") {
      const input = body(init);
      if (input.baseUrl) state.baseUrl = input.baseUrl;
      if (input.apiKey) state.apiKey = input.apiKey;
      return json({ runtime: { ...credentials(), agents } });
    }
    const file = /^\/api\/local\/runtime-config\/claude\/files\/([^/]+)\/read$/.exec(url);
    if (file) {
      const content =
        file[1] === "prompt"
          ? state.prompt
          : JSON.stringify(
              {
                env: {
                  ANTHROPIC_BASE_URL: state.baseUrl,
                  ANTHROPIC_AUTH_TOKEN: state.apiKey ? mask(state.apiKey) : undefined,
                  ANTHROPIC_MODEL: state.values.model,
                },
                permissions: { defaultMode: state.values.permissionMode },
              },
              null,
              2,
            );
      return json({ content, hash: "fixture", exists: true });
    }
    const write = /^\/api\/local\/runtime-config\/claude\/files\/([^/]+)$/.exec(url);
    if (write && method === "PUT") {
      if (write[1] === "prompt") state.prompt = body(init).content;
      return json({ ...result(), hash: "fixture-2" });
    }
    if (url === "/api/local/runtime-config/claude/mcp" && method === "PUT") {
      const { name, server, previousName } = body(init);
      const next = {
        name,
        transport: server.transport,
        ...(server.transport === "stdio"
          ? { command: server.command, args: server.args ?? [] }
          : { url: server.url }),
        envKeys: Object.keys(server.env ?? {}),
        enabled: true,
      };
      const old = state.mcp.find((item) => item.name === (previousName ?? name));
      state.mcp = old
        ? state.mcp.map((item) => (item === old ? next : item))
        : [...state.mcp, next];
      return json(result());
    }
    const mcp = /^\/api\/local\/runtime-config\/claude\/mcp\/([^/]+)$/.exec(url);
    if (mcp && method === "DELETE") {
      state.mcp = state.mcp.filter((item) => item.name !== decodeURIComponent(mcp[1]));
      return json(result());
    }
    if (url === "/api/local/runtime-skills/claude" && method === "GET") {
      return json({ skills, agents });
    }
    return previous(input, init);
  };
})();
