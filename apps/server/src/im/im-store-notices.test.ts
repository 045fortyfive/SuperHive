import { afterEach, describe, expect, it } from "vitest";
import { HiveDatabase } from "../database.js";
import { ImStore } from "./im-store.js";
import { SecretBox } from "./secret-box.js";

describe("已发出的调用提醒卡片", () => {
  const databases: HiveDatabase[] = [];
  afterEach(() => {
    for (const database of databases.splice(0)) database.close();
  });

  it("按调用 ID 前缀精确找到这条调用的卡片：不串到 ID 相同开头的别的调用、别的连接，不看没发出的", () => {
    const database = new HiveDatabase(":memory:");
    databases.push(database);
    const store = new ImStore(database.connection(), SecretBox.open(undefined));
    const connection = (channel: "feishu" | "wechat") =>
      store.createConnection({
        roomId: "general",
        channel,
        ownerName: "Alice",
        ownerActorId: `${channel}-owner`,
        label: channel,
        config: { appId: "test" },
        secret: "test",
      });
    const feishu = connection("feishu");
    const other = connection("wechat");
    const rich = { title: "任务失败", tone: "danger" as const, summary: "x" };
    const push = (connectionId: string, eventKey: string, sent = true) => {
      store.enqueue({ connectionId, eventKey, chatId: "user:alice", text: "x", rich });
      const item = database
        .connection()
        .prepare("SELECT id FROM im_deliveries WHERE connection_id = ? AND event_key = ?")
        .get(connectionId, eventKey) as { id: string };
      if (sent) store.markSent(item.id, `ext-${eventKey}`);
    };
    push(feishu.id, "inv:abc:failed:1");
    push(feishu.id, "inv:abc:timed_out:2");
    push(feishu.id, "inv:abcd:failed:1");
    push(feishu.id, "inv:ab:failed:1");
    push(feishu.id, "inv:abc:blocked:1", false);
    push(other.id, "inv:abc:failed:1");
    expect(
      store
        .sentInvocationNotices(feishu.id, "abc")
        .map((item) => item.eventKey)
        .sort(),
    ).toEqual(["inv:abc:failed:1", "inv:abc:timed_out:2"]);
  });
});
