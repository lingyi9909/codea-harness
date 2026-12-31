# 智能工作台 R18 机构报文排查执行判定机制整改说明

## 1. 根因分析

R17 仅对 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 显式配置的脚本放宽了输出格式校验；内网默认启动方式未配置额外环境变量时，仍然存在两层强绑定：

1. **脚本名称强绑定**：`query-command-source.ts` 仅凭名称关键词（`query`/`search`/`fetch`/`inspect`/`trace`/`lookup`）识别默认脚本，其余业务脚本直接落 `QUERY_SCRIPT_NOT_RECOGNIZED`。
2. **输出格式与任务终态强绑定**：即使名称推测命中，未命中内置 JSON 字段契约时仍产生 `QUERY_SCRIPT_OUTPUT_UNVERIFIED` / `QUERY_EVIDENCE_MISSING`，且 `execution-state.ts` 要求 `hasCompletedQueryTool === true` 才允许任务 `SUCCEEDED`，导致默认使用场景下正常查询频繁落 `UNKNOWN (INSTITUTION_RESULT_UNVERIFIED)`。

## 2. 调整后的任务成功与失败判定流程

R18 将**工具执行事实**、**严格查询证据（用于诊断）**与**任务最终状态**三层解耦：

1. **硬性异常优先（直接 `FAILED` 或 `UNKNOWN`）**：
   - OpenCode 原生执行失败/中断、人工权限阻断、人工表单阻断 -> `FAILED`；
   - 原生执行超时 -> `UNKNOWN`；
   - 显式结构化负向状态（`status=failed/error/timeout/blocked/...`）或显式必要后置步骤未恢复失败 -> `FAILED`；
   - 最终回答为空、阶段性回复或 Agent 明确表示无法完成/继续排查/证据不足 -> `UNKNOWN`。
2. **工具执行事实与严格查询证据判定**：
   - 严格查询证据（`isQuery`）：保留 DBHub SQL、显式配置脚本/MCP/命令前缀及结构化业务数据识别，作为可观测的查询诊断依据。
   - 默认零配置业务脚本执行事实（`isBusinessExecution`）：当未设置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 时，单一确定性 Python 脚本执行（可带安全前置 `cd`/环境变量赋值及纯 stdin 过滤器管道），满足「进程退出码 0 + 非空输出 + 非仅静态回显 + 无明确失败/Traceback/非零退出 + 非仅进度日志 + 非不可核验截断」，即确认本轮存在真实业务执行，**不限制脚本名、JSON 字段名、字段值或普通中文/多行文本格式**。
   - 同脚本重试与未恢复失败保护：聚合器按真实调用时间顺序（`scriptId` 仅内存追踪，绝不落库）跟踪每个已执行 Python 脚本的最终结果；同脚本前几次失败后重试成功可正常恢复（R18-07），若业务查询脚本失败且未恢复、仅其他未验证脚本（如报告脚本）成功，则由未恢复失败保护拦截（R18-11）。
3. **任务最终状态**：
   - `hasEffectiveBusinessExecution = hasCompletedQueryTool || (hasCompletedBusinessExecution && !hasUnrecoveredScriptFailure)`；
   - 满足真实业务执行、OpenCode 正常结束、取得完整最终结论且无未恢复异常时，正常返回 `SUCCEEDED`（不再仅因 `QUERY_SCRIPT_OUTPUT_UNVERIFIED` 或 `QUERY_EVIDENCE_MISSING` 否决）。

## 3. 删除与保留的规则说明

- **解除/简化的强限制**：
  - 解除默认启动下对 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 的前置依赖；
  - 解除默认启动下对 Python 脚本 JSON 字段名/字段值/成功信封契约的强绑定；
  - 解除默认启动下对脚本名称必须包含 `query`/`search`/`trace` 关键词的强绑定；
  - 简化 `query-script-evidence.ts` 重复分段解析与分支返回模板。
- **保留的核心保护**：
  - OpenCode 原生失败/中断/超时、权限阻断、表单阻断、Session/子 Agent 目录与归属校验；
  - 仅加载 Skill、读取文件、查看目录、`--help`、写文件、非 Python 普通未知命令均不得成功；
  - 进程非零退出、Traceback、`success:false`/`ok:false`/`status:failed`、顶层非空 `error`、空输出、仅进度日志、不可核验截断、复合命令短路/多脚本输出归属不明均继续拦截；
  - 显式配置环境变量（`HARNESS_INSTITUTION_QUERY_SCRIPTS` / `REQUIRED_SCRIPTS` / `QUERY_MCP_TOOLS` / `QUERY_COMMANDS`）作为可选增强能力保留；
  - 目标系统业务失败报告（如下游查询失败、认证失败、交易失败）继续正常返回 `SUCCEEDED`。

## 4. R18-16 ～ R18-23 定向加固要点

- **R18-16 / R18-22（三态脚本结果追踪）**：聚合器通过 `unrecoveredFailedScripts` 明确区分三类调用：
  1. 有效查询或默认业务执行成功（`adopted === true`）：采纳，并清除同一规范化脚本的历史失败；
  2. 明确执行失败（`statusKind === 'FAILED'`）、明确声明未执行（`{"queryExecuted":false}`）或不可核验截断（`QUERY_OUTPUT_TRUNCATED`）：记录为未恢复失败，等待同一脚本的有效重试恢复；
  3. 正常退出但未形成查询证据（如 `save_report.py` 退出码 0 且无 stdout、纯过程日志）：不新增失败，也不清除已有失败，从而兼顾「查询成功 + 静默辅助脚本 → `SUCCEEDED`」与「查询失败 + 空输出/进度重试 + 报告成功 → `UNKNOWN`」。
- **R18-17（Python 准备操作拦截）**：在零配置默认业务执行入口，仅接受明确的 `.py` 脚本执行，拒绝 `python --version` / `-V` / `--help` / `-h` 及未显式配置的 `python -m <module>`（如 `pip`、`venv`、`site` 等版本、环境与依赖检查命令），归类为 `PREPARATION_ONLY`（`recognitionSource: 'NONE'`，`adopted: false`）。
- **R18-18 / R18-21（OpenCode `input.workdir`、`cd /d` 与路径统一规范化）**：读取 OpenCode 2.4.2 原生 `shell.input.workdir`（回退会话/子会话工作目录），串联命令内 `cd`/`cd /d`/`chdir`/`pushd`/`Set-Location`，通过统一 `resolveNormalizedPath` 规范化 Windows 盘符、UNC、POSIX、大小写、斜杠与相对/绝对路径。同一脚本以 `workdir` + 相对路径失败后改用绝对路径成功可正常恢复，不同目录同名脚本严格隔离；路径仅用于内存判定，绝不落库。
- **R18-19（任务判定与诊断展示统一）**：默认零配置业务脚本被采纳时，单次调用明细 `verdict` 记录为 `BUSINESS_EXECUTION_ACCEPTED`、`diagnostics.rejectionReason` 置为 `NONE`、`QUERY_EVIDENCE_DIAGNOSTIC` 以 `INFO` 级别落库；管理页明确区分「业务执行已确认」与「严格查询证据已识别」，同一调用行绝不同时展示“采纳：是”与“不采纳”，也不在 `SUCCEEDED` 任务上把严格证据为 0 展示成失败原因。
- **R18-20（OMITTED 占位记录测试修复）**：`tests/api/institution-r18-default-compat.test.ts` 排除压缩占位行 `status === 'OMITTED'` 后校验至少存在 1 条真实调用且全部 `adopted === false`。
- **R18-23 / R18-24（Windows 原始启动文件双击体验与相对路径修复）**：`start-chat.cmd` 先基于调用方当前目录完成 `%~f1` 绝对路径解析，再 `pushd "%~dp0"` 切换至程序目录，修复相对路径与跨目录调用偏差；保留带参数启动及多参数报错行为，无参数双击启动进入交互式目录输入/拖入/`browse`/取消流程，绝不擅自指定默认目录或新增配置文件，并将真实 Windows CMD 专项（W01–W08）纳入 Windows 离线包 CI。

## 5. 协议边界、独立辅助脚本与 Windows 双击启动复核

### 5.1 独立辅助脚本与任意命名业务脚本的协议边界

OpenCode 当前 `shell` 工具协议仅提供 `{command, exitCode, stdout}`，不含区分「业务查询脚本」与「纯参数解析/报告生成脚本」的语义角色字段。因此：

- **可可靠拦截的场景**：版本/环境/依赖检查命令（R18-17）、`--help`/`--version`、仅读文件/列目录/加载 Skill（R18-10）、查询脚本失败后仅辅助/报告脚本成功（R18-11/R18-16/R18-18）。
- **协议边界**：若整轮**没有任何查询失败记录**，仅独立调用单个 `.py` 辅助脚本并输出非空自定义 JSON/文本，工作台在不引入文件名黑名单、JSON 白名单或自然语言正则的前提下，无法仅凭 `shell` 协议区分它与任意命名的业务查询脚本（R18-06）。
- **处理方案**：
  1. 零配置默认保留开箱即用，不要求修改 Skill、Python 脚本或环境变量；
  2. 对需要严格限定可信查询脚本范围的现场，可按需配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS`（白名单开启后未配置辅助脚本立即拦截）；
  3. 后续如需在零配置下严格区分脚本角色，建议在 Skill 或 OpenCode 工具扩展元数据中提供可选的脚本角色声明，由工作台直接读取。

### 5.2 Windows 双击启动体验与相对路径兼容（R18-23 / R18-24）

`启动工作台.cmd` 与 `start-chat.cmd` 在保留原有带参数启动方式的基础上完成了两项兼容性加固：
1. 带参数启动时先在调用方目录完成 `%~f1` 绝对路径解析，再 `pushd "%~dp0"` 切换至工作台目录，保证相对路径、跨目录调用与含空格/中文路径正确解析；
2. 无参数双击启动时由 `scripts/launch-workbench.mjs` 的 `resolveWorkspaceDirectory()` 提示用户输入/拖入目录路径或输入 `browse` 打开文件夹选择框，校验目录存在后再继续原有启动流程；非交互环境无参数启动直接报错退出（退出码 2），绝不擅自回退默认目录，也不新增启动配置文件。相关 W01–W08 场景已纳入 `tests/api/local-session.test.ts` 与 Windows 离线包 CI。

## 6. 与新设计直接冲突的旧测试调整说明

1. `tests/api/institution-r17-decision.test.ts`（`r17-7-inferred-parse`）：原断言要求零配置下独立运行 `parse_query_input.py` 输出 `{"input_type":"msgSn"}` 返回 `UNKNOWN`，与 R18-02/R18-05/R18-06 零配置自定义 JSON 兼容要求直接冲突。现改为同时校验两项：零配置下任务 `SUCCEEDED`（严格查询诊断仍诚实记录 `QUERY_SCRIPT_OUTPUT_UNVERIFIED`），配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 后未配置脚本仍返回 `UNKNOWN`。
2. `tests/api/institution-query-evidence.test.ts`（`unrecognized-tool-diag`）：原场景以 `python scripts/collect_helper.py` 充当未识别命令验证 `UNKNOWN` + 七字段脱敏，与 R18-06 零配置任意 Python 脚本兼容直接冲突。现改为使用非 Python 未识别命令（`custom-helper-cli scripts/collect_helper.sh`）保留 `UNKNOWN`、七字段诊断与零敏感泄露断言。
