import { Fragment, useRef, useState } from "react";
import {
  AGENT_AVATARS,
  autoAgentAvatar,
  modelVendor,
  type AgentAvatar,
  type LocalAgent,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { AvatarGlyph } from "./avatar";
import { ProviderLogo } from "./provider-logos";
import { SaveStatus, useAutoSave } from "./auto-save";
import { moveRadioSelection } from "./ui-utils";
import { Tooltip } from "./tooltip";
import { useModelCatalog } from "./model-catalog";

/** 头像格子下面的名字：产品名不翻译，中文厂商名按界面语言 */
export const agentAvatarLabels: Record<AgentAvatar, string> = localized(() => ({
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot",
  gemini: "Gemini",
  agy: "Antigravity",
  opencode: "OpenCode",
  omp: "omp",
  openclaw: "OpenClaw",
  anthropic: "Claude",
  openai: "OpenAI",
  kimi: "Kimi",
  zhipu: t("智谱"),
  deepseek: "DeepSeek",
  qwen: t("千问"),
  grok: "Grok",
  minimax: "MiniMax",
  doubao: t("豆包"),
}));

/**
 * Agent 设置里的「头像」：自动或任选一个内置图标，点了就存，所有人立即看到。
 * 「自动」格子里显示现在自动会用的图标：按设的模型（没设看最近实际用的，再没有看运行时默认的）认厂商，
 * 按名字认不出再看 models.dev 资料库，还认不出用运行时的。
 */
export function AgentAvatarSettings({
  agent,
  model,
  lastModelId,
  defaultModelId,
  disabled,
  onSave,
}: {
  agent: Pick<LocalAgent, "id" | "name" | "provider" | "avatar">;
  /** 设置里正在选的模型（还没保存的也算，和下面模型区块一致） */
  model: string;
  /** 这个房间上一轮实际用的模型 */
  lastModelId?: string | undefined;
  /** 运行时模型列表里的默认模型（没设模型、没跑过时成员列表显示的也是它） */
  defaultModelId?: string | undefined;
  disabled: boolean;
  onSave: (avatar: AgentAvatar | null) => Promise<Pick<LocalAgent, "avatar">>;
}) {
  const [value, setValue] = useState<AgentAvatar | null>(agent.avatar);
  const confirmed = useRef<AgentAvatar | null>(agent.avatar);
  const save = useAutoSave((ok) => {
    if (!ok) setValue(confirmed.current);
  });
  const options: Array<AgentAvatar | null> = [null, ...AGENT_AVATARS];
  // 和服务端一样：按模型名认不出时再查 models.dev 资料库的厂商
  const current = model.trim() || lastModelId || defaultModelId;
  const unknown = current && !modelVendor(current) ? current : undefined;
  const catalogVendor = useModelCatalog([unknown]).get(unknown ?? "")?.vendor;
  const automatic = autoAgentAvatar(current, agent.provider, catalogVendor);

  function choose(next: AgentAvatar | null) {
    if (disabled) return;
    setValue(next);
    save.save(async () => {
      if (next === confirmed.current) return false;
      confirmed.current = (await onSave(next)).avatar;
    });
  }

  return (
    <section className="agent-avatar" aria-labelledby="agent-avatar-title">
      <div className="agent-avatar-heading">
        <h3 id="agent-avatar-title">{t("头像")}</h3>
        <SaveStatus state={save.state} hint="" savedHint={t("所有人立即看到新头像。")} />
      </div>
      <div
        className="agent-avatar-grid"
        role="radiogroup"
        aria-labelledby="agent-avatar-title"
        aria-disabled={disabled || undefined}
        onKeyDown={(event) =>
          moveRadioSelection(event, options.indexOf(value), (index) => choose(options[index]!))
        }
      >
        {options.map((option) => {
          const checked = option === value;
          const label = option ? agentAvatarLabels[option] : t("自动");
          const button = (
            <button
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              disabled={disabled}
              className={`agent-avatar-option${checked ? " selected" : ""}${option ? "" : " auto"}`}
              onClick={() => choose(option)}
            >
              <span className="avatar agent" aria-hidden="true">
                {option ? (
                  <ProviderLogo provider={option} />
                ) : (
                  <AvatarGlyph
                    type="agent"
                    name={agent.name}
                    provider={agent.provider}
                    avatar={automatic}
                  />
                )}
              </span>
              <span className="agent-avatar-label">{label}</span>
            </button>
          );
          // 图标格子下面已经写着名字，只有「自动」需要说明怎么选
          return option ? (
            <Fragment key={option}>{button}</Fragment>
          ) : (
            <Tooltip key="auto" content={t("按 Agent 用的模型认厂商，认不出时用运行时的图标")}>
              {button}
            </Tooltip>
          );
        })}
      </div>
    </section>
  );
}
