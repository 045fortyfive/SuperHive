/**
 * 别人的服务器窗口打不开（对方的 Hive 没开、不在同一个网络）时，在那个窗口里显示的本地出错页：
 * 和启动加载页的出错样子一样（灰色静止的 logo、一句原因、按钮），跟主窗口的主题走，不弹系统对话框。
 *
 * - 页面是 data: URL，CSP 只放行内联样式和内联脚本，连不了网，也拿不到任何 Node / IPC 能力；
 * - 「重试」「关闭」和加载页一样经改 document.title 告诉主进程（page-title-updated）；
 * - 对方的地址、Chromium 的报错原文都转义后才放进页面。
 */
import { escapeHtml, logoSvg, SPLASH_CSS, type SplashTheme } from "./splash.js";
import { text, type Lang } from "./texts.js";

export type RemoteErrorAction = "retry" | "close";

const TITLE_PREFIX = "superhive-remote-error";

/** 页面按钮经 document.title 传回来的动作：「superhive-remote-error:retry:3」→ retry（序号让连点两次也算两次） */
export function parseRemoteErrorAction(title: string): RemoteErrorAction | undefined {
  const action = new RegExp(`^${TITLE_PREFIX}:([a-z]+):\\d+$`).exec(title)?.[1];
  return action === "retry" || action === "close" ? action : undefined;
}

/** 重试哪个地址：刚才失败的那个是这台服务器上的就重试它，否则（认不出、别的地址）重试最初打开的地址 */
export function retryTarget(origin: string, initialUrl: string, failedUrl: string): string {
  try {
    return new URL(failedUrl).origin === origin ? failedUrl : initialUrl;
  } catch {
    return initialUrl;
  }
}

const SCRIPT = `
(function(){
  var n=0;
  document.querySelectorAll("[data-action]").forEach(function(b){
    b.addEventListener("click",function(){document.title="${TITLE_PREFIX}:"+b.getAttribute("data-action")+":"+(++n)});
  });
  var retry=document.querySelector('[data-action="retry"]');
  if(retry)retry.focus({focusVisible:false});
})();
`;

/** 远程窗口用的是带系统标题栏的普通窗口：整页不当拖动区，文字能选 */
const EXTRA_CSS = "body{-webkit-app-region:no-drag;user-select:auto}";

export function remoteErrorHtml(options: {
  lang: Lang;
  theme: SplashTheme;
  /** 对方服务器的 host（带端口） */
  host: string;
  /** Chromium 的报错，例如「net::ERR_CONNECTION_REFUSED (-102)」 */
  detail: string;
}): string {
  const t = (key: Parameters<typeof text>[1], params?: Record<string, string>) =>
    escapeHtml(text(options.lang, key, params));
  return `<!doctype html><html lang="${options.lang === "zh" ? "zh-CN" : "en"}" data-theme="${options.theme}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title></title><style>${SPLASH_CSS}${EXTRA_CSS}</style></head>
<body class="v-signal" data-state="error">
<main class="stage">
${logoSvg()}
<section class="error" role="alert"><h1>${t("remoteFailed", { host: options.host })}</h1><p class="detail">${t("remoteFailedDetail")}</p><p class="log">${escapeHtml(options.detail)}</p>
<div class="actions"><button class="primary" data-action="retry">${t("retry")}</button><button data-action="close">${t("close")}</button></div></section>
</main>
<script>${SCRIPT}</script>
</body></html>`;
}
