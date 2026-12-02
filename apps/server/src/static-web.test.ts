import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { buildApp } from "./app.js";
import { staticCacheControl } from "./static-web.js";

const LONG = "public, max-age=31536000, immutable";

describe("网页静态文件", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  async function serve(files: Record<string, string | Buffer>) {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-web-"));
    const write = (name: string, content: string | Buffer) => {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), content);
    };
    // 没有 index.html 时 Server 不托管网页
    for (const [name, content] of Object.entries({ "index.html": "<p>hive</p>", ...files })) {
      write(name, content);
    }
    const app = await buildApp({ databasePath: ":memory:", token: "test-token", staticDir: dir });
    cleanup = async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { app, dir, write };
  }

  /** 和 apps/web/compress-plugin.ts 一样：原文件旁边放 .br 和 .gz */
  function withCompressed(name: string, content: string): Record<string, string | Buffer> {
    return {
      [name]: content,
      [`${name}.br`]: brotliCompressSync(content),
      [`${name}.gz`]: gzipSync(content),
    };
  }

  it("运行中重新构建网页后，新生成的资源文件也能取到（不会白屏）", async () => {
    const { app, dir } = await serve({
      "index.html": '<script src="/assets/index-old.js"></script>',
      "assets/index-old.js": "old",
    });

    expect((await app.inject({ method: "GET", url: "/assets/index-old.js" })).statusCode).toBe(200);

    // 模拟 pnpm build：换一批带新哈希的文件
    rmSync(path.join(dir, "assets/index-old.js"));
    writeFileSync(path.join(dir, "assets/index-new.js"), "new");
    writeFileSync(path.join(dir, "index.html"), '<script src="/assets/index-new.js"></script>');

    const fresh = await app.inject({ method: "GET", url: "/assets/index-new.js" });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.body).toBe("new");
    expect((await app.inject({ method: "GET", url: "/" })).body).toContain("index-new.js");
    expect((await app.inject({ method: "GET", url: "/assets/index-old.js" })).statusCode).toBe(404);
    // 接口照常走自己的路由
    const rooms = await app.inject({
      method: "GET",
      url: "/api/rooms",
      headers: { authorization: "Bearer test-token" },
    });
    expect(rooms.statusCode).toBe(200);
    expect(rooms.headers["content-type"]).toContain("application/json");
  });

  it("按 Accept-Encoding 发构建时压好的 br / gzip，不带就发原文件", async () => {
    const script = "console.log('hive');".repeat(200);
    const { app } = await serve(withCompressed("assets/main-abc123.js", script));
    const get = (acceptEncoding?: string) =>
      app.inject({
        method: "GET",
        url: "/assets/main-abc123.js",
        headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding },
      });

    const br = await get("gzip, deflate, br, zstd");
    expect(br.statusCode).toBe(200);
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.headers["content-type"]).toContain("javascript");
    expect(Number(br.headers["content-length"])).toBe(br.rawPayload.length);
    expect(br.rawPayload.length).toBeLessThan(script.length / 10);
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(script);
    // 同一地址内容随 Accept-Encoding 变，缓存要分开存；cors 的 Origin 照样留着
    expect(br.headers.vary).toBe("Origin, Accept-Encoding");

    // 局域网 http 下 Chrome 不给 br，只给 gzip
    const gz = await get("gzip, deflate");
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.rawPayload).toString()).toBe(script);

    for (const acceptEncoding of [undefined, "identity", "deflate"]) {
      const plain = await get(acceptEncoding);
      expect(plain.statusCode).toBe(200);
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.body).toBe(script);
      expect(plain.headers.vary).toContain("Accept-Encoding");
    }
  });

  it("没有压缩文件（太小、老的构建）时照发原文件", async () => {
    const { app } = await serve({ "assets/tiny-abc.js": "tiny", "boot-theme.js": "boot" });
    for (const url of ["/assets/tiny-abc.js", "/boot-theme.js"]) {
      const response = await app.inject({
        method: "GET",
        url,
        headers: { "accept-encoding": "br, gzip" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.body).toBe(url === "/boot-theme.js" ? "boot" : "tiny");
    }
  });

  it("assets 下带哈希的文件缓存一年，index.html 等不带哈希的每次再验证", async () => {
    const html = `<!doctype html><title>Hive</title>${"<p>x</p>".repeat(200)}`;
    const { app } = await serve({
      ...withCompressed("index.html", html),
      ...withCompressed("assets/main-abc123.css", "body{color:red}".repeat(200)),
      "boot-theme.js": "document.documentElement.dataset.theme = 'dark';",
      "favicon.svg": "<svg/>",
    });
    for (const acceptEncoding of ["br", ""]) {
      const headers = { "accept-encoding": acceptEncoding };
      const css = await app.inject({ method: "GET", url: "/assets/main-abc123.css", headers });
      expect(css.headers["cache-control"]).toBe(LONG);
      for (const url of ["/", "/index.html", "/boot-theme.js", "/favicon.svg"]) {
        const response = await app.inject({ method: "GET", url, headers });
        expect(response.statusCode, url).toBe(200);
        expect(response.headers["cache-control"], url).toBe("no-cache");
        expect(response.headers.etag, url).toBeTruthy();
      }
    }

    // 再验证：没变就回 304，不再发正文
    const first = await app.inject({
      method: "GET",
      url: "/",
      headers: { "accept-encoding": "br" },
    });
    expect(first.headers["content-encoding"]).toBe("br");
    const again = await app.inject({
      method: "GET",
      url: "/",
      headers: { "accept-encoding": "br", "if-none-match": String(first.headers.etag) },
    });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    expect(again.headers["cache-control"]).toBe("no-cache");

    // 没有的文件不能带长缓存
    const missing = await app.inject({ method: "GET", url: "/assets/missing-abc.js" });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBeUndefined();
  });

  it("压缩过的 index.html 照样带内容安全策略等响应头", async () => {
    const html = `<!doctype html><title>Hive</title>${"<p>x</p>".repeat(200)}`;
    const { app } = await serve(withCompressed("index.html", html));
    for (const acceptEncoding of ["br", "gzip", ""]) {
      const response = await app.inject({
        method: "GET",
        url: "/",
        headers: { "accept-encoding": acceptEncoding, host: "hive.example:8787" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
      expect(response.headers["content-security-policy"]).toContain(
        "connect-src 'self' ws://hive.example:8787 wss://hive.example:8787",
      );
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
    }
  });

  it("重新构建后新文件按新的压缩文件发，旧地址连同旧的 .br 一起没了", async () => {
    const oldScript = "old();".repeat(300);
    const newScript = "fresh();".repeat(300);
    const { app, dir, write } = await serve({
      ...withCompressed("index.html", '<script src="/assets/index-old.js"></script>'.repeat(30)),
      ...withCompressed("assets/index-old.js", oldScript),
    });
    const get = (url: string) =>
      app.inject({ method: "GET", url, headers: { "accept-encoding": "br" } });
    expect(brotliDecompressSync((await get("/assets/index-old.js")).rawPayload).toString()).toBe(
      oldScript,
    );

    // 模拟 vite build：清空目录、写新文件，再由 compress-plugin 补上 .br / .gz
    rmSync(path.join(dir, "assets"), { recursive: true });
    for (const [name, content] of Object.entries({
      ...withCompressed("index.html", '<script src="/assets/index-new.js"></script>'.repeat(30)),
      ...withCompressed("assets/index-new.js", newScript),
    })) {
      write(name, content);
    }

    const fresh = await get("/assets/index-new.js");
    expect(fresh.statusCode).toBe(200);
    expect(fresh.headers["content-encoding"]).toBe("br");
    expect(fresh.headers["cache-control"]).toBe(LONG);
    expect(brotliDecompressSync(fresh.rawPayload).toString()).toBe(newScript);
    expect(brotliDecompressSync((await get("/")).rawPayload).toString()).toContain("index-new.js");
    expect((await get("/assets/index-old.js")).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/assets/index-old.js" })).statusCode).toBe(404);
  });

  it("接口、上传、附件下载不压缩也不带长缓存", async () => {
    const { app } = await serve(withCompressed("index.html", "<p>hive</p>".repeat(200)));
    const headers = { authorization: "Bearer test-token", "accept-encoding": "gzip, br" };
    const rooms = await app.inject({ method: "GET", url: "/api/rooms", headers });
    expect(rooms.statusCode).toBe(200);
    expect(rooms.headers["content-encoding"]).toBeUndefined();
    expect(rooms.headers["cache-control"]).not.toBe(LONG);
    expect(rooms.headers.vary).not.toContain("Accept-Encoding");
    expect(rooms.json()).toHaveProperty("rooms");

    const boundary = "----hive-test";
    const upload = await app.inject({
      method: "POST",
      url: "/api/rooms/general/attachments",
      headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="notes.txt"',
        "Content-Type: text/plain",
        "",
        "attachment body ".repeat(100),
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    });
    expect(upload.statusCode).toBe(201);
    const attachment = upload.json() as { id: string };

    const download = await app.inject({
      method: "GET",
      url: `/api/attachments/${attachment.id}`,
      headers,
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-encoding"]).toBeUndefined();
    expect(download.headers["cache-control"]).not.toBe(LONG);
    expect(download.body).toBe("attachment body ".repeat(100));
  });

  it("缓存头按网页根目录下的路径给（含 .br / .gz，Windows 分隔符）", () => {
    expect(staticCacheControl("assets/main-abc.js")).toBe(LONG);
    expect(staticCacheControl("assets/main-abc.js.br")).toBe(LONG);
    expect(staticCacheControl("assets\\main-abc.css.gz")).toBe(LONG);
    expect(staticCacheControl("index.html")).toBe("no-cache");
    expect(staticCacheControl("index.html.br")).toBe("no-cache");
    expect(staticCacheControl("boot-theme.js")).toBe("no-cache");
    expect(staticCacheControl("assets-like.js")).toBe("no-cache");
  });
});
