# 来源与许可

## 运行依赖
- 官方指引：[DeepSeek Harness Web 快速开始](https://deepseek-harness.github.io/deepseek-harness/guide/quickstart)、[第一个插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/)、[打包与安装插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish)。
- 对照源码：[deepseek-ai/deepseek-harness @ a27af8b](https://github.com/deepseek-ai/deepseek-harness/tree/a27af8b2726eccfcbdbffc1c79b5100248bb81bc)。这是核对架构时的源码快照；插件的初始测试宿主为固定发布版 `@deepseek-ai/dsh@0.4.0-rc.1` 及其运行时，不声称 npm 包逐字等同于该提交。
- 官方 DSH 采用 MIT；本插件不重新分发官方运行时；保留官方来源的 [官方许可证](licenses/deepseek-harness-MIT.txt) 与[上游第三方通知](licenses/deepseek-harness-THIRD_PARTY_NOTICES.md)。官方宿主保留自身及依赖的许可。本项目不是 DeepSeek 官方插件。

## 产品参考（未引入代码）
- [cloader/dsh-taskboard @ 994b1d9](https://github.com/cloader/dsh-taskboard/tree/994b1d9ded5c53c9cfea7fcee2679370d0ca7e5a)：参考工作区隔离、关联会话、验收清单、提交验收和版本冲突保护；本版另外核对其 [原生面板交互](https://github.com/cloader/dsh-taskboard/blob/994b1d9ded5c53c9cfea7fcee2679370d0ca7e5a/src/client/official-panel.tsx) 使用官方 DSH sidebar.panellist/main 槽位，自行实现同类主工作区导航。仓库的 [MITNC-1.0 条款](https://github.com/cloader/dsh-taskboard/blob/994b1d9ded5c53c9cfea7fcee2679370d0ca7e5a/LICENSE) **不是**普通 MIT。本项目未复制该项目实现、素材或样式，也不安装该插件。
- [Alma Board 设计说明 @ 848e56a](https://github.com/yetone/alma/blob/848e56a778db674511ba21becc330d961e0902a3/docs/board.md)：参考“任务卡 ↔ 会话”和正常结束后待人验收的工作流。未引入 Alma 包或实现，未移植自动派单器。

看板数据模型、交互界面、集成代码与测试在本项目内独立实现。


## v1.0.2 Desktop 兼容修复的官方依据
- [Desktop HTTP 转发](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/desktop/src/web-document.ts)：桌面页面通过受信任应用协议转发，Host 请求的 Origin、Sec-Fetch-Site 等头由官方壳处理。
- [Desktop 启动器](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/desktop-host/src/index.ts)：Desktop 使用专属 profile，并安装私有凭据验证。
- [官方 Desktop 认证](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/host/authentication-desktop/src/index.ts) 与 [ConnectionAuthentication](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/client/connection/src/authentication.ts)：校验私有桌面凭据并返回已验证的 Peer。插件不读取宿主密钥、不修改 DSH 官方代码，仅在缺失 Origin 的桌面转发路径重新调用官方验证服务，必须返回同一已认证 owner Peer。


## v1.0.3 派发与状态依据

验证所依据的官方运行时是发布的 `@deepseek-ai/dsh@0.4.0-rc.1` 同版依赖：
- `@deepseek-ai/dsh-api-session-controller`：真实会话创建、固定会话 ID、请求去重身份、prompt、resumeQueue。插件不复制这套队列，也不直接发 HTTP 给模型服务。
- `@deepseek-ai/dsh-llm`：实际模型目录、能力及思考等级解析，调用前核验有效路线。
- `@deepseek-ai/dsh-agent`：会话模型选择、inbox claimed/discarded、paused/resumed 原生事件；不修改全局默认模型。
- `@deepseek-ai/dsh-session` 及 `@deepseek-ai/dsh-session-query`：官方可靠日志与请求头、用户输入、助手响应、turn/end 结束原因。被动核验不激活会话。
- 产品参考仍使用 cloader/dsh-taskboard 与 Alma 公开工作流的“任务派发 / 待人验收 / 复用会话返工”概念；全部实现自行编写，不引入其代码。


## v1.0.4 精简实际发送文本

依据用户确认的交互「实际 Prompt = 标题 + 任务描述 + 执行 Prompt」自主实现独立字段及纯文本合成。未引入参考仓库代码。官方模型调用、请求编号和会话状态机制保持 v1.0.3。


## v1.0.5 详情、交接与取消

- 详情设计参考用户提供的交互截图：独立宽幅阅读区、人工介入、状态操作与交接记录；未复制相关参考项目源代码。
- 官方固定 `@deepseek-ai/dsh-api-session-controller@0.4.0-rc.1`：`cancel({sessionId})` 仅限当前已证明唯一归属于任务的运行轮次（保留其他待处理输入），`updateQueue({sessionId,itemId,action:{kind:'remove'}})` 仅删除精确官方队列 ID。调用前检查真实日志、属于工作区、非归档和当前附着 Agent，不主动唤醒冷会话。
- 同版 `dsh-session` / `dsh-agent` 官方事件：`agent/inbox/spliced`、`user/message`、`turn/start`、`assistant/message`（仅原生 append 且可见 text 区块）、`turn/end` 与真实取消证据；`dsh-session-query` 只读日志补验。保留真实任务状态，仅记录对应完成轮次的真实最后回复，不调用额外模型。


## v1.0.6 聊天式交接与意见返工

依据用户明确的交互要求实现。旧人工介入字段及旧评论继续读取，界面暂停独立写入。
真实助手交接与人类意见按时间展示。新增意见通过带版本约束的原子 SQLite 事务与同一会话内
新的官方执行 UUID 关联，官方 `sessionController.prompt` 的文本只使用该次冻结意见原文；
已提交请求的证据和去重机制延续 v1.0.5。未引入任何参考项目代码。


## v1.0.7 紧凑任务卡

依据用户确认的卡片交互要求，仅调整原有 Board 客户端渲染与点击/键盘/拖放体验。
不变更 SQLite、宿主会话接口、业务状态或实际模型 Prompt。


## v1.0.8 卡片单行与空占位等高

仅根据用户最新布局要求修改卡片首行与空列占位样式，不涉及后端、数据结构或模型调用。


## v1.0.9 详情只读状态与安全 Markdown

详情移除状态流转操作，以卡面与拖动作为一般迁移入口；反馈聊天的显式返工请求保持原实现。
Markdown 采用本地固定 [markdown-it 15.2.2](https://registry.npmjs.org/markdown-it/-/markdown-it-15.2.2.tgz) 官方 MIT UMD 浏览器包（vendor 文件 SHA-256 `73b83f8f259b662902312ef03f3d4c3aa2426646e140f86eed764e04239d7c26`），经过独立严格允许列表的 token→DOM 渲染器；不使用
`innerHTML` 将模型内容注入页面，不加载外链图片，不执行原文 HTML。参见 `licenses/` 中
渲染依赖的许可与第三方通知（`markdown-it-MIT.txt`、`markdown-it-BUNDLED-NOTICES.txt`）；后者依官方源映射核对浏览器包内的确切依赖版本。


## v1.0.10 只保留标题与执行 Prompt

根据用户要求移除任务描述交互并从新请求合成规则排除历史描述。
保留原存储字段和已登记执行快照；不迁移、不删除、不主动回填或重发。正常新请求由标题与
非空执行 Prompt 组成，明确返工/返工重试继续只发送原用户意见。


v1.0.10 同时将用户人工验收与反馈返工入口收拢到详情交接区；看板拖动仍只引导到
相应明确确认，不直接绕过人工验收或必填反馈。没有新的任务状态或服务权限。

## v1.0.17 历史实现（v1.0.18 已停用会话删除）

核对实际固定 npm `@deepseek-ai/dsh-workspace@0.4.0-rc.1` 的公开服务
`WorkspaceRegistry.deleteSession(sessionId)`、`workspace/session-activity` 事件，以及相同版本
`dsh-session-persistence` 的 `list/stat/capabilities` 与 `dsh-session-query.readSession`。
官方删除会停止持有者、预留存储写锁，并级联子代理/侧边会话；并不原子检查空闲状态，也不保证崩溃恢复。
插件仅在明确 owner 选中删除会话、确认实际独占身份且无活动/队列/派生会话后调用官方接口，
不操作任何会话文件、不归档、不自动停止活跃任务；通过独立 SQLite CAS 预约、版本和绑定守卫保持看板自身一致性。

固定版 `dsh-api-session-controller/src/agent.ts` 的普通会话 create/resume 返回值仅保留 Agent，
不暴露其所有者持有的 `AgentHandle.dispose()`；`dsh-agent/src/archive-admission.ts` 的官方
`workspace/session-stop` 监听仅取消正在运行的普通 Agent，不释放闲置 holder。插件不越权拆卸
其他所有者的 scope、写句柄或文件，热会话拒绝删除并引导完整退出重启后显式重试。

## v1.0.18 仅删除任务

按用户确定的新范围移除会话删除选择与执行逻辑。当前删除路由仅执行本地 owner 版本约束的
SQLite 任务删除事务，不调用 DSH 会话删除、归档、取消或持久化服务；旧客户端显式要求删除会话的请求拒绝。
兼容 schema v2，保留旧会话删除历史。显式删除此前结果未明的旧任务时增量记录旧意图已放弃，
不重试会话操作，不修改或重建 DSH 会话。

## v1.0.19 原生问题持续等待与迟答归属

固定官方 RC1 @deepseek-ai/dsh-user-questions：agent/paused 与 agent/resumed 使用配对 pauseId；
userQuestions 官方投影包含 active/settled，timed ask_user_question 以 tool/result 的
pending:true、原 callId 表示本轮已释放但问题仍待答；迟答的原生 userQuestions/answer
形成 source.kind:user-question-reply、callId 与独立消息 ID，由原会话继续处理。
@deepseek-ai/dsh-tool-ask-user 官方说明 shipped presets 默认 legacy 阻塞，timed 是 opt-in；
插件不改该模式。@deepseek-ai/dsh-api-session-controller 官方 state 与 projections、
dsh-session-query 被动事件读取用于真实核验，PTC 事件 tool/ptc-dispatch 由 rootCallId 证明归属。
官方 turn/end 没有普通自然语言提问的特殊结束原因；按用户选定规则仍走正常人工验收。
独立测试仅使用隔离真实 Host 中的确定性合成模型和测试专用 preset，不使用真实模型或用户配置。


## v1.0.20 DSH 0.4.0-rc.2 兼容

- 官方 [rc.2 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.2)、[rc.1 至 rc.2 源码差异](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.4.0-rc.1...dsh-v0.4.0-rc.2)，以及固定源提交 [29eacede0b60be1d4943f53ab40854d55a207ffd](https://github.com/deepseek-ai/deepseek-harness/tree/29eacede0b60be1d4943f53ab40854d55a207ffd)。
- 依据官方 [app-boot 插件兼容检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/boot/app-boot/src/plugin-compatibility.ts)，在包的 engines.dsh、可选 dsh-tools peer 与插件启动保护中明确限定 rc.1、rc.2 两个版本；不豁免版本检查、不声明其他版本。
- 同版官方运行时、真实会话与认证包各自独立验证。原有看板交互、数据 schema、会话路由、派发文本与原生问答追踪不变。

## v1.0.21 现存会话 Token 用量

官方固定 rc.1/rc.2 源码与 npm 宿主核对：
- [官方互斥 TokenUsage 字段含义](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/llm/llm/src/types.ts)；[官方 tokenUsage 累计投影](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/llm/token-meter/src/usage-projection.ts)；[官方单轮准确性与分项](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/llm/token-meter/src/turn-usage.ts)。供应商总量可能包含未细分缓存；输出含推理。未直接聚合原生 per-session 投影或导入未发布的客户端模块。独立实现数字折叠；未引入外部统计插件。
- [Session fork](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/core/session/src/fork.ts) 明确继承源日志前缀；使用官方 `inheritedEventCount` 排除此段。仅统计归属该保留会话本身的实际消耗。
- [官方 sessionData 状态注册、只读打开](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/core/session-data/src/data.ts) 与 [持久化 snapshot/revision 合同](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/core/session-persistence/src/index.ts)；当前挂载 persistence.list/stat + sessions.list 合并唯一身份，使用官方只读 data.open 的数值投影，继承切点与 revision 对照，不直接扫描其他文件、不激活 Agent。会话库数字缓存不保留或传输正文，不能提供完整账号账单。
- 基于官方 `assistant/message`、`assistant/attempt` 与 retry 生命周期、独立 `compaction/summary` 已记录用量事件，承认无有效报告或未记录的附带请求不可确知。

## v1.0.22 以唯一原生会话为任务归属

核对[官方 rc.2 源码标签](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2)与 rc.1/rc.2 已安装 npm 包的 @deepseek-ai/dsh-api-session-controller 原生 state / queue / pendingInput / cursor、agent-loop/Session durable events、user-question projection。早期误报经真实宿主复现：@deepseek-ai/dsh-repeat-tool-reminder 与 PTC 图片附带上下文经 next-step 入队领取，旧插件误判非看板请求。按用户后续明确要求，一张卡只绑定一个真实主会话，卡片状态跟踪该会话的真实整体执行，不以同一请求的排他性为条件。请求 UUID 仍用于派发幂等；原会话独立只读同步不因此发送任何模型请求。共享历史保守基线、不串卡；仅证据充分的旧误报恢复。原生实际等待、真实结束和可见交接基于官方日志，不按自然语言猜测。


## v1.0.24 全局详细统计与热力图

- 参考用户指定的 [dsh-context](https://github.com/bowenliang123/dsh-context/tree/491eb0f8fcfedf1e504bfd32c27aa66450f17677)（参考 HEAD v0.101.3，Apache-2.0）。借鉴其统计分类、图表布局、按真实用量锚定的估算思想和可辨别的事件类别；附 licenses/dsh-context-APACHE-2.0.txt。本插件独立实现只读、按需数字投影，未加载或依赖该第三方插件，未复制其代码/UI资产，未引入提示词注入、工具包装、余额/价格查询或其它网络能力。
- 官方 DSH 0.4.0-rc.1/rc.2 sessionData/持久化 revision 与逐会话统计提供可信事件记录；不直接把官方 sessionStats.toolMs 的并行总和当独占份额，不把启发式当前上下文占用当累计 Token 计费。参考 [官方 rc.2 session-stats](https://github.com/deepseek-ai/deepseek-harness/tree/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/session/session-stats) 和 [LLM streaming / TokenUsage](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/docs/subsystems/llm-streaming.md)。
- 新增 analytics-fold.mjs / analytics-view.mjs 及详细只读 API；真实总量和每日热力图继续源自已有 usage-fold.mjs，避免 fork 继承重复。详细投影只在统计面板打开后请求，不修改既有原生任务或实际 Prompt。
