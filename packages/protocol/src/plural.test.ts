import { describe, expect, it } from "vitest";
import { hardcodedPlurals, isEnglishSingular } from "./index.js";

it("follows Intl.PluralRules for English", () => {
  expect(isEnglishSingular(1)).toBe(true);
  expect(isEnglishSingular("1")).toBe(true);
  for (const value of [0, 2, 1.5, "x", undefined]) expect(isEnglishSingular(value)).toBe(false);
});

describe("hardcodedPlurals", () => {
  it("flags counts followed by a hardcoded plural noun", () => {
    expect(hardcodedPlurals("前面还有 {0} 段话", "{0} earlier messages")).toEqual(["0"]);
    expect(hardcodedPlurals("{0} 个 CLI 已更新", "{0} CLIs updated")).toEqual(["0"]);
    expect(hardcodedPlurals("{0}等 {1} 人", "{0} and others ({1} people)")).toEqual(["1"]);
    expect(hardcodedPlurals("约 {count} token", "about {count} tokens")).toEqual(["count"]);
  });

  it("accepts plural placeholders and singular-only wording", () => {
    expect(hardcodedPlurals("前面还有 {0} 段话", "{0} earlier {0|message|messages}")).toEqual([]);
    expect(hardcodedPlurals("{0} 毫秒", "{0} ms")).toEqual([]);
    expect(hardcodedPlurals("另有 {0} 条", "{0} more not listed")).toEqual([]);
    expect(hardcodedPlurals("重试了 {count} 次", "Retried {count} time without success")).toEqual(
      [],
    );
  });

  it("only treats parameters followed by a Chinese measure word as counts", () => {
    // {0} 是名字：英文后面跟 agents 不算
    expect(hardcodedPlurals("{0} 的 Agent 需要重启", "{0} agents need a restart")).toEqual([]);
    expect(hardcodedPlurals("{0} 在问：{1}", "{0} asks: {1}")).toEqual([]);
  });

  it("skips the count that a { one, other } template already picks by", () => {
    expect(hardcodedPlurals("追加了 {turns} 轮", "added {turns} turns", ["turns"])).toEqual([]);
  });
});
