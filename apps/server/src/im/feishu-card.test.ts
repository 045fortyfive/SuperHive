import { describe, expect, it } from "vitest";
import {
  countCardElements,
  escapeCardMarkdown,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_MAX_ELEMENTS,
  FEISHU_IMAGES_PER_GROUP,
  FEISHU_OVERFLOW_MAX_OPTIONS,
  FEISHU_SELECT_MAX_OPTIONS,
  renderFeishuCard,
  renderFeishuCardInfo,
  splitLongBody,
  textWidth,
} from "./feishu-card.js";
import { normalizeCardAction } from "./feishu.js";
import { redactRichForGroup } from "./im-groups.js";
import type { ImRich, ImRichImage } from "./types.js";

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
/** 卡片里所有可点的回调按钮：[文字, 类型, 回传的 do] */
const buttonsOf = (card: any) =>
  flatten(card.body.elements)
    .filter((item) => item.tag === "button" && item.behaviors?.[0]?.type === "callback")
    .map((item) => [item.text.content, item.type, item.behaviors[0].value.do]);
const overflowOf = (card: any) =>
  flatten(card.body.elements).filter((item) => item.tag === "overflow");
const fits = (card: unknown) => {
  expect(countCardElements(card)).toBeLessThanOrEqual(FEISHU_CARD_MAX_ELEMENTS);
  expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
};

describe("飞书卡片", () => {
  it("问题卡片：紫色标题与状态标签、选项单独成块、作答提示，网页入口是最底下一行的文字链接", () => {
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
    expect(elements.at(-1)).toEqual({
      tag: "markdown",
      content: "[在网页查看 #12](http://hive.test/?room=general)",
      text_size: "notation",
    });
    expect(flatten(elements).some((item) => item.tag === "button")).toBe(false);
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

  it("已移到下方：标题栏变灰、标签写明，选项和按钮都收掉；之后处理完照常显示结论", () => {
    const moved = renderFeishuCard({
      ...question,
      choice: { multiple: false },
      actions: [{ label: "重试", value: { do: "retry" } }],
      footer: "当前发给 helper",
      moved: { text: "已移到下方 ↓" },
    }) as any;
    const all = flatten(moved.body.elements);
    expect(all.some((item) => ["form", "button", "checker", "input"].includes(item.tag))).toBe(
      false,
    );
    expect(JSON.stringify(moved)).not.toContain("当前发给 helper");
    // 还没处理完：灰色，图标不换成打勾
    expect(moved.header).toMatchObject({
      template: "grey",
      icon: { token: "todo_colorful" },
      text_tag_list: [{ text: { content: "已移到下方 ↓" } }],
    });
    const answered = renderFeishuCard({
      ...question,
      moved: { text: "已移到下方 ↓" },
      resolved: { text: "已回答", ok: true },
    }) as any;
    expect(answered.header).toMatchObject({
      template: "green",
      text_tag_list: [{ text: { content: "已回答" } }],
    });
  });

  it("底部「还有 N 件等你处理」：分隔线下一行小字配「放到下面」；没开回调时只有字；处理完的卡片和群里不显示", () => {
    const rich: ImRich = {
      title: "rd-claude 的回复",
      tone: "reply",
      body: "好了",
      footer: "当前发给 rd-claude",
      pending: {
        text: "还有 2 件等你处理",
        action: { label: "放到下面", value: { do: "resurface" } },
        link: { label: "去网页看", url: "https://hive.test/#build?login=t1" },
      },
      summary: "rd-claude：好了",
    };
    const card = renderFeishuCard(rich) as any;
    const elements = card.body.elements;
    // 放在最底下（脚注那行之后），前面一条分隔线
    expect(elements.at(-2).tag).toBe("hr");
    const row = elements.at(-1);
    expect(row.tag).toBe("column_set");
    expect(JSON.stringify(row.columns[0])).toContain("还有 2 件等你处理");
    expect(JSON.stringify(row.columns[0])).toContain(
      "[去网页看](https://hive.test/#build?login=t1)",
    );
    expect(buttonsOf(card)).toEqual([["放到下面", "default", "resurface"]]);
    expect(row.columns[1].elements[0].behaviors[0].value).toEqual({ hive: "1", do: "resurface" });
    fits(card);

    const textOnly = renderFeishuCard({
      ...rich,
      pending: { text: "还有 2 件等你处理，发「待处理」放到下面" },
    }) as any;
    expect(buttonsOf(textOnly)).toEqual([]);
    expect(textOnly.body.elements.at(-1).content).toContain("发「待处理」放到下面");

    const done = renderFeishuCard({ ...rich, resolved: { text: "已处理", ok: true } }) as any;
    expect(JSON.stringify(done)).not.toContain("等你处理");
    expect(redactRichForGroup(rich).pending).toBeUndefined();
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
    // 紧凑的小按钮横排一行
    const buttons = card.body.elements[1].columns.map((column: any) => column.elements[0]);
    expect(buttons.map((item: any) => [item.type, item.size, item.behaviors[0].value.do])).toEqual([
      ["primary_filled", "small", "retry"],
      ["default", "small", "dismiss"],
    ]);
    expect(card.body.elements[1]).toMatchObject({ tag: "column_set", flex_mode: "flow" });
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

  it("主操作最多 3 个紧凑按钮横排，其余和次要操作收进行末的「…」", () => {
    const card = renderFeishuCard({
      title: "rd-claude 的回复",
      room: "z-code",
      subtitle: "#12 · 10:30",
      tone: "reply",
      body: "好了",
      actions: [
        { label: "继续问它", value: { do: "follow", agent: "rd-claude" }, style: "primary" },
        { label: "切到 #Dev 继续", value: { do: "goto", room: "dev" } },
      ],
      menu: [
        { label: "切换对象", value: { do: "to" } },
        { label: "切换房间", value: { do: "room" } },
        { label: "菜单", value: { do: "menu" } },
      ],
      footer: "当前：z-code → rd-claude",
      link: { label: "网页查看", url: "http://hive.test/?login=x#z-code" },
      summary: "x",
    }) as any;
    expect(card.header.title.content).toBe("z-code｜rd-claude 的回复");
    const elements = card.body.elements as any[];
    // 一行：两个按钮加「…」
    const rows = elements.filter((item) => item.tag === "column_set");
    expect(rows).toHaveLength(1);
    expect(rows[0].columns.map((column: any) => column.elements[0].tag)).toEqual([
      "button",
      "button",
      "overflow",
    ]);
    expect(buttonsOf(card)).toEqual([
      ["继续问它", "primary_filled", "follow"],
      ["切到 #Dev 继续", "default", "goto"],
    ]);
    const [menu] = overflowOf(card);
    expect(menu.behaviors).toEqual([{ type: "callback", value: { hive: "1", do: "more" } }]);
    expect(
      menu.options.map((option: any) => [option.text.content, JSON.parse(option.value)]),
    ).toEqual([
      ["切换对象", { do: "to" }],
      ["切换房间", { do: "room" }],
      ["菜单", { do: "menu" }],
    ]);
    // 最底下一行淡字：当前发给谁 · 网页链接（不再是一个占满一行的按钮）
    expect(elements.at(-1)).toEqual({
      tag: "markdown",
      content:
        "<font color='grey'>当前：z-code → rd-claude</font><font color='grey'> · </font>[网页查看](http://hive.test/?login=x#z-code)",
      text_size: "notation",
    });

    // 没分组的老卡片（库里存着的旧版本）：前 3 个是按钮，其余自动收进「…」
    const legacy = renderFeishuCard({
      title: "控制面板",
      tone: "reply",
      actions: ["选对话对象", "切换房间", "谁在忙", "推送档位", "使用说明"].map((label) => ({
        label,
        value: { do: label },
      })),
      summary: "x",
    }) as any;
    expect(buttonsOf(legacy).map(([label]) => label)).toEqual(["选对话对象", "切换房间", "谁在忙"]);
    expect(overflowOf(legacy)[0].options.map((option: any) => option.text.content)).toEqual([
      "推送档位",
      "使用说明",
    ]);
    // 「…」里的项也有上限
    const crowded = renderFeishuCard({
      title: "x",
      tone: "reply",
      menu: Array.from({ length: 30 }, (_, index) => ({
        label: `项 ${index}`,
        value: { do: "x" },
      })),
      summary: "x",
    }) as any;
    expect(overflowOf(crowded)[0].options).toHaveLength(FEISHU_OVERFLOW_MAX_OPTIONS);
  });

  it("一组选项（房间、对象、档位）全部铺成小按钮，按宽度分行，窄屏再自动换行", () => {
    const card = renderFeishuCard({
      title: "选择对话对象",
      tone: "reply",
      picker: true,
      actions: [
        { label: "rd-claude", value: { do: "target", agent: "rd-claude" }, style: "primary" },
        ...["rd-claude2 · 忙碌", "rd-claude3", "rd-codex · 离线", "rd-kimi", "glm-5"].map(
          (label) => ({ label, value: { do: "target", agent: label } }),
        ),
        { label: "不指定", value: { do: "target", agent: "" } },
      ],
      summary: "x",
    }) as any;
    const rows = (card.body.elements as any[]).filter((item) => item.tag === "column_set");
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => row.flex_mode === "flow")).toBe(true);
    // 选项不收进「…」，都看得见；只有当前项是实心
    expect(overflowOf(card)).toHaveLength(0);
    expect(buttonsOf(card).map(([, type]) => type)).toEqual([
      "primary_filled",
      "default",
      "default",
      "default",
      "default",
      "default",
      "default",
    ]);
    expect(rows.map((row) => row.columns.length).reduce((a, b) => a + b)).toBe(7);
    // 每行按手机卡片宽度装（真机上分栏放不下时会截字，不会自己换行）
    const rowWidth = (row: any) =>
      row.columns
        .map((column: any) => textWidth(column.elements[0].text.content) + 26)
        .reduce((a: number, b: number) => a + b + 8);
    expect(Math.max(...rows.map(rowWidth))).toBeLessThanOrEqual(320);
  });

  it("这张卡片就是为了打开网页时，链接是主按钮", () => {
    const card = renderFeishuCard({
      title: "在网页上打开 Hive",
      tone: "reply",
      body: "点下面的按钮",
      link: { label: "在网页打开", url: "http://hive.test/", button: true },
      summary: "x",
    }) as any;
    const all = flatten(card.body.elements);
    expect(all.find((item) => item.tag === "button")).toMatchObject({
      type: "primary_filled",
      size: "small",
      behaviors: [{ type: "open_url", default_url: "http://hive.test/" }],
    });
    expect(JSON.stringify(card)).not.toContain("](http");
  });

  it("处理完的卡片：按钮、「…」、下拉框和「当前发给谁」都去掉，网页链接留着", () => {
    const card = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      actions: [{ label: "重试", value: { do: "retry" } }],
      menu: [{ label: "菜单", value: { do: "menu" } }],
      more: { placeholder: "更多", actions: [{ label: "x", value: { do: "x" } }] },
      footer: "当前：general → helper",
      note: "rd 在飞书上点了重试",
      link: { label: "到网页处理 #3", url: "http://hive.test/" },
      resolved: { text: "已重试", ok: true },
      summary: "x",
    }) as any;
    expect(card.header.template).toBe("green");
    const all = flatten(card.body.elements);
    expect(all.some((item) => ["button", "overflow", "select_static"].includes(item.tag))).toBe(
      false,
    );
    expect(card.body.elements.map((item: any) => item.content)).toEqual([
      "<font color='grey'>rd 在飞书上点了重试</font>",
      "[到网页处理 #3](http://hive.test/)",
    ]);
  });

  it("长正文先放前面一段，其余收进折叠面板；不在代码块和表格中间切", () => {
    const paragraph = (index: number) => `第 ${index} 段：${"内容".repeat(60)}`;
    const body = Array.from({ length: 12 }, (_, index) => paragraph(index)).join("\n\n");
    const { head, rest } = splitLongBody(body);
    expect(head.length).toBeLessThanOrEqual(800);
    expect(head.endsWith("内容")).toBe(true);
    expect(`${head}\n\n${rest}`).toBe(body);
    // 代码块很长：不在代码块里切
    const code = `开头一句\n\n\`\`\`ts\n${"const a = 1;\n".repeat(200)}\`\`\`\n\n结尾`;
    const split = splitLongBody(code);
    expect(split.head).toBe("开头一句");
    expect(split.rest!.startsWith("```ts")).toBe(true);
    // 表格不拆开
    const table = `${"| a | b |\n".repeat(200)}`;
    expect(splitLongBody(table).rest).toBeUndefined();
    // 短正文不折叠
    expect(splitLongBody("短")).toEqual({ head: "短" });

    const card = renderFeishuCard({ title: "x", tone: "reply", body, summary: "x" }) as any;
    const [first, panel] = card.body.elements;
    expect(first).toEqual({ tag: "markdown", content: head });
    expect(panel).toMatchObject({
      tag: "collapsible_panel",
      expanded: false,
      header: { title: { content: `<font color='grey'>其余 ${rest!.length} 字</font>` } },
      elements: [{ tag: "markdown", content: rest }],
    });
  });

  it("长详情、多个附件、使用说明的其余话题收进折叠面板", () => {
    const card = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      body: "**原因**：exit 1",
      details: [{ title: "完整原因", body: "Error: boom\n    at x (a.ts:1)" }],
      sections: [
        { title: "💬 发消息", body: "直接发" },
        { title: "⌨️ 命令", body: "发 /help", fold: true },
      ],
      attachments: Array.from({ length: 5 }, (_, index) => ({
        name: `f${index}.png`,
        size: "1 KB",
      })),
      summary: "x",
    }) as any;
    const panels = flatten(card.body.elements).filter((item) => item.tag === "collapsible_panel");
    expect(panels.map((panel) => panel.header.title.content)).toEqual([
      "**⌨️ 命令**",
      "<font color='grey'>完整原因</font>",
      "**附件 5 个**",
    ]);
    expect(panels[1].elements[0].content).toBe("Error: boom\n    at x (a.ts:1)");
    // 两三个附件不折叠
    const few = renderFeishuCard({
      title: "x",
      tone: "reply",
      attachments: [{ name: "a.png", size: "1 KB" }],
      summary: "x",
    }) as any;
    expect(few.body.elements[0].tag).toBe("markdown");
  });

  it("合并推送：每条右侧自己的「继续问它」；群里的卡片去掉；条数再多也不超飞书上限", () => {
    const section = (index: number) => ({
      title: `agent-${index} 的回复`,
      subtitle: `#${index} · 10:30`,
      body: `第 ${index} 条`,
      menu: [{ label: "继续问它", value: { do: "follow", agent: `agent-${index}` } }],
    });
    const rich: ImRich = {
      title: "2 条新消息",
      tone: "digest",
      sections: [
        section(1),
        { ...section(2), menu: [...section(2).menu, { label: "菜单", value: { do: "menu" } }] },
      ],
      summary: "x",
    };
    const card = renderFeishuCard(rich) as any;
    // 只有一项：直接是个文字按钮；几项：收进「…」
    expect(buttonsOf(card)).toEqual([["继续问它", "primary_text", "follow"]]);
    expect(overflowOf(card)).toHaveLength(1);
    const group = renderFeishuCard(redactRichForGroup(rich)) as any;
    expect(buttonsOf(group)).toEqual([]);
    expect(overflowOf(group)).toHaveLength(0);

    for (const total of [30, 120]) {
      const many = renderFeishuCard({
        title: `${total} 条新消息`,
        tone: "digest",
        sections: Array.from({ length: total }, (_, index) => section(index)),
        summary: "x",
      });
      fits(many);
      expect(JSON.stringify(many)).toContain(`agent-${total - 1} 的回复`);
    }
  });

  it("正文再长（中文一个字 3 字节）也不超过 30KB：截短并注明到网页看全文", () => {
    const card = renderFeishuCard({
      title: "x",
      tone: "reply",
      body: "很长的中文回复。".repeat(1500),
      note: "正文太长已截断，全文见网页 #1",
      link: { label: "网页查看", url: "http://hive.test/" },
      summary: "x",
    });
    fits(card);
    const text = JSON.stringify(card);
    expect(text).toContain("内容太长，卡片里只放得下前面一部分，全文到网页看");
    expect(text).toContain("[网页查看](http://hive.test/)");
  });

  it("提问选项短：一排小按钮；有长的：每项一行可点的框，整句看得全", () => {
    const short = renderFeishuCard({ ...question, choice: { multiple: false } }) as any;
    expect(buttonsOf(short)).toEqual([
      ["A. 测试", "default", "answer"],
      ["B. 产品", "default", "answer"],
    ]);
    const long = renderFeishuCard({
      ...question,
      options: [
        { key: "A", label: "先在测试环境跑一遍完整的回归，再发正式环境" },
        { key: "B", label: "直接发" },
      ],
      choice: { multiple: false },
    }) as any;
    const boxes = long.body.elements.filter((item: any) => item.tag === "interactive_container");
    expect(boxes.map((box: any) => [box.elements[0].content, box.behaviors[0].value])).toEqual([
      [
        "**<font color='violet'>A</font>**　先在测试环境跑一遍完整的回归，再发正式环境",
        { hive: "1", do: "answer", key: "A" },
      ],
      ["**<font color='violet'>B</font>**　直接发", { hive: "1", do: "answer", key: "B" }],
    ]);
    // 点框和点按钮回调一样
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "answer", key: "A" }, tag: "interactive_container" },
      })!.value,
    ).toEqual({ hive: "1", do: "answer", key: "A" });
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
        picker: true,
        actions: all.slice(0, 6),
        more: { placeholder: `其余 ${total - 6} 个房间，点开选`, actions: all.slice(6) },
        note: "点一下就切换",
        summary: "x",
      }) as any;
      const elements = card.body.elements as any[];
      expect(buttonsOf(card)).toHaveLength(6);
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
      expect(countCardElements(card)).toBe(countElements(card));
      fits(card);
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

  it("下拉框、「…」里选中一项等于点了那个按钮；选项值改不了我们的标记，乱填的不认", () => {
    const pick = (option: unknown, tag = "select_static") =>
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "more" }, tag, option },
      });
    // 「…」（overflow）的回调：action.value 是 behaviors 里的值，action.option 是选中那项的 value
    expect(pick(JSON.stringify({ do: "to" }), "overflow")!.value).toEqual({ hive: "1", do: "to" });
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

describe("飞书卡片里的图片", () => {
  const image = (index: number): ImRichImage => ({
    key: `img_v3_${index}`,
    name: `shot-${index}.png`,
    size: "12.0 KB",
    attachmentId: `att-${index}`,
  });
  const images = (count: number) => Array.from({ length: count }, (_, index) => image(index + 1));
  const reply = (extra: Partial<ImRich>): ImRich => ({
    title: "helper 的回复",
    tone: "reply",
    body: "截图在这",
    summary: "helper：截图在这",
    ...extra,
  });
  const imageBlocks = (card: any) =>
    flatten(card.body.elements).filter((item) => ["img", "img_combination"].includes(item.tag));
  const keysOf = (block: any): string[] =>
    block.tag === "img" ? [block.img_key] : block.img_list.map((item: any) => item.img_key);
  /** 卡片顶层的元素里收着图片的折叠面板 */
  const panelsOf = (card: any) =>
    card.body.elements.filter(
      (item: any) =>
        item.tag === "collapsible_panel" &&
        item.elements.some((child: any) => child.tag === "img_combination"),
    );

  it("1 张是紧跟正文的大图，点了能放大；2、4 张等大方格，3 张一大两小", () => {
    const one = renderFeishuCard(reply({ images: images(1) })) as any;
    expect(one.body.elements[0]).toMatchObject({ tag: "markdown", content: "截图在这" });
    expect(one.body.elements[1]).toEqual({
      tag: "img",
      img_key: "img_v3_1",
      alt: { tag: "plain_text", content: "shot-1.png" },
      scale_type: "crop_top",
      size: "stretch",
      corner_radius: "8px",
      preview: true,
    });
    const modes = [2, 3, 4].map((count) => {
      const card = renderFeishuCard(reply({ images: images(count) })) as any;
      const blocks = imageBlocks(card);
      expect(blocks).toHaveLength(1);
      expect(keysOf(blocks[0])).toEqual(images(count).map((item) => item.key));
      expect(panelsOf(card)).toEqual([]);
      return blocks[0].combination_mode;
    });
    expect(modes).toEqual(["bisect", "triple", "bisect"]);
  });

  it("1 张竖图（手机截图）不撑满宽度：固定 240px 宽、按比例的高，最高 16:9，再长从顶上裁", () => {
    const sized = (width: number, height: number) => {
      const card = renderFeishuCard(reply({ images: [{ ...image(1), width, height }] })) as any;
      const [block] = imageBlocks(card);
      expect(block).toMatchObject({ tag: "img", scale_type: "crop_top", preview: true });
      return block.size;
    };
    expect(sized(780, 1688)).toBe("240px 427px");
    expect(sized(640, 1000)).toBe("240px 375px");
    // 横图、方图、不太竖的图照旧撑满宽度
    expect([sized(2880, 1800), sized(1720, 1774), sized(1000, 1250)]).toEqual([
      "stretch",
      "stretch",
      "stretch",
    ]);
    // 多张时不看宽高，照旧方格
    const two = renderFeishuCard(
      reply({ images: [1, 2].map((index) => ({ ...image(index), width: 780, height: 1688 })) }),
    ) as any;
    expect(imageBlocks(two).map((block) => block.tag)).toEqual(["img_combination"]);
  });

  it("多于 4 张：第一组直接显示，其余收进默认收起的「还有 N 张图」，展开后按组往下排；卡片上没有任何回调按钮", () => {
    expect(FEISHU_IMAGES_PER_GROUP).toBe(4);
    const card = renderFeishuCard(reply({ images: images(10) })) as any;
    const elements = card.body.elements;
    // 正文、第一组、折叠面板，依次排开
    expect(elements.map((item: any) => item.tag)).toEqual([
      "markdown",
      "img_combination",
      "collapsible_panel",
    ]);
    expect([elements[1].combination_mode, keysOf(elements[1])]).toEqual([
      "bisect",
      ["img_v3_1", "img_v3_2", "img_v3_3", "img_v3_4"],
    ]);
    const [panel] = panelsOf(card);
    // 和正文「其余 N 字」同一种面板：默认收起，标题前「›」，灰字写还剩几张
    expect(panel).toMatchObject({
      tag: "collapsible_panel",
      expanded: false,
      header: {
        title: { tag: "markdown", content: "<font color='grey'>还有 6 张图</font>" },
        icon: { tag: "standard_icon", token: "right-small-ccm_outlined" },
        icon_expanded_angle: 90,
      },
      // 图片不缩进：展开后的方格和上面那组一样宽
      padding: "4px 0px 4px 0px",
    });
    // 10 张分成 4、3、3：每组都是两行方格
    expect(panel.elements.map((block: any) => [block.combination_mode, keysOf(block)])).toEqual([
      ["bisect", ["img_v3_5", "img_v3_6", "img_v3_7"]],
      ["bisect", ["img_v3_8", "img_v3_9", "img_v3_10"]],
    ]);
    // 看图全靠飞书客户端：没有翻页之类的回调按钮，服务挂了也能展开、点开大图
    expect(buttonsOf(card)).toEqual([]);
    expect(JSON.stringify(card)).not.toContain("img_page");
    // 处理完的卡片照样能展开
    expect(
      panelsOf(
        renderFeishuCard(reply({ images: images(10), resolved: { text: "已回答", ok: true } })),
      ),
    ).toHaveLength(1);
    fits(card);
    // 合并推送里一节的图多了也一样收起来
    const digest = renderFeishuCard({
      title: "1 条新消息",
      tone: "digest",
      sections: [{ title: "helper 的回复", body: "六张", images: images(6) }],
      summary: "六张",
    }) as any;
    expect(panelsOf(digest)).toHaveLength(1);
    expect(imageBlocks(digest).map(keysOf).flat()).toEqual(images(6).map((item) => item.key));
    // 英文卡片
    const en = renderFeishuCard(reply({ images: images(6), locale: "en" })) as any;
    expect(panelsOf(en)[0].header.title.content).toBe("<font color='grey'>3 more images</font>");
  });

  it("张数在各组之间匀开：每组 3～4 张（只有 5 张时是 3、2），组数和每组最多 4 张时一样", () => {
    const groupSizes = (count: number) => {
      const card = renderFeishuCard(reply({ images: images(count) })) as any;
      const groups = imageBlocks(card).map(keysOf);
      // 每张都看得到，顺序不变
      expect(groups.flat()).toEqual(images(count).map((item) => item.key));
      const hidden = groups.slice(1).flat().length;
      expect(JSON.stringify(panelsOf(card)[0].header)).toContain(`还有 ${hidden} 张图`);
      return groups.map((keys) => keys.length);
    };
    expect([5, 6, 7, 8, 9, 10].map(groupSizes)).toEqual([
      [3, 2],
      [3, 3],
      [4, 3],
      [4, 4],
      [3, 3, 3],
      [4, 3, 3],
    ]);
  });

  it("旧卡片点过翻页（imagesExpanded）：「还有 N 张图」一开始就展开；推送里留着的旧翻页字段不影响排法", () => {
    const legacy = { ...reply({ images: images(6) }), imagePager: true, imagePage: 1 } as ImRich;
    const card = renderFeishuCard(legacy) as any;
    // 旧字段不再生成翻页按钮，照新排法第一组 + 收起的面板
    expect(buttonsOf(card)).toEqual([]);
    expect(panelsOf(card)[0].expanded).toBe(false);
    expect(imageBlocks(card).map(keysOf)[0]).toEqual(["img_v3_1", "img_v3_2", "img_v3_3"]);
    const expanded = renderFeishuCard(reply({ images: images(6), imagesExpanded: true })) as any;
    expect(panelsOf(expanded)[0].expanded).toBe(true);
  });

  it("图片放进去了，剩下的文件写「文件 N 个」；去掉图片重发时图片回到附件清单，只列名字", () => {
    const rich = reply({ images: images(2), attachments: [{ name: "notes.txt", size: "5 B" }] });
    const info = renderFeishuCardInfo(rich);
    expect(info.imagesDropped).toBe(false);
    expect(JSON.stringify(info.card)).toContain("**文件 1 个**");
    const plain = renderFeishuCardInfo(rich, true);
    expect(plain.imagesDropped).toBe(true);
    expect(imageBlocks(plain.card)).toEqual([]);
    const text = JSON.stringify(plain.card);
    expect(text).toContain("**附件 3 个**");
    expect(text).toContain("shot-1.png");
    expect(text).toContain("notes.txt");
  });

  it("合并推送：每条的图片跟在它自己的正文后面；放不下时各节改成只列名字，并告诉调用方", () => {
    const digest: ImRich = {
      title: "2 条新消息",
      tone: "digest",
      sections: [
        { title: "helper 的回复", body: "第一条", images: images(1) },
        { title: "codex 的回复", body: "第二条", images: [image(2), image(3)] },
      ],
      summary: "两条",
    };
    const info = renderFeishuCardInfo(digest);
    expect(info.imagesDropped).toBe(false);
    const elements = (info.card as any).body.elements;
    const order = elements.map((item: any) =>
      item.tag === "markdown" ? item.content : item.tag === "hr" ? "—" : item.tag,
    );
    expect(order).toEqual([
      "**helper 的回复**",
      "第一条",
      "img",
      "—",
      "**codex 的回复**",
      "第二条",
      "img_combination",
    ]);
    // 正文太长：先不放图（只列名字），再合成一段、截短
    const huge: ImRich = {
      ...digest,
      sections: Array.from({ length: 12 }, (_, index) => ({
        title: `第 ${index + 1} 条`,
        body: "很长的一段话".repeat(400),
        images: [image(index + 1)],
      })),
    };
    const cut = renderFeishuCardInfo(huge);
    expect(cut.imagesDropped).toBe(true);
    expect(imageBlocks(cut.card)).toEqual([]);
    expect(JSON.stringify(cut.card)).toContain("📎 shot-1.png（12.0 KB）");
    fits(cut.card);
  });

  it("正文很长时截短文字，正文后的图片保留；群里去掉敏感内容时图片不动", () => {
    const rich = reply({ body: "很长的一段话".repeat(3000), images: images(3) });
    const info = renderFeishuCardInfo(rich);
    expect(info.imagesDropped).toBe(false);
    expect(imageBlocks(info.card)).toHaveLength(1);
    fits(info.card);
    expect(redactRichForGroup(rich).images).toEqual(images(3));
  });
});
