import { useEffect, useId, useRef } from "react";
import { DocsLink } from "./docs-link";
import { t } from "./i18n";
import { Button } from "./button";

/**
 * 首次使用引导：第一次打开网页的房主，带着做完几件事——接入 Agent、开通知、设房主密码（只在 Hive 所在电脑或房主设备上有这一步）、连 IM。
 * 可以跳过；做完或跳过后不再出现。弹不弹按 Hive 记（服务端记一笔，/api/meta 带给房主）：
 * 换设备、换浏览器、清站点数据都不再弹；已经接过 Agent 或配过飞书 / 微信连接（没删的）的 Hive 也不弹。
 * 本机浏览器原来的判断保留，真正第一次打开的体验不变（首屏不用等接口）
 */
export const ONBOARDING_STORAGE_KEY = "superhive.onboarding";

/** 页面加载时判断：本机还没有昵称，说明是第一次用，标成待引导 */
export function markOnboardingIfNew(storage: Storage, usernameKey: string): void {
  try {
    if (!storage.getItem(usernameKey) && !storage.getItem(ONBOARDING_STORAGE_KEY)) {
      storage.setItem(ONBOARDING_STORAGE_KEY, "pending");
    }
  } catch {
    // 存储不可用就不引导
  }
}

export function onboardingPending(storage: Storage): boolean {
  try {
    return storage.getItem(ONBOARDING_STORAGE_KEY) === "pending";
  } catch {
    return false;
  }
}

export function finishOnboarding(storage: Storage): void {
  try {
    storage.setItem(ONBOARDING_STORAGE_KEY, "done");
  } catch {
    // 存不了下次还会出现，不影响使用
  }
}

/** 告诉服务端引导做完了（「开始使用」和「跳过」都算）：之后换设备、换浏览器登录也不再弹。失败抛错，由调用方决定要不要紧 */
export async function finishOnboardingOnServer(base: string, token: string): Promise<void> {
  const response = await fetch(`${base}/api/onboarding`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ state: "done" }),
  });
  if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
}

export type OnboardingStep = {
  id: "agent" | "notifications" | "password" | "im";
  title: string;
  description: string;
  action: string;
  done: boolean;
  /** 这一步当前做不了时的说明（比如浏览器不支持通知） */
  unavailable?: string;
  onAction: (trigger: HTMLButtonElement) => void;
};

export function OnboardingGuide({
  steps,
  onClose,
}: {
  steps: readonly OnboardingStep[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const doneCount = steps.filter((step) => step.done).length;
  const allDone = doneCount === steps.length;

  useEffect(() => {
    const dialog = ref.current;
    if (dialog?.showModal && !dialog.open) dialog.showModal();
    else dialog?.setAttribute("open", "");
    return () => dialog?.close?.();
  }, []);

  return (
    <dialog
      ref={ref}
      className="onboarding-guide"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <p className="onboarding-eyebrow">
          {t("第一次使用 · 已完成 {0}/{1}", { 0: doneCount, 1: steps.length })}
        </p>
        <h2 id={titleId}>{t("{0} 步开始用 SuperHive", { 0: steps.length })}</h2>
        <p>{t("每一步都可以以后再做，在右侧栏和设置里都能找到。")}</p>
      </header>
      <ol className="onboarding-steps">
        {steps.map((step, index) => (
          <li key={step.id} className={step.done ? "done" : ""}>
            <span className="onboarding-step-index" aria-hidden="true">
              {step.done ? "✓" : index + 1}
            </span>
            <div>
              <strong>{step.title}</strong>
              <small>{step.unavailable ?? step.description}</small>
            </div>
            {step.done ? (
              <span className="onboarding-step-done">{t("已完成")}</span>
            ) : (
              <Button
                size="sm"
                disabled={Boolean(step.unavailable)}
                onClick={(event) => step.onAction(event.currentTarget)}
              >
                {step.action}
              </Button>
            )}
          </li>
        ))}
      </ol>
      {/* 文档链接放在底部、排在按钮后面：打开时焦点仍落在要做的那一步（或「开始使用」）上，样式里反向排到左边 */}
      <footer>
        <Button variant={allDone ? "primary" : "secondary"} onClick={onClose}>
          {allDone ? t("开始使用") : t("跳过，以后再说")}
        </Button>
        <DocsLink to="home">{t("看完整文档")}</DocsLink>
      </footer>
    </dialog>
  );
}
