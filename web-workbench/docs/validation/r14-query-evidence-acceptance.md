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

- **统一工具分类 `classifyToolObservation`**：先判执行状态（`executed !== false`、状态为 `completed`/`success`、无进程非零退出码），再判业务语义：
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
  - 维护 `nativeToolIndex`（Session -> callId -> `{name, input}`，上限 500 条淘汰最旧项，工具终态/整轮终态清理），把解析后的 `toolCallId`/`toolInput`/`toolOutputText`/`exitCode`/`executed` 仅传入内存状态机；写日志的 `detail` 仍只有固定工具名或脱敏失败摘要。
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
   - 若工具因权限未执行，诊断面板中该工具 `ignoredTools.reason` 会出现 `TOOL_NOT_EXECUTED` 或伴随 `PERMISSION_REQUIRED` 失败，此时应走现场权限审批，不要通过放宽证据规则解决。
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

- `TOOL_NOT_EXECUTED`：OpenCode 权限/规则拦截未实际执行（检查权限，不是识别规则问题）。
- `TOOL_FAILED`：工具状态为 `error/failed` 或进程非零退出码（修脚本或命令本身问题）。
- `QUERY_SCRIPT_EXECUTION_FAILED`：进程退出码 0 但脚本输出 Traceback 或 `success:false`/`status:'error'`（修脚本内部异常，不能用假成功过关）。
- `QUERY_SCRIPT_NOT_RECOGNIZED`：Shell 命令没有命中查询脚本命名/配置或 `HARNESS_INSTITUTION_QUERY_COMMANDS`（配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 后重启 C 服务再发新任务复测）。
- `DIRECTORY_OR_FILE_READ`：仅执行 `ls`/`dir`/`cat` 等目录或文件查看（正确忽略）。
- `PREPARATION_ONLY`：仅加载 Skill 或读取说明文件（正确忽略）。
- `METADATA_LOOKUP_ONLY`：仅查数据库表结构（如 `dbhub_search_objects`），需补充实际业务 SQL 查询。
- `ORCHESTRATION_WRAPPER_ONLY`：只调用了 `task`/`execute` 等包装器而无可核验的实际查询工具（若确由子 Agent 查询，确认子会话 `parentID` 链路与本轮时间窗）。
- `MCP_TOOL_NOT_QUERY`：MCP 工具名无查询动词或含写动词；若确为内部查询 MCP，配置 `HARNESS_INSTITUTION_QUERY_MCP_TOOLS`。

## 8. R14 第一轮独立审核定向整改（R14-4～R14-8）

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
