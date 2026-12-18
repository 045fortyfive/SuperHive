import { useState, type ReactNode } from "react";
import type { LocalAgent } from "@superhive/protocol";
import { t } from "./i18n";
import { SaveStatus, type AutoSaveState } from "./auto-save";
import { AgentAvatarPicker, type AgentAvatarPickerProps } from "./agent-avatar-picker";
import { Button } from "./button";
import { Input } from "./input";
import { AGENT_NAME_MAX, agentNameProblem } from "./agent-name";
import type { LocalAgentsState } from "./local-agents";

const IDLE: AutoSaveState = { kind: "idle" };

/**
 * Agent 设置里的「名字」，左边是头像按钮（点开网格选头像，选了就存）：名字是它在各房间的身份，也是进程的启动参数，所以不像模型那样改了就存，
 * 点「改名」才提交。它手上有任务时不让改（Server 也会拒绝），改好后用新名字重启一次，会话接着用。
 */
export function AgentNameSettings({
  agent,
  local,
  takenNames,
  avatar,
  identity,
}: {
  identity?: ReactNode;
  agent: LocalAgent;
  /** 名字左边的头像按钮；不给就只有名字 */
  avatar?: Omit<AgentAvatarPickerProps, "agent" | "onSaveState"> | undefined;
  local: Pick<LocalAgentsState, "rename" | "canManage">;
  /** 已经有人用的名字（小写）：当前房间成员和本机 Agent，先在这里提示；别的房间由 Server 再查 */
  takenNames?: ReadonlySet<string> | undefined;
}) {
  const [name, setName] = useState(agent.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [renamedFrom, setRenamedFrom] = useState<string>();
  // 头像的保存状态借这一行说明显示；改名、再输入时换回名字的说明
  const [avatarState, setAvatarState] = useState<AutoSaveState>(IDLE);
  const live = agent.status !== "stopped" && agent.status !== "crashed";
  const dirty = name.trim() !== agent.name;
  const problem = dirty ? agentNameProblem(name, takenNames, agent.name) : undefined;
  const busy = agent.busy === true;

  function reset() {
    setName(agent.name);
    setError(undefined);
  }

  async function save() {
    if (problem || busy) return;
    setSaving(true);
    setAvatarState(IDLE);
    setError(undefined);
    const previous = agent.name;
    try {
      const updated = await local.rename(agent.id, name.trim());
      setName(updated.name);
      setRenamedFrom(previous);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  const status =
    dirty && busy
      ? t("它手上还有任务，做完后才能改名。")
      : renamedFrom && !dirty
        ? live
          ? t("已从 {0} 改名，用新名字重启了。", { 0: renamedFrom })
          : t("已从 {0} 改名，下次启动时用新名字。", { 0: renamedFrom })
        : t("改名后它用新名字重启一次，会话接着用；各房间会发一条改名提示。");

  return (
    <section className="agent-access agent-rename" aria-labelledby="agent-rename-title">
      <h3 id="agent-rename-title">{t("名字")}</h3>
      <div className="local-launch-cwd-row">
        {avatar && (
          <AgentAvatarPicker
            {...avatar}
            agent={agent}
            onSaveState={(state) => {
              setAvatarState(state);
              if (state.kind !== "idle") setRenamedFrom(undefined);
            }}
          />
        )}
        <Input
          value={name}
          maxLength={AGENT_NAME_MAX}
          aria-labelledby="agent-rename-title"
          invalid={Boolean(problem)}
          aria-describedby={problem ? "agent-rename-problem" : undefined}
          disabled={!local.canManage || saving}
          onChange={(event) => {
            setName(event.target.value);
            setError(undefined);
            setRenamedFrom(undefined);
            setAvatarState(IDLE);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && dirty) void save();
            if (event.key === "Escape" && dirty) {
              // 先撤销输入，不连带关掉整个设置弹窗
              event.stopPropagation();
              event.nativeEvent.stopImmediatePropagation();
              reset();
            }
          }}
        />
      </div>
      {problem && (
        <p id="agent-rename-problem" className="room-dialog-error" role="alert">
          {problem}
        </p>
      )}
      <div className="agent-access-footer">
        <SaveStatus
          state={dirty ? IDLE : avatarState}
          hint={status}
          savedHint={t("所有人立即看到新头像。")}
        />
        {dirty && local.canManage && (
          <div className="agent-access-actions">
            <Button size="sm" disabled={saving} onClick={reset}>
              {t("取消")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={saving || Boolean(problem) || busy}
              onClick={() => void save()}
            >
              {saving ? t("改名中…") : t("改名")}
            </Button>
          </div>
        )}
      </div>
      {error && (
        <p className="room-dialog-error" role="alert">
          {error}
        </p>
      )}
      {identity}
    </section>
  );
}
