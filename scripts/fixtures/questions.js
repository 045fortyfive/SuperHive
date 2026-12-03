/* global window, location, URLSearchParams, MessageEvent */
// 截图用的测试替身：Agent 提问卡片的几种状态。沙箱里没有在跑的 Agent，这里在 build 房间的快照里塞进几条提问和对应的调用：
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --room build \
//     --init-script scripts/fixtures/questions.js --height 2000
// 有：提问的 Agent 收回了的单选题（人在别处另外交代、它已经办完）、还在等你回答的单选题、
// 收回了的自由回答题、房主停止了等待的单选题。
// 地址加 ?q=waiting|withdrawn|stopped 只放那一类（截窄屏时用），默认全放。
(() => {
  const params = new URLSearchParams(location.search);
  const only = params.get("q");
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const agents = ["rd-claude2", "rd-claude3", "rd-claude4", "rd-claude5"];

  const messages = [];
  const invocations = [];
  let seq = 900;
  const push = (item, minutesAgo) => {
    const message = {
      id: uuid(20_000 + messages.length),
      roomId: "build",
      seq: ++seq,
      traceId: uuid(30_000 + messages.length),
      hopCount: 0,
      mentions: [],
      createdAt: iso(minutesAgo),
      ...item,
    };
    messages.push(message);
    return message;
  };
  /** 和服务端 hive_ask_human 发出的正文、结构化文案一个样 */
  const ask = (agent, trigger, question, options, minutesAgo, extra = {}) => {
    const choices = options
      ? `\n（单选）\n${options.map((label, index) => `${String.fromCharCode(65 + index)}. ${label}`).join("\n")}`
      : "";
    const hint = options
      ? `点选选项、填写「其它」，或直接回复这条消息即可把答案交给 ${agent}`
      : `回复这条消息即可把答案交给 ${agent}`;
    return push(
      {
        sender: agent,
        senderType: "agent",
        kind: "question",
        parentMessageId: trigger.id,
        mentions: ["rd"],
        content: `@rd ❓ ${question}${choices}\n（${hint}）`,
        text: { key: "question.ask", params: { asker: "@rd ", question, choices, hint } },
        ...(options
          ? {
              question: {
                options: options.map((label, index) => ({
                  key: String.fromCharCode(65 + index),
                  label,
                })),
                multiple: false,
              },
            }
          : {}),
        ...extra,
      },
      minutesAgo,
    );
  };
  const task = (trigger, agent, status, minutesAgo, extra = {}) =>
    invocations.push({
      id: uuid(50_000 + invocations.length),
      roomId: "build",
      messageId: trigger.id,
      agentId: agent,
      agentName: agent,
      requesterName: "rd",
      requesterType: "human",
      status,
      attempts: 1,
      createdAt: iso(minutesAgo),
      updatedAt: iso(minutesAgo - 1),
      startedAt: iso(minutesAgo),
      finishedAt: iso(minutesAgo - 1),
      ...extra,
    });
  const want = (kind) => !only || only === kind;

  if (want("withdrawn")) {
    const first = push(
      {
        sender: "rd",
        mentions: ["rd-claude2"],
        content:
          "@rd-claude2 把产物卡片改版的说明和 6 张截图发进飞书群「【内部】Z.AI 移动端工作组」",
      },
      70,
    );
    const reason = "rd 在 #903 另外交代过，已经在 #904 发进群了（飞书返回了消息 ID）";
    const asked = ask(
      "rd-claude2",
      first,
      "产物卡片改版（MR !2034）的说明和 6 张改后截图要发进飞书群「【内部】Z.AI 移动端工作组」吗？rd-claude 转来了你的要求，但服务端只认房主本人发起的任务，所以没让我发。你在这里点一下，我马上发。",
      ["发进群", "先不发"],
      68,
      { withdrawn: { reason, at: iso(20) } },
    );
    task(first, "rd-claude2", "completed", 70, {
      questionMessageId: asked.id,
      questionSeq: asked.seq,
      detail: `rd-claude2 收回了提问：${reason}`,
      detailText: {
        key: "invocation.questionWithdrawn",
        params: { name: "rd-claude2", reason },
      },
    });
    const again = push(
      {
        sender: "rd",
        mentions: ["rd-claude2"],
        content: "@rd-claude2 直接发进群吧",
      },
      24,
    );
    push(
      {
        sender: "rd-claude2",
        senderType: "agent",
        parentMessageId: again.id,
        content: "已经发进群了：说明和 6 张截图在一张卡片里，能左右翻页。飞书返回了消息 ID。",
      },
      22,
    );
    task(again, "rd-claude2", "completed", 24);
  }
  if (want("waiting")) {
    const trigger = push(
      {
        sender: "rd",
        mentions: ["rd-claude3"],
        content: "@rd-claude3 合入之前要不要先跑一遍全量测试？",
      },
      15,
    );
    const asked = ask(
      "rd-claude3",
      trigger,
      "全量测试要跑大约 6 分钟，相关的 3 个测试文件已经过了。合入前要跑全量吗？我建议跑全量，server 的 owner-password 用例在负载下偶尔超时，跑一遍能确认不是这次改坏的。",
      ["先跑全量", "只跑相关的就合", "先不合入"],
      14,
    );
    task(trigger, "rd-claude3", "waiting_human", 15, {
      questionMessageId: asked.id,
      questionSeq: asked.seq,
      detail: "等人回答：全量测试要跑大约 6 分钟，相关的 3 个测试文件已经过了。合入前要跑全量吗？",
      detailText: {
        key: "invocation.waitingAnswer",
        params: {
          question: "全量测试要跑大约 6 分钟，相关的 3 个测试文件已经过了。合入前要跑全量吗？",
        },
      },
    });
  }
  if (want("withdrawn")) {
    const trigger = push(
      {
        sender: "rd",
        mentions: ["rd-claude4"],
        content: "@rd-claude4 看看下载目录里那些旧测试包还要不要",
      },
      12,
    );
    const reason = "查到 rd-claude2 在 #880 已经清理过了，下载目录里只剩 0.6.1 的正式包";
    const asked = ask(
      "rd-claude4",
      trigger,
      "~/Downloads 里还有 0.5.99 和 0.4.8 的测试包，一共 1.2 GB，要我删掉吗？",
      undefined,
      11,
      { withdrawn: { reason, at: iso(9) } },
    );
    task(trigger, "rd-claude4", "completed", 12, {
      questionMessageId: asked.id,
      questionSeq: asked.seq,
      detail: `rd-claude4 收回了提问：${reason}`,
      detailText: {
        key: "invocation.questionWithdrawn",
        params: { name: "rd-claude4", reason },
      },
    });
  }
  if (want("stopped")) {
    const trigger = push(
      {
        sender: "rd",
        mentions: ["rd-claude5"],
        content: "@rd-claude5 Windows 巡检要不要现在恢复？",
      },
      8,
    );
    const asked = ask(
      "rd-claude5",
      trigger,
      "飞书授权还没在 Windows 上重新做，现在恢复巡检会一直报授权失败。要先恢复吗？",
      ["现在恢复", "等授权好了再恢复"],
      7,
    );
    task(trigger, "rd-claude5", "cancelled", 8, {
      questionMessageId: asked.id,
      questionSeq: asked.seq,
      detail: "rd 不再回答，已停止",
      detailText: { key: "invocation.stoppedNoAnswer", params: { name: "rd" } },
    });
  }

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot" || data.self?.roomId !== "build")
            return listener.call(this, event);
          const self = data.self;
          const extra = agents
            .filter((name) => !data.participants.some((item) => item.username === name))
            .map((username, index) => ({
              id: uuid(40_000 + index),
              roomId: "build",
              username,
              type: "agent",
              status: "online",
              provider: "claude",
              joinedAt: iso(600),
              lastSeenAt: iso(1),
            }));
          data.participants = [...data.participants, ...extra];
          const idOf = (name) =>
            name === "rd"
              ? self.id
              : (data.participants.find((item) => item.username === name)?.id ?? uuid(1));
          const base = data.latestSeq;
          const seqOf = (value) => base + value - 900;
          const renamed = (text) => text.replace(/#(9\d\d)\b/g, (_, n) => `#${seqOf(Number(n))}`);
          data.messages = [
            ...data.messages,
            ...messages.map(({ sender, senderType, ...item }) => ({
              ...item,
              content: renamed(item.content),
              ...(item.withdrawn
                ? { withdrawn: { ...item.withdrawn, reason: renamed(item.withdrawn.reason) } }
                : {}),
              seq: seqOf(item.seq),
              senderId: idOf(sender),
              senderName: sender === "rd" ? self.username : sender,
              senderType: senderType ?? "human",
            })),
          ];
          data.invocations = [
            ...(data.invocations ?? []),
            ...invocations.map((item) => ({
              ...item,
              agentId: idOf(item.agentId),
              requesterId: self.id,
              requesterName: self.username,
              ...(item.questionSeq ? { questionSeq: seqOf(item.questionSeq) } : {}),
              ...(item.detail ? { detail: renamed(item.detail) } : {}),
              ...(item.detailText?.params?.reason
                ? {
                    detailText: {
                      ...item.detailText,
                      params: {
                        ...item.detailText.params,
                        reason: renamed(item.detailText.params.reason),
                      },
                    },
                  }
                : {}),
            })),
          ];
          data.latestSeq = base + messages.length;
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
})();
