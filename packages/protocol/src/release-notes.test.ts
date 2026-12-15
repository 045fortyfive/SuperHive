import { describe, expect, it } from "vitest";
import {
  clipReleaseNote,
  MAX_RELEASE_NOTES,
  releaseApiUrl,
  releasePageUrl,
  summarizeNotes,
} from "./release-notes.js";

describe("发布说明摘要（桌面端更新弹窗、网页版更新弹窗、更新后的卡片共用）", () => {
  it("只取「本版改动 / What's changed」那一节，最多 8 条", () => {
    const body = [
      "- 正文前面的列表项不要",
      "### 本版改动",
      ...Array.from({ length: 12 }, (_, index) => `* 第 ${index} 条 / Item ${index}`),
      "### 下载",
      "- 下载说明不要",
    ].join("\r\n");
    const notes = summarizeNotes(body);
    expect(notes).toHaveLength(MAX_RELEASE_NOTES);
    expect(notes[0]).toBe("第 0 条 / Item 0");
    expect(notes.join()).not.toContain("不要");
  });

  it("没有这一节就取正文里的列表项；不是字符串时是空的", () => {
    expect(summarizeNotes("Intro\n- `a` fix\n+ ![img](x.png)second")).toEqual(["a fix", "second"]);
    expect(summarizeNotes(undefined)).toEqual([]);
  });

  it("每条按字符截到 160，不拆开表情", () => {
    const note = clipReleaseNote("🎉".repeat(200));
    expect(Array.from(note)).toHaveLength(160);
    expect(note.endsWith("…")).toBe(true);
    expect(clipReleaseNote("短的")).toBe("短的");
  });

  it("某个版本的 Release 页和 API 地址（带不带 v 都行）", () => {
    expect(releasePageUrl("0.9.8")).toBe(
      "https://github.com/wangrongding/SuperHive/releases/tag/v0.9.8",
    );
    expect(releaseApiUrl("v0.9.8")).toBe(
      "https://api.github.com/repos/wangrongding/SuperHive/releases/tags/v0.9.8",
    );
  });
});
