/* global window, location, URL, URLSearchParams, Response */
// 截图用的测试替身：接入向导第 1 步里没装的 CLI（安装中、失败、装好、一键装不了）。假装页面开在 Server 所在电脑上：
//   pnpm screenshot --url "$SANDBOX_URL/?cli=failed" --init-script scripts/fixtures/agent-setup.js \
//     --action 'click:.sidebar-agent-entry' --action 'wait-for:.provider-missing-card'
// 假装 Server 所在电脑上 OpenClaw 没装，其余 15 个都装了（版本取自真实机器）。地址加 ?cli= 选状态：
//   idle（默认）    OpenClaw 右侧是「安装」；点了确认后开始装，过 ?polls=（默认 3）次查询装好，?then=fail 改成失败
//   installing     打开向导时已经在装，一直停在进度上
//   failed         打开向导时在装，第一次查询就失败（原因、输出末几行、完整输出、再试一次）
//   installed      打开向导时在装，第一次查询就装好：卡片挪到上面并选中
//   manual         新版要的 Node 比这台电脑的新，按钮是「去安装」
// ?missing=openclaw,grok 换成别的没装的 CLI（manual 只作用在第一个上），?missing=none 全都装了。
// ?broken=codex,grok：找到了命令但 --version 跑不起来（坏掉的 asdf 垫片退出码 126、没有执行权限）。
//   再加 &legacy=1 按改之前的服务端回答（只认 ENOENT 是没装，跑不起来的也说装了、版本为空），截改前对照用。
// ?apikey=1：这台电脑的环境里有 ANTHROPIC_API_KEY，Claude Code 会按 API key 计费（选中 Claude Code 看提示）。
// ?old=kimi,kiro 把这几个换成比 Hive 能接的最低版本还旧的（「版本太旧」一组，右侧「升级」，点了照样走一遍升级）。
(() => {
  const params = new URLSearchParams(location.search);
  const mode = params.get("cli") ?? "idle";
  const outcome = params.get("then") === "fail" ? "failed" : "succeeded";
  const pollsToFinish = Number(params.get("polls") ?? 3);
  const missing = (params.get("missing") ?? "openclaw")
    .split(",")
    .filter((tool) => tool && tool !== "none");
  const broken = (params.get("broken") ?? "").split(",").filter(Boolean);
  const legacy = params.get("legacy") === "1";
  const apiKey = params.get("apikey") === "1";
  // 跑不起来的原因：各取一种真实会遇到的
  const brokenErrors = [
    "No version is set for command codex\nConsider adding one of the following versions in your config file at /Users/rd/.tool-versions\nnodejs 22.12.0",
    "EACCES",
  ];
  const brokenError = (name) =>
    brokenErrors[Math.max(0, broken.indexOf(name)) % brokenErrors.length];
  const brokenPath = (name) =>
    broken.indexOf(name) === 0
      ? `/Users/rd/.asdf/shims/${commands[name] ?? name}`
      : `/usr/local/bin/${commands[name] ?? name}`;
  const now = () => new Date().toISOString();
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
  // 太旧时装着的版本，和 Hive 要的最低版本（见 packages/protocol/src/cli-min-versions.ts）
  const oldVersions = {
    codex: ["codex-cli 0.104.0", "0.104.0", "0.105.0"],
    kimi: ["2.4.1", "2.4.1", "2.5.0"],
    qwen: ["0.15.11", "0.15.11", "0.16.0"],
    codebuddy: ["2.120.0", "2.120.0", "2.121.0"],
    kiro: ["kiro-cli 3.0.9", "3.0.9", "3.1.0"],
  };
  const old = new Set(
    (params.get("old") ?? "").split(",").filter((tool) => Object.hasOwn(oldVersions, tool)),
  );
  const version = (name) => (old.has(name) ? oldVersions[name][0] : versions[name]);
  const tooOld = (name) =>
    old.has(name)
      ? { tooOld: { required: oldVersions[name][2], current: oldVersions[name][1] } }
      : {};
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
  const packages = {
    codex: "@openai/codex",
    claude: "@anthropic-ai/claude-code",
    copilot: "@github/copilot",
    opencode: "opencode-ai",
    omp: "@oh-my-pi/pi-coding-agent",
    openclaw: "openclaw",
    gemini: "@google/gemini-cli",
    agy: "",
    grok: "@xai-official/grok",
    qoder: "@qoder-ai/qodercli",
    qodercn: "@qodercn-ai/qoderclicn",
    kimi: "@moonshot-ai/kimi-code",
    dsh: "@deepseek-ai/dsh",
    qwen: "@qwen-code/qwen-code",
    codebuddy: "@tencent-ai/codebuddy-code",
    kiro: "",
  };
  // 命令名和 provider 不一样的（Qoder 两个版本、Kiro）
  const commands = { qoder: "qodercli", qodercn: "qoderclicn", kiro: "kiro-cli" };
  const installed = new Set(Object.keys(versions).filter((tool) => !missing.includes(tool)));
  const command = (tool) =>
    `PATH='/Users/rd/.nvm/versions/node/v22.12.0/bin':"$PATH" '/Users/rd/.nvm/versions/node/v22.12.0/bin/npm' i -g ${packages[tool]}@latest`;
  const tool = (name) => {
    const ok = installed.has(name);
    const manual = mode === "manual" && name === missing[0];
    if (ok && broken.includes(name)) {
      return {
        tool: name,
        name: names[name],
        package: packages[name],
        status: "broken",
        version: null,
        installations: [
          {
            path: brokenPath(name),
            realPath: brokenPath(name),
            version: null,
            runnable: false,
            error: brokenError(name),
            source: "unknown",
            pathDefault: true,
          },
        ],
        conflict: false,
        latest: versions[name],
        updateAvailable: true,
        plan: { kind: "anchored", command: command(name) },
        agents: [],
      };
    }
    return {
      tool: name,
      name: names[name],
      package: packages[name],
      status: ok ? "ok" : "notInstalled",
      version: ok ? version(name) : null,
      ...(ok && name === "claude" && apiKey ? { apiKeyEnv: "ANTHROPIC_API_KEY" } : {}),
      installations: ok
        ? [
            {
              path: `/Users/rd/.nvm/versions/node/v22.12.0/bin/${commands[name] ?? name}`,
              realPath: `/Users/rd/.nvm/versions/node/v22.12.0/lib/node_modules/${packages[name]}/bin/${commands[name] ?? name}.js`,
              version: version(name),
              runnable: true,
              source: "nvm",
              pathDefault: true,
            },
          ]
        : [],
      conflict: false,
      latest: ok ? versions[name] : "2026.11.30",
      updateAvailable: old.has(name),
      ...tooOld(name),
      ...(manual ? { nodeGap: { required: ">=24", current: "22.12.0" } } : {}),
      plan: { kind: "anchored", command: command(name) },
      agents: [],
    };
  };
  const progressLines = [
    "npm http fetch GET 200 https://registry.npmjs.org/openclaw 412ms",
    "added 214 packages in 9s",
    "reify:openclaw: timing reifyNode:node_modules/openclaw Completed in 3120ms",
  ];
  let job;
  let polls = 0;
  const startJob = (name, finishAfter, result, action = "install") => {
    polls = 0;
    job = {
      id: `job-${Date.now()}`,
      tool: name,
      action,
      command: command(name),
      state: "running",
      progress: progressLines[0],
      startedAt: now(),
      versionBefore: action === "upgrade" ? version(name) : null,
      finishAfter,
      result,
    };
  };
  if (mode === "installing") startJob(missing[0], Infinity, "succeeded");
  if (mode === "failed") startJob(missing[0], 1, "failed");
  if (mode === "installed") startJob(missing[0], 1, "succeeded");
  const view = () => {
    if (!job) return job;
    // 页面只看得到接口真会给的字段：替身自己用的 finishAfter、result 不带出去
    const rest = { ...job };
    delete rest.finishAfter;
    delete rest.result;
    return rest;
  };
  const advance = () => {
    if (!job || job.state !== "running") return;
    // 状态栏也在查进度：向导打开（看得到没装的卡片）之前不往前走，免得还没打开就装完了
    if (!window.document.querySelector(".provider-missing-card")) return;
    polls += 1;
    job.progress = progressLines[Math.min(polls, progressLines.length - 1)];
    if (polls < job.finishAfter) return;
    job.finishedAt = now();
    if (job.result === "failed") {
      job.state = "failed";
      job.reason = "npm 下载超时，检查网络或代理后再试";
      job.error =
        "npm error code ETIMEDOUT\nnpm error network request to https://registry.npmjs.org/openclaw failed, reason: connect ETIMEDOUT 104.16.2.35:443";
      job.output = [
        "npm http fetch GET https://registry.npmjs.org/openclaw attempt 1 failed with ETIMEDOUT",
        "npm http fetch GET https://registry.npmjs.org/openclaw attempt 2 failed with ETIMEDOUT",
        job.error,
        "npm error A complete log of this run can be found in: /Users/rd/.npm/_logs/2026-12-03T13_31_08_221Z-debug-0.log",
      ].join("\n");
    } else {
      job.state = "succeeded";
      job.versionAfter = versions[job.tool];
      installed.add(job.tool);
      old.delete(job.tool);
    }
  };
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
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
        providers: Object.keys(versions).map((name) => {
          const command = commands[name] ?? name;
          if (installed.has(name) && broken.includes(name)) {
            return legacy
              ? { provider: name, command, installed: true, version: null }
              : {
                  provider: name,
                  command,
                  installed: false,
                  version: null,
                  path: brokenPath(name),
                  error: brokenError(name),
                };
          }
          return {
            provider: name,
            command,
            installed: installed.has(name),
            version: installed.has(name) ? version(name) : null,
            ...(installed.has(name) && !legacy
              ? { path: `/Users/rd/.nvm/versions/node/v22.12.0/bin/${command}` }
              : {}),
            ...(name === "claude" && apiKey && !legacy ? { apiKeyEnv: "ANTHROPIC_API_KEY" } : {}),
            ...(installed.has(name) ? tooOld(name) : {}),
          };
        }),
      });
    }
    if (url === "/api/local/agent-clis" && method === "GET") {
      const current = view();
      return json({
        tools: Object.keys(versions).map(tool),
        job: current ?? null,
        jobs: current ? [current] : [],
      });
    }
    if (url === "/api/local/agent-clis/current") {
      const current = view();
      return json({ job: current ?? null, jobs: current ? [current] : [] });
    }
    const install = /^\/api\/local\/agent-clis\/([a-z]+)\/install$/.exec(url);
    if (install && method === "POST") {
      startJob(install[1], pollsToFinish, outcome);
      return json({ job: view(), agents: [] }, 202);
    }
    const upgrade = /^\/api\/local\/agent-clis\/([a-z]+)\/upgrade$/.exec(url);
    if (upgrade && method === "POST") {
      startJob(upgrade[1], pollsToFinish, outcome, "upgrade");
      return json({ job: view(), agents: [] }, 202);
    }
    if (url.startsWith("/api/local/agent-clis/jobs/")) {
      advance();
      return json({ job: view() });
    }
    return previous(input, init);
  };
})();
