# R17 机构报文排查接口执行判定机制专项整改记录

## 1. 整改背景

版本 `fcccbdbd91926902119c1027ce65b6e893accfb8` 在内网真实环境复验中暴露出两类过度设计导致的问题：
1. 已识别为可信查询脚本且退出码为 0、返回非空输出时，仍因未命中预定义 JSON 字段被判为 `QUERY_SCRIPT_OUTPUT_UNVERIFIED`；
2. 工具已成功执行且取得有效查询证据，但最终业务报告包含“下游系统查询失败”等目标业务故障描述时，被自然语言正则误判为 `INSTITUTION_BUSINESS_FAILED`；
3. `INSTITUTION_BUSINESS_FAILED` 缺少明确判定来源，且管理页文案提示“查看最终结论”但失败任务并未保存最终结论。

## 2. 整改要点（R17-1 ～ R17-4）

| 编号 | 模块 | 整改内容 |
| :--- | :--- | :--- |
| R17-1 | `query-script-evidence.ts` | 对已明确识别的可信业务查询脚本，在工具成功完成、退出码为 0、非空输出、无明确失败/未执行/纯进度/不可核验截断/归属不明/纯中性回显信号时，允许直接采纳为查询证据；`HARNESS_INSTITUTION_QUERY_SCRIPTS` 仅配置脚本名即可生效，原有字段契约保留为可选增强（用于零条结果提前结束识别） |
| R17-2 | `business-contract.ts`、`execution-state.ts` | 删除自然语言 `AGENT_FAILED_SIGNAL`、`AGENT_BLOCKED_SIGNAL`、`DATA_LEVEL_ERROR_REPORT`、`INVESTIGATION_COMPLETE`、`CONCLUSIVE_DATA_REPORT` 规则；禁止凭自然语言关键词将任务直接判为 `FAILED`；仅显式结构化负向状态或实际执行/必要步骤异常触发 `FAILED`；明确排查未完成/部分取证/证据不足/阶段性回复仍拦截成功（落 `UNKNOWN`） |
| R17-3 | `constants.ts`、`execution-state.ts`、`task-runner.ts`、`recovery.ts`、`InstitutionTaskManagementPage.tsx` | 新增 `DECISION_SOURCE` 六分类（`NATIVE_EXECUTION`、`TOOL_EXECUTION`、`QUERY_EVIDENCE`、`REQUIRED_STEP`、`STRUCTURED_STATUS`、`FINAL_ANSWER`），在正常执行与重启恢复的失败/待核验诊断日志中记录脱敏 JSON `{decisionSource, reason, errorCode}`；修正任务失败管理页提示与实际不保存最终结论的矛盾并增加中文标签 |
| R17-4 | 精简与旧测试迁移 | 核心 `business-contract.ts` 删除 5 组冗余自然语言正则后从 337 行降至 262 行（净减少 75 行）；`task-runner.ts` 与 `recovery.ts` 复用 `constants.ts` 公共诊断映射；仅更新与新设计明确冲突的旧断言并逐项记录原因，未批量删除测试 |

## 3. 旧测试冲突断言逐项说明

| 测试文件 | 原断言 | 调整后断言与原因 |
| :--- | :--- | :--- |
| `tests/api/institution-query-evidence-r16.test.ts` | 已配置脚本 `log_collector.py` 输出 `{"input_type":"traceId"}` 预期 `QUERY_SCRIPT_OUTPUT_UNVERIFIED`（单测与 Python 子进程各 1 处） | 调整为 `isQuery: true` / `SUCCEEDED`。R17-1 取消对已配置查询脚本输出字段格式的强制限制；未配置辅助脚本 `parse_input.py`、`generate_query_report.py` 与进度/错误/非零退出反例全部保留 |
| `tests/api/institution-outcome.test.ts` | 纯自然语言含“查询失败 / 权限不足 / 未能完成排查 / 排查中断 / 排查终止”预期 `FAILED`（`BUSINESS_FAILED` / `BUSINESS_BLOCKED`） | 调整为 `UNKNOWN`（`RESULT_UNVERIFIED` / `PARTIAL_EVIDENCE`），仍严格拦截不报成功；补充显式结构化 `{"status":"failed"}` / `{"status":"blocked"}` -> `FAILED` 以及“下游系统查询失败”完整报告 -> `SUCCEEDED` 正反例 |

## 4. 新增专项回归

- `tests/api/institution-r17-decision.test.ts`：覆盖 R17-5 全部 13 类核心场景 + R17-3 六类判定来源诊断与脱敏断言 + R17-7/R17-8 独立审核反例 + 正常执行/重启恢复/子 Agent/事件快照混合/真实 Python 子进程。

## 5. 独立审核反馈定向整改（R17-6 ～ R17-8）

| 编号 | 模块 | 整改内容 |
| :--- | :--- | :--- |
| R17-6 | `tests/api/institution-r17-decision.test.ts` | 引入 `type SpawnSyncReturns`，为真实 Python 子进程调用的 `proc` / `failProc` 显式声明 `SpawnSyncReturns<string>`，修复后端 `tsc` TS7022 |
| R17-7 | `query-command-source.ts`、`query-script-evidence.ts` | 将 `ScriptSegmentMatch` 明确拆分为 `CONFIGURED_SCRIPT`（显式配置脚本）、`INFERRED`（名称推测脚本）、`COMMAND_PREFIX`（命令前缀）三类；仅 `CONFIGURED_SCRIPT` 启用通用非空输出兼容，名称推测与命令前缀完整保留 R16 输出校验能力并恢复 `phase2` 回归通过 |
| R17-8 | `business-contract.ts` | 在现有 `PARTIAL_SIGNAL` 中补齐明确指向排查/取证/核验动作的“无法完成排查”“无法继续排查”等表达，命中的未完成回答统一落 `UNKNOWN`（`FINAL_ANSWER` / `PARTIAL_EVIDENCE`），不恢复 `AGENT_FAILED_SIGNAL`，不影响“下游系统查询失败”完整报告及重试恢复场景 |
| R17-9 | `tests/api/institution-r17-decision.test.ts` | 真实 Python 子进程 `spawnSync` 显式注入 `PYTHONIOENCODING=utf-8`（保留原 `process.env`），断言失败时输出 `mode`、`status`、`error` 与 `stderr`，修复 Windows CP1252 中文输出 `UnicodeEncodeError` |
| R17-10 | `query-script-output.ts`、`query-script-evidence.ts` | `ScriptOutputAssessment` 新增 `hasBusinessPayload` 标记；对仅凭名称推测（`INFERRED`）的脚本拒绝仅含裸成功标志（如 `{"success":true}`）的输出，防止辅助脚本冒充业务查询；显式配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 的可信脚本不受影响，继续支持任意非空业务输出与裸成功标志 |
| R17-11 | `business-contract.ts` | 在 `PARTIAL_SIGNAL` 动词-宾语分支中补齐 `本次/当前/此次/本轮` 修饰词，覆盖“无法完成本次排查”“无法继续本次排查”，返回 `UNKNOWN`（`FINAL_ANSWER` / `PARTIAL_EVIDENCE`），保留目标业务失败报告正常 `SUCCEEDED` 与结构化 `incomplete` 优先处理 |

### R17-10 兼容性变化及旧测试冲突断言更新说明

- **兼容性变化**：对于未配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS`、仅靠脚本名推测（`INFERRED`）且仅返回裸 `{"success":true}`（不含业务记录、计数或数据字段）的历史查询脚本，现需在启动环境通过 `HARNESS_INSTITUTION_QUERY_SCRIPTS=脚本名.py` 显式配置脚本名（或在输出中携带实际业务结果）。
- **逐项更新的直接冲突旧测试**：
  1. `tests/api/institution-query-evidence-phase2.test.ts`：原未配置脚本的裸 `{"success":true}` 用例改为双断言——未配置推测脚本拒绝（`QUERY_SCRIPT_OUTPUT_UNVERIFIED`），显式配置脚本名后通过。
  2. `tests/api/institution-query-evidence-phase3.test.ts`：`42-long-tail-ok` 与 `61-single-retry-ok` 为未配置推测脚本补充 `"records"` 业务结果载荷，保留 120KB 尾部读取与单调用失败重试验证语义。
  3. `tests/api/institution-query-evidence-phase4.test.ts`：`B07`（模拟与真实 Python `query_long_tail_ok.py`）补充 `"records"` 业务结果载荷，保留 4000 行前置日志的尾部读取验证。
  4. `tests/api/institution-query-evidence-r16.test.ts`：`T04` 分类器单测改为校验未配置推测脚本拒绝裸 `{"success":true}`、携带 `"records":[]` 通过、已配置脚本允许裸 `{"success":true}`；端到端 `r16-t04` 显式配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS=query_message.py`。
