import { describe, expect, it } from "vitest";
import { parseRemoteErrorAction, remoteErrorHtml, retryTarget } from "./remote-error.js";

describe("remoteErrorHtml", () => {
  const html = remoteErrorHtml({
    lang: "zh",
    theme: "dark",
    host: "192.168.1.8:8787",
    detail: "net::ERR_CONNECTION_REFUSED (-102)",
  });

  it("写明连不上哪台、原因，给「重试」「关闭」两个按钮", () => {
    expect(html).toContain("<h1>连不上 192.168.1.8:8787</h1>");
    expect(html).toContain("对方的 Hive 可能没开，或者不在同一个网络。");
    expect(html).toContain("net::ERR_CONNECTION_REFUSED (-102)");
    expect(html).toMatch(/<button class="primary" data-action="retry">重试<\/button>/);
    expect(html).toMatch(/<button data-action="close">关闭<\/button>/);
    // 不出启动页才有的「打开日志目录」「退出」
    expect(html).not.toContain('data-action="logs"');
    expect(html).not.toContain('data-action="quit"');
  });

  it("跟着主窗口的主题：深色、浅色、跟随系统", () => {
    expect(html).toContain('data-theme="dark"');
    expect(remoteErrorHtml({ lang: "en", theme: "system", host: "a", detail: "b" })).toContain(
      'data-theme="system"',
    );
  });

  it("一打开就是出错的样子（logo 变灰静止），不播启动动画", () => {
    expect(html).toContain('data-state="error"');
  });

  it("英文界面用英文", () => {
    const en = remoteErrorHtml({ lang: "en", theme: "light", host: "h:1", detail: "x" });
    expect(en).toContain("Couldn&#39;t reach h:1");
    expect(en).toContain(">Retry</button>");
    expect(en).toContain(">Close</button>");
    expect(en).toContain('lang="en"');
  });

  it("对方的地址和报错原文都转义，塞不进标签", () => {
    const evil = remoteErrorHtml({
      lang: "en",
      theme: "light",
      host: '<img src=x onerror="alert(1)">',
      detail: "</script><script>alert(1)</script>",
    });
    expect(evil).not.toContain("<img src=x");
    expect(evil).not.toContain("</script><script>alert(1)");
    expect(evil).toContain("&lt;img src=x");
  });

  it("页面只能跑自己的内联脚本，连不了网", () => {
    expect(html).toContain("default-src 'none'");
  });
});

describe("parseRemoteErrorAction", () => {
  it("按钮经标题传回动作，带序号（连点两次算两次）", () => {
    expect(parseRemoteErrorAction("superhive-remote-error:retry:1")).toBe("retry");
    expect(parseRemoteErrorAction("superhive-remote-error:close:12")).toBe("close");
  });

  it("别的标题都不算：对方页面自己的标题、启动页的动作、拼错的", () => {
    for (const title of [
      "SuperHive",
      "superhive-splash:retry:1",
      "superhive-remote-error:quit:1",
      "superhive-remote-error:retry",
      "x superhive-remote-error:retry:1",
    ]) {
      expect(parseRemoteErrorAction(title)).toBeUndefined();
    }
  });
});

describe("retryTarget", () => {
  const origin = "http://192.168.1.8:8787";
  it("重试刚才失败的那个地址（同一台服务器上的）", () => {
    expect(retryTarget(origin, `${origin}/#build`, `${origin}/?invite=abc`)).toBe(
      `${origin}/?invite=abc`,
    );
  });

  it("失败的地址不是这台服务器的（或者认不出来）就重试最初打开的地址", () => {
    expect(retryTarget(origin, `${origin}/#build`, "http://evil.example/")).toBe(
      `${origin}/#build`,
    );
    expect(retryTarget(origin, `${origin}/#build`, "")).toBe(`${origin}/#build`);
    expect(retryTarget(origin, `${origin}/#build`, "data:text/html,x")).toBe(`${origin}/#build`);
  });
});
