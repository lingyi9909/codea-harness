# R14 内网验收问题整改说明：业务查询证据识别与诊断（B 平台机构接口）

- 问题编号：R14（P0，阻塞内网验收）
- 研发分支：`feature/workbench-stability-phase1`
- 整改基线：`7e5e50ffbc26ecf635479db39a7381ab8359fbec`
- 范围边界：仅开展 R14 定向整改；B 平台接口路径、请求字段、状态枚举与响应契约不变；不取消证据校验，不扩大执行权限，不因证据不足自动重投 Prompt，不合并 `main`。
- **最新规则提示**：R14 第一轮独立审核（基线 `eb9ba2d0`）后已完成 R14-4～R14-8 定向整改，脚本输出契约、自定义 MCP 与复合命令的最新判定规则以本文 **第 8 节** 为准。

## 1. 根因分析

现场现象：工作台机构报文排查页面显示执行正常并输出业务结论，但 B 平台接口任务最终落 `UNKNOWN`，诊断采样日志出现：

```json
{"legacy":"unknown","current":"INSUFFICIENT_EVIDENCE","diverged":true,"reason":"QUERY_EVIDENCE_MISSING"}
```

该 JSON 来自 `task-runner.ts` 的 `BUSINESS_OUTCOME_SAMPLING` 并行采样诊断（只写一次，用于对比新旧业务结果判定），并非底层执行报错。底层原因由以下四点叠加产生：

1. **快照读取字段与 OpenCode 2.4.x 真实结构错位**
   - 工作台聊天页面读取的是工具 part 的 `part.name` 与完成状态 `'completed'`，所以页面显示正常。
   - 旧业务证据采集（`result-evidence.ts`）读取的是 `part.tool`（真实 OpenCode 为 `part.name`），且工具状态口径与真实 `'completed'` 不完全对齐，导致快照里明明有工具记录，却识别不出工具名或判为未完成。
2. **原生事件流 `success/called` 不带工具名 `data.name`**
   - 核对 OpenCode 2.4.x 原生事件协议：
     - `session.tool.input.started`：`data.name`、`data.id`（调用 ID）、`data.sessionID`；
     - `session.tool.called`：`data.input`、`data.executed`、`data.id`、`data.sessionID`（**无 `data.name`**）；
     - `session.tool.success`：`data.content`、`data.metadata`、`data.resultState`、`data.id`、`data.executed`（**无 `data.name`、无 `data.input`**）。
   - 旧 `institution-integration.ts` 只取 `data.name` 作为 `toolName`，因此 `success/called` 事件的工具名全部为空，事件流工具证据几乎丢失（连 `NATIVE_TOOL_SUCCEEDED` 日志的工具名也为空）。
3. **固定工具名前缀 `QUERY_TOOL_PREFIXES` 覆盖不足且口径粗放**
   - 旧列表 `['dbhub_', 'dbhub', 'mcp__dbhub', 'mcp__', 'shell']`：
     - 漏掉 OpenCode 默认 `bash`、Windows `powershell`/`pwsh` 工具名，漏掉无 `shell` 前缀的 Python 调用；
     - 一刀切放行所有 `mcp__*`（包括文件读取、建单、写操作 MCP），却没有区分查询语义；
     - 对裸 MCP 工具名、Python 脚本路径/脚本失败输出（退出码 0 但返回 `Traceback` 或 `success:false`）无识别能力。
4. **Subagent 子会话证据被丢弃**
   - 事件订阅循环在 `nativeTasks.get(sessionId)` 处直接丢弃所有非根会话事件（子会话不在该表中）；
   - 快照只读取根会话消息，从不读取子会话消息，导致由 Subagent 完成的业务查询在证据上表现为「只调用了 `task` 编排工具」，而 `task` 本身不算业务查询证据。

## 2. 整改方案与实际修改文件

### 2.1 独立封装统一识别与聚合模块

新增 `apps/server/src/institution/query-evidence.ts`（纯内存、无副作用，不访问数据库/文件系统/网络）：

- **统一工具分类 `classifyToolObservation`**：先判执行状态（状态为 `completed`/`success`、无进程非零退出码；OpenCode `executed` 来源于 `providerExecuted`，不作为执行状态依据），再判业务语义：
  - 准备/写文件/编排类（`skill`、`read`、`glob`、`grep`、`write`、`edit`、`task` 等）一律不作为查询证据；
  - Shell（`bash`/`shell`/`powershell`/`pwsh`/`cmd` 等）：
    - 普通目录/文件/环境查看命令（`ls`、`dir`、`pwd`、`cat`、`Get-ChildItem`、`Get-Content`、`echo` 等）判 `DIRECTORY_OR_FILE_READ`；
    - 识别 `python`/`python3`/`python.exe`/`py` 及 `-u`、`-X`、`-W` 参数后的 `.py` 脚本或 `-m` 模块；支持 PowerShell `& python ...` 调用、引号路径，以及 `cd 目录 && python query.py`、管道接 `head`/`Select-Object` 等多段命令；
    - 脚本名匹配：显式配置的 `scriptIdentifiers`（路径后缀、文件名、去 `.py` 词干），或脚本文件名分词（支持 snake_case 与 camelCase，如 `queryPacket.py`）命中 `query/search/fetch/inspect/trace/lookup`（排除 `test_` 前缀、`__`、`--help/-h`）；
    - 退出码非零判 `TOOL_FAILED`；退出码 0 但输出含 `Traceback (most recent call last)` 或完整 JSON 信封 `success:false`/`ok:false`/`status:'error'` 判 `QUERY_SCRIPT_EXECUTION_FAILED`（目标业务本身返回 E02 等业务码不属于脚本失败，不误判）；
    - 其他命令仅在显式命中 `shellCommandPrefixes` 时识别。
  - DBHub：区分 `execute_sql`/`run_query` 等业务查询与 `search_objects`/`describe` 等元数据检索（后者判 `METADATA_LOOKUP_ONLY`）。
  - 自定义 MCP：显式 `mcpToolNames` 配置优先；否则要求裸工具段包含明确查询动词（`query/select/search/fetch/find/lookup/trace/inspect`）且不含写操作动词（`create/update/delete/insert/exec/run/send` 等）。不再一刀切放行 `mcp__*`。
- **统一事件与快照适配**：`observationFromToolPart` 优先读 `name`/`id`（兼容旧 `tool`/`callID`），状态兼容 `completed`/`success`；原生事件通过 callId 关联 `input.started`/`called` 暂存的工具名与入参，还原 `session.tool.success`（无 name/input）的工具语义。所有关联键包含会话作用域（子会话 `sub:<childSessionID>`），避免跨会话 callId 冲突。
- **聚合器 `ToolEvidenceAccumulator`**：合并主会话事件（`EVENT`）、主会话快照（`SNAPSHOT`）与已核验子会话（`SUBAGENT`），同源调用按 callId 去重（`evidenceCount` 不翻倍），证据来源取并集；每次轮询重建快照与子会话记录，避免中间态残留。
- **可配置策略 `QueryEvidencePolicy`**：支持环境变量（逗号、分号或换行分隔）：
  - `HARNESS_INSTITUTION_QUERY_SCRIPTS`：内部 Python 查询脚本文件名/路径后缀/模块名（如 `query_message.py,custom_collect.py`）；
  - `HARNESS_INSTITUTION_QUERY_MCP_TOOLS`：内部自定义 MCP 查询工具名（完整名或裸工具名）；
  - `HARNESS_INSTITUTION_QUERY_COMMANDS`：内部只读查询命令前缀。
  修改以上环境变量需重启 C 服务生效；只影响后续新执行任务的证据识别策略，不改变 OpenCode 工具权限，不改变恢复指纹，也不触发已结束任务自动重投。

### 2.2 OpenCode 事件、快照与 Subagent 归属（R14-2）

- `apps/server/src/institution/execution-state.ts`：
  - 原生事件按 `(sessionID, toolCallId)` 缓存 `input.started`/`called` 的 `name` 与 `input`，`called` 阶段也回写入参缓存，保证随后无参 `success` 仍能识别；
  - 主会话快照同时按 `baselineMessageIds` 和 `submittedAt - 2000ms` 时间下界过滤，防止跨轮旧消息复用；拒绝未核验子会话和外部 Session 事件；
  - 子会话非工具类事件（如子会话自身 `session.execution.succeeded`）不会触发主会话 `roundSucceeded`；只有主会话自身整轮成功信号或满足严格兜底条件的快照终态才能进入完成评估。
- `apps/server/src/institution-integration.ts`：
  - 维护 `nativeToolIndex`（Session -> callId -> `{name, input}`，上限 500 条淘汰最旧项，工具终态/整轮终态清理），把解析后的 `toolCallId`/`toolInput`/`toolOutputText`/`exitCode` 仅传入内存状态机；写日志的 `detail` 仍只有固定工具名或脱敏失败摘要。
  - 事件订阅器对非根会话的 `session.tool.*` 事件，仅在该子会话已被某活跃主会话状态机核验归属（`acceptsChildSession`）时路由到主会话状态机，并唤醒主会话快照轮询；子会话终态不写入主会话 `recentNativeTerminal`。
  - `readStatusSnapshot` 并行读取 `readVerifiedChildMessages`（带工作目录范围校验）。
- `apps/server/src/institution/child-session-reader.ts`（新增）：
  - 严格沿 `parentID` 链向下 BFS（最多 2 层、默认最多 16 个子会话），复核每条记录 `parentID === 上游会话ID`（即使服务端忽略过滤参数也不会串入其他会话），校验目录在工作区内，去重并访问上限保护；接口不可用或单会话读取失败时降级为空，不影响主会话证据。

### 2.3 七字段诊断、落库与页面中文说明（R14-3）

- 每次任务最终定论（含短复核后的 SUCCEEDED、UNKNOWN、FAILED 与执行超时；恢复对账定论同理）写入一次 `QUERY_EVIDENCE_DIAGNOSTIC` 事件（诊断内容变化时更新），包含：
  `observedTools`、`successfulTools`、`recognizedQueryTools`、`ignoredTools`（`[{name, reason}]`）、`evidenceSource`、`evidenceCount`、`rejectionReason`。
- 安全边界：`serializeQueryEvidenceDiagnostics` 只序列化工具标识（正则白名单，异常归 `unknown`）与固定原因码，长度控制在 ≤960 字符且始终保持合法 JSON（避免 SQLite 事件 1024 字符截断破坏 JSON），绝不记录命令行参数、脚本路径参数、SQL、业务报文、密码或 Token。`--token`、`--msgSn` 等输入只用于内存脚本成败判断。
- 管理员查询接口（非 B 平台业务接口）：
  - `institution-task-store.ts`：`detailAdmin` 增加 `queryEvidence`（最近一次诊断），`eventsAdmin` 条目对 `QUERY_EVIDENCE_DIAGNOSTIC` 事件解析返回 `queryEvidence`，其余为 `null`。
- 前端管理页（`/institution-tasks`）：
  - `apps/web/src/InstitutionTaskManagementPage.tsx` + `apps/web/src/institution-tasks.css` + `apps/web/src/api/client.ts`：新增 `QueryEvidencePanel` 中文诊断面板，展示在任务详情异常代码下方和诊断日志对应事件位置，七个字段及所有忽略原因码均有中文说明，并提示配置环境变量方法。

### 2.4 不放宽的安全约束（R14-4）

- 保留 `hasCompletedQueryTool` 证据门槛：模型文字自报「已查询成功」、`{"status":"found"}` 结构化声明、仅加载 Skill 或仅调用 `task` 仍判 `UNKNOWN`。
- 未改 `applyToolPolicy` / 单服务权限矩阵 / Shell 开关：默认单服务仅放行 `dbhub_execute_sql`、`dbhub_search_objects`、`execute`（Code Mode）与既有 4 条固定 `teamai recall` 命令；通过 Python 脚本执行查询需要现场既有 `allowInstitutionShell` 或 OpenCode 权限配置允许，代码本身不扩大任何权限。
- 证据不足仍按原流程短复核后落 `UNKNOWN`（`INSTITUTION_RESULT_UNVERIFIED`），不自动重投 Prompt，状态机终态优先级、幂等键、超时（10 分钟）与恢复机制不变。

### 2.5 修改文件清单

- 新增后端模块：
  - `web-workbench/apps/server/src/institution/query-evidence.ts`
  - `web-workbench/apps/server/src/institution/child-session-reader.ts`
- 修改后端：
  - `web-workbench/apps/server/src/institution-integration.ts`
  - `web-workbench/apps/server/src/institution-task-store.ts`
  - `web-workbench/apps/server/src/institution/constants.ts`
  - `web-workbench/apps/server/src/institution/execution-config.ts`
  - `web-workbench/apps/server/src/institution/execution-state.ts`
  - `web-workbench/apps/server/src/institution/recovery.ts`
  - `web-workbench/apps/server/src/institution/result-evidence.ts`
  - `web-workbench/apps/server/src/institution/task-runner.ts`
- 修改前端：
  - `web-workbench/apps/web/src/InstitutionTaskManagementPage.tsx`
  - `web-workbench/apps/web/src/api/client.ts`
  - `web-workbench/apps/web/src/institution-tasks.css`
- 测试与构建配置：
  - `web-workbench/tests/api/institution-query-evidence.test.ts`（新增，命名匹配 `test:stability` glob，自动进入 CI 稳定性专项）
  - `.github/workflows/workbench-offline-windows.yml`（`$required` 新增两个新后端模块文件校验）

## 3. 测试与回归结果

### 3.1 必测 13 场景覆盖对照

新增专项共 11 个测试用例（含纯分类器单测、状态机单测、序列化边界单测，以及 16 个真实 `InstitutionIntegration` + SQLite 端到端场景），全部通过。通知要求的 13 个场景对应关系：

| # | 通知要求场景 | 测试覆盖位置与结果 |
|---|---|---|
| 1 | DBHub 查询成功 | `dbhub-success` 端到端 + 分类器单测 -> SUCCEEDED |
| 2 | bash 调用 Python 脚本成功 | `bash-python` 端到端（含命令带 `--token` 参数不落库断言）-> SUCCEEDED |
| 3 | shell 调用 Python 脚本成功 | `shell-python` 端到端（camelCase `queryPacket.py`）-> SUCCEEDED |
| 4 | PowerShell 调用 Python 脚本成功 | `powershell-python` 端到端（`python.exe`）+ 分类器 `& python` 用例 -> SUCCEEDED |
| 5 | 自定义 MCP 查询成功 | `custom-mcp` 端到端 + 显式配置 `mcpToolNames` 单测 -> SUCCEEDED |
| 6 | Subagent 完成查询且归属可验证 | `subagent-query`（子会话快照证据）、`subagent-native-event`（子会话快照无工具 part，纯子会话原生事件经订阅路由取证）-> 均 SUCCEEDED，`evidenceSource` 含 `SUBAGENT` |
| 7 | 仅加载 Skill / 读文档 | `skill-only` 端到端 + 分类器 `skill/read/glob` 用例 -> UNKNOWN（`PREPARATION_ONLY`） |
| 8 | 普通目录查看 / 文件读取 | `dir-only` 端到端 + 分类器 `ls`/`Get-ChildItem`/`cat` 用例 -> UNKNOWN（`DIRECTORY_OR_FILE_READ`） |
| 9 | Python 脚本执行失败 / 假成功 | `python-failed`（工具 error）与 `exit0-script-error`（退出码 0 输出 `success:false`）-> 均 UNKNOWN；`Traceback` 分类单测通过 |
| 10 | 业务本身返回错误码但查询完成 | `exit0-target-error-code`（目标报文返回 E02 交易未完成）-> SUCCEEDED，结论保留 E02 |
| 11 | 无匹配数据但查询完成 | `no-match-success` 端到端 -> SUCCEEDED（`rejectionReason: NONE`） |
| 12 | 原生事件缺失、快照补偿 | `snapshot-compensation`（只发整轮成功、不发工具事件）+ 事件/快照同源去重单测 -> SUCCEEDED，`evidenceSource` 含 `SNAPSHOT` 且 `evidenceCount=1` |
| 13 | 跨任务/跨会话/跨轮证据隔离 | `foreign-session-rejected` 端到端（伪造其他 Session 工具事件 + 伪造 `parentID` 不符的子会话）+ 旧消息/过期子会话单测 -> 不采纳外部证据、判 UNKNOWN / CONTINUE |

附加 R14-3 安全测试：`unrecognized-tool-diag` 验证七字段完整、`rejectionReason=QUERY_EVIDENCE_MISSING`、落库 `rawDetail` ≤1024 且 `JSON.parse` 完整可解析、不包含 `top-secret-token-999`/`--token`/脚本文件名/报文流水号；序列化单测验证 40 个长工具名下仍 ≤960 字符。

### 3.2 本地回归汇总

- `npm run typecheck`、`npm run web:typecheck`：通过。
- `npm run web:build`：通过。
- `npm run test:stability`：**120/120 通过，0 失败**（原 109 项全部保留零回归 + 新增 R14 专项 11 项）。该命令已接入 Windows CI，CI 不重复执行。
- 其余 15 个非浏览器 API 套件：162 通过 / 0 失败 / 1 跳过（跳过项为历史既有跳过）。
  - 非浏览器合计 **16 套件：282 通过 / 0 失败 / 1 跳过**。
- R2 延迟失败事件连续 20 次：`R2_CONSECUTIVE pass=20 fail=0`。
- `npm run smoke:local`：通过。
- 未在本机执行通过项：`test:embed:ui` 因本机 `~/Library/Caches/ms-playwright` 缺少 Chromium 二进制无法启动（`browserType.launch: Executable doesn't exist`）。该项不在离线包打包工作流的浏览器步骤中；Windows CI 将实际运行 `typecheck`（含测试 TS 类型检查）、`test:stability`（120 项）、SQLite 测试、Chromium 浏览器用例（`anonymous-institution`/`unified-config`）、离线 ZIP 逐文件哈希核验与解压后 CMD 启动三页面冒烟（含 `/institution-tasks`）。
- 未验证边界：本次全部验证基于模拟 OpenCode 2.4.x 协议与 CI 环境；内网真实 OpenCode 2.4.2 实例、内部 Python 脚本真实命令行格式与 Windows 实机脚本退出码行为需按第 5 节在内网复测确认。

## 4. 内网复测步骤

1. **替换离线包**：解压新的 Windows 离线 ZIP（`OFFLINE-MANIFEST.json` 的 `commit` 应等于本次最新提交 SHA），按原流程进入 `web-workbench` 运行 `启动工作台.cmd <业务工作目录>`。
2. **确认查询脚本权限（仅配置核对，代码未改权限）**：
   - 若内网 Python 查询通过 `bash`/`shell`/`powershell` 执行，需确认现场启动时已按既有流程开启「机构 Shell 受限/开放」中的允许项，或 OpenCode 权限允许对应命令执行。
   - 若工具因权限被拦截，应以 `permission.asked` / `PERMISSION_REQUIRED` 显式事件与失败诊断为准，不得仅凭 `executed:false` 推断权限拦截；此时应走现场权限审批，不要通过放宽证据规则解决。
3. **（按需）配置自定义标识**：若现场 Python 脚本文件名不含 `query/search/fetch/inspect/trace/lookup` 词（如 `collect_info.py`），或自定义 MCP 工具名不含查询动词（如 `biz_rpc_01`），在启动 C 服务前设置环境变量后重启：
   - `HARNESS_INSTITUTION_QUERY_SCRIPTS=collect_info.py`（多个用英文逗号分隔，支持写文件名或 `scripts/xxx.py` 路径后缀）
   - `HARNESS_INSTITUTION_QUERY_MCP_TOOLS=biz_rpc_01` 或 `mcp__institution__biz_rpc_01`
   - 非 Python 的特殊只读查询命令可设 `HARNESS_INSTITUTION_QUERY_COMMANDS`（如内部专用只读 CLI 的前缀），谨慎使用，禁止配置宽泛前缀（如 `python`、`sh`）。
4. **通过 B 平台接口发起排查任务**（与原复现请求完全相同的路径与参数），轮询 B 平台任务状态接口：
   - 预期正常业务查询场景返回 `SUCCEEDED`，`result.summary` 为模型最终排查结论；
   - 业务目标本身报错 E02 或返回 0 条匹配记录，只要查询脚本成功执行且结论完整，同样应为 `SUCCEEDED`。
5. **在管理页面查看诊断**：浏览器打开 `http://127.0.0.1:<端口>/institution-tasks`，点击该任务：
   - 任务详情「异常代码」下方直接显示 **「业务查询证据识别结果」** 中文面板（若任务成功执行且证据通过，面板显示识别出的查询工具与证据条数）；
   - 下方「诊断日志」中找到 **「业务查询证据识别诊断」（`QUERY_EVIDENCE_DIAGNOSTIC`）**，展开可查看每次最终定论时的七字段明细（不再显示裸 JSON）。

## 5. 新增诊断日志与七字段解读指南

### 5.1 事件名

- `QUERY_EVIDENCE_DIAGNOSTIC`（中文标签：业务查询证据识别诊断）：
  - `level=INFO`：本轮最终定论时已找到至少 1 条有效业务查询证据（`rejectionReason=NONE`）。
  - `level=WARN`：本轮最终定论时仍未找到有效查询证据（`rejectionReason=QUERY_EVIDENCE_MISSING`）。
- 关联既有日志：
  - `RESULT_EVIDENCE_MISSING`：整轮已结束但业务证据/业务结论核验未通过，`detail` 为原因码（如 `QUERY_EVIDENCE_MISSING`、`INSUFFICIENT_EVIDENCE`、`PARTIAL_EVIDENCE`、`STAGE_ONLY_REPLY`）。
  - `BUSINESS_OUTCOME_SAMPLING`：新旧业务结果判定的并行采样对比（历史保留），现场此前贴的 `{"legacy":"unknown",...,"reason":"QUERY_EVIDENCE_MISSING"}` 就来自这条日志。

### 5.2 七字段含义与排查动作

| 字段 | 含义 | 现场排查动作 |
|---|---|---|
| `observedTools` | 本轮主会话与已归属子会话中观测到的工具名去重列表 | 为空说明根本没读到工具事件或工具 part；检查事件流连接与快照读取是否正常 |
| `successfulTools` | 状态成功完成且实际执行的工具列表 | 若 Python 脚本不在这里，说明工具本身报错、未执行完成或被权限拦截，去看原生失败原因 |
| `recognizedQueryTools` | 被识别为业务数据查询且成功的工具列表 | 若 `successfulTools` 有 `bash` 但这里为空，说明脚本未命中识别规则，看下方忽略原因 |
| `ignoredTools` | 未采纳工具及原因 `[{name, reason}]` | 对照下表处理；`name` 只是工具名（如 `bash`），不会带脚本路径或参数 |
| `evidenceSource` | 有效证据来源：`EVENT`（主会话原生事件）、`SNAPSHOT`（主会话快照）、`SUBAGENT`（已核验子会话） | 子会话查询成功时这里应有 `SUBAGENT`；若只有子会话执行却没此来源，检查子会话 `parentID` 与时间窗 |
| `evidenceCount` | 去重后的有效查询调用次数（同一调用同时出现在事件与快照只计 1 次） | 用于确认证据确实来自本轮多次查询还是单次查询，≥1 即满足工具证据门槛 |
| `rejectionReason` | `NONE`（证据校验通过）或 `QUERY_EVIDENCE_MISSING`（无有效查询证据） | 为 `QUERY_EVIDENCE_MISSING` 时，结合 `ignoredTools` 定位是未识别、脚本失败还是非查询操作 |

### 5.3 常见 `ignoredTools.reason` 速查

- `TOOL_FAILED`：工具状态为 `error/failed` 或进程非零退出码（修脚本或命令本身问题）。
- `QUERY_SCRIPT_EXECUTION_FAILED`：进程退出码 0 但脚本输出 Traceback 或 `success:false`/`status:'error'`（修脚本内部异常，不能用假成功过关）。
- `QUERY_SCRIPT_NOT_RECOGNIZED`：Shell 命令没有命中查询脚本命名/配置或 `HARNESS_INSTITUTION_QUERY_COMMANDS`（配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 后重启 C 服务再发新任务复测）。
- `DIRECTORY_OR_FILE_READ`：仅执行 `ls`/`dir`/`cat` 等目录或文件查看（正确忽略）。
- `PREPARATION_ONLY`：仅加载 Skill 或读取说明文件（正确忽略）。
- `METADATA_LOOKUP_ONLY`：仅查数据库表结构（如 `dbhub_search_objects`），需补充实际业务 SQL 查询。
- `ORCHESTRATION_WRAPPER_ONLY`：只调用了 `task`/`execute` 等包装器而无可核验的实际查询工具（若确由子 Agent 查询，确认子会话 `parentID` 链路与本轮时间窗）。
- `MCP_TOOL_NOT_QUERY`：MCP 工具名无查询动词或含写动词；若确为内部查询 MCP，配置 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS`。

## 8. R14 第一轮独立审核定向整改（R14-4～R14-8，历史记录；R14-4/6/7 最新规则以第 9 节为准）

审核基线：`eb9ba2d0d664633a82b0a2c73822b516a6f8284a`（审核结论 NOT PASS，定向整改 4 项功能缺陷 + 1 项模块拆分）。

### 8.1 R14-4：Python 脚本假成功修复（P0）

**问题根因**：旧 `scriptOutputIndicatesFailure` 只解析「整段 stdout 恰好是一个 JSON 对象」且只认 `success:false`/`ok:false`/`status:'error'` 三种写法。以下两类常见输出都会漏判：
- `{"status":"failed","error":"connection refused"}`（状态值是 `failed` 而非 `error`）；
- `INFO start\n{"success":false}`（前面夹杂普通日志，整体不是合法 JSON，解析失败被跳过）。

**整改后判定规则（`query-script-evidence.ts` → `assessScriptOutput`）**：
1. **优先采用明确的脚本输出契约**：
   - 从 stdout 中按花括号配对（跳过字符串与转义）提取顶层 JSON 对象，并按行补充解析纯 JSON 行，支持 `INFO` 日志与多行 JSON 混合输出；
   - 只读取每个顶层 JSON 对象的**自身字段**（绝不下钻 `records`/`data`/`items`/`list`/`rows`/`result` 业务明细数组），取**最后一条带明确信封标记**的对象为最终契约；
   - 明确失败信封（`success:false` / `ok:false` / `status` 为 `failed|failure|error`，或不含业务负载时的非空 `error` 字符串）以及 `Traceback (most recent call last)` 一律判 `EXPLICIT_FAILURE` → 未采纳原因 `QUERY_SCRIPT_EXECUTION_FAILED`，且不计入 `successfulTools`；
   - 明确成功信封（`success:true` / `ok:true` / `status` 为 `success|succeeded|ok`）判 `EXPLICIT_SUCCESS`。
2. **区分脚本执行失败与被查询业务交易失败**：业务明细中的 `status:"failed"`、`error:"交易失败"`、`code:"E02"` 属于业务数据，不做宽泛失败关键词扫描；无失败信封但有非空 stdout 时判 `OUTPUT_PRESENT`（仍需后续业务结果契约对最终回答仲裁）。
3. **不得仅凭退出码 0 与脚本名认定成功**：进程非零退出或输出 `Exit code: N`（N>0）判 `TOOL_FAILED`；stdout 完全为空（且无显式契约）判 `QUERY_SCRIPT_OUTPUT_UNVERIFIED`，保持 `UNKNOWN`。

### 8.2 R14-5：无关 MCP 工具不得作为业务查询（P0）

**问题根因**：旧分类器对未配置的 MCP 工具只要裸名命中 `query|select|search|fetch|find|lookup|trace|inspect` 且无写动词即放行，导致 `mcp__docs__search` 文档检索产出 `evidenceCount=1` 并误判 SUCCEEDED。

**整改后规则（`query-evidence-policy.ts`）**：
- **自定义 MCP 只认明确的业务场景配置**：`HARNESS_INSTITUTION_QUERY_MCP_TOOLS`（支持完整 `mcp__server__tool` 或裸工具名）或显式 `policy.mcpToolNames`，配置优先于名称启发式；
- **禁止仅凭通用动词放行**：移除未配置 MCP 的 `MCP_QUERY_VERB` 放行分支，未配置的自定义 MCP 一律判 `MCP_TOOL_NOT_QUERY`；
- **知识/文档检索显式归类**：工具名或 server 段命中 `docs/doc/wiki/knowledge/kb/faq/websearch` 等命名空间时判 `MCP_KNOWLEDGE_RETRIEVAL`（如 `mcp__docs__search`），前端显示「文档或知识库检索类 MCP，不属于机构业务数据查询」；
- **DBHub 保持兼容**：`dbhub_execute_sql`/`mcp__dbhub__execute_sql` 等仍识别，元数据检索 `dbhub_search_objects` 仍判 `METADATA_LOOKUP_ONLY`。

### 8.3 R14-6：复合命令短路未执行修复（P1）

**问题根因**：旧切分逻辑丢弃了 `&&`/`||` 连接符，把 `true || python query_message.py` 拆段后看到任意一段含查询脚本就判成功。

**整改后规则（不实现 Shell 解释器，只按顶层分隔符的确定语义判断）**：
- 命令含 `||` 时，后续查询脚本可能因短路未执行，或查询失败后被兜底命令覆盖退出码 → 一律判 `QUERY_COMMAND_BRANCH_UNCERTAIN`，不凭命令文本认定查询；
- `A && B` 中 `A` 位于首位一定先执行；但后续通过 `&&` 连接的命令段，仅当其直接上游段是纯目录切换（`cd`/`Set-Location`/`pushd`/`chdir`）或纯环境变量赋值时才确认会执行（保留 `cd /app && python query.py` 兼容），否则判 `QUERY_COMMAND_BRANCH_UNCERTAIN`（拦截 `false && python ...`）；
- 引号外的分隔符识别（单引号/双引号内 `||` 不误切分），PowerShell `& python` 运算符仍兼容。

### 8.4 R14-7：统一 Subagent 归属校验（P1）

**问题根因**：正常执行 `readStatusSnapshot` 传了 `expectedDirectory: this.deps.workspace`，而 `recovery.ts` 的 `reconcileDispatchedTask` 调用 `readVerifiedChildMessages(client, sessionID)` 未传目录，导致同一父 Session 下其他目录的子会话在正常路径被排除、恢复路径却被采纳。

**整改后规则**：
- `readVerifiedChildMessages` 的 `options.expectedDirectory` 改为**必传参数**：期望目录为空、子会话未提供 `location.directory` 或不在期望目录内时一律排除（fail-closed，Windows 路径忽略大小写）；
- 三条生产路径统一传入 `this.deps.workspace`：
  - 正常执行：`readStatusSnapshot`（原有）；
  - 重启恢复：`InstitutionIntegration` 调 `recoverInstitutionTasks` 传入 `workspace: this.deps.workspace`（`RecoveryContext` 新增 `workspace`），`reconcileDispatchedTask` 传给读取器（同时传 `submittedAt` 剔除早于本轮投递的旧子会话；未配置 `workspace` 时回退根 Session 的 `location.directory`）；
  - 停止复核：`recheckUnconfirmedStops` 传给监控器的 host 对象同样补充 `workspace: this.deps.workspace`，其确认停止后复用的 `reconcileDispatchedTask` 自动继承。
- 归属四要素统一覆盖：`parentID` 父子链逐级复核、场景工作目录、任务归属（根 Session 与 `harnessOwner` 元数据绑定）及投递时间范围（子会话创建时间与消息时间双重过滤）。

### 8.5 R14-8：代码可读性拆分

原 `query-evidence.ts`（898 行）按职责拆分为四个纯内存模块，`query-evidence.ts` 仅保留 48 行兼容导出桶，既有调用方导入路径不变、无循环依赖：

| 模块 | 行数规模 | 职责 |
| --- | --- | --- |
| `query-evidence-policy.ts` | ~353 行 | 策略组装、工具状态与类型分类、快照 part / 原生事件观测转换 |
| `query-script-evidence.ts` | ~506 行 | Shell/Python 脚本识别、复合命令执行分支语义、脚本 stdout 输出契约解析 |
| `query-evidence-accumulator.ts` | ~226 行 | EVENT / SNAPSHOT / SUBAGENT 三来源证据合并、callId 去重与汇总 |
| `query-evidence-diagnostics.ts` | ~124 行 | 七字段诊断类型、未采纳原因码目录（`TOOL_IGNORE_REASON`）、安全序列化与解析 |

前端 `InstitutionTaskManagementPage.tsx` 已同步补充 `QUERY_SCRIPT_OUTPUT_UNVERIFIED`、`QUERY_COMMAND_BRANCH_UNCERTAIN`、`MCP_KNOWLEDGE_RETRIEVAL` 的新中文说明并更新 `MCP_TOOL_NOT_QUERY`、`QUERY_SCRIPT_EXECUTION_FAILED` 文案；CI `$required` 已加入全部新增模块文件。

### 8.6 专项测试与回归结果

- 原 **120 项**稳定性专项全部保留并通过（其中原有 R14 用例夹具同步适配新契约：MCP 正向用例改为显式配置，Shell 单测补齐 stdout），新增 `tests/api/institution-query-evidence-audit.test.ts`（命名匹配 `test:stability` glob）11 项专项测试，合计 **131/131 通过**。
- 审核指定 10 个场景逐项对应结果（均在本机真实 `InstitutionIntegration` / `reconcileDispatchedTask` + SQLite 环境验证）：

| 场景 | 实测结果 |
| --- | --- |
| Python 正常执行查询 | SUCCEEDED，`recognizedQueryTools` 含脚本工具（显式成功契约与普通业务 JSON 均通过） |
| Python 返回 `status=failed` | UNKNOWN，`evidenceCount=0`，`ignoredTools` 为 `QUERY_SCRIPT_EXECUTION_FAILED`；原生事件流无快照 part 时同样拦截 |
| 普通日志后输出 `success=false` | UNKNOWN，`INFO start\n{"success":false}` 及多行 JSON / 日志前后混合均判 `EXPLICIT_FAILURE` |
| Python 查询到交易失败记录 | SUCCEEDED，`records` 内 `status:failed`/`error:交易失败` 不误判脚本失败 |
| 无关文档 MCP 检索 | `mcp__docs__search` 落 UNKNOWN，`evidenceCount=0`，原因 `MCP_KNOWLEDGE_RETRIEVAL` |
| 已配置的业务 MCP 查询 | 配置 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS` 后 SUCCEEDED，`evidenceCount=1` |
| Shell 短路导致脚本未执行 | `true \|\| python query_message.py` 等落 UNKNOWN，原因 `QUERY_COMMAND_BRANCH_UNCERTAIN` |
| 其他目录子 Session | 读取器、正常执行与 `reconcileDispatchedTask` 恢复/停止复核路径均排除，任务保持 UNKNOWN |
| 已验证归属子 Agent 完成查询 | SUCCEEDED，`evidenceSource` 为 `['SUBAGENT']` 且 `evidenceCount=1` |
| 诊断日志包含敏感脚本参数 | 直接读取 SQLite `institution_api_task_events` 原始 `detail` 列，无 Token、密码、msgSn、参数名或脚本路径明文 |

- 完整本地回归：
  - 16 个非浏览器 API 套件合计：**293 通过 / 0 失败 / 1 跳过**（其中 `test:stability` 131 项，其余 15 套件 162 通过 / 1 项历史跳过）。
  - R2 延迟失败事件连续 20 次：`pass=20 fail=0`。
  - `typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。

### 8.7 内网复测补充说明（基于第一轮审核后新规则）

1. **自定义 MCP 必须显式配置**：若机构排查使用自定义 MCP 工具而非 DBHub，启动 C 服务前必须配置 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS`（多个以英文逗号分隔），否则即使返回数据也会在 `ignoredTools` 中显示 `MCP_TOOL_NOT_QUERY`。文档检索工具 `mcp__docs__search` 请预期看到 `MCP_KNOWLEDGE_RETRIEVAL`，不再视为证据。
2. **脚本 stdout 输出契约建议**：内部 Python 查询脚本建议退出时输出明确的 JSON 信封（成功 `{"success":true,"records":[...]}` 或失败 `{"status":"failed","error":"..."}`），或至少保证非空业务结果输出。若脚本出错但进程返回 0 且打印了 `status:failed`/`success:false`/`ok:false` 信封或 Traceback，平台会稳定识别为 `QUERY_SCRIPT_EXECUTION_FAILED` 并保持 `UNKNOWN`；若业务明细数组中记录本身交易失败（如 E02），不影响排查任务正常 SUCCEEDED。
3. **避免依赖 Shell 条件回退写法**：模型若生成 `... || python query.py` 或 `非目录切换命令 && python query.py`，平台无法确认查询分支执行，会标记 `QUERY_COMMAND_BRANCH_UNCERTAIN` 并落 UNKNOWN；推荐直接使用 `python <脚本路径>` 或 `cd <目录> && python <脚本路径>`。
4. **子会话目录一致性**：若 Subagent 通过 `task` 指定了与当前机构场景工作目录不同的 `location.directory`，其内部查询将不再计入本任务证据（正常与重启恢复一致），排查时请确保子 Agent 在场景工作目录下运行。

---

## 9. R14 第二轮专项整改（审核基线 `9c19ebbb`，CONDITIONAL PASS）

> 本轮审核正式关闭 R14-5（无关 MCP 误识别）与 R14-8（模块拆分），R1～R13 验收结论继续有效。本轮仅定向整改 **R14-4、R14-6、R14-7**，不扩大已关闭问题范围，不修改 `main`，保持 B 平台 HTTP 契约、Skill、权限与启动方式不变。

### 9.1 四层分离模型（L1 → L2 → L3 → L4）

| 层次 | 含义 | 判定位置与依据 | 典型拒绝原因码 |
| --- | --- | --- | --- |
| L1 工具调用完成 | OpenCode 工具调用本身已完成且未报错 | `query-evidence-policy.ts` 检查 `session.tool.success` 事件或 part `state.status` 为 `completed/success`、进程无非零退出码（不采用 `executed`） | `TOOL_FAILED`、`TOOL_NOT_COMPLETED` |
| L2 查询脚本实际执行成功 | 查询分支确实被执行、进程未非零退出、脚本自身未声明执行失败 | `query-script-evidence.ts` 的 `guaranteedExec` 条件链递推、`exitCode` / `Exit code: N` 检查、`envelopeVerdict` 失败信封/Traceback 判定 | `TOOL_FAILED`（进程非零退出）、`QUERY_SCRIPT_EXECUTION_FAILED`（输出 `success:false` / `status:failed` / Traceback 等）、`QUERY_COMMAND_BRANCH_UNCERTAIN` |
| L3 业务查询取得有效证据 | 输出具有可正向验证的查询结果、明确无数据结果或明确成功契约 | `assessScriptOutput` 九类 `ScriptOutputKind` 中仅 `EXPLICIT_SUCCESS`、`VERIFIED_BUSINESS_DATA`、`VERIFIED_EMPTY_RESULT` 三类返回 `isQuery=true`；自定义 MCP 仅认 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS`（R14-5 不变） | `QUERY_SCRIPT_NO_OUTPUT`、`QUERY_SCRIPT_PROGRESS_ONLY`、`QUERY_SCRIPT_OUTPUT_UNVERIFIED`、`QUERY_OUTPUT_TRUNCATED` |
| L4 排查任务完整结束 | Agent 形成完整结论且存在当前任务归属的 L3 证据 | `execution-state.ts` 仲裁：无有效查询证据时即使模型自述「已完成排查」也落 `UNKNOWN` + `INSTITUTION_RESULT_UNVERIFIED`，绝不自动重投 Prompt | 顶层 `rejectionReason` 保持 `NONE` 或 `QUERY_EVIDENCE_MISSING` |

严格禁止 `exitCode === 0 && output.length > 0`、禁止仅凭命令文本含脚本名或模型自述判成功；正向证据分类全部由输出结构/明确结果语义给出，不以关键词黑名单代替。

### 9.2 R14-4（P0）脚本输出判断根因与最终方案

**审核基线 `9c19ebbb` 遗留根因**：
1. 旧 `ScriptOutputKind` 含 `OUTPUT_PRESENT` 并直接返回 `isQuery: true`，导致 `INFO start`、`INFO connecting...` 等纯日志被判为查询证据；
2. `extractRootJsonObjects` 用 `seenText`（文本字符串集合）去重，使 `false → true → false` 第三条与第一条文本相同被滤掉，错误采用第二条 `true`；
3. `query-script-evidence.ts` 只取前 32768 字符，且 `query-evidence-policy.ts` 的 `extractContentText` 又做 `.slice(0, 8000)` 截断，长日志末尾的 `{"success":false}` 完全不可见；
4. 旧花括号扫描遇到大量未闭合 `{` 时逐个尝试内层匹配，存在 O(n²) 卡顿风险。

**最终方案（`query-script-evidence.ts` + `query-evidence-policy.ts`）**：
- **九类输出语义**：`EXPLICIT_SUCCESS`、`EXPLICIT_FAILURE`、`VERIFIED_BUSINESS_DATA`、`VERIFIED_EMPTY_RESULT`、`PROGRESS_ONLY`、`QUERY_NOT_EXECUTED`、`UNVERIFIED_OUTPUT`、`NO_OUTPUT`、`TRUNCATED_UNVERIFIED`（完整覆盖任务书七类语义）。
- **有界头尾窗口**：`buildHeadTailWindow` 取前 16KB + 后 48KB（拼接处补换行防粘连），单次线性栈扫描（O(n) 时间）只记录根级 `{`/`[` 闭合区间，嵌套业务对象不作为独立信封候选；行级兜底只解析未被已闭合区间覆盖的纯 JSON 行。合并候选存入以 `start` 偏移为键的 `Map` 并升序排序——**只按原始位置去重，绝不按文本内容去重**，同一脚本输出在一次 `assessScriptOutput` 内只解析一次。
- **顶层信封优先级**：失败（`success:false`/`ok:false`/`status∈{failed,failure,error}`，或不含业务负载时非空 `error`）> 显式未执行（`queryExecuted:false`/`skipped:true`/`querySkipped:true` → `QUERY_NOT_EXECUTED`）> 过程态（`status∈{running,pending,initializing,...}` 且无业务数组 → `PROGRESS_ONLY`）> 明确成功（`success:true`/`ok:true`/`status∈{success,succeeded,ok,completed}`）。绝不向 `records`/`data` 内部下钻，业务交易自身 `tradeStatus:FAILED`/`E02` 不误判脚本失败。
- **末位有效结果与内部重试**：比较 `lastEnvelope.start` 与 `lastBusiness.start`（非空/空业务数组或 `recordCount:0`/`total:0`），取位置靠后者；Traceback 之后存在更晚的成功信封时允许内部重试成功，否则判 `EXPLICIT_FAILURE`。
- **纯文本与截断**：非日志行正向命中明确查询计数（如「共查询到 3 条」）或明确无数据语义才给 `VERIFIED_*`；全部非空行均为 `INFO/DEBUG/...` 或连接/初始化进度短语时归 `PROGRESS_ONLY`；其余普通非空文本归 `UNVERIFIED_OUTPUT`。存在 OpenCode `metadata.truncated` 标记、截断提示或未闭合根容器且无有效契约时返回 `TRUNCATED_UNVERIFIED`（诊断码 `QUERY_OUTPUT_TRUNCATED`）。
- **额外修复的分词 bug**：`splitShellSegments` 原实现在段切分第一遍保留了开引号却丢弃闭引号，导致带引号路径后接其他参数时引号配对错位、路径与参数粘连为一个 token（如 `python "D:\业务 查询 工具\query_packet.py" --msgSn "001 A"` 未识别）。已改为成对原样保留开闭引号，由 token 化阶段统一剥离引号，中文/空格/引号 Windows 路径正确识别。

### 9.3 R14-6（P1）复合 Shell 完整条件链根因与方案

**根因**：旧实现只检查查询脚本段的「直接上游」是否为 `cd`，忽略 `cd` 前面是否受条件短路约束（如 `false && cd scripts && python query_message.py; echo done` 中 `cd` 与 `python` 均未执行，末尾 `echo done` 却以退出码 0 输出 `done`）。

**方案**：
- 保留顶层 `&&`、`||`、`;`、`|` 连接符语义（引号外切分，单 `&` 保留给 PowerShell 调用运算符与 `2>&1`）；
- 递推 `guaranteedExec[i]`：首段恒 `true`；`&&` 后继段只有在「前段本身 `guaranteedExec` 为 `true` 且前段为纯目录切换或纯环境赋值」时才为 `true`；`;`、`|` 后继段为 `true`（必然启动，但管道下游 `head`/`tail` 等只读过滤器不作为业务查询）；
- 含 `||` 的复合命令除 stdout 已明确给出 `EXPLICIT_FAILURE`（优先报 `QUERY_SCRIPT_EXECUTION_FAILED`）外，统一保守返回 `QUERY_COMMAND_BRANCH_UNCERTAIN`；
- 若存在 `guaranteedExec=false` 的已识别查询脚本段且没有必然执行段产出有效 L3 证据，返回 `QUERY_COMMAND_BRANCH_UNCERTAIN`；脚本确定执行但输出无法归属为查询结果（如 `python query.py; echo done` 仅输出 `done`）返回 `QUERY_SCRIPT_OUTPUT_UNVERIFIED`；
- `HARNESS_INSTITUTION_QUERY_COMMANDS`（`shellCommandPrefixes`）仅放宽「是否查询命令」识别，同样经过 `guaranteedExec` 分支检查与 `mapOutputToClassification` 输出契约判断，**不能绕过 L2/L3**。不实现完整 Shell 解释器。

### 9.4 R14-7（P0）实际场景目录归属根因与方案

**根因**：工作台启动目录（如 `D:\teamai`）下并存机构（`D:\teamai\institution`）、公管（`D:\teamai\public`）、数据分析（`D:\teamai\analysis`）等多个场景。上一轮把子会话目录边界统一写成了 `this.deps.workspace`（启动根目录）并在恢复路径回退 `context.workspace ?? nativeDirectory`，导致机构任务可采纳公管目录子 Agent 的证据。

**方案（三条路径共用 `child-session-reader.ts` 同一套纯函数与 `execution-state.ts` 二次防线，不各写一套逻辑）**：
- **正常执行**：`task-runner.ts` 以 `prepared.binding.directory` 作为 `sceneDirectory` 写入 `RoundBaseline.expectedDirectory` 与 `state.beginRound`；`institution-integration.ts` 的 `readStatusSnapshot` 优先用传入的实际场景目录（回退 `currentConfig?.binding.directory`，不再用启动根目录代替场景目录）。`child-session-reader.ts` 的 `readVerifiedChildMessages` 与 `verifyChildSessionCandidate` 联合校验：
  1. `parentID` 严格等于父会话 ID（即便客户端 `session.list` 忽略过滤参数返回了其他任务的子会话也拒绝，报 `CHILD_SESSION_OWNER_MISMATCH`）；
  2. `location.directory` 必须非空且等于实际场景目录或位于其合法下级目录，否则报 `CHILD_SESSION_DIRECTORY_MISMATCH`（含目录缺失）；
  3. 创建时间不早于本轮投递时间（扣除时钟容差），否则报 `CHILD_SESSION_ROUND_MISMATCH`。
  被拒绝的子会话**不读取消息、不加入向下扩展队列**（防止跨场景父会话充当桥接跳板）；只有通过核验的子会话 ID 才进入 `childSessionIDs`，从而子会话原生工具事件也经 `acceptsChildSession` 闸门受同一目录边界约束。`execution-state.ts` 的 `observeSnapshot` 内部再按 `expectedSceneDirectory` 和时间窗复核一遍快照中的 `childSessions` 作为二次防线。
- **路径规范化比较（不用字符串 `startsWith`）**：`normalizeDirectorySegments` 对真实存在的绝对路径用 `realpathSync.native` 解开 Junction/软链（失败退回词法规范化），统一 `\`→`/`、消除重复斜杠与 `.`/`..` 段（`..` 到达盘符根或文件系统根后不再向上逃逸）；盘符路径或 Windows 平台忽略大小写。逐级比对路径段数组（段数与前缀每段严格相等），因此 `institution-evil`（前缀陷阱）与 `..\public`（穿越）均被拒绝，而指向场景内部的软链/Junction 合法、指向场景外的链接被 realpath 识别后拒绝。
- **重启恢复与停止复核统一入口**：`unconfirmed-stop-monitor.ts` 确认停止后调用与 `recover()` 完全相同的 `reconcileDispatchedTask`。`RecoveryContext` 新增 `sceneDirectory`（当前有效 `binding.directory`）与 `fingerprint`（当前有效配置指纹），`workspace` 仅作上下文保留、**绝不作为证据边界**。
  在 `reconcileDispatchedTask` 中依次联合校验：
  - 配置指纹：两者均存在且 `row.fingerprint !== context.fingerprint` → `UNKNOWN(RECOVERY_DRIFT)`，不采证据；
  - 原 Session 归属元数据：`harnessOwner === row.id`、`harnessIntegration === 'platform-b'`、`harnessScenario`（若存在）为 `'institution-message-inspection'`，任一不符 → `UNKNOWN(RECOVERY_UNVERIFIABLE)` + 诊断 `CHILD_SESSION_OWNER_MISMATCH`；
  - 根 Session 实际目录 `verifiedRootDirectory = native.location.directory`：必须非空，且当 `context.sceneDirectory` 非空时两者 `isSameSceneDirectory` 成立，否则落 `UNKNOWN(RECOVERY_DRIFT/RECOVERY_UNVERIFIABLE)` 并写七字段诊断 `CHILD_SESSION_DIRECTORY_MISMATCH`，绝不回退到启动根目录扩大范围；
  - 通过后以 `verifiedRootDirectory` 为 `expectedDirectory` 读取子会话并收集拒绝原因。
  全程禁止 `session.prompt()` / `session.create()`，保持原 `prompt_sent_at` 计算的截止时间不变。
  同时修复了 `recoverInstitutionTasks` 组装 `recoveryContext` 时漏传 `workspace` 等上下文字段的隐患。
- **场景配置在启动根目录本身的支持**：因边界取自实际生效的场景目录（根目录配置场景时 `binding.directory` 就是该根目录），故场景本身配置在启动根目录时正常支持，无需强制用户改目录结构。

### 9.5 统一诊断与前端中文说明

- 七字段结构完全不变：`observedTools`、`successfulTools`、`recognizedQueryTools`、`ignoredTools`（`{name, reason}`）、`evidenceSource`、`evidenceCount`、`rejectionReason`（仍为 `NONE` 或 `QUERY_EVIDENCE_MISSING`）。
- 子会话等非单工具拒绝原因在 `ToolEvidenceAccumulator` 中以固定工具标识 `child_session`（`CHILD_SESSION_DIAGNOSTIC_NAME`）写入 `ignoredTools`，不污染 `observedTools` / `recognizedQueryTools`。同一任务多个工具时，首次失败原因与后续成功工具分别记录（交叉场景 C 已验证）。
- 新增/细化原因码与中文说明（`query-evidence-diagnostics.ts` + `InstitutionTaskManagementPage.tsx`）：

| 原因码 | 管理页中文说明要点 |
| --- | --- |
| `QUERY_SCRIPT_EXECUTION_FAILED` | 查询脚本明确执行失败（非零退出码之外的脚本自身失败信封/异常栈） |
| `QUERY_SCRIPT_NO_OUTPUT` | 查询脚本未返回内容 |
| `QUERY_SCRIPT_PROGRESS_ONLY` | 仅返回脚本运行过程信息（启动/连接/初始化/未执行查询），未取得查询结果 |
| `QUERY_SCRIPT_OUTPUT_UNVERIFIED` | 无法确认有效查询结果（非空输出无明确业务契约或归属） |
| `QUERY_COMMAND_BRANCH_UNCERTAIN` | 无法确认查询脚本实际执行（条件短路/多段条件分支） |
| `QUERY_OUTPUT_TRUNCATED` | 查询结果被截断，无法完整核验 |
| `CHILD_SESSION_DIRECTORY_MISMATCH` | 子会话不属于当前场景目录（或目录缺失/根会话目录与当前场景不一致） |
| `CHILD_SESSION_OWNER_MISMATCH` | 子会话归属不一致（parentID 链或任务归属元数据不符） |
| `CHILD_SESSION_ROUND_MISMATCH` | 子会话不属于当前执行轮次（早于本轮投递时间） |

- 安全边界：诊断只经 `safeToolName`（固定字符集）与固定原因码枚举生成，序列化上限 960 字符（始终完整 JSON），绝不写入 SQL、命令参数、完整 stdout、密码或 Token；已通过直接读取 SQLite `institution_api_task_events.detail` 原始列的测试验证。

### 9.6 本轮变更文件清单

1. `web-workbench/apps/server/src/institution/query-script-evidence.ts`（R14-4/6：九类输出契约、位置去重、头尾窗口 O(n) 扫描、条件链递推、引号切分修复）
2. `web-workbench/apps/server/src/institution/query-evidence-policy.ts`（头 16KB+尾 48KB 有界文本、去除 8000 字符前缀截断、`outputTruncated` 透传）
3. `web-workbench/apps/server/src/institution/query-evidence-accumulator.ts`（上下文级归属拒绝原因聚合进 `ignoredTools`）
4. `web-workbench/apps/server/src/institution/query-evidence-diagnostics.ts`（新增原因码与 `child_session` 固定标识）
5. `web-workbench/apps/server/src/institution/child-session-reader.ts`（路径段规范化比较、`verifyChildSessionCandidate` 统一归属核验与拒绝原因回调）
6. `web-workbench/apps/server/src/institution/execution-state.ts`（`expectedDirectory` 基线与快照二次防线复核）
7. `web-workbench/apps/server/src/institution/task-runner.ts`（传递 `prepared.binding.directory` 与投递时间）
8. `web-workbench/apps/server/src/institution/recovery.ts`（统一根会话目录/指纹/元数据核验，`recoverInstitutionTasks` 补全上下文）
9. `web-workbench/apps/server/src/institution-integration.ts`（快照与恢复/停止复核 host 传递 `sceneDirectory`、`fingerprint` 与原生截断标记）
10. `web-workbench/apps/web/src/InstitutionTaskManagementPage.tsx`（新原因码中文说明）
11. `web-workbench/tests/api/institution-query-evidence.test.ts`（仅将 4 处不真实占位输出 `'查询成功'` 替换为真实 JSON 业务数据，断言未放宽、用例未删除）
12. `web-workbench/tests/api/institution-query-evidence-phase2.test.ts`（新增第二轮专项测试文件，命名匹配 `test:stability` glob 与 CI 稳定性步骤）
13. `web-workbench/docs/validation/r14-query-evidence-acceptance.md`（本文档第 9 节）

CI 工作流 `.github/workflows/workbench-offline-windows.yml` 的 `$required` 文件清单已包含所有上述服务端模块文件，无需新增清单项。

### 9.7 测试执行报告（本机 macOS + Node v22.23.4）

| 项目 | 结果 |
| --- | --- |
| 稳定性专项 `npm run test:stability` | **152 / 152 通过，0 失败，0 跳过**（原 131 项全保留通过 + 新增 21 项全通过） |
| 完整非浏览器 API 回归（16 个 npm 套件） | **304 通过 / 0 失败 / 1 历史跳过**（`test:stability` 152 项；其余 15 套件 `test:anonymous` 62、`test:sqlite` 9、`test:chat` 27 过 1 跳过、`test:interactions` 4、`test:continuations` 4、`test:reports` 2、`test:dispatch-continue` 2、`test:multi-user` 17、`test:embed` 7、`test:git` 1、`test:snapshot` 4、`test:tasks` 2、`test:events` 3、`test:lease` 7、`test:schema-static` 1，共 152 过 1 跳过） |
| R2 延迟失败事件连续 20 次 | `R2_CONSECUTIVE pass=20 fail=0` |
| 服务端 `typecheck` / 前端 `web:typecheck` | 均通过（含新增测试 TS 类型） |
| `web:build` / `smoke:local` | 均通过（本机 Node 无 MySQL/OpenCode 冒烟通过） |
| 15 路并发大输出解析耗时 | 60KB 未闭合花括号/多根对象/混合日志 15 路同时分类实测总耗时 <50ms（阈值 2000ms），无 `isQuery` 误判 |
| 真实 Python 子进程验证 | 本机真实执行 5 个临时 Python 脚本（正向业务失败明细、纯日志、重复 false/true/false、>32KB 长日志末尾失败、非零退出码 3），stdout/exitCode 送入完整 `InstitutionIntegration` 链路得到预期 SUCCEEDED/UNKNOWN，全部实跑通过、0 跳过 |
| 真实 bash 短路验证 | 通过临时标记文件实测 `false && cd ... && python ...; echo done` 与 `true || python ...` 标记文件未生成（脚本确实未执行）且分类器判 `isQuery:false`；直接执行标记文件生成且 `isQuery:true` |
| T01–T35 覆盖 | 分类器单测 + 状态机二次防线测试 + 完整 `InstitutionIntegration` + `InstitutionTaskStore` + SQLite 集成测试全覆盖：T01–T15、T16–T24 另有逐编号完整链路矩阵断言任务终态、错误码与精确原因码；T25–T35 由集成用例覆盖（含 T33 真实 `service.recover`、T34 真实 `service.recheckUnconfirmedStops`、T35 正常/恢复/停止复核一致性） |
| 交叉场景 A–D | A：`INFO start` + 模型称未查到 → `UNKNOWN` + `INSTITUTION_RESULT_UNVERIFIED` + `evidenceCount=0` + `QUERY_SCRIPT_PROGRESS_ONLY`；B：`success:true` 内嵌 `tradeStatus:FAILED/E02` → `SUCCEEDED`；C：第一次 `status:failed` 第二次成功 → `SUCCEEDED`，`ignoredTools` 保留首次 `QUERY_SCRIPT_EXECUTION_FAILED`，`promptCount=1`；D：公管目录子会话含成功 DBHub → `UNKNOWN` + `CHILD_SESSION_DIRECTORY_MISMATCH`，且跨场景子会话消息未被读取 |
| 审核 3.3 四个反例端到端 | 仅 `INFO start`、仅 `INFO connecting...`、重复 `false/true/false`、>32KB 长日志末尾 `success:false` 全部 `UNKNOWN` + `INSTITUTION_RESULT_UNVERIFIED` |
| 未在本机执行/通过的项及原因 | ① `test:embed:ui` 及 Chromium 浏览器用例：本机 `~/Library/Caches/ms-playwright` 缺少 Chromium 二进制（已实测确认），由 Windows CI `Verify standalone configuration in Windows Chromium` 步骤覆盖；② 真实 Windows PowerShell（`pwsh`）调用 Python：本机无 `pwsh` 二进制（已实测确认），PowerShell 命令文本已按 `powershell` 工具分类与端到端验证，真实 `pwsh` 语法下 Python 脚本输出行为需在 Windows 内网或目标机复核，未将文本测试伪称为 PowerShell 实机执行；Windows CI 的 `pwsh` 打包与 CMD 启动冒烟步骤会在 Windows 实机运行；③ Windows 专属路径跳过项：macOS 下 `test:chat` 中 1 项既有 Windows 专项跳过，Windows CI 实机运行。 |
| Windows 离线包构建 / CMD 启动冒烟 | 本机为 macOS 无法构建 Windows 原生离线 ZIP；已提交后由 GitHub Actions Windows 工作流构建，包含解压后逐文件 SHA256 校验、精简依赖后 `test:sqlite`/`smoke:local`、真实 `cmd.exe` 启动 `启动工作台.cmd` 并校验 `/`、`/config`、`/institution-tasks`、`/embed/institution-message` 四个页面与静态资源（对应步骤结果见最终交付说明） |

### 9.8 内网部署与验收说明

1. **离线包与 Commit 对应关系**：Windows 离线包来自分支 `feature/workbench-stability-phase1` 本轮最新 Commit 触发的 GitHub Actions 工作流 `Workbench Windows Offline Download`（Artifact 名称 `codea-workbench-windows-offline`，`OFFLINE-MANIFEST.json` 内含精确 `commit` 字段；具体下载链接、Run ID、Artifact ID 与 ZIP/包 SHA256 见提交审核回复）。
2. **是否需要配置/改动变更（明确逐项回答）**：
   - **是否新增环境变量**：**否**。仅沿用既有三个可选变量（`HARNESS_INSTITUTION_QUERY_SCRIPTS`、`HARNESS_INSTITUTION_QUERY_MCP_TOOLS`、`HARNESS_INSTITUTION_QUERY_COMMANDS`）。
   - **是否修改现有启动方式**：**否**。仍解压 ZIP 后运行 `启动工作台.cmd "D:\teamai"`。
   - **是否修改现有 Skill**：**否**。Skill 的排查流程与 Prompt 模板不要求修改。
   - **是否必须修改现有 Python 脚本**：**不强制修改所有脚本**。平台内置旧契约兼容（见下），仅当某脚本目前只打印 `INFO start`/`INFO connecting...` 等纯日志或无任何结果特征的普通文本就退出时，需要让该脚本输出真实查询结果（或按下条配置脚本名），否则平台按证据真实性要求不再把「有日志」当作「查询成功」。
3. **原有内网 Python 脚本兼容策略**：
   - 明确成功旧信封直接兼容：`{"success":true,...}`、`{"ok":true,...}`、`{"status":"success"}`（含 `completed/succeeded/ok`）；
   - 无信封但含业务结果负载的顶层 JSON 兼容：`{"records":[...]}`、`{"data":[...]}`、`{"rows":[...]}`、`{"items":[...]}` 等业务字段（数组非空或为空均可，空数组及 `recordCount:0` 判为 `VERIFIED_EMPTY_RESULT`，同样支持「查询成功但无数据」）；顶层数组 `[{...}]` 或 `[]` 也支持；
   - 纯文本明确结果语义兼容：非日志行中出现明确计数（如 `查询到 N 条`/`共查询到 N 条`）或明确无数据表述（如 `未查询到匹配报文`）可识别；
   - 明确不支持为证据的情况：`queryExecuted:false`/`skipped:true` 优先排除；只有启动/连接/进度日志；只有无业务特征的普通文本（如末尾 `done`）；被截断且末尾契约不完整；`false → true → false` 的最后一次结果以失败为准（内部重试最终成功为 `...false` 后接最后一次 `{"success":true}` 则采纳）。
4. **如何配置现有 Python 查询脚本名称**：
   - 若脚本文件名本身含 `query`/`search`/`fetch`/`inspect`/`trace`/`lookup`（如 `query_message.py`、`queryPacket.py`），无需配置即可识别；
   - 若脚本名为内部自定义名称（如 `msg_detail.py`、`report_check.py`），在启动服务前设置环境变量 `HARNESS_INSTITUTION_QUERY_SCRIPTS`，多个名称或路径后缀用英文逗号分隔，例如：
     `set HARNESS_INSTITUTION_QUERY_SCRIPTS=msg_detail.py,scripts/report_check`（支持省略 `.py` 或配置相对路径后缀；CMD 永久生效可用系统环境变量配置后重启 C 服务）；
   - 非 Python 的内部只读查询命令可用 `HARNESS_INSTITUTION_QUERY_COMMANDS` 配置命令前缀（如 `query-cli --mode packet`），但它同样必须通过上述 L2 分支与 L3 输出契约校验，只配置前缀不会让 `INFO` 日志变成查询证据；
   - 自定义 MCP 工具必须用 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS` 显式配置工具名（R14-5 规则不变）。
5. **如何在任务管理页面核查查询证据**：
   - 打开 `http://<主机>:<端口>/institution-tasks`（默认 4176），找到目标任务查看「查询证据诊断」区域；
   - 核对 `observedTools`（观测到的工具）与 `successfulTools`：若 Bash 在 `successfulTools` 中说明 L1/L2 进程退出码为 0；若 `recognizedQueryTools` 为空则看 `ignoredTools` 中的 `{name, reason}` 定位具体环节；`child_session` 条目表示子会话归属被拦截；`rejectionReason` 为 `QUERY_EVIDENCE_MISSING` 说明最终因缺有效查询证据落 UNKNOWN。
6. **再次出现 `QUERY_EVIDENCE_MISSING` 时的具体诊断步骤**：

| 步骤 | 页面 `ignoredTools.reason` 现象 | 现场含义与处置建议 |
| --- | --- | --- |
| 1 | `TOOL_FAILED` 或 `QUERY_SCRIPT_EXECUTION_FAILED` | L1/L2 脚本确实执行失败。到该 Session 工作目录手动复跑脚本（不带敏感凭据落库），检查数据库/HTTP 连通性、超时与脚本异常栈 |
| 2 | `QUERY_COMMAND_BRANCH_UNCERTAIN` | 模型生成了含 `||` 或前置非目录切换命令的 `&&` 条件链，脚本可能被短路跳过。优化 Skill 提示引导模型使用 `python <脚本>` 或 `cd <目录> && python <脚本>`，避免 `... \|\| python ...` |
| 3 | `QUERY_SCRIPT_PROGRESS_ONLY` | 脚本退出码 0 但只输出 `INFO start`/`connecting`/`queryExecuted:false`。检查脚本是否在初始化后提前 `return`、是否未进入查询分支、连接数据库失败被吞异常后未打印失败信封 |
| 4 | `QUERY_SCRIPT_NO_OUTPUT` | 脚本退出码 0 但无任何输出。检查脚本 main 入口是否被调用、是否将结果写到了文件而非 stdout |
| 5 | `QUERY_SCRIPT_OUTPUT_UNVERIFIED` | 脚本有非空输出但无明确契约（或 `python q.py; echo done` 输出 `done`）。在脚本末尾输出标准 JSON 信封 `{"success":true,"queryExecuted":true,"recordCount":N,"data":[...]}`（无数据时 `data:[]`），或显式配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` |
| 6 | `QUERY_OUTPUT_TRUNCATED` | OpenCode 工具输出被截断且末尾契约不完整，或 stdout 尾部存在未闭合 JSON。建议脚本最后单独一行输出紧凑结果摘要 JSON（避免巨型报文占满尾部窗口） |
| 7 | `CHILD_SESSION_*_MISMATCH` | 子会话目录不在当前机构场景目录下（如委派到了公管目录）、`parentID` 不符或属于历史轮次。确认 Subagent 在机构场景目录内运行，不要跨业务场景委派查询 |
| 8 | `MCP_TOOL_NOT_QUERY` / `METADATA_LOOKUP_ONLY` | 使用了未配置的自定义 MCP 或只做了表结构检索。配置 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS`；仅 `search_objects` 不算业务数据查询 |

## 10. R14 第三轮专项整改（审核基线 `cd6e9aeb`，最新权威规则）

本轮仅定向修复 R14-4.1、R14-4.2、R14-6.1 三个边界问题；R14-5、R14-7、R14-8 及 R1～R13 维持已关闭/已验收结论。为保持模块职责清晰，将脚本 stdout 结构化解析从 `query-script-evidence.ts` 拆出为 `institution/query-script-output.ts`（候选提取与来源语义、截断判定、L3 业务契约评估），`query-script-evidence.ts` 专注 Shell 条件链与输出归属，`query-evidence.ts` 兼容导出桶不变。

### 10.1 三个问题的根因与最终实现

1. **R14-4.1（P0）普通日志中的 JSON 数组误认业务结果**
   - 根因：旧实现直接 `Array.isArray(item.value)` 就把 `[1]`、`[2]`、`[]` 当作有效业务集合；又因为取「位置最靠后」候选，`{"success":false}\nINFO retry [2]` 中日志里的 `[2]` 覆盖了明确失败信封。
   - 实现：`JsonCandidate` 增加 `standalone` / `source`（`STANDALONE_JSON` | `EMBEDDED_FRAGMENT`），按同一起始行 JSON 前后是否存在非空白字符做通用边界判断（不针对具体日志文本设黑名单）。只有 `STANDALONE_JSON` 可能构成脚本级成功信封、业务数据对象或业务记录数组；`EMBEDDED_FRAGMENT` 中的成功/数组一律忽略（内嵌明确失败信封仍保留用于失败诊断）。独立数组进一步要求元素均为非空记录对象（拒绝 `[1]`/`[1,2,3]`）；独立 `[]` 仅在它本身就是完整输出且未截断时判 `VERIFIED_EMPTY_RESULT`（满足空数组需结合完整输出边界的要求）。明确失败信封保持有效，除非后续出现同一次查询的明确成功契约。

2. **R14-4.2（P0）结果截断时错误采用历史成功结果**
   - 根因：旧实现先按已解析候选得出成功，再检查截断标记；头尾窗口用 `'\n'` 拼接两段文本，也可能跨过被省略区间造出不存在的完整 JSON；`observationFromToolPart` 还把内部长文本有界读取误标为 `outputTruncated`。
   - 实现：
     - 头尾有界窗口（头 16KB + 尾 48KB）改为两个独立区域解析，永不拼接中间省略片段；候选原始偏移保持精确。
     - 先计算「最后一条完整候选之后是否仍有未闭合 `{`/`[`（疑似新执行契约未完整读取）」与「OpenCode 显式截断标记/文本截断标记」，再决定最终契约。末尾存在未完整新契约时返回 `TRUNCATED_UNVERIFIED`，绝不回退采纳历史成功；已有明确失败诊断时优先保留 `EXPLICIT_FAILURE`；OpenCode 显式截断且末尾没有完整可核验契约时返回 `TRUNCATED_UNVERIFIED`；内部头尾有界读取仍完整保留尾部契约时按最终契约判断。
     - `observationFromToolPart` 不再将内部长文本截断等同为 OpenCode 显式截断，两条 OpenCode 输出结构（`state.output` 与 `state.content[].text`）走同一判定路径。

3. **R14-6.1（P0）其他脚本成功输出覆盖查询脚本失败**
   - 根因：旧实现对整条复合命令的合并 stdout 只调用一次 `assessScriptOutput`，再把同一结果传给所有命令段，导致 `python3 query_message.py; python3 cleanup.py` 中 `cleanup.py` 的 `{"success":true}` 被归属给失败的查询脚本。
   - 实现：在评估具体段之前增加「输出归属门」。仅当必然执行且非包装的命令段中恰有一个已识别查询脚本，且其余段均为不可能产出结构化结果的纯文本回显（如 `echo done`）或管道只读过滤器时，才允许把合并 stdout 的契约归属给该查询脚本；多个独立脚本、多个查询脚本或 `echo '{"success":true}'` 等无法确认输出归属的场景，一律返回新原因码 `QUERY_COMMAND_OUTPUT_AMBIGUOUS`（中文说明：「复合命令包含多个独立执行步骤，无法确认查询结果所属脚本」）；若最后可核验契约是明确失败则保留 `QUERY_SCRIPT_EXECUTION_FAILED`。不实现完整 Shell 解释器。

### 10.2 本轮测试与验证结果

- `tests/api/institution-query-evidence-phase3.test.ts` 新增 10 组专项（共享集成夹具抽至 `tests/support/institution-evidence-fixture.ts`，phase2 复用）：
  - 候选来源单测（`standalone/source`）、R14-4.1 全部反例与正向兼容、R14-4.2 全部截断与有界窗口边界、R14-6.1 全部输出归属矩阵；
  - 完整 `InstitutionIntegration` + `InstitutionTaskStore` + SQLite 集成：全部反例在 `state.output` 与 `state.content[].text` 两种 OpenCode 结构下均 `UNKNOWN` / `INSTITUTION_RESULT_UNVERIFIED` / `evidenceCount=0` / `QUERY_EVIDENCE_MISSING`，七字段严格完整，原始 SQLite 事件 `detail` 不含 stdout 或命令参数；两次独立工具调用按 callId 分别判断且保留首次失败诊断；
  - 真实 Python 子进程输出 R14-4.1/4.2 反例与正向契约、真实 Bash 复合命令执行 7 个场景（查询失败+清理成功、查询无输出+辅助成功、失败+echo 文本/JSON、单脚本内部重试成功、单脚本正常数据、`cd` 后单脚本）均按预期落库。
- 稳定性专项：`162/162` 通过（原 152 项 + 新增 10 组），0 失败、0 跳过。
- 完整 API 回归（16 套件）：`314` 通过 / `0` 失败 / `1` 历史 Windows 专项跳过。
- R2 延迟失败事件连续 20 次：`pass=20 fail=0`；`typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。

### 10.3 内网兼容范围与推荐输出契约（不改变既有部署方式）

- **无需新增环境变量、无需修改启动方式或 Skill、不强制升级现有 Python 脚本**；沿用 `HARNESS_INSTITUTION_QUERY_SCRIPTS`、`HARNESS_INSTITUTION_QUERY_MCP_TOOLS`、`HARNESS_INSTITUTION_QUERY_COMMANDS`。
- 兼容：`{"success":true}`/`{"ok":true}`/`{"status":"success"}` 等旧信封；`{"records":[...]}`/`{"data":[...]}`/`{"rows":[...]}` 等业务数组负载；`recordCount:0`/`total:0`/空业务数组；完整独立输出为 `[]`；独立业务记录数组 `[{"...":...}]`；非日志行的明确计数/无数据文本；脚本内部失败后重试最终成功。
- 不再视为证据：日志行内嵌的 `[1]`、`[]`、`[1,2,3]` 等片段；`{"success":false}` 后仅跟 `INFO retry [2]` 等过程日志；末尾出现未闭合新契约或 OpenCode 声明截断且最终结果不可核验；多独立脚本复合命令中输出归属不可确认。
- **推荐输出契约（仅针对输出契约不合规的个别脚本）**：脚本末尾单独一行输出紧凑 JSON，例如 `{"success":true,"queryExecuted":true,"recordCount":N,"data":[...]}`（无数据用 `data:[]`），失败输出 `{"success":false,"error":"..."}`；避免把结构化成功提示通过 `echo` 或清理脚本打印。

## 11. R14 第四轮专项整改（审核基线 `6284c764`，最新权威规则）

本轮仅定向修复 R14-6.1 与 R14-4.2 的剩余边界；R1～R13、R14-5、R14-7、R14-8 维持已关闭/已验收结论，不扩大研发范围。

### 11.1 根因与最终实现

1. **R14-6.1（P0）复合命令输出归属与执行确定性耦合**
   - 根因：`classifyShellQueryCommand()` 先用 `guaranteedExec` 过滤命令段，再只把「必然执行」的段传给输出归属分析。被条件链排除的 `&& cleanup.py`、`echo '{"success":true}'` 等段因此不参与 stdout 污染分析；且旧 `isBenignTextEcho` 仅检查粗粒度 JSON 特征，无法覆盖中文查询结果、查询计数与明确无数据等正向证据类型。
   - 实现：拆分为 `analyzeCommandExecution()`（只回答查询脚本是否必然执行，保留完整 `&&` 条件链与 `||` 保守拒绝）和 `analyzeOutputAttribution()`（考察所有可能产生业务结果的段，包括 `&&`/`;` 后续段，无论是否保证执行）。结构性包装段（目录切换、纯环境赋值、无输出条件守卫 `true`/`false`/`:`、管道只读过滤器）不参与污染分析；回显安全性统一复用 `query-script-output.ts` 的 `isNeutralEchoText()`（内部调用 `hasPositiveResultContract()` 复用 L3 契约判定，并以通用结果语义词汇兜底自然语言结果描述），覆盖 JSON、中文查询结果、查询计数、明确无数据与 `Write-Output`/`Write-Host`。多独立脚本或业务回显导致归属不明时返回 `QUERY_COMMAND_OUTPUT_AMBIGUOUS`，明确失败诊断优先保留 `QUERY_SCRIPT_EXECUTION_FAILED`。不实现完整 Shell 解释器。
   - 业务原则：「查询脚本是否执行」与「其他命令是否可能向同一 stdout 写入可误认结果」是两个正交问题，不能因为某段不保证执行就把它从污染分析中排除。

2. **R14-4.2（P0）截断判定被历史成功结果短路**
   - 根因：旧实现以 `declaredTruncated && !finalKind` 判定截断风险；一旦历史成功契约使 `finalKind` 存在，后续 `INFO retrying` + 截断标记或 OpenCode 显式 `truncated` 就被放过。独立空数组也需要与完整、未截断的输出边界绑定。
   - 实现：提取独立函数 `assessOutputTruncation()`，只判断「最终有效结果是否完整可核验」，与是否曾解析出历史成功无关。区分 OpenCode 显式截断（`truncated` 元数据）、输出文本截断标记、内部头尾有界读取三类：显式截断一律拦截回退历史成功；截断标记位于最后完整结果之后或最后结果后仍有进度/重试日志时拦截；末尾未闭合新契约一律拦截；内部头尾有界读取保留完整尾部契约时不拦截。明确失败诊断始终优先；独立 `[]` 仅在完整输出且未截断时判 `VERIFIED_EMPTY_RESULT`。

### 11.2 测试与回归结果

- 新增 `tests/api/institution-query-evidence-phase4.test.ts`：A01–A10、B01–B08 共 18 项逐一覆盖分类器单测、两种 OpenCode 输出结构（`state.output` 与 `state.content[].text`）一致性、真实 `InstitutionIntegration` + `InstitutionTaskStore` + SQLite 落库（断言任务状态、错误码、`evidenceCount`、`ignoredTools.reason`、七字段完整性、禁止重投 Prompt、诊断原始事件零 stdout/命令参数泄漏），以及真实 Python 子进程与真实 Bash 复合命令执行（A01–A10 均由真实进程 stdout 驱动）。
- 稳定性专项：**169/169 通过**（原 162 项全保留 + 新增 7 组），0 失败、0 跳过。
- 完整 API 回归（16 套件）：**321 通过 / 0 失败 / 1 历史 Windows 专项跳过**（除 `test:stability` 外，其余 15 套件 152 过 / 0 败 / 1 跳过）。
- R2 延迟失败事件连续 20 次：`pass=20 fail=0`；`typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。
- PowerShell 实机边界：本机无 `pwsh`，`Write-Output`/`Write-Host` 仅做工具分类与集成验证，未伪称真实 `pwsh` 进程执行；Windows CI 的 `pwsh` 打包与 Chromium/CMD 冒烟由实机覆盖。

### 11.3 Windows 离线包

- 本轮整改 Commit `983afcd35ec7e2652cd63a74bc97a7834fd94b36`（Tree `d07bca40dda87fecf430a48e2bd03063e1d9f45d`）对应 Windows CI Run `52221362820` **Success**，12 个正式步骤全部 `success`（含 Windows Chromium 与真实 CMD 离线包启动冒烟）：
  https://github.com/lingyi9909/codea-harness/actions/runs/52221362820
- 离线包下载（Artifact `18020986040`，`codea-workbench-windows-offline`，24,057,154 字节，SHA256 `73a210e9beebb7097a62fa0f6ef6c771046cdd72bd839adba8a0288ba5efb51c`）：
  https://github.com/lingyi9909/codea-harness/actions/runs/52221362820/artifacts/18020986040
- 部署方式不变：`启动工作台.cmd "D:\teamai"`；不新增环境变量、不改 Skill、不强制升级现有 Python 脚本；旧脚本兼容范围与推荐输出契约同第 10.3 节。

## 12. R14 第五轮专项整改（审核基线 `1da4ac18`，最新权威规则）

本轮仅定向修复 R14-6.1 与 R14-4.2 的剩余边界；R1～R13、R14-5、R14-7、R14-8 维持已关闭/已验收结论，不扩大研发范围。

### 12.1 根因与最终实现

1. **R14-6.1（P0）统一复合命令输出归属判定**
   - **换行命令遗漏**：旧 `splitShellSegments()` 只识别 `;`、`&&`、`||`、`|`，引号外 LF/CRLF 独立命令未产生分段，导致 `python3 query_message.py\npython3 cleanup.py` 的清理脚本成功输出被误归属给查询脚本。现由 `parseShellCommand()` 统一切分顶层分隔符：引号外 LF/CRLF（含 CRLF）作为与 `;` 同义的串行命令边界；引号内换行保留在参数内；Bash `\` + 换行、PowerShell `` ` `` + 换行、CMD `^` + 换行视为合法续行，条件符/管道符后的换行不产生独立命令；未闭合引号、here-doc（`<<`）、Shell 控制流块与子 Shell 等无法可靠解析的语法标记 `reliable=false`，由输出归属门保守返回 `QUERY_COMMAND_OUTPUT_AMBIGUOUS`。不引入完整 Shell 解释器。
   - **管道下游无条件信任**：旧 `isOutputNeutralWrapper()` 将所有 `READ_ONLY_SHELL_COMMAND` 的管道下游段视作中性，导致 `cat previous.json`、`head -n 1 previous.json`、`echo 未查询到匹配报文`、`Get-Content previous.json` 等独立文件/回显内容被误采纳。现将「文件只读属性」与「输出来源可信性」拆分：`READ_ONLY_SHELL_COMMAND` 仅用于单段只读命令分类；新增 `isPureStdinFilter()` 与 `isNeutralPipeSegment()` 统一来源规则——只有管道链从可识别查询脚本开始、且下游每一段都是纯 stdin 过滤器（仅接受纯选项、安全选项值或筛选模式，拒绝独立文件操作数、业务回显、变量/表达式/重定向/命令替换）时，才作为中性管道段。保留 `python query.py | head -20`、`Select-Object -First 20`、`grep msgSn` 等正常场景；`echo`/`Write-Output`/`Get-Content` 及来源不明的管道段一律返回 `QUERY_COMMAND_OUTPUT_AMBIGUOUS`，明确失败诊断仍优先保留 `QUERY_SCRIPT_EXECUTION_FAILED`。
   - 保留 `analyzeCommandExecution()` / `analyzeOutputAttribution()` 职责拆分；所有分段（含 `&&`、`;`、换行后段）仍统一参与输出归属分析。

2. **R14-4.2（P0）截断结果语义边界**
   - **根因**：旧 `lastCompleteEnd` 按所有语法完整 JSON 候选计算，日志中的 `[2]`、`[]` 等 `EMBEDDED_FRAGMENT` 与普通步骤 JSON 都能把「最后完整位置」推进到截断标记之后，从而恢复历史成功。
   - **实现**：明确区分「最后一个语法完整的 JSON 片段（`JsonCandidate`）」「最后一个有效执行契约或业务结果（`EffectiveResult`）」「最后一次截断标记及其后的执行活动」。新增 `EffectiveResult` 语义类型与 `findLastTruncationMarker()`：`assessScriptOutput()` 仅将独占整行且命中脚本信封或业务负载的候选计入 `effectiveResults`，并以 `lastEffectiveEnd` 作为截断判定的结果边界；`assessOutputTruncation()` 按**最后一次**截断标记与最后有效结果的位置关系判断，要求截断标记之后存在可独立核验的有效最终结果才允许认定查询成功。保留 OpenCode 显式 `truncated` 的保守判断、内部头尾有界读取的完整尾部契约兼容性、明确失败诊断优先级与真实重试成功兼容性；不针对具体日志文本增加特判。

### 12.2 测试与回归结果

- 新增 `tests/api/institution-query-evidence-phase5.test.ts`：C01–C10、D01–D08 全部覆盖分类器单测、两种 OpenCode 输出结构（`state.output` 与 `state.content[].text`）一致性、真实 `InstitutionIntegration` + `InstitutionTaskStore` + SQLite 落库（断言任务状态、错误码、`evidenceCount`、`ignoredTools.reason`、七字段完整性、禁止重投 Prompt、诊断原始事件零 stdout/命令参数泄漏），以及真实 Python 子进程与真实 Bash 复合命令执行（LF/CRLF 换行、历史文件管道、中文回显管道均由真实进程 stdout 驱动）。另覆盖引号内换行、三类续行、here-doc/控制流保守拒绝与多次截断标记。
- 稳定性专项：**178/178 通过**（原 169 项全保留 + 新增 9 组），0 失败、0 跳过。
- 完整非浏览器 API 回归（16 套件）：**330 通过 / 0 失败 / 1 历史 Windows 专项跳过**（其中 `test:stability` 178 项；其余 15 套件 152 过 / 0 败 / 1 跳过）。
- R2 延迟失败事件连续 20 次：`R2_CONSECUTIVE pass=20 fail=0`；`typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。
- PowerShell 实机边界：本机无 `pwsh`，`Get-Content`/`Write-Output`/`Select-Object` 仅做工具分类与集成验证，未伪称实机执行；Windows CI 的 `pwsh` 打包与 Chromium/CMD 冒烟由实机覆盖。

### 12.3 Windows 离线包

- 本轮整改 Commit `a77a845e86a5c9da290aebcdde1021bb7a57d88e`（Tree `01efc55f1ccc9ceea1fc89b284f8a1a3d82c1ea9`）对应 Windows CI Run `52232502618` **Success**，12 个正式步骤全部 `success`（含 Windows Chromium 与真实 CMD 离线包启动冒烟）：
  https://github.com/lingyi9909/codea-harness/actions/runs/52232502618
- 离线包下载（Artifact `18025471019`，`codea-workbench-windows-offline`，24,061,018 字节，SHA256 `2c90b7e4dd6025a55379b86e3edd78711e053f71e5b27a20aff64c6df97da61d`）：
  https://github.com/lingyi9909/codea-harness/actions/runs/52232502618/artifacts/18025471019
- 部署方式不变：`启动工作台.cmd "D:\teamai"`；不新增环境变量、不改 Skill、不强制升级现有 Python 脚本；旧脚本兼容范围与推荐输出契约同第 10.3 节。

## 13. R14 第六轮专项整改（审核基线 `f9f17b95`，最新权威规则）

本轮仅处理 R14-6.1 查询输出来源可信性及 C02 测试假阳性；R14-4.2 与其余已关闭事项维持原验收结论，不扩大研发范围。

### 13.1 根因与最终实现

新增独立模块 `apps/server/src/institution/query-command-source.ts`，将命令输出来源判定收敛为四类互斥分类，停止以散点黑名单修补：
- `QUERY_SCRIPT`：已识别查询脚本，允许进入业务结果判断；
- `NEUTRAL_WRAPPER`：可证明无独立业务输出的目录切换、环境赋值、无输出守卫；
- `STDIN_FILTER`：按逐命令形式白名单可证明仅消费当前 stdin 的过滤器；
- `UNPROVEN`：无法证明输出来源的其他命令，拒绝作为查询成功证据。

`query-script-evidence.ts` 收敛为命令分段（`parseShellCommand`）、条件链执行分析（`analyzeCommandExecution`）与输出归属门（`analyzeOutputAttribution`），三类职责保持独立；L3 契约判定仍在 `query-script-output.ts`。

1. **管道过滤器参数归属（P0）**
   - 根因：旧实现用通用「模式过滤器 + 值选项」规则覆盖所有命令，把 `grep -e success previous.json` 中的 `previous.json` 误当作第二个筛选表达式；且 POSIX 选项大小写不敏感匹配导致 `grep -f`（外部模式文件）被误认为 `grep -F`（固定字符串）。
   - 实现：`FILTER_FORMS` 逐命令声明合法布尔开关、带值选项与位置参数语义；`grep` 家族的 `-e`/`--regexp` 为显式表达式选项，显式指定后禁止任何位置操作数（grep 会将其解释为文件输入），无显式表达式时最多允许一个位置表达式；`-f`/`--file`、`-r`/`-R`、`-d`、PowerShell `-Path`/`-LiteralPath`/`-InputObject` 等独立输入选项不进入白名单；POSIX 命令严格区分选项大小写，PowerShell 命令大小写不敏感；未知选项、额外文件操作数、选项缺少参数值、多级管道中任一环节不可证明均返回 `QUERY_COMMAND_OUTPUT_AMBIGUOUS`。保留 `head -20`、`grep -e success`、`grep success`、`Select-Object -First 20`、`Select-String -Pattern ...`、`2>&1` 等正常场景。

2. **单个 `&` 命令连接符（P0）**
   - 根因：旧解析器只识别 `&&`，单个 `&` 留在同一 token 列表中且只取首个 `.py` 参数，导致 `python3 query_message.py & python3 cleanup.py` 的 `cleanup.py` 输出被误归属查询脚本。
   - 实现：`parseShellCommand()` 显式区分段首 PowerShell 调用运算符 `& python ...`、`2>&1`/`>&2`/`<&0` 重定向与 `&>` 全流重定向；其余单 `&` 在 Bash 表示后台执行、CMD 表示命令连接，方言与输出来源无法可靠证明，标记 `reliable=false` 并由输出归属门返回 `QUERY_COMMAND_OUTPUT_AMBIGUOUS`；保留 `cd scripts; & python ...` 等正常调用。

3. **动态回显来源（P0）**
   - 根因：旧 `isNeutralTextEcho()` 仅检查正向结果词汇与括号，将 `echo "$PREVIOUS"` 这类环境变量展开视为静态中性文本。
   - 实现：新增 `isStaticNeutralEcho()`，要求 `echo`/`Write-Output`/`Write-Host` 全部参数为静态中性文本（拒绝 `$VAR`、`${VAR}`、`$(...)`、反引号命令替换、CMD `%VAR%`/`!VAR!`、PowerShell `$env:VAR`、括号表达式等动态来源），再复用 L3 正向契约语义判定；不执行命令、不读取真实环境变量内容、不增加敏感信息落库；保留 `echo done` 等正常场景。

4. **C02 测试假阳性（P1）**
   - 根因：真实 Bash `-c` 原始字符串中的 `\r` 不是命令分隔符，第一个脚本实际未执行（打开 `query_message.py\r` 失败）而第二个脚本成功、退出码仍为 0；旧用例仅检查退出码与分类器结果，形成假阳性。
   - 实现：保留 CRLF 解析器专项测试；真实 Bash 用例增加独立执行标记文件、stderr 为空、实际 stdout 精确匹配与执行顺序断言，并从真实 Bash 用例集移除 C02；新增专项核验真实 Bash 原始 CRLF 行为（标记仅 `CLEANUP`、stderr 非空、stdout 仅 cleanup 输出），明确不将 Bash 结果描述为 PowerShell/CMD 执行；Windows CI 新增 `Verify PowerShell and CMD CRLF command separator semantics` 步骤，用真实 `pwsh` 与 `cmd.exe` 分别验证 CRLF 两条命令的执行标记与顺序；离线包必需文件清单纳入 `query-command-source.ts`。

### 13.2 测试与回归结果

- 新增 `tests/api/institution-query-evidence-phase6.test.ts`：E01–E10 全通过；请求数据 `msgSn=000123` 与历史文件 `msgSn=OTHER` 严格区分；E01–E05 均断言 `evidenceCount=0`；每条用例同时验证模型回答「未查询到匹配报文」与「找到 1 条异常报文」且均不得凭回答产生成功证据；覆盖 `state.output` / `state.content[].text`、真实状态机 + SQLite 落库、七字段、错误码、`ignoredTools.reason`、`promptCount=1` 与零 stdout/命令参数/报文编号泄漏；E01–E07/E09/E10 由真实 Python/Bash 子进程驱动并核验执行标记、stderr、stdout 与顺序。
- 第五轮测试修正 C02 假阳性并扩充真实 Bash 执行标记与 stderr 断言。
- 稳定性专项：**184/184 通过**（原 178 项全保留 + 新增 1 项 C02 语义核验 + 第六轮 5 组），0 失败、0 跳过。
- 完整非浏览器 API 回归（16 套件）：**336 通过 / 0 失败 / 1 历史 Windows 专项跳过**（`test:stability` 184 项；其余 15 套件 152 过 / 0 败 / 1 跳过）。
- R2 延迟失败事件连续 20 次：`R2_CONSECUTIVE pass=20 fail=0`；`typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。
- PowerShell / CMD 实机边界：本机无 `pwsh`/`cmd.exe`，其命令文本仅做工具分类与集成验证，实机换行与打包由 Windows CI 步骤覆盖。

### 13.3 Windows 离线包

- 本轮运行代码 Commit `199af4c8f0be4c64fd1ca4cf79582e192cd1a7a3`（Tree `242883b79bb2a746174e7ee32c579d3f2e74d545`）；最终远程 Commit `32a6958564e86b11154fc9e8bce61065992f44b9`（Tree `73511cd22397490edbf9d599e31cb722164804c5`）对应 Windows CI Run `52257960555` **Success**，13 个正式步骤全部 `success`（含 Windows Chromium、真实 PowerShell/CMD CRLF 换行语义与解压后 CMD 启动冒烟）：
  https://github.com/lingyi9909/codea-harness/actions/runs/52257960555
- 离线包下载（Artifact `18034467596`，`codea-workbench-windows-offline`，24,077,644 字节，SHA256 `537110f5ee03a6a5794293fefba6b8c8c0dfffefac6f22b639008f904195fc8d`）：
  https://github.com/lingyi9909/codea-harness/actions/runs/52257960555/artifacts/18034467596
- 其中 Windows CRLF 语义实测步骤由 Node 校验器调用真实 `powershell.exe -NoProfile -Command` 与 `cmd.exe /d /s /c`，通过独立执行标记文件、stderr 为空及 stdout/markers 严格比对，验证两条 CRLF 分隔命令按 `QUERY → CLEANUP` 顺序实际执行；CMD 脚本首行 `@echo off` 仅用于关闭命令行回显噪声，不改变 CRLF 分隔语义。
- 部署方式不变：`启动工作台.cmd "D:\teamai"`；不新增环境变量、不改 Skill、不强制升级现有 Python 脚本；旧脚本兼容范围与推荐输出契约同第 10.3 节。

## 14. 代码精简与可维护性重构交付（研发基线 `3b7cf9e6`）

本轮暂停第七轮补丁式 Shell 特殊命令整改，按三阶段提交完成复杂度收敛；不新增业务功能、不扩大产品范围、不改 B 平台 HTTP 契约、不合并 `main`。全部历史轮次/任务编号注释已统一清理，相关过程说明保留在本文档。

### 14.1 三阶段 Commit / Tree 与行数对比

| 阶段 | Commit | Git Tree | 变更范围 | 行数变化（含新增共享模块） |
|---|---|---|---|---|
| 基线 | `3b7cf9e67c05468a25daffd06bf57e5948ccd2bb` | `7c9e4958ffc0b29e54548716296ad8c7e3425542` | 重构起点 | — |
| 阶段一 | `d1fe9ae6edd12ccd65c579e11d5d92c93a22d77d` | `80f133fef1602ec433a9d9e266bf41bbbc33a34c` | 查询识别、输出契约、业务结果、执行状态机 | 10 文件 +770 / -1131（净 -361） |
| 阶段二 | `51abe23f0e120866ffe50b64adf8486bd3c984df` | `95ad2ce613875a2cb10c463e64b2c8d2c0abde06` | 接口调度、异常恢复、存储、诊断 | 9 文件 +323 / -346（净 -23，另抽取共用快照读取 90 行） |
| 阶段三 | `e0be15bb73692008bfa7b7df1a52b40abe4972b5` | `d55a42e24326e7964d185b5879186095dafc58d6` | 前端消息处理、状态管理、重复刷新及全局注释清理 | 20 文件 +104 / -274（净 -170） |
| 阶段三补充（终态校验） | `500a17e51de832bbd3c0748ea630d7da7d7e0bef` | `a57caae08ac2946a49ba8b47bf3b937a9164567a` | 在线 SSE 终态触发权威快照校验并修正活跃轮询判定 | 2 文件 +5 / -2 |
| 交付补充（离线包清单） | `8ac7d2de35511995dc7795a94bbb1c2dfcbeca51` | `db64b782b81a99b2e235b483f359b65b89184bb5` | 离线 ZIP 必需文件清单纳入共用快照读取模块并补全交付记录 | 代码 +1 行，文档 +66 行 |
| 交付补充（轮询收敛） | `8c17e745fb339b7c763f10d3e36edf03b692f086` | `6f63e62779e0a0dc3f52a39dd6d906148273b88c` | 收敛轮询降频区间并确保浏览器终态断言窗口 | 代码 +4 / -3，文档 +1 行 |
| 合计（按 Git Tree 对比） | `3b7cf9e6..8c17e745` | — | 36 个代码/测试/配置文件，另交付文档 +67 行 | 代码 **+1202 / -1751（净 -549 行）** |

核心查询识别三文件行数对比（`query-command-source.ts` + `query-script-evidence.ts` + `query-script-output.ts`）：**1424 → 853 行（-571 行，-40.1%）**，且未通过压缩格式、删除必要业务注释或把逻辑转移到其他文件制造下降；`query-evidence-policy.ts` 维持 370 行不变。

重点文件明细：
| 文件 | 重构前 | 重构后 |
|---|---:|---:|
| `query-command-source.ts` | 429 | 253 |
| `query-script-evidence.ts` | 403 | 272 |
| `query-script-output.ts` | 592 | 328 |
| `business-contract.ts` | 361 | 337 |
| `execution-state.ts` | 705 | 655 |
| `result-evidence.ts` | 203 | 149 |
| `institution-integration.ts` | 1142 | 1068 |
| `institution-task-store.ts` | 903 | 893 |
| `task-runner.ts` | 476 | 466 |
| `recovery.ts` | 469 | 426 |
| `DirectChat.tsx` | 455 | 453 |
| `InstitutionTaskManagementPage.tsx` | 538 | 550 |
| `progressiveMessages.ts` | 148 | 已删除（逐字动画取消） |
| `institution/snapshot-reader.ts` | 0 | 90（正常执行与恢复共用） |

### 14.2 删除与合并的重复逻辑

- **查询识别（阶段一）**：用「实际命令入口识别」替换任意 token 搜索的 `findPythonScriptArgument()`；四类来源分类收敛到 `query-command-source.ts`；删除低频参数白名单与复杂通用 Shell 语法推演；`query-script-evidence.ts` 与 `query-script-output.ts` 分别只负责「执行确定性与输出归属」和「头尾有界窗口 + JSON 候选 + 有效业务结果」；单次线性栈扫描替代重复扫描，消除大输出 O(n²) 退化。
- **业务结果与状态机（阶段一）**：建立唯一业务结果入口，删除 `legacyBusinessOutcome`、`BUSINESS_OUTCOME_SAMPLING`、`samplingRecorded`、`sampling` 字段及诊断事件，清理 `parseStructuredResult`、`isQueryTool`、`collectQueryEvidence`、`hasStructuredBusinessResult`、`RESULT_DIAGNOSTIC_EVENTS` 等无调用方的兼容导出。
- **正常执行与恢复（阶段二）**：新增 `institution/snapshot-reader.ts` 统一并行读取活跃状态、收件箱、消息、权限、表单与已归属子会话；删除 `InstitutionIntegration.readNativeForms()` 与 `recovery.readOptionalForms()` 两份重复表单读取；`native-stop.ts` 新增 `interruptWithUnconfirmedReport()`，统一中断确认、停止不可确认诊断与并发占位登记，消除 `task-runner.ts` 与 `recovery.ts` 两条路径分叉；`task-runner.ts` 删除本地重复 `Snapshot` 类型与冗余 `runTask()` 包装。
- **存储与诊断（阶段二）**：`institution-task-store.ts` 用统一 `transaction()` 收敛 4 处 BEGIN/COMMIT/ROLLBACK；`finalizeRecovery()` 合并 `failRecovery()`/`markUnknownRecovery()` 的状态更新与诊断写入；抽取 `adminBase()`、`payloadHashFor()`，统一 `retentionCutoff()`；`institution-failure-diagnostics.ts` 复用系统错误码正则常量；`recovery.ts` 合并过期与配置漂移两条分支。
- **前端（阶段三）**：删除 `progressiveMessages.ts` 的 `TextReveal`/`MessageReveal` 逐字动画与 rAF 时钟驱动，SSE 分片与快照合并后直接渲染；删除 `DirectChat.tsx` 每次消息更新对完整消息列表做 `JSON.stringify` 的 `progressSignature`，改为固定数量轻量字段的 `progressKey`；轮询按 SSE 连接状态降频（阶段三初始为「在线 6s/20s、离线 2.5s/8s」，最终收敛为「活跃 2.5s、在线空闲 8s、断线恢复 5s」），SSE `requests` 与生命周期终态事件即时触发权威状态校验；删除无用 `createdSession` ref；`InstitutionTaskManagementPage.tsx` 统一 `refresh()`/`selectTask()`/`handleAccessError()`，自动刷新仅驱动列表与未结束任务详情，已结束任务不再每 5 秒重复请求详情与日志；删除已废弃的 `BUSINESS_OUTCOME_SAMPLING` 文案标签。

### 14.3 取消的复杂兼容规则及影响

- 取消任意 token 搜索 Python 脚本名、PowerShell 复杂过滤器与低频参数兼容白名单。影响：注释、普通参数及历史文件输出中的脚本名不再被误认；无法明确证明查询执行及结果来源的命令一律返回证据不足（`QUERY_COMMAND_OUTPUT_AMBIGUOUS` / `UNPROVEN`），不扩大工具权限。
- 取消 `BUSINESS_OUTCOME_SAMPLING` 新旧规则并行采样。影响：不再产出该诊断事件，业务结果判定唯一入口保持不变；已同步移除对应测试断言与前端标签。
- 取消逐字动画与整表 `JSON.stringify` 进度签名。影响：流式内容即时显示，长会话不再因逐字重绘与序列化开销掉帧；`stuck` 15 秒无输出提示仍由轻量 `progressKey` 准确驱动。
- 明确取消的测试项同步调整：`tests/api/institution-query-evidence-phase7.test.ts` 中已取消低频过滤器断言；`tests/ui/progressive-messages.test.ts` 中逐字动画相关 3 项替换为「即时渲染」断言，其余 SSE 分片合并、重叠补齐与工具进度锚定用例全部保留。

### 14.4 核心能力回归结果（最终代码 Commit `8c17e745`）

- 稳定性专项 `npm run test:stability`：**189 通过 / 0 失败 / 0 跳过**。
- API 目录全量 `node --experimental-strip-types --test tests/api/*.test.ts`：**259 通过 / 0 失败 / 1 历史 Windows 专项跳过**。
- R2 延迟失败事件连续 20 次：`R2_CONSECUTIVE pass=20 fail=0`。
- UI 流式与生命周期专项 `tests/ui/progressive-messages.test.ts`、`embedded-stream.test.ts`、`execution-lifecycle.test.ts`：**11 通过 / 0 失败**。
- `typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。
- B 平台请求/响应契约、任务幂等与重复提交保护、Prompt 禁止盲目重放、并发控制与背压、超时/中断/异常恢复、Session 归属与场景目录隔离、原生失败事件优先级、查询证据不足禁止成功、数据脱敏、内网 Skill/Python 脚本与 Windows 离线部署兼容性均未削弱。

### 14.5 Windows 离线部署包与 CI 排障

- 首次 CI（Run `52270603298`，Commit `e0be15bb`）在步骤 7「Verify standalone configuration in Windows Chromium」失败：在线 SSE 降频轮询后缺少终态权威快照校验，浏览器用例等待最终结论超时。补充 Commit `500a17e5` 后在 `chatStream.ts` 生命周期事件触发一次状态校验，并在 `DirectChat.tsx` 活跃轮询判定中纳入 `pendingExecution`，Run `52272272246` 步骤 7 与步骤 8（PowerShell/CMD CRLF 语义）均通过。
- Run `52274362154`（Commit `8ac7d2de`）步骤 7 再次偶发失败：若 SSE 在终态事件前未就绪，在线空闲 20s 轮询间隔会错过 5s 浏览器断言窗口。进一步将轮询降频收敛为「活跃 2.5s、在线空闲 8s、断线恢复 5s」（仍较原 0.9s/1.8s 明确降频），由 SSE 生命周期事件触发单次即时校验。
- 离线包必需文件清单已纳入阶段二新增的共用模块 `apps/server/src/institution/snapshot-reader.ts`。

- **最终 CI 通过**：Run `52276909654`（Job `161667310113`），Commit `8c17e745fb339b7c763f10d3e36edf03b692f086`，Workflow `Workbench Windows Offline Download` 结论 `success`。关键步骤全部通过：步骤 6「Verify source and standalone contracts」、步骤 7「Verify standalone configuration in Windows Chromium」、步骤 8「Verify PowerShell and CMD CRLF command separator semantics」、步骤 11「Package and verify every extracted file」（逐个校验 `OFFLINE-MANIFEST.json` 中的文件字节数与 SHA256，包含新增共用模块 `snapshot-reader.ts`）、步骤 12「Smoke actual CMD launcher from extracted offline ZIP」（单 CMD 启动、三页面、HTML/JS、SQLite、无需 npm install/build/MySQL）、步骤 13「Upload ready-to-run offline ZIP」。
- **Windows 离线部署包**：
  - Artifact 名称：`codea-workbench-windows-offline`
  - Artifact ID：`18041219217`
  - Run / 下载页：`https://github.com/lingyi9909/codea-harness/actions/runs/52276909654/artifacts/18041219217`
  - 大小：`24071372` 字节（约 22.96 MiB）
  - SHA256（Artifact ZIP）：`b73a92c903787e95bd119da0b448ee5b532c9fe52aa62bb52c2260552d1a3707`
  - 保留至：`2027-01-11T10:41:53Z`
  - 解压后进入 `web-workbench`，运行 `.\启动工作台.cmd "D:\teamai"`；包内 `OFFLINE-MANIFEST.json` 记录逐文件字节数与 SHA256，且已由步骤 11 全量核验。

## 15. R15 独立审核定向整改（审核 Commit `6b820c2c`，CONDITIONAL PASS）

第一、第二阶段通过，第三阶段有条件通过；历史 R14 查询证据整改事项全部关闭，不再安排 Shell 特殊命令扩展及大规模代码重构。本轮仅完成以下两项小范围优化，不扩大研发范围。

### 15.1 R15-1（P1）轮询状态闭包问题

- 根因：原轮询 Effect 读取的是创建时的 `state`/`pendingExecution` 闭包，任务经 idle 快照确认结束后，下一次间隔仍可能按 2500ms 持续轮询。
- 修复：`DirectChat.tsx` 新增 `statusRef`/`pendingRef` 与统一 setter `updateStatus`/`updatePending`，所有状态更新同步写入实时引用；新增 `apps/web/src/chatPolling.ts`，`startChatPoll()` 每轮通过 `readState()` 读取实时引用，请求完成后先更新业务状态再计算下一次间隔，不把业务状态放进 Effect 依赖，定时器链持续运行且不重复请求。
- 验收：执行中 2500ms、在线空闲 8000ms、断线空闲 5000ms；任务完成后即使没有新的 SSE 事件，也自动恢复空闲轮询频率。

### 15.2 R15-2（P2）已完成任务详情重复请求

- 根因：`detailRefresh` 由 `detail.status` 派生并在 `autoRefresh` 与 0 之间切换，首次打开已结束任务或任务转入终态时依赖变化会额外触发一轮详情及日志请求。
- 修复：新增 `apps/web/src/institutionDetailRefresh.ts` 的 `createDetailRefreshControl()`，`InstitutionTaskManagementPage.tsx` 以独立刷新计数驱动详情与日志 Effect：首次打开与手动刷新必刷，运行中随自动刷新更新，详情返回终态仅记录状态而不递增计数，终态自动停止刷新且手动刷新始终有效。

### 15.3 自动化验证与交付

- 新增 `tests/ui/refresh-control.test.ts`（4 项）：断言三档轮询间隔、idle 快照后无 SSE 事件时的精确请求时间序列、不重建定时器读取实时引用的请求序列，以及详情首次打开/运行中/终态/手动刷新的请求次数；已纳入 `npm run test:chat` 与 Windows CI 步骤 6。
- **最新 Commit / Git Tree**：`9b09634fe1c34f088e9ce16fa7f7665c591456d6` / `9d6fe1e4a14b2c5d23cd519febf0ec8c8bfd1a4c`。
- **回归结果（Commit `9b09634f`）**：
  - `typecheck`、`web:typecheck`、`web:build`、`smoke:local` 全部通过。
  - `tests/ui/refresh-control.test.ts` 新增 4 项全部通过；UI 流式与生命周期专项共 **15 通过 / 0 失败**；`npm run test:chat` **29 通过 / 0 失败 / 1 历史跳过**。
  - `npm run test:stability`：**189 通过 / 0 失败**；API 目录全量：**259 通过 / 0 失败 / 1 历史 Windows 专项跳过**；R2 连续 20 次：`R2_CONSECUTIVE pass=20 fail=0`。
- **Windows 离线包 CI**：Run `52284564829`（Job `161692751829`），结论 `success`，步骤 1～13 全部通过（含新增轮询与刷新控制自动化测试、Windows Chromium 配置校验、离线包逐文件哈希校验与 CMD 启动冒烟）。
  - Artifact：`codea-workbench-windows-offline`，ID `18044314125`
  - 下载地址：`https://github.com/lingyi9909/codea-harness/actions/runs/52284564829/artifacts/18044314125`
  - 大小：`24078059` 字节（约 22.96 MiB），SHA256（Artifact ZIP）：`b0602a912ff88fda59c7f1ef20b7ab1a6bed716808d4fce8d67135ea26545e45`

## 16. P0 定向整改：修正 OpenCode `executed` 字段语义误判

### 16.1 根因与修复

OpenCode 2.4.2 的 `executed` 来源于 `providerExecuted`（是否由模型提供方执行），本地正常执行成功的工具同样可能返回 `executed:false`。原实现在 `query-evidence-policy.ts` 中以 `executed === false` 直接判 `TOOL_NOT_EXECUTED`，导致内网机构报文排查所有工具均被判未执行，最终 `QUERY_EVIDENCE_MISSING` / `INSTITUTION_RESULT_UNVERIFIED`。

按「仅删除错误判断、简化代码」原则完成：

- 删除 `classifyToolObservation()` 中 `executed === false` 判断，删除 `ToolObservation`、`NativeEventInput`、`SnapshotMessage`、事件解析与观测转换中不再需要的 `executed` 字段传递；同步删除 `TOOL_IGNORE_REASON.TOOL_NOT_EXECUTED` 与前端对应错误文案。
- 工具执行状态统一依据 `session.tool.success` / `session.tool.failed` 事件与 `state.status`（`completed`/`success`/`error`/`failed`/`running`）；保留进程退出码、业务查询工具识别与脚本输出契约校验，不放宽执行权限。
- 事件流（`observationFromNativeEvent`）、主会话快照与子会话快照（`observationFromToolPart`）三条路径共用同一分类入口，语义一致；权限拦截只依据 `permission.asked` / `PERMISSION_REQUIRED` 显式事件，不再从 `executed` 推断。

### 16.2 回归测试与验证

- 修正 `tests/api/institution-query-evidence.test.ts`、`tests/api/institution-query-evidence-audit.test.ts` 中依赖 `executed` 的错误预期与类型字段。
- 新增 `tests/api/institution-executed-field-p0.test.ts`（5 项，自动纳入 `test:stability` 与 API 全量回归）：
  1. `executed:false + completed + 有效查询结果`：事件流、主会话快照、子会话快照三条路径均通过；
  2. `executed:false + error`：工具判 `TOOL_FAILED`，不得作为成功查询证据；
  3. `executed:false + running`：判 `TOOL_NOT_COMPLETED`，不得判定完成；
  4. 查询脚本非零退出或明确执行失败（含 `{"success":false}` / Traceback）：仍不得通过；
  5. 仅执行 `read` / `write` 等非查询操作：仍不得作为业务查询证据。

- **代码 Commit / Git Tree**：`a204dd7c8cefbc64e9662eba191fdb6c8f92b12c` / `daf2a0eb8bcddd1cbb9333d977d08b7caf8c0504`；CI 诊断注解补充 `9583a5a7bd3cc7d8d6ec1d7fdf21f3cf043e78e8` / `2f463dc2520d1939f359268617c8f300016879ef`（仅工作流阶段诊断输出，不改业务代码）。
- **回归结果（Commit `a204dd7c`）**：
  - `typecheck`、`web:typecheck`、`web:build`、`smoke:local`、`test:sqlite` 全部通过。
  - 新增 `tests/api/institution-executed-field-p0.test.ts` 5 项全部通过；稳定性专项 `npm run test:stability` **194 通过 / 0 失败**，API 目录全量 **264 通过 / 0 失败 / 1 历史跳过**，UI 专项 **15 通过 / 0 失败**，R2 连续 20 次 `R2_CONSECUTIVE pass=20 fail=0`。
- **Windows 离线包 CI**：Run `52433515185` 步骤 11 偶发失败（无法读取完整作业日志，仅 exit code 1；必需文件清单、类型检查、构建、浏览器与 pruned runtime 步骤均通过），在工作流步骤 11 增加 `::error::` 阶段诊断注解后，Run `52435124471`（Commit `9583a5a7`）全 16 步 `success`。
  - Artifact：`codea-workbench-windows-offline`，ID `18107809455`
  - 下载地址：`https://github.com/lingyi9909/codea-harness/actions/runs/52435124471/artifacts/18107809455`
  - 大小：`24082208` 字节（约 22.97 MiB），SHA256（Artifact ZIP）：`040e4da292fb8aedbf416b6f1c748bb38b6aea3a2c3d0b40633244f4c6668ecc`
