/**
 * 停掉这个 Server 会断掉什么（GET /api/local/stop-impact，桌面端退出前问人时用，见 apps/desktop/src/background.ts）。
 * 这里数在线连接里的两类，本机 Agent、IM 连接、定时任务在路由里另外数：
 * - 别处接进来的 Agent：不归这台的本机 Agent 管的（别的电脑上 hive join 的、本机手动 join 的），按名字算一个；
 * - 别的设备上开着的页面：不是从这台电脑连的人（房主的手机、别的电脑，访客），登录过的设备按设备算一个。
 */

export type ImpactConnection = {
  participant?: { type: string; username: string } | undefined;
  principal?: { kind: string; deviceId?: string | undefined } | undefined;
  /** 连接来自 Server 所在的这台电脑 */
  local: boolean;
};

export function countConnectionImpact(
  connections: Iterable<ImpactConnection>,
  isLocalAgent: (name: string) => boolean,
): { otherAgents: number; remoteDevices: number } {
  const agents = new Set<string>();
  const devices = new Set<string>();
  let anonymous = 0;
  for (const connection of connections) {
    const participant = connection.participant;
    if (!participant) continue;
    if (participant.type === "agent") {
      if (!isLocalAgent(participant.username)) agents.add(participant.username.toLocaleLowerCase());
      continue;
    }
    if (participant.type !== "human" || connection.local) continue;
    const deviceId = connection.principal?.deviceId;
    if (deviceId) devices.add(deviceId);
    else anonymous += 1;
  }
  return { otherAgents: agents.size, remoteDevices: devices.size + anonymous };
}
