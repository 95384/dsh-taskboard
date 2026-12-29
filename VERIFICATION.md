# v1.0.2 DSH Desktop 写入兼容修复：验证结果

## 确定原因

用户在 Windows DSH Desktop v1.0.1 的全项目看板中新建任务，出现「写入仅允许来自本实例的页面」。Dsh Desktop 的正式界面使用应用专属协议，Electron 壳转发本机 HTTP 请求前审核来源并移除 Origin、Sec-Fetch-Site 等头，然后附上专属 Desktop 凭据。v1.0.1 把此处合法的 Origin 缺失误认为非法来源，因而拒绝写入；项目选择、标题、描述或 SQLite 均不是根因。

v1.0.2 保留本机回环地址、已经认证的 owner、写入专用自定义请求标记、JSON 类型、严格 Web 同源和工作区范围。显式错误或不透明 Origin、跨站或非同源 Fetch Metadata 不允许。只有官方 desktop profile 且 Origin 确实缺失时，才提取一个格式合法、无重复的当前请求 Desktop 凭据，单独交给官方 ConnectionAuthentication 重新验证，要求返回 HTTP 已认证的同一 owner Peer。不会读取 DSH 宿主的凭据文件、复制或输出凭据，不进行公共 CORS 放行。

数据库 schema 仍为 v1；任务、会话、全项目查看及原生主区页面代码保持不变。

## 本次实际验证

运行环境：Linux x64 独立云端工作目录，Node.js 24.24.0，官方 DSH 0.4.0-rc.1，Chromium 158。未连接用户真实 DSH 或 Windows 机器、未调用付费模型。

### 3/3 官方认证 + 真实本机 HTTP 集成

使用 npm 发布的官方 `@deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1` 原样认证 provider、真实官方 Cordis ConnectionAuthentication 与 WebServer 本机 HTTP，独立模拟官方 Electron 壳的源 Origin 检查、移除标头和注入专属凭据。只使用临时随机测试凭据，不使用用户的 Cookie、设置或真实模型密钥。

1. 原版 v1.0.1 在同一请求形态下确切复现 403 与用户看到的相同错误。
2. v1.0.2 合法 Desktop GET、POST 新建、PATCH 编辑、DELETE 删除通过。同一实现拒绝缺写入标记、无/伪造/重复 Desktop 凭据、不同 owner Peer、恶意或 opaque/null Origin、跨站或同站非同源标记、普通 Web 登录加伪 Desktop Cookie、普通 Web 登录加有效但不同 Peer 的 Desktop Cookie。
3. 普通 Web profile 即使携有形式合法/真实模拟验证的 Desktop 凭据，只要没有预期同源 Origin，仍应拒绝写入；已认证普通 Web 的精确同源请求正常。被拒绝的请求没有更改任务数据库。

官方 Windows Electron 桌面产品本身没有在 Windows 实机运行。此验证使用真实官方认证模块、真实认证 HTTP Host，以及依据固定官方 Desktop 转发源码实现的独立转发模拟，不能称 Windows 实机测试。

### 16/16 Node 自动化测试

全局工作区列表、旧版数据库、任务历史、版本并发、输入约束、工作区范围、验收与代理事件测试全通过；另有新版 Desktop 缺失 Origin 条件、再认证同一 Peer、错误标头、伪造凭据、非 owner 和错误内容类型专项回归。

### 真实官方 DSH Web 浏览器升级验收：通过（退出码 0）

- 独立官方 CLI 安装 v1.0.0 并创建两张任务及关联会话，使用实际同 profile 安装 v1.0.2 测试包；旧 SQLite 卡片数据不变。
- 新版原生主区打开，不弹窗/新标签；两个项目的任务同时显示，各新建/编辑及起草关联真实独立会话，精确跨项目导航和返回当前草稿。
- 真实官方 Web 负向安全测试：已认证请求缺写入标记或 Origin、opaque/null 或 foreign Origin、跨站 metadata、未认证访客均拒绝，原看板状态未变。
- 完全重启保留全部卡片关联与会话，重复起草不新建会话；卸载重启后原生入口、模块和 API 移除，四张任务仍在，原官方会话和 bundle/依赖关系保留。
- 官方测试会话日志验证实际模型请求头和 turn/start 为零。
- Chromium 独立前端 fixture 再次通过：9 次变更尝试、两项目总览、清单、验收、冲突、拖放、归档项目只读。无真实模型调用。

## 复验（仅开发测试，不是生产插件依赖）

Node 24.22.3+，官方 DSH 固定 0.4.0-rc.1。把环境变量 `DSH_TEST_CLI` 设置为独立官方 npm 安装中 `@deepseek-ai/dsh/lib/bin.js` 的绝对路径（不是 Windows cmd 包装器）。

```shell
node --test tests/store.test.mjs tests/host-policy.test.mjs
```

使用临时目录下载官方 Desktop 认证模块并仅解压测试需要的包（不安装进现用 DSH）：

```shell
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

上述 Desktop HTTP 测试默认从 `tests/fixtures/v1.0.1` 的本项目旧版源码复现原始错误，亦可使用 `DSH_TEST_OLD_HOST` 指定旧源码入口。

可选浏览器测试需要另行准备 Python Playwright、zstandard、Chromium；不属于插件生产依赖。Linux 测试命令（按需为 Chromium 可执行路径设置 DSH_TEST_CHROMIUM / CHROMIUM_PATH）：

```shell
python tests/frontend-ui-smoke.py
npm pack --ignore-scripts
python tests/native-browser-smoke.py /absolute/path/to/dsh-taskboard-studio-1.0.2.tgz tests/fixtures/v1.0.0-for-upgrade-test.tgz 1.0.2
```

升级测试的旧包只用于回归，不是正式安装件。这里未记录任何真实用户的 API key、Cookie、聊天或任务数据。Windows/Desktop UI 实机测试仍待使用者在正常界面确认。
