// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_AVATARS } from "@superhive/protocol";
import { AvatarGlyph, agentAvatarKey } from "./avatar";
import { ProviderLogo, providerLogoName } from "./provider-logos";

afterEach(cleanup);

describe("providerLogoName", () => {
  it("识别已知厂商（忽略大小写和空白），未知或缺失时返回 undefined 以便回退", () => {
    expect(providerLogoName("codex")).toBe("codex");
    expect(providerLogoName(" Claude ")).toBe("claude");
    expect(providerLogoName("omp")).toBe("omp");
    expect(providerLogoName("echo")).toBeUndefined();
    expect(providerLogoName("toString")).toBeUndefined();
    expect(providerLogoName("constructor")).toBeUndefined();
    expect(providerLogoName("zhipu")).toBe("zhipu");
    expect(providerLogoName(undefined)).toBeUndefined();
  });
});

describe("ProviderLogo", () => {
  it("单色标识继承文字色，跟随明暗主题", () => {
    const { container } = render(<ProviderLogo provider="codex" />);
    expect(container.querySelector("svg")?.getAttribute("fill")).toBe("currentColor");
  });

  it("同页多个实例的渐变 id 互不冲突，且引用指向自己的渐变", () => {
    const { container } = render(
      <>
        <ProviderLogo provider="omp" />
        <ProviderLogo provider="omp" />
      </>,
    );
    const ids = [...container.querySelectorAll("linearGradient")].map((node) => node.id);
    expect(new Set(ids).size).toBe(2);
    for (const svg of container.querySelectorAll("svg")) {
      const own = svg.querySelector("linearGradient")!.id;
      expect(svg.querySelector("path")!.getAttribute("fill")).toBe(`url(#${own})`);
    }
  });
});

describe("头像图标", () => {
  it("每个可选的头像都有图形", () => {
    for (const avatar of AGENT_AVATARS) {
      const { container, unmount } = render(<ProviderLogo provider={avatar} />);
      const svg = container.querySelector("svg");
      expect(svg?.getAttribute("data-logo")).toBe(avatar);
      expect(svg?.querySelectorAll("path").length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("OpenAI、Grok、MiMo 单色跟随主题；Kimi 字母跟随主题、圆点保留品牌蓝", () => {
    for (const avatar of ["openai", "grok", "mimo"] as const) {
      const { container, unmount } = render(<ProviderLogo provider={avatar} />);
      expect(container.querySelector("svg")?.getAttribute("fill")).toBe("currentColor");
      unmount();
    }
    const { container } = render(<ProviderLogo provider="kimi" />);
    const fills = [...container.querySelectorAll("path")].map((path) => path.getAttribute("fill"));
    expect(fills).toEqual(["#1783FF", "currentColor"]);
  });

  it("MiniMax 的渐变 id 同页不冲突", () => {
    const { container } = render(
      <>
        <ProviderLogo provider="minimax" />
        <ProviderLogo provider="minimax" />
      </>,
    );
    const ids = [...container.querySelectorAll("linearGradient")].map((node) => node.id);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("AvatarGlyph", () => {
  it("服务端下发的头像优先，认不出时用 provider，再不行显示 AI", () => {
    const logoOf = (props: { provider?: string; avatar?: string }) => {
      const { container, unmount } = render(<AvatarGlyph type="agent" name="GLM" {...props} />);
      const logo =
        container.querySelector("svg")?.getAttribute("data-logo") ?? container.textContent;
      unmount();
      return logo;
    };
    expect(logoOf({ provider: "omp", avatar: "zhipu" })).toBe("zhipu");
    expect(logoOf({ provider: "omp" })).toBe("omp");
    expect(logoOf({ provider: "omp", avatar: "future-logo" })).toBe("omp");
    // 豆包已去掉：旧数据里的值认不出，退回运行时图标
    expect(logoOf({ provider: "omp", avatar: "doubao" })).toBe("omp");
    expect(logoOf({ provider: "opencode", avatar: "mimo" })).toBe("mimo");
    expect(logoOf({ provider: "echo" })).toBe("AI");
    // 人类不看头像设置，显示名字首字母
    const { container } = render(<AvatarGlyph type="human" name="rd" avatar="kimi" />);
    expect(container.textContent).toBe("R");
  });

  it("按名字查的表里存头像，没有时存 provider", () => {
    expect(agentAvatarKey({ avatar: "kimi", provider: "omp" })).toBe("kimi");
    expect(agentAvatarKey({ provider: "omp" })).toBe("omp");
    expect(agentAvatarKey({})).toBeUndefined();
  });
});
