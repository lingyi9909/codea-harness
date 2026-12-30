# R16 业务查询证据校验机制简化及向前兼容验收与运维文档

## 1. 背景与定位

R14 稳定性升级引入脚本输出正向契约后，有效关闭了“仅日志/截断/短路/未执行却误报成功”的假成功问题，但对内网既有 Python 查询脚本的输出格式依赖过强：当脚本返回自定义结构化 JSON（如 `{"total_logs":12}`、`{"total_logs":0}`）时，机构报文排查 API 会误判为 `INSTITUTION_RESULT_UNVERIFIED / QUERY_SCRIPT_OUTPUT_UNVERIFIED`。

R16 在完整保留既有稳定性能力（SQLite 清理与幂等、并发控制、重启恢复、会话/子会话目录归属、脱敏、B 平台契约与 Windows 离线部署）的前提下，恢复对既有内网脚本的向前兼容，不要求改造现有 Skill 和 Python 脚本。

## 2. 核心机制与整改清单（R16-1 ～ R16-12）

| 编号 | 整改点 | 实现机制 |
| :--- | :--- | :--- |
| R16-1 / R16-2 | 业务查询证据判定与配置化兼容 | 复用 `HARNESS_INSTITUTION_QUERY_SCRIPTS`，支持纯脚本名与 `脚本=字段名:类型\|字段2:类型2` 声明既有业务结构（支持 `nonneg-int`/`number`/`array`/`object`/`string`/`boolean`），不硬编码具体业务字段名；拒绝 `exitCode===0 && output.length>0` 或任意非空 JSON 放行 |
| R16-3 / R16-8 / R16-11 / R16-12 | 多脚本独立归属、跨消息顺序与必要步骤约束 | 按 `callId` 独立判断每次调用，数据来源优先级与真实执行时间顺序解耦（按消息时间及 `order:'desc'` 还原跨消息先后，同消息保留原 part 顺序）；通过 `HARNESS_INSTITUTION_REQUIRED_SCRIPTS` 明确声明必要步骤，严格区分三种状态：<br>1. **执行失败**（`FAILED` / `REQUIRED_STEP_FAILED`）：必要步骤最终失败且未重试恢复；<br>2. **步骤缺失**（`UNKNOWN` / `REQUIRED_STEP_MISSING`）：存在有效业务查询结果但必要步骤完全未调用；仅当本轮全部查询证据为结构化空结果（如 `total_logs:0`、`records:[]`）且结论确认无匹配数据时允许无数据提前结束；<br>3. **重试恢复**（`SUCCEEDED`）：先失败后成功按真实调用顺序正确放行；先成功后失败按最终失败拦截 |
| R16-4 / R16-9 | 双字段读取与事件/快照合并 | 合并读取 OpenCode `state.content` 与 `state.output`（任一处含明确失败/非零退出优先保留失败语义）；同一 `callId` 下快照单纯缺字段时保留事件流有效证据，但快照含明确失败、`{"truncated":true}`、`metadata.truncated` 或非零退出时无论是否缺入参均优先否决 |
| R16-5 / R16-10 | 按调用脱敏明细与省略优先级 | 诊断新增可选 `callRecords`（兼容历史七字段记录），总长严格控制在 960 字节预算内；超过上限时优先保留关键查询与失败记录，并显式写入 `OMITTED_CALLS:<n>` 提示，不落库原始命令参数、输出、SQL 或业务报文 |
| R16-6 | 顶层错误优先否决 | 顶层非空字符串或对象 `error`（如 `{"error":"permission denied","total_logs":0}`）无条件判为 `QUERY_SCRIPT_EXECUTION_FAILED`，不得被 `total_logs:0` 等配置字段覆盖；不影响业务记录数组中的交易失败字段 |
| R16-7 | 显式配置脚本严格范围 | 当 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 已显式配置时，Python 查询脚本严格限定在配置范围内，未配置辅助脚本即使文件名含 `query`/`trace`/`search` 且返回 `{"success":true}` 也不得冒充查询证据；未显式配置时保留历史名称推测兼容；DBHub、显式配置 MCP 与显式命令前缀能力保持不变 |

## 3. 环境变量配置说明

所有配置均为可选，不改变既有 B 平台请求/响应契约；修改环境变量后重启 C 服务生效，不会重投已结束任务。

| 环境变量 | 作用 | 格式与说明 |
| :--- | :--- | :--- |
| `HARNESS_INSTITUTION_QUERY_SCRIPTS` | 显式声明可信业务查询 Python 脚本及可选结果字段类型 | 多个条目用英文逗号 `,` 或分号 `;` 分隔。条目支持两种写法：<br>1. 纯脚本名：`query_packet.py`（沿用默认成功信封/业务负载契约）<br>2. 带字段契约：`log_collector.py=total_logs:nonneg-int` 或 `biz_detail.py=detail_info:object\|matched_items:array`。<br>**注意**：配置该变量后，未列出的 Python 脚本不再按文件名关键词推测为查询脚本，请勿将参数解析或报告生成脚本配置入此变量 |
| `HARNESS_INSTITUTION_REQUIRED_SCRIPTS` | 显式声明必须执行成功的后续必要步骤脚本（R16-8 / R16-12） | 多个脚本用逗号 `,` 或分号 `;` 分隔，如 `generate_report.py`。<br>- 未配置该变量时保持历史兼容；<br>- 命中该配置的脚本最终失败且未在后续重试中恢复，整轮结束时判定 `FAILED`（`REQUIRED_STEP_FAILED`）；<br>- 整轮中完全未找到该脚本的调用记录时，不得直接判成功，返回 `UNKNOWN`（`REQUIRED_STEP_MISSING`）；仅当全部查询证据均为明确空结果（如 `{"total_logs":0}` / `{"records":[]}`）且最终回答确认无匹配数据时允许无数据提前结束；<br>- 该配置中的脚本不会自动获得业务查询证据资格 |
| `HARNESS_INSTITUTION_QUERY_MCP_TOOLS` | 显式声明业务查询 MCP 工具名 | 逗号分隔，支持完整工具名或 `__` 后的裸工具名 |
| `HARNESS_INSTITUTION_QUERY_COMMANDS` | 显式声明只读业务查询命令前缀 | 逗号分隔，按命令入口前缀匹配，仍受输出契约与分支归属校验 |

## 4. Windows 配置示例

### 4.1 Windows CMD（推荐双引号包裹整条赋值，避免 `|` 被 CMD 解析为管道）

```bat
set "HARNESS_INSTITUTION_QUERY_SCRIPTS=log_collector.py=total_logs:nonneg-int,biz_detail.py=detail_info:object|matched_items:array"
set "HARNESS_INSTITUTION_REQUIRED_SCRIPTS=generate_report.py"
```

### 4.2 Windows PowerShell

```powershell
$env:HARNESS_INSTITUTION_QUERY_SCRIPTS = "log_collector.py=total_logs:nonneg-int,biz_detail.py=detail_info:object|matched_items:array"
$env:HARNESS_INSTITUTION_REQUIRED_SCRIPTS = "generate_report.py"
```

### 4.3 `.env` / 启动配置文件

```ini
HARNESS_INSTITUTION_QUERY_SCRIPTS=log_collector.py=total_logs:nonneg-int,biz_detail.py=detail_info:object|matched_items:array
HARNESS_INSTITUTION_REQUIRED_SCRIPTS=generate_report.py
```

## 5. 内网升级与复验步骤

1. **备份与替换**：停止现有工作台服务，备份 SQLite 数据库文件（升级过程无表结构破坏性变更，历史任务与诊断记录完整保留），使用最新 Windows 离线安装包覆盖部署。
2. **核对配置**：
   - 如现有查询脚本均输出 `{"success":true}` 或 `records`/`data` 等通用结构，无需新增配置；
   - 如现有查询脚本输出自定义结构化字段（如 `total_logs`），按第 4 节配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS`（仅填真实查询脚本，不填参数解析与报告生成脚本）；
   - 如业务流程包含必须成功的后置报告生成脚本，可按需配置 `HARNESS_INSTITUTION_REQUIRED_SCRIPTS`。
3. **启动与联调复验**：
   - 启动工作台服务，确认 `/institution-tasks` 管理页可正常访问且历史任务正常展示；
   - 通过 B 平台分别提交：有数据查询（如 `total_logs > 0`）、无匹配数据查询（如 `total_logs = 0`）各 1 笔；
   - 在 `/institution-tasks` 展开任务详情中的「按调用诊断明细」表格，核对每次工具调用的执行状态、查询识别与证据判定是否准确，且日志中无敏感参数或业务报文泄露；
   - 如需验证故障拦截，可模拟查询脚本返回顶层 `{"error":"...","total_logs":0}` 或必要步骤返回非零退出码，确认不会被误判为 `SUCCEEDED`。

## 6. 第三轮定向整改（R16-15 ～ R16-17）

| 编号 | 问题 | 整改 |
| :--- | :--- | :--- |
| R16-15 | `recovery.ts` 误用不存在的错误码 `INTERRUPT_UNVERIFIABLE` 导致后端类型检查失败 | 恢复为原有 `INSTITUTION_ERROR_CODE.INTERRUPT_UNVERIFIED`，不新增错误码，保持原有错误码契约 |
| R16-16 | `institution-outcome.test.ts` 的 AG05「单个工具失败允许恢复」用例中，两次独立工具调用复用同一 `callID`，且模拟消息顺序与 OpenCode 实际 `order:'desc'` 不一致 | 仅修正测试数据：两次调用使用不同且稳定的 part ID / callID，消息按 `desc` 返回并以投递时间基准明确先失败后成功，并补充「仅执行失败、无有效查询证据不得判成功」反例；原 `SUCCEEDED`、Prompt 仅投递一次及业务结论断言保持不变，未改动生产判断 |
| R16-17 | 同一次查询脚本调用输出多段 JSON（如 `{"input_type":..}` / `{"total_logs":0}` / `{"success":true}`）时，末尾仅含成功状态的信封覆盖此前已确认的结构化空结果，导致无数据场景被误判为 `REQUIRED_STEP_MISSING` | `query-script-output.ts`：仅表示执行成功且自身不携带业务结果（无业务数组、非空业务对象、`recordCount`/`total` 及已配置结果字段）的成功信封，保留其前最近一次已确认业务结果的空结果语义；信封携带结果、其后出现新业务数据、或中间出现非空业务结果/失败/Traceback 时按最新有效结果更新；明确失败、非零退出、截断等否决规则不变；只在同一次输出内判断，不跨工具调用或脚本拼接；不硬编码任何业务字段名，继续复用 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 字段契约 |

R16-17 回归：`tests/api/institution-query-evidence-r17.test.ts`（分类器 + 正常执行 + 重启恢复，覆盖 `state.output` / `state.content`）：

| 场景 | 预期 |
| :--- | :--- |
| 零条业务结果 + 独立成功信封 + 明确无匹配结论（配置必要步骤） | `SUCCEEDED` |
| 零条业务结果 + 后续非空业务结果 + 必要步骤缺失 | `UNKNOWN`（`REQUIRED_STEP_MISSING`） |
| 非零条业务结果 + 独立成功信封 + 必要步骤缺失 | `UNKNOWN`（`REQUIRED_STEP_MISSING`） |
| 只有成功信封，未确认结构化空结果，必要步骤缺失 | `UNKNOWN`（`REQUIRED_STEP_MISSING`） |
| 明确失败 / 非零退出 | 不采纳为成功查询证据（`evidenceCount=0`） |
| 未配置必要步骤 | 保持现有兼容行为（`SUCCEEDED`） |
