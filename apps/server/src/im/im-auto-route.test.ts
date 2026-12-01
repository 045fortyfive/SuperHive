import { describe, expect, it } from "vitest";
import { keywordGuess, parseDirective, type RouteRoom } from "./im-auto-route.js";

const ROOMS: RouteRoom[] = [
  { id: "build", name: "build", agents: ["rd-claude", "rd-claude2"], workspace: "/code/ai-hive" },
  { id: "zwork", name: "zwork", agents: ["rd-codex"], workspace: "/code/zwork-backend" },
  { id: "docs", name: "文档站", agents: ["rd-kimi", "rd-claude"] },
  { id: "dev-ops", name: "SuperHive 运维", agents: ["rd-omp"], lastActivityAt: 10 },
  { id: "design", name: "设计", agents: ["rd-omp"], lastActivityAt: 20 },
];

describe("开头写明去处", () => {
  it("#房间：按 ID、显示名、唯一前缀，忽略大小写；正文去掉去处", () => {
    expect(parseDirective("#zwork 订单接口超时了", ROOMS, "build")).toEqual({
      kind: "room",
      roomId: "zwork",
      content: "订单接口超时了",
    });
    expect(parseDirective("#ZWork：再看下", ROOMS, "build")).toMatchObject({
      roomId: "zwork",
      content: "再看下",
    });
    expect(parseDirective("#文档站 首页改版", ROOMS, "build")).toMatchObject({ roomId: "docs" });
    expect(parseDirective("#文档 首页改版", ROOMS, "build")).toMatchObject({ roomId: "docs" });
    expect(parseDirective("＃zw 看下", ROOMS, "build")).toMatchObject({ roomId: "zwork" });
    // 带空格的房间名写全了按整个名字
    expect(parseDirective("#SuperHive 运维 重启一下", ROOMS, "build")).toEqual({
      kind: "room",
      roomId: "dev-ops",
      content: "重启一下",
    });
  });

  it("#房间 后面不打空格直接写中文也认得，取最长的房间名", () => {
    expect(parseDirective("#zwork帮我看下日志", ROOMS, "build")).toEqual({
      kind: "room",
      roomId: "zwork",
      content: "帮我看下日志",
    });
    expect(parseDirective("#文档站改下首页", ROOMS, "build")).toMatchObject({
      roomId: "docs",
      content: "改下首页",
    });
    // 英文名后面紧跟英文字母不算：#zworker 不是 #zwork
    expect(parseDirective("#zworker 看下", ROOMS, "build")).toEqual({
      kind: "missing",
      sigil: "#",
      token: "zworker",
    });
  });

  it("只写 #房间 时正文为空（中枢据此切过去）", () => {
    expect(parseDirective("#zwork", ROOMS, "build")).toEqual({
      kind: "room",
      roomId: "zwork",
      content: "",
    });
  });

  it("Markdown 标题、消息编号、## 都不是去处", () => {
    expect(parseDirective("# 周报", ROOMS, "build")).toEqual({ kind: "none" });
    expect(parseDirective("#8784 这条怎么看", ROOMS, "build")).toEqual({ kind: "none" });
    expect(parseDirective("## 小结", ROOMS, "build")).toEqual({ kind: "none" });
    expect(parseDirective("看下 #zwork", ROOMS, "build")).toEqual({ kind: "none" });
  });

  it("前缀对上几个房间：列出候选；对不上：没找到", () => {
    expect(parseDirective("#d 看下", ROOMS, "build")).toEqual({
      kind: "ambiguous",
      sigil: "#",
      token: "d",
      // 最近有动静的排前面
      roomIds: ["design", "dev-ops", "docs"],
      content: "看下",
    });
    expect(parseDirective("#bug 登录页挂了", ROOMS, "build")).toEqual({
      kind: "missing",
      sigil: "#",
      token: "bug",
    });
  });

  it("@Agent：当前房间就有的交给原来的简写规则；只在别的一个房间里的发过去并换成全名", () => {
    expect(parseDirective("@claude2 看下", ROOMS, "build")).toEqual({ kind: "none" });
    expect(parseDirective("@rd-codex 看下日志", ROOMS, "build")).toEqual({
      kind: "agent",
      roomId: "zwork",
      agent: "rd-codex",
      content: "@rd-codex 看下日志",
    });
    expect(parseDirective("@codex 看下日志", ROOMS, "build")).toMatchObject({
      kind: "agent",
      roomId: "zwork",
      content: "@rd-codex 看下日志",
    });
    // 当前房间是 zwork 时，rd-claude 在 build 和文档站两个房间里
    expect(parseDirective("@rd-claude 看下", ROOMS, "zwork")).toMatchObject({
      kind: "ambiguous",
      sigil: "@",
      agent: "rd-claude",
      roomIds: ["build", "docs"],
      content: "@rd-claude 看下",
    });
  });

  it("@Agent 在几个房间里：最近有动静的排前面；简写对上几个不同的 Agent：列出名字", () => {
    expect(parseDirective("@rd-omp 看下", ROOMS, "build")).toMatchObject({
      kind: "ambiguous",
      roomIds: ["design", "dev-ops"],
    });
    expect(parseDirective("@rd-c 看下", ROOMS, "design")).toEqual({
      kind: "ambiguous",
      sigil: "@",
      token: "rd-c",
      roomIds: [],
      agents: ["rd-claude", "rd-claude2", "rd-codex"],
      content: "@rd-claude 看下",
    });
  });

  it("@ 的是当前房间里的人、或谁都对不上", () => {
    expect(parseDirective("@张三 这个你看下", ROOMS, "build", ["张三"])).toEqual({ kind: "none" });
    expect(parseDirective("@nobody 看下", ROOMS, "build")).toEqual({
      kind: "missing",
      sigil: "@",
      token: "nobody",
    });
  });

  it("没写去处", () => {
    expect(parseDirective("帮我看下 #zwork 的日志", ROOMS, "build")).toEqual({ kind: "none" });
    expect(parseDirective("", ROOMS, "build")).toEqual({ kind: "none" });
  });
});

describe("关键词兜底", () => {
  it("消息里写到了房间名、工作区目录名或只在那个房间里的 Agent，才分过去", () => {
    expect(keywordGuess("zwork 的订单接口又超时了", ROOMS, "build")).toEqual({
      roomId: "zwork",
      confidence: 0.8,
      by: "keyword",
    });
    expect(keywordGuess("zwork-backend 起不来", ROOMS, "build")).toMatchObject({
      roomId: "zwork",
    });
    expect(keywordGuess("文档站首页再改改", ROOMS, "build")).toMatchObject({ roomId: "docs" });
    expect(keywordGuess("让 rd-codex 再查一下", ROOMS, "build")).toMatchObject({
      roomId: "zwork",
    });
  });

  it("没写到、写到的是当前房间、或者两个房间不相上下：不猜", () => {
    expect(keywordGuess("订单接口又超时了", ROOMS, "build")).toBeUndefined();
    expect(keywordGuess("build 又挂了", ROOMS, "build")).toBeUndefined();
    expect(keywordGuess("zwork 和文档站都看下", ROOMS, "build")).toBeUndefined();
    // 两个房间都有的 Agent 不算线索；词的一部分不算写到
    expect(keywordGuess("rd-claude 看下", ROOMS, "zwork")).toBeUndefined();
    expect(keywordGuess("zworking on it", ROOMS, "build")).toBeUndefined();
    expect(keywordGuess("zwork 看下", ROOMS.slice(1, 2), "build")).toBeUndefined();
  });
});
