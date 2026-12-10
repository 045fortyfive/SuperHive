/**
 * 「加入别人的房间」对话框的开关：侧栏按钮、桌面端菜单、superhive:// 链接（desktop-prompts.ts）都从这里打开。
 * 单独放一个小文件：desktop-prompts.ts 在页面一载入就装上，不用为了它把整个对话框拉进来
 */
export type JoinDialogRequest = {
  /** 填进输入框的链接 */
  initial?: string;
  /** 是从 superhive:// 链接唤起的（浏览器、别的程序发来的）：面板里提醒先看清服务器和房间 */
  fromLink?: boolean;
};

const listeners = new Set<(request: JoinDialogRequest) => void>();

export function onJoinDialogRequest(listener: (request: JoinDialogRequest) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openJoinDialog(initial?: string, options: { fromLink?: boolean } = {}): void {
  const request: JoinDialogRequest = {
    ...(initial ? { initial } : {}),
    ...(options.fromLink ? { fromLink: true } : {}),
  };
  for (const listener of listeners) listener(request);
}

/** 对话框挂在页面上了（进了房间页面才有；首次填名字的页面这类没有） */
export function joinDialogMounted(): boolean {
  return listeners.size > 0;
}
