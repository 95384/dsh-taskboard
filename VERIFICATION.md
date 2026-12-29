# v1.0.3 任务派发与人工验收验证

## 主要结果

独立 Linux x64 云端研发目录，Node.js 24.24.0，官方 npm 版 DSH 0.4.0-rc.1，
Chromium，全部使用新建的测试 DSH_HOME、profile、工作区、浏览器与临时配置。
未连接或改变用户实际 Windows DSH。没有向外部模型服务发请求、没有真实模型 API key。
集成测试中的模型是注册到官方 DSH LLM adapter 的纯本地合成 provider；
关闭内置远程模型 adapter 和会话标题模型调用。不是只模拟 UI 提交成功。

### Node 自动化：29/29

- 旧 v1 SQLite 数据兼容、多工作区隔离、任务历史、校验、验收清单、CAS 和双 SQLite 写入者并发防重。
- 模型选择、已解析实际路线、同会话并发排除、任务执行快照、同 ID 的写入提前登记和恢复、显式重试的新 ID、已派发会话锁定。
- 真实事件形状的匹配逻辑：指定请求、执行轮次、实际模型头及 assistant 响应证明；无关轮次、取消、错误、阻塞、输出上限或缺少模型请求证据均不能进入待验收。
- 代理只记录关联任务的验收说明，不能抢先推进或替人验收；执行失败不能手动跳过执行核验进入待验收。
- 客户端官方模型目录归一化，桥接来源、协议和字段检查，忽略非看板 iframe 提交；避免复制密钥/内部 provider 诊断。
- 保留原 Web/桌面认证、跨站拒绝、全工作区和写入权限回归。

### 真实官方 Desktop Auth + HTTP 回归：3/3

使用官方同版 `@deepseek-ai/dsh-host-authentication-desktop` 原样认证 provider、
真实官方 ConnectionAuthentication 和 HTTP 服务；依据官方 Electron 转发源码在临时服务
模拟审核源并移除 Origin/Sec-Fetch-Site 再注入临时 Desktop 专属凭据。合法请求可创建、
编辑与删除；拒绝伪造/重复/错 Peer 凭据、错误 Origin、缺写入标记与跨站请求；
普通 Web 不因 Desktop cookie 而绕过 Origin 校验。旧 v1.0.1 403 回归准确复现。
这不是 Windows Electron 实机测试。

### 独立 Chromium 界面：通过

两个项目总览、新建/修改模型与思考等级（含默认）、创建不执行、点击/拖动/状态保存
三条明确派发路径、状态只读轮询、失败重试/待核验恢复、任务详情保护、人工验收、重开、
项目不可用及版本冲突、窄屏布局。8 次写入与 5 次模拟派发，无真实模型请求。

### 官方 DSH + 真实任务看板 + 本地合成模型集成

通过实际 DSH CLI 安装 1.0.3 TGZ、按正式 Web UI 原生侧栏打开面板：
- 模型目录返回本地测试 provider 的实际模型和两个思考等级，选择非默认等级。
- 创建卡片没有任何模型调用；伪造非看板 iframe 桥接信号被忽略；明确点击工作时创建、绑定真实会话和一次官方模型请求，真实配置与卡片一致，实际正常结束进入待验收。
- 重复提交过期任务版本返回 409；不会重复发模型请求。
- 将待办拖至进行中、在详情中将状态保存为进行中，各触发一次真实请求；原生看板不会因此关闭。
- 已有真实会话复用，不另建重复会话；每次任务的指定思考强度被实际 provider 收到。
- 注入本地 provider 的可控失败，卡片留在进行中并显示失败；显式换模型重试产生新 ID，使用同个真实会话及新配置。
- 真实官方 ask_user_question 工具触发等待用户状态，卡片不进入待验收。
- 人工验收需明确确认，批准后进入完成；退回进行中不自动再次派发，明确启动返工后产生新请求且复用原会话。
- 官方宿主重启后恢复已完成与待验收的卡片、原会话和执行编号，无重复模型请求。

## 复验

正式运行只需要兼容 DSH。开发测试需要独立 Node 24.22.3+、官方 DSH 0.4.0-rc.1，
pnpm，以及 Python Playwright、zstandard 和 Chromium。将 `DSH_TEST_CLI` 指向独立
官方安装中的 `@deepseek-ai/dsh/lib/bin.js`，将 `CHROMIUM_PATH` 指向测试浏览器。
不要使用真实业务 profile。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.3.tgz
```

官方 Desktop HTTP 认证专项：

```sh
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

`native-browser-smoke.py` 原有直接运行入口只适用于历史 v1.0.2 及其升级试验；
新版集成脚本复用其官方 CLI、临时配置和浏览器隔离 helpers。旧版 fixture 属于测试，
不进入生产 TGZ。

## 仍需注意

- 用户的 Windows Desktop 实际 UI 未在 Windows 实机执行。测试为真实 Web 原生 UI 和真实 Desktop HTTP 认证组件，而非 Windows 壳。
- 真实网络模型提供商与费用不在本次测试范围。用户明确启动后，实际请求通过其 DSH 的已配置模型和权限进行。
- 在宿主意外终止或日志/模型请求证据有缺口时，不推断成功，也不自动重发；显示需要核验、允许用户查看原会话或显式恢复同一 ID。无法确认的中断仍可能需要用户人工处理。
