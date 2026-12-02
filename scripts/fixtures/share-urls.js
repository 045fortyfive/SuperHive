/* global window, location, URL, URLSearchParams, Response, localStorage */
// 截图用的测试替身：假装 Server 所在电脑开着 Tailscale（有 MagicDNS 名），房主拿到几个候选分享地址，
// 并接住「在其他设备登录」的二维码请求（沙箱里 /api/local/* 是关的）。和 local-agents.js 一起用：
//   pnpm screenshot --url "$SANDBOX_URL/?share=tailscale" --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/share-urls.js --action settings:devices
// ?share=lan|tailscale|tailscale-ip|public 预先选好一个；?shares=1 只有局域网一个（界面不显示地址选择）；
// ?serve=1 多一个「对外地址」（Tailscale Serve 的 https 地址）；?long=1 机器名、tailnet 名很长
(() => {
  const params = new URLSearchParams(location.search);
  const host =
    params.get("long") === "1"
      ? "rongding-macbook-pro-16-inch-2024.tail-very-long-tailnet-name-1234.ts.net"
      : "rd-mac.tail1234.ts.net";
  const urls = [
    { kind: "lan", url: "http://192.168.1.110:8787" },
    { kind: "tailscale", url: `http://${host}:8787` },
    { kind: "tailscale-ip", url: "http://100.101.102.103:8787" },
  ];
  if (params.get("serve") === "1") urls.unshift({ kind: "public", url: `https://${host}` });
  const list = params.get("shares") === "1" ? urls.slice(0, 1) : urls;
  const preset = params.get("share");
  if (preset) localStorage.setItem("superhive.share-address", preset);
  // 二维码只是占位（格子图），下面的链接文字才是按选的地址生成的
  const cells = Array.from({ length: 21 * 21 }, (_, i) => {
    const x = i % 21;
    const y = Math.floor(i / 21);
    const finder = (a, b) => a < 7 && b < 7;
    const inFinder = finder(x, y) || finder(20 - x, y) || finder(x, 20 - y);
    const on = inFinder
      ? Math.max(Math.abs((x % 14) - 3), Math.abs((y % 14) - 3)) !== 2
      : (x * 7 + y * 13 + x * y) % 3 === 0;
    return on ? `<rect x="${x}" y="${y}" width="1" height="1"/>` : "";
  }).join("");
  const qr = `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 23 23"><rect x="-1" y="-1" width="23" height="23" fill="#fff"/>${cells}</svg>`,
  )}`;
  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
    );
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    if (url === "/api/share-urls") return json({ urls: list });
    if (url === "/api/local/owner-devices/pair" && method === "POST") {
      const origin = JSON.parse(String(init.body ?? "{}")).origin;
      const base = origin && !/localhost|127\.0\.0\.1/.test(origin) ? origin : list[0].url;
      return json({
        url: `${base}/?login=hop_3f9c2a7d41b8e6`,
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        qrDataUrl: qr,
      });
    }
    return original(input, init);
  };
})();
