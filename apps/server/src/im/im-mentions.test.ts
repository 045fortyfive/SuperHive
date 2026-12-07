import { describe, expect, it } from "vitest";
import {
  dropBrokenAt,
  escapeTextAt,
  feishuCardAt,
  feishuTextAt,
  linkMentions,
  plainExcept,
  trimMentionToken,
} from "./im-mentions.js";

describe("推进群的正文里的真提及", () => {
  it("只留下要变成真提及的半角 @（不分大小写），其余换成全角；代码、引号、引用行、邮箱里的不算", () => {
    const text = [
      "@ZWork 留存为什么降了？@zwork 再看下 token",
      "`@ZWork` 和 a@ZWork.com 不算，「@ZWork」也不算，@nobody 照旧是字",
      "> @ZWork 引用里的不算",
      "```\n@ZWork 代码块里的不算\n```",
    ].join("\n");
    expect(plainExcept(text, ["zwork"])).toBe(
      [
        "@ZWork 留存为什么降了？@zwork 再看下 token",
        "`＠ZWork` 和 a＠ZWork.com 不算，「＠ZWork」也不算，＠nobody 照旧是字",
        "> ＠ZWork 引用里的不算",
        "```\n＠ZWork 代码块里的不算\n```",
      ].join("\n"),
    );
    // 没有要提及的：和原来一样全部换成全角；原文本来就是全角的不会变成提及
    expect(plainExcept("@a ＠b", [])).toBe("＠a ＠b");
    expect(plainExcept("＠ZWork", ["ZWork"])).toBe("＠ZWork");
    // 名字只是更长名字的开头：不算
    expect(plainExcept("@ZWorker", ["ZWork"])).toBe("＠ZWorker");
  });

  it("留下的 @名字 换成平台的提及写法；对不上的、全角的照原样", () => {
    const mentions = [{ id: "ou_zw", name: "ZWork", token: "ZWork" }];
    expect(linkMentions("@zwork 你好 ＠ZWork @other", mentions, feishuTextAt)).toBe(
      '<at user_id="ou_zw">ZWork</at> 你好 ＠ZWork @other',
    );
    expect(linkMentions("问 @ZWork：", mentions, feishuCardAt)).toBe("问 <at id=ou_zw></at>：");
    expect(linkMentions("@ZWork", undefined, feishuCardAt)).toBe("@ZWork");
  });

  it("平台 ID 和名字里的怪字符去掉，拼不出别的标签", () => {
    expect(feishuTextAt({ id: 'ou_x"><b>', name: 'a"<b>' })).toBe('<at user_id="ou_xb">ab</at>');
    expect(feishuCardAt({ id: "ou_x></at><font>" })).toBe("<at id=ou_xatfont></at>");
  });

  it("截断落在提及中间的，半截提及去掉；完整的、没有提及的照原样", () => {
    expect(dropBrokenAt('问 <at user_id="ou_zw">ZW')).toBe("问 ");
    expect(dropBrokenAt('问 <at user_id="ou_')).toBe("问 ");
    expect(dropBrokenAt('<at user_id="ou_zw">ZWork</at> 留存')).toBe(
      '<at user_id="ou_zw">ZWork</at> 留存',
    );
    expect(dropBrokenAt("a < b")).toBe("a < b");
  });

  it("飞书文字消息里原文写的 <at> 标签不生效", () => {
    expect(escapeTextAt('<at user_id="all">所有人</at> <AT id=x> a<b')).toBe(
      '＜at user_id="all">所有人</at> ＜AT id=x> a<b',
    );
  });

  it("名字后面紧跟英文句点、连字符：去掉再认，句点留在提及后面", () => {
    expect(trimMentionToken("zwork.")).toBe("zwork");
    expect(trimMentionToken("a.b")).toBe("a.b");
    const mentions = [{ id: "ou_zw", name: "ZWork", token: "zwork" }];
    const text = plainExcept("Ask @ZWork. Then @zwork-- and @zworks.", ["zwork"]);
    expect(text).toBe("Ask @ZWork. Then @zwork-- and ＠zworks.");
    expect(linkMentions(text, mentions, feishuTextAt)).toBe(
      'Ask <at user_id="ou_zw">ZWork</at>. Then <at user_id="ou_zw">ZWork</at>-- and ＠zworks.',
    );
  });
});
