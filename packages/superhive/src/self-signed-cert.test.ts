import { X509Certificate } from "node:crypto";
import type { AddressInfo } from "node:net";
import { connect, createServer } from "node:tls";
import { describe, expect, it } from "vitest";
import { certFingerprint } from "./agent-tunnel.js";
import { generateSelfSignedCert, loadCert } from "./self-signed-cert.js";

describe("generateSelfSignedCert", () => {
  it("produces a parseable, self-signed P-256 certificate whose fingerprint matches", () => {
    const now = new Date("2026-12-08T00:00:00Z");
    const generated = generateSelfSignedCert({ commonName: "superhive agent cloud", now });
    const cert = new X509Certificate(generated.cert);
    expect(cert.subject).toBe("CN=superhive agent cloud");
    expect(cert.issuer).toBe(cert.subject);
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    expect(cert.ca).toBe(false);
    expect(new Date(cert.validFrom).getTime()).toBeLessThan(now.getTime());
    expect(new Date(cert.validTo).getUTCFullYear()).toBe(2046);
    expect(generated.fingerprint).toBe(certFingerprint(cert.raw));
    expect(loadCert(generated.cert, generated.key)).toBe(generated.fingerprint);
  });

  it("uses GeneralizedTime past 2049", () => {
    const generated = generateSelfSignedCert({
      commonName: "x",
      now: new Date("2040-01-01T00:00:00Z"),
      years: 20,
    });
    expect(new Date(new X509Certificate(generated.cert).validTo).getUTCFullYear()).toBe(2060);
  });

  it("refuses a certificate that does not belong to the key", () => {
    const one = generateSelfSignedCert({ commonName: "one" });
    const two = generateSelfSignedCert({ commonName: "two" });
    expect(loadCert(one.cert, two.key)).toBeUndefined();
    expect(loadCert("garbage", one.key)).toBeUndefined();
  });

  it("works as a TLS server certificate, identified by its fingerprint", async () => {
    const generated = generateSelfSignedCert({ commonName: "tls" });
    const server = createServer({ cert: generated.cert, key: generated.key }, (socket) =>
      socket.end("ok"),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const result = await new Promise<{ fingerprint: string; data: string }>((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
          const fingerprint = certFingerprint(socket.getPeerX509Certificate()!.raw);
          let data = "";
          socket.on("data", (chunk) => (data += chunk));
          socket.on("end", () => resolve({ fingerprint, data }));
        });
        socket.on("error", reject);
      });
      expect(result).toEqual({ fingerprint: generated.fingerprint, data: "ok" });
    } finally {
      server.close();
    }
  });
});
