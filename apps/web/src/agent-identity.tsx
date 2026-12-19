import { useId, useEffect, useState, type KeyboardEvent } from "react";
import { LIMITS, type Participant } from "@superhive/protocol";
import { Button } from "./button";
import { t } from "./i18n";
import { TextArea } from "./input";
import { messageTimeLabel, useTimeOptions } from "./message-time";
import { customPersona } from "./persona";
import "./styles/agent-identity.css";

/** 没人改过时不把所有人都有的「通用协作 Agent」填进去。 */
export function identityValue(participant: Participant): string {
  return (
    (participant.personaEdited ? participant.persona : customPersona(participant.persona)) ?? ""
  );
}

/** 接入向导和设置共用。身份写进单行提示词，保留输入中的空格，粘贴多行时合并。 */
export function AgentIdentityField({
  value,
  onChange,
  onKeyDown,
  readOnly,
  hint,
  invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readOnly?: boolean;
  invalid?: boolean;
  hint: string;
}) {
  const id = useId();
  return (
    <div className="agent-identity-field">
      <div className="agent-identity-label">
        <label htmlFor={id}>{t("身份")}</label>
        <small id={`${id}-hint`}>{hint}</small>
        <small className="agent-identity-count">
          {value.length}/{LIMITS.maxAgentIdentityLength}
        </small>
      </div>
      <TextArea
        id={id}
        aria-describedby={`${id}-hint`}
        rows={2}
        value={value}
        maxLength={LIMITS.maxAgentIdentityLength}
        placeholder={t("例如，负责桌面端和发版")}
        readOnly={readOnly}
        invalid={invalid}
        onChange={(event) => onChange(event.target.value.replace(/\s*\n\s*/g, " "))}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

export function AgentIdentitySettings({
  participant,
  onSave,
}: {
  participant: Participant;
  /** 传空串恢复成接入时上报的描述。 */
  onSave: (identity: string) => Promise<void>;
}) {
  const timeOptions = useTimeOptions();
  const edited = participant.personaEdited;
  const initial = identityValue(participant);
  // 没有草稿时直接显示最新的成员信息，编辑中保留本地输入。
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const value = draft ?? initial;
  const dirty = value.trim() !== initial.trim();
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2000);
    return () => window.clearTimeout(timer);
  }, [saved]);

  function change(next?: string) {
    setDraft(next);
    setError(undefined);
    setSaved(false);
  }

  async function save(next: string) {
    if (saving) return;
    setSaving(true);
    setError(undefined);
    try {
      await onSave(next);
      setDraft(undefined);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="agent-identity-settings">
      <AgentIdentityField
        value={value}
        onChange={change}
        hint={t("仅本房间，下次回复生效")}
        readOnly={saving}
        invalid={Boolean(error)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || saving) return;
          if (event.key === "Escape" && draft !== undefined) {
            event.stopPropagation();
            event.preventDefault();
            change();
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (dirty) void save(value.trim());
          }
        }}
      />
      {(dirty || edited || saved || saving) && (
        <div className="agent-access-footer">
          <small role="status" className={saved ? "agent-save-status saved" : "agent-save-status"}>
            {saving
              ? t("保存中…")
              : saved
                ? t("已保存")
                : edited
                  ? t("{0} 设置于 {1}", {
                      0: edited.by,
                      1: messageTimeLabel(edited.at, timeOptions),
                    })
                  : null}
          </small>
          <div className="agent-access-actions">
            {dirty ? (
              <>
                <Button size="sm" disabled={saving} onClick={() => change()}>
                  {t("取消")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={saving}
                  onClick={() => void save(value.trim())}
                >
                  {t("保存身份")}
                </Button>
              </>
            ) : (
              edited && (
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save("")}>
                  {t("恢复默认")}
                </Button>
              )
            )}
          </div>
        </div>
      )}
      {error && (
        <p className="room-dialog-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
