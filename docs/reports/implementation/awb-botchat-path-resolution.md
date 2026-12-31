# AWB Bot Chat 文件识别与路径解析实施记录

## 发布完成记录：1.1.0

- 代码已提交并推送：`c6e9968`，分支 `eicoder/awb-botchat-path-resolution`；提交带Codex attribution。
- [代码PR #1](https://github.com/eicoder/orca-agent-web-bridge/pull/1) 已合并；main合并提交 `4489f70bc27f30112a03c6587a3990ba2625f0df`，没有绕过审核或CI要求（仓库保护规则、规则集、workflow、PR检查均为空）。
- 注解标签 `v1.1.0` 已推送，精确指向上述main合并提交；GitHub API读取标签版本为1.1.0。
- [GitHub Release](https://github.com/eicoder/orca-agent-web-bridge/releases/tag/v1.1.0) 已正式发布，非草稿、非预发布；附带 `orca-agent-web-bridge-1.1.0.zip`，1,644,015字节。
- 发布包SHA-256：`12b06b018213af68193192345b059039cc88713eca8f27f4ab670e3d8ac5c9f4`，与GitHub asset digest一致；ZIP目录检查不含node_modules、test-fixtures或.orca运行缓存。
- 插件Git标签安装渠道已更新，可使用 `orca plugin install eicoder/orca-agent-web-bridge@v1.1.0`；仓库无独立目录或商店发布流程，没有进行或宣称商店上架。未修改用户已安装插件配置，只有本轮验收使用的开发产物加载为1.1.0。

最终门禁：87/87自动化、兼容TS5.6.3类型检查、Release构建审计0发现和插件validate均通过；代码自审发现的正文更新后旧授权竞态已修复再跑门禁。真实宿主额外验证见release-host.json；真实状态截图及用户验收沿用上节记录。没有明确授权的真实发送测试会话，未执行真实上传/回填发送；原生选择取消、完整点击流程和深色交互仍明确标未新增实测，未将请求测试当作点击通过。既有敏感文件规则未接入面板直传的独立待办继续保留，当前解析目录不改变授权根或免除跨区确认，不构成本轮新增权限绕过。

此发布结果采用独立文档提交补记，已发布标签与产物保持不变；因此ZIP内实现报告属于发布前快照，仓库main中的本记录为最终状态。工作区生成缓存、构建ZIP及测试链接均按.gitignore留在本地，不进入Git；无意外备份或调试文件。最终工作区干净状态在提交本记录后核查并随worker_done回报。

## 正式发布检查：1.1.0（2026-12-31）

用户已确认功能和UI体验验收通过，授权发布。原最新版本为1.0.0-rc.6，无独立版本规范、package.json或CI workflow；依用户指定的向后兼容Minor规则确定1.1.0，更新manifest、CHANGELOG、中英使用和安装文档。GitHub账号具备ADMIN权限，main无分支保护、规则集为空；发布前远端main与本地基线同为709f3d4a4d06c142bb01e69286120a3998abfe7c。Git直连失败后仅通过本机已启用的系统代理完成fetch，不修改全局Git配置、不绕过保护。

文件归类：src中8个业务文件（含新增bot-path模块）与bot-path.test.ts均属本轮功能/安全/交互；manifest、CHANGELOG、README及docs/en、zh-CN使用/安装为版本说明；本报告及evidence/bot-path内JSON/PNG/测试日志为验收证据，未发现无关未跟踪文件或备份。`.orca/`为忽略缓存，`dist/`为忽略的可重建发布产物，不提交；`test-fixtures/workspace/escape-junction`为测试运行所需的忽略夹具链接，保留，不复制到插件包；忽略的tests.log作为报告引用的真实测试证据显式纳入。临时实例备份在系统TEMP目录，不进仓库。

发布自审额外修复：自动/手动附件授权响应及工作区外确认回调增加draftRevision/extractSeq检查，正文清空或更新后旧授权结果不得重新加入附件，也不得错误清除新请求的busy状态。修复后完整门禁通过：`npx --yes --package typescript@5.6.3 tsc --noEmit`；`orca plugin test . --json`为87/87、进程exit=0（release-tests.json）；`node scripts/build-release.mjs`审计0 findings；`orca plugin validate dist/orca-agent-web-bridge --json`有效（release-validation.json）。

安全评估：解析基准只将相对引用转为绝对候选，未改变WorkspaceRoots授权根；相同文件原来已可通过绝对引用/手动添加触达，新增目录选择增加便利性但不增加读取/发送权限。候选仍经过inspectPath和独立authorizeFile，外部文件必须确认；上传继续复验真实路径、大小、mtime及限制；基准内链接逃逸另行阻断。真实1.1.0宿主请求验证目录保存/读取、另一Bot隔离、文件目录解析、工作区外README返回confirmation_required、重置恢复自动，证据release-host.json。未发现新增安全绕过，既有outbound-policy敏感规则未接入面板直传仍作为独立安全待办，不能据此宣称敏感内容全面受控，不为发布降低安全校验。

新增宿主验收限于非侵入CLI请求；之前ui-pending/ui-directory/ui-empty截图继续作为真实状态证据，用户已验收。原生选择/取消及菜单逐步点击、键盘清空、来源切换、手动附件现场操作和深色主题本次未新增桌面实测；当前能力不能非侵入驱动HTML点击，明确不将请求等同于点击。没有用户明确授权的测试发送会话，因此未执行真实附件上传/回填发送，不向任何真实Bot发送测试消息；此项为未验证而非通过。

发布渠道沿用GitHub Git标签安装；此前无GitHub Release记录、无独立插件目录发布流程，不宣称额外商店上架。此节为发布前记录，具体提交、PR、标签与Release结果在完成后追加。

## 第二轮：紧凑UI与异常状态修复（2026-12-31）

本轮只修改 `src/workbench.ts`、`src/workbench.css`，追加报告和真实宿主截图；不调整底层解析优先级、持久化键、授权根和安全规则，未提交/推送/建PR。

### 残留根因及修复

旧 `renderResolution` 直接写DOM而没有和正文生命周期同步：编辑器为空时仅取消解析序号，不再调用extract，旧异常DOM没有失效；clearDraft和成功回填只清候选与草稿，未清解析区；来源切换仅隐藏旧区；异步配置读取可以用空候选覆盖较晚的解析结果；草稿恢复只恢复附件，未重建正文解析。

新增 `invalidateExtraction()`：取消防抖、递增解析序号、清掉旧自动候选和异常、保留手动候选与同来源目录配置；在正文修改、清空、获取新回复、来源切换、目录操作及成功发送入口调用。正文为空同时移除旧自动附件，保留手动附件；清空确认文案同步说明此行为。来源/工作区改变时目录缓存失效并允许重新读取，不串用另一来源配置；配置响应加入解析序号和epoch+会话身份检查，不能覆盖当前解析。恢复草稿在刷新外部会话前重建正文解析，避免依赖会话刷新成功。旧解析结果仍受已有序号与会话身份检查约束，未仅靠空正文时隐藏异常掩盖状态问题。

### 展示前后

旧版常驻长路径、任务目录未确定提示、三个高权重按钮和重复缺失候选；新版：

- 自动且无异常：仅轻量“···”设置入口，无任务目录提示和按钮组。
- 待解析：单条“N项相对路径待解析”、默认折叠详情、两个透明次级按钮优先同行；窄宽度可换行。
- 已指定：目录名一行省略，完整路径和来源放Tooltip，“更改目录/恢复自动模式”收进原生details轻量菜单。
- 失效：明确说明目录失效，从菜单重新选；不改变原有失效停用和安全规则。
- 缺失候选不再同时逐行堆叠在文件列表，路径及原因仍保留于可展开分组；真实文件、目录和手动附件继续显示。

主题使用现有canvas/text/muted/line/hover变量，无独立卡片和紫色常驻按钮；关联文件标题、数量、添加文件布局保持。

### 真实宿主证据与验证边界

使用本工作区的AWB实例注入临时验收草稿、关闭自动选择附件，真实加载构建产物；会话目录临时设定后恢复自动，原实例可修改字段已备份并恢复。没有通过Bot发送消息，也没有修改Bot配置。截图为Orca1.4.324实际HTML面板，非静态重绘或Mock：

- [待解析，360px](evidence/bot-path/ui-pending.png)：3项单组、双按钮同行、无重置按钮、无重复候选列表。
- [已指定，360px](evidence/bot-path/ui-directory.png)：目录单行、“···”菜单及真实文件不存在原因合组。
- [空正文，320px](evidence/bot-path/ui-empty.png)：0字符/0附件，无历史待解析提示，仅紧凑设置入口。

以上截图CLI返回settled=true、errors=[]；已查看图像确认布局。宿主可能自动切回协调者工作区，采集时重新定位本任务工作区，未改其他项目实例。测试草稿标签出现问号来自PowerShell管道对临时中文样本的编码转换，不涉及实际正文文件或UI文案。

自动化：现有87/87通过，类型检查TypeScript5.6.3通过，构建成功、审计0 findings；最终测试原始进程结果保存于 [ui-tests.json](evidence/bot-path/ui-tests.json)。本轮未新增将源码字符串当作断言的伪UI测试；既有组件测试不能替代新版HTML交互验收。

验收1/3/6/11/15的状态展示已有真实截图证据（11为清空后重载恢复状态，不宣称键盘清空过程已点击验证）；2/4/5/7/8/9/10/12/13/14/16 的完整桌面操作、取消、失效、竞态及深色切换仍未逐项实测，相关逻辑完成自审；17既有自动化无回归。320/360px浅色已查看，无横向溢出，其他极窄/更宽尺寸及深色需用户体验验收。此轮完成后等待用户实际体验，不宣称17项全部通过。

日期：2026-12-31；分支：`eicoder/awb-botchat-path-resolution`；未提交、未推送、未发布。

## 实现

原实现对所有 Bot Chat 相对路径直接生成歧义候选，早于不存在过滤；提取器将短扩展名标识符及含分隔符的代码视为路径；UI 拼接每条警告，列表和详情继续重复展示。

新增 `src/lib/bot-path.ts`，按编码后的 `botId + sessionId` 保存插件私有配置，键为 `bridge.botPath.v1:<botId>:<sessionId>`；默认自动模式，不静默借用当前项目。配置保存绝对路径、真实路径和来源，恢复时检查目录存在、类型和真实路径是否变化；失效后停用，不回退到错误目录；重置回自动模式。当前版本不推测或自动检测任务切换。

解析顺序：绝对路径 → 显式会话目录 → 待解析；自动任务目录及适用于当前任务的聊天目录无可靠来源，因此保守跳过，用户点击“使用当前项目目录”即明确指定。显示生效路径及“用户指定当前项目/用户选择”来源，支持“选择其他目录”和重置；选定后重新识别当前编辑正文，不重新获取或覆盖正文。

保留原提取、规范化、检查与附件链路，新增 Glob/依赖内部目录的自动候选排除，方法与文件引用语境区分，结合确定基准后的存在性判断，不使用扩展名黑名单或案例名称匹配。按分句缩小引用语境，避免别处“附件”一词污染方法引用；真实 `history.close` 在明确文件语境仍识别。Markdown、反引号、绝对路径及普通 Agent 链路继续复用原实现。

异常按 reason 分组计数并提供可展开路径详情，不再在反馈条拼接最多20条相同警告。目录识别继续显示为不可上传目录；不新增目录打包、递归或 Glob 展开。来源切换清除旧自动附件，保留手动附件；异步提取与授权加入会话身份检查，避免旧请求回填到新来源。重新解析复用 refresh/reconcile，保留手动附件及编辑状态、去重自动附件。

解析基准不改变 `WorkspaceRoots` 授权根；工作区外文件仍需逐项确认，上传仍复验真实路径、大小和 mtime，保留25MiB/项、100MiB总量、50附件等限制。补充解析目录内链接逃出该目录的阻断。敏感文件发送策略未接入面板直传是已登记既有缺口，本轮未重构该链路；自动候选过滤不代表发送授权。

原生目录选择器复用 downloader，并以可选 purpose 参数显示解析目录文案，不修改产物下载配置。

## Orca 能力与真实宿主证据

Orca `1.4.324`；前置调查实际运行 `--version`、`bot list/chats --all`、`agent list/show/read`、`worktree show`，读取安装包官方 types。`orca-host.d.ts` 的 agents.list/workspace.list/agent.listSessions 仅给会话所属工作区；Bot Home 和 P02.4 聊天均归属 `~/.orca/bots/orca`，Worker 独立归属任务 worktree，不能从 Bot 稳定映射当前任务 Worker/多项目目录。可靠实际任务目录接口：无，采用手动指定降级。

真实加载构建产物 `dist/orca-agent-web-bridge`，状态 running；源目录因测试创建的 escape-junction 被加载器拒绝，未删除测试安全夹具，改用无夹具的构建产物。已有用户授权范围内批准相同 workspace:read、agent:read、storage:own 能力，无新增宿主权限。

真实 worker 验证：保存项目目录、读取配置、解析 README.md 与 docs/、过滤方法和 Glob、重置成功；使用独立验收会话标识，结束后重置该测试配置，未更改 Bot 配置。原始返回：[host-requests.json](evidence/bot-path/host-requests.json)。

真实面板打开并截图成功，settled=true、errors=[]：[workbench.png](evidence/bot-path/workbench.png)。截图证明真实 HTML 面板运行，不宣称截图覆盖新增控件（控件位于当前滚动视口之外）。CLI shot 的 --act 明确拒绝 HTML 面板；Windows computer capabilities 返回 background=false，当前窗口为其他正在工作的会话，未抢占前台操作。快捷按钮、原生选择/取消、更改和重置的逐步桌面交互验收仍未完成，不能把 worker 请求验收视为按钮点击通过。

## 验证与22项覆盖

自动化使用 `orca plugin test . --json`；最终87/87通过，runner code=0、fail=0，日志见 [tests.log](evidence/bot-path/tests.log)。PowerShell把原生stderr测试进度封装为NativeCommandError，工具外层会话因此显示exit=1；实际CLI JSON为ok=true、runner code=0，此处明确采用runner结果，不把外层状态误写为0。首轮旧测试要求 warnings 非空，已恢复兼容的单条合组摘要；一次 loopback RPC 超时，后续全量复跑均通过。

类型检查：`npx --yes --package typescript@5.6.3 tsc --noEmit` 通过；未修改依赖或 lockfile。首次使用最新 TypeScript 与仓库内置 Node Buffer 声明不兼容，4处既有类型错误，采用兼容版本5.6.3。构建：`node scripts/build-release.mjs` 成功、审计0 findings；`orca plugin validate dist/orca-agent-web-bridge --json` valid=true；按仓库 CRLF 格式检查差异通过。

| 验收编号 | 证据/状态 |
|---|---|
| 1、2、4、6、7、8、9、10 | 新增 bot-path.test.ts：Agent、显式同目录、跨目录、保存/读取/重置、不同Bot及会话隔离、失效、绝对路径；既有worker测试补充授权与读取 |
| 3 | 当前官方接口不可用，明确降级，不伪造成功 |
| 5、19、21 | HTML实现及自审；真实worker保存/解析/重置通过，完整桌面按钮和切换交互未验证 |
| 11–16 | 新测试覆盖报告、目录、方法/真实同名文件、配置、Glob、依赖；原Markdown规范化测试通过 |
| 17、18 | 新测试验证跨工作区仍要求确认、解析基准内junction逃逸阻断；既有安全测试通过 |
| 20 | 原selection/refresh测试通过；新HTML分支经自审，桌面复测未完成 |
| 22 | 原回填、附件、取消、发送自动化通过；本轮无真实外部发送，端到端桌面复测未完成 |

## 自审和修改范围

自审修正：异步会话切换丢弃旧结果、重复选同一来源不清附件、原生选择器文案、目录真实路径变化、解析目录junction逃逸、Glob花括号避免把普通单花括号文件误判、保留原文件行尾。

业务改动：`src/lib/bot-path.ts`、`src/lib/files.ts`、`src/lib/artifacts/downloader.ts`、`src/protocol.ts`、`src/worker.ts`、`src/workbench.ts`、`src/workbench.html`；测试新增 `src/bot-path.test.ts`；报告与证据如上。已有6文件差异102增/19删（后续小范围语境修正以最终git diff为准），新增文件另计。

限制：词法语境仍是启发式，含糊短文件名在缺少可信基准和明确文件语境时不自动报警；没有盲搜目录；没有自动任务切换检测；桌面交互验收未齐，建议审阅后补完以上未验证项再验收交付。开发产物已加载，仅用于本轮验证，未安装发布版本。
