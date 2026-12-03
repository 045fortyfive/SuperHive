import { useCallback, useRef, useState } from "react";
import { isTaskDirectoryEntry, type MetaResponse, type WhiteboardEntry } from "@superhive/protocol";
import { t } from "./i18n";

/** 推送来的白板变化：和 whiteboard.updated / whiteboard.removed 一一对应 */
export type WhiteboardChange =
  | { entry: WhiteboardEntry }
  | { roomId: string; entryId: string; archivedEntry?: WhiteboardEntry | undefined };

/** 房间快照到达（打开页面、切房间、重连）时，上次拉取过了这么久才再拉一次；中间靠推送跟上 */
export const OVERVIEW_REFRESH_AFTER_MS = 60_000;

/** 当前事项才进总览：归档的、任务目录登记不算 */
function belongs(entry: WhiteboardEntry): boolean {
  return !entry.archivedAt && !isTaskDirectoryEntry(entry);
}

/** 合并一条变化：比手上的旧的不覆盖新的；归档、移除的拿掉 */
export function applyWhiteboardChange(
  current: ReadonlyMap<string, WhiteboardEntry>,
  change: WhiteboardChange,
): ReadonlyMap<string, WhiteboardEntry> {
  const entry = "entry" in change ? change.entry : change.archivedEntry;
  const id = "entry" in change ? change.entry.id : change.entryId;
  const existing = current.get(id);
  if (entry && existing && existing.updatedAt > entry.updatedAt) return current;
  if (entry && belongs(entry)) {
    const next = new Map(current);
    next.set(id, entry);
    return next;
  }
  if (!existing) return current;
  const next = new Map(current);
  next.delete(id);
  return next;
}

/**
 * 「所有房间的进展」的数据：请求者能看到的所有房间白板上的当前事项（GET /api/whiteboard）。
 * 打开页面、重连时拉一次（切房间时一分钟内拉过的不再拉），打开面板时再拉一次；
 * 中间靠推送：Server 把别的房间的白板变化也推给开着网页的人（访客只收得到自己的房间），这里按 id 合并。
 * 拉取途中到达的推送先记下，结果回来后再补上，不会被旧的结果盖掉。
 */
export function useWhiteboardOverview({
  base,
  meta,
  authToken,
}: {
  base: string;
  meta: MetaResponse | undefined;
  authToken: string | undefined;
}) {
  const [entries, setEntries] = useState<ReadonlyMap<string, WhiteboardEntry>>(new Map());
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const loadedAt = useRef(0);
  /** 拉取途中收到的推送（按到达顺序）；没有在拉时为 undefined */
  const inflight = useRef<WhiteboardChange[] | undefined>(undefined);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!meta || !authToken) return;
    const id = ++request.current;
    inflight.current = [];
    setStatus((current) => (current === "ready" ? current : "loading"));
    try {
      const response = await fetch(`${base}/api/whiteboard`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
      const payload = (await response.json()) as { entries: WhiteboardEntry[] };
      if (id !== request.current) return;
      let next: ReadonlyMap<string, WhiteboardEntry> = new Map(
        payload.entries.filter(belongs).map((entry) => [entry.id, entry]),
      );
      for (const change of inflight.current ?? []) next = applyWhiteboardChange(next, change);
      inflight.current = undefined;
      loadedAt.current = Date.now();
      setEntries(next);
      setStatus("ready");
    } catch (reason) {
      if (id !== request.current) return;
      inflight.current = undefined;
      // 拉过一次的照旧显示手上的（推送还在合并），只有从没拉到过才显示失败
      setStatus((current) => (current === "ready" ? current : "error"));
      throw reason;
    }
  }, [authToken, base, meta]);

  const refreshIfStale = useCallback(() => {
    if (Date.now() - loadedAt.current < OVERVIEW_REFRESH_AFTER_MS) return;
    void refresh().catch(() => undefined);
  }, [refresh]);

  const onChange = useCallback((change: WhiteboardChange) => {
    inflight.current?.push(change);
    setEntries((current) => applyWhiteboardChange(current, change));
  }, []);

  const onRoomDeleted = useCallback((roomId: string) => {
    setEntries((current) => {
      const next = new Map([...current].filter(([, entry]) => entry.roomId !== roomId));
      return next.size === current.size ? current : next;
    });
  }, []);

  return { entries, status, refresh, refreshIfStale, onChange, onRoomDeleted };
}

export type WhiteboardOverview = ReturnType<typeof useWhiteboardOverview>;
