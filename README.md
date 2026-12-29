# DSH 任务看板插件 · v1.0.2

`dsh-taskboard-studio` 是一个标准 DeepSeek Harness bundle。保留 DSH 自带聊天、模型、工作区和设置；在已有界面的左侧栏新增中文任务看板，点击后使用 DSH 原生中间主工作区，不再弹出独立窗口、弹层或浏览器标签页。默认汇总显示全部工作区的任务。不需要再安装另一套 Harness。

## 从 GitHub 安装与更新（推荐）

本项目的 GitHub 源码已包含插件运行时 JavaScript，不需要另行构建或下载产物。兼容范围仍是 DSH **0.4.0-rc.1**。

- 直接安装：DSH「插件管理 → 添加插件」中填写 `github:95384/dsh-taskboard#main`（也可以用发布者提供的精确提交 SHA 替换 `main`），安装并启用。已经安装旧版时，先在插件管理卸载同名旧插件，再添加新提交并重启。卸载不会删除看板数据和 DSH 会话。
- 若想以后只拉取 Git 代码、不重复安装插件，可首次在 Windows 本地 `git clone https://github.com/95384/dsh-taskboard.git "D:\DSH-Plugins\dsh-taskboard"`，将该 checkout 的绝对路径作为 DSH 插件安装源进行链接。以后关闭 DSH，再执行 `git -C "D:\DSH-Plugins\dsh-taskboard" pull --ff-only`，重启 DSH 即加载新代码。这是官方支持的本地链接模式。
- 官方 DSH 对未加入插件索引的任意 Git 源没有通用自动更新按钮；远程直接安装应显式选择新提交，或者使用上述本地链接。

## Windows 安装（也可使用本地 TGZ）

1. 检查 DSH「关于」或 CLI `dsh --version`。本版插件明确锁定 **DSH 0.4.0-rc.1**（CLI 要求 Node.js 24.22.3+ 的 24.x 或 >=26.13.1；桌面版自带运行时），其他版本请先适配，不要强行豁免版本检查。
2. 先解压本次下载的 ZIP 至新目录，例如 `D:\DSH-Plugins\Taskboard`。其中 `dsh-taskboard-studio-1.0.2.tgz` 是真实安装包，**不必再解压 TGZ**，安装包要保留在固定位置。
3. 打开 DSH 中「设置 → 插件管理」→ 添加插件，在输入框粘贴 **TGZ 文件的完整本机路径**（例如 `D:\DSH-Plugins\Taskboard\dsh-taskboard-studio-1.0.2.tgz`），执行安装并启用。若没有立即显示，完全退出并重新开启 DSH。安装操作需你主动发起。
4. 展开 DSH 左侧栏，在原生全局导航列表中找「任务看板」（图标与其它 DSH 面板一样，可由 DSH 自己管理显示）。若 DSH 还没有工作区，先用 DSH 本身的功能添加/选择一个文件夹。

本插件提供预构建 JavaScript，不要求 npm/pnpm 安装脚本授权，不包含 install/prepare、自动下载私有执行文件或联网业务。**DSH 插件代码在宿主权限下运行，不受 Agent 沙箱约束**，应只安装你信任的源码。这里不使用版本豁免或额外授权。

### CLI 用户

如果你用普通 CLI 启动 `dsh web`，在 PowerShell（将路径换成你的实际下载位置）：

```powershell
dsh --version
dsh plugin --profile web add "D:\DSH-Plugins\Taskboard\dsh-taskboard-studio-1.0.2.tgz"
dsh --profile web --dump-config
dsh web
```

CLI 插件管理需要当前环境有 pnpm（DSH 桌面程序的图形界面自带其使用的包管理器）。如果使用独立命名 profile，请把上述 `web` 换成你当前使用的 profile。Desktop 客户端使用本身的「插件管理」，不要用普通 npm CLI 操作保留的 `desktop` profile。

## 从 v1.0.0 / v1.0.1 升级

包名仍是 `dsh-taskboard-studio`，继续使用用户原有 profile。新版本仍读取原先的 `board.sqlite`，数据库 schema 保持 v1，不用导出、导入或重建任务。v1.0.2 修复 v1.0.1 在官方 DSH Desktop 中新建/编辑任务时误报「写入仅允许来自本实例的页面」的问题；不改变看板界面、工作区归属或数据。

- 推荐桌面用户先备份当前 profile 中的 `taskboard-studio-data` 文件夹（停止 DSH 后复制最稳妥）。在插件管理界面卸载旧版（这一步保留看板数据），然后添加新 TGZ 并启用。若已有本地安装升级入口，也可选择新 TGZ；不要强制忽略兼容性检查。
- CLI 用户在同一个 profile 停止服务后，执行 `dsh plugin --profile web add "D:\DSH-Plugins\Taskboard\dsh-taskboard-studio-1.0.2.tgz"`，然后重启 `dsh web`。这会更新同名软件包而非安装另一个看板。不要执行 profile reset。
- 需要回退时，卸载新版本并用原 v1.0.0 TGZ 安装回同一 profile；不要删除数据目录。全局界面变化不会修改旧数据结构。

## 功能

- 原生中间工作区：点击侧栏「任务看板」显示面板，侧栏仍可用；点击「返回会话」回到打开看板前的会话，不会清空原 DSH 输入框。点击卡片里的打开/起草属于主动跳转到那张卡对应的会话。
- 四列：待办、进行中、待验收、已完成；可拖动卡片，也可用按钮或详情变更状态。
- 默认四列同时呈现全部工作区的任务，保留统一搜索、优先级、任务描述、验收清单、历史与版本冲突保护。卡片标明所属项目；不再要求先切换某个项目才能浏览看板。创建时若多个项目可选则需明确选择归属，编辑已有卡片保持其项目不变。已经从 DSH 移除的工作区的旧卡片保留在总览内并标记只读。
- 卡片只能关联其真实所属工作区的已有会话；点「在 DSH 起草任务」可新建真实 DSH 会话并关联，或回到原会话起草返工，保留已有草稿。不自动发送消息，不擅自调用模型。
- 一张进行中卡片与某会话唯一关联时，该会话正常结束自动转入待验收；失败、取消、阻塞或多卡关联不会自动通过。模型可以使用 `studio_my_cards` 读取自己关联的卡、`studio_submit_review` 提交说明。没有给模型直接完成卡的工具。完成需人工核对并保存勾选后的清单，再确认；可返工与重新打开。
- 关闭/重启后看板数据保留，删除卡片不会删除 DSH 会话。不自动把既有会话全部导入看板，也不做自动并发派单。

## 数据、权限与卸载

插件只在当前 profile 的 `taskboard-studio-data/board.sqlite` 保存卡片数据。普通 Web 默认目录是 `%USERPROFILE%\.dsh\profiles\web\taskboard-studio-data\`，自定义 `DSH_HOME` 或桌面托管 profile 的实际路径以 DSH 的 profile 位置为准。同一 profile 的人类所有者可汇总查看各工作区卡片；写入、会话关联和代理工具仍由每张卡实际的工作区归属隔离，不能跨项目修改。不同 profile 仍独立存储。启动插件**不会创建工作区/聊天、复制密钥或改写模型设置**。

本版面向一台电脑上的本机 DSH。看板接口复用 DSH 已认证所有者，限制本机回环地址（127.0.0.1、其他 127/8 或 ::1、localhost）和同源写入。v1.0.2 仅对官方 Desktop 已检查来源、剥离 Origin 并携带专属认证凭据的转发请求做兼容，并再次通过官方认证注册表确认同一 owner；普通 Web 的 Origin 校验不放宽，恶意来源、伪造凭据和缺少写入标记仍拒绝。不支持共享来宾或公网部署。插件不会主动访问其他平台。

- 暂停：插件管理界面关闭插件开关，然后根据 DSH 提示重启。数据不清除。
- 卸载：插件管理 → 找到 `dsh-taskboard-studio` → 卸载并按需重启。CLI 用户可停止原 Web 服务后运行：
  ```powershell
  dsh plugin --profile web remove dsh-taskboard-studio
  ```
  卸载只移除安装的插件/激活层，保留卡片数据库及已有 DSH 会话。再次安装同版，将读取原数据。
- 完全清除：先停止 DSH，备份后仅手动删除目标 profile 的 `taskboard-studio-data` 文件夹。不要删除整个 .dsh。
- 第一次试用前可备份 DSH 配置和实际项目；不要用真实业务工作区测试自动操作。如需继续使用旧看板插件，建议先关闭旧插件，避免入口重复；本插件 API 路径和包名为独立命名空间。

## 可选：独立验收，不会动现有 DSH

已安装兼容 DSH CLI 和 pnpm 时，可打开一个临时 PowerShell 窗口运行下面这组命令。只针对全新的临时目录，不复制用户密钥；完成后关闭此终端即恢复原环境变量。不要给既有 profile 执行重置。

```powershell
$lab = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-taskboard-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path "$lab\work","$lab\home","$lab\agents","$lab\user","$lab\appdata","$lab\localappdata","$lab\tmp","$lab\npm-cache","$lab\pnpm-home" | Out-Null
$env:DSH_HOME = "$lab\home"
$env:DSH_AGENTS_HOME = "$lab\agents"
$env:DSH_TELEMETRY_DISABLED = "1"
$env:HOME = "$lab\user"
$env:USERPROFILE = "$lab\user"
$env:APPDATA = "$lab\appdata"
$env:LOCALAPPDATA = "$lab\localappdata"
$env:TEMP = "$lab\tmp"
$env:TMP = "$lab\tmp"
$env:npm_config_cache = "$lab\npm-cache"
$env:PNPM_HOME = "$lab\pnpm-home"
# don't inject credentials into this test process
Remove-Item Env:\DEEPSEEK_API_KEY,Env:\OPENAI_API_KEY,Env:\ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
Set-Location "$lab\work"
dsh --profile board-acceptance --from-default-profile web --help
dsh plugin --profile board-acceptance add "D:\DSH-Plugins\Taskboard\dsh-taskboard-studio-1.0.2.tgz"
dsh --profile board-acceptance --host 127.0.0.1 --port 4317 --no-open
```

使用终端 DSH 打印的完整本机登录链接打开。添加刚创建的 `$lab\work` 文件夹作为工作区，试用看板、起草与关联（无需密钥，无需发送模型消息）。测试完 Ctrl+C 退出服务，`dsh plugin --profile board-acceptance remove dsh-taskboard-studio` 可卸载临时 profile 的插件，再关闭终端。临时目录可在确认不需要测试数据后删除；不要删除真实 profile。上述 CLI 兼容版本来自 DSH 官方文档。

## 源码

TGZ 包只包含运行文件、manifest、许可和说明。整个交付 ZIP 内另有完整可修改源码与验证脚本；可以在源码目录 `npm pack --ignore-scripts` 重新打包（需要 npm，但不需要构建 React 等大型依赖）。

阅读 `SOURCES.md` 了解来源。这个发布不是 DeepSeek 官方插件，也不包含 cloader/dsh-taskboard 的实现。
