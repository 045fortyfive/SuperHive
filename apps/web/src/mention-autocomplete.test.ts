import { describe, expect, it } from "vitest";
import type { Participant } from "@superhive/protocol";
import {
  applyMention,
  draftMentions,
  filterMentionParticipants,
  findMentionContext,
  recentMentionOrder,
  splitDraftMentions,
} from "./mention-autocomplete";

function participant(
  username: string,
  status: Participant["status"] = "online",
  type: Participant["type"] = "human",
): Participant {
  return {
    id: crypto.randomUUID(),
    roomId: "general",
    username,
    type,
    status,
    joinedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
}

describe("mention autocomplete", () => {
  it("finds an empty or partial mention at the caret", () => {
    expect(findMentionContext("hello @", 7)).toEqual({ start: 6, end: 7, query: "" });
    expect(findMentionContext("hello @fro", 10)).toEqual({ start: 6, end: 10, query: "fro" });
    // 紧贴英文的 @（邮箱、abc@）标记出来，由调用方决定只按前缀匹配、选中时补空格
    expect(findMentionContext("mail a@b", 8)).toEqual({
      start: 6,
      end: 8,
      query: "b",
      attached: true,
    });
    // 中文后不用先打空格
    expect(findMentionContext("你好@", 3)).toEqual({ start: 2, end: 3, query: "" });
    expect(findMentionContext("请@rd", 4)).toEqual({ start: 1, end: 4, query: "rd" });
    expect(findMentionContext("@agent done", 11)).toBeUndefined();
  });

  it("filters case-insensitively, excludes self and offline members, ranks prefix matches first", () => {
    const participants = [
      participant("myself"),
      participant("backend-agent", "online", "agent"),
      participant("agent-backup", "busy", "agent"),
      participant("Backend-Bot", "online", "agent"),
      participant("backup-offline", "offline", "agent"),
    ];
    expect(
      filterMentionParticipants(participants, "back", "myself").map((item) => item.username),
    ).toEqual(["backend-agent", "Backend-Bot", "agent-backup"]);
  });

  it("lists every match for a bare @ instead of cutting off after eight", () => {
    const names = ["GLM", "rd-claude", "rd-claude2", "rd-claude3", "rd-claude4", "rd-claude5"];
    const participants = [
      participant("rd"),
      ...[...names, "rd-codex", "rd-copilot", "rd-omp", "rd-opencode"].map((name) =>
        participant(name, "online", "agent"),
      ),
    ];
    const listed = filterMentionParticipants(participants, "", "rd").map((item) => item.username);
    expect(listed).toHaveLength(10);
    expect(listed).toContain("rd-omp");
    expect(listed).toContain("rd-opencode");
  });

  it("puts the members I mentioned most recently first, then the rest alphabetically", () => {
    const participants = ["GLM", "rd-claude", "rd-claude2", "rd-codex", "glm2"].map((name) =>
      participant(name, "online", "agent"),
    );
    const messages = [
      { senderName: "rd", mentions: ["rd-codex"] },
      { senderName: "GLM", mentions: ["rd-claude"] }, // 别人 @ 的不算
      { senderName: "RD", mentions: ["glm2", "RD-CODEX"] },
    ];
    const recent = recentMentionOrder(messages, "rd");
    expect(recent).toEqual(["glm2", "rd-codex"]);
    expect(
      filterMentionParticipants(participants, "", "rd", undefined, recent).map((p) => p.username),
    ).toEqual(["glm2", "rd-codex", "GLM", "rd-claude", "rd-claude2"]);
    // 输入了前缀时，以前缀开头的仍排在前面，同一档里再看最近 @ 过谁
    expect(
      filterMentionParticipants(participants, "rd", "rd", undefined, recent).map((p) => p.username),
    ).toEqual(["rd-codex", "rd-claude", "rd-claude2"]);
  });

  it("also finds agents by their identity, after every name match", () => {
    const participants = [
      { ...participant("rd-bee", "online", "agent"), persona: "负责 review 和发版" },
      { ...participant("rd-claude", "online", "agent"), persona: "通用协作 Agent" },
      { ...participant("release-bot", "online", "agent"), persona: "跑 CI" },
      { ...participant("rd-codex", "online", "agent"), persona: "Release notes" },
    ];
    const names = (query: string, prefixOnly = false) =>
      filterMentionParticipants(participants, query, "rd", undefined, [], prefixOnly).map(
        (p) => p.username,
      );
    // 名字以它开头 > 名字含有 > 身份含有
    expect(names("rel")).toEqual(["release-bot", "rd-codex"]);
    expect(names("发版")).toEqual(["rd-bee"]);
    // 默认身份大家都一样，不参与匹配；一个字太宽，不按身份找；abc@ 后只按名字前缀
    expect(names("协作")).toEqual([]);
    expect(names("发")).toEqual([]);
    expect(names("re", true)).toEqual(["release-bot"]);
  });

  it("only offers prefix matches after abc@ and inserts a space so the mention really counts", () => {
    const participants = ["GLM", "glm2", "rd-claude"].map((name) =>
      participant(name, "online", "agent"),
    );
    const context = findMentionContext("abc@g", 5)!;
    expect(context.attached).toBe(true);
    expect(
      filterMentionParticipants(participants, "lm", "rd", undefined, [], true).map(
        (p) => p.username,
      ),
    ).toEqual([]);
    expect(
      filterMentionParticipants(participants, "g", "rd", undefined, [], true).map(
        (p) => p.username,
      ),
    ).toEqual(["GLM", "glm2"]);
    expect(applyMention("abc@g", context, "GLM")).toEqual({ value: "abc @GLM ", cursor: 9 });
  });

  it("replaces only the active mention and returns the next caret position", () => {
    expect(
      applyMention("ask @fro about this", { start: 4, end: 8, query: "fro" }, "frontend-agent"),
    ).toEqual({ value: "ask @frontend-agent about this", cursor: 20 });
  });
});

describe("draft mention highlighting", () => {
  it("splits mentions out of the draft with the same rules as message bodies", () => {
    expect(splitDraftMentions("@bob 看下 a@b.com，@前端-agent\n")).toEqual([
      { text: "@bob", mention: true },
      { text: " 看下 a@b.com，", mention: false },
      { text: "@前端-agent", mention: true },
      { text: "\n", mention: false },
    ]);
    expect(splitDraftMentions("")).toEqual([]);
  });

  it("detects an existing mention without matching longer names", () => {
    expect(draftMentions("hi @Bob ", "bob")).toBe(true);
    expect(draftMentions("hi @bobby ", "bob")).toBe(false);
    expect(draftMentions("mail a@bob.com", "bob.com")).toBe(false);
    expect(draftMentions("你好@Bob 看下", "bob")).toBe(true);
  });
});

describe("草稿高亮跳过代码", () => {
  it("代码里的 @ 不高亮也不算已提及", () => {
    expect(splitDraftMentions("看 `@rd` 和 @bob")).toEqual([
      { text: "看 `@rd` 和 ", mention: false },
      { text: "@bob", mention: true },
    ]);
    expect(draftMentions("```\n@rd\n```", "rd")).toBe(false);
  });
});

describe("草稿高亮跳过引号和引用行", () => {
  it("引号、引用行里举例的 @ 不高亮也不算已提及，引号在 @ 后面的照常", () => {
    expect(splitDraftMentions("写「@rd …」就行 @bob")).toEqual([
      { text: "写「@rd …」就行 ", mention: false },
      { text: "@bob", mention: true },
    ]);
    expect(draftMentions("开头写「@rd」就行", "rd")).toBe(false);
    expect(draftMentions("> @rd 说的", "rd")).toBe(false);
    expect(draftMentions("@rd 帮我看看「这个」", "rd")).toBe(true);
    expect(draftMentions("看下「这个 @rd", "rd")).toBe(true);
  });
});
