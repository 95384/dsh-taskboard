# v1.0.9 详情只读状态与安全 Markdown 验证

开发前读取 GitHub 固定提交 `95c9f03ebcb405863d2b7e584adc0fa36d0e71a0`（v1.0.8），
其 26 个源文件与上一交付完全一致。本版移除任务详情状态流转大区及其他直接执行、取消、
验收等入口，编辑表单不提交状态；这些明确操作在展开看板卡片及合法拖放中仍保留。
聊天中的人工修改意见发送仍为明确同会话返工入口。Agent 可见回复以本地、只读 Markdown 渲染，
消息/模型/数据和宿主执行规则不改。新增静态文件必须由原 owner/local/CSP 自托管。

## 测试环境

独立 Linux x64 云端、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
独立临时工作区、profile、浏览器、本地合成 LlmAdapter，不调用外部真实模型，不接触用户实际 DSH。

- **Node 52/52**：原 v1 SQLite 数据、工作区隔离、模型、请求UUID、状态、反馈、取消、
  交接、版本冲突和重复派发防护全部回归通过。
- **官方 Desktop auth+HTTP 3/3**：正式认证 provider、真实 HTTP，合法转发和跨站/伪造凭据拒绝均通过。
- **独立 Chromium 界面：通过（退出码 0）**：详情仅只读当前状态、任务内容、交接及折叠历史。
  状态流转区域、执行/取消/验收等按钮不存在；编辑器状态只读，即使 DOM 人工改值也不发送
  status 字段。展开卡片正常执行/重试、退回返工、取消确认、人工通过和重新打开，
  且官方正确取消状态不从请求回执伪造。聊天反馈与现有拖动/刷新/42px等高和窄窗回归正常。
  测试 14 次写入与 5 次模拟派发，无真实模型；检查实际 Markdown 详情截图，渲染标题/粗斜体/列表和右侧用户原文气泡，已无任务流转区。可按需设置 DSH_TEST_SCREENSHOT 捕获纯测试数据的详情截图。
- **Markdown 安全专项 Chromium：通过（退出码 0）**。使用官方固定本地 markdown-it 15.2.2 浏览器 UMD（源包 SHA512/构建 SHA256 核验，主 MIT 及五个精确打包依赖完整通知见 licenses/）和严格允许列表 DOM 构建；
  模型回复标题、内容段落、粗斜体、列表、代码块/行内代码、引用、表格和链接标签可实际显示。
  19 种本地或危险链接为无 href 的文字，不载入远程图片；无 script/img/SVG/iframe/事件属性执行，异常或超长输入回退保留原换行的纯文本，测试期外部请求为零；
  原文本保持不变，人工意见仍是纯文本。无 CDN，不通过解析器 HTML 注入 DOM。
- **真实官方 DSH native 原生 iframe：通过（退出码 0）**：实际安装最终 TGZ（SHA1 3d39d0f335719901f2eefcc9b439eda64706a27a） 进行版面、只读详情、卡面操作完整回归；
  实际本地模型返回 Markdown，逐字独立核对官方持久化助手原文及看板交接，确认结构化
  DOM、安全链接、无外链请求、无原生 HTML/脚本/图片注入，人类带 Markdown/HTML 字符的
  意见仍按纯文本并原样发送/存储。10 条原有真实请求 UUID 各恰好一条 user/message，
  包括首次派发、明确反馈返工、失败重试、真实等待取消及人工验收；完整重启数据保留，
  无重复调用。

## 复验

正式运行需要兼容 DSH。独立开发测试 Node 24.22.3+、官方 DSH 0.4.0-rc.1、pnpm、
Python Playwright、zstandard 和 Chromium。按需设置 `DSH_TEST_CLI` 指向独立正式 CLI
`@deepseek-ai/dsh/lib/bin.js`，`CHROMIUM_PATH` 为测试浏览器。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.9.tgz
```

正式 Desktop HTTP 专项：

```sh
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

旧 `native-browser-smoke.py` 直接入口针对历史 v1.0.2；新版原生测试复用其隔离 helper；
测试 fixture 不进入生产 TGZ。

## 验证边界

真实官方 Web UI 与正式 Desktop HTTP 认证模块实测，未运行用户 Windows Electron 壳。
实际测试模型是本地合成 adapter；用户的真实网络模型不在本次测试范围，用户主动执行时按
DSH 原本模型及工具权限运行。这里只确认 Agent 内容安全展示，不保证外部 HTTP(S) 页面本身可信；
不自动打开任何链接，不加载模型给出的远程图片，也不导航至本地文件或危险协议。
