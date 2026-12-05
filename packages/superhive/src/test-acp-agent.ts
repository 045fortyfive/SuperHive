import type { StdioExit, StdioTransport } from "./stdio-transport.js";

/** 测试用：各家 ACP 客户端测试共用的假 Agent，记下 Bridge 发出的消息，按 handlers 自动应答（不进产物的逻辑，只给测试 import） */
export type FakeMessage = {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
};
export type FakeHandler = (message: FakeMessage, agent: FakeAcpAgent) => void;

export class FakeAcpAgent implements StdioTransport {
  readonly sent: FakeMessage[] = [];
  private lineListeners: Array<(line: string) => void> = [];

  constructor(
    readonly command: string,
    readonly args: string[],
    readonly env: Record<string, string> | undefined,
    private readonly handlers: Record<string, FakeHandler>,
  ) {}

  write(line: string) {
    const message = JSON.parse(line) as FakeMessage;
    this.sent.push(message);
    if (message.method && this.handlers[message.method]) {
      queueMicrotask(() => this.handlers[message.method!]!(message, this));
    }
  }
  onLine(listener: (line: string) => void) {
    this.lineListeners.push(listener);
  }
  // 假的 Agent 不会自己退出：不用记下监听
  onExit(listener: (exit: StdioExit) => void) {
    void listener;
  }
  kill() {}

  emit(message: unknown) {
    for (const listener of this.lineListeners) listener(JSON.stringify(message));
  }
  update(sessionId: string, update: Record<string, unknown>) {
    this.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }
  request(method: string) {
    return this.sent.find((message) => message.method === method);
  }
  responseTo(id: unknown) {
    return this.sent.find((message) => message.id === id && !message.method);
  }
}

export const reply =
  (result: unknown): FakeHandler =>
  (message, agent) =>
    agent.emit({ jsonrpc: "2.0", id: message.id, result });

/** 回合里先发 before 里的请求（权限、扩展请求），等它们都有了应答再说一句话、结束这一轮 */
export function promptWith(before: FakeMessage[], text = "ok"): FakeHandler {
  return (message, agent) => {
    for (const request of before) agent.emit({ jsonrpc: "2.0", ...request });
    const finish = () => {
      const answered = before.every((request) => agent.responseTo(request.id));
      if (!answered) return void setTimeout(finish, 1);
      agent.update(message.params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      agent.emit({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    };
    finish();
  };
}

export function fakeTransport(handlers: Record<string, FakeHandler>) {
  const agents: FakeAcpAgent[] = [];
  const createTransport = (
    command: string,
    args: string[],
    options: { cwd: string; env?: Record<string, string> },
  ) => {
    const agent = new FakeAcpAgent(command, args, options.env, handlers);
    agents.push(agent);
    return agent;
  };
  return { agents, createTransport };
}

export const testHive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "test-agent",
  token: "test-token",
};
