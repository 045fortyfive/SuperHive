import { describe, expect, it } from "vitest";
import {
  escapeCardMarkdown,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_MAX_ELEMENTS,
  FEISHU_SELECT_MAX_OPTIONS,
  renderFeishuCard,
} from "./feishu-card.js";
import { normalizeCardAction } from "./feishu.js";
import type { ImRich } from "./types.js";

const question: ImRich = {
  title: "helper 有问题问你",
  tone: "question",
  body: "通知谁？",
  options: [
    { key: "A", label: "测试" },
    { key: "B", label: "产品" },
  ],
  summary: "helper：通知谁？",
};
const flatten = (elements: any[]): any[] =>
  elements.flatMap((item) => [
    item,
    ...flatten(item.elements ?? []),
    ...flatten((item.columns ?? []).flatMap((column: any) => column.elements ?? [])),
  ]);

describe("飞书卡片", () => {
  it("问题卡片：紫色标题与状态标签、选项单独成块、作答提示与网页按钮", () => {
    const card = renderFeishuCard({
      title: "helper 有问题问你",
      subtitle: "general · #12",
      tone: "question",
      tag: "单选",
      body: "发到哪个环境？",
      options: [
        { key: "A", label: "测试环境" },
        { key: "B", label: "正式环境" },
      ],
      note: "回复这张卡片作答",
      link: { label: "在网页查看 #12", url: "http://hive.test/?room=general" },
      summary: "helper：发到哪个环境？",
    }) as any;
    expect(card.schema).toBe("2.0");
    expect(card.config.summary.content).toBe("helper：发到哪个环境？");
    expect(card.header).toMatchObject({
      title: { content: "helper 有问题问你" },
      subtitle: { content: "general · #12" },
      template: "violet",
      text_tag_list: [{ text: { content: "单选" }, color: "violet" }],
    });
    const elements = card.body.elements as any[];
    expect(elements[0]).toEqual({ tag: "markdown", content: "发到哪个环境？" });
    const options = elements[1].columns[0].elements.map((item: any) => item.content);
    expect(options).toEqual([
      "**<font color='violet'>A</font>**　测试环境",
      "**<font color='violet'>B</font>**　正式环境",
    ]);
    expect(elements.at(-1).columns[0].elements[0]).toMatchObject({
      tag: "button",
      behaviors: [{ type: "open_url", default_url: "http://hive.test/?room=general" }],
    });
    // 卡片 JSON 要能序列化发送
    expect(() => JSON.stringify(card)).not.toThrow();
  });

  it("正文里的尖括号转义，代码块和引用语法保持原样", () => {
    expect(escapeCardMarkdown("用 <at id=all> 和 Map<K, V>")).toBe(
      "用 &#60;at id=all&#62; 和 Map&#60;K, V&#62;",
    );
    expect(escapeCardMarkdown("> 引用\n`a<b>`\n```ts\nconst x: Array<T> = [];\n```")).toBe(
      "> 引用\n`a<b>`\n```ts\nconst x: Array<T> = [];\n```",
    );
  });

  it("合并推送每条一节，没有正文时也不会发出空卡片", () => {
    const digest = renderFeishuCard({
      title: "2 条新消息",
      tone: "digest",
      sections: [
        { title: "a 的回复", subtitle: "general · #1", body: "一" },
        { title: "b 的回复", body: "二" },
      ],
      summary: "a：一；b：二",
    }) as any;
    expect(digest.header.template).toBe("grey");
    expect(digest.body.elements.map((item: any) => item.tag)).toEqual([
      "markdown",
      "markdown",
      "hr",
      "markdown",
      "markdown",
    ]);
    const empty = renderFeishuCard({ title: "x", tone: "reply", summary: "x" }) as any;
    expect(empty.body.elements).toHaveLength(1);
  });

  it("单选：每个选项一个回调按钮，另有「其它」输入框和提交", () => {
    const card = renderFeishuCard({ ...question, choice: { multiple: false } }) as any;
    const all = flatten(card.body.elements);
    const options = all.filter(
      (item) => item.tag === "button" && item.behaviors?.[0]?.type === "callback",
    );
    expect(options.map((item) => [item.text.content, item.behaviors[0].value])).toEqual([
      ["A. 测试", { hive: "1", do: "answer", key: "A" }],
      ["B. 产品", { hive: "1", do: "answer", key: "B" }],
    ]);
    const form = card.body.elements.find((item: any) => item.tag === "form");
    expect(form.elements.map((item: any) => item.tag)).toEqual(["input", "button"]);
    expect(form.elements[1]).toMatchObject({ form_action_type: "submit" });
  });

  it("多选：表单里的勾选框加「其它」，提交一次带回全部；已回答后去掉所有控件并标出选中项", () => {
    const card = renderFeishuCard({ ...question, choice: { multiple: true } }) as any;
    const form = card.body.elements.find((item: any) => item.tag === "form");
    expect(form.elements.map((item: any) => item.name ?? item.tag)).toEqual([
      "opt_A",
      "opt_B",
      "other",
      "answer_submit",
    ]);
    const answered = renderFeishuCard({
      ...question,
      choice: { multiple: true },
      selected: ["B"],
      resolved: { text: "已回答", ok: true },
    }) as any;
    const all = flatten(answered.body.elements);
    expect(all.some((item) => ["form", "button", "checker", "input"].includes(item.tag))).toBe(
      false,
    );
    expect(answered.header).toMatchObject({
      template: "green",
      text_tag_list: [{ text: { content: "已回答" } }],
    });
    expect(JSON.stringify(answered)).toContain("✓ B");
  });

  it("卡片里固定的字按连接的语言画：提交按钮、其它答案、附件标题、空卡片", () => {
    const card = renderFeishuCard({
      ...question,
      choice: { multiple: true },
      attachments: [{ name: "a.png", size: "1 KB" }],
      locale: "en",
    }) as any;
    const text = JSON.stringify(card);
    expect(text).toContain("Other answer (optional)");
    expect(text).toContain('"Submit"');
    expect(text).toContain("**Attachments: 1**");
    expect(text).not.toContain("提交");
    const empty = renderFeishuCard({ title: "x", tone: "reply", summary: "x", locale: "en" });
    expect(JSON.stringify(empty)).toContain("(empty)");
  });

  it("操作按钮、进度步骤；回调只认我们自己的按钮和表单", () => {
    const card = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      steps: [
        { label: "helper", state: "running", detail: "执行命令" },
        { label: "codex", state: "done" },
      ],
      actions: [
        { label: "重试", value: { do: "retry" }, style: "primary" },
        { label: "忽略", value: { do: "dismiss" } },
      ],
      summary: "x",
    }) as any;
    expect(card.body.elements[0].content).toBe(
      "🔄 **helper**\u3000<font color='grey'>执行命令</font>\n✅ **codex**",
    );
    const buttons = card.body.elements[1].columns.map((column: any) => column.elements[0]);
    expect(buttons.map((item: any) => [item.type, item.behaviors[0].value.do])).toEqual([
      ["primary_filled", "retry"],
      ["default", "dismiss"],
    ]);
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "retry" }, tag: "button" },
      }),
    ).toEqual({
      externalId: "om_1",
      chatId: "oc_1",
      operatorId: "ou_1",
      value: { hive: "1", do: "retry" },
    });
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { other: "x" }, tag: "button" },
      }),
    ).toBeUndefined();
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { tag: "button", name: "answer_submit", form_value: { opt_A: true } },
      }),
    ).toMatchObject({ value: { do: "answer_form" }, form: { opt_A: true } });
  });

  it("按钮多或文字长时竖排占满一行，少而短时横排", () => {
    const many = renderFeishuCard({
      title: "选择对话对象",
      tone: "reply",
      actions: ["rd-claude · 空闲", "rd-claude2 · 忙碌", "rd-codex · 空闲", "不指定"].map(
        (label) => ({ label, value: { do: "target", agent: label } }),
      ),
      summary: "x",
    }) as any;
    expect(many.body.elements.map((item: any) => [item.tag, item.width])).toEqual([
      ["button", "fill"],
      ["button", "fill"],
      ["button", "fill"],
      ["button", "fill"],
    ]);
    const few = renderFeishuCard({
      title: "失败",
      tone: "danger",
      actions: [
        { label: "重试", value: { do: "retry" } },
        { label: "忽略", value: { do: "dismiss" } },
      ],
      summary: "x",
    }) as any;
    expect(few.body.elements[0].tag).toBe("column_set");
  });

  it("标题最前面标出房间；短按钮每行 3 个", () => {
    const card = renderFeishuCard({
      title: "rd-claude 的回复",
      room: "z-code",
      subtitle: "#12 · 10:30",
      tone: "reply",
      body: "好了",
      actions: [
        { label: "继续问它", value: { do: "follow" } },
        { label: "切换对象", value: { do: "to" } },
        { label: "切换房间", value: { do: "room" } },
        { label: "菜单", value: { do: "menu" } },
      ],
      link: { label: "网页查看", url: "http://hive.test/" },
      summary: "x",
    }) as any;
    expect(card.header.title.content).toBe("z-code｜rd-claude 的回复");
    const rows = (card.body.elements as any[]).filter((item) => item.tag === "column_set");
    expect(rows.map((row) => row.columns.length)).toEqual([3, 2]);
  });

  it("按钮太多时其余收进下拉框；房间再多也不超出飞书的 200 个元素和 30KB", () => {
    /** 卡片里所有带 tag 的组件和元素（plain_text 也算），和飞书的计数口径一致 */
    const countElements = (node: unknown): number => {
      if (Array.isArray(node))
        return node.reduce((sum: number, item) => sum + countElements(item), 0);
      if (!node || typeof node !== "object") return 0;
      return (
        ("tag" in node ? 1 : 0) +
        Object.values(node).reduce((sum: number, item) => sum + countElements(item), 0)
      );
    };
    const room = (index: number) => ({
      label: `很长的房间名字很长的房间名字 ${index} · 12 人在线 · 3 个进行中 · 2 个等你回答`,
      value: { do: "room", room: `room-with-a-fairly-long-id-${index}` },
    });
    for (const total of [23, 200, 1000]) {
      const all = Array.from({ length: total }, (_, index) => room(index));
      const card = renderFeishuCard({
        title: "切换房间",
        subtitle: "当前：zwork",
        tone: "reply",
        tag: `${total} 个房间`,
        actions: all.slice(0, 6),
        more: { placeholder: `其余 ${total - 6} 个房间，点开选`, actions: all.slice(6) },
        note: "点一下就切换",
        summary: "x",
      }) as any;
      const elements = card.body.elements as any[];
      expect(elements.filter((item) => item.tag === "button")).toHaveLength(6);
      const select = elements.at(-1);
      expect(select).toMatchObject({
        tag: "select_static",
        width: "fill",
        placeholder: { content: `其余 ${total - 6} 个房间，点开选` },
        behaviors: [{ type: "callback", value: { hive: "1", do: "more" } }],
      });
      expect(select.options).toHaveLength(Math.min(total - 6, FEISHU_SELECT_MAX_OPTIONS));
      expect(JSON.parse(select.options[0].value)).toEqual(all[6]!.value);
      expect(countElements(card)).toBeLessThanOrEqual(FEISHU_CARD_MAX_ELEMENTS);
      expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
    }
    // 处理完的卡片连下拉框一起去掉
    const resolved = renderFeishuCard({
      title: "切换房间",
      tone: "reply",
      more: { placeholder: "更多", actions: [room(1)] },
      resolved: { text: "已切换", ok: true },
      summary: "x",
    }) as any;
    expect(flatten(resolved.body.elements).some((item) => item.tag === "select_static")).toBe(
      false,
    );
  });

  it("下拉框选中一项等于点了那个按钮；选项值改不了我们的标记，乱填的不认", () => {
    const pick = (option: unknown) =>
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "more" }, tag: "select_static", option },
      });
    expect(pick(JSON.stringify({ do: "room", room: "build" }))).toEqual({
      externalId: "om_1",
      chatId: "oc_1",
      operatorId: "ou_1",
      value: { hive: "1", do: "room", room: "build" },
    });
    expect(pick(JSON.stringify({ do: "target", agent: "", hive: "0" }))!.value).toEqual({
      hive: "1",
      do: "target",
      agent: "",
    });
    expect(pick("build")).toBeUndefined();
    expect(pick(JSON.stringify({ room: "build" }))).toBeUndefined();
    expect(pick(undefined)).toBeUndefined();
  });
});
