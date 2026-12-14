import { describe, expect, it } from "vitest";
import { remoteKeySchema } from "@superhive/protocol";
import { remoteKeyOf } from "./remote-key.js";

describe("remoteKeyOf", () => {
  it("对方地址 SHA-256 的前 12 位十六进制，格式对得上 remoteKeySchema", () => {
    // echo -n http://10.0.0.2:8787 | shasum -a 256
    const key = remoteKeyOf("http://10.0.0.2:8787");
    expect(key).toBe("6c67d0d5187e");
    expect(remoteKeySchema.safeParse(key).success).toBe(true);
  });

  it("同一个地址每次一样，不同的地址不一样", () => {
    expect(remoteKeyOf("http://10.0.0.2:8787")).toBe(remoteKeyOf("http://10.0.0.2:8787"));
    expect(remoteKeyOf("http://10.0.0.2:8787")).not.toBe(remoteKeyOf("http://10.0.0.2:8788"));
  });
});
