// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessGate } from "./access-gate";
import { insecurePasswordTransport } from "./access-api";
import { ApproveWithPassword, OwnerPasswordGroup } from "./host-settings";
import type { LocalAgentsState } from "./local-agents";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("房主密码登录", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("没设密码时「需要邀请」页照旧，只有令牌入口", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ role: "none", reason: "no_invite" })),
    );
    render(<AccessGate />);
    await screen.findByText("需要邀请");
    expect(screen.queryByRole("button", { name: "房主登录" })).toBeNull();
    expect(screen.getByRole("button", { name: "我是房主，从别的电脑访问" })).toBeTruthy();
  });

  it("设了密码时可以输密码进入：密码错显示原因，对了保存设备令牌", async () => {
    const user = userEvent.setup();
    const logins: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/api/owner-password/login")) {
          const body = JSON.parse(String(init?.body)) as { password: string };
          logins.push(body);
          return body.password === "right-password"
            ? json({ token: "hod_password" })
            : json({ error: "密码不对。", code: "OWNER_PASSWORD_WRONG" }, 401);
        }
        const auth = new Headers(init?.headers).get("authorization");
        return json(
          auth === "Bearer hod_password"
            ? { role: "owner", joinToken: "hod_password" }
            : { role: "none", reason: "no_invite", ownerPassword: true },
        );
      }),
    );
    render(<AccessGate />);
    await user.click(await screen.findByRole("button", { name: "房主登录" }));
    expect(screen.getByRole("heading", { name: "房主登录" })).toBeTruthy();
    const input = screen.getByLabelText("房主密码");
    expect(input.getAttribute("type")).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("current-password");
    await user.type(input, "wrong-password{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe("密码不对。");
    expect(localStorage.getItem("superhive.owner-token")).toBeNull();
    await user.clear(input);
    await user.type(input, "right-password{Enter}");
    await waitFor(() =>
      expect(localStorage.getItem("superhive.owner-token")).toBe("hod_password"),
    );
    expect(logins).toEqual([
      expect.objectContaining({ password: "wrong-password" }),
      expect.objectContaining({ password: "right-password", deviceName: expect.any(String) }),
    ]);
  });

  it("终端打印的设置链接：设好密码就登录，链接从地址栏去掉", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/?setup=tok123#general");
    const setups: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("/api/owner-password/setup?token=tok123"))
          return json({ valid: true });
        if (String(url).endsWith("/api/owner-password/setup")) {
          setups.push(JSON.parse(String(init?.body)));
          return json({ token: "hod_setup" });
        }
        const auth = new Headers(init?.headers).get("authorization");
        return json(
          auth === "Bearer hod_setup"
            ? { role: "owner", joinToken: "hod_setup" }
            : { role: "none", reason: "no_invite" },
        );
      }),
    );
    render(<AccessGate />);
    await screen.findByRole("heading", { name: "设置房主密码" });
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#general");
    const submit = screen.getByRole("button", { name: "设好并进入" }) as HTMLButtonElement;
    await user.type(screen.getByLabelText("新密码"), "short");
    expect(submit.disabled).toBe(true);
    await user.clear(screen.getByLabelText("新密码"));
    await user.type(screen.getByLabelText("新密码"), "long-enough-password");
    await user.type(screen.getByLabelText("再输入一次"), "long-enough-passwore");
    expect(screen.getByText("两次输入的不一样。")).toBeTruthy();
    expect(submit.disabled).toBe(true);
    await user.clear(screen.getByLabelText("再输入一次"));
    await user.type(screen.getByLabelText("再输入一次"), "long-enough-password");
    await user.click(submit);
    await waitFor(() => expect(localStorage.getItem("superhive.owner-token")).toBe("hod_setup"));
    expect(setups).toEqual([
      expect.objectContaining({ token: "tok123", password: "long-enough-password" }),
    ]);
  });

  it("设置链接失效时说明原因，并能去登录", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/?setup=used");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/api/owner-password/setup")
          ? json({ valid: false })
          : json({ role: "none", reason: "no_invite", ownerPassword: true }),
      ),
    );
    render(<AccessGate />);
    await screen.findByRole("heading", { name: "设置链接已失效" });
    await user.click(screen.getByRole("button", { name: "去登录" }));
    expect(await screen.findByRole("button", { name: "房主登录" })).toBeTruthy();
  });

  it("在 Server 所在电脑上打开设置链接：设好密码但不换成设备会话", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/?setup=tok");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/api/owner-password/setup?")) return json({ valid: true });
        if (String(url).endsWith("/api/owner-password/setup")) return json({ token: "hod_x" });
        return json({ role: "owner", joinToken: "join" });
      }),
    );
    render(<AccessGate />);
    await user.type(await screen.findByLabelText("新密码"), "local-password");
    await user.type(screen.getByLabelText("再输入一次"), "local-password");
    await user.click(screen.getByRole("button", { name: "设好并进入" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "设置房主密码" })).toBeNull());
    expect(localStorage.getItem("superhive.owner-token")).toBeNull();
  });

  it("明文 HTTP 且不是本机地址时提示配 HTTPS", () => {
    expect(insecurePasswordTransport({ protocol: "http:", hostname: "203.0.113.7" })).toBe(true);
    expect(insecurePasswordTransport({ protocol: "https:", hostname: "hive.example.com" })).toBe(
      false,
    );
    expect(insecurePasswordTransport({ protocol: "http:", hostname: "localhost" })).toBe(false);
    expect(insecurePasswordTransport({ protocol: "http:", hostname: "127.0.0.1" })).toBe(false);
  });
});

describe("设置里的房主密码", () => {
  afterEach(cleanup);

  function local(overrides: Partial<LocalAgentsState>): LocalAgentsState {
    return {
      enabled: true,
      mode: "local",
      ownerPasswordStatus: async () => ({ set: false }),
      setOwnerPassword: vi.fn(async () => 0),
      clearOwnerPassword: vi.fn(async () => 0),
      ...overrides,
    } as unknown as LocalAgentsState;
  }

  it("本机：不用旧密码就能设", async () => {
    const user = userEvent.setup();
    const state = local({});
    render(<OwnerPasswordGroup local={state} />);
    await user.click(await screen.findByRole("button", { name: "设置密码" }));
    expect(screen.queryByLabelText("当前密码")).toBeNull();
    await user.type(screen.getByLabelText("新密码"), "new-password");
    await user.type(screen.getByLabelText("再输入一次"), "new-password");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(state.setOwnerPassword).toHaveBeenCalledWith("new-password", undefined),
    );
  });

  it("设备上：没设密码时不显示；设了要先输当前密码，改后说明退出了几台", async () => {
    const user = userEvent.setup();
    const unset = local({ mode: "device" });
    const { unmount } = render(<OwnerPasswordGroup local={unset} />);
    await Promise.resolve();
    expect(screen.queryByText("房主密码")).toBeNull();
    unmount();

    const state = local({
      mode: "device",
      ownerPasswordStatus: async () => ({ set: true }),
      setOwnerPassword: vi.fn(async () => 2),
    });
    render(<OwnerPasswordGroup local={state} />);
    await user.click(await screen.findByRole("button", { name: "修改密码" }));
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    await user.type(screen.getByLabelText("新密码"), "new-password");
    await user.type(screen.getByLabelText("再输入一次"), "new-password");
    expect(save.disabled).toBe(true);
    await user.type(screen.getByLabelText("当前密码"), "old-password");
    await user.click(save);
    await waitFor(() =>
      expect(state.setOwnerPassword).toHaveBeenCalledWith("new-password", "old-password"),
    );
    expect(await screen.findByText("密码已修改。之前用密码登录的 2 台设备已退出。")).toBeTruthy();
  });

  it("设备上去掉密码也要输当前密码", async () => {
    const user = userEvent.setup();
    const state = local({ mode: "device", ownerPasswordStatus: async () => ({ set: true }) });
    render(<OwnerPasswordGroup local={state} />);
    await user.click(await screen.findByRole("button", { name: "去掉密码" }));
    await user.type(screen.getByLabelText("当前密码"), "old-password");
    await user.click(screen.getByRole("button", { name: "去掉密码" }));
    await waitFor(() => expect(state.clearOwnerPassword).toHaveBeenCalledWith("old-password"));
  });

  it("设备上的申请可以当场输密码批准", async () => {
    const user = userEvent.setup();
    const approveWithPassword = vi.fn(async () => undefined);
    render(
      <ApproveWithPassword
        local={{ approveWithPassword } as unknown as LocalAgentsState}
        approvalId="approval-1"
      />,
    );
    await user.type(screen.getByLabelText("房主密码"), "the-password");
    await user.click(screen.getByRole("button", { name: "批准" }));
    expect(approveWithPassword).toHaveBeenCalledWith("approval-1", "the-password");
  });
});
