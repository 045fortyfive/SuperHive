import { useState } from "react";
import {
  mcpSignInCommand,
  type McpSignIn,
  type RuntimeCredentialProvider,
} from "@superhive/protocol";
import { CopyCommand } from "./agent-clis";
import { Button } from "./button";
import { t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";
import { McpHealthMark } from "./mcp-health";
import { RUNTIME_LABELS } from "./runtime-credentials";

/**
 * 要在浏览器里登录的远程 MCP（Notion、Linear 这类）：每个 CLI 一行，写它登录了没有、没登录怎么登。
 * 登录在 CLI 里做，token 由 CLI 自己保存，Hive 不经手：
 * Claude Code、Codex、opencode 给一条终端命令（能复制，也能直接「在终端登录」）；
 * omp、Copilot 只能打开它们自己、在输入框里输入 /mcp 命令，Hive 也看不到它们登录了没有；
 * 内置的 Bee 不用输命令，它下一轮自己在房间里发登录链接。
 */

export type McpSignInApi = Pick<LocalAgentsState, "openMcpSignIn">;

type Item = McpSignIn["providers"][number];

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

const STATE_LABELS: Record<Item["state"], string> = {
  ok: "已登录",
  needed: "还没登录",
  failed: "登不上",
  unknown: "看不到登录状态",
};

export function McpSignInList({
  api,
  name,
  providers,
}: {
  api: McpSignInApi;
  /** 写进 CLI 配置的 MCP 名字（登录命令里用） */
  name: string;
  providers: Item[];
}) {
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [opening, setOpening] = useState<RuntimeCredentialProvider>();
  const inApp = providers
    .filter((item) => item.state === "unknown" && mcpSignInCommand(item.provider, name))
    .map((item) => RUNTIME_LABELS[item.provider]);

  const openTerminal = (provider: RuntimeCredentialProvider) => {
    setOpening(provider);
    setNotice(undefined);
    setError(undefined);
    // 终端开好就算完，登录在终端和浏览器里进行
    api
      .openMcpSignIn(name, provider)
      .then(
        () => setNotice(t("已打开终端，在弹出的浏览器里登录完，回来点「再测一次」。")),
        (reason: unknown) => setError(errorMessage(reason)),
      )
      .finally(() => setOpening(undefined));
  };

  return (
    <div className="mcp-signin">
      <ul className="mcp-signin-list" aria-label={t("各 CLI 的登录状态")}>
        {providers.map((item) => {
          const command = mcpSignInCommand(item.provider, name);
          const showCommand = (item.state === "needed" || item.state === "unknown") && command;
          return (
            <li key={item.provider} className={`mcp-signin-row ${item.state}`}>
              <div className="mcp-signin-head">
                {item.state === "unknown" ? (
                  <span className="mcp-signin-dot" aria-hidden="true" />
                ) : (
                  <McpHealthMark ok={item.state === "ok"} />
                )}
                <strong>{RUNTIME_LABELS[item.provider]}</strong>
                <span className="mcp-signin-state">{t(STATE_LABELS[item.state])}</span>
              </div>
              {(item.state === "failed" || item.state === "unknown") && item.reason && (
                <p className="mcp-signin-reason">{item.reason}</p>
              )}
              {item.provider === "bee" && item.state === "needed" && (
                <p className="mcp-signin-reason">
                  {t("Bee 下一轮会在房间里发登录链接，登录完把跳转后的地址贴回去。")}
                </p>
              )}
              {showCommand && (
                <div className="mcp-signin-action">
                  <CopyCommand command={command.command} />
                  {command.where === "terminal" && (
                    <Button
                      size="sm"
                      loading={opening === item.provider}
                      onClick={() => openTerminal(item.provider)}
                    >
                      {t("在终端登录")}
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {inApp.length > 0 && (
        <p className="mcp-signin-note">
          {t("{0} 要在自己的界面里登录：打开后在输入框里输入上面那条命令。", {
            0: inApp.join(t("、")),
          })}
        </p>
      )}
      {notice && (
        <p className="mcp-signin-note" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="mcp-signin-note error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
