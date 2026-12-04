// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_AVATARS } from "@superhive/protocol";
import { AvatarGlyph, agentAvatarKey } from "./avatar";
import { ProviderLogo, providerLogoName } from "./provider-logos";

afterEach(cleanup);

type Box = [minX: number, minY: number, maxX: number, maxY: number];

/** 路径的实际范围：贝塞尔曲线、圆弧按采样取点（jsdom 没有 getBBox），够判断有没有超出 viewBox */
function pathBounds(d: string): Box {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (x: number, y: number) => {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  };
  const arity: Record<string, number> = {
    m: 2,
    l: 2,
    h: 1,
    v: 1,
    c: 6,
    s: 4,
    q: 4,
    t: 2,
    a: 7,
    z: 0,
  };
  let index = 0;
  const skip = () => {
    while (index < d.length && /[\s,]/.test(d[index]!)) index += 1;
  };
  const number = () => {
    skip();
    const match = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i.exec(d.slice(index));
    if (!match) throw new Error(`路径第 ${index} 个字符不是数字：${d.slice(index, index + 10)}`);
    index += match[0].length;
    return Number(match[0]);
  };
  // 圆弧的两个标志位可以紧挨着写（0 01.459）
  const flag = () => {
    skip();
    return Number(d[index++]);
  };
  const curve = (points: Array<[number, number]>) => {
    for (let step = 0; step <= 32; step += 1) {
      const t = step / 32;
      let layer = points;
      while (layer.length > 1) {
        layer = layer
          .slice(1)
          .map(([x, y], i) => [
            layer[i]![0] + (x - layer[i]![0]) * t,
            layer[i]![1] + (y - layer[i]![1]) * t,
          ]);
      }
      add(...layer[0]!);
    }
  };
  const arc = (x1: number, y1: number, args: number[], [x2, y2]: [number, number]) => {
    let [rx, ry] = [Math.abs(args[0]!), Math.abs(args[1]!)];
    const [phi, large, sweep] = [(args[2]! * Math.PI) / 180, args[3], args[4]];
    const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
    const dx = (x1 - x2) / 2;
    const dy = (y1 - y2) / 2;
    const px = cos * dx + sin * dy;
    const py = -sin * dx + cos * dy;
    const scale = Math.max(1, Math.sqrt((px * px) / (rx * rx) + (py * py) / (ry * ry)));
    rx *= scale;
    ry *= scale;
    const sign = large === sweep ? -1 : 1;
    const ratio =
      sign *
      Math.sqrt(
        Math.max(0, rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px) /
          (rx * rx * py * py + ry * ry * px * px),
      );
    const [cx0, cy0] = [(ratio * rx * py) / ry, (-ratio * ry * px) / rx];
    const [cx, cy] = [cos * cx0 - sin * cy0 + (x1 + x2) / 2, sin * cx0 + cos * cy0 + (y1 + y2) / 2];
    const angle = (ux: number, uy: number, vx: number, vy: number) =>
      Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const start = angle(1, 0, (px - cx0) / rx, (py - cy0) / ry);
    let delta = angle((px - cx0) / rx, (py - cy0) / ry, (-px - cx0) / rx, (-py - cy0) / ry);
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    if (sweep && delta < 0) delta += 2 * Math.PI;
    for (let step = 0; step <= 64; step += 1) {
      const t = start + (delta * step) / 64;
      const [ex, ey] = [rx * Math.cos(t), ry * Math.sin(t)];
      add(cx + ex * cos - ey * sin, cy + ex * sin + ey * cos);
    }
  };
  let [x, y, startX, startY] = [0, 0, 0, 0];
  let control: [number, number] | undefined;
  let command = "";
  while ((skip(), index < d.length)) {
    if (/[a-z]/i.test(d[index]!)) command = d[index++]!;
    const lower = command.toLowerCase();
    const relative = command === lower;
    const args = Array.from({ length: arity[lower]! }, (_, i) =>
      lower === "a" && (i === 3 || i === 4) ? flag() : number(),
    );
    const [ox, oy] = relative ? [x, y] : [0, 0];
    const at = (i: number): [number, number] => [ox + args[i]!, oy + args[i + 1]!];
    let nextControl: [number, number] | undefined;
    if (lower === "z") [x, y] = [startX, startY];
    else if (lower === "m") {
      [x, y] = at(0);
      [startX, startY] = [x, y];
      // M 后面接着的坐标按 L 画
      command = relative ? "l" : "L";
    } else if (lower === "l" || lower === "t") [x, y] = at(0);
    else if (lower === "h") x = ox + args[0]!;
    else if (lower === "v") y = oy + args[0]!;
    else if (lower === "c") {
      curve([[x, y], at(0), at(2), at(4)]);
      nextControl = at(2);
      [x, y] = at(4);
    } else if (lower === "s") {
      const first: [number, number] = control ? [2 * x - control[0], 2 * y - control[1]] : [x, y];
      curve([[x, y], first, at(0), at(2)]);
      nextControl = at(0);
      [x, y] = at(2);
    } else if (lower === "q") {
      curve([[x, y], at(0), at(2)]);
      [x, y] = at(2);
    } else if (lower === "a") {
      arc(x, y, args, at(5));
      [x, y] = at(5);
    }
    control = nextControl;
    add(x, y);
  }
  return box;
}

function logoBounds(avatar: (typeof AGENT_AVATARS)[number]) {
  const { container, unmount } = render(<ProviderLogo provider={avatar} />);
  const svg = container.querySelector("svg")!;
  const [left, top, width, height] = svg.getAttribute("viewBox")!.split(/\s+/).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const paths = [...svg.querySelectorAll("path")].map((path) =>
    pathBounds(path.getAttribute("d")!),
  );
  unmount();
  const drawn = paths.reduce<Box>(
    (all, box) => [
      Math.min(all[0], box[0]),
      Math.min(all[1], box[1]),
      Math.max(all[2], box[2]),
      Math.max(all[3], box[3]),
    ],
    [Infinity, Infinity, -Infinity, -Infinity],
  );
  return { viewBox: [left, top, left + width, top + height] as Box, drawn };
}

describe("providerLogoName", () => {
  it("识别已知厂商（忽略大小写和空白），未知或缺失时返回 undefined 以便回退", () => {
    expect(providerLogoName("codex")).toBe("codex");
    expect(providerLogoName(" Claude ")).toBe("claude");
    expect(providerLogoName("omp")).toBe("omp");
    expect(providerLogoName("bee")).toBe("bee");
    expect(providerLogoName("echo")).toBeUndefined();
    expect(providerLogoName("toString")).toBeUndefined();
    expect(providerLogoName("constructor")).toBeUndefined();
    expect(providerLogoName("zhipu")).toBe("zhipu");
    expect(providerLogoName(undefined)).toBeUndefined();
  });

  it("没有自己图标的运行时借厂商的：Qoder 国内版用 Qoder，DeepSeek Harness 用 DeepSeek", () => {
    expect(providerLogoName("qoder")).toBe("qoder");
    expect(providerLogoName("qodercn")).toBe("qoder");
    expect(providerLogoName("dsh")).toBe("deepseek");
    expect(providerLogoName("kimi")).toBe("kimi");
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

  it("每个图标画的东西都在 viewBox 里，不会被切掉", () => {
    for (const avatar of AGENT_AVATARS) {
      const { viewBox, drawn } = logoBounds(avatar);
      // 允许 0.05 的误差：有的原图描边刚好压在边上
      expect(drawn[0], avatar).toBeGreaterThanOrEqual(viewBox[0] - 0.05);
      expect(drawn[1], avatar).toBeGreaterThanOrEqual(viewBox[1] - 0.05);
      expect(drawn[2], avatar).toBeLessThanOrEqual(viewBox[2] + 0.05);
      expect(drawn[3], avatar).toBeLessThanOrEqual(viewBox[3] + 0.05);
    }
  });

  it("MiMo 只用原图里的「MiMo」字样，viewBox 贴着字样居中、没切掉笔画", () => {
    const { viewBox, drawn } = logoBounds("mimo");
    // 原图 xiaomimimo.svg 里「MiMo」字样的范围（「Xiaomi」在 y < 11，不在里面）
    expect(drawn[0]).toBeCloseTo(0.499, 2);
    expect(drawn[1]).toBeCloseTo(13.795, 2);
    expect(drawn[2]).toBeCloseTo(21.744, 2);
    expect(drawn[3]).toBeCloseTo(19.564, 2);
    // 四周都留了边，且左右、上下的边一样宽
    const margins = [
      drawn[0] - viewBox[0],
      drawn[1] - viewBox[1],
      viewBox[2] - drawn[2],
      viewBox[3] - drawn[3],
    ];
    for (const margin of margins) {
      expect(margin).toBeGreaterThan(0.2);
      expect(margin).toBeLessThan(0.4);
    }
    expect(Math.abs(margins[0]! - margins[2]!)).toBeLessThan(0.01);
    expect(Math.abs(margins[1]! - margins[3]!)).toBeLessThan(0.01);
  });

  it("内置的 Bee：蜂蜜黄的身体，头、触角、翅膀跟随主题；同页多个实例的裁切 id 不冲突", () => {
    const { container } = render(
      <>
        <ProviderLogo provider="bee" />
        <ProviderLogo provider="bee" />
      </>,
    );
    const ids = [...container.querySelectorAll("clipPath")].map((node) => node.id);
    expect(new Set(ids).size).toBe(2);
    for (const svg of container.querySelectorAll("svg")) {
      const own = svg.querySelector("clipPath")!.id;
      expect(svg.querySelector("g")!.getAttribute("clip-path")).toBe(`url(#${own})`);
      expect(svg.querySelector('path[fill="#F5B400"]')).toBeTruthy();
      expect(svg.querySelector("circle")!.getAttribute("fill")).toBe("currentColor");
      expect([...svg.querySelectorAll("ellipse")].map((wing) => wing.getAttribute("fill"))).toEqual(
        ["currentColor", "currentColor"],
      );
    }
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
