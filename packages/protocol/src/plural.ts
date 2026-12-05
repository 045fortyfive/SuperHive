/**
 * 英文单复数：网页的 {0|one|other} 和服务端文案目录的 { one, other } 都用它选写法，规则一致。
 * 走 Intl.PluralRules（1 是 one，0、1.5、2 都是 other），不手写 === 1。
 */
const englishRules = new Intl.PluralRules("en");

export function isEnglishSingular(count: unknown): boolean {
  const value = Number(count);
  return Number.isFinite(value) && englishRules.select(value) === "one";
}

/**
 * 中文原文里 {n} 后面紧跟量词，说明 n 是个数（文案检查用）。
 * 只认常见量词和 token；「处理」「只在」「回答」这类会和量词撞字的不收。
 */
const COUNT_IN_CHINESE =
  /\{(\w+)\}\s*(?:个|条|次|张|行|列|项|段|封|位|名|轮|份|种|件|台|篇|页|批|组|字|句|遍|步|层|人|天|周|小时|分钟|秒|毫秒|年|token)/g;
/** 以 s 结尾但不是复数名词的常见词和缩写 */
const NOT_PLURAL = new Set([
  "ms",
  "has",
  "was",
  "does",
  "its",
  "as",
  "yes",
  "always",
  "perhaps",
  "whereas",
  "sometimes",
  "besides",
]);

function looksPlural(word: string): boolean {
  // 缩写的复数：CLIs、URLs、IDs
  if (/^[A-Z]{2,}s$/.test(word)) return true;
  const lower = word.toLowerCase();
  if (lower === "people") return true;
  return /[a-z]s$/.test(lower) && !/(ss|us|is)$/.test(lower) && !NOT_PLURAL.has(lower);
}

/**
 * 英文译文里把数量后面的复数名词写死了的参数名，例如 "{0} earlier messages" 在 1 时会成「1 earlier messages」。
 * 哪些参数是数量看中文原文（{n} 后面紧跟量词）；英文里光秃秃的 {n} 后面三个词以内出现复数名词就算。
 * 网页的 {n|one|other} 后面跟的是花括号，不会被当成写死；服务端 { one, other } 的复数写法用 skip 跳过它的数量参数。
 */
export function hardcodedPlurals(zh: string, en: string, skip: readonly string[] = []): string[] {
  const counts = new Set([...zh.matchAll(COUNT_IN_CHINESE)].map((match) => match[1]!));
  return [...counts].filter(
    (name) =>
      !skip.includes(name) &&
      [...en.matchAll(new RegExp(`\\{${name}\\}((?:\\s+[A-Za-z][A-Za-z'-]*){1,3})`, "g"))].some(
        (match) => match[1]!.trim().split(/\s+/).some(looksPlural),
      ),
  );
}
