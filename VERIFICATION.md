# v1.0.7 紧凑任务卡验证

## 范围

开发前读取 GitHub 固定提交 `a996be4da3f3192f7e556fafc47b2628c855e9ca`，
其 26 个源文件与 v1.0.6 上一交付完全一致。v1.0.7 仅改变卡片的呈现、展开、
详情打开入口及其交互测试。宿主、执行控制器、存储、官方客户端桥接和数据 schema 不变。

## 测试

环境：独立 Linux x64 云端，Node.js 24.24.0，官方 DSH npm 0.4.0-rc.1，
Chromium。测试仅使用新建的临时 DSH_HOME、profile、工作区、浏览器和本地
合成 LlmAdapter；未连接用户现有 DSH 或调用外部模型。

### Node 自动回归：52/52

原存储版本兼容、工作区、权限、模型选择、真实状态、反馈返工、CAS 防重、
取消归属和交接日志全部通过。运行逻辑未修改。

### 正式 Desktop 认证 HTTP 回归：3/3

同版正式 Desktop auth provider、ConnectionAuthentication 与真实 HTTP，
复验合法转发、跨站拒绝、伪造凭据、原 API 与返工入口安全边界。
Windows Electron 壳实机未测试。

### Chromium 卡片交互：通过（退出码 0）

- 默认仅显示项目名、标题与展开指示；展开后出现原任务信息、真实状态、合法操作
  和单独「查看详情」。标题与非交互区域可切换，键盘亦可操作。
- 展开/收起不执行任务、不打开详情、不修改数据库。仅明确点击「查看详情」
  才打开既有详情弹窗。
- 明确动作按钮不传递为展开事件；保持原本拖放行为。拖放工作流继续遵守
  v1.0.6 反馈必填及执行安全约束。
- 整个同一页面自动/手工刷新、状态变化和过滤隐藏/恢复仍保留任务原展开状态，
  卡片间展开状态互相独立，新页面默认折叠。
- 360px 窄窗与现有反馈聊天、真实状态、模型、取消和验收仍可使用。实际 13 次 HTTP 写入、5 次本地模拟派发，另含返工、动作按钮拖拽误触防护及原页面展开持久性检查。

### 官方 DSH + 原生看板 + 本地合成模型：通过（退出码 0）

实际安装 v1.0.7 TGZ（SHA1 ab9012ef9868d07a77dc9eb2cae66f6758ba1986），通过原生侧栏和真实 iframe 操作折叠、展开、查看详情、
键盘、更新和拖放。原有初始派发/真实模型配置、原样反馈返工与失败重试、
人工验收、真实等待及取消、历史聊天记录、重启后不重复派发全部回归；
独立核对 10 条正式 DSH 持久化 user/message，逐字匹配原任务输入或意见原文，每执行 UUID 恰好一条；完整宿主重启后卡片默认折叠、会话与聊天历史完整且零重复调用，未调用外部模型。

## 复验

开发测试需独立 Node 24.22.3+、官方 DSH 0.4.0-rc.1、pnpm、Python Playwright、
zstandard 和 Chromium。将 `DSH_TEST_CLI` 指向独立官方安装中的
`@deepseek-ai/dsh/lib/bin.js`，将 `CHROMIUM_PATH` 指向测试浏览器。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.7.tgz
```

正式 Desktop HTTP 认证专项（仅独立测试临时目录）：

```sh
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

`native-browser-smoke.py` 旧直接运行入口针对历史 v1.0.2；
新版使用其中官方 CLI、临时隔离 helpers。旧版 fixture 不进入生产 TGZ。

## 验证边界

未在 Windows Electron 壳或用户真实业务 DSH 实机执行；认证专项实际运行官方 HTTP
认证模块，浏览器专项运行实际官方 Web 原生 UI。模型交互仅使用纯本地测试 provider。
