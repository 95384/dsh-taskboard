# v1.0.8 卡片单行与空占位等高验证

开发基线为 GitHub `fc5060287018a1df5ee0d8fc6c2be94a376a4f90`（v1.0.7），
26 个源文件与上一交付完全一致。本版仅调整卡片首行及空列虚线占位样式；
保留原折叠/展开/查看详情、拖放和业务逻辑。后端、执行控制器、SQLite、官方客户端桥接不变。

## 测试环境及回归

独立 Linux x64 云端、Node.js 24.24.0、正式 DSH npm 0.4.0-rc.1、Chromium。
实际原生 UI 专项使用临时独立 profile、工作区、本地合成 LlmAdapter，无外部模型调用或真实密钥。

- Node 自动回归 **52/52**：既有存储、任务状态、反馈返工、安全、取消、重启及防重测试全部通过。
- 正式 Desktop auth HTTP **3/3**：官方认证模块、真实 HTTP 服务、合法桌面转发与伪造/跨站拒绝全部通过。
- Chromium 真实布局通过（退出码 0）：以实际 bounding box 在 1200 / 820 / 760 / 360px 四种窗口宽度测量。任务标题左、项目名称右、同一垂直中线，展开指示末端，长标题和项目名称均实际省略并保留全称提示。普通空列虚线框及含新建入口的待办占位、普通和超长折叠卡片均**精确 42px 高**，无横向溢出。原有 13 次 HTTP 写入/5 次模拟执行及返工、键盘和拖放回归正常。
- 正式 DSH 原生 iframe 布局及原功能回归通过（退出码 0，最终 TGZ SHA1 79fc3297696ec4086cc28e4f168f24a405378126）：实际 iframe 面板 1080px / 760px 再测所有折叠卡与空列（含待办入口）精确 42px、标题和项目同一行居中、箭头末端与超长文本省略。紧凑卡片点击/键盘/拖放、刷新和筛选、
  显式查看详情、实际反馈返工、失败重试、等待取消、人工验收、重启和 10 条纯输入官方请求核对。
  未连接用户现有 DSH，也没有在 Windows Electron 壳实机执行。

## 复验

在独立环境安装兼容 DSH 0.4.0-rc.1、Node 24.22.3+、pnpm、Python Playwright、zstandard、
Chromium。按需将 `DSH_TEST_CLI` 指向独立正式 CLI `@deepseek-ai/dsh/lib/bin.js`，
`CHROMIUM_PATH` 指向测试浏览器。不要使用真实业务 profile。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.8.tgz
```

正式 Desktop HTTP：

```sh
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

历史 v1.0.2 的 `native-browser-smoke.py` 原入口保留；新版原生集成复用该文件的隔离 helpers。
生产 TGZ 不包含测试 fixture。
