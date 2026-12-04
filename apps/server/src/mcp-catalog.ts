import type { McpCatalog, McpCatalogEntry, RuntimeCredentialProvider } from "@superhive/protocol";

/**
 * MCP 快速安装的精选清单：每条是一份「配方」——固定版本的启动命令（逐项 argv）或远程地址、
 * 要填的参数和密钥字段、能装进哪些 CLI、发布者文档。这里不存任何密钥，也不是另一份 MCP 主列表：
 * 装完以后照旧从各 CLI 自己的配置文件读回来，在 Hive 外改了也以文件为准。
 *
 * 维护约定：
 * - 版本写死（npm 用 pkg@x.y.z，PyPI 用 pkg==x.y.z），升级就改这里并升 MCP_CATALOG_VERSION；
 * - secret 类参数只能出现在 env / headers 模板里，不能进 args（测试会检查）；
 * - 要在浏览器里登录账号（OAuth）的远程服务标 signIn: "browser"：Hive 只写地址，登录由人在各 CLI 里做、
 *   token 由 CLI 自己存，装完再问各 CLI 登录了没有（mcp-signin.ts）。只收厂商官方的远程服务，
 *   地址照厂商文档写，并且要支持动态注册客户端（不支持的 CLI 登不上，例如 Asana v2、只放行特定客户端的 Figma 远程版不收）。
 */

export const MCP_CATALOG_VERSION = "2026.12.04";

/**
 * 远程 MCP 各 CLI 都能表达（Codex 的请求头写成 http_headers）；OpenClaw 不支持全局 MCP，不列。
 * 内置的 Bee 读 pi 原生的 mcp.json（mcpServers 格式），清单里的 stdio 和 Streamable HTTP 都能装
 */
const ALL: RuntimeCredentialProvider[] = ["claude", "codex", "opencode", "omp", "copilot", "bee"];

/**
 * 要在浏览器里登录的远程服务：这几个 CLI 都能登录（Claude Code、Codex、opencode 在终端里登录，
 * omp、Copilot 在它们自己的界面里输入 /mcp 命令登录；Bee 在下一轮把登录链接发到房间里，
 * 人登录完把跳转后的地址贴回来），见 protocol 的 mcp-signin.ts
 */
const SIGN_IN: RuntimeCredentialProvider[] = [
  "claude",
  "codex",
  "opencode",
  "omp",
  "copilot",
  "bee",
];

/** 官方远程服务、浏览器登录：没有要填的参数，地址写死 */
function signInEntry(
  entry: Omit<McpCatalogEntry, "transport" | "params" | "runtimes" | "signIn"> & { url: string },
): McpCatalogEntry {
  return { ...entry, transport: "http", params: [], runtimes: SIGN_IN, signIn: "browser" };
}

const ENTRIES: McpCatalogEntry[] = [
  {
    id: "chrome-devtools",
    name: "chrome-devtools",
    title: "Chrome DevTools",
    publisher: "Chrome DevTools (Google)",
    description: {
      zh: "让 Agent 用这台电脑上的 Chrome 打开网页、截图，看页面报了什么错、加载慢在哪里。适合查网页问题。",
      en: "Lets agents use Chrome on this computer to open pages, take screenshots, and see what errors a page shows and why it loads slowly. Good for debugging websites.",
    },
    tagline: {
      zh: "让 Agent 打开和检查你的 Chrome 浏览器",
      en: "Let agents open and inspect your Chrome browser",
    },
    category: "browser",
    badge: { zh: "需要 Chrome", en: "Needs Chrome" },
    docs: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
    transport: "stdio",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@1.14.0"],
    params: [],
    runtimes: ALL,
    requires: {
      zh: "这台电脑要装好 Node.js（20.19 以上）和 Chrome。",
      en: "This computer needs Node.js 20.19+ and Chrome.",
    },
  },
  {
    id: "playwright",
    name: "playwright",
    title: "Playwright",
    publisher: "Microsoft",
    description: {
      zh: "让 Agent 像人一样点按钮、填表单、翻页，适合自动跑一遍网页流程、做网页测试。",
      en: "Lets agents click buttons, fill in forms and move between pages like a person would. Good for walking through a site and testing it.",
    },
    tagline: {
      zh: "让 Agent 自动点网页、填表、做网页测试",
      en: "Let agents click through sites, fill forms and test web pages",
    },
    category: "browser",
    docs: "https://github.com/microsoft/playwright-mcp",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.86"],
    params: [],
    runtimes: ALL,
    requires: {
      zh: "这台电脑要装好 Node.js（18 以上）；第一次用时会自动下载浏览器。",
      en: "This computer needs Node.js 18+; the first run downloads a browser.",
    },
  },
  {
    id: "context7",
    name: "context7",
    title: "Context7",
    publisher: "Upstash",
    description: {
      zh: "写代码时按版本查各种库最新的官方文档和示例，Agent 就不会凭记忆写出过时的用法。",
      en: "Looks up the latest official docs and examples for the exact library version, so agents don't write outdated code from memory.",
    },
    tagline: {
      zh: "查各种代码库最新的官方文档",
      en: "Look up the latest docs for any code library",
    },
    category: "docs",
    docs: "https://github.com/upstash/context7",
    transport: "http",
    url: "https://mcp.context7.com/mcp",
    headers: { CONTEXT7_API_KEY: "{apiKey}" },
    params: [
      {
        id: "apiKey",
        label: { zh: "Context7 密钥（可选）", en: "Context7 key (optional)" },
        help: {
          zh: "不填也能用；填了每天能查更多次。登录 context7.com 后在控制台里复制。",
          en: "Works without one; a key raises rate limits. Get it from the context7.com dashboard.",
        },
        getUrl: "https://context7.com/dashboard",
        kind: "secret",
        required: false,
      },
    ],
    runtimes: ALL,
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    publisher: "GitHub",
    description: {
      zh: "GitHub 官方出品。让 Agent 看代码、开问题和 PR、查自动构建结果。需要一个 GitHub 令牌，能访问哪些仓库由你决定。",
      en: "Made by GitHub. Lets agents read code, open issues and pull requests, and check build results. Needs a GitHub token; you decide which repositories it can reach.",
    },
    tagline: {
      zh: "让 Agent 看和处理 GitHub 上的仓库、问题和 PR",
      en: "Let agents work with GitHub repos, issues and pull requests",
    },
    category: "code",
    docs: "https://github.com/github/github-mcp-server",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    headers: { Authorization: "Bearer {token}" },
    params: [
      {
        id: "token",
        label: { zh: "GitHub 令牌", en: "GitHub token" },
        help: {
          zh: "在 GitHub 新建一个令牌，选好允许 Agent 访问的仓库和权限，复制粘贴到这里。",
          en: "Create a token on GitHub, pick the repositories and permissions agents may use, then paste it here.",
        },
        getUrl: "https://github.com/settings/personal-access-tokens/new",
        kind: "secret",
        required: true,
      },
    ],
    runtimes: ALL,
  },
  {
    id: "figma-desktop",
    name: "figma",
    title: "Figma Desktop",
    publisher: "Figma",
    description: {
      zh: "让 Agent 读你在 Figma 桌面版里选中的设计稿、颜色和组件，照着设计写界面。",
      en: "Lets agents read the frames, colors and components you select in the Figma desktop app, so they can build the UI from your design.",
    },
    tagline: {
      zh: "让 Agent 读你在 Figma 里选中的设计稿",
      en: "Let agents read the designs you select in Figma",
    },
    category: "design",
    badge: { zh: "需要 Figma 桌面版", en: "Needs Figma desktop" },
    docs: "https://developers.figma.com/docs/figma-mcp-server/",
    transport: "http",
    url: "http://127.0.0.1:3845/mcp",
    params: [],
    runtimes: ALL,
    requires: {
      zh: "要先打开 Figma 桌面版，在 Dev Mode 里打开「MCP 服务器」。",
      en: "Turn on the MCP server in Dev Mode of the Figma desktop app first.",
    },
  },
  {
    id: "filesystem",
    name: "filesystem",
    title: "Filesystem",
    publisher: "Model Context Protocol",
    description: {
      zh: "让 Agent 读写文件，但只能碰你指定的那几个文件夹。",
      en: "Lets agents read and write files, but only in the folders you choose.",
    },
    tagline: {
      zh: "只让 Agent 读写你指定的文件夹",
      en: "Let agents read and write only the folders you choose",
    },
    category: "other",
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem@2.4.0", "{dirs}"],
    params: [
      {
        id: "dirs",
        label: { zh: "允许 Agent 读写的文件夹", en: "Folders agents may use" },
        help: { zh: "一行一个完整路径。", en: "One full path per line." },
        kind: "paths",
        required: true,
        placeholder: "/Users/me/projects",
      },
    ],
    runtimes: ALL,
    requires: { zh: "这台电脑要装好 Node.js（18 以上）。", en: "This computer needs Node.js 18+." },
  },
  {
    id: "git",
    name: "git",
    title: "Git",
    publisher: "Model Context Protocol",
    description: {
      zh: "让 Agent 查看这台电脑上项目的改动和历史，帮你提交、切换分支。",
      en: "Lets agents see changes and history in projects on this computer, commit, and switch branches.",
    },
    tagline: {
      zh: "让 Agent 看改动、历史并提交代码",
      en: "Let agents see changes and history, and commit code",
    },
    category: "code",
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git==2026.11.18", "--repository={repository}"],
    params: [
      {
        id: "repository",
        label: { zh: "默认项目文件夹（可选）", en: "Default project folder (optional)" },
        help: {
          zh: "填一个 Git 项目的完整路径；不填就由 Agent 每次自己指定。",
          en: "Full path of a Git project; leave empty to let the agent choose each time.",
        },
        kind: "path",
        required: false,
      },
    ],
    runtimes: ALL,
    requires: { zh: "这台电脑要装好 uv。", en: "This computer needs uv." },
  },
  {
    id: "fetch",
    name: "fetch",
    title: "Fetch",
    publisher: "Model Context Protocol",
    description: {
      zh: "给 Agent 一个网址，它就能打开并读懂网页上的文字。",
      en: "Give agents a link and they can open it and read the text on the page.",
    },
    tagline: {
      zh: "让 Agent 打开网页并读里面的内容",
      en: "Let agents open a web page and read it",
    },
    category: "docs",
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch==2026.11.18"],
    params: [],
    runtimes: ALL,
    requires: {
      zh: "这台电脑要装好 uv。它能打开这台电脑能打开的任何网址，包括公司内网。",
      en: "This computer needs uv. It can open anything this computer can reach, including the local network.",
    },
  },
  {
    id: "memory",
    name: "memory",
    title: "Memory",
    publisher: "Model Context Protocol",
    description: {
      zh: "让 Agent 把你交代过的事记在这台电脑上，换个对话也还记得。",
      en: "Lets agents keep notes on this computer about what you've told them, so they still remember in a new conversation.",
    },
    tagline: {
      zh: "让 Agent 记住你说过的事，下次还记得",
      en: "Let agents remember things across conversations",
    },
    category: "other",
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory@2.2.1"],
    params: [],
    runtimes: ALL,
    requires: { zh: "这台电脑要装好 Node.js（18 以上）。", en: "This computer needs Node.js 18+." },
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential Thinking",
    publisher: "Model Context Protocol",
    description: {
      zh: "遇到复杂问题时，让 Agent 先一步步拆开想清楚，想错了还能回头改。",
      en: "Helps agents break a hard problem into steps and think it through, going back to fix a step when needed.",
    },
    tagline: {
      zh: "让 Agent 遇到难题时一步步想清楚",
      en: "Help agents think hard problems through step by step",
    },
    category: "other",
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking@2.2.0"],
    params: [],
    runtimes: ALL,
    requires: { zh: "这台电脑要装好 Node.js（18 以上）。", en: "This computer needs Node.js 18+." },
  },
  {
    id: "brave-search",
    name: "brave-search",
    title: "Brave Search",
    publisher: "Brave",
    description: {
      zh: "让 Agent 上网搜网页、新闻和图片。需要一个 Brave 搜索密钥（有免费额度）。",
      en: "Lets agents search the web, news and images. Needs a Brave Search key (there's a free tier).",
    },
    tagline: { zh: "让 Agent 上网搜索", en: "Let agents search the web" },
    category: "docs",
    docs: "https://github.com/brave/brave-search-mcp-server",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@brave/brave-search-mcp-server@2.2.0"],
    env: { BRAVE_API_KEY: "{apiKey}" },
    params: [
      {
        id: "apiKey",
        label: { zh: "Brave 搜索密钥", en: "Brave Search key" },
        help: {
          zh: "在 Brave 搜索 API 网站注册（有免费额度），在 API Keys 页面复制。",
          en: "Sign up for the Brave Search API (there is a free tier) and copy it from the API Keys page.",
        },
        getUrl: "https://api-dashboard.search.brave.com/app/keys",
        kind: "secret",
        required: true,
      },
    ],
    runtimes: ALL,
    requires: { zh: "这台电脑要装好 Node.js（18 以上）。", en: "This computer needs Node.js 18+." },
  },
  {
    id: "deepwiki",
    name: "deepwiki",
    title: "DeepWiki",
    publisher: "Cognition",
    description: {
      zh: "问任何公开 GitHub 项目怎么用、代码怎么组织的，不用注册账号。",
      en: "Ask how any public GitHub project works and how its code is organized. No account needed.",
    },
    tagline: {
      zh: "问任何公开 GitHub 项目是怎么回事",
      en: "Ask questions about any public GitHub project",
    },
    category: "docs",
    docs: "https://docs.devin.ai/work-with-devin/deepwiki-mcp",
    transport: "http",
    url: "https://mcp.deepwiki.com/mcp",
    params: [],
    runtimes: ALL,
  },
  signInEntry({
    id: "notion",
    name: "notion",
    title: "Notion",
    publisher: "Notion",
    description: {
      zh: "Notion 官方出品。让 Agent 搜索、阅读你 Notion 里的页面和数据库，帮你写页面、记笔记。用你的 Notion 账号在浏览器里登录，能看到哪些页面跟你的账号一样。",
      en: "Made by Notion. Lets agents search and read the pages and databases in your Notion, and write pages and notes for you. Sign in with your Notion account in the browser; agents see the same pages you do.",
    },
    tagline: {
      zh: "让 Agent 查和写你 Notion 里的页面",
      en: "Let agents search and write your Notion pages",
    },
    category: "work",
    docs: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    url: "https://mcp.notion.com/mcp",
  }),
  signInEntry({
    id: "linear",
    name: "linear",
    title: "Linear",
    publisher: "Linear",
    description: {
      zh: "Linear 官方出品。让 Agent 查、建、更新 Linear 里的问题和项目，写评论。用你的 Linear 账号在浏览器里登录，能做什么跟你的账号权限一样。",
      en: "Made by Linear. Lets agents find, create and update issues and projects in Linear, and leave comments. Sign in with your Linear account in the browser; agents can do what your account can.",
    },
    tagline: {
      zh: "让 Agent 查和处理 Linear 里的问题",
      en: "Let agents find and work on Linear issues",
    },
    category: "work",
    docs: "https://linear.app/docs/mcp",
    url: "https://mcp.linear.app/mcp",
  }),
  signInEntry({
    id: "atlassian",
    name: "atlassian",
    title: "Jira & Confluence",
    publisher: "Atlassian",
    description: {
      zh: "Atlassian 官方出品。让 Agent 查和更新 Jira 里的工单，搜索、阅读和编辑 Confluence 页面。用你的 Atlassian 账号在浏览器里登录，能做什么跟你的账号权限一样。",
      en: "Made by Atlassian. Lets agents find and update Jira work items, and search, read and edit Confluence pages. Sign in with your Atlassian account in the browser; agents can do what your account can.",
    },
    tagline: {
      zh: "让 Agent 处理 Jira 工单、查 Confluence 文档",
      en: "Let agents work on Jira issues and Confluence pages",
    },
    category: "work",
    docs: "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/",
    url: "https://mcp.atlassian.com/v2/mcp",
  }),
  signInEntry({
    id: "sentry",
    name: "sentry",
    title: "Sentry",
    publisher: "Sentry",
    description: {
      zh: "Sentry 官方出品。让 Agent 查线上报错和背后的事件、堆栈，帮你找原因。用你的 Sentry 账号在浏览器里登录。",
      en: "Made by Sentry. Lets agents look into production errors and the events and stack traces behind them, to help find the cause. Sign in with your Sentry account in the browser.",
    },
    tagline: {
      zh: "让 Agent 查线上报错、找原因",
      en: "Let agents look into production errors",
    },
    category: "cloud",
    docs: "https://docs.sentry.io/product/sentry-mcp/",
    url: "https://mcp.sentry.dev/mcp",
  }),
  signInEntry({
    id: "supabase",
    name: "supabase",
    title: "Supabase",
    publisher: "Supabase",
    description: {
      zh: "Supabase 官方出品。让 Agent 看你 Supabase 项目的数据表、跑 SQL、看日志、部署函数。它能改数据库，建议先在测试项目里用。用你的 Supabase 账号在浏览器里登录。",
      en: "Made by Supabase. Lets agents see the tables in your Supabase projects, run SQL, read logs and deploy functions. It can change your database, so try it on a test project first. Sign in with your Supabase account in the browser.",
    },
    tagline: {
      zh: "让 Agent 管你 Supabase 项目的数据库",
      en: "Let agents manage your Supabase databases",
    },
    category: "cloud",
    docs: "https://supabase.com/docs/guides/ai-tools/mcp",
    url: "https://mcp.supabase.com/mcp",
  }),
  signInEntry({
    id: "neon",
    name: "neon",
    title: "Neon",
    publisher: "Neon",
    description: {
      zh: "Neon 官方出品。让 Agent 建 Postgres 数据库和分支、跑 SQL、帮你改表结构。它能改数据库，建议先在测试项目里用。用你的 Neon 账号在浏览器里登录。",
      en: "Made by Neon. Lets agents create Postgres databases and branches, run SQL and change table structure. It can change your database, so try it on a test project first. Sign in with your Neon account in the browser.",
    },
    tagline: {
      zh: "让 Agent 管你的 Neon 数据库",
      en: "Let agents manage your Neon databases",
    },
    category: "cloud",
    docs: "https://neon.com/docs/ai/neon-mcp-server",
    url: "https://mcp.neon.tech/mcp",
  }),
  signInEntry({
    id: "stripe",
    name: "stripe",
    title: "Stripe",
    publisher: "Stripe",
    description: {
      zh: "Stripe 官方出品。让 Agent 查 Stripe 里的客户、付款和订阅，查 Stripe 的开发文档，也能建客户、开发票、退款。用你的 Stripe 账号在浏览器里登录，登录时选给哪个账户用，建议先只选测试环境（sandbox）。",
      en: "Made by Stripe. Lets agents look up customers, payments and subscriptions in Stripe and search the Stripe docs; it can also create customers, send invoices and issue refunds. Sign in with your Stripe account in the browser and pick which accounts to grant; start with a sandbox only.",
    },
    tagline: {
      zh: "让 Agent 查和处理 Stripe 里的付款和客户",
      en: "Let agents look up and manage Stripe payments and customers",
    },
    category: "cloud",
    docs: "https://docs.stripe.com/mcp",
    url: "https://mcp.stripe.com",
  }),
];

export const MCP_CATALOG: McpCatalog = { version: MCP_CATALOG_VERSION, entries: ENTRIES };

export function catalogEntry(id: string): McpCatalogEntry | undefined {
  return ENTRIES.find((entry) => entry.id === id);
}
