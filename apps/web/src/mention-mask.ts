/*
 * 哪些地方写的 @名字 不算提及：与 @superhive/protocol 的 maskMarkdownCode / maskQuotePairs /
 * maskQuotedText / maskNonMentionText 逐字一致（网页只导入协议类型，避免把 zod 打进页面包）。
 * 服务端按这套规则决定唤醒谁，输入框高亮、消息里的 @ 高亮也按它来，看到高亮的才是真的 @。
 */

/**
 * 把 Markdown 代码（``` / ~~~ 代码块、行内 `code`）替换成等长空白：代码里写的 @名字 是示例，不算提及。
 * 等长替换保留其余文字的位置。未闭合的反引号按普通文字处理（与 CommonMark 一致）；未闭合的代码块延续到结尾。
 */
export function maskMarkdownCode(content: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  const fenced = content.replace(
    /^([ \t]{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\2[`~]*[ \t]*$|(?![\s\S]))/gm,
    blank,
  );
  return fenced.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, blank);
}

/** 成对的中文 / 弯引号：括起来的是举例或转述的原话 */
const quotePairs: Readonly<Record<string, string>> = { "「": "」", "『": "』", "“": "”", "‘": "’" };
const quoteOpeners = new Map(Object.entries(quotePairs).map(([open, close]) => [close, open]));

/**
 * 把「」『』“”‘’ 成对括起来的片段（含引号本身）替换成等长空白。
 * 引号只在同一段里配对（不跨空行）；没闭合的按普通文字处理，与反引号一致；嵌套的以最外层为准。
 * 多出来的右引号（如 it’s 的撇号）不影响配对。
 */
export function maskQuotePairs(content: string): string {
  const masked = content.split("");
  let open: Array<{ char: string; index: number }> = [];
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]!;
    if (char === "\n") {
      const next = content.indexOf("\n", index + 1);
      if (!content.slice(index + 1, next < 0 ? undefined : next).trim()) open = [];
    } else if (char in quotePairs) {
      open.push({ char, index });
    } else {
      const opener = quoteOpeners.get(char);
      let at = opener ? open.length - 1 : -1;
      while (at >= 0 && open[at]!.char !== opener) at -= 1;
      if (at < 0) continue;
      for (let cursor = open[at]!.index; cursor <= index; cursor += 1) {
        if (masked[cursor] !== "\n") masked[cursor] = " ";
      }
      open = open.slice(0, at);
    }
  }
  return masked.join("");
}

/**
 * 把不算提及的部分替换成等长空白：Markdown 引用行（行首 >，是在转述别人的话）和成对引号里的片段。
 * 引用行先遮，里面的引号不会和外面的配对。
 */
export function maskQuotedText(content: string): string {
  return maskQuotePairs(content.replace(/^[ \t]{0,3}>[^\n]*/gm, (line) => " ".repeat(line.length)));
}

/** 代码、引号、引用行里写的 @名字 是举例或转述，都不算提及 */
export function maskNonMentionText(content: string): string {
  return maskQuotedText(maskMarkdownCode(content));
}
