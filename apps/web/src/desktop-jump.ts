import { useEffect, useRef } from "react";
import { roomIdPattern } from "./rooms";

/**
 * 客户端让这一页跳到某一条：这一页开在客户端「别人的服务器」里，人点了客户端替它弹的系统通知（@ 我），
 * 客户端打开那个房间以后在页面里记一份 window.__superhiveJump、再发 superhive:jump
 * （见 apps/desktop/src/remote-embed.ts 的 remoteJumpScript）。页面还没挂上监听时，起来后自己读那一份
 */
export type DesktopJump = { roomId: string; messageId: string; messageSeq?: number };

export const DESKTOP_JUMP_EVENT = "superhive:jump";
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 房间、消息 ID 不像样的不要；序号不像样只丢序号 */
export function parseDesktopJump(value: unknown): DesktopJump | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { roomId, messageId, messageSeq } = value as Record<string, unknown>;
  if (typeof roomId !== "string" || !roomIdPattern.test(roomId)) return undefined;
  if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId)) return undefined;
  return {
    roomId,
    messageId,
    ...(typeof messageSeq === "number" && Number.isSafeInteger(messageSeq) && messageSeq > 0
      ? { messageSeq }
      : {}),
  };
}

/** 收客户端让跳的那一条：读完就清掉，同一条不跳两次 */
export function useDesktopJump(onJump: (jump: DesktopJump) => void): void {
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  useEffect(() => {
    const take = () => {
      const holder = window as { __superhiveJump?: unknown };
      const jump = parseDesktopJump(holder.__superhiveJump);
      delete holder.__superhiveJump;
      if (jump) onJumpRef.current(jump);
    };
    take();
    window.addEventListener(DESKTOP_JUMP_EVENT, take);
    return () => window.removeEventListener(DESKTOP_JUMP_EVENT, take);
  }, []);
}
