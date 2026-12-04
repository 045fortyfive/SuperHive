import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, RoomSummary, SearchMember, SearchResponse } from "@superhive/protocol";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { Button } from "./button";
import { Select, type SelectOption } from "./select";
import { sortRoomsForSidebar } from "./room-reorder";
import { t } from "./i18n";

/** 搜索条件：关键词、房间、发送人至少有一样才查；beforeSeq 往前翻页 */
export type SearchParams = {
  query: string;
  roomId?: string;
  sender?: string;
  beforeSeq?: number;
};
export type SearchFn = (params: SearchParams) => Promise<SearchResponse>;
/** 「成员」筛选的候选：发过言的人和 Agent；给了房间只列这个房间的 */
export type LoadSearchMembers = (roomId?: string) => Promise<SearchMember[]>;

type SearchState = {
  status: "idle" | "loading" | "done" | "error";
  /** 当前结果对应的关键词（高亮、空结果提示用） */
  query: string;
  results: ChatMessage[];
  hasMore: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
};

const idle: SearchState = {
  status: "idle",
  query: "",
  results: [],
  hasMore: false,
  loadingMore: false,
  moreFailed: false,
};

/**
 * 搜索的请求与分页：关键词输入停顿 250ms 再查，换房间、换成员马上查；过期的响应（条件已经变了）丢掉。
 * loadMore 接着最后一条往前翻一页，翻页失败只标在「加载更多」上，已有结果不动
 */
export function useMessageSearch({
  enabled,
  query,
  roomId,
  sender,
  search,
}: {
  enabled: boolean;
  query: string;
  roomId: string;
  sender: string;
  search: SearchFn;
}) {
  const [state, setState] = useState<SearchState>(idle);
  const text = query.trim();
  const params: SearchParams = {
    query: text,
    ...(roomId ? { roomId } : {}),
    ...(sender ? { sender } : {}),
  };
  const key = JSON.stringify(params);
  const keyRef = useRef(key);
  keyRef.current = key;
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const lastText = useRef(text);

  useEffect(() => {
    if (!enabled) return;
    const typed = lastText.current !== text;
    lastText.current = text;
    if (!text && !roomId && !sender) {
      setState(idle);
      return;
    }
    let cancelled = false;
    setState((current) => ({ ...current, status: "loading", loadingMore: false }));
    const timer = window.setTimeout(
      () => {
        search(paramsRef.current).then(
          (page) => {
            if (cancelled) return;
            setState({
              status: "done",
              query: text,
              results: page.messages,
              hasMore: page.hasMore,
              loadingMore: false,
              moreFailed: false,
            });
          },
          () => !cancelled && setState({ ...idle, status: "error", query: text }),
        );
      },
      typed ? 250 : 0,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // 条件由 key 概括，请求时从 paramsRef 取
  }, [enabled, key, search]);

  const loadMore = useCallback(() => {
    const last = state.results.at(-1);
    if (state.status !== "done" || !state.hasMore || state.loadingMore || !last) return;
    const requested = keyRef.current;
    setState((current) => ({ ...current, loadingMore: true, moreFailed: false }));
    search({ ...paramsRef.current, beforeSeq: last.seq }).then(
      (page) => {
        if (keyRef.current !== requested) return;
        setState((current) => {
          const seen = new Set(current.results.map((message) => message.id));
          return {
            ...current,
            results: [...current.results, ...page.messages.filter((item) => !seen.has(item.id))],
            hasMore: page.hasMore,
            loadingMore: false,
          };
        });
      },
      () => {
        if (keyRef.current !== requested) return;
        setState((current) => ({ ...current, loadingMore: false, moreFailed: true }));
      },
    );
  }, [search, state]);

  return { ...state, loadMore };
}

function RoomsGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M6 2.5 4.5 13.5M11.5 2.5 10 13.5M2.5 5.5h11M2 10.5h11" />
    </svg>
  );
}

function PeopleGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle cx="6" cy="5.5" r="2.5" />
      <path d="M1.5 13.5c.6-2.4 2.3-3.6 4.5-3.6s3.9 1.2 4.5 3.6M10.5 3.2a2.4 2.4 0 0 1 0 4.6M12.4 10.2c1 .6 1.7 1.7 2.1 3.3" />
    </svg>
  );
}

function MemberAvatar({ member }: { member: SearchMember }) {
  return (
    <span
      className={`avatar ${member.type} filter-picker-avatar`}
      style={member.type === "human" ? avatarHueStyle(member.username) : undefined}
      aria-hidden="true"
    >
      <AvatarGlyph
        type={member.type}
        name={member.username}
        provider={member.provider}
        avatar={member.avatar}
      />
    </span>
  );
}

/**
 * 房间筛选：全部房间 / 某个房间。当前房间排最前，其余和侧栏同一个顺序（置顶的在前，其余按最近活跃），
 * 归档的不列；筛着的房间不在列表里（被归档）时也留着，按钮上能看出在筛哪个。
 * 搜索和「所有房间的进展」共用；能看到的房间只有一个时不显示（hidden 为 true）
 */
export function roomPickerOptions(
  rooms: readonly RoomSummary[],
  currentRoomId: string | undefined,
  roomId: string,
): { options: SelectOption[]; hidden: boolean } {
  const current = rooms.find((room) => room.id === currentRoomId);
  const sorted = sortRoomsForSidebar(rooms.filter((room) => !room.archivedAt));
  const ordered = [...sorted.pinned, ...sorted.others];
  const options: SelectOption[] = [
    { value: "", label: t("全部房间"), icon: <RoomsGlyph /> },
    ...[
      ...(current ? [current] : []),
      ...ordered.filter((room) => room.id !== currentRoomId),
      ...(roomId && roomId !== currentRoomId && !ordered.some((room) => room.id === roomId)
        ? [
            rooms.find((room) => room.id === roomId) ??
              ({ id: roomId, name: roomId } as RoomSummary),
          ]
        : []),
    ].map((room) => ({
      value: room.id,
      label: room.name,
      icon: <span className="filter-picker-hash">#</span>,
      ...(room.id === currentRoomId ? { tag: t("当前") } : {}),
    })),
  ];
  return { options, hidden: ordered.length <= 1 };
}

/** 房间筛选的下拉（选项见 roomPickerOptions） */
export function RoomPicker({
  options,
  roomId,
  onRoomChange,
}: {
  options: readonly SelectOption[];
  roomId: string;
  onRoomChange: (roomId: string) => void;
}) {
  return (
    <Select
      appearance="chip"
      value={roomId}
      options={options}
      onChange={onRoomChange}
      aria-label={t("房间")}
      filterLabel={t("过滤房间")}
      filterPlaceholder={t("过滤房间")}
    />
  );
}

/**
 * 搜索框下面的筛选条：房间（全部 / 某个房间；只有一个房间时不显示）、成员（发过言的人和 Agent，带头像）、
 * 不在当前房间时给一个「只搜当前房间」，有筛选时右边「清除筛选」
 */
export function SearchFilterBar({
  rooms,
  currentRoomId,
  roomId,
  sender,
  members,
  membersLoading,
  onRoomChange,
  onSenderChange,
  onMembersOpen,
}: {
  rooms: readonly RoomSummary[];
  currentRoomId?: string | undefined;
  roomId: string;
  sender: string;
  members: readonly SearchMember[];
  membersLoading: boolean;
  onRoomChange: (roomId: string) => void;
  onSenderChange: (sender: string) => void;
  onMembersOpen: () => void;
}) {
  const current = rooms.find((room) => room.id === currentRoomId);
  const { options: roomOptions, hidden } = roomPickerOptions(rooms, currentRoomId, roomId);
  const memberOptions: SelectOption[] = [
    { value: "", label: t("全部成员"), icon: <PeopleGlyph /> },
    ...[
      ...members,
      ...(sender &&
      !members.some((member) => member.username.toLocaleLowerCase() === sender.toLocaleLowerCase())
        ? [{ username: sender, type: "human" as const }]
        : []),
    ].map((member) => ({
      value: member.username,
      label: member.username,
      icon: <MemberAvatar member={member} />,
    })),
  ];
  const showRooms = !hidden;
  return (
    <div className="search-filters" role="group" aria-label={t("筛选")}>
      {showRooms && (
        <RoomPicker options={roomOptions} roomId={roomId} onRoomChange={onRoomChange} />
      )}
      <Select
        appearance="chip"
        value={sender}
        options={memberOptions}
        onChange={onSenderChange}
        aria-label={t("成员")}
        filterLabel={t("过滤成员")}
        filterPlaceholder={t("过滤成员")}
        loading={membersLoading}
        onOpen={onMembersOpen}
      />
      {showRooms && current && roomId !== current.id && (
        <Button variant="ghost" size="sm" onClick={() => onRoomChange(current.id)}>
          {t("只搜当前房间")}
        </Button>
      )}
      {(roomId || sender) && (
        <Button
          variant="ghost"
          size="sm"
          className="search-filter-clear"
          onClick={() => {
            onRoomChange("");
            onSenderChange("");
          }}
        >
          {t("清除筛选")}
        </Button>
      )}
    </div>
  );
}
