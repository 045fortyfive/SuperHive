import net from "node:net";

/**
 * host:port 是不是被别的程序占着：试着监听一下，能监听就马上关掉。只有 EADDRINUSE 才算被占；
 * 地址不在这台电脑上、没权限这类错不在这里报，交给 Server 自己报（日志里有原因）
 */
export function portTaken(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE"));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(false));
    });
  });
}

/**
 * 要试的地址：Server 听的地址，加上健康检查和本机浏览器走的地址（0.0.0.0 → 127.0.0.1，:: → ::1）。
 * 只试 0.0.0.0 不够：Mac 上别的程序只占了 127.0.0.1:端口（ssh -L 端口转发、只听本机的开发服务器）时，
 * 0.0.0.0 照样绑得上，可健康检查连到的是那个程序
 */
export function hostsToCheck(host: string, probeHost: string): string[] {
  return [...new Set([host, probeHost])];
}

export async function portInUse(port: number, hosts: readonly string[]): Promise<boolean> {
  for (const host of hosts) if (await portTaken(port, host)) return true;
  return false;
}

/** 往后找一个现在空着的端口（最多试 tries 个），给报错里的建议用；找不到返回 undefined */
export async function nextFreePort(
  port: number,
  hosts: readonly string[],
  options: { tries?: number; inUse?: typeof portInUse } = {},
): Promise<number | undefined> {
  const inUse = options.inUse ?? portInUse;
  const tries = options.tries ?? 20;
  for (let next = port + 1; next <= Math.min(port + tries, 65_535); next += 1) {
    if (!(await inUse(next, hosts))) return next;
  }
  return undefined;
}
