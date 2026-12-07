/**
 * 远端监听（hive join --listen）用的自签名 TLS 证书：ECDSA P-256 + SHA-256。
 * Hive 不按 CA 校验它，而是认接入串里的证书指纹（certFingerprint），所以不需要域名、也不用找机构签发；
 * 证书和私钥存在远端的状态目录里，重启后指纹不变，已经配对的 Hive 照样连得上。
 * Node 没有现成的生成证书的接口，这里按 X.509（RFC 5280）手写最小的 DER 编码。
 */
import {
  X509Certificate,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { certFingerprint } from "./agent-tunnel.js";

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...contents: Buffer[]): Buffer {
  const body = Buffer.concat(contents);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...items: Buffer[]) => tlv(0x30, ...items);
const set = (...items: Buffer[]) => tlv(0x31, ...items);
const explicit = (tag: number, item: Buffer) => tlv(0xa0 | tag, item);
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, "utf8"));
const octets = (data: Buffer) => tlv(0x04, data);
const bitString = (data: Buffer) => tlv(0x03, Buffer.from([0]), data);

function integer(value: Buffer): Buffer {
  let bytes = value;
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1]! & 0x80) === 0) bytes = bytes.subarray(1);
  if ((bytes[0]! & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}

function oid(text: string): Buffer {
  const parts = text.split(".").map(Number);
  const bytes = [40 * parts[0]! + parts[1]!];
  for (const part of parts.slice(2)) {
    const encoded = [part & 0x7f];
    for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) {
      encoded.unshift(0x80 | (rest & 0x7f));
    }
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** 2050 年以前用 UTCTime，之后用 GeneralizedTime（RFC 5280 4.1.2.5） */
function time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`, "ascii"))
    : tlv(0x18, Buffer.from(`${iso}Z`, "ascii"));
}

const ECDSA_WITH_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));
const COMMON_NAME = "2.5.4.3";
const BASIC_CONSTRAINTS = "2.5.29.19";

export type SelfSignedCert = {
  /** PEM 证书 */
  cert: string;
  /** PEM 私钥（PKCS#8） */
  key: string;
  /** 证书 DER 的 SHA-256，base64url：接入串里的 fp */
  fingerprint: string;
};

export function generateSelfSignedCert(
  options: { commonName: string; now?: Date; years?: number } = { commonName: "superhive agent" },
): SelfSignedCert {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const now = options.now ?? new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600_000);
  const notAfter = new Date(now);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + (options.years ?? 20));
  const name = sequence(set(sequence(oid(COMMON_NAME), utf8(options.commonName.slice(0, 64)))));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_WITH_SHA256,
    name,
    sequence(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    // 只有 basicConstraints（cA 默认 false）：这张证书不能拿来签别的证书
    explicit(3, sequence(sequence(oid(BASIC_CONSTRAINTS), octets(sequence())))),
  );
  const signature = sign("sha256", tbs, privateKey);
  const der = sequence(tbs, ECDSA_WITH_SHA256, bitString(signature));
  const body = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${body}-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fingerprint: certFingerprint(der),
  };
}

/** 读回存着的证书：解析得了、和私钥配得上才用，返回它的指纹；不行返回 undefined（调用方重新生成） */
export function loadCert(cert: string, key: string): string | undefined {
  try {
    const parsed = new X509Certificate(cert);
    if (!parsed.checkPrivateKey(createPrivateKey(key))) return undefined;
    if (Date.parse(parsed.validTo) <= Date.now()) return undefined;
    return certFingerprint(parsed.raw);
  } catch {
    return undefined;
  }
}
