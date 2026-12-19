// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invocation, MetaResponse } from "@superhive/protocol";
import { useActivityData } from "./use-activity-data";
import { useAttention } from "./attention-alerts";
import type { ReadStateApi } from "./read-state";
import type { GlobalEvents } from "./use-room-connection";

const at = "2026-12-19T06:00:00.000Z";
const interrupted = {
  id: "child",
  roomId: "qbar",
  messageId: "delegation",
  agentName: "worker",
  requesterType: "agent",
  requesterName: "planner",
  parentInvocationId: "parent",
  continuation: "delivered",
  status: "timed_out",
  detailText: { key: "bridge.crashedMidTurn" },
  attempts: 1,
  updatedAt: at,
} as Invocation;
const retry = { ...interrupted, attempts: 2, updatedAt: "2026-12-19T06:00:02.000Z" };
const other = { ...interrupted, id: "other", messageId: "other-message", agentName: "other" };

function mount() {
  const requests = vi.fn<() => Promise<Response>>();
  vi.stubGlobal("fetch", requests);
  const attentionRef = { current: undefined as ReturnType<typeof useAttention> | undefined };
  const globalEventsRef = { current: {} as GlobalEvents };
  const meta = {} as MetaResponse;
  const readState = { readSeqs: {} } as ReadStateApi;
  const { result, unmount } = renderHook(() => {
    const data = useActivityData({
      base: "",
      meta,
      authToken: "test",
      username: "rd",
      currentRoomId: "build",
      readState,
      attentionRef,
      globalEventsRef,
    });
    const attention = useAttention({
      username: "rd",
      isOwner: true,
      currentRoomId: "build",
      activeInvocations: data.activeInvocations,
      preferences: { delivery: "page", sound: false },
      roomName: (id) => id,
      onOpen: vi.fn(),
    });
    attentionRef.current = attention;
    return { ...data, ...attention };
  });
  return {
    result,
    unmount,
    // 先发起请求，主动决定何时返回，与 WebSocket 推送交错。
    request(...invocations: Invocation[]) {
      let release!: () => void;
      requests.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          release = () =>
            resolve(
              Response.json({
                invocations,
                messages: invocations.map((item) => ({ id: item.messageId })),
                onlineInvocationIds: invocations.map((item) => item.id),
              }),
            );
        }),
      );
      const pending = result.current.refreshTasks();
      return () =>
        act(async () => {
          release();
          await pending;
        });
    },
    push(invocation: Invocation) {
      act(() => {
        attentionRef.current!.observe(invocation);
        globalEventsRef.current.onInvocation(invocation);
      });
    },
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("跨房间任务重连", () => {
  it("较早的列表最后到，不覆盖新列表、原消息、在线状态和通知", async () => {
    const { request, result } = mount();
    const old = request(other);
    await request(interrupted)();
    await old();
    expect([...result.current.activeInvocations.keys()]).toEqual([interrupted.id]);
    expect([...result.current.invocationMessages.keys()]).toEqual([interrupted.messageId]);
    expect([...result.current.onlineInvocationIds]).toEqual([interrupted.id]);
    expect(result.current.toasts.map((item) => item.invocation.id)).toEqual([interrupted.id]);
  });

  it("请求期间新中断和快照里其他房间的任务都保留，后续完整快照可正常移除", async () => {
    const { request, result, push } = mount();
    const old = request(other);
    push(interrupted);
    await old();
    expect(result.current.activeInvocations.size).toBe(2);
    expect(result.current.toasts).toHaveLength(2);
    await request()();
    expect(result.current.activeInvocations.size).toBe(0);
    expect(result.current.toasts).toHaveLength(0);
  });

  it.each([
    ["忽略", { ...interrupted, resolution: { kind: "dismissed", at } }, undefined],
    ["继续", { ...retry, status: "running" }, "running"],
    ["停止", { ...interrupted, status: "cancelled" }, undefined],
  ] as const)("推送已%s，迟到的旧快照不能恢复上一条提醒", async (_, updated, expected) => {
    const { request, result, push } = mount();
    await request(interrupted)();
    const old = request(interrupted);
    push(updated);
    await old();
    expect(result.current.toasts).toHaveLength(0);
    expect(result.current.activeInvocations.get(interrupted.id)?.status).toBe(expected);
  });

  it("新一轮中断点 × 后再到第一轮列表，刷新也不会重新显示", async () => {
    const { request, result, push, unmount } = mount();
    await request(interrupted)();
    const old = request(interrupted);
    push({ ...retry, status: "running" });
    push(retry);
    act(() => result.current.dismissToast(result.current.toasts[0]!.id));
    await old();
    expect(result.current.toasts).toHaveLength(0);
    expect(result.current.activeInvocations.get(interrupted.id)?.attempts).toBe(2);
    unmount();
    const next = mount();
    await next.request(retry)();
    expect(next.result.current.toasts).toHaveLength(0);
  });

  it("列表里是更新的轮次或同轮更新的状态时，不用更早的推送倒退它", async () => {
    const { request, result, push } = mount();
    const newer = request(
      { ...retry, status: "running" },
      { ...other, status: "running", updatedAt: retry.updatedAt },
    );
    push(interrupted);
    push(other);
    await newer();
    expect(result.current.toasts).toHaveLength(0);
    expect([...result.current.activeInvocations.values()].map((item) => item.status)).toEqual([
      "running",
      "running",
    ]);
  });
});
