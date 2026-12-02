import { describe, expect, it } from "vitest";
import { dropIndex, moveRoom, orderRooms, sortRoomsForSidebar } from "./room-reorder";

describe("room order", () => {
  it("sorts by the saved order and keeps unsorted rooms after, in their original order", () => {
    const rooms = ["a", "b", "c", "d"].map((id) => ({ id }));
    expect(orderRooms(rooms, ["c", "a"]).map((room) => room.id)).toEqual(["c", "a", "b", "d"]);
    expect(orderRooms(rooms, ["gone", "d"]).map((room) => room.id)).toEqual(["d", "a", "b", "c"]);
  });
  it("moves a room to a position", () => {
    expect(moveRoom(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
    expect(moveRoom(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
    expect(moveRoom(["a", "b", "c"], "x", 0)).toEqual(["a", "b", "c"]);
  });
  it("puts pinned rooms first in pin order, then the rest by latest message", () => {
    const at = (minute: number) => `2026-11-13T04:${String(minute).padStart(2, "0")}:00.000Z`;
    const { pinned, others } = sortRoomsForSidebar([
      { id: "quiet", createdAt: at(1) },
      { id: "busy", createdAt: at(0), lastActivityAt: at(30) },
      { id: "second", createdAt: at(0), lastActivityAt: at(5), pinned: 1 },
      { id: "first", createdAt: at(0), pinned: 0 },
      { id: "old", createdAt: at(0), lastActivityAt: at(50), archivedAt: at(51) },
      { id: "recent", createdAt: at(0), lastActivityAt: at(20) },
    ]);
    expect(pinned.map((room) => room.id)).toEqual(["first", "second"]);
    // 还没有消息的按创建时间算；已归档的不管多新都放最后
    expect(others.map((room) => room.id)).toEqual(["busy", "recent", "quiet", "old"]);
  });
  it("拖动落位：房间一样高时挪满一格换一个，和原来一样", () => {
    // 3 个 36px 的房间，间隙 0
    const slots = ["a", "b", "c"].map((id, index) => ({ id, top: index * 36, height: 36 }));
    const drag = { from: 0, slots, gap: 0 };
    expect(dropIndex(drag, 0)).toBe(0);
    expect(dropIndex(drag, 36)).toBe(0);
    expect(dropIndex(drag, 37)).toBe(1);
    expect(dropIndex(drag, 73)).toBe(2);
    expect(dropIndex(drag, 500)).toBe(2);
    expect(dropIndex({ ...drag, from: 2 }, -37)).toBe(1);
    expect(dropIndex({ ...drag, from: 2 }, -73)).toBe(0);
  });
  it("拖动落位：整组置顶的组比房间高，拖组时挪过一个房间的高度就换；房间要拖过整个组才换到组后面", () => {
    // 房间 a、展开的飞书组（组头加 3 个房间共 144px）、房间 b
    const slots = [
      { id: "a", top: 0, height: 36 },
      { id: "group:feishu", top: 36, height: 144 },
      { id: "b", top: 180, height: 36 },
    ];
    expect(dropIndex({ from: 1, slots, gap: 0 }, -37)).toBe(0);
    expect(dropIndex({ from: 1, slots, gap: 0 }, 37)).toBe(2);
    expect(dropIndex({ from: 0, slots, gap: 0 }, 100)).toBe(0);
    expect(dropIndex({ from: 0, slots, gap: 0 }, 145)).toBe(1);
  });
});
