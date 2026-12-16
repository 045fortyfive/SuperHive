/**
 * 带到别处的 Agent（本机用 hive join 带进别人房间的）能做的事：让它离线、重新上线、退出对方的房间。
 * 设置 → 这台电脑 → 带到别处的 Agent 和侧栏「你的 Agent 在别人的服务器上」那一行的菜单用同一套，
 * 说法、确认和做完的提示都一样；人在客户端里点就行，不用去终端敲 hive leave。
 */
import type { RemoteJoin } from "@superhive/protocol";
import { confirmAction } from "./confirm-dialog";
import type { ContextMenuItem } from "./context-menu";
import { t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";
import type { RemoteAgentRoom } from "./remote-servers-model";

export type RemoteJoinActionKind = "stop" | "start" | "leave";

type RemoteJoinApi = Pick<LocalAgentsState, "remoteJoinAction" | "removeRemoteJoin">;

/** 对方 Hive 的地址（主机加端口），写在确认和说明里 */
export function remoteJoinServerLabel(server: string): string {
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
}

/** 退出对方的房间收不回（要再进得对方重新邀请）：先问一句 */
export function confirmLeaveRemoteJoin(join: RemoteJoin): Promise<boolean> {
  return confirmAction({
    title: t("让 {0} 退出 {1} 的房间？", { 0: join.name, 1: remoteJoinServerLabel(join.server) }),
    message: t("它会离线，要再加入得对方重新邀请。"),
    confirmLabel: t("退出房间"),
    danger: true,
  });
}

export type RemoteJoinActionResult = {
  /** 做完给人看的一句话 */
  text: string;
  /**
   * 只做成一半：退出房间时离线了、也从清单里删了，但对方没让它退出（它在对方那边还是成员）。
   * 要和没做成一样醒目地提示，不能一闪就没
   */
  partial: boolean;
};

/** 做这件事，返回做完给人看的一句话；没做成时 reject（带 Server 说的原因） */
export async function runRemoteJoinAction(
  local: RemoteJoinApi,
  join: RemoteJoin,
  action: RemoteJoinActionKind,
): Promise<RemoteJoinActionResult> {
  switch (action) {
    case "stop":
      await local.remoteJoinAction(join.id, "stop");
      return { text: t("{0} 已离线。", { 0: join.name }), partial: false };
    case "start": {
      const next = await local.remoteJoinAction(join.id, "start");
      return {
        text:
          next.status === "online"
            ? t("{0} 已重新上线。", { 0: join.name })
            : t("{0} 已在后台启动，还在连接。", { 0: join.name }),
        partial: false,
      };
    }
    case "leave": {
      const result = await local.removeRemoteJoin(join.id, true);
      return result.left
        ? { text: t("{0} 已退出房间。", { 0: join.name }), partial: false }
        : {
            text: t("{0} 已离线并从清单里删掉，但没能退出房间：{1}", {
              0: join.name,
              1: result.leaveError ?? "",
            }),
            partial: true,
          };
    }
  }
}

/** 没做成时的提示：哪件事、为什么 */
export function remoteJoinActionError(
  join: RemoteJoin,
  action: RemoteJoinActionKind,
  reason: unknown,
): string {
  const why = reason instanceof Error ? reason.message : String(reason);
  switch (action) {
    case "stop":
      return t("没能让 {0} 离线：{1}", { 0: join.name, 1: why });
    case "start":
      return t("没能让 {0} 重新上线：{1}", { 0: join.name, 1: why });
    case "leave":
      return t("没能让 {0} 退出房间：{1}", { 0: join.name, 1: why });
  }
}

/**
 * 侧栏里只有你的 Agent 在的那一行的菜单：在线（或连接中）的能让它离线，离线了的能重新上线（记得启动参数时），
 * 都能退出房间；最后是「在设置里查看」。一行里有几个 Agent 时每个一段，菜单项带上名字。
 * 你本人也在的房间（房间列表里那一行）的右键菜单里也放这一段：那里菜单说的是房间，只有一个 Agent 也带上名字（named）
 */
export function remoteAgentRoomMenu(
  row: RemoteAgentRoom,
  options: {
    /** 这台设备能不能管本机（别的设备上登录的房主看得到、管不了） */
    canManage: boolean;
    act: (join: RemoteJoin, action: RemoteJoinActionKind) => void;
    openSettings: (joinId: string) => void;
    /** 菜单项一律带上 Agent 的名字（「让它离线」在房间的菜单里说不清是谁） */
    named?: boolean;
  },
): { title: string; items: ContextMenuItem[] } {
  const room = row.roomId ? `# ${row.roomId}` : t("所有房间");
  const only = row.agents.length === 1 ? row.agents[0] : undefined;
  const single = options.named ? undefined : only;
  const disabled = !options.canManage;
  const forJoin = (join: RemoteJoin): ContextMenuItem[] => {
    const live = join.status !== "stopped";
    const toggle: ContextMenuItem[] = live
      ? [
          {
            label: single ? t("让它离线") : t("让 {0} 离线", { 0: join.name }),
            disabled,
            onSelect: () => options.act(join, "stop"),
          },
        ]
      : join.canRestart
        ? [
            {
              label: single ? t("重新上线") : t("让 {0} 重新上线", { 0: join.name }),
              disabled,
              onSelect: () => options.act(join, "start"),
            },
          ]
        : [];
    return [
      ...toggle,
      {
        label: single ? t("退出房间…") : t("让 {0} 退出房间…", { 0: join.name }),
        danger: true,
        disabled,
        onSelect: () => options.act(join, "leave"),
      },
    ];
  };
  const sections = row.agents.map(forJoin);
  return {
    title: single ? `${single.name} · ${room}` : room,
    items: [
      ...sections.flatMap((section, index) =>
        index === 0 ? section : ["separator" as const, ...section],
      ),
      "separator",
      {
        label: !options.named
          ? t("在设置里查看")
          : only
            ? t("在设置里查看 {0}", { 0: only.name })
            : t("在设置里查看你的 Agent"),
        onSelect: () => options.openSettings((only ?? row.agents[0]!).id),
      },
    ],
  };
}
