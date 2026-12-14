/**
 * 别人的房间用本机界面来画（docs/research/remote-rooms-native-ui.md）：对方服务器的编号。
 * 本机转接的地址是 /remote/编号/…，网页只拿得到编号，拿不到地址本身能当参数传。
 */
import { createHash } from "node:crypto";

/** 对方地址（guest-rooms.json 里记的 origin，已经规整过）SHA-256 的前 12 位十六进制，格式见 remoteKeySchema */
export function remoteKeyOf(origin: string): string {
  return createHash("sha256").update(origin).digest("hex").slice(0, 12);
}
