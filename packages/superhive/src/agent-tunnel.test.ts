import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  CLOSE,
  ConnectionStringError,
  FRAME,
  MAX_STREAMS,
  STREAM_WINDOW,
  TunnelBusyError,
  TunnelMux,
  certFingerprint,
  decodeFrame,
  dialerMessageSchema,
  encodeFrame,
  formatConnectionString,
  hashHiveKey,
  keepAlive,
  newHiveKey,
  newPairCode,
  parseConnectionString,
  parseControl,
  type TunnelStream,
} from "./agent-tunnel.js";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("two copies", () => {
  it("apps/server and packages/superhive ship the same agent-tunnel.ts", () => {
    const strip = (text: string) =>
      text
        .split("\n")
        .filter((line) => !line.includes("agent-tunnel.test.ts 校验两份一致"))
        .join("\n");
    const mine = readFileSync(path.join(here, "agent-tunnel.ts"), "utf8");
    const server = readFileSync(
      path.join(here, "../../../apps/server/src/agent-tunnel.ts"),
      "utf8",
    );
    expect(strip(server)).toBe(strip(mine));
  });
});

describe("connection string", () => {
  const fingerprint = certFingerprint(Buffer.from("certificate"));

  it("round-trips address, fingerprint, code, name and runtime", () => {
    const code = newPairCode();
    const text = formatConnectionString({
      host: "203.0.113.5",
      port: 7443,
      fingerprint,
      code,
      name: "cloud-claude",
      provider: "claude",
    });
    expect(text.startsWith("superhive-agent://203.0.113.5:7443?")).toBe(true);
    expect(parseConnectionString(`  ${text}\n`)).toEqual({
      host: "203.0.113.5",
      port: 7443,
      fingerprint,
      code,
      name: "cloud-claude",
      provider: "claude",
    });
  });

  it("accepts host names and bracketed IPv6", () => {
    expect(parseConnectionString("superhive-agent://Agents.Example.com:443")).toEqual({
      host: "agents.example.com",
      port: 443,
    });
    const v6 = formatConnectionString({ host: "2001:db8::1", port: 7443 });
    expect(v6).toBe("superhive-agent://[2001:db8::1]:7443");
    expect(parseConnectionString(v6)).toEqual({ host: "2001:db8::1", port: 7443 });
  });

  it.each([
    ["https://203.0.113.5:7443", "format"],
    ["superhive-agent://203.0.113.5", "address"],
    ["superhive-agent://203.0.113.5:70000", "address"],
    ["superhive-agent://300.1.1.1:7443", "address"],
    ["superhive-agent://host_name:7443", "address"],
    ["superhive-agent://203.0.113.5:7443?fp=short", "fingerprint"],
    ["superhive-agent://203.0.113.5:7443?code=x", "code"],
  ])("rejects %s", (text, code) => {
    let error: unknown;
    try {
      parseConnectionString(text);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConnectionStringError);
    expect((error as ConnectionStringError).code).toBe(code);
  });

  it("ignores a malformed name instead of failing", () => {
    expect(parseConnectionString("superhive-agent://h.example:1?name=a%20b")).toEqual({
      host: "h.example",
      port: 1,
    });
  });

  it("hashes hive keys with a domain prefix", () => {
    const key = newHiveKey();
    expect(key).toHaveLength(43);
    expect(hashHiveKey(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashHiveKey(key)).not.toBe(hashHiveKey(newHiveKey()));
  });
});

describe("control messages", () => {
  it("parses valid messages and drops anything else", () => {
    const hello = {
      type: "hello",
      protocol: 1,
      key: newHiveKey(),
      hive: { name: "rd", version: "0.9.0" },
    };
    expect(parseControl(dialerMessageSchema, JSON.stringify(hello))).toEqual(hello);
    expect(parseControl(dialerMessageSchema, "{")).toBeUndefined();
    expect(
      parseControl(dialerMessageSchema, JSON.stringify({ type: "grant", roomId: "a b" })),
    ).toBeUndefined();
  });
});

describe("frames", () => {
  it("encodes type, stream id and payload", () => {
    const frame = encodeFrame(FRAME.data, 0xfffffffe, Buffer.from("hi"));
    expect(decodeFrame(frame)).toEqual({ type: 2, id: 0xfffffffe, payload: Buffer.from("hi") });
    expect(decodeFrame(Buffer.alloc(4))).toBeUndefined();
  });
});

/** 两个 mux 背靠背：帧异步送达（像真的网络一样），统计还在路上的字节数 */
function pair(options: { maxStreams?: number } = {}) {
  const inFlight = { toListener: 0, toDialer: 0 };
  const errors: string[] = [];
  const accepted: TunnelStream[] = [];
  const deliver = (target: () => TunnelMux, counter: "toListener" | "toDialer") =>
    ((frame: Buffer, done?: (error?: Error) => void) => {
      const decoded = decodeFrame(frame)!;
      if (decoded.type === FRAME.data) inFlight[counter] += decoded.payload.length;
      setImmediate(() => {
        if (decoded.type === FRAME.data) inFlight[counter] -= decoded.payload.length;
        target().receive(frame);
        done?.();
      });
    }) as (frame: Buffer, done?: (error?: Error) => void) => void;
  const listener: TunnelMux = new TunnelMux({
    opener: true,
    send: deliver(() => dialer, "toDialer"),
    onProtocolError: (message) => errors.push(`listener: ${message}`),
    ...(options.maxStreams ? { maxStreams: options.maxStreams } : {}),
  });
  const dialer: TunnelMux = new TunnelMux({
    opener: false,
    send: deliver(() => listener, "toListener"),
    onStream: (stream) => accepted.push(stream),
    onProtocolError: (message) => errors.push(`dialer: ${message}`),
    ...(options.maxStreams ? { maxStreams: options.maxStreams } : {}),
  });
  return { listener, dialer, accepted, errors, inFlight };
}

function collect(stream: TunnelStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("TunnelMux", () => {
  it("carries data both ways intact and closes cleanly", async () => {
    const { listener, dialer, accepted, errors } = pair();
    const upstream = randomBytes(3 * STREAM_WINDOW + 123);
    const downstream = randomBytes(STREAM_WINDOW / 2 + 7);
    const local = listener.open();
    const received = collect(local);
    local.end(upstream);
    await vi.waitFor(() => expect(accepted).toHaveLength(1));
    const remote = accepted[0]!;
    expect(remote.remoteAddress).toBeUndefined();
    expect(remote.agentTunnel).toBe(true);
    const got = collect(remote);
    remote.end(downstream);
    expect((await got).equals(upstream)).toBe(true);
    expect((await received).equals(downstream)).toBe(true);
    await vi.waitFor(() => expect(listener.size + dialer.size).toBe(0));
    expect(errors).toEqual([]);
  });

  it("never lets more than one window be in flight or buffered for a reader that stops", async () => {
    const { listener, accepted, inFlight } = pair();
    const local = listener.open();
    let written = 0;
    const chunk = Buffer.alloc(16 * 1024, 1);
    // 一直写到写不进去（背压）为止
    while (local.write(chunk)) written += chunk.length;
    await vi.waitFor(() => expect(accepted).toHaveLength(1));
    const remote = accepted[0]!;
    remote.pause();
    for (let index = 0; index < 50; index += 1) await tick();
    expect(inFlight.toDialer + remote.readableLength).toBeLessThanOrEqual(STREAM_WINDOW);
    expect(written).toBeLessThan(STREAM_WINDOW * 2);
    // 读的一方开始读：剩下的照样送到
    let total = 0;
    remote.on("data", (data: Buffer) => {
      total += data.length;
    });
    remote.resume();
    local.end();
    await new Promise((resolve) => remote.once("end", resolve));
    expect(total).toBe(written + chunk.length);
  });

  it("resets the other end when one side is destroyed", async () => {
    const { listener, dialer, accepted } = pair();
    const local = listener.open();
    local.write("hello");
    await vi.waitFor(() => expect(accepted).toHaveLength(1));
    const remote = accepted[0]!;
    const closed = new Promise((resolve) => remote.once("close", resolve));
    local.destroy();
    await closed;
    expect(dialer.size).toBe(0);
    expect(listener.size).toBe(0);
  });

  it("caps concurrent streams on both sides", async () => {
    const { listener, accepted } = pair({ maxStreams: 2 });
    listener.open();
    listener.open();
    expect(() => listener.open()).toThrow(TunnelBusyError);
    await vi.waitFor(() => expect(accepted).toHaveLength(2));
    expect(MAX_STREAMS).toBeGreaterThan(2);
  });

  it("rejects streams the other side opens beyond its limit with a reset", async () => {
    const sent: Buffer[] = [];
    const dialer = new TunnelMux({
      opener: false,
      send: (frame) => sent.push(frame),
      onStream: () => undefined,
      maxStreams: 1,
    });
    dialer.receive(encodeFrame(FRAME.open, 1));
    dialer.receive(encodeFrame(FRAME.open, 3));
    expect(dialer.size).toBe(1);
    expect(sent.map((frame) => decodeFrame(frame))).toEqual([
      { type: FRAME.reset, id: 3, payload: Buffer.alloc(0) },
    ]);
  });

  it.each([
    ["an even stream id", [encodeFrame(FRAME.open, 2)]],
    ["a stream id that goes backwards", [encodeFrame(FRAME.open, 5), encodeFrame(FRAME.open, 3)]],
    ["an unknown frame type", [encodeFrame(9 as never, 1)]],
    ["a short frame", [Buffer.alloc(3)]],
    ["a bad window frame", [encodeFrame(FRAME.open, 1), encodeFrame(FRAME.window, 1)]],
    [
      "data beyond the window",
      [encodeFrame(FRAME.open, 1), encodeFrame(FRAME.data, 1, Buffer.alloc(STREAM_WINDOW + 1))],
    ],
  ])("treats %s as a protocol error and closes every stream", (_name, frames) => {
    const errors: string[] = [];
    const streams: TunnelStream[] = [];
    const dialer = new TunnelMux({
      opener: false,
      send: () => undefined,
      onStream: (stream) => streams.push(stream),
      onProtocolError: (message) => errors.push(message),
    });
    for (const frame of frames) dialer.receive(frame);
    expect(errors).toHaveLength(1);
    expect(dialer.size).toBe(0);
    expect(streams.every((stream) => stream.destroyed)).toBe(true);
  });

  it("does not let the listener side accept streams", () => {
    const errors: string[] = [];
    const listener = new TunnelMux({
      opener: true,
      send: () => undefined,
      onProtocolError: (message) => errors.push(message),
    });
    listener.receive(encodeFrame(FRAME.open, 1));
    expect(errors).toHaveLength(1);
    expect(() => new TunnelMux({ opener: false, send: () => undefined }).open()).toThrow();
  });

  it("ends every stream when the connection closes and stops sending", async () => {
    const sent: Buffer[] = [];
    const listener = new TunnelMux({ opener: true, send: (frame) => sent.push(frame) });
    const stream = listener.open();
    const closed = new Promise((resolve) => stream.once("close", resolve));
    listener.close();
    await closed;
    expect(sent).toHaveLength(1);
    expect(() => listener.open()).toThrow("tunnel closed");
  });

  it("emits timeout after the idle period like a socket", async () => {
    vi.useFakeTimers();
    try {
      const listener = new TunnelMux({ opener: true, send: () => undefined });
      const stream = listener.open();
      const onTimeout = vi.fn();
      stream.setTimeout(1_000, onTimeout);
      vi.advanceTimersByTime(999);
      expect(onTimeout).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledOnce();
      stream.setTimeout(0);
      expect(stream.setNoDelay()).toBe(stream);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HTTP and WebSocket over the tunnel", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });

  it("serves requests and upgrades fed in through server.emit('connection')", async () => {
    const seen: (string | undefined)[] = [];
    server = createServer((request, response) => {
      seen.push(request.socket.remoteAddress);
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => response.end(`echo:${body.length}`));
    });
    server.keepAliveTimeout = 50;
    const wss = new WebSocketServer({ server });
    wss.on("connection", (socket) => socket.on("message", (data) => socket.send(`ws:${data}`)));
    const { listener } = (() => {
      const listener: TunnelMux = new TunnelMux({
        opener: true,
        send: (frame, done) =>
          setImmediate(() => {
            dialer.receive(frame);
            done?.();
          }),
      });
      const dialer: TunnelMux = new TunnelMux({
        opener: false,
        send: (frame, done) =>
          setImmediate(() => {
            listener.receive(frame);
            done?.();
          }),
        onStream: (stream) => server!.emit("connection", stream),
      });
      return { listener };
    })();

    const payload = randomBytes(600_000).toString("hex");
    const text = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(
        {
          method: "POST",
          path: "/upload",
          headers: { host: "127.0.0.1:1" },
          createConnection: () => listener.open() as never,
        },
        (response) => {
          let data = "";
          response.on("data", (chunk) => (data += chunk));
          response.on("end", () => resolve(data));
        },
      );
      request.on("error", reject);
      request.end(payload);
    });
    expect(text).toBe(`echo:${payload.length}`);
    expect(seen).toEqual([undefined]);

    const socket = new WebSocket("ws://127.0.0.1:1/ws", {
      createConnection: () => listener.open() as never,
    });
    const reply = await new Promise<string>((resolve, reject) => {
      socket.on("open", () => socket.send("ping"));
      socket.on("message", (data) => resolve(String(data)));
      socket.on("error", reject);
    });
    expect(reply).toBe("ws:ping");
    socket.close();
    await new Promise((resolve) => socket.once("close", resolve));
    await vi.waitFor(() => expect(listener.size).toBe(0));
    wss.close();
  });
});

describe("keepAlive", () => {
  it("pings, and terminates after missing pongs or a sleep gap", () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const listeners = new Set<() => void>();
      const socket = {
        ping: vi.fn(),
        terminate: vi.fn(),
        on: (_event: "pong", listener: () => void) => listeners.add(listener),
        off: (_event: "pong", listener: () => void) => listeners.delete(listener),
      };
      const stop = keepAlive(socket, { intervalMs: 1_000, now: () => now });
      for (let index = 0; index < 3; index += 1) {
        now += 1_000;
        vi.advanceTimersByTime(1_000);
        for (const listener of listeners) listener();
      }
      expect(socket.ping).toHaveBeenCalledTimes(3);
      expect(socket.terminate).not.toHaveBeenCalled();
      // 电脑睡了一觉：下一次检查隔了很久
      now += 60_000;
      vi.advanceTimersByTime(1_000);
      expect(socket.terminate).toHaveBeenCalledOnce();
      stop();
      expect(listeners.size).toBe(0);

      const silent = { ...socket, ping: vi.fn(), terminate: vi.fn() };
      now = 0;
      keepAlive(silent, { intervalMs: 1_000, now: () => now });
      for (let index = 0; index < 8; index += 1) {
        now += 1_000;
        vi.advanceTimersByTime(1_000);
      }
      expect(silent.terminate).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes close codes", () => {
    expect(CLOSE.unauthorized).toBe(4401);
  });
});
