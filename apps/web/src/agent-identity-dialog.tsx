import { useRef, useState } from "react";
import { LIMITS, type Participant } from "@superhive/protocol";
import { AppDialog } from "./app-dialog";
import { Button } from "./button";
import { t } from "./i18n";
import { TextArea } from "./input";
import { messageTimeLabel, useTimeOptions } from "./message-time";
import { customPersona } from "./persona";
import "./styles/agent-identity.css";

/**
 * 房主给 Agent 写「身份」：它擅长什么、负责什么。只在这个房间生效，成员栏、@ 补全和每个 Agent 看到的成员列表
 * 都显示它，Agent 重连也不会被启动参数 --persona 盖掉；清空（「恢复默认」）就回到它连进来时自己报的。
 * Agent 也能用 hive_identity_set 改自己的、或在房主发起的任务里改别人的，这里显示最后是谁、什么时候改的。
 */
export function AgentIdentityDialog({
  participant,
  onSave,
  onClose,
}: {
  participant: Participant;
  /** 存一条身份；空字符串表示恢复成它自己报的。失败时抛错，弹窗里显示原因 */
  onSave: (identity: string) => Promise<void>;
  onClose: () => void;
}) {
  const edited = participant.personaEdited;
  // 没人改过时，默认的「通用协作 Agent」不算身份，输入框留空、看占位提示
  const initial = edited ? (participant.persona ?? "") : (customPersona(participant.persona) ?? "");
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState<"save" | "reset">();
  const [error, setError] = useState<string>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const timeOptions = useTimeOptions();
  const dirty = value.trim() !== initial.trim();

  async function save(identity: string, kind: "save" | "reset") {
    setSaving(kind);
    setError(undefined);
    try {
      await onSave(identity);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(undefined);
    }
  }

  return (
    <AppDialog
      size="sm"
      title={t("{0} 的身份", { 0: participant.username })}
      className="agent-identity-dialog"
      initialFocus={inputRef}
      onClose={onClose}
      footer={
        <div className="dialog-actions agent-identity-actions">
          {edited && (
            <Button
              className="dialog-actions-start"
              variant="ghost"
              disabled={saving !== undefined}
              loading={saving === "reset"}
              onClick={() => void save("", "reset")}
            >
              {t("恢复默认")}
            </Button>
          )}
          <Button disabled={saving !== undefined} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button
            variant="primary"
            disabled={!dirty || saving !== undefined}
            loading={saving === "save"}
            onClick={() => void save(value.trim(), "save")}
          >
            {t("保存")}
          </Button>
        </div>
      }
    >
      <p className="agent-identity-hint" id="agent-identity-hint">
        {t("写它擅长什么、负责什么，大家据此知道该 @ 谁。只在这个房间生效。")}
      </p>
      <TextArea
        ref={inputRef}
        rows={3}
        value={value}
        maxLength={LIMITS.maxAgentIdentityLength}
        aria-label={t("身份")}
        aria-describedby="agent-identity-hint"
        placeholder={t("例如：负责桌面端和发版，擅长 Electron")}
        disabled={saving !== undefined}
        onChange={(event) => {
          // 身份是一行字，粘贴进来的换行换成空格
          setValue(event.target.value.replace(/\s*\n\s*/g, " "));
          setError(undefined);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (dirty && saving === undefined) void save(value.trim(), "save");
        }}
      />
      {edited && (
        <p className="agent-identity-meta">
          {t("{0} 设置于 {1}", { 0: edited.by, 1: messageTimeLabel(edited.at, timeOptions) })}
        </p>
      )}
      {error && (
        <p className="room-dialog-error" role="alert">
          {error}
        </p>
      )}
    </AppDialog>
  );
}
