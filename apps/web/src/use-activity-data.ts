import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type {
  ChatMessage,
  Invocation,
  MetaResponse,
  SearchMembersResponse,
  SearchResponse,
  UsageSummary,
} from "@superhive/protocol";
import type { LoadSearchMembers, SearchFn } from "./activity-search";
import { localizeServerPayload } from "./server-text";
import { isInFlight, needsAttention } from "./activity";
import { countTasks, type TaskCounts } from "./activity-tasks";
import type { useAttention } from "./attention-alerts";
import { t } from "./i18n";
import type { ReadStateApi } from "./read-state";
import type { GlobalEvents } from "./use-room-connection";
import { useSchedules } from "./use-schedules";
import { useWhiteboardOverview } from "./use-whiteboard-overview";
import { setModelCatalogLoader } from "./model-catalog";

function olderThan(incoming: Invocation, existing: Invocation | undefined) {
  if (!existing) return false;
  return incoming.attempts !== existing.attempts
    ? incoming.attempts < existing.attempts
    : incoming.updatedAt < existing.updatedAt;
}

function applyTask(tasks: Map<string, Invocation>, invocation: Invocation) {
  if (isInFlight(invocation) || needsAttention(invocation)) tasks.set(invocation.id, invocation);
  else tasks.delete(invocation.id);
}

/** 跨房间的数据：提及我的消息、各房间的 Agent 任务、搜索与用量；随全局事件更新 */
export function useActivityData({
  base,
  meta,
  authToken,
  username,
  currentRoomId,
  readState,
  attentionRef,
  globalEventsRef,
}: {
  base: string;
  meta: MetaResponse | undefined;
  authToken: string | undefined;
  username: string;
  currentRoomId: string;
  readState: ReadStateApi;
  attentionRef: RefObject<ReturnType<typeof useAttention> | undefined>;
  globalEventsRef: RefObject<GlobalEvents>;
}) {
  const [mentionMessages, setMentionMessages] = useState<ChatMessage[]>([]);
  const [activeInvocations, setActiveInvocations] = useState<ReadonlyMap<string, Invocation>>(
    new Map(),
  );
  const [invocationMessages, setInvocationMessages] = useState<ReadonlyMap<string, ChatMessage>>(
    new Map(),
  );
  const [onlineInvocationIds, setOnlineInvocationIds] = useState<ReadonlySet<string>>(new Set());
  const { readSeqs, advance: advanceReadSeqs, apply: applyReadState } = readState;
  const schedules = useSchedules({
    base,
    meta,
    authToken,
    username,
    seenAt: readState.schedulesSeenAt,
    markSeen: readState.markSchedulesSeen,
  });
  const { onInvocation: onScheduleInvocation, onSchedule, refresh: refreshSchedules } = schedules;
  const whiteboardOverview = useWhiteboardOverview({ base, meta, authToken });
  const {
    onChange: onWhiteboard,
    onRoomDeleted: dropRoomWhiteboard,
    refreshIfStale: refreshWhiteboardIfStale,
  } = whiteboardOverview;

  const authorizedJson = useCallback(
    async <T>(path: string): Promise<T> => {
      if (!meta || !authToken) throw new Error(t("尚未连接 Hive Server。"));
      const response = await fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
      return localizeServerPayload((await response.json()) as T);
    },
    [authToken, base, meta],
  );

  // models.dev 资料库（参考价、上下文窗口）按同一份凭证向 Server 查
  useEffect(() => {
    if (!meta || !authToken) return;
    setModelCatalogLoader((models) =>
      authorizedJson(
        `/api/model-catalog?${models.map((model) => `model=${encodeURIComponent(model)}`).join("&")}`,
      ),
    );
    return () => setModelCatalogLoader(undefined);
  }, [authToken, authorizedJson, meta]);

  const loadUsage = useCallback(
    (roomId: string, days: number, alertTokens: number) =>
      authorizedJson<UsageSummary>(
        `/api/rooms/${encodeURIComponent(roomId)}/usage?days=${days}&alert=${Math.round(alertTokens)}`,
      ),
    [authorizedJson],
  );

  const refreshMentions = useCallback(async () => {
    if (!username) return;
    const payload = await authorizedJson<{ messages: ChatMessage[] }>(
      `/api/mentions?username=${encodeURIComponent(username)}`,
    );
    setMentionMessages(payload.messages);
  }, [authorizedJson, username]);

  // 只接收最后一次请求的快照。请求期间的推送按调用保留最新一条，包括已结束、已忽略的，
  // 否则旧快照会让已处理的提醒重现，或清掉新一轮的关闭记录。
  const pendingChanges = useRef<Map<string, Invocation> | undefined>(undefined);
  useEffect(
    () => () => {
      pendingChanges.current = undefined;
    },
    [authToken, base, username],
  );

  const refreshTasks = useCallback(async () => {
    const changes = new Map<string, Invocation>();
    pendingChanges.current = changes;
    try {
      const payload = await authorizedJson<{
        invocations: Invocation[];
        messages: ChatMessage[];
        onlineInvocationIds?: string[];
      }>("/api/invocations");
      if (pendingChanges.current !== changes) return;
      const tasks = new Map(payload.invocations.map((item) => [item.id, item]));
      for (const item of changes.values()) {
        if (!olderThan(item, tasks.get(item.id))) applyTask(tasks, item);
      }
      attentionRef.current?.seed(tasks.values());
      setActiveInvocations(tasks);
      setOnlineInvocationIds(new Set(payload.onlineInvocationIds?.filter((id) => tasks.has(id))));
      setInvocationMessages(new Map(payload.messages.map((message) => [message.id, message])));
    } finally {
      if (pendingChanges.current === changes) pendingChanges.current = undefined;
    }
  }, [authorizedJson]);

  const searchMessages = useCallback<SearchFn>(
    ({ query, roomId, sender, beforeSeq }) => {
      const params = new URLSearchParams({ limit: "50" });
      if (query) params.set("q", query);
      if (roomId) params.set("roomId", roomId);
      if (sender) params.set("sender", sender);
      if (beforeSeq) params.set("beforeSeq", String(beforeSeq));
      return authorizedJson<SearchResponse>(`/api/search?${params}`);
    },
    [authorizedJson],
  );

  const loadSearchMembers = useCallback<LoadSearchMembers>(
    async (roomId) =>
      (
        await authorizedJson<SearchMembersResponse>(
          `/api/search/members${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`,
        )
      ).members,
    [authorizedJson],
  );

  /** 合并一条调用的最新状态：结束了、不用再管的拿掉；比手上的旧的推送不覆盖新的 */
  const mergeInvocation = useCallback((invocation: Invocation) => {
    const changes = pendingChanges.current;
    if (changes && !olderThan(invocation, changes.get(invocation.id))) {
      changes.set(invocation.id, invocation);
    }
    setActiveInvocations((current) => {
      const existing = current.get(invocation.id);
      if (olderThan(invocation, existing)) return current;
      const next = new Map(current);
      applyTask(next, invocation);
      return next;
    });
  }, []);

  // 跨房间数据随全局事件更新：调用状态直接合并，新的提及合并拉取（同一秒内多次活动只查一次）
  useEffect(() => {
    let mentionTimer: number | undefined;
    let taskTimer: number | undefined;
    const debounced = (timer: number | undefined, run: () => Promise<void>, delay: number) => {
      window.clearTimeout(timer);
      return window.setTimeout(() => void run().catch(() => undefined), delay);
    };
    globalEventsRef.current = {
      onInvocation: (invocation) => {
        mergeInvocation(invocation);
        taskTimer = debounced(taskTimer, refreshTasks, 1_000);
        onScheduleInvocation(invocation);
      },
      onSchedule,
      onWhiteboard,
      // 已读位置只管未读数，不收任务提醒：位置是房间开着时直接推到最新一条，不说明哪条结果真看过；
      // 推来的也包括这台设备自己刚写上去的。看过的任务提醒按条走 seenInvocations（见 read-state.ts）
      onReadState: applyReadState,
      onRoomActivity: () => {
        mentionTimer = debounced(mentionTimer, refreshMentions, 800);
      },
      onRoomDeleted: (roomId) => {
        setActiveInvocations((current) => {
          const next = new Map(
            [...current].filter(([, invocation]) => invocation.roomId !== roomId),
          );
          return next.size === current.size ? current : next;
        });
        setMentionMessages((current) => current.filter((message) => message.roomId !== roomId));
        dropRoomWhiteboard(roomId);
        attentionRef.current?.markRoomsSeen([roomId]);
        void refreshTasks().catch(() => undefined);
        void refreshSchedules().catch(() => undefined);
      },
      onSnapshot: () => {
        void refreshMentions().catch(() => undefined);
        void refreshTasks().catch(() => undefined);
        void refreshSchedules().catch(() => undefined);
        refreshWhiteboardIfStale();
      },
    };
    return () => {
      window.clearTimeout(mentionTimer);
      window.clearTimeout(taskTimer);
    };
  }, [
    applyReadState,
    dropRoomWhiteboard,
    mergeInvocation,
    onSchedule,
    onScheduleInvocation,
    refreshMentions,
    refreshSchedules,
    refreshTasks,
    refreshWhiteboardIfStale,
    onWhiteboard,
  ]);

  const unreadMentionCount = useMemo(
    () =>
      mentionMessages.filter(
        (message) =>
          message.roomId !== currentRoomId && message.seq > (readSeqs[message.roomId] ?? 0),
      ).length,
    [currentRoomId, mentionMessages, readSeqs],
  );
  /**
   * 侧栏「Agent 任务」上的数字和房间列表的转圈、计数：和弹窗分段同一个口径（见 taskSection）。
   * 排队的不算「进行中」：还没开始，Agent 离线时会一直排着，算进去看着像卡住了。
   */
  const taskCounts = useMemo(() => countTasks(activeInvocations.values()), [activeInvocations]);
  const roomTaskCounts = useMemo(() => {
    const byRoom = new Map<string, Invocation[]>();
    for (const invocation of activeInvocations.values()) {
      const list = byRoom.get(invocation.roomId);
      if (list) list.push(invocation);
      else byRoom.set(invocation.roomId, [invocation]);
    }
    return new Map<string, TaskCounts>(
      [...byRoom].map(([roomId, list]) => [roomId, countTasks(list)]),
    );
  }, [activeInvocations]);

  function markMentionsRead() {
    const rooms: Record<string, number> = {};
    for (const message of mentionMessages) {
      if (message.seq > (rooms[message.roomId] ?? 0)) rooms[message.roomId] = message.seq;
    }
    advanceReadSeqs(rooms);
  }

  return {
    mentionMessages,
    activeInvocations,
    setActiveInvocations,
    invocationMessages,
    setInvocationMessages,
    mergeInvocation,
    onlineInvocationIds,
    loadUsage,
    refreshMentions,
    refreshTasks,
    searchMessages,
    loadSearchMembers,
    unreadMentionCount,
    taskCounts,
    roomTaskCounts,
    markMentionsRead,
    schedules,
    whiteboardOverview,
  };
}
