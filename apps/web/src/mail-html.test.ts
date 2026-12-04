// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { MAIL_FRAME_SANDBOX, prepareMailHtml } from "./mail-html";

const bodyOf = (srcdoc: string) => {
  const doc = new DOMParser().parseFromString(srcdoc, "text/html");
  return doc;
};

describe("HTML 邮件放进 sandbox iframe 之前", () => {
  it("脚本、事件属性、表单、嵌入对象、<base>、<meta refresh> 都去掉；sandbox 不给脚本、表单、顶层跳转", () => {
    const { srcdoc } = prepareMailHtml(
      [
        "<html><head><style>.x{color:red}</style><meta http-equiv=refresh content='0;url=https://evil.example'>",
        "<base href='https://evil.example/'></head><body>",
        "<p class=x onclick=alert(1)>正文</p><script>document.body.innerHTML='HACKED'</script>",
        "<img src=x onerror=alert(2)><svg><script>alert(3)</script></svg>",
        "<form action=https://evil.example><input name=p><button>提交</button></form>",
        "<iframe src=https://evil.example></iframe><object data=x></object>",
        "<a href='javascript:alert(4)'>坏链接</a></body></html>",
      ].join(""),
      { showImages: false },
    );
    expect(srcdoc).not.toMatch(
      /<script|onerror|onclick|<form|<input|<iframe|<object|javascript:|evil\.example/i,
    );
    expect(srcdoc).not.toContain("HACKED'");
    const doc = bodyOf(srcdoc);
    expect(doc.body.querySelector("p.x")?.textContent).toBe("正文");
    // 开头的 <style> 留着（邮件的排版靠它）
    expect(doc.body.querySelector("style")?.textContent).toContain(".x{color:red}");
    expect(doc.querySelectorAll("base")).toHaveLength(0);
    // 只留我们自己那几条 meta
    expect(
      [...doc.querySelectorAll("meta")].map(
        (meta) => meta.getAttribute("http-equiv") ?? meta.name ?? "charset",
      ),
    ).not.toContain("refresh");
    // allow-same-origin 只为从外面量正文高度：有它就绝不能再有 allow-scripts（两个一起给，脚本能拆掉沙箱）
    expect(MAIL_FRAME_SANDBOX.split(" ").sort()).toEqual([
      "allow-popups",
      "allow-popups-to-escape-sandbox",
      "allow-same-origin",
    ]);
  });

  it("链接一律新标签页打开、带 noopener；发件人可能伪造时链接点不了，但看得到原地址", () => {
    const html =
      '<a href="https://github.com/advisories/1" target="_self">查看</a><a href="mailto:a@b.com">信</a><a href="#top">回顶部</a><a href="file:///etc/passwd">文件</a>';
    const doc = bodyOf(prepareMailHtml(html, { showImages: false }).srcdoc);
    const [view, mail, anchor, file] = [...doc.body.querySelectorAll("a")];
    expect(view).toMatchObject({ target: "_blank", rel: "noopener noreferrer" });
    expect(view!.getAttribute("href")).toBe("https://github.com/advisories/1");
    expect(mail!.getAttribute("target")).toBe("_blank");
    expect(anchor!.getAttribute("href")).toBe("#top");
    expect(file!.hasAttribute("href")).toBe(false);

    const forged = bodyOf(prepareMailHtml(html, { showImages: false, disableLinks: true }).srcdoc);
    const link = forged.body.querySelector("a")!;
    expect(link.hasAttribute("href")).toBe(false);
    expect(link.getAttribute("title")).toBe("https://github.com/advisories/1");
  });

  it("不显示远程图片时：地址拿掉、CSP 只许 data:；showImages 才放回去；cid 换成的 data: 图片照常显示", () => {
    const html = [
      '<img src="https://track.example.com/open.gif?u=rd" width="1" height="1">',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="logo">',
      '<table background="http://cdn.example.com/bg.png"><tr><td style="background:url(https://cdn.example.com/x.png)">x</td></tr></table>',
      "<style>.hero{background-image:url('https://cdn.example.com/hero.jpg')}</style>",
      '<img srcset="https://cdn.example.com/2x.png 2x">',
    ].join("");
    const hidden = prepareMailHtml(html, { showImages: false });
    expect(hidden.remoteImages).toBe(4);
    const doc = bodyOf(hidden.srcdoc);
    const images = [...doc.body.querySelectorAll("img")];
    expect(images[0]!.hasAttribute("src")).toBe(false);
    expect(images[1]!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(images.some((image) => image.hasAttribute("srcset"))).toBe(false);
    expect(doc.body.querySelector("table")!.hasAttribute("background")).toBe(false);
    const csp = doc
      .querySelector('meta[http-equiv="Content-Security-Policy"]')!
      .getAttribute("content");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src data:;");
    expect(csp).not.toMatch(/https:/);

    const shown = prepareMailHtml(html, { showImages: true });
    const shownDoc = bodyOf(shown.srcdoc);
    expect(shownDoc.body.querySelector("img")!.getAttribute("src")).toBe(
      "https://track.example.com/open.gif?u=rd",
    );
    expect(
      shownDoc.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content"),
    ).toContain("img-src data: https: http:");
    expect(shownDoc.querySelector('meta[name="referrer"]')!.getAttribute("content")).toBe(
      "no-referrer",
    );
  });
});
