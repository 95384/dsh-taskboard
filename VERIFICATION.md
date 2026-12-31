# v1.0.32 点击热力图日期查看当日完整统计

基线 GitHub main `2e7ebf24d2861f2c83a6f26e7aae4a4cc25ce8dd`（v1.0.31）。从已经交付的源 ZIP 恢复，并与该公开固定提交 66/66 个文件逐字核对。本版只在详细统计聚合、宿主可选日期参数、前端统计面板和对应测试/文档中增加日期选择；实际用量和详细事件的折叠定义、逐会话缓存格式、任务数据库/schema、会话派发/状态管理/交接内容、任务前端其它流程均沿用。

- 统计面板每次打开仍默认今日。热力图近一年不改，点击日期方块或在键盘浏览时用 Enter/Space 确认选中后，下方 Token 构成、耗时、项目使用量、技能加载、工具调用、命令执行六项同步切换到该日；选中轮廓与 `aria-pressed` 保留，同时在标题旁显示确切日期。悬停和方向键移动焦点本身只更新日期提示，不触发统计切换。「今日」「累计」仍可明确选择，累计不标记单个日期，关闭再打开默认今日。顶部今日 Token 用量和全年热图颜色不受选择影响。
- 既有本机认证统计接口可选 `GET /studio-taskboard-api/analytics?day=YYYY-MM-DD`，只允许真正的宿主本地滚动日历范围内日期；重复日期、无效日期、超范围/未来日期均拒绝。原默认接口及今日/累计格式不变，选日响应仅增加 `analytics.selectedDay` 的精确日期、实际用量桶或 null、详细六项和当日状态。真实已记录值与热力图使用同一判断；证明已扫描且无用量才是0，缺报是未知，有已记录数值但覆盖不全为部分。选中历史日期不能拿今日/累计或另一日数据冒充。单日所有统计复用原官方事件日桶、缓存和只读投影，不依赖会话创建日期。计量仍为原先的模型结算日期，技能/工具/命令按实际调用或成功事件日期、耗时按闭合步骤结束日期计入已核实活动耗时；跨午夜步骤不拆成两个虚构样本、不重复累计。所选日即使没有 Token，也不能推断所有调用/时间均为0，匹配的详细投影才能证明无记录；缺失/失配投影保守标部分，不把未知会话计成任意日活跃项目。
- 复用当前已折叠的逐会话数值日桶，按需额外聚合单个日期，不重新读取整套源会话日志，不逐日生成365份详细统计、不增加缓存 schema 或模型调用。保留原分析后台静默、现有并发/刷新/官方日历时区口径，快速点击合并请求、取消旧控制器、匹配日期身份/状态才显示。正在获取新选日时旧的六卡值立即清除，全年热力图保持；请求失败按原机制自动重试，未取得值不伪装0，旧日期迟返结果不得覆盖新日期。保留单外层统计滚动及四排行榜独立滚动、窄窗、键盘可用性和真实任务动作保护。

正式安装包 `dsh-taskboard-1.0.32.tgz` SHA256 `e74ca910da04b33c5613b689713c171ca96261b9df8a74150c76ca552221c421`，SHA1 `c62a336631b5183c592c4a8862d266295e70edfb`，234602字节，27个运行时文件逐字匹配源码。候选已冻结，真实宿主安装测试均使用这个包。

## 验收

Linux x64 / Node24.24.0 / Chromium158.0.8127.0；官方 DSH 0.4.0-rc.1 和 rc.2 及匹配官方 Desktop 鉴权模块。所有测试使用独立临时 profile、工作区、合成本地 provider。无真实用户电脑、数据、Windows Native Shell或真实外部模型调用。

- 两官方版本 Node 各203/203 PASS，EXIT0（新增9项）。新增覆盖合法本地日期/滚动年、闰日、DST、权限和重复/错误日期、历史日独立桶及当日热图精确一致、跨日和 fork 前缀去重、已记录部分、真正0与纯缺报、选日详细投影缺失与版本失配不误报无调用、重复快速选日不另外扫描日志及可选分析故障回退。
- 独立 Chromium `tests/frontend-analytics-day-smoke.py` 专项 EXIT0：实际面板脚本与可控响应 fixture 驱动六项不同历史日统计，点击、Enter/Space、hover/方向键不激活，旧日期/迟到/错误身份响应不能串用，三次快速点击合并、未知/零/部分、近一年日历、选中样式与确切日期、今日/累计及关闭重开默认今日，窄窗360px仍可浏览，零任务写入/模型请求。已有完整统计界面独立前端回归 EXIT0：五视口、原有热图着色、四排行独立滚动、无加载条、部分/不可用状态及顶部今日按钮/精确 Token 口径不变。

- 正式包真实原生 `tests/native-analytics-day-smoke.py`：rc.1、rc.2 各7 PASS，均 EXIT0。用官方宿主正常启动、登录和任务看板侧栏；测试隔离进程采用 Asia/Shanghai 时区与可控历史本地时钟产生真实持久化事件，并未修改任何会话日志或伪造 API 数据。实际同一原生会话复用跨三个本地日，在当地12月29日00:15附近（UTC上一日）执行真正的合成技能/工具/命令和原生模型结算，两个已报告调用各1116 Token、合计2232及1次缺报；12月30日纯缺报时 Token 未知但仍有真实时间证据；12月28日已核实无调用0 Token/空排行；12月31日今日两项目109 Token且不混历史排行。原始官方日志逐条独立核对本地日期、UTC日期、用量/缺报及技能/bash 调用结果，真实日期 API 的实际数值/状态逐日与热图相等，组成和总量一致、真实耗时/项目/技能/工具/printf 项正确。真实原生浏览器点击、Enter、Space、hover/箭头、选中与日期、今日/累计/关闭重开默认今日、顶部今日值不变；owner、marker、Origin、错误/重复/未来/超期日期均验证。每宿主恰7次本地合成provider调用仅用于生成测试记录，后续统计查询/点击0新增模型调用或任务写入；没有外联/真实用户 profile、没有历史日志编辑。旧长原生统计脚本仅将此前用于查色阶标签的点击改为悬停，其他原真实计量断言保留。

- 完整原有独立 Chromium 任务与统计前端业务回归 `tests/frontend-ui-smoke.py` EXIT0（37次受控写入、5次模拟派发、零真实模型），单外层详情滚动、四列与统计图布局、实时更新、真实会话/原生等待状态、旧任务操作、验收清单/反馈/返工/拖动及任务删除行为全部通过。

---

# v1.0.31 首次打开任务看板时不误显示空态

基线 GitHub main `b97c0fdd3d42a9692ac564608fd45b213eb348fc`（v1.0.30）。恢复的历史源码 ZIP 与该公开固定 commit 64/64 个文件逐字一致。本版66个源码文件；仅前端 `public/board.js`、版本、文档和两个启动专项测试变更。Host、client、数据库 schema v2、任务派发、提示词、会话状态、交接内容、资源权限、统计计算与样式逐字沿用。

- 实际根因：初始 `data.cards=[]` 只是未读取的前端默认值；原生 `board-models` 可能在首次 `/state` 完成前触发 `render()`。旧版把初始空数组无条件绘制为4个 `0` 及「暂未加载」空框，造成假空态闪烁，不代表真实任务丢失。
- 新版在收到任何宿主响应前先绘制中性的四列标题；首次有效任务快照到达前隐藏数字、待办创建空态入口和所有空状态框，不显示加载条。首次真实任务为空时才显示0与暂无任务，有真实任务则直接显示对应卡片。早到模型目录、搜索、异步错误和非法首次 unchanged 不能使默认空数组看似真实空板。
- 独立 `hasSnapshot` 仅在通过原有状态响应核验后置真；原 `loaded` 继续作为当下同步状态及写入防护，失败后已知最近任务/计数/空态不被伪造默认值替换，原来的同步失败提示、禁止修改和自动退避重连保持。真实刷新恢复后按实际快照更新；返回页面若保留 iframe 就保留真实快照，若重建 iframe 则回到中性初始状态，不读取跨 profile 持久化缓存。既不为显示启动任务，也不改任何请求状态或模型调用。

正式安装包 `dsh-taskboard-1.0.31.tgz` SHA256 `95021202b3222ef1951be537bc4cfe05d9c99d5f9e55307fbb594eef7f1eba8e`，SHA1 `e571a5399f0044d542b91778ac5ad801c96b2a32`，232596字节。27个实际运行时文件全部逐字匹配源码，两官方宿主使用同一冻结包。

## 验收

Linux x64 / Node24.24.0 / Chromium158.0.8127.0。官方 DSH 0.4.0-rc.1/rc.2 两个真实隔离宿主和匹配官方 Desktop auth 模块。无用户原有环境、真实模型调用或 Windows Native Shell。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| Node 全部（含匹配官方Desktop鉴权、原会话/状态/交接/统计） | 194/194 PASS，EXIT0 | 194/194 PASS，EXIT0 |
| 正式包实际 Native Sidebar 首次打开与空态专项 | 5 PASS，EXIT0 | 5 PASS，EXIT0 |

- `tests/native-initial-board-smoke.py`：真实官方登录与任务看板侧栏/返回会话/重新打开。浏览器拦截只延迟、释放或中断真正 owner state 响应，不捏造或修改任务数据。两宿主首次真实空列表延迟时仅四列标题可见、无0/空框、禁止创建；真实空列表返回后才显示0/空态。随后各创建唯一一张隔离测试任务，重新打开全新 iframe 并延迟真实有任务的响应，正确隐藏空计数直到真实任务和全部计数出现。后台请求失败保留该卡及计数、显示自动重连提示/禁写，恢复后原数据和状态一致；从实际原生面板返回会话再重新打开也不会显示假空态。首次请求失败时中性标题和真实错误共存，实际重连得到任务后清除错误。唯一测试卡创建之外，零任务写入、零 prompt、零 provider调用；两个实际正式 TGZ 测试均正常退出。
- `tests/frontend-initial-board-smoke.py` 独立 Chromium 对照实际未修改 v130 前端：明确复现早到 models 导致四个0与「暂未加载」框；同一受控迟响应下新版中性四列保持，返回四张实际模拟卡后直接显示真实计数。后台失败/重连、返回保留 iframe、重新创建 iframe、HTTP失败及非法首次 unchanged、恢复真实空板、真实空板之后再有任务全通过，零任务写入/模型请求/JS错误，EXIT0。该对照为可控前端数据 fixture，不冒称真实宿主任务；真实宿主另由上项测试证明。

- 原有完整独立 Chromium 前端业务回归 `tests/frontend-ui-smoke.py` EXIT0（37次受控写入、5次模拟派发，零真实模型），实际详情单滚动、统计布局、实时同步、会话状态、任务派发/拖放、反馈/验收/清单与删除行为全部保持。

---

# v1.0.30 完整可见交接、授权图片与呈现文件

基线 GitHub main `3af7d8dd9bfb437876e65cfa2aba3d6e48a0a24b`（v1.0.29）。恢复的正式历史源 ZIP 与该固定公开提交 59/59 个文件逐字一致。本版64个源码文件；新增独立只读投影、授权资源模块、相应13个单测、真实原生回归脚本；调整 Host 路由、客户端详情渲染、版本和文档。`store.mjs`、`execution.mjs`、`session-flow.mjs`、`native-wait.mjs`、任务派发、状态机、schema v2、用量统计及原生客户端导航与基线逐字一致。不向任何模型新增提示词、调用或追问。

- 旧交接差别已实际复现：`session-flow.mjs` 的有界状态同步证据按每个 `assistant/message` 更新最后一步文本，至多12000字符；旧 Markdown 渲染器有意屏蔽不安全图片，仅给出占位。新详情按需从官方 `sessionQuery.readSession/readEvent` 读取唯一真实绑定会话中已证明归属于该卡的完成轮次，精确按日志顺序展示全部稳定可见的助手文本段、原生图片块及成功的 `deliverables/presented` 事件。固定快照、32Ki 字符/64条分块分页，Unicode完整，所有页核实成功才替换旧摘要；不复制长文、图片或附件进任务数据库，旧历史无损，原生回复/验收/返工状态不改变，不自动重放。重试同一步不混入旧失败内容；不把隐思、工具调用参数/普通工具输出、系统输入、未归属或继承分叉的旧记录搬进来。未核实、会话缺失、未完整读取时保留明确有标记的旧记录并可打开原会话，而非编造或截断原文。原生工具的普通文件编辑/执行日志不属于交付，仍可在原会话查看。
- 图片和文件的宿主依据为固定发布 `@deepseek-ai/dsh@0.4.0-rc.1` 与 `@deepseek-ai/dsh@0.4.0-rc.2` 同版组件：官方 `dsh-session-query` 日志事件、`dsh-tool-present` 成功的 `deliverables/presented`、`dsh-attachment` / `dsh-attachment-local` 正规 ImageAttachmentRef 与图像验证、`dsh-api-workspace-files` 的 session 本地有效 scope，原生呈现文件的 `/api/present.open` 真实事件坐标协议。源码对照 [rc.1](https://github.com/deepseek-ai/deepseek-harness/tree/a27af8b2726eccfcbdbffc1c79b5100248bb81bc) [rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/29eacede0b60be1d4943f53ab40854d55a207ffd)。无引入第三方插件源代码或额外依赖；原本已随插件分发并附 MIT 授权的 Markdown-it 固定解析器用于原文链接/图片 token 核对。
- 图片只经 owner-only 已认证本地接口与短期随机资源编号读取；绑定任务、工作区、会话、任务版本、完成轮次、事件序号及块内容哈希，每次读取重新核实。官方原生图片引用的内容哈希、类型和尺寸核对；可见 Markdown 实际本地图片 token 只能访问真实 session local root 与已注册项目 canonical root 均包含的正规栅格文件，拒绝越界、符号链接逃逸、路径参数、UNC、file:/data:/外部图片等。栅格 PNG/JPEG/WebP/GIF、8MiB 编码限额、原生引用24MP限额与官方解码验证；浏览器懒加载、4并发、32图/64MiB预算、关闭或变更释放 blob，点击放大。较大、过多、已删除、不支持或无法核实的图/文件仍显示明确回退入口。官方哈希附件可验证原始图像；本地路径图是当前仍存在的授权文件字节，路径历史本身无不可变文件快照保证。无外部图片请求或任意本地路径打开；只有成功的原生呈现文件记录且用户明确点击才调用官方呈现打开入口，未被呈现的普通链接回到原会话。避免将私密日志向外发送。
- 保留独立单一纵向详情滚动，多个正文块及图片自然展开，不重写验收/反馈草稿或自动滑到底；原聊天、看板四列、实时状态和统计功能不变。

正式安装包 `dsh-taskboard-1.0.30.tgz` SHA256 `3842ad10b02d25abacc7125f8d26a8f1f073454ee9f1cf788ff8236e11d89c39`，SHA1 `3d6dca8e2547cb273fc84edad5b707f292380e0b`，232195字节，27个运行时文件与源文件逐字一致。最终原生验收安装的是同一冻结包；旧版升级基线 TGZ 完整复现 v1.0.29 原公布 SHA256 `64ea7305b18a42162913394571b3f81edbb8390073c1bb91127ae207f6a4a623`。

## 验收

Linux x64 / Node24.24.0 / Chromium158.0.8127.0；官方 DSH 0.4.0-rc.1 和 rc.2 真实隔离 Web 宿主，以及匹配版本的官方 Desktop 鉴权模块。在全新临时 profile 内安装旧包、实际执行合成本地 provider、人工验收，再更新正式新包，未触及真实用户工作区、安装、凭据或真实模型服务。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| Node全部（包括两个新模块、官方匹配Desktop鉴权、所有旧任务逻辑） | 194/194 PASS，EXIT0 | 194/194 PASS，EXIT0 |
| 正式包实际原生独立长交接/升级/权限/重启专项 | 12 PASS，EXIT0 | 12 PASS，EXIT0 |

- `tests/native-handoff-media-smoke.py`：两个真实官方宿主均成功重现旧已验收卡只存最后回复段和图片占位，同一 profile 升级后恢复三段超过32k字符完整原文及顺序（两页），包括真正原生 ImageBlock 与本地 Markdown 图像、两个真实 `present` 文件。原始授权图像字节 SHA 和实际 Chromium canvas 全像素 SHA 分别独立验证（240×160原生附件、320×180本地呈现PNG），点击放大、关闭释放 blob、原文和文件卡显示正确；旧卡的 done 状态、原会话ID、执行/交接/历史数据完全不变，fresh新任务进入真实待验收；原生同名重启后再次核实原文和原图、已验收/待验收状态、无模型请求重放。在宿主内独立工作区与无关联/另一会话真实资源测试，guest、无 marker、异源、错项目/卡、伪造游标/资源、任意本地路径、重复绑定均拒绝；无外部图片请求。每宿主合成 provider 共5次本地调用（旧真实任务2、新真实任务2、独立会话1），读取详情及重启均0新增；真实外部模型调用0。宿主文件打开授权接口实际返回来自真实官方事件的精确 sessionId/seq/index，缺 Origin 拒绝。无图形桌面，未真实启动操作系统文件应用；原生文件打开请求的客户端逻辑由独立 Chromium 受控测试验证。
- `tests/handoff-content.test.mjs` 10/10、`tests/handoff-resources.test.mjs` 3/3：历史镜像与 12k 截断精确对应、完整长文/Unicode分页、同轮分段、无效/不完整资源不阻断完整正文、重复/共享/继承/错误归属、重试、隐思和工具数据不外露、真实栅格验证、无跨任务/路径逃逸、资源过期/版本变化防护。
- 独立 Chromium 新交接专项 EXIT0：长回复多页、完整有序合并、原生及授权Markdown图片、同一目标的文件和图像映射、危险 URI/MIME 回退、实际 blob/缩放、用户点击触发精确官方文件打开请求（受控204）；仅全量快照替换旧摘要，部分回退，跨卡取消、长预览/滚动/焦点/草稿保持，36图候选实际32次读取且最大4并发，无模型请求/任务写入。独立旧 Markdown 安全回归 EXIT0，零外部请求；单滚动专项 EXIT0。
- 独立 Chromium 全量旧业务回归 EXIT0（37次受控写入、5个模拟派发、零真实模型），单外层详情滚动、统计排行、默认今日、实时视图、原生问题标识、任务/会话状态、拖放与反馈、清单、验收、删卡不删会话等旧行为保持。所有新验收均未测 Windows 实机壳、真实用户会话的附件内容或未验证版本；以上不保证每种任意本地路径文件均可打开。

---

# v1.0.29 顶栏今日 Token 小矩形入口

基线 GitHub main `27387122c1eed85fb5f7bf8538b6b03b7086fe69`（v1.0.28）。恢复的源ZIP和固定提交公开 tarball 59/59文件逐字核对；本次仍为59个源码文件。仅修改顶栏前端三文件、版本、说明、验收和相关测试文件，不改 Host/client、真实总量/用量采集及缓存、任务数据库、会话派发、执行状态或验收逻辑。

- 主看板中间的 Token 多指标横条整体删除；右侧“全部项目”统计左边为唯一今日 Token 小矩形入口（桌面约116×32px，窄窗只缩标签/必要截断两边文字，今日数值完整）。
- 按钮只显示当前真实已记录今日 Token 的 k/M/B 紧凑值。真实0与未知/未报告或不可用不同，准确完整整数以及部分记录、缺报数、加载或错误口径只放在 title/ARIA，不在主栏常驻显示。累计、输入、输出、旧健康徽标和下拉箭头 DOM 不再存在；原聚合接口、缓存和读取频率没有变化。
- 鼠标点击及键盘确认原生按钮打开原有统计弹窗，每次仍默认今日，累计切换、热图首位及近一年、已知/部分同实心色阶、无加载条、长耗时单行、排行460px独立滚以及原所有任务流程保持。

正式安装包 `dsh-taskboard-1.0.29.tgz` SHA256 `64ea7305b18a42162913394571b3f81edbb8390073c1bb91127ae207f6a4a623`，SHA1 `e903c79b1fd66559b4f9dd053b8c5098d74dc715`，210516字节。

## 验收

Linux x64 / Node24.24.0 / Chromium158.0.8127.0。官方 DSH0.4.0-rc.1与rc.2真实 Web 宿主及其匹配 Desktop 认证模块，隔离目录和数据；没有真实用户电脑、凭据、Windows Native Shell或真实模型。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| Node全部（含匹配官方Desktop鉴权） | 181/181 PASS，EXIT0 | 181/181 PASS，EXIT0 |
| 正式包实际原生短UI专项 | 17 PASS，EXIT0 | 17 PASS，EXIT0 |
- Chromium Markdown安全回归 PASS，零外部请求。
- 两套正式包实际原生 `tests/native-analytics-ui-smoke.py` 真实官方 owner、两个隔离工作区/空会话/统计API及权限验证，0 provider调用。另用明确浏览器受控显示 fixture（不是官方模型消耗），实际原生顶栏从今日12.3k→23.5k（部分）→—（今日未报/不可用）→0（真实零）→34.6k自动更新，title及ARIA准确值与状态、累计及其他字段彻底不出现。鼠标、Enter、Space均打开实际统计弹窗默认今日。
- 双宿主原生1920/1282等屏幕、620×640嵌入区域按钮实际116×32px，360×700实际71.453×32px，今日值完整、按钮位于全部项目左侧、无重叠。原今日重开、年图、四阶、无加载、长耗时单行、四个460px排行以及权限和故障隔离全部通过。历史原生用量/统计长脚本仅同步今日显示断言，原真实数据核对未改。
- 独立 Chromium 精准统计专项 EXIT0：1920×1032、1282×820、760×420、620×640、360×440实际布局、仅今日数值、完整 title/ARIA和实时更新；0、999、1k、1M、70.2M、1B及空值/部分/错误/恢复均核对。实测1282与360的70.2M截图可见完整数值，按钮位于项目左且无身份/项目重叠。保留独立年图、四榜460px长列表实际轮滚/键盘、无分析加载条、今日打开与手选周期/重新打开、旧计时单行和统计失败隔离，零任务写入/零模型调用。

依小范围需求，未重复运行长原生13次本地模型或长独立旧任务业务链（v126已通过，统计/派发/数据库后端逐字沿用）；旧真实统计/用量脚本适配本版顶部断言并保留真实聚合数据验收。


---

# v1.0.28 精简热力图、Token构成与耗时卡片

基线 GitHub main `fac99684ea52d44a51b33a161cc90c44b1f11189`（v1.0.27）。恢复的v127 ZIP与公开固定commit 59/59文件逐字一致。本版只改变统计前端三文件、版本、README、本说明及测试，Host/client、任务状态/会话执行、真实统计采集和聚合值、缓存、数据库保持与基线逐字一致。

- 删除热力图标题下整段可见日数、颜色、键盘说明；日期范围、近一年日期格、色阶、各日真实精确值和部分/未知的悬停及键盘提示保留，日数/分位/操作说明仍有 title/ARIA。
- 移除 Token 构成底部可见脚注；分类各数值仍有≈估算、缺失值不记零，构成和估算、真实报告、缺报/部分/错误口径放到对应标题与图表访问提示。
- 移除耗时统计右上输出速度的可见展示及底部脚注。耗时数据和真实计算保留；准确计时范围、已计时次数及缺失/部分仍可由标题/图表访问说明获得。
- 耗时圆环中心只显示完整的单行时间数值，不显示今日/累计活跃耗时小字；单行 nowrap、按字符自适应字体和圆内空间，完整长时间不裁切。精确时间中文 title/aria-label保留，未知仍为破折号。
- v127默认今日、手工周期切换、无分析加载条、热图首位、四排行卡460px及独立滚动、k/M/B、计量口径、全部任务功能不变。

正式安装包 `dsh-taskboard-1.0.28.tgz` SHA256 `ba44d4389cc5512592090cdeb39236b0cd64584e67190e0954b42a94c1af25c7`，SHA1 `2c03e6004a72336ee056aac77f3ffc2a44e3a052`，210807字节。

## 验收

Linux x64 / Node24.24.0 / Chromium158.0.8127.0；官方 DSH 0.4.0-rc.1/rc.2 真实 Web 宿主。没有使用真实模型、用户数据、Windows实机或原有用户安装。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| Node全部测试（含匹配官方Desktop鉴权） | 181/181 PASS，EXIT0 | 181/181 PASS，EXIT0 |
| 正式包实际原生短UI专项 | 14 PASS，EXIT0 | 14 PASS，EXIT0 |
- Chromium Markdown安全回归 PASS，零外部请求。
- 短原生 `tests/native-analytics-ui-smoke.py` 两官方版实际安装正式包，真实 owner/API 权限、两个隔离工作区和真实空会话验证，零 provider/零模型调用；用明确浏览器受控显示 fixture 验证数值与状态（不是官方模型消耗）。1920×1032、1282×820、620×640 三个真实嵌入窗口均确认热图说明、Token/耗时脚注、输出速度节点不存在，标题和ARIA仍有估算、部分、未知、键盘及日志口径。
- 耗时圆环中心仅 strong 数值，无对应小字；真实浏览器 Range 验证文本单行且完整落在圆内。长累计 `1234h 56m` 12px 字号，文本宽60.203px、中心75.625px（桌面）/70px（窄窗），短今日 `<1s` 18px、27.656px，精确中文 title 仍保留scope/完整时长。默认今日、关闭重开、累计轮询、静默加载/错误、年图及460排行全部通过。
- 独立 Chromium 精准统计专项 EXIT0，五视口1920×1032、1282×820、760×420、620×640、360×440通过；`48m 16s`、`109h 49m`、`1000h 16m`及未知破折号均以真实 DOM Range 验证只有一行、矩形位于圆中心且未裁切。红框说明/速度 DOM 不存在，精确时长、估算与部分、未知、故障提示仍通过 title/ARIA 提供，年图、日期悬停/键盘、少到多图例、默认今日/累计划分、无加载条、四榜独立滚、精准单位及错误恢复皆通过。零任务写入/零真实模型调用。

依本轮范围，未重复运行长原生本地模型13次/长独立旧业务流程（v126已通过，后端逐字不变）；长旧统计专项测试断言同步最新显示。


---

# v1.0.27 默认今日、精简热力图图例、静默分析

基线 GitHub main `d427d6834a568dfdbe82a6e17bca7e924a53e774`（v1.0.26），恢复的源码 ZIP 与该固定 commit 58/58 文件逐字核对。仅变更统计前端三文件及版本、文档、测试；本版59个源码文件，其中新增一个独立短原生UI测试。Host/client/统计采集及总量、数据库、任务/会话执行逻辑逐字沿用。

- 统计弹窗每次打开默认今日，初始 ARIA 与显示周期一致；同次打开期间手工切换今日/累计后后台刷新不改变选择，关闭重开复位。热力图始终保持近一年独立范围，顶部今日/累计/输入/输出概览不改。
- 热图图例只保留少到多四个非零实心色阶，移除未知与0单独图标和文字；实际未知虚边、零灰色、部分记录和完整日同值同色的规则、日期精确数值/悬停/键盘/可访问提示均不改变。
- 顶部原加载条及进度文字 DOM、CSS、绘制逻辑完全删除，实际历史读取在后台静默完成。正在加载但无报告的值仍未知，不将缺失伪造为零；详细统计不可用/部分保留各图卡自身说明。关闭/切换/刷新原逻辑不变。四个排行榜桌面460px及各自内部滚动、热图置顶、k/M/B及计量规则不变。

正式安装包 `dsh-taskboard-1.0.27.tgz` SHA256 `1f58ddf782a477a9e722f1099b7a6346635e55050d40eb570186198cb5a3d481`，SHA1 `d1162572f58adffd25baad3df3f2ac7680b78876`，210435字节。

## 验收与范围

Linux x64 / Node24.24.0 / Chromium158.0.8127.0，官方 DSH 0.4.0-rc.1 与 rc.2 真实 Web 宿主。没有用户电脑、真实用户数据、付费模型或真实 Windows Desktop Shell。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| 全部Node（含匹配官方 Desktop 鉴权） | 181/181 PASS，EXIT0 | 181/181 PASS，EXIT0 |
| 正式包原生短UI专项 | 10 PASS，EXIT0 | 10 PASS，EXIT0 |

- Chromium Markdown安全回归 PASS，零外部请求。
- `tests/native-analytics-ui-smoke.py` 短原生验收实际安装正式包，两套真实官方宿主分别创建两个隔离工作区及各一真实空会话；读取实际 owner 统计API，确认真实零报告而非虚构模型用量，验证访客/缺 marker/跨来源拒绝以及真实嵌入面板首次打开默认今日。浏览器端另外使用明确的受控展示 fixture 填入不同今日/累计值及错误/延迟情况（不是官方模型消耗），实际操作手选累计并由真实轮询更新保持，关闭重开两次均默认今日、365/366日期热图不随周期、未知/0真实日期和准确提示保留、legend只有少到多四阶。真正延迟请求/中断/失败/恢复期间进度 DOM 均彻底不存在；桌面四排行榜固定460px、窄窗等高保留。每宿主实际0次 provider调用、无任务执行或会话模型派发。
- 原 `tests/native-analytics-smoke.py` 对本版默认今日和静默分析的断言已同步更新；旧数据精确验证仍保留。

- 独立最终 Chromium 界面专项 EXIT0，实际使用浏览器 fixture 默认今日163、手选累计34.6k且后续正常后台轮询保持，关闭重开复位今日，图例少到多4色、未知/0/部分日期样式和精确悬停/键盘可访问内容不变；loading/partial/ready/503/compact自身加载时顶部分析条 DOM 均完全不存在。1920/1282/760/620/360窗口几何、v126四卡固定460/响应等高、长榜真实滚轮/键盘/滚动位置保持、k/M/B及失败恢复仍通过。零任务写入/零模型调用。基于本轮范围未重跑独立长任务业务全量Chromium；v126曾完整通过，且后端任务业务逐字未改。

本次最小UI改动未重复执行 v1.0.26 的长原生13次本地模型全流程，原真实数据专项断言已按最新界面更新；实际统计计算、会话及任务后端代码没有变化。


---

# v1.0.26 热力图统一色阶和四个固定排行面板

基线 GitHub main `6041dafaacf51910b42faaf8d0f5b988da419623`（v1.0.25）。从已交付源码 ZIP 恢复后与该 commit 的公开 tarball 58/58 文件逐字核实。此版仍为58个文件，修改统计前端三文件、版本、README、本说明及两个测试。Host、client、统计真实数值、聚合缓存、任务存储、会话执行与状态均未改动。

- 热力图有数值的部分记录与完整日进入同一已记录正数分布，沿用四分位阈值、相同实心颜色与边框，不再使用斜纹。相同数值的完整/部分日颜色完全一致；明确零仍灰色，缺报/未知无数值仍虚边。完整的准确 Token 数、部分记录提示保留在 hover、键盘焦点、aria-label 与日期详情，真实用量日桶和时区不改。无数值的部分日仍明确未报告。
- 统计底部项目使用量、技能加载、工具调用、命令执行四卡桌面同高 460px（含标题和小计），短/窄窗等高响应式压缩。四个排行 ul 独立滚动，内容超出才出现纵向滚动；卡片标题/小计固定、滚轮独立、列表键盘可聚焦及到达首尾、焦点内描边可见。被动统计更新保留各列表 scrollTop。其余图表和任务详情不新增内层纵向滚动；统计弹窗仍可外层滚动以到达所有卡片、热力图仍可在窄屏横向浏览。
- 保留 v1.0.25 热力图位于顶部，真实加载进度在完成/错误/部分结果后隐藏、k/M/B、真实/估算及缺报标识，保留四列看板和原任务功能。

正式安装包 `dsh-taskboard-1.0.26.tgz` SHA256 `4a6fc6f57d23f00b0c785e52392bc895f7c2808c6450ba0beda42a162d5511fa`，SHA1 `d1622c0a425d780078a5beedd19193ad1b832d66`，210932字节。
实际测试使用上述冻结包及对应源文件。

## 验收

Linux x64，Node 24.24.0，Chromium 158.0.8127.0，真实官方 DSH 0.4.0-rc.1/rc.2 隔离 Web 宿主和本地确定性模拟模型。未改用户电脑、真实 Windows Electron、实际数据或使用真实模型。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| 全量 Node（含匹配官方 Desktop 鉴权） | 181/181 PASS，EXIT0 | 181/181 PASS，EXIT0 |
| 正式包真实原生统计专项 | 13 PASS，EXIT0 | 13 PASS，EXIT0 |
- 双原生宿主实际历史部分日 163 Token 进入同一正数分布第1阶，实心 rgb(190, 224, 251)，当日完整日 2323 Token 第3阶实心 rgb(55, 140, 224)；computed 颜色与本阶热图 legend 完全一致、不出现斜纹；点击、title、aria-label 部分准确值仍显示。今日/累计分别2323与2486，跨日、分叉与子会话、九类组成、技能、命令、权限、真实首次扫描/结束隐藏、全部13次本地模拟模型调用、真实安全 printf 及重启持久化均通过，无额外请求或任务写入。
- 实际嵌入的 DSH 窗口 1920×1032、1282×820 四张排行卡外框高度均恰为460px；1622×466短屏同为264.109px，620×640窄屏同为342.234px。四列表分别 overflow:auto、可键盘聚焦、标题/小计在列表外，宿主实际小夹具无需排行内滚而仅外层正文有纵滚。其他图表/热力图没有纵向嵌套滚动，热力图仍是首项，原生布局及顶部概览无水平溢出。
- 最终 Chromium Markdown 安全 PASS，零外部请求。

- 最终前端冻结哈希（HTML `551b284c6ea0e407cdf375e4d4bfce46b31f761e951cee441cf9fbc74aeca831`，CSS `004fce8fc143aca6d207fe56b0b0f196d4b1cf4973aa0201aa42509f7be7721e`，JS `b7296b144cccbccfcf8644738dc9944480095e2c079b5fe009f2a15a04d4336f`，测试 `b6cec66244189bcdc6283998357c3185ee75787b6f719910495147761b955838`）对应的独立 Chromium 专项和完整回归均 EXIT0，37次模拟写入/5次模拟派发。专项实际渲染每个排行榜新增40条（四榜41–42条），五尺寸1920×1032、1282×820、760×420、620×640、360×440同高且滚动范围实测、真实鼠标轮各自移位不同时改变相邻列表/外层/标题、键盘 Home/End 访问首尾、被动新增排名保持每个 scrollTop 和焦点。等值部分/完整日的 computed 实心背景、边框、色阶完全相同；明确0、部分0、缺报/部分未报告、不同阈值对照、真实数值和可访问提示全部检查。原加载/完成/断网/partial、今日累计、单位、旧详情单滚、任务卡/会话执行/等待/验收/返工/删除/实时状态保留。


---

# v1.0.25 精简统计窗口与热力图置顶

基线 GitHub main `a7be4010e624630db87f061667ec6e8d3c700619`（v1.0.24）。从上一版源码 ZIP 恢复后，经公开仓库 pinned tarball 验证 58/58 文件逐字一致。此版本保留 58 个源码、测试和文档文件，只改变统计前端三文件、版本、README、本说明及相关测试。Host、client 入口、用量采集/归因/缓存、数据存储、任务派发/会话状态与验收逻辑全部逐字沿用。

- 统计窗头部仅保留主标题「Token 用量明细」、今日/累计和关闭；移除标题眉标、长范围说明以及整块「实际报告用量」表格/说明区域。
- 热力图成为正文首项；保留最近一年日格、月/星期、已知零/未知/部分、色阶、精确悬停与键盘选择。六个统计卡保持，估算和缺失提示留在各相关数据卡内，真实供应商记录及计量口径不变。
- 标题下方唯一紧凑扫描进度只从真实 base/详细 analytics loading 状态读取已扫描/总量或覆盖数；未获得权威计数时仅显示读取文字，不推测百分比。实际完成（含 partial）即清空并隐藏，完全不占高度。正常已就绪后台 GET 无加载提示。网络失败后无读到真实分析数据时，不能以旧的独立 compact 快照重新显示陈旧 loading。
- 统计窗仍唯一外层正文纵向滚动，内容够放时不出现不必要的滚动条；热图窄窗仍可横向浏览。看板四列和任务详情原滚动不改。

正式安装包 `dsh-taskboard-1.0.25.tgz` SHA256 `f366132177ff524bc06bd959af976d544a15d144028a6ab83bb9d78335e8b16b`，SHA1 `873a2e244f4e9f01b119eb9abf558b3dc2a6d6dd`，210297 字节。
初步候选 SHA256 `de6a186e86d9736b5938da1f7dfcb9a99cfcf5a0454cf72f819fbadbcdfa158e` 已在两套官方宿主各13 PASS/EXIT0。进一步复核发现运输错误且 compact 正扫描时可能显示陈旧进度，修正前端 fallback；正式包与该候选 24/25 成员逐字一致，唯一变化是 `public/board.js` 加入此守卫。

## 实测结果

Linux x64，Node 24.24.0，Chromium 158.0.8127.0，隔离官方 DSH 0.4.0-rc.1 和 rc.2 真实 Web 宿主、原生嵌入面板、实际历史日志及本地确定性模型 fixture。未接触用户数据/电脑/真实 Windows Electron 或真实模型。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| 全量 Node | 175/175 PASS，EXIT0 | 175/175 PASS，EXIT0 |
| 匹配官方 Desktop 鉴权实现与 loopback | 6/6 PASS，EXIT0 | 6/6 PASS，EXIT0 |
| 正式最终包真实原生统计专项 | 13 PASS，EXIT0 | 13 PASS，EXIT0 |

- 正式包冻结后，以单次 Node 全量含 Desktop 鉴权重新核验，各181/181 PASS、EXIT0。
- 真实测试从保留会话冷加载开始，在真实 GET 首包捕捉官方 analytics loading、确认提示可见，再放行真实后续查询，完成判定提示隐藏且 DOM height=0、无模型调用；已缺报的 partial 不冒充仍在扫描。
- 真正原生视口 1920×1032、1622×466、1282×820、620×640：热力图在六卡之前，旧表、长标题和常驻状态 DOM 不存在；宽屏示例 1320×808 弹窗内全内容可见且不需要滚动，其他尺寸仅外层正文纵滚，正文未发生水平溢出。
- 原真实用量 2486 累计/2323 今日、13 次本地模型 fixture、跨日/分叉/子会话去重、项目/技能和命令、真实安全 printf、九类锚定总量、耗时、权限拒绝、热图精确值及官方进程重启持久化均验证，不派发额外模型、不改任务卡。
- 独立 Chromium Markdown 安全回归 PASS，零外部请求。
- 最终前端代码 SHA256 `ba36039f8d48ac8ba7df4715979687bed87795d1e919df762a5195afb66c1437`，完整测试源码 SHA256 `3403dd82f6168f9c8a168d51af71eaee0c8fb0c28232709597cc6a96f845af2c`。专项及最终独立 Chromium 全量均 EXIT0，37 次模拟写入/5 次模拟派发，无真实模型。含 1920×1032、1282×820、760×420、620×640、360×440 几何、热图置顶和键盘/悬停、唯一外层滚动、base/detail 真实 0/N 与 1/N 进度、未知总量仅文字、partial/ready隐藏、挂起健康 GET 不闪进度、分析 GET 503 且 compact 仍在 loading 后完全隐藏，compact 恢复也不会误现；原用量、卡片、会话、等待、验收、返工、任务删除和实时同步等完整流程保持。


---

# v1.0.24 统计、近一年活动热力图和原生新建项目入口

基线 GitHub main `7c282de2d1a2d09ab42bfa2daf0802ea69cb0105`（v1.0.23，51 个文件），本版 58 个源码/测试/文档文件。
正式包 `dsh-taskboard-1.0.24.tgz` SHA256 `229540e61d23409fb071bdc109fe3db0766d5c20633511c66029b3c6d0542fdd`，SHA1 `fc97c2ed4b68cc5b833eed1d361017fc284c07a2`，210976 字节。以下真实双宿主测试使用此同一正式包。

## 实现和边界

- 保留原用量总量、输入/输出/缓存的真实计费口径、缓存数据库和顶部摘要，详细面板切换今日/累计，新增九类 Token 构成、六类耗时/速度、项目/技能/工具/命令排行和近一年热力图。所有紧凑 Token 数值用十进制 k/M/B，精确整数可查看。
- 组成分类用官方表面可见上下文证据按实际总量分配，**明确为估算**，并非模型供应商逐项计费。缺证据记为未归属、未知或部分；耗时仅按有可信时间证据的结束步骤互斥归类、排除可核实人工等待，不把并发步骤的活动时间视为总实际历时。热图使用真实已记录的日桶，宿主本地时区，分叉重复前缀去重、未知/部分与零分别显示。
- 参考 `bowenliang123/dsh-context`（`491eb0f8fcfedf1e504bfd32c27aa66450f17677`，Apache-2.0），独立实现统计逻辑，附参考许可及来源，不引入余额、提示注入等其他功能。
- 详细统计仅在 owner 打开时注册昂贵投影，现有 inventory 和版本判断共用，独立可重算数字/安全名称缓存，不保存日志正文、路径、命令参数、工具输出、隐藏推理；技能/工具/程序名称排行榜有界。现有用量原始计算、任务数据库、派发/会话状态机、验收和删除逻辑逐字沿用基线。
- 新建任务旁的「新建项目」使用官方 workspace picker 的添加工作区流程，用户选择真实目录后调用官方工作区能力，自动选中新项目并保留其他草稿；只在明确保存时创建任务。不擅自创建目录、仓库、会话、模型请求。
- 统计弹窗和任务详情均为一个外层纵向滚动，保留四列各自滚动，宽表格、热力图必要横向滚动。

## 实测结果

Linux x64，Node 24.24.0，Chromium 158.0.8127.0，隔离 DSH_HOME/浏览器/工作区。真实官方 npm 0.4.0-rc.1 和 0.4.0-rc.2 的原生 Web 宿主、会话日志和工作区服务；模型 provider 为本地确定性模拟。没有用户数据、真实模型调用、真实凭据或用户 Windows Desktop 进程。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| Node 全量（旧业务、权限及统计新测试） | 175/175 PASS，EXIT0 | 175/175 PASS，EXIT0 |
| 与各官方 Desktop 版本对应的认证/转发实现及 loopback 守卫 | 6/6 PASS，EXIT0 | 6/6 PASS，EXIT0 |
| 正式包原生统计实测（`tests/native-analytics-smoke.py`） | 10 PASS，EXIT0 | 10 PASS，EXIT0 |
| 正式包原生项目新建实测（`tests/native-project-create-smoke.py`） | 5 PASS，EXIT0 | 5 PASS，EXIT0 |

- 双宿主每套使用 13 次本地模型调用，实际记录总量 2486、今日 2323；覆盖普通未绑定会话、多个项目、跨日、实际分叉和独立子会话、缺报与明确零、累积 usage 样本替换、合计一致的九类归因、真实技能加载/工具调用和执行成功的无害 printf，严格校验无敏感参数与内容泄漏。重启后总量、日期、归因、时间、排行保持一致，无新增模型请求或任务写入。
- 双宿主原生统计面板在 1622×466、1282×820、620×640 真正 iframe 中验证六张卡、今日/累计、热力日期交互、尺寸边界和唯一纵向滚动；owner 认证、必需本地 marker、外站来源拒绝实测。
- 双宿主从新建任务入口打开官方选择器，取消、无效绝对路径不创建、重复路径复用、选择真实新目录后自动选中目标项目、完整草稿保留，只清理跨项目旧会话关联；明确保存后任务归属正确，已有任务编辑无该入口。没有新会话、模型请求、git init 或目录文件更改。真实 Windows 系统目录对话框未单独测试，使用相同官方 picker 工厂的 Web 原生目录浏览器实测。
- 数字和缓存测试覆盖十进制边界/舍入、已知零/未知/部分、冷热缓存、共享版本库存、只在打开分析时额外采集、无旧修订复用、跨日即时重算；热力图按 Asia/Shanghai 和 America/New_York 各 4/4 PASS（含 DST）。
- 独立 Chromium Markdown 安全回归 PASS，脚本/危险链接/本地路径不执行，零外部请求。

- 完整独立 Chromium 回归 PASS，37 次模拟写入、5 次模拟派发（无模型调用）；含旧会话/执行/等待/验收/返工/卡片/同步/删除/滚动及新增统计、单位、热力与故障退化。初次 mock 回归用旧桥接夹具未识别关闭项目选择器的合法通知，仅修正测试夹具，正式运行包未改变。

---

# v1.0.23 任务详情单一纵向滚动

基线：GitHub main `615abdafbdf47720db2c486368fb1a002c9a3099`（v1.0.22，50 个文件）。
只调整详情纵向布局和被动刷新滚动行为，保留顶栏、四列独立滚动、所有操作和后端逻辑；
README 推荐完整 40 位 Git SHA 安装，保留本地链接/更新说明，不宣称已支持 Discover 自动更新。
除版本/README/本说明及对应 UI 与测试外，旧后端、状态机、会话、Token 和其它运行文件均与基线逐字一致。

- 详情仅 `.detail-body` 具备实际纵向滚动；标题/关闭等头部操作固定。
  长 Prompt、交接/Agent 回复、原生问题、展开审计记录和意见输入自然展开，不出现嵌套纵向滚动。宽代码/表格保留必要横向滚动。
- 实时被动刷新保持详情正文 scrollTop、焦点和未提交反馈；明确操作仍可引导至验收/返工位置，打开卡片由正文顶部开始。
- 保留四列看板的独立纵向滚动及窄窗横向滚动；验收/返工/取消/关闭均未改变原状态机。

正式包 `dsh-taskboard-1.0.23.tgz` SHA256 `69c1256652be1a05e1505fb32d6e65d5472074e54d9cc93efe86f3f410be51fc`，SHA1 `6388185b9850bf2b64614cb9ad941fcde12c8070`。
直接安装此包的两个隔离官方 npm DSH 宿主与真实原生面板已通过如下验收；
Linux x64 / Node 24.24.0 / Chromium 158.0.8127.0，未使用用户电脑、Windows Desktop Electron 壳、真实模型或真实凭据。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| 全量 Node(store、会话、权限、执行、Token 等) | 158/158 PASS | 158/158 PASS |
| 真实宿主单滚动专项 `tests/native-detail-scroll-smoke.py` | 5 PASS，EXIT0 | 5 PASS，EXIT0 |

- 双宿主真实测试 1920×1032、1282×820、620×640（原生 iframe 实际1640×992、1002×780、620×552），用真实长Prompt、长Markdown回复、可展开的26+条历史、四列各26张卡片超过列高度验证。
  从前部实际滚轮贯穿至反馈、验收、审计末尾，标题/关闭不移动，唯一纵向滚动为详情正文，宽代码/表横滚可用。
  注入同源的真实 owner PATCH 更新后保持阅读位置与未提交草稿；确认实际勾选清单与人工验收可用，无额外模型请求，四列滚动仍相互独立。
- 独立 Chromium 专项 1920×1032、1282×820、360×740、760×440 均验证实际 scroll 容器、滚轮、固定头部、长输入、原生问题、新回复实时刷新保持阅读位置/焦点/草稿、代码/表横滚，零写入/零派发。
- 完整独立 Chromium 回归：EXIT0，37次模拟写入、5次模拟派发；含旧完整流程及新增详情专项，未调用真实模型。
- 独立 Chromium Markdown 安全渲染 PASS，零外部请求。
- 补充安装文档研究：官方 rc.2 CLI 隔离 profile 真实从 GitHub 完整 SHA `06f0d07a6d43a70346f8e14e95380d043cb5a1b3` 成功安装 v1.0.21，saved dependency 保留完整 SHA；官方 `parseMarketIndex` 解析器接受临时索引，生成准确 v1.0.22 pinned source。
  这仅证明固定 SHA 安装及官方索引格式，不等同于完整 Discover Update 或跨该更新的卡片迁移已实测。未改变真实仓库、公开索引或用户安装。

---

# v1.0.22 唯一关联会话的执行状态同步

基线 GitHub main `06f0d07a6d43a70346f8e14e95380d043cb5a1b3` 与发布的 v1.0.21 源 ZIP 43/43 文件逐字核对。
继续支持官方 DSH 0.4.0-rc.1 与 0.4.0-rc.2，保持插件名、原任务 DB schema v2、数据路径、旧任务/执行/会话/交接/验收历史。升级不发送任务。

## 确认真正的问题与用户更正的归属规则

- 真实旧宿主中复现：已进入过待验收的任务，从交接输入原文返工并继续真实工具工作，
  官方重复工具提醒 `repeat-tool-reminder` 插入同一 `next-step` 队列，v1.0.21 将该同会话的非任务原请求输入误认为外部执行，出现原截图同类「需要核验」且不能正常进入待验收。
  真实官方 PTC 工具将嵌套图片结果转为 `ptc-mode` 事件，同样复现旧错判。不能仅凭用户截图确认其真实会话的唯一成因。
- 新版任务卡状态改为由**唯一绑定的真实主会话**驱动：即使有直接原生用户输入、同轮 steer、队列、其他后续原生输入、工具提示及 PTC 上下文，同会话仍归同卡。
  独立会话、子会话继承前缀及旧重复关联不会被跨卡吸收。新重复绑定 POST/PATCH 拒绝；
  旧共享记录保留，锁定流转、执行和验收，明确核实真实 idle/无队列/无未答问题后只删卡或解除已有允许的关联。
  解除保留历史基线，剩余任务只跟随其后可信的新增工作。
- 新绑定历史会话使用官方 journal cursor，旧无基线任务使用已持久化时间截止及后续游标。
  已验收和待验收仅在可信新工作出现时回进行中；短轮结束即待验收，普通查看不会产生工作或重开。
  实际模型输出后、真实正常结束、无待处理队列、原生问答结清才能进入待验收。有原生问题/审批时显示真实等待。
  正常最终回复中的普通文字提问不猜测，不自动判为原生问题；失败/取消保持真实状态或安全核验。
- 卡片状态观察不创建/发送/恢复模型请求；显式派发仍严格保留官方原 RPC UUID、确认选用模型、原文 Prompt/返工意见与 CAS 去重。
  未确认回执保留原 UUID，不自动重派发；旧共享时期无法确认的执行不重放。
  已有误报只在唯一关联及官方持久化证据充足时自动恢复，不清除真实不确定；旧完成卡打开时仍可补真实原轮可见摘要。
- 卡片已验收/待验收后的实际新一轮和用户明确返工会重新要求验收清单逐项确认，历史勾选与人工通过审计保留。
  先填写非空修改意见才允许看板发起返工，不允许只拖动、空白、重复请求，提示词没有额外说明。
  原生可见文本与官方回复按实际时间显示，保存消息 ID 去重，不保存隐思/附件/内部提示。
  单次镜像最多各 200 条、单卡各 2000 条（原会话完整保留），状态不因超长交接镜像阻断。

## 最终包实测

Linux x64，Node 24.24.0，Chromium 158，两个 npm 官方宿主真实 CLI/插件/原生面板/Session RPC/持久化日志。
使用隔离 DSH_HOME/工作区/临时浏览器/确定性本地模型 provider，未改用户电脑或使用真实模型及真实凭据。
未验证用户实际 Windows Electron 进程；Desktop 私有鉴权转发另用匹配官方鉴权实现 + loopback 实测。

不可变运行测试候选 SHA256 `19e7e584dda2c573de0d0dd4cf41c861bda55445badfddbf31b76433b32be49f`，SHA1 `dea2f92f582ee5c86a943e08b6480bf78b9aa666`。全部实际宿主验收使用此候选。
正式交付 `dsh-taskboard-1.0.22.tgz` SHA256 `9cdbd4815f8ba65c8bf5cac5ca8e70a0c0d94543461e0f193231be1299420c8b`，SHA1 `671aff71d47fe6b2e5b81fc8083a27f588f5c3be`；测试完清理 README 中历史版本说明的矛盾，重新打包仅一个文档成员变化，其他 21/22 成员（含所有运行/配置文件）逐字一致，与实际测试的运行内容完全相同；交付 ZIP/TGZ 对应 22/22 成员分别逐字核对。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| 全量 Node/store/会话状态/安全/用量 | 158/158 PASS | 158/158 PASS |
| 官方 Desktop 鉴权转发 + HTTP/SSE/usage | 5/5 PASS | 5/5 PASS |
| 真实旧误报升级、全部会话跟随及重启（native-session-follow） | EXIT 0 | EXIT 0 |
| 真实官方原生问答、迟答/跨轮、新手工轮、审批 | 10 PASS，EXIT 0 | 10 PASS，EXIT 0 |
| 真实官方 PTC 图片上下文旧误报、同 profile 冷修复 | 2 PASS，EXIT 0 | 2 PASS，EXIT 0 |
| 真实 Token 用量、1282×820/窄窗、旧 profile、跨重启、子会话 | 7 PASS，EXIT 0 | 7 PASS，EXIT 0 |
| 真实官方执行/返工与 UI | 33 PASS，10 个原始唯一 UUID，EXIT 0 | 33 PASS，10 个原始唯一 UUID，EXIT 0 |

- 会话跟随实际验证：旧 v1.0.21 错误卡同 profile 升级自动恢复，同原会话、原执行 UUID、原意见及历史；
  无新增模型调用；正常重复工具提醒期间运行且不误报。两个真实项目隔离；待验收与完成卡直接在原生会话发新消息后执行、再待验收；
  部分勾选后明确返工重置清单；瞬时短轮、只打开不启动、历史会话新增绑定、同轮 steer、排队下一轮、旧共享卡隔离及安全移除后新活动归属。
  最终冷重启保存状态/清单/交接，实际 durable journal 核对原始 UUID/真实用户输入次数/轮次，无重发。
- PTC 原生日志核对 root call、sub-dispatch-start、sub-dispatch、root result、queue、claim、append、turn/end 顺序；
  两宿主旧误判后原 UUID/会话冷升级恢复，调用本地模拟 provider 仍恰好 3 次。
- 原生问答实际验证阻塞式和延后式、多个未答问题及回答顺序、PTC、直接手工普通文本、新回答、已验收后新真实工作；
  旧原始派发仍唯一，空闲不误判。
- 最终 Chromium 独立 UI 回归：37 次模拟写入/5 次模拟派发，展开/真实状态联动与评论草稿保留；
  无额外提交。独立 Chromium Markdown 安全渲染通过（危险 HTML/本地链接、零外部请求）。Node 新 session-flow 16/16、store 67/67、HTTP 权限11/11已包含在158项综合测试。
  额外208轮原生延后问答的纯日志测试证明全部日志参加状态判定且镜像上限不致卡住。

---

# v1.0.21 顶部 Token 用量与返工确认

基线 GitHub main `c3c2a9cfdd0ef59e52c40800b55ddd110332e70f` 与正式 v1.0.20 源码包 38/38 文件逐字核对。
支持原有官方 DSH 0.4.0-rc.1 与 0.4.0-rc.2，保持插件名、原数据目录、任务 DB schema、任务/会话/实际 Prompt 规则。

## 实现、口径与边界

- 官方两版会话级 `tokenUsage` 是不重复的未缓存输入、缓存读取、缓存写入、输出四桶，
  但直接求和所有会话会把分叉继承日志的父用量重复、且原生投影不提供可靠全局日桶。
  实际旧宿主复现分叉继承父历史。官方没有完整账号账单 API；不能把最新上下文占用、缓存重复、
  供应商未报告的数字或未存储的其他模型调用算作真实 Token。
- 独立 host-only numeric state，依据经验证的官方日志 `assistant/message`/ `assistant/attempt`、
  retry 与 `compaction/summary` 所报告的用量，不读取或保留消息内容。跳过官方 `inheritedEventCount`，
  累计流式样本不能加两次；真实独立重试分开。输出含推理，缓存含于输入，与输出一次相加。
  有可靠供应商总量时优先采用；否则缺少细分数据时仅计算已知部分并标注，不伪称完整。
- 按实际日志时间和本机时区统计今日与现存会话累计，合并官方已挂载 persistence.list + live sessions.list，
  同 session id 只计一次，包括普通会话、跨工作区、归档与子会话；不包含已删除源会话的继承副本、
  外部账号/实例、尚未持久化的调用或未记录消耗。零值有效报告、无报告、无法读取与部分计量各自分离。
- 独立 owner-local GET 接口 /studio-taskboard-api/usage，不读取任务、ID、正文或主动打开 Agent，
  不改变 /state、版本、任务 SSE、模型或真实派发。可见页面独立约2秒轮询，包括 native 桌面私有转发；
  初次历史后台限并发2，冷日志经官方只读 data.open，核对 revision/stat，不高频扫描未变日志。
  `usage-cache.sqlite` 是独立、可重算的数字与 revision/身份缓存，未改原任务数据 schema。
- 顶部中央轻量信息条与精确点击/键盘可访问明细；宽窗今日/累计/输入/输出，小窗保留累计入口，
  无刷卡、无误触发任务。错误/不可用显示独立状态，不阻断工作流。
- 追加需求待验收拖动到进行中：源代码已有明确意见机制，不改生产任务逻辑。真实双宿主补测
  拖动后原列保持、聚焦非空意见、空白不能发送、填写后放弃零写入/零模型调用；
  原卡版本、执行、会话、评论、历史不变；直接 PATCH 409、空意见/陈旧/重复提交皆拒；
  明确发送才在原官方会话提交一次完全相同文本（含原始首尾空格和空行，不添加标题等）。

## 实际验收

独立 Linux x64 / Node 24.24.0 / Chromium 158.0.8127.0，官方两个固定 npm 版本及真宿主 CLI；
完全隔离 DSH_HOME、各项目、模型、浏览器，不使用用户电脑、Windows Electron 壳或真实模型/API key。

| 验证 | rc.1 | rc.2 |
|---|---|---|
| 全量 Node 测试（含新16用量折叠、4 monitor、1 owner route） | 122/122 PASS | 122/122 PASS |
| 官方匹配 Desktop 鉴权模块 + HTTP/SSE/usage（模拟壳转发） | 5/5 PASS | 5/5 PASS |
| 真实宿主执行/返工与 UI（候选实际包，全部运行文件等同最终） | 31 PASS 日志，EXIT 0 | 31 PASS 日志，EXIT 0 |
| 最终实包 native-usage 旧 profile、实时、重启、子会话 | 7 PASS 日志，EXIT 0 | 7 PASS 日志，EXIT 0 |
| 最终实包原生问答/跨轮迟答/审批 | 10 PASS 日志，EXIT 0 | 10 PASS 日志，EXIT 0 |

- 16 个纯折叠测试在 `TZ=Asia/Shanghai` 与 `TZ=America/New_York` 分别全部通过；
  分叉、retry、跨午夜 replacement、缺失/真实零、缓存剩余、溢出保护、无正文、压缩调用等。
  monitor 验证官方 revision 变化才读、无重复 session/模型、冷读取最多并发 2、跨进程缓存重用、
  历史删除自然消失、缺报/日历变更/异常状态。
- 独立 Chromium 完整新旧前端验收 EXIT0（原37次写入、5次合成派发，无真实模型）：
  1282×820、760×420、360×440 的统计区位置正确；键盘明细、错误/404 恢复、页面隐藏/恢复、
  不重绘卡片与原所有既有交互均正常。安全 Markdown EXIT0，零外部请求。
- 官方两版各在真实 v1.0.20 profile 先创建看板任务、其他项目普通会话的两轮、无 usage 调用、
  原生 fork 并归档（仅在 fixture 旧宿主的 Node 进程模拟昨日时间，不更改系统时钟或原日志），
  正常完整停止卸旧装 v1.0.21。均得到五保留会话/两项目，4 个有效报告/1 次未报，
  昨日累计 163 = 输入137（未缓存70/缓存读52/写15）+输出26，今日0；已归档分支只计其独有用量。
  今日已在生成的调用不预先计最终用量，实际完成后实时今日72、累计235：
  真实 1282×820 与 480×740 宿主均无重叠、明细可开关。显式零报告与无报告分开、访客拒绝。
  已形成的缓存只含 totals/days 数值摘要，不含标题/消息；完整宿主重启用量不复加，真实官方
  原生子智能体工具执行产生独立19 Token，父0报告不重叠，累计254。无额外模型调用或任务改动。
- 两宿主真实 execution 原回归每版31 PASS：真实 durable 用户输入10个 UUID 各一次、同一会话路由与
  纯 Prompt/反馈；重启、模型思考、原生 UI / SSE、清单验收、取消/失败、重开与新增返工放弃。
  候选 SHA1 2c12571e4b906ccf9933672ed1f1d84236a9e3bf，之后仅两文件 README/SOURCES 文档改动；
  18 个运行文件与正式包逐字相同。
- 最终包原生问答双版各10 PASS：真实 timed A+B 未答重启、精确迟答 A、无关普通输入 turn3 忽略、B 迟答又问 C，答完才 review；原生阻塞问答、审批、普通自然语言直接进入 review、完整重启均不受新增统计状态影响，官方 durable log 验证通过。PTC 映射仍是纯 replay 验证，未声称真实宿主专项。
- 正式包无版本豁免，经两个宿主官方 CLI 实装，真实 node_modules 中全部20个文件逐字等同最终包，
  以及上述完整原生用量复验。TGZ `dsh-taskboard-1.0.21.tgz` 160084 bytes，
  SHA1 `9b66073cbe629257bb44072a4b2e2d026a3e221b`，
  SHA256 `5ecf1c6e9c57cb9e775535c002362d624497974756377718bde754378d31e980`。

复验脚本（各自固定官方宿主，设置 DSH_TEST_CLI、DSH_TEST_DESKTOP_AUTH、
CHROMIUM_PATH、DSH_TEST_CHROMIUM；旧 v1.0.20 TGZ 另提供）：

```sh
npm pack --ignore-scripts
node --test tests/store.test.mjs tests/native-wait.test.mjs tests/execution.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/usage-fold.test.mjs tests/usage-monitor.test.mjs
node --test tests/desktop-forward.integration.test.mjs
python tests/frontend-ui-smoke.py
python tests/markdown-render-smoke.py
python tests/native-usage-smoke.py /path/to/dsh-taskboard-1.0.20.tgz ./dsh-taskboard-1.0.21.tgz
python tests/native-execution-smoke.py ./dsh-taskboard-1.0.21.tgz
python tests/native-questions-smoke.py ./dsh-taskboard-1.0.21.tgz
```

---

# v1.0.20 DSH 0.4.0-rc.2 兼容，保留 rc.1

基线 GitHub main `ac7dc8d8d3dca5bbf0f6d3c97712c2b98bb990f6`：与正式 v1.0.19 源码 37/37 文件逐字核对。

## 版本兼容与实现范围

- 官方 [rc.2 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.2)、[rc.1 到 rc.2 完整差异](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.4.0-rc.1...dsh-v0.4.0-rc.2)。
  rc.2 固定提交 `29eacede0b60be1d4943f53ab40854d55a207ffd`；核对会话、工作区、问答、投影、Desktop 鉴权等
  18 个关键源码子树未变，已有变化涉及宿主侧栏/布局/轮次分叉与文件操作权限。
- **真实旧包不兼容复现**：官方 rc.2 CLI 在独立空 profile 安装原 v1.0.19 TGZ，因 `engines.dsh` 精确锁 rc.1 拒绝（退出 1），回退变更。
- v1.0.20 将 `engines.dsh`、可选 `@deepseek-ai/dsh-tools` peer 及宿主启动白名单同步限定
  `0.4.0-rc.1 || 0.4.0-rc.2`；未使用兼容豁免，不扩大到未验证的 rc.3、正式版或 alpha。
  原 store、execution、native-wait、看板 JS/CSS/HTML、会话标识、数据路径/schema、实际 Prompt 与鉴权规则均不改。
- 真正安装了两个固定官方 npm 宿主和各自同版 dsh-tools、Desktop 鉴权包，核对 manifest 和 CLI 版本；
  各 suite 使用真实候选安装包、独立 Linux x64、Node 24.24.0、Chromium 158.0.8127.0、
  不复用用户 DSH_HOME、profile、项目或 API 密钥，不调用真实模型。

## 双版本回归与升级

| 测试 | rc.1 | rc.2 |
|---|---|---|
| Node 全量（含运行时精确版本门禁） | 101/101 PASS | 101/101 PASS |
| 匹配官方 Desktop 鉴权包的 HTTP/SSE 实测 | 4/4 PASS | 4/4 PASS |
| 真实宿主原生执行 / UI | 30 PASS 日志，EXIT 0 | 30 PASS 日志，EXIT 0 |
| 真实宿主原生问答、迟答跟踪 | 10 PASS 日志，EXIT 0 | 10 PASS 日志，EXIT 0 |
| 真实宿主两项目、任务删除保护 | 9 PASS 日志，EXIT 0 | 9 PASS 日志，EXIT 0 |

- 原生执行两版各证明十个 durable 用户消息 UUID，分别恰一次；模型/思考等级正确、无多余描述/标签/检查清单，
  返工只发意见。原生导航、主界面内嵌、全高列、实时 SSE/补偿轮询、断线恢复、草稿和滚动位置、
  取消/失败/重试、人工验收与勾选清单、重开待办、历史和重启均实际通过。
- 原生问答两版各证明 timed A+B 超时继续等待，完整重启后迟答 A、独立普通 turn3 不关联，迟答 B 再问 C，
  C 答后才真正待验收：原任务 request/session 不变且 relatedTurns=[1,2,4,5]。
  原生阻塞问答和审批在同一轮原生用户操作继续，普通自然语言最终提问按用户要求直接待验收。
  实际官方日志验证输入、回复与归属，零额外模型派发。PTC 映射仍是 pure replay 测试，未声称该专项真实宿主验证。
- 两版本均通过两不同项目卡同一原生看板显示、各自独立绑定会话；仅删除卡片，不删原会话；
  执行保护、版本冲突、共享会话、跨项目伪造请求与旧 `deleteSession:true` 拒绝、重启不恢复已删卡。
- **跨宿主真实升级（8 PASS，EXIT 0）**：以 rc.1/v1.0.19 真实创建带两道未答问题、已人工验收、
  带清单未启动三卡。完全停止后用 rc.2 CLI 在同 profile 卸旧装新；保留同一 SQLite inode/schema2、
  三个完整卡片快照（含状态版本、历史、模型、问题 ID、验收和清单）及同一会话 ID，零被动模型调用。
  新宿主可在原会话继续回答旧问题至真正 review；再次重启保留完整状态和历史，不重派发。
- **rc.2 卸载与重装（2 PASS，EXIT 0）**：实测新插件卸载后完整重启，宿主原始 bundles/dependencies 恢复，
  任务看板侧栏、boot entry、状态/就绪 API 消失，原数据库与对话仍在；安装同包后三个原始卡片/会话/历史原样恢复，无模型重发。
- **rc.1 下 v1.0.18→v1.0.20 同 profile 历史恢复（2 PASS，EXIT 0）**：带真实原生 A+B 未答的旧未验收 review
  自动核对后恢复 waiting，已明确人工验收的旧 done 与其 execution/version/history/handoffs 完全不变，零自动模型调用。
- 独立 Chromium 全量 UI fixture PASS（37 次写入、5 次合成派发，无模型调用），安全 Markdown PASS（零外部网络请求）。

正式实际双宿主测试的包：`dsh-taskboard-1.0.20.tgz`，18 个运行文件与源码逐字一致，147048 bytes；
SHA1 `a878681c31c03ade1a1883641007a114db9b972a`；
SHA256 `1c2fd8f7bf8033cdc3620f6018af9726764cd3d462e120c2374eeddc4695ae61`。
未在用户 Windows 桌面/Electron 真机、真实模型账户或未列出的宿主版本执行测试；
Desktop 验证使用真实官方匹配版本鉴权模块与独立模拟壳转发，非 Windows 壳实测。

## 复验方式

对每个已安装的固定官方宿主分别设置 `DSH_TEST_CLI` 为对应 `@deepseek-ai/dsh/lib/bin.js` 绝对路径，
`DSH_TEST_DESKTOP_AUTH` 为同版官方 `@deepseek-ai/dsh-host-authentication-desktop/lib/index.js`，
`CHROMIUM_PATH`、`DSH_TEST_CHROMIUM` 为独立 Chromium 路径；在源码目录运行（以下 Linux shell）：

```sh
npm pack --ignore-scripts
node --test tests/store.test.mjs tests/native-wait.test.mjs tests/execution.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs
node --test tests/desktop-forward.integration.test.mjs
python tests/frontend-ui-smoke.py
python tests/markdown-render-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-1.0.20.tgz
python tests/native-questions-smoke.py ./dsh-taskboard-1.0.20.tgz
python tests/native-deletion-smoke.py ./dsh-taskboard-1.0.20.tgz
# 在 rc.1 测试宿主使用对应的上一历史包，复验旧 review 恢复
python tests/native-questions-smoke.py --upgrade /path/to/dsh-taskboard-1.0.18.tgz ./dsh-taskboard-1.0.20.tgz
# 两版都安装的场景，复验同 profile 跨宿主升级/卸载重装
python tests/native-host-upgrade-smoke.py /path/to/rc1/lib/bin.js /path/to/rc2/lib/bin.js /path/to/dsh-taskboard-1.0.19.tgz ./dsh-taskboard-1.0.20.tgz
python tests/native-host-upgrade-smoke.py --lifecycle /path/to/rc2/lib/bin.js ./dsh-taskboard-1.0.20.tgz
```

---

# v1.0.19 等待用户回复与原生跨轮问答

基线用户 GitHub main dc1ed6fc6ef4a4489f3dc8f6781e7b850063b526，与正式 v1.0.18 源码包 34/34 文件逐字核对。
用户选定：对话中原生提问/审批，以及本轮已结束但官方原生问题未答，都留进行中显示等待用户回复；
普通自然语言最终问句仍待验收，用户判断通过或返工。此版本不改变 DSH preset、模型和实际用户 Prompt，不额外请求模型。

## 实现与安全边界

- 当前轮仅依据真实配对 pauseId/官方 state.pendingInput 中 question、approval 且精确原任务轮次判等待。
- timed 原生问题按真实 tool/call、tool/result pending、官方 userQuestions.active/settled、消息 source.kind=user-question-reply、
  callId/message.id 和独占的相关轮次建立持久证据。PTC 子调用按根 call ID 和实际 subCallId 验证。
  保持同原任务执行 UUID、session 和原 turn，单独记录 relatedTurns；没有任何新的看板发起请求。
  已答一个而还存在自己的其他未答问题，或相关后续轮新提问时，仍继续等待；
  所有自己的问题已结清且最后相关真实轮次成功、实际模型及归属核实，才能进入待验收。
- 精确迟答与独立普通聊天区分。混入其他输入、错误 call ID、问题记录/模型/日志无法核实时不能自动验收或重派发。
  原生等待中不允许编辑、删除、提前验收或重复启动。只在原任务仍有已证明活动的原本轮次时保留精确取消；
  原轮结束或续答新轮次在原 DSH 会话处理。真实安全可见文本按 attempt/turn 保存，隐藏推理与原工具参数不进入交接。
- 原 schema 保持兼容；旧未人工验收的错误 review 有真实未答证据时恢复进行中，完成的 done 原状态历史不变。
  没有确切执行请求的旧手工卡不再仅凭同会话某轮结束自动通过，可以由所有者明确流转。
  现有返工、人工验收、普通文本提问、模型/思考选择、删除任务不删会话、SSE/界面刷新保持。

## 验收

所有验证在独立 Linux x64、Node 24.24.0、官方固定 DSH 0.4.0-rc.1 与 Chromium、本地确定性合成模型、
完全临时 DSH_HOME/profile/workspace 运行。没有真实用户项目/设置、API 密钥、外部模型调用或用户 Windows Electron 实机。
- **100/100 Node PASS**：59 个 store、12 个纯日志原生问答 proof、29 个执行/宿主鉴权/客户端测试。
  原 native 归属、同轮/跨轮、多个问题、精确消息及顺序、PTC 根/子 call 映射、无关/混合输入、错误身份、模型不一致、
  缺日志/投影、失败取消、旧数据兼容、全局排他、CAS、回滚、重启、handoff 每轮不覆盖和历史原有功能回归。
- 官方 Desktop 认证及流式转发 **4/4**；Chromium UI 全量 **PASS**：37 次历史 HTTP 写入/5 次合成派发，
  新增 native 等待验证零写入/零模型派发，状态、真实安全题文字、已结清不显示、原生会话打开、
  旧任务保护与多个相关轮次 handoff 及 360px 布局。Markdown **PASS**，危险 HTML/链接不执行、零外部请求。
- **真实正式 TGZ 原生问答专项 PASS**：使用官方原生问答与测试专用 opt-in timed preset。
  A+B 两 distinct call IDs 超时，原 turn1 completed 且 native state idle/pendingInput 空，实际看板仍为 doing/waiting、
  两真实问题可见；完整 Host 停机→重启，cold projection 保留两个问题，无模型重新提交；原生答 A
  得真实 message.id/turn2，仍等待 B；独立手工 turn3 不计入任务交接或关联轮次；答 B 的 turn4 再产生原生 C，
  仍 waiting；答 C 的 turn5 完成才进入 review、nativeWait settled，relatedTurns 精确 [1,2,4,5]，
  原 attempt ID 不变；真实最终 handoff 完全匹配，重复原生答复返回 false、刷新无重派发。
  shipped 默认 legacy blocking ask 真实 Chromium 答题在同 turn1 内恢复，审批也经原生允许一次按钮同轮继续；
  普通自然文字明确要求答复仍正常 review，之后独立普通会话输入不覆盖原交付。最终全 Host 重启保持真实状态、
  已结清记录和所有 handoffs，独立官方 durable JSONL 核对准确 request UUID、answer call/message IDs 与 turn。
  PTC 映射另由 pure replay unit 验证，未宣称真实宿主 PTC 专项。
- **完整真实原生执行回归 EXIT0**：原 SSE/全高布局/断线恢复/草稿、验收、返工、重开、重试、取消等保持。
  原生问答取消真实官方 aborted、任务 canceled/doing，不误 review。10 条实际原始 durable 用户消息每UUID恰一次，
  原始标题/用户 Prompt/返工意见逐字一致，无隐藏附加指令；完整重启无重复派发。
- **v1.0.18→v1.0.19 真实同 profile 安装升级 EXIT0**：旧正式版本实际产生带 A+B 未答问题的一张待验收和已人工验收任务，
  完全停止后原版卸载、同名新版安装、重启，旧 unapproved review 的真正冷 projection 恢复 doing/waiting、
  原 attempt/turn 不变；已完成任务原 execution/version/history/handoffs 完全不变，无自动模型调用。

正式 TGZ 18 个运行文件与源码逐字一致：dsh-taskboard-1.0.19.tgz SHA1
e6b42bc7114711a746cadacb0971439333898601，SHA256 a96f827660ab86961c0b4b16af9598b9e5ab78213e9ab0979975a679a23ecb1c。

复验：安装固定官方运行时及 Chromium 后，运行 scripts：

```sh
node --test tests/store.test.mjs tests/native-wait.test.mjs tests/execution.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/markdown-render-smoke.py
python tests/native-questions-smoke.py ./dsh-taskboard-1.0.19.tgz
python tests/native-questions-smoke.py --upgrade /path/to/dsh-taskboard-1.0.18.tgz ./dsh-taskboard-1.0.19.tgz
python tests/native-execution-smoke.py ./dsh-taskboard-1.0.19.tgz
```

---

## 历史版本验证记录（对应各自 Git 提交）

# v1.0.18 仅删除任务

用户仓库 main `65b4ddc4462e0d8df1c3a15930e0bb1d11aa1d08` 的基线 34/34 文件与正式 v1.0.17 源码包逐字一致。
本版按用户明确要求关闭此前的会话删除，仅保留详情/编辑中的任务删除入口和确认。
确认框仅说明永久删除任务及其看板记录、此操作不删除关联会话/聊天记录，无关联会话删除选项。
当前客户端 DELETE JSON 仅 `{version}`，兼容旧无勾选请求；任何旧客户端发送 `deleteSession:true` 均拒绝。
宿主不再注入会话持久化服务用于删除，也无 DSH 会话删除、归档、重启解锁或旧预约恢复执行代码。
唯一删除事务为本机 owner 的版本约束 SQLite task-only remove；共享会话及普通热闲置会话不会被改动。
真实任务正在执行、等待、待核实结束或无可信执行证据的旧进行中状态仍禁止删除。
保留 schema v2 与原删除预约/退休记录，旧 pending/uncertain 卡仍冻结而不自动继续会话操作；
若用户重新确认仅删任务，增量审计表记录旧删除意图已放弃，原预约和其他记录不改写，不推断或重建其原会话。

验证在临时 Linux x64、Node.js 24.24.0、真实官方 DSH 0.4.0-rc.1、Chromium 和本地确定性模型环境，
不使用用户真实 profile、项目、API 密钥或外部模型；未在用户 Windows Electron 实机执行。
- Node **82/82**（store 53/53、执行/宿主/原生 client 29/29），包括严格不调用任何 native 会话服务的 Proxy 断言、
  旧 true 请求拒绝、版本与所有者鉴权、双重提交、旧 schema/预约行保留和显式放弃的事务一致性。
- 真实官方 Desktop HTTP 认证与流式转发 **4/4**；独立 Chromium UI **PASS（37 次写入、5 次合成派发）**：
  详情/编辑确认无会话选项、精确请求体、原会话保留、共享/无关联、旧 pending/uncertain/failed、
  取消、版本冲突、丢失响应及自动 GET 恢复、草稿、窄窗和之前全部功能。Markdown **PASS**，零外部请求。

- **正式包真实原生删除专项 EXIT0（8 PASS）**：详情与编辑的真实确认无会话选项、请求仅 `{version}`；
  取消无写入；直接删热的手工会话关联任务/已完成或已取消自动任务，不重启，独立官方
  session/list、session/state、session/events 的真实历史与状态原样保留。共享会话两卡各删不影响会话；
  无关联正常删；正在等待且存在独立手工排队消息的会话由 DSH 继续持有、对应队列和消息均不改动。
  真正运行中的本卡任务和不确定执行仍保护；旧 true 返回400，旧 false 兼容，重复/陈旧版本/伪造关联/跨工作区拒绝。
  完整宿主重启后所有预期会话历史原样，已删任务不复生，仅6次明确本地合成调用，删卡/重启未发模型。
- **完整真实原生执行回归 EXIT0**：原全高/SSE/断线恢复/滚动草稿、验收、反馈返工、重开、重试、取消、
  Markdown、真实完整重启等流程全部通过。独立官方 durable user/message 精确10条，每UUID一次、逐字一致。
- **v1.0.17→v1.0.18 实际官方同 profile 安装升级 EXIT0（4 PASS）**：使用正式旧包及其已安装 BoardStore，
  停止宿主后构造合成的 uncertain-present、pending-missing、retired 三种旧历史记录（一条真实本地合成消息，无 native 删除）。
  更新后保留 schema2、旧 card body、审计、预约与退休记录逐字一致，新增弃置审计初始为空，未创建遗失会话。
  旧 pending/uncertain 不能编辑/执行/true 删除；从真实界面显式仅删卡后，旧预约/退休记录不改写，
  两条弃置标记确切保存，已存在的原会话及消息仍在，缺失/已退休会话未重建，原不确定 ID 不重新绑定。第二次实际完整宿主重启保留原聊天历史、弃置及退休审计，没有任务/会话复生、没有自动模型派发。

正式包 `dsh-taskboard-1.0.18.tgz` SHA1
`f71f5697f15aca1724320174015b130035aae8e7`，SHA256
`a62ee8f5a06c886536c638233b09a13c2a21cb9060b481b5c82124a035413861`。

---

当前版本复验（预先安装官方固定运行时及 Chromium）：

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/frontend-ui-smoke.py
python tests/markdown-render-smoke.py
python tests/native-deletion-smoke.py ./dsh-taskboard-1.0.18.tgz
python tests/native-delete-upgrade-smoke.py /path/to/dsh-taskboard-1.0.17.tgz ./dsh-taskboard-1.0.18.tgz
python tests/native-execution-smoke.py ./dsh-taskboard-1.0.18.tgz
```

## 历史版本验证记录（仅对应历史 Git 提交，不代表当前功能）

# v1.0.17 删除任务及可选删除会话

基线用户仓库 main `17c709b5a73ef433a3133199e873bf3de028f47e` 的 32/32 源码文件与原 v1.0.16 源码包逐字匹配。
正式包名 `dsh-taskboard@1.0.17`，原生 DSH 0.4.0-rc.1，SQLite 由 v1 无损增量升级到 v2。
全部测试在独立 Linux x64、Node.js 24.24.0、Chromium、临时 DSH_HOME/profile 与本地确定性合成模型中运行。
没有用户真实项目/配置、Windows Electron 实机操作、外部模型或真实费用。

## 实现及宿主边界

详情及编辑中的删除按钮共用明确确认；有关联会话时显示标题与 ID，勾选框默认不勾，
无会话不显示选项。取消确认无请求。默认仅永久删除任务及其审计/交接记录、保留 DSH 会话；勾选才使用官方
`workspaceRegistry.deleteSession(sessionId)`，严格验证所属工作区、全局任务关联独占、不可含子代理/侧边会话、
原生当前活动、不存在排队、历史无未闭合执行及会话身份。
运行中/不确定任务不允许从两种范围删除；所有者本机同源鉴权不变，模型和 Agent 工具没有新删除权限。
SQLite 即时事务保留预约、会话创建时间和版本，冻结相关发起执行/编辑等写入，跨工作区关联守卫，
删除确认后原子退休该会话标识并删除任务；未知结果保留任务和锁，需用户再次明确勾选核对，不自动重试。

**官方 RC1 热会话限制（已实测）**：官方永久删除 API 删除根和侧边/子代理后代，会停止其持有者，
不提供原子 require-idle；普通 API 会话创建/恢复时仅返回 Agent，没有向插件提供 AgentHandle 的独占 disposer，
其官方 workspace/session-stop 监听也只取消运行中普通 Agent，未释放闲置 holder。
前期实际调用返回错误，独立官方 session/list、session/state 均确认原会话仍存在，active=true、running=false、
空队列，任务保留待核验。正式版提前拒绝这种热闲置会话且不改变任务状态，说明完全退出并重启 DSH、
不要打开/继续原会话、回看板重新勾选确认，或取消勾选只删卡。冷会话真正通过官方 API 删除。
不越权操作内部 scope 或直接删除文件。原生异步校验和删除不是跨服务原子性的；操作期间不应同时在其他窗口继续目标会话。

## 本版验收

- Node 回归 **86/86**，其中 store **54/54**：SQLite v1→v2 既有行和事件保留，旧版 fail-closed；
  独占、预约/退休、两连接同时关联/删除竞争、CAS、确定失败/不确定恢复、错误回滚和实时变更通知。
  执行测试核对两种删除范围、版本/双击、运行/冷队列/活动/派生树/工作区/存储故障、会话身份与响应丢失、
  保留锁和显式恢复，所有者同源及 Agent 原权限回归。
- 真实官方 Desktop 认证流式转发 **4/4**（含未明确结束的旧进行中卡片删除拒绝、后续合法状态仅删任务、外域拒绝）。
- Chromium 独立 UI **PASS**（36 次写入、5 次合成派发）：详情/编辑同一确认、默认 false、无会话隐藏、
  取消保留草稿、共享拒绝/更改范围、独占会话选择、stale/failed/uncertain、安全处理响应丢失及 GET 断线，
  重试强制确认原范围、窄屏（360px）、原验收/派发/同步功能。Markdown **PASS**，零外部请求。
- **真实正式 TGZ 原生删除专项 EXIT0（11 PASS）**：普通独立任务删除及取消确认零写入；编辑入口默认未勾删除任务保留
  真实人工会话；运行/等待/队列均拒绝、取消完成后热闲置提示且卡及会话原样保留；真实普通 fork 独立保留；
  另一工作区和错误标识/陈旧版本校验；完整重启后官方 passive session/state 证实目标 cold、版本不变。
  真实界面勾选删除已取消/正常完成任务的原会话与原手工会话，独立官方 session/list 中消失，
  session/state 明确返回 not-found；共享同一会话两张卡勾选拒绝，未勾只删一张且保留会话，余卡变独占后并发
  两次 DELETE 恰好一次成功。第二次完整宿主重启已删会话不可再访问、预期卡片和其他会话原样保留，且全过程
  仅6条明确合成模型调用，删除/重启没有新增模型调用。
- **完整真实正式 TGZ 原生执行回归 EXIT0**：旧全高布局、SSE/断线恢复/滚动草稿、验收/返工/重开/重试/等待取消、
  实际 Markdown、彻底重启均通过，独立官方 durable user/message 核验10条，每 UUID 恰一次、逐字相同。
  本版严格拒绝旧 manual doing 状态直接删除，历史测试的合成占位卡先合法移回待办再清理。

- **真实旧 v1.0.16→新 v1.0.17 同名升级 EXIT0**：在官方临时 profile 中安装真实旧包
  （SHA1 `90b29aa23a6aa4860a48a904eaca49121dff2559`），真实建立有合成历史的关联会话与另一张旧任务。
  完全停止宿主，CLI 卸载旧包、安装新版同名包，整个原数据库保持不变；启动新版 schema 1→2，
  原 SQLite card body 和事件逐字相同，原会话仍可官方查询且未唤醒模型；从新版真实界面明确勾选删除旧关联冷会话，
  独立官方 session/list 与 session/state 核实已不存在，另一张旧任务仍在。

包校验：`dsh-taskboard-1.0.17.tgz` 17 个运行文件均与交付源代码字节匹配，SHA1
`5da97301f8d39354ad6ad3958e82cdd1dbd311e6`，SHA256
`d6a1a4b26347755797c2ee906875ec15f2eef71893148929eade6cee6a3e1578`。

## 复验

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-deletion-smoke.py ./dsh-taskboard-1.0.17.tgz
python tests/native-delete-upgrade-smoke.py /path/to/dsh-taskboard-1.0.16.tgz ./dsh-taskboard-1.0.17.tgz
python tests/native-execution-smoke.py ./dsh-taskboard-1.0.17.tgz
```

---

# v1.0.16 改名 dsh-taskboard，原 profile 数据无损接续

开发前读取 GitHub 固定提交 `908a2a37f5ea70b19567d7516134655bba12dfc0`（v1.0.15），
与上一交付 31/31 文件逐字节一致。新版真实 npm package 与 Host 和 Client module identity
为 `dsh-taskboard`，bundle 插入新 row ID；原 stable panel ID、业务 API、工具命名和
`profileDir/taskboard-studio-data/board.sqlite` 完全保持，SQLite schema v1 不变。
不迁移/复制/改写数据库；不读取其他插件的文件。新 Host 发现旧依赖或旧 bundle 被选择、
或本次启动曾加载旧包时，只提供 owner-local readiness=false 状态及操作提示，
不打开 SQLite、不注册业务路由、工具、监听器和执行服务；旧宿主继续工作。
新客户端仅在确认新 Host ready=true 后挂 iframe；相同 stable panel key 上优先旧默认 priority=0，
新模块 priority=10，旧新同时注册时只出现一个原生入口，卸载旧后新模块获胜。
正式改名必须停止同一 profile 的所有宿主、卸载旧包、安装新包后完整重启。CLI 的 manifest 操作锁
不是跨进程长期执行互斥，因此不声称可在另一个仍运行旧代码的独立宿主上安全热替换。

## 官方源码及同名风险

官方固定 `a27af8b`：
- 本地固定 npm 0.4.0-rc.1 实际实现（官方 `dsh-app-boot` 的 profile 代码、
  `dsh` 的 profile-boot、`dsh-plugin-manager` 的 add/remove bundle 代码）显示 profile 路径不依赖 bundle name，direct dependencies、selected bundles 及
  startedBundles 验证身份。旧包卸载操作不涉及本项目 SQLite 业务目录（实际迁移测试见下）。
- 官方客户端 slot 按 key/id 去重、较低 priority 胜出；实际旧 v1.0.15 客户端和新客户端使用官方
  已构建 SlotCore 两种注册顺序都仅旧优先一个入口，移除旧后唯一新入口。
- [cloader 的固定 package.json](https://github.com/cloader/dsh-taskboard/blob/994b1d9ded5c53c9cfea7fcee2679370d0ca7e5a/package.json)
  也使用 `dsh-taskboard`，其 [原实现](https://github.com/cloader/dsh-taskboard/blob/994b1d9ded5c53c9cfea7fcee2679370d0ca7e5a/src/index.ts)
  与本项目是不同存储方案。官方同一 profile 的单一依赖键不能同时管理同名两个来源。
  用户必须确认已有同名包来源并自行选择；本项目不读取其 JSON 账本、资源或其他路径，不自动移除第三方。

## 本版测试

独立 Linux x64、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
临时 profile、工作区及本地确定性合成模型，无用户实际项目或外部模型。

- Node **72/72**：旧 direct dependency、selected、started 检测并阻断新读写与注册；不创建 DB，
  损坏 manifest 同样阻断，验证原数据及无关目录不动；新 status owner/local 权限、
  客户端仅明确 ready=true 挂载（blocked/错误/网络失败无 iframe、无桥写入）。
  新旧 client module ID 与 slot 去重验证；原业务状态、数据库、执行、实时通知、反馈去重全部回归。
- 官方 Desktop HTTP 流式认证 **4/4**。独立 Chromium fixture **PASS（退出码0，27次写入、5次模拟派发）**：
  原看板全高、自动同步、异常恢复、草稿与焦点、验收/返工及原所有流程保持。
  Markdown Chromium **PASS**（危险内容不执行、零外部请求）。

- 正式新名 `dsh-taskboard@1.0.16`、官方 DSH 0.4.0-rc.1 + Chromium 实际安装与原生 gate
  `ready:true` 启动，普通整套回归 **EXIT 0**。三档原生 iframe 满高、真实 SSE/鉴权/断线及
  GET fallback、独立滚动和编辑草稿、验收/反馈/重开/重试/等待取消、全宿主重启均通过；
  独立真实官方 durable user/message 核验10条，每UUID一次，逐字匹配，无外部模型。
- **真实旧名→新名跨包迁移完整 PASS。** 同一隔离 profile 安装实际旧 v1.0.15 TGZ
  （SHA1 `dab30a9dfdad227e34b95ed7432d11efd3287f45`）。旧-only 实际看板可用、新 status route 不存在。
  默认 Web 启用 HMR（实际观察官方管理器可动态卸载）；独立禁用 HMR 的迁移 fixture 中，
  正式运行宿主移除 RPC 返回真实 stop-profile 且 manifest 不变。支持的升级流程一律先完整停止同 profile 宿主。
  在旧版真实创建已完成、待验收（真实反馈、部分清单）、失败/取消、待办、多条正式关联会话；
  用旧版实际已安装 BoardStore 离线模拟另一个未提交的待核验请求（保留确切执行 UUID、不伪造接收/模型轮次）。
  旧名重启时待核验原状态与版本保持，五条实际官方持久化旧请求每UUID一次。
  真 CLI 同 profile 加入新包后双装启动，新 package readiness=false，唯一旧面板/旧 API 仍可正常读取，
  新包不创建执行；原所有 SQLite body、审计事件、版本、关联会话ID均不变，无新增模型。
  真 CLI 停止后移除测试新包及旧包，依赖/已选 bundle 名移除，旧 SQLite schema、全部原卡片 body 和
  审计 rows 原样保留；安装新版新名称后同一 profile 重启，`ready:true`，新原生面板实际可用，
  所有状态/版本/反馈交接/核对状态/会话ID/旧待核验 UUID 与旧版完全一致，
  原真实 DSH 关联会话可打开且已知真实回复可见。独立合成“其他插件” ledger、template、asset
  的 SHA256 前后一致，未扫描真实 cloader 资料。旧版5条官方消息原样且无新增。
  普通回归及迁移均没有外部模型请求；未运行用户真实 Windows Electron 外壳，也未操作用户现用 profile。

包校验：最终 TGZ 的 17/17 运行文件与源码逐字一致，SHA1
`90b29aa23a6aa4860a48a904eaca49121dff2559`。

## 复验本版

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-1.0.16.tgz
python tests/native-package-rename-smoke.py /path/to/dsh-taskboard-studio-1.0.15.tgz ./dsh-taskboard-1.0.16.tgz
```

官方 Desktop 专项及隔离环境准备见历史验证记录。

---

# v1.0.15 实时同步与满高度看板

开发前读取 GitHub 固定提交 `f0e9458f5092f659c3f5cddcc676ca0ac002a2b1`（v1.0.14），
与上一交付 31/31 文件逐字节一致。主刷新按钮与常态同步时间移除，
仅网络失败/执行错误仍有提示；模型目录和详情清单的异常恢复入口保留。
四列自适应剩余视口高度，各列内容独立竖向滚动，窄窗横向滚动，空状态与折叠卡保持42px。

## 实时同步技术依据

官方固定源码 [Web Server 子系统](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/subsystems/web-server.md)
明确 route 可保持 HTTP SSE 输出并绕过 SSE 压缩；[Desktop scheme](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/desktop/src/main.ts)
支持 streaming，[HTTP forwarder](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/desktop/src/web-document.ts)
转发认证请求和 response.body。实际新增 owner-only SSE watch，固定 change 标记不包含卡片内容，心跳/断线重连、
关闭/隐藏停止订阅，最多16个连接、缓冲压力下关闭；提交后通知（读、无变化、未提交/回滚不通知）。
认证同源自定义读标头；真实快照仍走既有版本与权限检查。浏览器可见时每约1.5秒补偿条件 GET
（合成任务状态证明、外部 SQLite 进程、工作区/会话元信息变化也可同步），未变化仅返回 revision。
串行、超时与退避、无模型调用、不自动派发；用户操作期间不会应用并发旧读或重建正在拖动的卡片。
按稳定键更新实际有变化的节点，保留展开、滚动、搜索、详情草稿和编辑冲突保护。
SQLite schema 保持 v1；待执行查询不加载完整历史。未修改或安装上游 DSH。

## 本版测试

独立 Linux x64、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
临时 profile、工作区、本地确定性合成模型，无用户真实数据或外部模型调用。

- Node **69/69**（store 46/46）：post-commit 通知、回滚/空操作不发通知，另 SQLite 连接版本变化可见；
  轻量 pending 查询不加载历史；认证 watch 仅固定失效事件，未认证或非同源标记拒绝。
  条件快照未变化不调用完整 listAll，创建/修改/删除及 workspace/session 标题变化更新版本。
  原任务状态机、去重、权限及纯模型消息回归。
- 官方 Desktop 实际 credential-provider + loopback HTTP **4/4**；模拟正式 Desktop 源头转发，
  真实流式读初始及提交后第二条 change 帧，不合规凭据/标记拒绝。此项不是用户真实 Electron 运行。
- Markdown Chromium **PASS**：危险 HTML/链接/图片不执行，零外部请求。

- 独立 Chromium 完整 fixture **PASS（退出码 0，27 次业务 HTTP 写入，5 次模拟派发，无真实模型）**。
  /watch 不可用（模拟404）条件 GET 保底、外部新增/修改/移列自动显示，稳定 DOM 与滚动、展开、
  详情反馈草稿、编辑数据不丢，旧版本和未确认清单写入仍保护，网络故障/断线自动恢复。
  实测 1200×740、1200×520、820×600、760×420、360×740、360×440 六个窗口，
  四列满高、窄窗横向独立浏览、无整页溢出、折叠卡/空态42px。长列滚动及真实拖放、原所有功能回归。
  专门回归同一离屏聚焦卡被外部改变、标题节点真实重建，焦点/展开/scrollTop=0 保持、不跳入视图。
  额外通过模拟 document.visibilityState 为 hidden + 真实 visibilitychange 事件覆盖暂停分支：
  隐藏2.6秒零 GET、零写、焦点/online 也不恢复；恢复 visible 后1.2秒内 GET 并显示外部新增任务。
  此可见性分支为 headless fixture 模拟，不声称真实 Windows 窗口隐藏测试。

- 正式官方 DSH 0.4.0-rc.1 + Chromium，实际安装确切最终 v1.0.15 TGZ **完整 EXIT 0**。
  原生 iframe 1080×820、760×612、620×552 三档全部四列从工具栏铺满剩余高度、空42px，无 body 竖滚。
  已登录 iframe 的实际 SSE 200 event-stream 与自定义标头，经独立真实已授权流探针确认首帧及真实 owner
  持久化提交后的下一 change 帧；无认证/标头拒绝。外部任务创建、状态/Prompt 更新自动显示。
  对实际 GET 请求模拟传输失败：旧卡保留、禁写、恢复网络后自动显示服务器的变化。
  另一真实同登录标签阻断 watch，认证条件 GET 仍自动显示外部新增和删除。
  32 余临时任务实际制造独立纵滚；同一已聚焦并展开卡外部变化重建，最初发现焦点导致跳滚，
  修正后严格验证两列滚动原位置100/60px保持±2px、列头/展开保持，对无关实时推送保留未保存
  editor 内容且精确保存。真实并发 owner 写入后的 checkbox HTTP409 与草稿回滚、真实清单、纯消息、
  反复重开、返工、失败重试、等待取消、安全 Markdown、完整 official Host 重启全部回归。
  独立读取实际持久化10条 model fixture user/message，每UUID一次、逐字匹配，无额外模型派发或外部费用。
  正式 Electron Windows 外壳未运行；Desktop认证的真实流式 HTTP 测试见上。

包校验：最终 TGZ 的 17/17 运行文件与源码逐字一致，SHA1
`dab30a9dfdad227e34b95ed7432d11efd3287f45`。

## 复验本版

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.15.tgz
```

正式 Desktop HTTP 专项及依赖准备见历史验证记录。

---

# v1.0.14 创建/编辑清单只录入文本，移除优先级界面

开发前读取 GitHub 固定提交 `01bb9a6233b8fe2e8eefd89df39a8ffe9ca11f4f`（v1.0.13），
与上一交付 31/31 文件逐字节一致。清单新建和编辑不提供复选框，只显示项目数；
原行的完成标志保留，新增行未核对，真实核对只能由详情交接中的待验收复选操作完成。
存储新建卡片额外防止旧客户端提前勾选，旧行和 SQLite schema 保持不变。
优先级搜索/筛选/表单/标签/元信息移除，原排序（SQLite 行创建顺序）未涉及此字段；
旧值和历史审计保留，仅显式旧 owner API 兼容，不参与新界面请求或 Agent 输出。

## 本版测试

独立 Linux x64 云端、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
临时 profile/工作区及本地确定性合成模型，不使用用户实际项目与凭据。

- Node **64/64**（store 42/42）：创建包含 done=true 的旧请求也全未核对；
  旧行读取不迁移，编辑原已核对行保留标志，新增项未核对；部分清单阻止提前验收，版本、状态、
  会话与真实执行全部回归。旧高/低值仍保留、不影响顺序，新的编辑请求不覆盖。
  旧高优先级任务的 Agent 工具视图无 priority；代理、执行服务及模型消息不依赖该字段。
- 官方 Desktop HTTP 认证 **3/3**；Markdown Chromium **PASS**，危险 HTML/链接/图片不执行，零外部请求。

- 独立 Chromium UI fixture **PASS（退出码 0，28 次写入、5 次模拟派发，无真实模型）**。
  新建两项仅文本与删除，显示 2 项，无 checkbox，发送的两项都 false；编辑既有清单同样无 checkbox，
  删除一个已勾/未勾行不会将完成标志错误移到后一行，保留的已核对行修改文字仍保留原标志，
  新增与旧文字相同的行仍 false；旧 high 值不因新界面编辑而覆盖，高/低不影响顺序、搜索，
  没有可见优先级控件或提交字段。原待验收实时勾选、完整性门槛、冲突和网络恢复、
  保留反馈草稿、布局与所有原执行/验收/返工流程均回归。

- 正式官方 DSH 0.4.0-rc.1 + Chromium 安装确切最终 v1.0.14 TGZ 后全量测试
  **PASS（退出码 0）**。实际新建/编辑只显示文本和删除，不含 priority 提交；
  两个新清单项都 false，只有待验收交接中的真实 checkbox 才进行核对。
  混合旧高/普/低三卡 UI 顺序始终为 API 返回顺序，无优先级筛选或标签，真实旧 API 并发更新
  不改变卡片顺序且产生真实旧版本409并正确回滚，保留草稿及既有历史 priority。
  实际勾选两个原项后编辑文字保留 true，新第三项 false；保存 2/3 阻止验收，
  真实待验收复选补第三项到 3/3，明确人工验收成功；另一卡 1/2。
  全宿主重启后已完成 3/3 只读、待验收 1/2 禁验收，历史字段不丢。
  独立官方持久化 **10 条 user/message** 每 UUID 一次逐字匹配，旧描述、验收清单、内部 ID
  未混入任何模型消息；原重开、纯反馈、重试、真实等待取消、Markdown、重启回归全通过。
  未运行用户真实 Windows Electron 外壳，无外部模型费用。

包校验：最终 TGZ 的 17/17 运行文件与源码逐字一致，SHA1
`4da7fcbea8b4601c20a19d7f341209f26f079489`。

## 复验本版

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.14.tgz
```

正式 Desktop HTTP 专项和环境准备见历史验证。

---

# v1.0.13 详情交接中的可勾选验收清单

开发前读取 GitHub 固定提交 `1fec5dc1a11471ead575cd63302b7432b6e8cdf7`（v1.0.12），
与上一交付 31/31 文件逐字节一致。仅前端清单显示与保存交互有改动，现有 owner PATCH 已能以
版本校验原子保存原始清单并阻止未完整验收，后端、数据库 schema、会话和派发规则无修改。

## 本版测试

独立 Linux x64 云端、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
临时 profile/工作区与本地确定性模拟模型，不使用真实项目、凭据或外部模型。

- Node 回归 **61/61**（store 39/39，含新增验收清单测试）：已保存的检查项逐项修改，
  部分勾选/取消勾选/全勾选、存在并发或迟到官方交接更新时的版本冲突、重启保留均通过。
  未全部核对时拒绝验收，也拒绝一次 PATCH 同时勾完并验收；全部保存后才能独立验收；
  无清单可正常验收。与实际执行、原会话、交接及历史分离，不额外派发。官方 Desktop HTTP 认证 **3/3**。
- Markdown Chromium **PASS**：危险 HTML/链接/图片不执行，零外部请求。

- 独立 Chromium UI fixture **PASS（退出码 0，25 次写入、5 次模拟派发，无真实模型）**。
  清单在 Agent 回复之后、反馈/验收之前；只允许待验收时勾选其它状态只读。真实界面控制发出准确
  `{version,checklist}` 的复选请求，未确认先显示旧值，保存中禁用全部复选和验收入口、
  第二次尝试不会发重复请求。模拟版本409、未提交网络故障均刷新真实数据且保留反馈草稿；
  已明确存储成功而后续 GET 失败时保留确认的值并禁止验收，详情内刷新后恢复。
  未全选禁止验收，拖 review→done 聚焦首个未勾项不打开编辑器，全部已保存才能明确点击验收。
  之前布局、Prompt、执行入口、返工及安全回归通过。

- 正式官方 DSH 0.4.0-rc.1 + Chromium 安装最终 v1.0.13 TGZ完整验收 **PASS（退出码 0）**。
  用户实际创建两项清单，待办只读，明确启动并正常执行后，交接内显示原有两项和进度。
  实际 HTTP PATCH 勾选后即时持久化，刷新读回部分状态；另一真实 owner 客户端修改优先级，
  旧版本 checkbox PATCH 收到真实409，回滚勾选、保留并发修改及未发反馈草稿。
  重新勾全、取消/再次勾全均立即保存并按完整性控制人工验收按钮，显式确认才完成。
  第二个任务保持部分勾选，完整官方宿主重启后全勾的已完成任务只读、部分勾选的待验收任务仍不能验收。
  全程清单操作零模型调用；独立核对真实官方持久化 10 条 user/message 逐字匹配，每 UUID 一条，
  无验收清单或旧描述混入，正常执行、启动/拖动、等待/取消、重开、纯反馈、失败重试、Markdown及重启均回归。
  未直接测试用户 Windows Electron 外壳，全部模型请求为本地合成、无外部费用。

包校验：最终 TGZ 的 17/17 运行文件与源码逐字一致，SHA1
`020ef89501271fd12de2667cdd986b2382d72bf2`。

## 复验本版

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.13.tgz
```

正式 Desktop HTTP 专项和环境准备见历史验证记录。

---

# v1.0.12 详情内执行入口

开发前读取 GitHub 固定提交 `8a1d36148ca7568a101135dae7dd7384a7c075c4`（v1.0.11），
与上一交付 31/31 文件逐字节一致。本版仅调整前端开始、重试、恢复核验等入口的位置；
不改执行服务、存储、数据库 schema、状态迁移或任何派发内容。

## 本版测试

独立 Linux x64 云端、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium；
临时 profile/工作区和本地确定性合成模型，不使用用户实际数据或外部模型。

- Node 回归 **59/59**，官方 Desktop HTTP 认证 **3/3**。执行与存储层保持原样，
  状态、返工、精确消息、原会话、去重、权限限制全部原回归通过。
- Markdown Chromium **通过**：危险 HTML、链接、图片不执行，零外部请求。

- 隔离 Chromium UI fixture **PASS（退出码 0，18 次 HTTP 写入、5 次成功模拟派发，
  另外一次故意的启动失败，无真实模型）**。卡片无开始/重试/恢复/填写意见快捷；
  详情执行 Prompt 区依法显示动作，运行/待验收隐藏；明确启动、重试、恢复核验和错误提示均可访问。
  保存模型不可用时显示详情错误、零 bridge 调用；模拟延迟忙状态禁用重复点击；故意失败后保留待办、
  显示详情错误，按钮恢复可明确重试。首次待办拖动仍直接启动；已执行的重开待办从详情点击开始或
  拖动只聚焦反馈，原验收、返工、取消、卡片布局、原始 Prompt 及搜索完整回归。

- 正式官方 DSH 0.4.0-rc.1 + Chromium，安装确切最终 v1.0.12 TGZ 后完整测试 **PASS（退出码 0）**。
  展开及折叠卡确实无执行快捷；详情普通开始与两次真实本地合成失败重试成功，首次派发后详情保持打开，
  正常待验收/真实等待时按钮隐藏；不恢复旧状态流转区。拖入进行中仍真实首次派发，完成重开回待办，
  详情开始和拖动只聚焦意见，监听零写入、零额外模型；提交意见才在原会话新请求，真实完成后待验收。
  重启数据、会话和日志保持；10 条独立官方持久化 user/message 每 UUID 一次、逐字精确，
  无旧描述、无额外模板；安全 Markdown、正常验收/返工/失败重试、等待与真实取消全部回归通过。
  断线恢复核验入口在上面的 Chromium fixture 验证，本次未特意在正式宿主构造真实断线；
  未测试用户真实 Windows Electron 壳。无外部模型调用和费用。

包校验：最终 TGZ 的 17/17 运行文件与源码逐字一致，SHA1
`a692d7c762534bb0c378c8d9743a979c30546aad`。

## 复验本版

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.12.tgz
```

正式 Desktop HTTP 专项与测试环境准备见之前版本记录。以下是上一版历史验证。

---

# v1.0.11 重新打开返回待办

开发前读取 GitHub 固定提交 `a04dabfaef73a17c7ee72446d38690d4a62e4ddb`（v1.0.10），
与上一交付 31/31 文件逐字节一致。本版只修改重新打开的目标列与对应启动入口，
数据库 schema v1 不变；不移动旧版已经在进行中的卡片、不改会话与历史。

## 本版测试

独立 Linux x64 云端、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium。
所有测试使用临时目录、合成模型或模拟数据，不连接用户的真实项目、原生 Windows 客户端或外部模型。

- Node 测试 **59/59**：独立重新打开只允许 done→todo，拒绝 done→doing、联合编辑和 stale version；
  验证原 execution、session、handoffs、comments 与历史前缀保持完全一致，只有状态、版本、更新时间和
  新的重新打开审计事件变化。拒绝已完成或已正常执行任务直接开始/重试/恢复或通过通用 PATCH
  提前进入进行中。重启仍待办，输入非空意见才原会话产生唯一新返工请求，纯反馈原文。
  旧 doing+finished 和 todo+finished 无迁移，允许旧 doing 卡明确拖回待办。原状态和提示词全部回归。
- Chromium UI fixture **通过（退出码 0，18 次 HTTP 写入、5 次模拟派发）**：按钮与拖拽
  done→todo 只写状态，非法 done→doing 零写入；再次开始或拖入进行中只打开交接与聚焦必填意见，
  不提前移列或派发；旧 doing+finished 刷新保留原列，可明确回待办。布局、验收、返工和搜索继续通过。
- 官方 Desktop HTTP 认证 **3/3**；Markdown Chromium **通过**（危险 HTML/链接/图片不执行、零外部请求）。

- 正式官方 DSH + Chromium，实际安装最终 v1.0.11 TGZ：**通过（退出码 0）**。
  两种重新打开方式（展开卡片按钮、另一张已验收卡拖动）均回待办且不新增模型请求；
  原会话、execution 数据、交接、评论与历史前缀完全一致。真正 HTTP 监听证明再次点击开始/拖入进行中
  只打开反馈，零写入、零派发，空白禁用；直接 PATCH 做到进行中和裸 start 请求返回 409。
  明确提交反馈才在同一原会话独立派发并正常回待验收。未返工的另一张卡跨完整官方宿主重启保持待办，
  重启后点击开始仍只打开意见入口，不再发消息；现有正常验收、模型配置、真实等待、取消、失败重试、
  安全 Markdown、原始意见历史全部回归。独立读取官方 DSH 持久化 user/message 共 **10 条**，
  每个 UUID 恰好一条且逐字匹配，原任务首次 Prompt 未重发，旧描述未混入。
  无外部模型费用，真实 Windows Electron 外壳未直接运行。

包校验：最终 TGZ 的 17/17 运行文件与源码逐字一致，SHA1
`3498742ef677650b08bb2eec8da825ca6078b7c8`。

## 复验本版

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.11.tgz
```

正式 Desktop HTTP 专项与测试环境准备见上一版记录。以下为上一版历史验证。

---

# v1.0.10 仅标题和执行 Prompt、交接内验收/返工验证

开发前读取 GitHub 固定提交 `852d61012254ff13e213320957ac133a4d435694`（v1.0.9），
与上一交付 31/31 文件完全一致。本版隐藏任务原描述，限定新普通请求仅标题和非空执行 Prompt；
历史原描述仍保存；人工验收与返工入口收拢到详情交接区。保留原业务状态、真实会话、模型、
安全 Markdown 和纯反馈规则。不重写旧请求历史，不自动迁移或回发。

## 测试环境

独立 Linux x64 云端、Node.js 24.24.0、官方 DSH npm 0.4.0-rc.1、Chromium。临时 DSH_HOME、
profile、工作区及本地合成 LlmAdapter，未使用外部模型、真实用户数据或实际 Windows DSH。

### Node 58/58

- 新普通执行、明确失败/取消后新重试均仅冻结标题 + 非空 Prompt（空行间隔），旧描述非空、
  仅有旧描述而 Prompt 为空、用户后续编辑 Prompt 多种情形均无描述进入请求。
- 保留上一 SQLite v1 schema、原有描述字段及旧历史，不主动迁移、回填、删除或重写；
  用户改其他字段时仍保留旧描述。反馈返工及反馈失败/取消后重试保持只发原意见。
- 旧携带描述/旧模板的冻结请求：原 UUID 与快照保留。已证明接受时仅原请求核对、
  不追加另一个用户消息；尚未登记提交且未证明接受时标记未派发失败，只有用户明确新重试才新 ID
  和按新规则文本；已登记提交但缺接收证明时保持待核验并拒绝发送旧冻结文本，也不偷偷换 ID。
  合法新版未提交快照仍可同 ID 明确恢复。旧状态载入/刷新/重启本身不发消息。
- Agent 的 `studio_my_cards` 只返回自己关联的标题、执行 Prompt 与必要状态/检查项，
  不再披露不可见历史描述，也不会列出别的会话或项目。
- 原有数据库、工作区隔离、权限、模型验证、精确状态、取消归属、真实交接和防重复回归通过。

### 独立 Chromium：通过（退出码 0）

- 新建/编辑/详情/展开卡片不显示历史描述或说明字段；编辑请求没有 description 字段，
  旧值仍留在模拟存储中；旧无 Prompt 任务保持空值不回填。搜索只匹配标题和可见 Prompt，
  展开 Prompt 预览与详情一致。正常元信息、模型、42px 等高、卡片操作和安全 Markdown 保持。
- 待验收展开卡片无「人工验收」「退回返工」快捷按钮；交接聊天区域提供明确人工验收及返工反馈。
  拖 review→doing 只聚焦必填意见，拖 review→done 只进入详情验收焦点，无版本或状态写入；
  未发送反馈阻止误验收，未核对清单先编辑后返回，明确验收确认才真实写入完成。
  已完成仍可在卡片重新打开而不启动模型，已结束的重新打开任务通过详情反馈返工。
- UI 测试 15 次 HTTP 写入、5 次模拟派发，另含反馈原文/重试/取消等仍正常。无真实模型。

### 真实 DSH 原生 UI 集成：通过（退出码 0）

正式安装确切 v1.0.10 TGZ（SHA1 e5474313a4a3cc00be8e7a66a5f8f6f74643b877），官方会话控制器、真实模型选择、日志及临时 profile：
- 测试 fixture 通过 owner API 创建带历史 description 的旧形态任务；实际新建/编辑 UI
  请求无 description，搜索不匹配旧描述；旧描述存储未变，初次执行只标题或标题+Prompt。
- 仅交接区提供人工验收/修改意见，review 拖动只聚焦相应入口，不写状态；明确验收才进完成，
  重新打开后反馈仅同一会话的意见原文。
- 真实普通失败后重试不发历史描述；模型/思考等级、反馈失败后重试、官方等待与精确取消、
  聊天安全 Markdown、历史回复与原始反馈全部保留。
- 独立核对真实官方持久化 user/message: 10 条与预期输入逐字一致，每 UUID 一条；
  没有旧描述、模板或额外字段。重启数据与历史描述保留、无重复派发。

### 其他原安全回归

正式官方 Desktop HTTP 认证 3/3、隔离本地 Markdown 渲染（危险链接原文标签、无 raw HTML/图片加载、
零外部请求）继续通过。未运行用户真实 Windows Electron 壳。

## 复验

独立 Node 24.22.3+、官方 DSH 0.4.0-rc.1、pnpm、Python Playwright、zstandard、Chromium。
设置 `DSH_TEST_CLI` 指向独立正式 CLI `@deepseek-ai/dsh/lib/bin.js`，
`CHROMIUM_PATH` 或 `DSH_TEST_CHROMIUM` 指向测试浏览器。

```sh
node --test tests/store.test.mjs tests/host-policy.test.mjs tests/client-execution.test.mjs tests/execution.test.mjs
npm pack --ignore-scripts
python tests/markdown-render-smoke.py
python tests/frontend-ui-smoke.py
python tests/native-execution-smoke.py ./dsh-taskboard-studio-1.0.10.tgz
```

正式 Desktop HTTP 专项：

```sh
npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
mkdir -p /tmp/dsh-test-desktop
tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
```

`native-browser-smoke.py` 旧入口用于历史 v1.0.2，新版复用其中独立测试 helpers。
生产包不包含测试 fixture。真正网络模型由用户明确在其 DSH 发起任务时调用；本次没有外部模型费用。
