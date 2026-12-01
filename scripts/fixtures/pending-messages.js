/* global window, document, location, URLSearchParams, MessageEvent, Event, HTMLTextAreaElement */
// 截图用的测试替身：自己发的消息按下发送就先显示在列表末尾，看「发送中」「还没送达」「没发出去」的样子。
//   pnpm screenshot --url $SANDBOX_URL --init-script scripts/fixtures/pending-messages.js \
//     --action "eval:__pending.send('正常发出去的一条')" --action wait:1500 \
//     --action "eval:__pending.mode = 'hold'" --action "eval:__pending.send('这条停在发送中')"
// 它拦下网页发给 Server 的 message.send，按 window.__pending.mode 处理：
//   deliver（默认）照常发，Server 确认后原地换成正式消息；
//   hold    吞掉、不回确认：先是「发送中」，8 秒后变「还没送达」，点「重试」还是吞掉（改回 deliver 再点就发出去）；
//   reject  吞掉并假装 Server 回了错误（带这条的 clientMessageId），显示「没发出去：原因」，原因见 __pending.reason。
//   delay   过 __pending.delayMs（默认 2000）毫秒再真的发出去：看「发送中」原地换成正式消息的那一下。
// 地址里加 ?pending=hold|reject 设初始模式。__pending.send(正文) 往输入框里填字并点发送。
(() => {
  const control = {
    mode: new URLSearchParams(location.search).get("pending") || "deliver",
    reason: "附件已过期，请重新上传后再发",
    delayMs: 2_000,
    /** 往输入框里填字再点发送按钮；富文本输入框（tiptap）和纯文本输入框都行，不管发送快捷键怎么设 */
    async send(text) {
      const rich = document.querySelector(".composer .ProseMirror");
      const area = document.querySelector("textarea[enterkeyhint]");
      if (rich?.editor) rich.editor.commands.setContent(text);
      else if (area) {
        area.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(
          area,
          text,
        );
        area.dispatchEvent(new Event("input", { bubbles: true }));
      } else throw new Error("没找到输入框");
      // 等 React 把草稿写进状态、发送按钮可点
      const deadline = Date.now() + 3_000;
      for (;;) {
        const button = document.querySelector(".composer-send");
        if (button && !button.disabled) return button.click();
        if (Date.now() > deadline) throw new Error("发送按钮一直不能点");
        await new Promise((resolve) => window.setTimeout(resolve, 50));
      }
    },
  };
  window.__pending = control;
  const nativeSend = window.WebSocket.prototype.send;
  window.WebSocket.prototype.send = function (data) {
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return nativeSend.call(this, data);
    }
    if (event?.type !== "message.send" || control.mode === "deliver")
      return nativeSend.call(this, data);
    if (control.mode === "delay") {
      window.setTimeout(() => nativeSend.call(this, data), control.delayMs);
      return;
    }
    if (control.mode === "reject") {
      const error = {
        type: "error",
        code: "ATTACHMENT_UNAVAILABLE",
        message: control.reason,
        clientMessageId: event.clientMessageId,
      };
      window.setTimeout(
        () => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(error) })),
        80,
      );
    }
  };
})();
