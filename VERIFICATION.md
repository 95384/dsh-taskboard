# v1.0.6 聊天式交接、反馈返工与防重验证

## 变更范围

开发前读取 GitHub 固定提交 `1b49085179b9e6afdfcb1bdd1537b121c6620095`，
确认与先前交付 v1.0.5 的 26 个源文件完全相同。本版暂停人工介入 UI 与独立评论写入，
保留已存在的所有历史记录；交接记录改为按时间顺序排列的人类意见和实际 DSH 回复气泡。
人类意见必须经明确发送才启动返工，原会话、实际执行证据、四列、模型和原 Prompt 规则仍保留。

## 测试环境

独立 Linux x64 云端目录、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
使用临时 DSH_HOME、profile、工作区和浏览器。未连接用户实际 DSH/Windows，未使用真实模型密钥。
集成中的模型为注册到官方 DSH LLM adapter 的纯本地合成 provider；关闭内置远程 adapter
及标题模型调用。真实 DSH 会话控制器、运行轮次、队列和持久化日志实际运行。

### Node 自动测试：52/52

- 保留 35 项存储测试，包括原 SQLite v1 数据结构、v1.0.5 老行无迁移重写、老评论/介入/交接保留。
- 精确非空反馈，包括换行、有意的首尾空格、长度校验；反馈和实际请求 UUID 绑定在同一个
  SQLite 原子事务。失败回滚整个写入，多写入者争用同一版本仅一方成功。
- 仅合法状态、可用原关联会话且无其他活跃卡片时允许返工；旧版历史已完成再转到待办的
  特殊卡片兼容原会话意见，不改变普通待办任务。先重开已验收卡片不调用模型。
- 通用状态变更无法让待验收跳过必填意见。直接 start 不能重发先前已成功任务的原始 Prompt。
  显式返工只发意见；失败或取消后明确 retry 使用新的 UUID 与原反馈 ID，不重新添加右侧气泡，
  不把已修改的标题、描述、原任务 Prompt 或清单混入。恢复未知状态仍使用旧请求 UUID/冻结文本。
- 接收回执丢失、旧版本、并发点击、被动同步/重启等不允许自动重复派发；失败也保留原始意见。
- 原官方真实模型选择、实际状态、人工验收、严格取消归属、真实日志交接与跨工作区/同源/owner
  安全边界继续通过。旧独立 comments/intervention 写入入口不会静默追加意见或调用模型。

### 真实官方 Desktop 认证 + 本机 HTTP：3/3

官方同版 `@deepseek-ai/dsh-host-authentication-desktop`、ConnectionAuthentication
和真实 HTTP 服务。依据官方 Desktop 转发源码，在隔离 HTTP fixture 中审核来源、移除 Origin
与 Sec-Fetch-Site、注入临时私有凭据。合法 Desktop 请求能创建及编辑实际执行 Prompt；
新返工 API 的合法请求可通过认证，但无原会话时返回 409，外部 Origin 返回 403、数据未改。
拒绝伪造/重复/错 Peer 凭据、错误 Origin、缺写入标记、跨站请求；
普通 Web 不因 Desktop cookie 绕过 Origin。历史 v1.0.1 403 再次准确复现。

### 独立 Chromium UI：通过

整卡可点独立只读详情与编辑分离；关闭人工介入区和标记，保留真正 DSH 等待与取消执行。
交接聊天安全渲染真实文本、按时间排序、系统执行记录独立折叠。底部发送非空修改意见：
状态流转、拖放、编辑下拉选择三个入口只引导填写意见，不先修改状态或派发；
未保存表单保留，网络提交失败或过期版本保留反馈草稿，服务端成功但回执丢失时根据
新记录核实成功，不重放。13 次写入（含 2 次模拟返工）、5 次原有模拟执行派发。
360px 窄窗不溢出。无真实模型调用。

### 官方 DSH + 真实原生看板 + 本地合成模型集成：通过（退出码 0）

实际安装 v1.0.6 TGZ（SHA1 1860f7e89eab4bdd60ad5dbd7bd656501529012b），通过正式 Web UI 原生侧栏打开看板：
- 新建任务不会派发；普通点击、拖动、详情状态开始均有效；模型及其指定思考等级真实生效，
  首次任务实际消息仍仅为标题/非空描述/非空执行 Prompt。
- 待验收任务拖入进行中、编辑选择进行中仅打开等待意见的详情，没有模型调用或状态更改。
  空意见、旧版本、仅状态变更、重复提交均被拒绝。
- 用户明确发送反馈时，在原真实会话实际产生独立新请求，文本逐字等于意见原文，
  不包括原标题、任务描述、其他 Prompt、清单、内部编号、标签或模板。
- 真实失败的返工保留唯一人类意见；明确重试使用新请求 UUID 和相同原反馈，复用原会话，
  不产生重复人工气泡；完成后回待验收。已验收任务重新打开不发送，之后必须反馈才返工。
- 真实助手最终可见回复取自该轮官方消息，独立核对原始 DSH 日志，不包含隐藏推理哨兵，
  保留前后历史交接。真正等待用户工具触发等待，隐藏人工介入 UI 后仍真实显示；
  正式确认取消产生 DSH user-aborted 终止事件并显示取消而非待验收，无关会话不取消。
- 完全重启保留已有任务、会话、真实回复、意见与关联请求 UUID，无重复派发；
  独立核对 10 条官方持久化 user/message，均逐字符合纯任务输入或意见原文，每个执行 UUID 仅有一条；回复气泡真实左右边缘几何及重启顺序通过。

## 复验

需要独立 Node 24.22.3+、官方 DSH 0.4.0-rc.1、pnpm、Python Playwright、zstandard 和 Chromium。
将 `DSH_TEST_CLI` 指向独立官方安装中的 `@deepseek-ai/dsh/lib/bin.js`，
`CHROMIUM_PATH` 指向测试浏览器。不要使用真实业务 profile。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.6.tgz
```

官方 Desktop HTTP 认证专项：

```sh
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

`native-browser-smoke.py` 旧直接运行入口用于历史 v1.0.2 升级测试；新版集成复用其中临时隔离 helpers。
旧版 fixture 属于测试，不进入生产 TGZ。

## 验证范围

未在用户 Windows Electron 壳实机运行；认证专项使用真实正式 Desktop HTTP 模块，而模型测试使用官方 Web 原生 UI。
实际网络模型或其费用未测试。用户明确提交后由实际 DSH 模型及工具权限执行。
官方日志无法证明是否完成时不推断成功，也不自动重发；请查看原会话或显式恢复同一执行。
