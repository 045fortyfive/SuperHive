import { describe, expect, it, vi } from "vitest";
import type { RemoteJoin } from "@superhive/protocol";
import type { ContextMenuItem } from "./context-menu";
import {
  remoteAgentRoomMenu,
  remoteJoinActionError,
  runRemoteJoinAction,
} from "./remote-join-actions";
import type { RemoteAgentRoom } from "./remote-servers-model";

function join(
  id: string,
  name: string,
  status: RemoteJoin["status"],
  extra: Partial<RemoteJoin> = {},
): RemoteJoin {
  return {
    id,
    server: "http://127.0.0.1:18787",
    roomId: "build",
    name,
    runtime: "bee",
    access: "full",
    cwd: null,
    model: null,
    pid: 100,
    background: true,
    status,
    rooms: [],
    startedAt: "2026-12-11T04:27:00Z",
    updatedAt: "2026-12-11T04:27:00Z",
    stoppedAt: null,
    logFile: null,
    canRestart: true,
    lastError: null,
    ...extra,
  };
}

const row = (...agents: RemoteJoin[]): RemoteAgentRoom => ({
  key: "http://127.0.0.1:18787#build",
  roomId: "build",
  agents,
});

type Item = Exclude<ContextMenuItem, "separator">;
const labels = (items: ContextMenuItem[]) =>
  items.map((item) => (item === "separator" ? "—" : item.label));
const find = (items: ContextMenuItem[], label: string) =>
  items.find((item): item is Item => item !== "separator" && item.label === label)!;

describe("侧栏里只有 Agent 在的那一行的菜单", () => {
  it("在线的：标题写谁在哪个房间；让它离线、退出房间（危险色），最后是在设置里查看；点了把这个 Agent 和要做的事交出去", () => {
    const act = vi.fn();
    const openSettings = vi.fn();
    const bee = join("join-1", "macmini-bee", "online");
    const menu = remoteAgentRoomMenu(row(bee), { canManage: true, act, openSettings });
    expect(menu.title).toBe("macmini-bee · # build");
    expect(labels(menu.items)).toEqual(["让它离线", "退出房间…", "—", "在设置里查看"]);
    expect(find(menu.items, "退出房间…").danger).toBe(true);
    find(menu.items, "让它离线").onSelect();
    expect(act).toHaveBeenLastCalledWith(bee, "stop");
    find(menu.items, "退出房间…").onSelect();
    expect(act).toHaveBeenLastCalledWith(bee, "leave");
    find(menu.items, "在设置里查看").onSelect();
    expect(openSettings).toHaveBeenCalledWith("join-1");
  });

  it("连接中的也能让它离线；离线了、记得启动参数的给重新上线，不记得的只能退出房间", () => {
    const options = { canManage: true, act: vi.fn(), openSettings: vi.fn() };
    expect(labels(remoteAgentRoomMenu(row(join("a", "a", "connecting")), options).items)).toContain(
      "让它离线",
    );
    const stopped = join("b", "b", "stopped");
    const menu = remoteAgentRoomMenu(row(stopped), options);
    expect(labels(menu.items)).toEqual(["重新上线", "退出房间…", "—", "在设置里查看"]);
    find(menu.items, "重新上线").onSelect();
    expect(options.act).toHaveBeenLastCalledWith(stopped, "start");
    expect(
      labels(
        remoteAgentRoomMenu(row(join("c", "c", "stopped", { canRestart: false })), options).items,
      ),
    ).toEqual(["退出房间…", "—", "在设置里查看"]);
  });

  it("一个房间里有几个 Agent：每个一段，菜单项带上名字；标题只写房间", () => {
    const menu = remoteAgentRoomMenu(
      row(join("1", "guest-bot", "online"), join("2", "review-bot", "stopped")),
      { canManage: true, act: vi.fn(), openSettings: vi.fn() },
    );
    expect(menu.title).toBe("# build");
    expect(labels(menu.items)).toEqual([
      "让 guest-bot 离线",
      "让 guest-bot 退出房间…",
      "—",
      "让 review-bot 重新上线",
      "让 review-bot 退出房间…",
      "—",
      "在设置里查看",
    ]);
  });

  it("这台设备管不了本机（别的设备上登录的房主）：能看、能去设置，动手的项是灰的", () => {
    const menu = remoteAgentRoomMenu(row(join("1", "macmini-bee", "online")), {
      canManage: false,
      act: vi.fn(),
      openSettings: vi.fn(),
    });
    expect(find(menu.items, "让它离线").disabled).toBe(true);
    expect(find(menu.items, "退出房间…").disabled).toBe(true);
    expect(find(menu.items, "在设置里查看").disabled).toBeUndefined();
  });

  it("放进房间的右键菜单（named）：只有一个 Agent 也带上名字，「在设置里查看」写查看谁；管不了的照样置灰", () => {
    const openSettings = vi.fn();
    const act = vi.fn();
    const claude = join("join-9", "rd-claude", "online");
    const single = remoteAgentRoomMenu(row(claude), {
      canManage: true,
      act,
      openSettings,
      named: true,
    });
    expect(labels(single.items)).toEqual([
      "让 rd-claude 离线",
      "让 rd-claude 退出房间…",
      "—",
      "在设置里查看 rd-claude",
    ]);
    find(single.items, "让 rd-claude 离线").onSelect();
    expect(act).toHaveBeenLastCalledWith(claude, "stop");
    find(single.items, "在设置里查看 rd-claude").onSelect();
    expect(openSettings).toHaveBeenLastCalledWith("join-9");
    const several = remoteAgentRoomMenu(
      row(join("1", "rd-bee", "stopped"), join("2", "rd-claude", "online")),
      { canManage: false, act, openSettings, named: true },
    );
    expect(labels(several.items)).toEqual([
      "让 rd-bee 重新上线",
      "让 rd-bee 退出房间…",
      "—",
      "让 rd-claude 离线",
      "让 rd-claude 退出房间…",
      "—",
      "在设置里查看你的 Agent",
    ]);
    expect(find(several.items, "让 rd-bee 重新上线").disabled).toBe(true);
    expect(find(several.items, "让 rd-claude 退出房间…").disabled).toBe(true);
    expect(find(several.items, "在设置里查看你的 Agent").disabled).toBeUndefined();
    find(several.items, "在设置里查看你的 Agent").onSelect();
    expect(openSettings).toHaveBeenLastCalledWith("1");
  });

  it("加入了对方所有房间的（没带房间）：标题写所有房间", () => {
    const menu = remoteAgentRoomMenu(
      { key: "x#", roomId: null, agents: [join("1", "macmini-bee", "online", { roomId: null })] },
      { canManage: true, act: vi.fn(), openSettings: vi.fn() },
    );
    expect(menu.title).toBe("macmini-bee · 所有房间");
  });
});

describe("让它离线、重新上线、退出房间：设置和侧栏同一套说法", () => {
  const api = (overrides: Partial<Parameters<typeof runRemoteJoinAction>[0]> = {}) => ({
    remoteJoinAction: vi.fn(async (_id: string, action: "stop" | "start") =>
      join("1", "macmini-bee", action === "stop" ? "stopped" : "online"),
    ),
    removeRemoteJoin: vi.fn(async () => ({ removed: true as const, left: true })),
    ...overrides,
  });
  const bee = join("1", "macmini-bee", "online");

  it("做完说一句结果", async () => {
    const local = api();
    expect(await runRemoteJoinAction(local, bee, "stop")).toEqual({
      text: "macmini-bee 已离线。",
      partial: false,
    });
    expect(local.remoteJoinAction).toHaveBeenLastCalledWith("1", "stop");
    expect(await runRemoteJoinAction(local, bee, "start")).toEqual({
      text: "macmini-bee 已重新上线。",
      partial: false,
    });
    expect(await runRemoteJoinAction(local, bee, "leave")).toEqual({
      text: "macmini-bee 已退出房间。",
      partial: false,
    });
    expect(local.removeRemoteJoin).toHaveBeenCalledWith("1", true);
  });

  it("后台起了还没连上、对方没让它退出：照实说；没能退出房间算只做成一半，要醒目地提示", async () => {
    const local = api({
      remoteJoinAction: vi.fn(async () => join("1", "macmini-bee", "connecting")),
      removeRemoteJoin: vi.fn(async () => ({
        removed: true as const,
        left: false,
        leaveError: "连不上对方",
      })),
    });
    expect(await runRemoteJoinAction(local, bee, "start")).toEqual({
      text: "macmini-bee 已在后台启动，还在连接。",
      partial: false,
    });
    // 它在对方那边还是成员：和没做成一样用红条提示，不能一闪就没
    expect(await runRemoteJoinAction(local, bee, "leave")).toEqual({
      text: "macmini-bee 已离线并从清单里删掉，但没能退出房间：连不上对方",
      partial: true,
    });
  });

  it("没做成：说清是哪件事、为什么", () => {
    expect(remoteJoinActionError(bee, "stop", new Error("进程不在了"))).toBe(
      "没能让 macmini-bee 离线：进程不在了",
    );
    expect(remoteJoinActionError(bee, "leave", "超时")).toBe("没能让 macmini-bee 退出房间：超时");
  });
});
