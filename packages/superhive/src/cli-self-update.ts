/**
 * 关掉会在会话中途换掉自己的 CLI 自更新：Bridge 拉起它们（跑 Agent、问模型）时带上这些变量。
 * 升级走设置里「Agent 运行时」的升级按钮，哪一轮用哪个版本由人定，不会跑着跑着换了二进制（rd-claude #12476，对照 Orca）。
 *
 * 只列在 Hive 拉起它的方式下真会自更新的（2026-12 对着装好的程序逐个核对过）：
 * - kimi：任何子命令（含 acp）一启动就先套用之前下好的更新：把自己的可执行文件改名换掉再重新执行。两个名字它都认
 * - grok：从官方安装位置（~/.grok/bin/grok）跑 agent stdio 时会在后台下载新版、改软链
 * - agy：acp 本身不自更新（只有交互和 print 模式会），设上兜底；它只认小写的 true
 * - codebuddy：不是 --print 就开自动更新（--acp 也算），每小时查一次，npm 装的直接在后台 npm i -g，
 *   把正在跑的这份文件换掉；DISABLE_AUTOUPDATER 只管它自己的更新，不管插件市场
 * - kiro：有 KIRO_NO_AUTO_UPDATE，acp 里会不会自更新没核实到，设上兜底
 * 不在这里的：
 * - claude：DISABLE_AUTOUPDATER 会连带关掉插件自动更新（Orca #57142）
 * - copilot：非交互模式也会在后台下新版、下次启动改用它；但 COPILOT_AUTO_UPDATE=false 会把版本钉死在 npm 装的那一版
 *   （人跑了 copilot update 也不生效），还连带关掉插件市场自动更新，要不要关由人定
 * - codex app-server、gemini --acp、opencode acp、omp、qoder、dsh、pi 的 rpc 模式都不自更新；qwen 只在交互界面
 *   画出来之后才查更新，--acp 不查
 */
const NO_SELF_UPDATE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  kimi: { KIMI_CODE_NO_AUTO_UPDATE: "1", KIMI_CLI_NO_AUTO_UPDATE: "1" },
  grok: { GROK_DISABLE_AUTOUPDATER: "1" },
  agy: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  codebuddy: { DISABLE_AUTOUPDATER: "1" },
  kiro: { KIRO_NO_AUTO_UPDATE: "1" },
};

/**
 * 拉起这个运行时要加的环境变量。人自己在环境里设过其中任何一个（哪怕是想开着自更新），这个运行时就一个都不加，照人设的来
 */
export function noSelfUpdateEnv(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const wanted = NO_SELF_UPDATE[provider] ?? {};
  return Object.keys(wanted).some((key) => env[key] !== undefined) ? {} : { ...wanted };
}
