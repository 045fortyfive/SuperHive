/* global window, location, localStorage, URL, URLSearchParams, Response */
// 截图用的测试替身：假装页面开在桌面客户端里，本机侧栏「别人的服务器」那一组按服务器列出房间。
//   pnpm screenshot --url "$SANDBOX_URL/?servers=full" --init-script scripts/fixtures/remote-servers.js --out output/x.png
// ?servers= 选内容：
//   full（默认）：两个服务器——一个窗口开着（房间有未读、有人 @ 你、等你回答的，正开着的，还有一个只带了 Agent 的）、
//     一个窗口关着（5 分钟前的数）；再加一个只带了 Agent 的服务器（离线）。
//   many：一个服务器 20 个房间，名字很长，看滚动和省略号。
//   collapsed：默认就把第一个服务器折叠起来，看组头的汇总。
//   none：没有桌面端（浏览器），整块不出。
// 假装页面开在 Server 所在电脑上（/api/local/session），并给出两份「带到别处的 Agent」。
// 点房间、忘掉只改内存里的数据；?open=<序号> 不用点，一开始就当那个窗口开着。
(() => {
  const params = new URLSearchParams(location.search);
  const mode = params.get("servers") ?? "full";
  if (mode === "none") return;
  const now = Date.now();
  const minutesAgo = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const room = (id, name, extra = {}) => ({
    id,
    name,
    unread: false,
    mention: false,
    attention: 0,
    running: 0,
    current: false,
    ...extra,
  });
  const join = (id, server, roomId, name, status) => ({
    id,
    server,
    roomId,
    name,
    runtime: id === "j-ops" ? "codex" : "claude",
    access: "read-only",
    cwd: null,
    model: null,
    pid: status === "stopped" ? null : 4200,
    background: true,
    status,
    rooms: [],
    startedAt: minutesAgo(90),
    updatedAt: minutesAgo(1),
    stoppedAt: status === "stopped" ? minutesAgo(30) : null,
    logFile: null,
    canRestart: true,
    lastError: status === "stopped" ? "退出码 0" : null,
  });
  let servers = [
    {
      origin: "http://10.0.0.2:8787",
      host: "10.0.0.2:8787",
      url: "http://10.0.0.2:8787/#kx001",
      lastOpenedAt: minutesAgo(2),
      open: true,
      name: "小明的 Hive",
      // 窗口开着：对方页面安静了一个多小时也没再汇报，不算旧数据，组头不出小时钟
      reportedAt: minutesAgo(70),
      rooms: [
        room("kx001", "设计评审", { unread: true, mention: true, attention: 2, running: 1 }),
        room("kx002", "发布排期", { unread: true, attention: 1 }),
        room("general", "general", { current: true }),
      ],
    },
    {
      origin: "http://10.0.0.3:8787",
      host: "10.0.0.3:8787",
      url: "http://10.0.0.3:8787/#design",
      lastOpenedAt: minutesAgo(40),
      open: false,
      reportedAt: minutesAgo(5),
      rooms: [room("design", "设计"), room("ops", "运维值班", { unread: true })],
    },
  ];
  let joins = [
    join("j-review", "http://10.0.0.2:8787", "kx003", "review-bot", "online"),
    join("j-ops", "https://hive.example.com", "ops", "ops-bot", "stopped"),
  ];
  if (mode === "many") {
    servers = [
      {
        origin: "http://10.0.0.2:8787",
        host: "10.0.0.2:8787",
        url: "http://10.0.0.2:8787/",
        lastOpenedAt: minutesAgo(1),
        open: true,
        name: "一个名字特别特别特别长的 Hive —— 用来省略号的",
        reportedAt: new Date(now - 3_000).toISOString(),
        rooms: Array.from({ length: 20 }, (_, index) =>
          room(
            `r${index}`,
            index % 3 === 0
              ? `这是一个很长很长的房间名字，窄侧栏里应该省略掉 #${index}`
              : `房间 ${index}`,
            {
              unread: index % 4 === 0,
              mention: index === 4,
              attention: index === 7 ? 3 : 0,
              running: index === 9 ? 2 : 0,
            },
          ),
        ),
      },
    ];
    joins = [];
  }
  const noop = () => () => undefined;
  const listeners = new Set();
  const push = () => {
    for (const listener of listeners) listener(servers);
  };
  // ?narrow=1 把左侧栏拉到最窄（260px），看挤不挤
  if (params.get("narrow") === "1") localStorage.setItem("superhive.rooms-width", "260");
  if (params.has("collapsed"))
    localStorage.setItem("superhive.remote-groups-collapsed", JSON.stringify([servers[0].origin]));
  window.superhiveDesktop = Object.freeze({
    version: 1,
    platform: "darwin",
    terminal: {
      create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
      onData: noop,
      onExit: noop,
      onNewRequest: noop,
    },
    remote: {
      list: async () => servers,
      open: async () => true,
      remove: async (origin) => {
        servers = servers.filter((server) => server.origin !== origin);
        push();
        return true;
      },
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onJoinRequest: noop,
    },
  });
  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    if (url === "/api/local/session")
      return json({ enabled: true, mode: "local", ownerToken: "fixture", hostLabel: "sandbox" });
    if (url === "/api/local/remote-joins") return json({ joins });
    if (url === "/api/local/agents") return json({ agents: [] });
    if (url === "/api/local/host-approvers") return json({ approvers: [] });
    return original(input, init);
  };
})();
