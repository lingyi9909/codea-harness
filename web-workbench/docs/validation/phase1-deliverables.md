# 智能工作台第一批稳定性优化：交付物汇总（第四轮审核整改）

> 基线：`main @ 8024c85717a3fdce671a939bbfe70661e65e6232`；分支：`feature/workbench-stability-phase1`；
> 本文件汇总任务书第 8 节要求的八项任务完成对照、SQLite 5 万条性能对比、状态与恢复测试报告、
> 可读性整改说明、Windows 离线包 CI 链接及内网实测操作手册索引。

## 1. 八项研发任务完成对照表

| 编号 | 任务 | 状态 | 核心实现与验证 |
| --- | --- | --- | --- |
| AG01 | 统一 Agent 执行状态模型 | 已完成 | `institution/execution-state.ts`：`Session ID + 投递前消息/事件基线 + 本轮事件归属`；失败优先于成功证据，终态不可回退；锁定终态保存完整答案/证据/采样（P0-1），`observeSnapshot` 幂等。并行采样新旧判定并记录 `BUSINESS_OUTCOME_SAMPLING`（P0-5）。 |
| AG05 | 修复任务执行完成判定 | 已完成 | `institution/business-contract.ts` 有序分层仲裁 + `result-evidence.ts` 查询证据核验；区分完整排查成功、部分取证成功、排查执行失败、排查受阻与证据不足；合法业务根因（认证失败/无权限访问/凭证失效/数据库连接失败等）不被误杀；超时统一落 `UNKNOWN`（P0-4）；原生 `form.created` 读取 `data.form.sessionID` 并唤醒复核（P0-3）。 |
| AG06 | 统一 Skill 发现机制 | 已完成 | `institution/skill-discovery.ts` 的 `resolveSceneSkill()` 与 `effectiveSceneBinding()` 共用；目录经 `realpathSync.native` + `statSync.isDirectory()` 规范化（P1-2），`AbortError` 向上透传；补齐 `INSTITUTION_SKILL_ID_INVALID` / `INSTITUTION_SKILL_DIRECTORY_MISMATCH` 错误码与文档。 |
| API01 | SQLite 查询及清理机制优化 | 已完成 | `ix_institution_api_tasks_created(created_at)` 索引；GET/管理只读零 DELETE；启动 + 每 15 分钟按 200 行分批清理；查询侧与 `take()` 统一 7 天 `created_at >= cutoff` 过滤，消除清理间隔内可见性不一致（P0-6）。 |
| API07 | 模块启动检查与故障隔离 | 已完成 | `institution/startup.ts` 启动检查、租约隔离、`isolated`/`strict` 模式；按异常来源区分 `sqlite-lease` / `execution-config` / `startup`（P1-3）；`startup` 诊断写入 `institution_api_settings`，不再伪造外键 `task_id='startup'`（P0-7）。 |
| API06 | 服务重启与任务恢复 | 已完成 | `delivery_stage`（`CLAIMED`/`DISPATCHED`/`FINALIZED`）+ 配置指纹 v2 + `prompt_sent_at`；`institution/recovery.ts` 分阶段恢复、`CLAIMED` 指纹校验、`DISPATCHED` 只读对账，绝不重投 Prompt；恢复阶段健康状态实时上报。 |
| OM02 | 机构接口访问边界优化 | 已完成 | `institution/access-config.ts` + `public-routes.ts`：`compatibility`/`restricted`/`disabled`；受限端口来源 IPv4/CIDR 白名单与服务令牌 + HTTPS 强制；禁用模式不再监听受限端口（P1-3）；接入概览反映实际 `authMode`/白名单状态（P1-3）。 |
| OM03 | 诊断日志敏感信息处理 | 已完成 | `institution/diagnostic-redaction.ts` 结构化递归脱敏 + 仅叶子字符串文本脱敏，含 `Cookie:` 的 `SAFE_FAILURE_V1` JSON 保持完整可解析，驼峰凭证键（`dbPassword`/`apiSecret`/`authToken`/`secretKey`/`sessionToken` 等）全部脱敏（P0-2）；保留 SQL 结构、表名、错误码与堆栈路径。 |

## 2. SQLite 5 万条优化前后对比（模拟基准）

测试脚本：`tests/api/institution-sqlite-performance.test.ts`（50,000 行任务数据，同一本机环境）。

| 指标 | 优化前 | 优化后 |
| --- | --- | --- |
| 删除计划（`EXPLAIN QUERY PLAN`） | `SCAN institution_api_tasks` | `SEARCH institution_api_tasks USING INDEX ix_institution_api_tasks_created (created_at<?)` |
| `Store.get` 平均耗时（150 次采样） | `2.6751 ms` | `0.0115 ms`（约 232 倍提升） |
| GET/管理查询写行为 | 高频执行全局 `DELETE` | 只读、零 `DELETE`；另一连接持有写事务时 WAL 下仍快速完成 |
| 清理策略 | 无索引全局删除 | 启动 + 每 15 分钟按 200 行分批物理清理 |
| 过期幂等键 | 与全局清理耦合 | 同一 `BEGIN IMMEDIATE` 事务、统一 cutoff 单行删除后插入 |
| 七天边界可见性 | 清理间隔内 GET 仍返回过期行 | 查询侧与 `take()` 统一 `created_at >= cutoff`，GET 与 POST 幂等口径一致（P0-6） |

## 3. 状态与恢复测试报告

- **结果判定与状态机**：`tests/api/institution-outcome.test.ts`（19 项）覆盖旧轮/乱序/重复事件、整轮失败优先、表单/权限阻断、部分取证与冲突仲裁、新旧判定并行采样、真实 `data.form.sessionID` 载荷唤醒、`formCheckUnavailable` 瞬断恢复不死锁、超时落 `UNKNOWN`、合法业务根因不误杀。
- **恢复与启动**：`tests/api/institution-recovery-startup.test.ts` 覆盖 `CLAIMED` 恢复排队、`DISPATCHED` 只读对账、指纹 v2 升级安全失败、过期与旧版无指纹记录禁止重放、正常关闭保留阶段、无 HTTP 请求启动恢复、恢复阶段健康状态。
- **配置瞬断与幂等**：`tests/api/institution-config-recovery.test.ts`（6 项）覆盖模型列表/Skill 列表瞬断、积压队列自动恢复、持续不可用退避诊断、有效缓存、OpenCode 异常期间幂等与冲突；`tests/api/institution-audit-q4.test.ts`（6 项）覆盖退避探测期间并发 `pump` 指纹守卫、单 POST 单次远端刷新、startup 诊断落库、目录规范化、`AbortError` 透传、启动故障分类、禁用模式端口、接入概览真实配置。
- **R2 时序稳定性**：延迟失败事件专项连续执行 20 次，0 失败。
- **脱敏与访问边界**：`tests/api/institution-diagnostic-redaction.test.ts`（6 项）、`tests/api/institution-access-boundary.test.ts`（6 项）。

## 4. 可读性与模块拆分整改说明

- 新增/拆分机构子模块共 18 个（`apps/server/src/institution/*`），包含第四轮拆出的 `admin-routes.ts`（本机管理员路由）与 `business-contract.ts`、`execution-config.ts`、`unconfirmed-stop-monitor.ts` 等；机构任务仓储、执行生命周期、事件订阅、恢复与启动检查职责分离。
- `institution-integration.ts` 中本机管理员路由（原约 170 行）已迁至 `institution/admin-routes.ts`；本批新增/改写的 `refreshExecutionConfig`、`scheduleConfigRecovery`、`probeConfigRecovery`、`create`、`createWithConfig`、`pump`、`usageAdmin`、`registerInstitutionIntegration` 全部使用完整大括号与规范换行；移除 `TIMEOUT_MS` 等死常量；全文件无单行无大括号 `if`。
- 业务注释统一使用中文并标注 AG/API/OM/R 编号，保留 Java/Spring 阅读提示；未扩大到与第一批无关的重构。

## 5. Windows 离线包 CI 与产物

- 工作流：`.github/workflows/workbench-offline-windows.yml`（分支推送自动触发，已纳入 `test:stability` 与 `test:stability` 所覆盖的全部 9 项新增专项，并补齐离线包 `$required` 中所有 17 个 `institution/*` 运行文件与 `institution-integration.ts`、`institution-task-store.ts` 校验）。
- 已验证产物（第三轮审核 Commit `d05a5b3b`）：Run `51576756358`，结论 `success`，Artifact `codea-workbench-windows-offline`（23,905,464 字节，未过期）：https://github.com/lingyi9909/codea-harness/actions/runs/51576756358
- 最终 Commit 的 Run 与 SHA256 在 PR 描述与本文件更新版本中同步。

## 6. 内网实测操作手册

详见同目录 `phase1-intranet-runbook.md`，覆盖：兼容模式与受限端口配置、服务令牌 + TLS 代理、防火墙来源放行、真实 OpenCode/DBHub/Skill 联调核对项与验收记录表。

## 7. 尚未完成的真机/内网验证项（明确区分）

- 真实私有模型、DBHub 与 Skill 内网联调；B 平台真实来源 IP 与 Windows 防火墙策略验证；
- `service-token` 启用前置 TLS 终止代理部署；Windows 实机人工验收；
- 本机缺少 Playwright Chromium 二进制，UI 浏览器专项以 Windows CI 为准。
