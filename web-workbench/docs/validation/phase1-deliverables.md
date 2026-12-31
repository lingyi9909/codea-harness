# 智能工作台第一批稳定性建设（含 R16–R18）：正式交付清单与验证汇总

> 研发基线：`main @ 8024c85717a3fdce671a939bbfe70661e65e6232`
> 研发分支：`feature/workbench-stability-phase1`（未合并 `main`，待最终验收确认）
> 正式部署与运维手册：`web-workbench/docs/validation/phase1-intranet-runbook.md`

---

## 1. 第一批 8 项核心任务完成对照

| 编号 | 研发任务 | 状态 | 核心实现 |
| --- | --- | --- | --- |
| AG01 | 统一 Agent 执行状态模型 | 已验收 | `institution/execution-state.ts`：`Session ID + 投递前基线 + 本轮事件归属`；失败优先于成功证据，终态不可回退；支持重复/乱序/旧轮事件隔离。 |
| AG05 | 修复任务执行完成判定 | 已验收 | `institution/business-contract.ts` + `result-evidence.ts` + `query-evidence*.ts`：两层判定、原生终态/表单/权限阻断、业务根因不误杀、超时统一落 `UNKNOWN`。 |
| AG06 | 统一 Skill 发现机制 | 已验收 | `institution/skill-discovery.ts`：统一 5 个场景解析入口，区分缺失/重名冲突/元数据无效/目录不一致，保留 `300ms`/`900ms` 有限重试与继承绑定。 |
| API01 | SQLite 查询及清理机制优化 | 已验收 | `ix_institution_api_tasks_created` 索引、GET 零 DELETE、启动+每 15 分钟分批清理、事务内过期幂等键单行清理、待回收 Session 关联保全。 |
| API07 | 模块启动检查与故障隔离 | 已验收 | `institution/startup.ts`：启动阶段完成目录/SQLite/租约/迁移/恢复检查，异常仅隔离机构 API 模块，兼容同机多工作目录多实例。 |
| API06 | 服务重启与任务恢复 | 已验收 | `delivery_stage`（`CLAIMED`/`DISPATCHED`/`FINALIZED`）+ 配置指纹 v2 + `prompt_sent_at`；`institution/recovery.ts` 恢复未投递排队、只读对账已投递会话，绝不重投 Prompt。 |
| OM02 | 机构接口访问边界优化 | 已验收 | `institution/access-config.ts` + `public-routes.ts`：兼容模式 / 独立受限端口模式（IPv4/CIDR 白名单 + 可选服务令牌与 HTTPS 代理），配置失败绝不静默退回共享端口。 |
| OM03 | 诊断日志敏感信息处理 | 已验收 | `institution/diagnostic-redaction.ts`：入库前结构化递归脱敏，覆盖嵌套 JSON/文本/堆栈/请求头/SQL/MCP 异常，保留排障字段与错误结构。 |

---

## 2. R16 ～ R18 执行判定与 Windows 启动加固汇总

| 阶段 | 核心解决的问题 | 状态 |
| --- | --- | --- |
| R16 | 多脚本调用归属、按调用诊断明细、快照与事件流合并防覆盖、跨消息重试顺序还原、Windows CI 退出码严格门禁 | 已验收 |
| R17 | 解除下游业务失败报告被自然语言误判、补齐 `decisionSource`/`reason` 终态判定来源诊断、修复 Windows Python UTF-8 子进程编码 | 已验收 |
| R18（R18-01 ～ R18-22） | 默认零额外环境变量开箱兼容既有 Python 业务脚本（不限脚本名与 JSON/文本输出格式）；统一读取 OpenCode 2.4.2 原生 `input.workdir` 与 Windows `cd /d` 路径；三态区分有效执行、明确失败/未执行与无输出辅助脚本；拦截 Python 版本/环境/依赖检查准备操作；前后端诊断消除“采纳/不采纳”与 `QUERY_EVIDENCE_MISSING` 矛盾 | 核心功能 PASS，内网实测通过（已冻结） |
| R18-23 ～ R18-24 | 完善 `启动工作台.cmd` / `start-chat.cmd` 无参数双击交互式目录输入/拖入/`browse`/取消能力；修复 `start-chat.cmd` 先 `pushd` 后解析相对路径问题；补齐 W01–W08 回归并将 `tests/api/local-session.test.ts` 纳入 Windows 离线包 CI | 本轮收尾完成 |

---

## 3. SQLite 5 万条优化前后基准对照

测试脚本：`tests/api/institution-sqlite-performance.test.ts`（50,000 行任务数据）。

| 指标 | 优化前 | 优化后 |
| --- | --- | --- |
| 清理执行计划 | `SCAN institution_api_tasks` | `SEARCH institution_api_tasks USING INDEX ix_institution_api_tasks_created (created_at<?)` |
| `Store.get` 平均耗时（150 次） | `2.6751 ms` | `0.0115 ms`（约 232 倍提升） |
| GET / 管理查询写锁 | 高频触发全局 `DELETE` | 纯只读，零 `DELETE` |
| 7 天边界一致性 | 清理间隔内可能返回过期行 | 查询侧与 `take()` 统一按 `created_at >= cutoff` 过滤 |

---

## 4. Windows 离线包 CI 与正式交付文档索引

- **CI 工作流**：`.github/workflows/workbench-offline-windows.yml`
  - 覆盖前后端 `typecheck`、`web:build`、UI 逻辑测试、`windows-launch-menu.test.mjs`、`local-session.test.ts`（真实 Windows CMD W01–W08 路径解析与无参数退出）、SQLite 回归、`test:stability`（含全部 R16/R17/R18 专项）、本地冒烟、Playwright Chromium UI 验证、CRLF 语义验证、精简运行依赖二次验证、离线包 100% SHA-256 摘要核验及解压后真实 `启动工作台.cmd` 冒烟启动。
- **正式交付文档**：
  - 部署、配置、接口调用、状态诊断、升级回退与边界手册：`web-workbench/docs/validation/phase1-intranet-runbook.md`
  - R18 执行判定技术细节与测试对照：`web-workbench/docs/validation/r18-default-execution-decision.md`
  - B 平台 V1 接口参考：`web-workbench/docs/institution-b2b-api-v1.md`
  - 独立部署参考：`web-workbench/docs/institution-standalone-deployment.md`

---

## 5. 已知技术边界与合并前注意事项

1. **零配置脚本角色识别边界**：OpenCode `shell` 协议当前不携带脚本业务角色字段；整轮无任何查询失败且仅独立运行单个输出非空结果的 `.py` 辅助脚本时，默认零配置下按任意业务脚本兼容处理；需要严格脚本白名单的场景可按需启用 `HARNESS_INSTITUTION_QUERY_SCRIPTS`。
2. **重启配置指纹升级**：本批引入 v2 配置指纹（覆盖 `skillId` 与 `modelProviderID`），旧库中未投递/已投递的旧指纹未完成任务按 fail-closed 安全处理，绝不静默按新配置重放；已落库历史终态与幂等记录完整保留。
3. **分支合并状态**：`main` 仍停留在基线 `8024c85717a3fdce671a939bbfe70661e65e6232`，无分叉冲突；本分支暂不合并 `main`，待独立审核负责人最终验收与 Windows CI 离线包确认后按授权合并。
