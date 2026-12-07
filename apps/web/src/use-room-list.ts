import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { MetaResponse, RoomSummary, RoomsResponse } from "@superhive/protocol";
import {
  sortRoomsForSidebar,
  orderRooms,
  storedRoomOrderKey,
  useRoomReorder,
} from "./room-reorder";
import { serverError } from "./server-text";
import type { ReadStateApi } from "./read-state";
import { sortRooms } from "./rooms";
import { applyPinOrder, roomGroupOf, sidebarEntries } from "./room-groups";
import { mergeSidebarEntries } from "./sidebar-remote-rooms";
import type { RemoteGuestRoom } from "./remote-servers-model";
import { t } from "./i18n";

/** 没有别人的房间（浏览器里打开、或没加入过） */
const NO_REMOTE: readonly RemoteGuestRoom[] = [];

/**
 * 房间列表：各房间摘要、已读位置、侧栏排序与置顶。
 * @param remote 别人的服务器上你进得去的房间：并进房间列表，和本机房间一起按最近活跃排（见 sidebar-remote-rooms.ts）
 */
export function useRoomList({
  base,
  authToken,
  meta,
  isOwner,
  username,
  latestSeqRef,
  readState,
  setError,
  remote = NO_REMOTE,
}: {
  base: string;
  authToken: string | undefined;
  meta: MetaResponse | undefined;
  isOwner: boolean;
  username: string;
  latestSeqRef: RefObject<number>;
  readState: ReadStateApi;
  setError: Dispatch<SetStateAction<string | undefined>>;
  remote?: readonly RemoteGuestRoom[] | undefined;
}) {
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const { readSeqs, advance: advanceReadSeqs, sync: syncReadState } = readState;
  const [showArchivedRooms, setShowArchivedRooms] = useState(false);
  // 房间顺序：置顶的在最前（顺序存在服务端，跟着房主走），其余按最近活跃倒序。
  // 鼠标停在列表上或焦点在列表里时，不置顶区暂停重排，免得正要点的房间被新消息顶走
  // 冻结的是不单独置顶的房间一个个的先后（含整组置顶的组里那些），组的位置跟着组里最前的房间走，所以组也一起不动；
  // 并进来的别人的房间（见 sidebar-remote-rooms.ts）也记在里面，鼠标停着时一样不被新消息顶走
  const [roomListFrozen, setRoomListFrozen] = useState<string[]>();
  const orderedRooms = useMemo(() => {
    const sorted = sortRoomsForSidebar(
      rooms
        .filter((room) => showArchivedRooms || !room.archivedAt)
        // 访客看不到房主的置顶
        .map((room) => {
          if (isOwner || (room.pinned === undefined && room.groupPinned === undefined)) return room;
          const { pinned: _pinned, groupPinned: _groupPinned, ...rest } = room;
          void _pinned;
          void _groupPinned;
          return rest;
        }),
    );
    return roomListFrozen
      ? { pinned: sorted.pinned, others: orderRooms(sorted.others, roomListFrozen) }
      : sorted;
  }, [isOwner, roomListFrozen, rooms, showArchivedRooms]);
  /** 侧栏的一项项：房间，或绑了飞书群的房间合成的一组（见 sidebarEntries），再加上别人的服务器上你进得去的房间 */
  const sidebarRooms = useMemo(
    () => mergeSidebarEntries(sidebarEntries(orderedRooms), remote, roomListFrozen),
    [orderedRooms, remote, roomListFrozen],
  );
  /** 置顶区里的先后：房间 ID 和整组置顶的组（group:feishu）排在一起，拖动、上移下移都按它 */
  const pinnedIds = useMemo(
    () => sidebarRooms.pinned.map((entry) => entry.id),
    [sidebarRooms.pinned],
  );
  const freezeRoomList = () =>
    setRoomListFrozen(
      (current) =>
        current ?? [
          // 合在一起以后的一项项（本机房间、飞书组、别人的房间）
          ...sidebarRooms.others.map((entry) => entry.id),
          // 飞书组里的房间也要定住先后：上面记的是整组，这里再按房间 ID 记一遍（orderRooms 认房间 ID）
          ...orderedRooms.others.filter((room) => roomGroupOf(room)).map((room) => room.id),
        ],
    );
  const thawRoomList = (element: HTMLElement) => {
    if (element.matches(":hover") || element.contains(document.activeElement)) return;
    setRoomListFrozen(undefined);
  };
  const refreshRoomsRef = useRef<() => Promise<unknown>>(undefined);
  /**
   * 整份写回置顶列表（房间 ID 和整组置顶的组排在一起）：先在本地改好，服务端确认后会广播新的房间摘要。
   * 组的位置记在组里每个房间的 groupPinned 上，和服务端推来的一样
   */
  const savePinnedRooms = useCallback(
    (next: string[]) => {
      setRooms((current) => applyPinOrder(current, next));
      void fetch(`${base}/api/room-pins`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ roomIds: next }),
      })
        .then(async (response) => {
          if (!response.ok) {
            const failure: unknown = await response.json().catch(() => ({}));
            throw new Error(
              serverError(failure) ?? t("置顶没保存上（{0}）", { 0: response.status }),
            );
          }
        })
        .catch((reason: unknown) => {
          setError(reason instanceof Error ? reason.message : String(reason));
          // 没存上就以服务端为准重新拉一遍
          void refreshRoomsRef.current?.().catch(() => undefined);
        });
    },
    [authToken, base],
  );
  // 拖动和 Alt+↑/↓ 只在置顶区里排序
  const roomReorder = useRoomReorder(pinnedIds, savePinnedRooms);
  useEffect(() => {
    try {
      localStorage.removeItem(storedRoomOrderKey);
    } catch {
      // 清不掉也无妨：已经不再读取
    }
  }, []);
  const activeRoomCount = useMemo(() => rooms.filter((room) => !room.archivedAt).length, [rooms]);

  /**
   * 正看着的房间读到最新：页面在后台时不算（不然开着没看的那台设备会把别的设备上的未读也清掉），
   * 回到前台时再补记
   */
  const markRoomRead = useCallback(
    (roomId: string) => {
      const seq = latestSeqRef.current;
      if (seq <= 0 || document.visibilityState !== "visible") return;
      advanceReadSeqs({ [roomId]: seq });
    },
    [advanceReadSeqs],
  );

  const upsertRoom = useCallback((room: RoomSummary) => {
    setRooms((current) =>
      sortRooms([...current.filter((existing) => existing.id !== room.id), room]),
    );
  }, []);

  /** 房间被彻底删除：从列表里拿掉（置顶的位置由服务端随后推来的摘要更新） */
  const removeRoom = useCallback((roomId: string) => {
    setRooms((current) => current.filter((room) => room.id !== roomId));
  }, []);

  const refreshRooms = useCallback(async () => {
    if (!meta || !authToken) return;
    const response = await fetch(`${base}/api/rooms?includeArchived=true`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) throw new Error(t("房间列表拉取失败 ({0})", { 0: response.status }));
    const payload = (await response.json()) as RoomsResponse;
    setRooms(sortRooms(payload.rooms));
    // 已读位置和 Server 对齐（打开页面、重连时）；对不上只影响未读标记，不报错
    void syncReadState(payload.rooms.map((room) => room.id)).catch(() => undefined);
  }, [authToken, base, meta, syncReadState]);
  refreshRoomsRef.current = refreshRooms;

  useEffect(() => {
    if (!meta || !username) return;
    void refreshRooms().catch((reason: unknown) =>
      setError(reason instanceof Error ? reason.message : String(reason)),
    );
  }, [meta, refreshRooms, username]);

  /** 「标为已读」：房间菜单是一个，分组菜单是组里所有房间 */
  function markRoomReadNow(...targets: RoomSummary[]) {
    advanceReadSeqs(Object.fromEntries(targets.map((room) => [room.id, room.latestSeq])));
  }

  return {
    rooms,
    setRooms,
    readSeqs,
    showArchivedRooms,
    setShowArchivedRooms,
    sidebarRooms,
    pinnedIds,
    freezeRoomList,
    thawRoomList,
    savePinnedRooms,
    roomReorder,
    activeRoomCount,
    markRoomRead,
    upsertRoom,
    removeRoom,
    refreshRooms,
    markRoomReadNow,
  };
}
