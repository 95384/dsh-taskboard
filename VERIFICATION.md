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
