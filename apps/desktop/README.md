# SuperHive 桌面端（预览）

用 Electron 45 把 SuperHive 包成一个双击就能用的应用：打开后自动在本机起 Hive（或连上已经在跑的那个），窗口里就是现有的网页界面，另外多一个内置终端。

> 预览阶段：安装包作为未签名预览版发布在 [GitHub Releases](https://github.com/wangrongding/SuperHive/releases/latest)，还没有签名和公证；从 0.4.8 起可以在应用里直接更新（见下面「发版」和 [docs/research/desktop-auto-update.md](../../docs/research/desktop-auto-update.md)）。

## 它做了什么

- **本机 Hive**：读 `~/.superhive/server.json`，`hive start` 起的 Server 还在跑就直接连上，不再起第二个；没有就用 `utilityProcess` 起一个，写同样格式的 `server.json`，`hive stop` / `hive start` 都认得它。8787 被别的程序占了就往后找空端口。起之前先拿 `<数据目录>/start.lock`（和 `hive start` 共用，同时启动时后到的一方等前一个起好再连，见 docs/development.md「和桌面端一起用同一份数据目录时」）。自己起的 Server 被终端里的 `hive restart` / `hive update` 换掉时，先等接替的、等到就自动连回去，只有被 `hive stop` 停掉、没有新的接上才盖「本机 Hive 已停止」。退出应用时只停自己起的那个，先请它正常退出（本机 Agent 下线、IM 断开），等不到再结束。数据目录、数据库和 CLI 是同一份，不迁移也不改写用户数据。Server 的 cwd 和 `HIVE_LAUNCH_DIR` 都设成用户主目录（`serverEnv`）：应用自己的 cwd 是安装目录（Windows `%LOCALAPPDATA%\SuperHive\app-<版本>`，升级后旧目录会被删）或 `/`（Mac 双击 .app），都不能当新建 Agent、房间工作区的默认目录。早先建的本机 Agent 工作目录指向安装目录时，Server 启动它前改成主目录并在 Agent 设置里提示（`checkCwd`）。
- **本机 Agent**：打包后的应用关了 RunAsNode，Electron 不能当 Node 用。Server 改由环境变量 `HIVE_LOCAL_AGENT_CLI` 得知怎么拉起 Agent：桌面端让它运行 `SuperHive --superhive-cli join …`，主进程看到这个参数就只运行包里自带的 superhive CLI，不开窗口、不占单实例锁。
- **PATH**：从访达、Dock 启动的程序拿不到 shell 配置里的 PATH，启动时用登录 shell 读一次再合并，本机 Agent 和终端才能找到 `claude`、`codex`、`node`。给 Server 的 PATH 末尾再追加自带的 Node 和 `agent-clis`（见「自带的 Node」）。
- **窗口**：加载 `http://127.0.0.1:<端口>` 的现有网页（在本机打开才是房主身份）；记住大小和位置（换了显示器会放回可见区域）；只允许一个实例；macOS 上关窗口不退出，点 Dock 图标再打开，⌘Q 才退出。
- **标题栏**：去掉系统标题栏，网页顶栏顶到窗口最上面。macOS 用 `titleBarStyle: "hidden"`，红黄绿按钮在左侧栏顶部那一行垂直居中（网页同步顶栏高度，界面密度变了按钮跟着挪），全屏时按钮隐藏、让出的位置收回；Windows / Linux 用 `titleBarOverlay` 保留系统按钮（Win11 贴靠布局照常可用），底色、图标颜色和高度跟网页主题实时同步，失焦时图标变淡，网页用 `env(titlebar-area-*)` 在右上角让位。侧栏顶部、聊天顶栏、右侧栏顶部可拖动，按钮、输入框、提示等都是 `no-drag`，模态弹窗打开时顶部不再拖动。所有贴着窗口顶边的面板和弹窗统一按 `--titlebar-safe-top / --titlebar-safe-left / --titlebar-safe-right` 让位（窗口最上面那一行始终露出顶栏和窗口按钮：「代码」「产物」大面板、居中弹窗、提及和任务等面板都从这一行下面开始排），新加弹层也用这三个变量；Windows / Linux 上弹窗遮罩盖住右上角时，网页把那一点叠出来的颜色发给主进程，系统按钮底色跟着变暗。窗口最小 960×640。preload 在 html 上打 `data-desktop`、`data-titlebar`、`data-fullscreen`，样式全在 `apps/web/src/styles/desktop-titlebar.css`，浏览器里一条都不生效。`SUPERHIVE_DESKTOP_TITLEBAR=native` 退回系统标题栏。
- **启动加载动画**：窗口一打开就按上次的位置大小显示，蜂巢 logo 动画铺在窗口里单独的一层 `WebContentsView` 上（`src/splash.ts`，纯 CSS + 内联 SVG）：描边画出、点亮中心、中心往外一圈圈扩散六边形信号。本机 Hive 起好后网页在这层下面加载，首屏画好时网页经 preload 的 `ready()` 通知主进程，logo 缩小淡出、底色变透明露出主界面；启动快时不硬等，没画完的入场动画加速播完。加载超过约 2 秒才淡入一行状态文字，超过 12 秒补一句提示。深浅色用上次网页的主题（记在用户目录的 `splash-theme.json`，和系统一致时跟随系统），`prefers-reduced-motion` 时换成静态 logo 加轻微明暗变化。起不来或 Hive 中途停了，停在出错画面上写明原因和日志位置，可「重试」「打开日志目录」「退出」。`SUPERHIVE_DESKTOP_SPLASH=comb` 换成「小六边形一格格拼出」的备选方案。preload 的本机 Hive 地址改为载入时同步问主进程（窗口比 Hive 先建出来），主进程只回答主窗口的顶层框架。
- **不弹系统对话框**（`src/page-prompts.ts`）：主进程要问人、要给答复时交给主窗口里的网页，用网页自己的弹窗，跟主题走。superhive:// 链接「要加入吗」用网页的确认弹窗 `confirmAction`（文案中英文各一份，按网页的界面语言挑）；菜单「检查新版本…」和状态栏「检查更新」同一套（右下角提示、更新弹窗，下载进度、「重启以更新」、有 Agent 在忙时等不等都在右下角卡片里）。网页还没画好（刚启动、刷新、换代重连）就排队，画好了再问；问到一半网页刷新了，新页面画好后再问一遍。只有网页里确实弹不出来时才退回系统对话框：没有主窗口、加载画面停在出错页上（或页面崩溃）、连的是老版本 Hive 的网页（不认这个接口；它点「重启以更新」时有 Agent 在忙也只能弹系统框问）。别人的服务器连不上时，在它的页面（嵌在主窗口右边的，或单独的窗口）里换成本地出错页（`src/remote-error.ts`，和启动页出错的样子一样、跟主窗口的主题，能「重试」「关闭」）。选文件的系统窗口照旧。主进程里新加要问人的地方用 `pagePrompts.ask`，不要直接 `dialog.showMessageBox`（`page-prompts.test.ts` 会拦）。
- **别人的房间放在主窗口右边**（`src/remote-embed.ts`）：点侧栏里别人服务器上的房间，左侧栏不变，右边的对话和右侧栏换成那个房间。每个服务器一个 `WebContentsView` 挂在主窗口上，本机页面在右边留一块（`apps/web/src/remote-room-frame.tsx`）并把位置报给主进程，view 照着摆，窗口改大小、左侧栏拖宽收起、界面缩放都跟着变；点回本机房间只藏不销毁，再切过去不用重新载入。原生 view 永远盖在网页上面，所以本机的弹窗、菜单、抽屉盖到这块上时先把它藏起来（露出空的底色），关了再显示；悬停提示和右下角的提醒不算，被盖住的那一点看不到。对方页面的地址带 `?superhive-embed=mac|overlay|native`，那边藏起自己的房间列表，顶栏的「收起左侧栏」改成收本机的（经控制台那条通道报给主进程，只认有焦点、正显示着的那一页），左右给窗口按钮让多少、深浅色由主进程注入；对方是老版本网页时不认这个参数，右边会多出它自己的房间列表，其它照常能用。⌘K 这类快捷键由有焦点的那一边处理。右键「在新窗口打开」照旧开单独的窗口（一个服务器只开一页，主窗口里嵌着的先收掉）；老版本网页（不报位置）连的桌面端也照旧开窗口。退出时先收掉嵌着的页面和单独开的窗口、关主窗口时先收掉嵌着的页面（实测留着它们到真正退出那一刻，主进程在 will-quit 之后卡住不退，单独的窗口也一样）。
- **终端**：主进程里用 node-pty，网页里用 xterm 6（fit、web-links）。顶栏「终端」按钮或菜单「文件 → 新建终端」（Ctrl+\`）打开，默认在当前房间的工作区目录，没有工作区就在主目录；macOS / Linux 是用户的登录 shell，Windows 是 PowerShell。多标签；可以停在底部（拖高度）、右侧（拖宽度）或最大化铺满对话区，面板标题栏按钮、菜单「视图」、⌘⇧M / ⌥⌘P 切换，位置和尺寸记在 localStorage；对话区放不下右侧（对话至少留 360px）时按底部显示。收起面板不结束进程，关标签才结束；页面刷新时进程留在主进程（每个终端留最近 512K 字符输出），新页面 60 秒内 `list` + `attach` 接回并回放，没接回的才结束；窗口关闭时全部结束。

## 安全

对照 [Electron 安全清单](https://www.electronjs.org/docs/latest/tutorial/security)：

- 所有渲染进程开 `sandbox`、`contextIsolation`，关 `nodeIntegration`、`webviewTag`；
- preload 只经 `contextBridge` 暴露 `window.superhiveDesktop`（终端的创建、读写、调整大小、结束；标题栏外观同步，只收 `#rrggbb` 颜色（含可选的遮罩色）和 28–80 的高度；输入框「添加附件」的系统选文件窗口 `files.pick`），并且只在页面来源是本机 Hive 回环地址、且是顶层框架时才暴露；
- **选附件**（`src/file-picker.ts`）：网页只给房间 ID，对话框起始目录由主进程自己向本机 Hive 查（本机凭证 + `GET /api/local/rooms/:roomId/workspace`），必须是存在的目录，否则用用户主目录；起始目录只用来打开对话框，不读、不列。只读回用户在对话框里选中的文件，按上传上限读（单个 20 MB、10 个、合计 50 MB），超限的只回名字和大小；对话框关上时页面已经跳走就什么都不交；同一页面同时只开一个对话框；
- 每个 IPC 都在主进程再校验一次 `senderFrame`：必须是我们窗口的顶层框架、来源等于本机 Hive 地址，iframe、别的窗口、跳走后的页面一律拒绝；每个终端只归创建它的页面，别的页面读写不了；
- 不允许跳到别的站点，外部链接交给系统浏览器；同源新窗口不带 preload；禁止 webview；权限请求只放行剪贴板、通知、全屏，并且只给本机 Hive；
- Fuses：关 `RunAsNode`、`EnableNodeOptionsEnvironmentVariable`、`EnableNodeCliInspectArguments`，开 asar 完整性校验和 `OnlyLoadAppFromAsar`，开 Cookie 加密；
- **macOS 不碰钥匙串**（`src/keychain.ts`）：主进程在 app ready 之前加 Chromium 的 `use-mock-keychain`，cookie 用固定密钥加密，不去钥匙串读「SuperHive Safe Storage」。ad-hoc 签名的 cdhash 每个版本都不一样，不加的话每次升级打开都会弹框要登录密码。桌面端没有靠它保护的数据：网页登录凭据（本机房主、别人服务器的访客）都在 localStorage，Server 不发 cookie，也没用 `safeStorage`；以后要存机密得先有 Developer ID 签名、再去掉这个开关（`keychain.test.ts` 会拦住开关还在时用 `safeStorage`）。Windows 的 cookie 加密走 DPAPI，不弹框、照旧；
- **别人的服务器只汇报房间**（`src/remote-rooms.ts`）：别人服务器的页面（嵌在主窗口里的 `WebContentsView` 和单独的窗口一样）不给 preload、单独的存储分区，对方的页面拿不到任何本机能力；本机页面也拿不到对方页面的内容，只知道右边那块摆在哪。本机侧栏要列那边的房间时，页面用 `console.debug` 打一行带固定前缀的 JSON（房间名、有没有未读、有没有人 @ 你、等你处理的条数、最近一条消息的时间、点通知要打开哪个房间），主进程只认自己开的远程页面的主框架、debug 级别、总长不超限、每个字段都过校验的行，房间名只当纯文本显示；对方页面没开着、或开着但这次载入后还没汇报过（登录页、老版本网页）时侧栏显示上次记下的数并标明时间。点系统通知要打开房间也走这条通道，但对方页面不可信：每个服务器 5 秒内只受理一次打开请求、30 秒内最多把窗口提到前面（主窗口右边换成它）一次，而且那一次要么是本应用 3 秒内刚被人激活（点了 Dock、点了通知把应用叫到前面），要么是这个房间有一条还没用过的通知报备，两者都用一次就作废；否则只在后台切房间：不抢焦点，主窗口右边也不换成它。伪造报备、循环请求，最多半分钟抢到一次焦点。主进程不用对方分区的会话去查对方接口；
- **终端能力不经过网络**：只走 Electron IPC。局域网、远程或浏览器里打开的网页没有 preload，`window.superhiveDesktop` 不存在，网页也不会出现终端入口、不会加载 xterm。

## 本地开发

在仓库根目录先 `pnpm install`，然后：

```bash
pnpm --filter @superhive/desktop dev     # 组装 .stage/app 并启动
pnpm --filter @superhive/desktop test    # 单元测试（IPC 校验、终端会话、端口发现、窗口位置、标题栏）
pnpm --filter @superhive/desktop test:smoke   # 冒烟：真的启动应用、开终端执行命令、接入一个本机 Agent；所有面板和弹窗不压窗口按钮、Esc 和关闭按钮都能关、登录页不出滚动条
```

- `scripts/stage.mjs` 把应用组装到 `.stage/app`：主进程和 preload（esbuild 打包）、随包的 superhive（`packages/superhive` 的 dist、web、skills，和 npm 包同一份），以及用 npm 单独装的运行时依赖。网页或 Server 改了要带 `--rebuild` 重新构建 superhive 包。
- 运行时依赖不用仓库的 pnpm node_modules：仓库里的 better-sqlite3 12.x 在 Electron 45 的 V8 上编译不过，桌面端这一份换成走 N-API、自带预编译包的 13.2（见 `package.json` 的 `superhiveDesktop.dependencyOverrides`），改编译也不会影响 server 测试。node-pty 1.1 同样是 N-API 预编译包；Linux 上没有预编译包，stage 时按 Electron 编一次。
- 开发时不想碰自己的 `~/.superhive`，可以设 `SUPERHIVE_DESKTOP_DATA_DIR=/tmp/xxx` 和 `SUPERHIVE_DESKTOP_PORT=18787`。设了数据目录时 Electron 的用户目录也放到它下面，和正在用的桌面端互不影响（单实例锁、窗口位置分开），开发版、冒烟测试可以和安装版同时开。

## 打包

```bash
pnpm --filter @superhive/desktop make      # 重新构建并打出安装包
pnpm --filter @superhive/desktop package   # 只打 .app / 目录，不做安装包
```

产物在 `apps/desktop/out/`（已 gitignore）：macOS 是 `out/make/dmg/arm64/SuperHive-<版本>-arm64.dmg` 和 `out/make/zip/darwin/arm64/SuperHive-darwin-arm64-<版本>.zip`。Mac 上打包后 `forge.config.cjs` 的 `postPackage` 会把整个 `.app` 重新 ad-hoc 签名并校验（fuses 只重签了主程序，签名不完整的包在应用内更新后打不开）。Windows（Squirrel 安装包、zip）和 Linux（deb、rpm、zip）的 maker 已经配好，需要在对应系统上打。

打包时 `scripts/prune-natives.cjs`（Forge 的 `afterCopy` 钩子）把 node-pty、better-sqlite3 里非目标平台的预编译、`.pdb` 调试符号和 C++ 源码删掉，Windows 安装包因此从 191MB 降到 168MB。

Windows 上打包（Windows 11 x64 实测过）：

- 在 Windows 本机打，`node scripts\forge.mjs make --arch x64 --targets @electron-forge/maker-squirrel`（只要 zip 就换成 `maker-zip`）。
- 连不上 GitHub 时设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 下载 Electron。
- Defender 正在扫刚解压的 Electron 时，packager 给临时目录改名会报 `EPERM`（也可能是 `EBUSY` / `EACCES`）。`scripts/forge.mjs` 在 Windows 上给 Forge 进程预加载 `scripts/rename-retry.cjs`，遇到这几种错误退避重试 7 次、合计不到 13 秒，日志里是 `[rename-retry]` 开头的几行（0.5.99 测试包实测重试 4 次、约 3 秒就过了）；别的错误照常报。重试完还失败，说明一直有程序占着：稍后重打，或请机器主人把构建目录和 `%TEMP%\electron-packager` 加进 Defender 排除项。
- Squirrel 最后用 rcedit 给 `Setup.exe` 写版本信息时可能报 `Unable to commit changes`，Forge 会把这当失败；这时 `out/make/squirrel.windows/x64/Setup.exe` 已经生成、可以正常安装，只是没有版本信息、也没改名成 `SuperHive-<版本>-win-x64-Setup.exe`（正常完成时 Forge 直接产出这个名字，和 Release 上的一致，不用手动改名）。
- 安装包装到 `%LOCALAPPDATA%\SuperHive`，安装时建开始菜单和桌面快捷方式，卸载时删掉，并撤掉正式包启动时登记的 `superhive://` 链接（主进程处理 `--squirrel-*` 事件，见 `src/squirrel.ts`）；Electron 自己的数据在 `%APPDATA%\SuperHive`，Hive 数据仍是 `%USERPROFILE%\.superhive`。

打包版的冒烟测试（fuses 开着，用 Chromium 远程调试端口连上窗口）：

```bash
SUPERHIVE_DESKTOP_APP=out/SuperHive-darwin-arm64/SuperHive.app/Contents/MacOS/SuperHive pnpm --filter @superhive/desktop exec playwright test test/packaged.smoke.ts
```

Mac 上再跑一遍 `test/keychain.smoke.ts`（同样设 `SUPERHIVE_DESKTOP_APP`）：确认 cookie 是用假钥匙串的固定密钥加密的（没碰系统钥匙串），并模拟旧版写下的 cookie，换版后同一数据目录不用重新登录、localStorage 原样。

为什么用 Electron Forge：这是 Electron 官方维护和推荐的工具链，fuses、原生模块重编、各平台 maker 和发布器都是官方插件。pnpm 仓库的问题用「先组装到 `.stage/app`、在那里跑 Forge」解决。

应用图标的源文件是 `build/icon.svg`，改了之后运行 `pnpm --filter @superhive/desktop icons`（需要 macOS）重新生成 png / icns / ico。

## 发版：要上传的文件

每次发版在各自平台打包后运行 `pnpm --filter @superhive/desktop release-assets`：把要上传的文件收到 `out/release/<版本>/`，打印 sha256 和 `gh release upload` 命令（只打印，不上传）。缺了应用内更新要用的文件会报错退出。

- Mac：`SuperHive-<版本>-arm64.dmg`（安装）和 `SuperHive-darwin-arm64-<版本>.zip`（应用内更新）；
- Windows：`SuperHive-<版本>-win-x64-Setup.exe`（安装）、`RELEASES` 和 `SuperHive-<版本>-full.nupkg`（应用内更新）。

推送 `v*` 标签时，`Desktop release assets` GitHub Actions 工作流会在 Windows runner 上构建并保存上述 Windows 文件为 artifact；下载并核对校验和后，再上传到同版本 GitHub Release。本机下载大文件不便时，可手动运行此工作流并填写 `source_run_id`，让 CI 把该 run 的同版本 Windows artifact 上传到已经创建的 Release（不重新构建、不覆盖同名文件）；留空则只构建。macOS 文件仍按上面的本机打包流程生成。

没传更新包时那个平台只能手动下载安装包。客户端只认正式版（不是 draft、prerelease）里的这些文件名，Mac 的 zip 靠 GitHub 给的 sha256 校验。

## 发版前要验证的：应用内更新

应用内更新跑的是用户**已经装好那一版**的代码，坏了的话，装了那一版的人就没法在应用里更新，只能手动下载安装包。所以改过更新流程（`update-*.ts`、`win-update.ts`、`mac-update.ts`）之后，**第一个带这些改动的版本发出去之前**要真机走一遍下面几项。没做完不发版，做完在发版记录里写一句结果。

怎么在发版前就测「旧版 → 新版」：客户端只查 GitHub 上最新的正式版，所以把**新代码**临时打成一个**比 GitHub 最新正式版低**的版本号（比如最新是 0.6.0，就把 `apps/desktop/package.json` 的 `version` 改成 `0.5.99` 再打包，打完改回来、不提交），装上以后在应用里更新到 GitHub 上那一版。前提是那一版传了应用内更新要用的文件。

1. **Windows 真的在应用里更新一次**：要在没装 SuperHive 的 Windows 上做（装着别的版本时先卸载；Squirrel 的启动壳总是打开版本号最高的 `app-x.y.z`，装着更高版本时测不出来）。卸载、安装都要先问过那台机器的主人。用 0.5.99 的 Setup.exe 装好后，点「下载并更新」→「重启以更新」，要看到：
   - 下载有进度、能取消，取消后能重新下载；
   - 卡片走到「正在安装」，再到「重启以更新」；重启后版本号是 GitHub 上那一版，`%LOCALAPPDATA%\SuperHive` 下多了对应的 `app-x.y.z`，开始菜单和桌面快捷方式都还能打开；
   - `%APPDATA%\SuperHive\updates\install.log` 里写的是「已从本地目录装好」，**不是**「改用系统自带的下载方式」。如果是后者，说明本地目录这条路没走通、只是兜底救了回来，先查清原因再发版；
   - 兜底也试一次：卸载后再装一次 0.5.99，等它查到新版本，再把底栏「网络代理」改成手动、填一个连不上的地址（比如 `http://127.0.0.1:9`），然后点「下载并更新」。检查也走这个代理，所以要先查到再改。卡片要写「改用系统自带的下载方式（只认系统代理）」，最后要装好，`install.log` 里要写明为什么退回。
2. **Mac 打包版真的下载一次**：0.5.99 的 `.app` 放在可写的目录里（比如 `~/Applications`，不要直接从「下载」或 dmg 里开），从终端带 `SUPERHIVE_DESKTOP_DATA_DIR`、`SUPERHIVE_DESKTOP_PORT` 启动，和正在用的 SuperHive 隔开。从 GitHub 真的下一次 zip，走到「重启以更新」并点它，之后这个 `.app` 的版本号（`Contents/Info.plist` 的 `CFBundleShortVersionString`）是新版本。下载中试一次「取消」再重新下载；底栏「网络代理」设成手动代理时也要能下下来，失败时卡片要写明用的是哪个代理。

   **点「重启以更新」之前要用 `launchctl setenv` 设好那两个变量**：新版本是换好 `.app` 后用 `open` 拉起的，由系统启动，不继承终端里的环境变量。正在用的 SuperHive 开着时，新版本会把窗口让给它；没开时，新版本会用真实的 `~/.superhive`、连 8787 上的 Hive（没有就自己起一个），测试就跑到正在用的数据上了。`launchctl setenv` 之后从 Dock、Finder、`open` 打开的应用都会带上这两个值，所以新版本一起来就撤掉：

   ```bash
   APP="$HOME/Applications/SuperHive-0599-test/SuperHive.app"
   export SUPERHIVE_DESKTOP_DATA_DIR="$HOME/Applications/SuperHive-0599-test/data" SUPERHIVE_DESKTOP_PORT=18799
   "$APP/Contents/MacOS/SuperHive" &    # 用测试的数据目录和端口启动 0.5.99

   # 下载完、点「重启以更新」之前
   launchctl setenv SUPERHIVE_DESKTOP_DATA_DIR "$SUPERHIVE_DESKTOP_DATA_DIR"
   launchctl setenv SUPERHIVE_DESKTOP_PORT "$SUPERHIVE_DESKTOP_PORT"

   # 点「重启以更新」，新窗口出来后核对新进程带着这两个值，然后马上撤掉
   ps -Eww -o command= -p "$(pgrep -nf "$APP/Contents/MacOS/SuperHive\$")" | tr ' ' '\n' | grep '^SUPERHIVE_DESKTOP_'
   launchctl unsetenv SUPERHIVE_DESKTOP_DATA_DIR
   launchctl unsetenv SUPERHIVE_DESKTOP_PORT
   launchctl getenv SUPERHIVE_DESKTOP_DATA_DIR    # 没有输出才算撤干净
   ```

   `ps` 那行要打出两行测试值；没有输出说明新版本没带上，马上退出它，别让它接着用真实数据。

3. **断线、卡住时接着下**（Windows、Mac 各做一次，可以和上面两项合在一起）：底栏「网络代理」设成手动，指向一个自己能控制的代理，例如 Mac 上的 7890，或者 Windows 借 Mac 代理时的 `ssh -R` 隧道。下到 20%～50% 时让代理出问题，分两种：
   - **卡住**：`kill -STOP <代理或 ssh 的 pid>`，暂停 40 秒左右再 `kill -CONT`。几秒内卡片的速度要降到 0 KB/s、写「网络卡住了，正在重试…」，进度条停在原处。约 30 秒后 `install.log` 里要有一行「下载卡住了（no data for 30s）…第 1 次重试（用 Range 接着下）」。恢复以后进度要从停下的地方往上走，不能回到 0；
   - **断开**：直接结束代理或隧道，十来秒后再开起来。`install.log` 里要有「下载断了…用 Range 接着下」，后面同上。

   两种都要最后装好：Windows 的 `install.log` 写「已从本地目录装好」，Mac 走到「重启以更新」。只按记下的 pid 用 `kill <pid>` 结束，不要用 pkill。代理一直不恢复时，重试会用完（断开约半分钟，卡住要三四分钟，每次重连都要等 30 秒没数据才算断），之后 Windows 退回「改用系统自带的下载方式」，这是预期的。

只读部分（Squirrel 认不认本地目录、sha1 格式、Electron 的 `setFeedURL` 接不接本地路径）2026-12-01 已在 Windows 真机上验过，记录在 [docs/research/desktop-auto-update.md](../../docs/research/desktop-auto-update.md)「真机只读验证」。

## 发布前要准备的（这次没做）

| 事项                  | 要准备什么                                                                                   | 配置位置                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| macOS 签名和公证      | Apple Developer 账号（年费）、Developer ID Application 证书、App 专用密码或 API Key、Team ID | `forge.config.cjs` 的 `packagerConfig.osxSign` / `osxNotarize`           |
| Windows 签名          | 代码签名证书（OV/EV），或 Azure Trusted Signing 账号                                         | `packagerConfig.windowsSign`、`maker-squirrel` 的签名参数                |
| 发布到 GitHub Release | 有发版权限的 GitHub token；在 CI 上按平台打包                                                | `forge.config.cjs` 的 `publishers`（`@electron-forge/publisher-github`） |

## 自带的 Node

桌面端自带一份官方 Node LTS（含 npm、npx），**只给本机 Agent 跑和安装 npm 装的 CLI 用**：不加进系统 PATH，不改用户的环境变量，也不影响内置终端。

- **为什么不用 Electron 当 Node**：那要打开 RunAsNode fuse，任何程序都能借 `SuperHive.exe` 跑任意脚本（安全软件很在意这种行为）；Electron 里也没有 npm，「帮用户装 CLI」做不了。
- **打包**：`scripts/stage.mjs` 调 `scripts/node-runtime.mjs` 下载固定版本的官方压缩包，放进 `.stage/node`，Forge 用 `extraResource` 带进安装包（Mac 在 `SuperHive.app/Contents/Resources/node`，Windows 在 `resources\node`）。每个平台压缩包的 SHA-256 写死在 `node-runtime.mjs` 里，下载后要和它、也要和当场从 nodejs.org 拉的 `SHASUMS256.txt` 都对得上，否则中止打包。头文件、文档、corepack 不带。压缩包缓存在 `apps/desktop/.cache/node`（CI 用 actions/cache 缓存）。
  - 升级 Node：改 `NODE_RUNTIME.version`，把新版 `SHASUMS256.txt` 里对应几行抄进 `sha256`。
  - 离线开发可以设 `SUPERHIVE_SKIP_BUNDLED_NODE=1` 跳过下载；这时 `forge package/make` 会拒绝打包（`prePackage` 钩子），免得发出一个不带 Node 的包。
- **怎么交给 Agent**：主进程起 Server 时设三个环境变量（`src/bundled-node.ts`），Server 再传给每个本机 Agent：
  - `SUPERHIVE_BUNDLED_NODE`：node 本体的绝对路径；
  - `SUPERHIVE_AGENT_CLIS_DIR`：`<userData>/agent-clis`，用自带 npm 装 CLI 时的全局前缀；
  - `PATH`：把 `agent-clis` 的命令目录和自带 Node 的目录**追加到末尾**。用户自己装的 node、CLI 排在前面照样优先；没装的时候，Mac / Linux 上 `#!/usr/bin/env node` 的 CLI 也能找到 node。
- **Windows 上跑 npm 的 `.cmd` 启动器**：CLI 和 Server 两份解析器（`windows-command.ts`）按这个顺序找 node：启动器旁边的 `node.exe`（nvm 的目录就是这样）→ 启动器在 `agent-clis` 里（SuperHive 用自带 npm 装的）就用自带的 node → `PATH` 里真正的 `node.exe`（用户自己装的 Node 优先：官方安装包把 node.exe 放在 Program Files，npm 全局命令却在 `%APPDATA%\npm`，启动器旁边没有 node.exe）→ 自带的 node → 报错。自带的 node 不见了（安装不完整）时提示重装桌面端；「请安装 Node.js 并重新打开桌面端」这句只在开发版、纯 npm 版（没有自带 Node）里出现。原生 `.exe` 照旧直接运行。
- **一键安装 CLI**（Agent 设置里的 CLI 列表，`apps/server/src/agent-clis.ts`）：
  - Mac / Linux：系统里有 npm 就照旧用用户自己的；没有时用自带的 npm，加 `--prefix <userData>/agent-clis` 装进 SuperHive 自己的目录，不需要管理员权限。Claude Code、OpenCode、Grok Build、Qoder CLI（国际版、国内版）、Kimi Code 仍先跑官方安装脚本，失败才退回 npm；DeepSeek Harness、Qwen Code、CodeBuddy Code 只在 npm 上；Kiro CLI 不在 npm 上，只跑官方脚本（Windows 上要手动装）。
  - Windows：用自带的 `node.exe` 直接跑 `npm-cli.js`，装进 `%APPDATA%\SuperHive\agent-clis`。omp（要 bun）、agy（不在 npm 上）仍要手动装。
- **一键升级 CLI（Windows）**：和 Mac 一样锚定到 PATH 里排第一的那一处，认不准就不执行。命令交给 `cmd.exe /d /s /c` 跑，路径一律是盘符或 UNC 开头的绝对路径、加引号，含 `" % ! ^` 或换行的不拼。
  - 装在 `agent-clis` 里的：自带 npm 加 `--prefix` 再装一次；
  - 官方安装器装的 Claude Code（`%USERPROFILE%\.local\bin\claude.exe`）、agy（`%LOCALAPPDATA%\agy\bin\agy.exe`）、grok（`%USERPROFILE%\.grok\bin\grok.exe`）：`<绝对路径> update`；omp 不管怎么装的都用它自己的 `update`（它的 npm 包由 bun 跑）；
  - npm 全局（系统 Node 的 `%APPDATA%\npm`、nvm-windows、fnm）：垫片目录就是前缀，确认垫片指向 `<前缀>\node_modules\<包名>` 后，用前缀里的 `node.exe`（没有就用 PATH 里的）跑 npm-cli.js、`--prefix <前缀>` 写回原处。不用 CLI 自带的 update：它们一般调 PATH 里的 npm、不带前缀，装到 npm 默认的前缀。前缀不一样时就装到别处，命令行用的还是旧版（实测 rd 的 Windows：claude 在 `%APPDATA%\npm`，`npm prefix -g` 却是 nvm 目录）；
  - pnpm、bun：垫片同目录的 `pnpm.exe`/`pnpm.cmd`、`bun.exe`；Volta：`Volta\bin` 里的垫片配 `volta.exe`（同目录或 PATH 里的）；
  - 认不出来源、找不到对应的包管理器：只给一条能直接贴进终端的命令（命令名不带路径，cmd 和 PowerShell 都能跑）；
  - npm 报 `EBUSY` / `EPERM … rename` 时说明是文件被占用（有 Agent 或终端正开着这个 CLI），让人先停掉再试。
- **npm 垫片指定用 bun 跑的**（omp 的 `omp.cmd` 里写着 `SET "_prog=bun"`）：两份解析器都改用垫片旁边或 PATH 里的 `bun.exe` 跑，以前一律用 node 跑，omp 起不来、检测成「装了但跑不起来」。

## 已知限制

- 未签名的 macOS 应用第一次打开会被 Gatekeeper 拦下，要到「系统设置 → 隐私与安全性」底部点「仍要打开」（macOS 15 起右键「打开」已经不能放行），或者 `xattr -dr com.apple.quarantine /Applications/SuperHive.app`。
- 每个本机 Agent 是一个不带窗口的 Electron 主进程，比直接用 Node 多占几十 MB 内存。
- 用户不用自己装 Node.js：安装包里自带一份官方 Node（见下面「自带的 Node」）。Electron 的 RunAsNode 保持禁用，不把桌面端开放成执行任意外部脚本的 Node 运行时。
- Windows 上 Electron 遇到「像网址的参数后面还跟着 `--` 开关」会直接退出（防协议处理器注入），所以 Server 拉起 CLI 时字符串选项一律写成 `--key=value`（`apps/server/src/local-agents.ts` 的 `cliOption`）。
- 命令行模式（`--superhive-cli`）下除了常驻的 `join`，命令做完主动退出（Electron 的消息循环不会自己停）；Chromium 缓存按 Agent 分目录放在 `<userData>/cli/` 下，不和桌面端、别的 Agent 抢。
- Windows 安装包未签名，从网上下载后打开时 SmartScreen 一般会提示「已保护你的电脑」，需要点「更多信息 → 仍要运行」。
- Linux 只配好了 maker，没有实际打包和运行过。
