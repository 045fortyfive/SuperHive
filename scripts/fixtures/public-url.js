/* global window, location, URL, URLSearchParams, Response */
// 截图用的测试替身：设置 → 设备里的「对外访问地址」（npm 版、开发模式，存在 Server 里）。
// 沙箱里 /api/local/* 是关的，和 local-agents.js 一起用（放在它后面）：
//   pnpm screenshot --url "$SANDBOX_URL/?publicUrl=saved" --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/public-url.js --action settings:devices
// ?publicUrl=none（默认，没填）| saved（填过 Funnel 地址）| launch（启动参数设的，只读）| host（桌面端管的，只读）
// | invalid（保存时 Server 回「存不下来」）。填好按回车或「保存」会改这里记的值，界面跟着变
(() => {
  const params = new URLSearchParams(location.search);
  const preset = params.get("publicUrl") ?? "none";
  // 和 share-urls.js 的 ?serve=1 用同一个地址
  const funnel = "https://rd-mac.tail1234.ts.net";
  let state =
    preset === "saved"
      ? { url: funnel }
      : preset === "launch"
        ? { url: "https://hive.example.com", locked: "launch" }
        : preset === "host"
          ? { locked: "host" }
          : {};
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    if (url === "/api/local/public-url") {
      if (method === "PUT") {
        if (preset === "invalid")
          return json({ error: "对外访问地址存不下来：EACCES: permission denied" }, 500);
        const next = JSON.parse(String(init.body ?? "{}")).url;
        state = next ? { url: next } : {};
      }
      return json(state);
    }
    return original(input, init);
  };
})();
