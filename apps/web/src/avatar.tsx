import type { CSSProperties } from "react";
import { ProviderLogo, providerLogoName } from "./provider-logos";

export function avatarHue(name: string): number {
  let hash = 0;
  for (const char of name.toLocaleLowerCase()) {
    hash = (hash * 31 + char.charCodeAt(0)) % 360;
  }
  return hash;
}

/**
 * 头像内容：Agent 显示服务端下发的头像（设置里选的，或按模型认出的厂商），没有就显示运行时 CLI 的标识，
 * 都认不出时回退为 "AI"；人类显示名字首字母
 */
export function AvatarGlyph({
  type,
  name,
  provider,
  avatar,
}: {
  type: string;
  name: string;
  provider?: string | undefined;
  avatar?: string | undefined;
}) {
  if (type !== "agent") return <>{name.slice(0, 1).toUpperCase()}</>;
  const logo = providerLogoName(avatar) ?? providerLogoName(provider);
  return logo ? <ProviderLogo provider={logo} /> : <>AI</>;
}

/** 按名字查头像用的标识（消息、调用卡片只有名字）：服务端算好的头像优先，没有用 provider */
export function agentAvatarKey(participant: {
  avatar?: string | undefined;
  provider?: string | undefined;
}): string | undefined {
  return participant.avatar ?? participant.provider;
}

export function avatarHueStyle(name: string): CSSProperties {
  return { "--avatar-hue": avatarHue(name) } as CSSProperties;
}
