import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  RuntimeCredentialProvider,
  RuntimeProfile,
  RuntimeProfiles,
} from "@superhive/protocol";
import { Button, IconButton } from "./button";
import { ConfirmPopover } from "./confirm-popover";
import { ContextMenu } from "./context-menu";
import { useReturnFocusOnClose } from "./focus-return";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import type { LocalAgentsState, RuntimeConfigResult, RuntimeProfilesResult } from "./local-agents";
import { Input } from "./input";
import { Checkbox } from "./checkbox";

/**
 * 「接入」里的供应商：每个运行时存多套「接口地址 + key」，Claude Code、Codex 另有「官方订阅」（账号登录），
 * 点「切换」立刻生效（只改 CLI 自己的配置，先备份），切完给一个「切回」。正在用的那一套展开，
 * 下面就是 CLI 现在的地址和 key（调用方传进来），能直接显示、修改。
 * 存的 key 在 Server 里加密，这里只有打码后的值；cc-switch 存的供应商只读列出，可以导入。
 */

export type RuntimeProfilesApi = Pick<
  LocalAgentsState,
  | "runtimeProfiles"
  | "createRuntimeProfile"
  | "updateRuntimeProfile"
  | "deleteRuntimeProfile"
  | "switchRuntimeProfile"
  | "importCcSwitchProviders"
  | "openRuntimeLogin"
>;

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

const OFFICIAL = "official";
const validUrl = (value: string) => /^https?:\/\/\S+$/.test(value.trim());
const validKey = (value: string) => /^[\x21-\x7e]+$/.test(value.trim());

type Draft = { id?: string; name: string; baseUrl: string; apiKey: string };

/** 切换成功后的一句话，带「切回」 */
type Switched = { name: string; saved?: string; back?: { key: string; name: string } };

export function ProfilesSection({
  api,
  provider,
  label,
  revision,
  onSaved,
  current,
  fallback,
}: {
  api: RuntimeProfilesApi;
  provider: RuntimeCredentialProvider;
  label: string;
  /** 变了就重新读（CLI 的地址或 key 在别处改过） */
  revision?: string;
  /** 切换成功：换上最新配置，显示要不要重启 */
  onSaved: (next: RuntimeConfigResult) => void;
  /** 正在用的那一套（或还没存的当前配置）下面显示的内容：CLI 现在的地址和 key */
  current?: (activeProfileId: string | undefined) => ReactNode;
  /** 没有哪一套在用时（读不懂、地址由环境变量提供……）列表下面显示的内容 */
  fallback?: ReactNode;
}) {
  const [data, setData] = useState<RuntimeProfiles>();
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [switched, setSwitched] = useState<Switched>();
  const [confirming, setConfirming] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  /** 行尾「⋯」菜单（编辑、删除）开在哪一行 */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; anchor?: HTMLElement }>();
  const menuWasOpen = useRef(false);
  const [draft, setDraft] = useState<Draft>();
  const [importing, setImporting] = useState<string[]>();
  const anchors = useRef(new Map<string, HTMLButtonElement | null>());
  const nameRef = useRef<HTMLInputElement>(null);
  const { runtimeProfiles } = api;

  const load = useCallback(() => {
    runtimeProfiles(provider).then(
      (result) => setData(result.profiles),
      (reason: unknown) => setError(errorMessage(reason)),
    );
  }, [runtimeProfiles, provider]);
  useEffect(load, [load, revision]);

  // 表单一打开就能直接打字；收起（Esc、取消、存好）后焦点回到打开它的「添加」或那一行的「⋯」
  const drafting = draft !== undefined;
  useEffect(() => {
    if (drafting) nameRef.current?.focus();
  }, [drafting]);
  const draftOpenedFrom = useReturnFocusOnClose(drafting, (key) => anchors.current.get(key));

  const run = async (action: () => Promise<RuntimeProfilesResult>) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    setSwitched(undefined);
    try {
      const result = await action();
      setData(result.profiles);
      if (result.imported !== undefined) setNotice(t("导入了 {0} 套。", { 0: result.imported }));
      return result;
    } catch (reason) {
      setError(errorMessage(reason));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return error ? (
      <p className="settings-note error">{error}</p>
    ) : (
      <div className="runtime-provider-skeleton" aria-hidden="true">
        <span />
        <span />
      </div>
    );
  }
  const official = data.official;
  const anchor = (key: string) => ({ current: anchors.current.get(key) ?? null });
  const ref = (key: string) => (element: HTMLButtonElement | null) => {
    anchors.current.set(key, element);
  };
  const nameOf = (key: string) =>
    key === OFFICIAL ? t("官方订阅") : (data.profiles.find((item) => item.id === key)?.name ?? "");
  const activeProfile = data.profiles.find((item) => item.active);
  /** 切换前在用的那一套：切完用来「切回」 */
  const activeKey = official?.active ? OFFICIAL : activeProfile?.id;

  const switchTo = async (key: string) => {
    setSwitching(key);
    const before = activeKey ? { key: activeKey, name: nameOf(activeKey) } : undefined;
    const result = await run(() =>
      api.switchRuntimeProfile(
        provider,
        key === OFFICIAL ? { official: true } : { profileId: key },
      ),
    );
    setSwitching(undefined);
    setConfirming(undefined);
    if (!result) return;
    onSaved(result);
    // 原来没存的配置这次自动存成了一套：切回的就是它
    const saved = result.saved
      ? result.profiles.profiles.find((item) => item.name === result.saved)
      : undefined;
    const back = saved ? { key: saved.id, name: saved.name } : before;
    setSwitched({
      name: key === OFFICIAL ? t("官方订阅") : nameOf(key),
      ...(result.saved ? { saved: result.saved } : {}),
      ...(back && back.key !== key ? { back } : {}),
    });
  };

  const ccSwitch = data.ccSwitch;
  const importable = ccSwitch?.providers.filter((item) => !item.imported) ?? [];
  const locked = Boolean(data.note);

  const row = ({
    key,
    name,
    active,
    badges,
    meta,
    body,
    profile,
  }: {
    key: string;
    name: string;
    active: boolean;
    badges?: ReactNode;
    meta?: ReactNode;
    body?: ReactNode;
    profile?: RuntimeProfile;
  }) => (
    <li key={key} className={`runtime-provider ${active ? "active" : ""}`}>
      <span className="runtime-provider-dot" aria-hidden="true" />
      <div className="runtime-provider-main">
        <div className="runtime-provider-title">
          <strong>{name}</strong>
          {active && <span className="runtime-badge accent">{t("使用中")}</span>}
          {badges}
        </div>
        {meta && <div className="runtime-provider-meta">{meta}</div>}
        {active && body && <div className="runtime-provider-body">{body}</div>}
      </div>
      <div className="runtime-provider-actions">
        {!active && (
          <Button
            size="sm"
            ref={ref(`switch:${key}`)}
            disabled={(busy && switching !== key) || locked}
            loading={switching === key}
            aria-expanded={
              key === OFFICIAL && official?.login !== "yes" ? confirming === key : undefined
            }
            onClick={() =>
              // 切去还没登录的官方订阅：切完 CLI 就用不了，先说一声；其余的切了随时能切回，不再确认
              key === OFFICIAL && official?.login === "no" ? setConfirming(key) : void switchTo(key)
            }
          >
            {t("切换")}
          </Button>
        )}
        {profile && (
          <IconButton
            size="sm"
            ref={ref(`more:${key}`)}
            label={t("{0} 的更多操作", { 0: profile.name })}
            tooltip={false}
            disabled={busy}
            aria-haspopup="menu"
            aria-expanded={menu?.id === key}
            onPointerDown={() => {
              menuWasOpen.current = menu?.id === key;
            }}
            onClick={(event) => {
              // 菜单开着时按下按钮：pointerdown 在外面先把菜单关了，这一下只是关，不再打开
              if (menuWasOpen.current || menu?.id === key) {
                menuWasOpen.current = false;
                setMenu(undefined);
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({ id: key, x: rect.right, y: rect.bottom + 4, anchor: event.currentTarget });
            }}
          >
            <Icon name="more" size={16} />
          </IconButton>
        )}
      </div>
      {confirming === key && (
        <ConfirmPopover
          ariaLabel={t("确认切换到 {0}", { 0: nameOf(key) })}
          title={t("官方订阅还没登录")}
          message={t("切过去后 {0} 要先登录才能用：在终端运行 {1}。", {
            0: label,
            1: official?.loginCommand ?? "",
          })}
          confirmLabel={t("仍然切换")}
          cancelLabel={t("取消")}
          anchorRef={anchor(`switch:${key}`)}
          busy={busy}
          onConfirm={() => void switchTo(key)}
          onCancel={() => setConfirming(undefined)}
        />
      )}
      {menu?.id === key && profile && (
        <ContextMenu
          menu={{
            x: menu.x,
            y: menu.y,
            align: "end",
            ...(menu.anchor ? { anchor: menu.anchor } : {}),
            items: [
              {
                label: t("编辑"),
                onSelect: () => {
                  draftOpenedFrom(`more:${key}`);
                  setDraft({ id: profile.id, name: profile.name, baseUrl: "", apiKey: "" });
                },
              },
              // 红色只留给确认那一步
              { label: t("删除"), onSelect: () => setDeleting(key) },
            ],
          }}
          onClose={() => setMenu(undefined)}
        />
      )}
      {deleting === key && profile && (
        <ConfirmPopover
          ariaLabel={t("确认删除 {0}", { 0: profile.name })}
          message={t("只删这里存的这一套，不改 {0} 的配置。", { 0: label })}
          confirmLabel={t("删除")}
          cancelLabel={t("取消")}
          danger
          busy={busy}
          anchorRef={anchor(`more:${key}`)}
          onConfirm={() =>
            void run(() => api.deleteRuntimeProfile(provider, profile.id)).then(() =>
              setDeleting(undefined),
            )
          }
          onCancel={() => setDeleting(undefined)}
        />
      )}
    </li>
  );

  const editing = draft?.id ? data.profiles.find((item) => item.id === draft.id) : undefined;
  const draftValid = draft
    ? Boolean(draft.name.trim()) &&
      (editing
        ? (!draft.baseUrl.trim() || validUrl(draft.baseUrl)) &&
          (!draft.apiKey.trim() || validKey(draft.apiKey))
        : validUrl(draft.baseUrl) && validKey(draft.apiKey))
    : false;
  const saveDraft = () => {
    if (!draft || !draftValid) return;
    const name = draft.name.trim();
    const baseUrl = draft.baseUrl.trim();
    const apiKey = draft.apiKey.trim();
    const patch = {
      ...(name !== editing?.name ? { name } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
    };
    if (draft.id && !Object.keys(patch).length) {
      setDraft(undefined);
      return;
    }
    void run(() =>
      draft.id
        ? api.updateRuntimeProfile(provider, draft.id, patch)
        : api.createRuntimeProfile(provider, { name, baseUrl, apiKey }),
    ).then((ok) => ok && setDraft(undefined));
  };

  const officialMeta =
    official &&
    (official.login === "yes" ? (
      <span>{t("用账号登录，不用地址和 key")}</span>
    ) : (
      <>
        <span>{t("在终端运行 {0} 登录", { 0: official.loginCommand })}</span>
        <Button
          size="sm"
          variant="ghost"
          className="runtime-provider-login"
          disabled={busy}
          onClick={() => {
            setError(undefined);
            api.openRuntimeLogin(provider).then(
              () => setNotice(t("已打开终端，登录完成后回来刷新。")),
              (reason: unknown) => setError(errorMessage(reason)),
            );
          }}
        >
          {t("在终端登录")}
        </Button>
      </>
    ));
  const nothingActive = !data.unsaved && !activeKey;

  return (
    <section className="runtime-section" aria-labelledby={`runtime-providers-${provider}`}>
      <header className="runtime-section-head">
        <div>
          <h4 id={`runtime-providers-${provider}`}>{t("供应商")}</h4>
          <p>
            {t("{0} 用哪套接口地址和 key。切换立刻生效，原文件先备份，随时能切回。", { 0: label })}
          </p>
        </div>
        {!draft && (
          <Button
            ref={ref("add")}
            size="sm"
            disabled={busy}
            onClick={() => {
              draftOpenedFrom("add");
              setDraft({ name: "", baseUrl: "", apiKey: "" });
            }}
          >
            <Icon name="plus" size={16} />
            {t("添加")}
          </Button>
        )}
      </header>
      {data.note && <p className="runtime-callout warn">{data.note}</p>}
      <ul className="runtime-provider-list">
        {data.unsaved &&
          row({
            key: "unsaved",
            name: t("当前配置"),
            active: true,
            badges: <span className="runtime-badge">{t("未存成一套")}</span>,
            body: (
              <>
                {current?.(undefined)}
                <small className="runtime-provider-hint">
                  {t("切到别的供应商时会自动存成一套，随时可以切回。")}
                </small>
              </>
            ),
          })}
        {official &&
          row({
            key: OFFICIAL,
            name: t("官方订阅"),
            active: official.active,
            badges: (
              <span className={`runtime-badge ${official.login === "no" ? "warn" : ""}`}>
                {official.login === "yes"
                  ? t("已登录")
                  : official.login === "no"
                    ? t("未登录")
                    : t("登录状态未知")}
              </span>
            ),
            meta: officialMeta,
            body: official.leftover.length > 0 && (
              <small className="runtime-field-note warn">
                {t("仍在生效，官方不一定认：{0}", { 0: official.leftover.join(t("、")) })}
              </small>
            ),
          })}
        {data.profiles.map((profile) =>
          row({
            key: profile.id,
            name: profile.name,
            active: profile.active,
            profile,
            badges: profile.source !== "hive" && (
              <span className="runtime-badge">
                {profile.source === "cc-switch" ? t("来自 cc-switch") : t("原配置")}
              </span>
            ),
            // 正在用的这套下面就是完整的地址和 key，不再重复一行打码值
            meta: !(profile.active && current) && (
              <code>
                {profile.baseUrl} · {profile.apiKey}
              </code>
            ),
            body: current?.(profile.id),
          }),
        )}
      </ul>
      {data.profiles.length === 0 && !data.unsaved && (
        <p className="settings-note">
          {t("还没有存下的供应商。点「添加」填一套接口地址和 API key。")}
        </p>
      )}
      {nothingActive && fallback}
      {switched && (
        <div className="runtime-callout success" role="status">
          <Icon name="check" size={16} />
          <span>
            {t("已切换到「{0}」。", { 0: switched.name })}
            {switched.saved && t("原来的配置已存为「{0}」。", { 0: switched.saved })}
          </span>
          {switched.back && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void switchTo(switched.back!.key)}
            >
              {t("切回「{0}」", { 0: switched.back.name })}
            </Button>
          )}
        </div>
      )}
      {draft && (
        <form
          className="runtime-inline-form"
          aria-label={editing ? t("编辑「{0}」", { 0: editing.name }) : t("添加供应商")}
          onSubmit={(event) => {
            event.preventDefault();
            saveDraft();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setDraft(undefined);
            }
          }}
        >
          <strong className="runtime-inline-form-title">
            {editing ? t("编辑「{0}」", { 0: editing.name }) : t("添加供应商")}
          </strong>
          <div className="runtime-inline-form-grid">
            <label>
              <span>{t("名称")}</span>
              <Input
                ref={nameRef}
                value={draft.name}
                maxLength={60}
                autoComplete="off"
                placeholder={t("例如 Kimi、公司网关")}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </label>
            <label>
              <span>{t("接口地址（base URL）")}</span>
              <Input
                type="url"
                value={draft.baseUrl}
                placeholder={editing ? (editing.baseUrl ?? "") : "https://"}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
              />
            </label>
            <label>
              <span>API key</span>
              <Input
                type="password"
                value={draft.apiKey}
                placeholder={editing ? t("不改就留空") : ""}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
              />
            </label>
          </div>
          <div className="runtime-inline-form-actions">
            <Button size="sm" onClick={() => setDraft(undefined)}>
              {t("取消")}
            </Button>
            <Button type="submit" size="sm" variant="primary" disabled={!draftValid} loading={busy}>
              {t("保存")}
            </Button>
          </div>
        </form>
      )}
      {ccSwitch && (
        <div className="runtime-ccswitch" role="note">
          <Icon name="info" size={16} />
          <div className="runtime-ccswitch-text">
            {ccSwitch.current ? (
              <>
                <p>
                  {t("cc-switch 也在管 {0}，它记的当前供应商是「{1}」，不跟着这里变。", {
                    0: label,
                    1: ccSwitch.current,
                  })}
                </p>
                <small>
                  {t(
                    "回 cc-switch 切换前，先在这里切回「{0}」，不然它会把这里的地址和 key 存进「{1}」。",
                    {
                      0: ccSwitch.currentProfile ?? ccSwitch.current,
                      1: ccSwitch.current,
                    },
                  )}
                </small>
              </>
            ) : (
              <p>
                {t("cc-switch 也在管 {0}，这里切换后 cc-switch 里显示的当前供应商不会跟着变。", {
                  0: label,
                })}
              </p>
            )}
            {importable.length > 0 &&
              (importing ? (
                <div className="runtime-ccswitch-import">
                  {importable.map((item) => (
                    <label key={item.id}>
                      <Checkbox
                        checked={importing.includes(item.id)}
                        onChange={(event) =>
                          setImporting(
                            event.target.checked
                              ? [...importing, item.id]
                              : importing.filter((id) => id !== item.id),
                          )
                        }
                      />
                      <span>{item.name}</span>
                      <code>
                        {item.baseUrl} · {item.apiKey}
                      </code>
                    </label>
                  ))}
                  <div className="runtime-inline-form-actions">
                    <Button size="sm" onClick={() => setImporting(undefined)}>
                      {t("取消")}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={importing.length === 0}
                      loading={busy}
                      onClick={() =>
                        void run(() => api.importCcSwitchProviders(provider, importing)).then(
                          (ok) => ok && setImporting(undefined),
                        )
                      }
                    >
                      {t("导入 {0} 套", { 0: importing.length })}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="runtime-ccswitch-import-button"
                  disabled={busy}
                  onClick={() => setImporting(importable.map((item) => item.id))}
                >
                  {t("从 cc-switch 导入（{0}）", { 0: importable.length })}
                </Button>
              ))}
          </div>
        </div>
      )}
      {notice && (
        <p className="settings-note" role="status">
          {notice}
        </p>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </section>
  );
}
