/* global window, location, URLSearchParams */
// 截图用的测试替身：假装页面开在桌面客户端里，给出「窗口里的 Hive 是哪来的」（状态栏 Hive 那一项）。
//   pnpm screenshot --url "$SANDBOX_URL/?server=fallback" --init-script scripts/fixtures/desktop-server.js \
//     --action "click:.status-connection"
// ?server= 选来源：
//   owned（桌面端自己起的，~/.superhive）、fallback（等了 60 秒开发版没起来，换了端口自己起）、
//   dev（连上 pnpm dev 起的开发版）、existing（连上 hive start 起的）
(() => {
  const mode = new URLSearchParams(location.search).get("server") ?? "owned";
  const noop = () => () => undefined;
  const infos = {
    owned: { kind: "owned", dataDir: "~/.superhive", port: 8787 },
    fallback: {
      kind: "owned",
      dataDir: "~/.superhive",
      port: 8788,
      devFallback: { port: 8787, repo: "~/Coding/ai-hive", waitedMs: 60_000 },
    },
    dev: {
      kind: "connected",
      origin: "http://127.0.0.1:8787",
      via: "dev",
      repo: "~/Coding/ai-hive",
    },
    existing: { kind: "connected", origin: "http://127.0.0.1:8787", via: "state" },
  };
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
    server: { info: async () => infos[mode] ?? infos.owned },
  });
})();
