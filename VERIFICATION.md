# v1.0.5 宽幅任务详情、介入备注、交接及真实取消验证

## 变更范围

开发前从 GitHub 读取固定提交 `84991538b6ad962738c3ea05b8394f4a14eec77b`，核对
v1.0.4 先前交付 26/26 个源文件完全相同。本版增加整卡可点的宽幅独立只读详情、
独立编辑入口、真实状态和人工介入标记、备注与评论、合法转移、官方真实最后回复
交接及严格归属核验的取消执行。不变更 v1.0.4 纯 Prompt 发送逻辑、既有模型选择及安全防重机制。

## 主要结果

独立 Linux x64 云端研发目录，Node.js 24.24.0，官方 npm 版 DSH 0.4.0-rc.1，
Chromium，全部使用新建的测试 DSH_HOME、profile、工作区、浏览器与临时配置。
未连接或改变用户实际 Windows DSH。没有向外部模型服务发请求、没有真实模型 API key。
集成测试中的模型是注册到官方 DSH LLM adapter 的纯本地合成 provider；
关闭内置远程模型 adapter 和会话标题模型调用。不是只模拟 UI 提交成功。

### Node 自动化：43/43

- 旧 v1 SQLite 数据兼容、多工作区隔离、任务历史、校验、验收清单、CAS 和双 SQLite 写入者并发防重。
- 可选执行 Prompt 字段，标题/非空描述/非空 Prompt 以一个空行连接；空白内容省略、有意空格及换行保留、有验收清单也不发送、明确重试与返工不添加任何模板。新字段拒绝非法类型、长度和控制字符，活动执行不可变更。
- 模拟已存在的 v1.0.3 SQLite 活动执行与未派发卡片；加载数据库不修改旧行、历史或 schema；已有请求 ID 与冻结旧 Prompt 保留，显式同 ID 恢复仍保留旧快照，旧未派发卡片使用纯拼接新规则。
- 模型选择、已解析实际路线、同会话并发排除、任务执行快照、同 ID 的写入提前登记和恢复、显式重试的新 ID、已派发会话锁定。
- 真实事件形状的匹配逻辑：指定请求、执行轮次、实际模型头及 assistant 响应证明；无关轮次、取消、错误、阻塞、输出上限或缺少模型请求证据均不能进入待验收。
- 代理只记录关联任务的验收说明，不能抢先推进或替人验收；执行失败不能手动跳过执行核验进入待验收。
- 客户端官方模型目录归一化，桥接来源、协议和字段检查，忽略非看板 iframe 提交；避免复制密钥/内部 provider 诊断。
- 保留原 Web/桌面认证、跨站拒绝、全工作区和写入权限回归。

- 新增介入模式/备注和评论独立于真实执行，当前活动任务仍维持原状态和冻结 Prompt；旧 v1.0.4 SQLite 原有行、历史和 schema 不被加载改写。真实回复交接按已完成的执行追加、保持原文本，截取显式标注，返工新执行不丢失上一轮。
- 官方取消校验：同源/owner/项目/版本、仅当前唯一任务轮次，拒绝已结束/无有效会话/混入另一条人工消息（甚至在其 user/message 尚未写入前已领取的消息），精确队列 ID，官方成功应答不能直接置为取消，真实 abort 或 discard 才更新状态。
- 最后真实回复只读取正确轮次的官方 append 可见 text，过滤隐藏推理、工具参数、compaction replacement 和其它会话轮次；未生成总结，不要求模型额外响应。旧已完成任务仅按需被动读回证据。

### 真实官方 Desktop Auth + HTTP 回归：3/3

使用官方同版 `@deepseek-ai/dsh-host-authentication-desktop` 原样认证 provider、
真实官方 ConnectionAuthentication 和 HTTP 服务；依据官方 Electron 转发源码在临时服务
模拟审核源并移除 Origin/Sec-Fetch-Site 再注入临时 Desktop 专属凭据。合法请求可创建、
编辑与删除，其中包括执行 Prompt 的原样新建、更新；拒绝伪造/重复/错 Peer 凭据、错误 Origin、缺写入标记与跨站请求；
普通 Web 不因 Desktop cookie 而绕过 Origin 校验。旧 v1.0.1 403 回归准确复现。
这不是 Windows Electron 实机测试。

### 独立 Chromium 界面：通过

两个项目总览、新建/修改模型与思考等级（含默认）、创建不执行、点击/拖动/状态保存
三条明确派发路径、状态只读轮询、失败重试/待核验恢复、任务详情保护、人工验收、重开、
项目不可用及版本冲突、窄屏布局。新增独立执行 Prompt 多行及尾空格保存、旧卡片默认空值、
状态锁定和版本冲突保护验证。按截图删除英雄区（BOARD 标记、大标题及总体统计）、
底部左说明；新建任务和刷新同一筛选行且新建位于刷新左侧，四列顶部不超过 140px，
360px 窄窗全部控件可见无溢出。13 次写入与 5 次模拟派发，无真实模型请求。新增整卡点击/键盘、快捷按钮和拖动不冒泡、
独立详情和编辑、人工备注/评论、等待时实时同步保留未保存文本、真实回复节选、取消确认、
窄屏布局不会溢出；人工解除不能隐藏真实引擎等待，也不能改变执行状态。

### 官方 DSH + 真实任务看板 + 本地合成模型集成：通过（退出码 0）

通过实际 DSH CLI 安装 1.0.5 TGZ、按正式 Web UI 原生侧栏打开面板：
- 模型目录返回本地测试 provider 的实际模型和两个思考等级，选择非默认等级。
- 创建卡片没有任何模型调用；伪造非看板 iframe 桥接信号被忽略；明确点击工作时创建、绑定真实会话和一次官方模型请求，真实配置与卡片一致，实际正常结束进入待验收。
- 实际官方会话 `user/message` 中的请求 UUID 与本地 provider 收到的用户文本分别核验；
  启动期间和完整重启后均逐条核对七条实际会话用户消息，每个执行 UUID 唯一；
  单个文本块完全等于三个非空字段的空行拼接，包含标题+描述无 Prompt、标题+Prompt 无描述、
  标题独有、完整三项、仅空白可选项与有意义空格、多行文字；不含内部编号、标签、清单或
  自动返工提示。已编辑的返工与重试以新消息内容运行。
- 重复提交过期任务版本返回 409；不会重复发模型请求。
- 将待办拖至进行中、在详情中将状态保存为进行中，各触发一次真实请求；原生看板不会因此关闭。
- 已有真实会话复用，不另建重复会话；每次任务的指定思考强度被实际 provider 收到。
- 注入本地 provider 的可控失败，卡片留在进行中并显示失败；显式换模型重试产生新 ID，使用同个真实会话及新配置。
- 真实官方 ask_user_question 工具触发等待用户状态，卡片不进入待验收。真实等待中手动解除人工标记仍如实显示等待。确认「取消执行」调用正式会话取消接口，官方持久化日志记录 `turn/end` 的 `aborted:user`，卡片取消/进行中而不虚假待验收；已结束卡片的取消请求返回 409。
- 真实原生详情全卡打开、只读和编辑分离；待办记录人工介入和评论始终零模型调用；每次正常执行的交接真实回复与独立官方日志对应且不包含专门注入的隐藏推理哨兵。返工前后保留两次对应真实回复。
- 人工验收需明确确认，批准后进入完成；退回进行中不自动再次派发，明确启动返工后产生新请求且复用原会话。
- 官方宿主重启后恢复已完成与待验收的卡片、原会话和执行编号、评论、介入备注与历史官方交接，无重复模型请求；七条官方用户消息和实际回复独立复核。

## 复验

正式运行只需要兼容 DSH。开发测试需要独立 Node 24.22.3+、官方 DSH 0.4.0-rc.1，
pnpm，以及 Python Playwright、zstandard 和 Chromium。将 `DSH_TEST_CLI` 指向独立
官方安装中的 `@deepseek-ai/dsh/lib/bin.js`，将 `CHROMIUM_PATH` 指向测试浏览器。
不要使用真实业务 profile。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.5.tgz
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
