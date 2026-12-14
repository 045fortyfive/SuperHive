import { describe, expect, it } from "vitest";
import { normalizeAddress, pinnedLookup, resolvePeerAddress } from "./address-guard.js";

const guard = (overrides: Partial<Parameters<typeof resolvePeerAddress>[1]> = {}) => ({
  selfPorts: () => [8787],
  localAddresses: () => ["127.0.0.1", "::1", "192.168.1.20"],
  resolve: async () => [],
  ...overrides,
});

const check = (url: string, overrides?: Partial<Parameters<typeof resolvePeerAddress>[1]>) =>
  resolvePeerAddress(new URL(url), guard(overrides));

describe("连别人的 Hive 之前查地址", () => {
  it("不连 0.0.0.0、链路本地（云服务器的元数据接口）、组播、广播", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data",
      "http://0.0.0.0:8787",
      "http://0.0.0.1:8787",
      "http://224.0.0.251:5353",
      "http://255.255.255.255",
      "http://[::]:8787",
      "http://[fe80::1]:8787",
      "http://[ff02::1]:8787",
    ]) {
      await expect(check(url), url).rejects.toMatchObject({ problem: "BLOCKED" });
    }
  });

  it("IPv4 映射成 IPv6 的写法也拦得住", async () => {
    // URL 会把 [::ffff:169.254.169.254] 规整成 [::ffff:a9fe:a9fe]
    await expect(check("http://[::ffff:169.254.169.254]/")).rejects.toMatchObject({
      problem: "BLOCKED",
    });
    expect(normalizeAddress("::ffff:a9fe:a9fe")).toEqual({ address: "169.254.169.254", family: 4 });
    expect(normalizeAddress("[fe80::1%en0]")).toEqual({ address: "fe80::1", family: 6 });
  });

  it("不连本机 Hive 自己的端口：回环地址、本机网卡上的地址都算；别的端口照常", async () => {
    await expect(check("http://127.0.0.1:8787")).rejects.toMatchObject({ problem: "SELF" });
    await expect(check("http://127.0.0.2:8787")).rejects.toMatchObject({ problem: "SELF" });
    await expect(check("http://[::1]:8787")).rejects.toMatchObject({ problem: "SELF" });
    await expect(check("http://192.168.1.20:8787")).rejects.toMatchObject({ problem: "SELF" });
    await expect(check("http://127.0.0.1:8788")).resolves.toEqual({
      address: "127.0.0.1",
      family: 4,
    });
    await expect(check("http://192.168.1.20:8788")).resolves.toMatchObject({
      address: "192.168.1.20",
    });
  });

  it("局域网里别的电脑照常能连；没写端口的按 80 / 443 算", async () => {
    await expect(check("http://10.0.0.2:8787")).resolves.toEqual({
      address: "10.0.0.2",
      family: 4,
    });
    await expect(check("http://192.168.1.20", { selfPorts: () => [80] })).rejects.toMatchObject({
      problem: "SELF",
    });
    await expect(check("https://192.168.1.20", { selfPorts: () => [80] })).resolves.toMatchObject({
      address: "192.168.1.20",
    });
  });

  it("主机名：先解析，用第一个能连的地址（.local 常常先给 fe80::）", async () => {
    const resolve = async () => [
      { address: "fe80::1c2:3ff:fe4:5", family: 6 as const },
      { address: "10.0.0.2", family: 4 as const },
    ];
    await expect(check("http://xiaoming.local:8787", { resolve })).resolves.toEqual({
      address: "10.0.0.2",
      family: 4,
    });
  });

  it("主机名只解析出不让连的地址、解析不出来、解析报错：都不连", async () => {
    await expect(
      check("http://evil.example:8787", {
        resolve: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toMatchObject({ problem: "BLOCKED" });
    await expect(
      check("http://localhost:8787", {
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    ).rejects.toMatchObject({ problem: "SELF" });
    await expect(check("http://nowhere.example")).rejects.toMatchObject({
      problem: "UNRESOLVABLE",
    });
    await expect(
      check("http://nowhere.example", {
        resolve: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toMatchObject({ problem: "UNRESOLVABLE" });
  });

  it("连接时不再解析，一律用查过的那个 IP", () => {
    const lookup = pinnedLookup({ address: "10.0.0.2", family: 4 });
    const single: unknown[] = [];
    lookup("evil.example", {}, (...args: unknown[]) => single.push(...args));
    expect(single).toEqual([null, "10.0.0.2", 4]);
    const all: unknown[] = [];
    lookup("evil.example", { all: true }, (...args: unknown[]) => all.push(...args));
    expect(all).toEqual([null, [{ address: "10.0.0.2", family: 4 }]]);
  });
});
