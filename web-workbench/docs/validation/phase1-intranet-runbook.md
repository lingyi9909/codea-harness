# 智能工作台（第一批稳定性建设 / R18）部署、调用与运维交付手册

> 适用范围：Windows 离线运行包（`web-workbench`）+ 企业内网 OpenCode、私有大模型、DBHub/MCP、既有 Skill 与业务 Python 脚本。
> 本文档汇总本阶段正式交付所需的部署启动、目录与权限配置、B 平台接口调用、状态与诊断说明、升级回退方法及已知技术边界。

---

## 1. Windows 离线包部署与启动说明

### 1.1 运行环境要求

- **必需前置**：Node.js `^22.16.0 || ^24.0.0 || ^26.0.0`、可访问的既有 OpenCode 服务与私有模型。
- **无需准备**：离线包已内置 Windows 运行依赖 `node_modules` 与前端产物 `apps/web/dist`，部署现场**不需要**执行 `npm ci`、`npm run web:build` 或安装 MySQL；内部采用嵌入式 SQLite（WAL 模式）。
- **包完整性核对**：解压离线包后可按根目录 `OFFLINE-MANIFEST.json` 核验所有文件大小与 SHA-256 摘要。

### 1.2 启动方式（保留原方式 + 支持双击交互启动）

解压后进入 `web-workbench` 目录，支持以下全部启动方式（支持绝对路径、相对路径、跨目录调用以及包含空格或中文的目录路径）：

1. **带参数启动（命令行/脚本兼容）**：
   ```cmd
   .\启动工作台.cmd "D:\teamai"
   ```
   - `start-chat.cmd` 会在切换至程序目录之前先按调用方当前目录解析传入的相对/绝对路径（R18-24），确保跨目录与相对路径启动解析准确。
2. **直接双击 `启动工作台.cmd`（无参数交互启动，R18-23）**：
   - 未传参数时提示用户输入工作目录路径或将业务文件夹直接拖入窗口回车；
   - 输入 `browse` 可打开 Windows 原生文件夹选择框；输入 `q` 取消启动；
   - 校验目标目录确实存在后再继续后续启动菜单，**绝不擅自指定默认工作目录，不新增任何启动配置文件**；
   - 非交互式脚本无参数调用会明确报错并以退出码 `2` 退出。
3. **交互式启动菜单**：
   - 依次选择访问范围（本机 / 局域网）、局域网网卡 IP、监听端口（`4176` / `4177` / `8080` / 自定义 `1024–65535`）及机构报文排查执行权限（受限 Shell / 开放 Shell）；
   - 同时选择「局域网访问 + 开放 Shell」时会强制二次确认；
   - 默认入口：工作台首页 `http://127.0.0.1:4176/`、场景配置 `/config`、机构报文排查页 `/embed/institution-message`、管理员接口任务管理 `/institution-tasks`。

### 1.3 机构接口访问边界模式（OM02）

- **兼容模式（默认，`HARNESS_INSTITUTION_API_PORT_MODE=compatibility`）**：保持原有 IP + 网页端口直连，不要求 B 平台改造；请通过 Windows 防火墙仅放行 B 平台来源 IP。
- **独立受限端口模式（推荐生产隔离）**：
  ```powershell
  $env:HARNESS_INSTITUTION_API_PORT_MODE='restricted'
  $env:HARNESS_INSTITUTION_API_PORT='4188'
  $env:HARNESS_INSTITUTION_API_BIND='10.10.20.30'
  $env:HARNESS_INSTITUTION_API_ALLOWED_IPS='10.10.20.10,10.10.21.0/24'
  .\启动工作台.cmd "D:\teamai"
  ```
  - 开启后网页端口停止暴露 B 平台接口，受限端口不暴露管理页与普通工作台页；两端口共用同一任务管理器与 SQLite；
  - 配置非法或端口冲突时显式失败，**绝不自动退回无限制共享模式**；
  - 如需同时启用服务令牌与 HTTPS 强制保护，可配置 `HARNESS_INSTITUTION_API_AUTH_MODE=service-token`、`HARNESS_INSTITUTION_API_SERVICE_TOKEN`、`HARNESS_INSTITUTION_API_TLS_PROXY_IPS`、`HARNESS_INSTITUTION_API_REQUIRE_HTTPS=1`。

---

## 2. 工作目录、场景配置与权限配置说明

### 2.1 唯一工作目录与配置文件

- 启动时指定的唯一业务工作目录下保存：
  - `.workbench/scenarios.json`：场景绑定（模型、工作目录、机构/报文排查 Skill 等）；
  - `.workbench/config-access.json`：本机配置管理员 `editors` 名单（仅本机回环地址 + 管理员登录态可访问 `/config` 与 `/institution-tasks`）。
- 升级本版本**不修改现有业务工作目录结构、不修改现有场景配置、不修改现有 Skill 与 Python 脚本**。
- 同一台 Windows 主机可使用不同业务工作目录与不同端口并行启动多个实例；启动阶段主动校验目录、SQLite 租约与模块可用性，异常时仅隔离机构 API 模块而不影响普通工作台使用（API07）。

### 2.2 零额外配置与可选高级环境变量

- **默认开箱即用（核心约定）**：
  - **默认使用无需配置任何查询脚本环境变量**（无需设置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 等）；
  - **现有业务 Python 脚本无需调整输出格式**，无需统一返回 `success:true` 或特定 JSON 字段，原生支持自定义 JSON、任意字段名/字段值、普通中文文本与多行输出；
  - 保留原有机构排查 Skill 直接绑定与继承报文场景 Skill 的兼容逻辑，以及 `300ms`/`900ms` 有限重试与冲突/目录异常明确报错（AG06）。
- **可选增强环境变量（按需启用，非默认前置条件）**：
  - `HARNESS_INSTITUTION_QUERY_SCRIPTS`：如需对特定可信查询脚本开启严格白名单或显式字段契约（如 `log_collector.py` 或 `log_collector.py=total_logs:nonneg-int`）时可选配；
  - `HARNESS_INSTITUTION_REQUIRED_SCRIPTS`：如需声明必须执行的后续必要步骤脚本（如 `generate_report.py`）时可选配；
  - `HARNESS_INSTITUTION_QUERY_MCP_TOOLS` / `HARNESS_INSTITUTION_QUERY_COMMANDS`：自定义 MCP 查询工具或非 Python 命令前缀可选配。

---

## 3. B 平台机构报文排查接口调用说明

> 接口契约与字段校验细则以 [`web-workbench/docs/institution-b2b-api-v1.md`](../institution-b2b-api-v1.md) 为准，本节保持完全一致。

### 3.1 核心端点（保持 V1 契约兼容）

**创建任务与查询任务均必须携带 `X-Workbench-User-Id` 请求头**（用于按业务用户隔离任务归属与计算幂等键；使用不同 `X-Workbench-User-Id` 查询他人任务返回 HTTP `404`）。

1. **创建排查任务**：`POST /api/v1/integrations/institution/investigations`
   - 必填请求头：`Content-Type: application/json`、`X-Workbench-User-Id`
   - 必填请求体字段（缺失或格式非法返回 HTTP `400`）：
     - `requestId`：调用方幂等请求号（1–128 位）；
     - `date`：排查日期，严格格式 `yyyy-MM-dd`（按 `Asia/Shanghai UTC+08:00` 计算全天 `[00:00:00, 次日 00:00:00)`）；
     - `msgSn`：报文编号（1–256 位，保留前导 0）；
     - `gatewayServiceName`：网管服务名（1–256 字符，自动去除首尾空格，不允许空白或控制字符）。
   - 响应状态码：新任务受理返回 HTTP `202` 与 `taskId`；相同幂等键与相同参数重复提交返回 HTTP `200` 与原任务；排队/执行受最大并发档位控制（支持 `3/5/10/15`）。
   ```http
   POST http://<C内网IP>:<端口>/api/v1/integrations/institution/investigations
   Content-Type: application/json
   X-Workbench-User-Id: customer-001

   {
     "requestId": "B-20261122-001",
     "date": "2026-11-22",
     "msgSn": "000012345678",
     "gatewayServiceName": "institution-gateway-service"
   }
   ```
2. **查询任务状态与最终结果**：`GET /api/v1/integrations/institution/investigations/{taskId}`
   - 必填请求头：`X-Workbench-User-Id`（须与创建任务时一致，否则返回 HTTP `404`）。
   - 纯只读查询，不触发数据库全局清理或写锁（API01）。
   ```http
   GET http://<C内网IP>:<端口>/api/v1/integrations/institution/investigations/{taskId}
   X-Workbench-User-Id: customer-001
   ```

### 3.2 幂等与重试约束

- 唯一幂等键为 `(clientId, userHash, requestId)`，数据有效期 **7 天**：
  - 7 天内使用相同 `requestId` 与相同业务参数重放：直接复用并返回原任务与结果，不重复创建 Session、不重复投递 Prompt；
  - 7 天内使用相同 `requestId` 但参数不一致：返回 HTTP `409 REQUEST_ID_PAYLOAD_CONFLICT`；
  - 超过 7 天过期记录在创建事务内按单行安全清理后允许重新受理。
- **重要操作约定**：**重新发起同一业务排查（例如修复外部环境后重跑）时，必须使用新的 `requestId`**，避免命中原任务幂等复用。

---

## 4. 任务状态、异常代码与执行诊断说明

### 4.1 对外 V1 任务状态

| 状态 | 含义 | 说明 |
| --- | --- | --- |
| `QUEUED` | 排队中 | 等待并发名额或配置恢复；重启后确认未投递且配置一致的 `CLAIMED` 任务可恢复排队 |
| `RUNNING` | 执行中 | 已领取或正在原生 Session 中执行 / 重启只读对账 |
| `SUCCEEDED` | 执行完成 | 原生正常结束、存在有效业务执行或严格查询证据、取得完整最终结论且无未恢复异常 |
| `FAILED` | 执行失败 | 原生执行失败/中断、人工权限或表单阻断、显式必要步骤失败、结构化排查状态明确失败/受阻、未投递恢复过期/配置漂移 |
| `UNKNOWN` | 状态未知/待核验 | 缺少有效业务执行证据、仅阶段性回复、Agent 明确声明排查未完成/证据不足、超时或重启后原 Session 不可核验；绝不自动重跑 |

### 4.2 常见异常代码速查

| 异常代码 | 对应状态 | 常见原因与排查方向 |
| --- | --- | --- |
| `INSTITUTION_NATIVE_EXECUTION_FAILED` | `FAILED` | OpenCode 原生返回整轮执行失败或 assistant error |
| `INSTITUTION_EXECUTION_INTERRUPTED` | `FAILED` | 原生执行被人工或外部中断 |
| `INSTITUTION_PERMISSION_REQUIRED` | `FAILED` | 执行期间触发必须人工授权的权限请求，已尝试停止会话 |
| `INSTITUTION_FORM_REQUIRED` | `FAILED` | 执行期间触发必须人工填写的表单，机构接口禁止代填 |
| `INSTITUTION_BUSINESS_FAILED` / `BLOCKED` | `FAILED` | 必要后置步骤未恢复失败，或结构化排查状态返回失败/受阻（不保存虚假结论） |
| `INSTITUTION_RESULT_UNVERIFIED` | `UNKNOWN` | 仅做了准备操作、存在未恢复业务脚本失败、仅阶段性回复或 Agent 声明无法完成本次排查 |
| `INSTITUTION_EXECUTION_TIMEOUT` | `UNKNOWN` | 等待原生结果超过 10 分钟（重启不重置首次投递计时） |
| `INSTITUTION_SKILL_NOT_FOUND` / `AMBIGUOUS` / `ID_INVALID` / `DIRECTORY_MISMATCH` | `FAILED` | OpenCode Skill 发现异常、重名冲突、元数据无效或目录不匹配 |
| `INSTITUTION_RECOVERY_EXPIRED` / `DRIFT` / `UNVERIFIABLE` | `FAILED` / `UNKNOWN` | 服务重启恢复时任务超 7 天、配置指纹漂移或原 Session 无法核验 |

### 4.3 执行诊断与「严格查询证据为 0」说明

- 管理员可在 `/institution-tasks` 查看任务详情、最终判定原因（`decisionSource` / `reason`）、工作台构建版本（`version` / `commit`）及按调用诊断明细。
- **两层概念区分（R18-19）**：
  - **严格查询证据**：命中 DBHub SQL、显式配置脚本/MCP/命令前缀或内置结构化业务数据的查询调用；
  - **默认业务执行**：零配置下确定性 Python 业务脚本成功执行（退出码 0、非空输出、无明确失败/进度/截断异常），即使未命中严格字段契约也会被采纳并标注为「默认业务执行（`BUSINESS_EXECUTION_ACCEPTED`）」。
- **严格查询证据数量为 0 时，允许依据有效业务执行正常完成任务（`SUCCEEDED`，`rejectionReason=NONE`）**，页面不再将其展示为失败原因；目标业务系统本身的查询失败/认证失败/交易失败写在完整排查报告中时，任务同样正常返回 `SUCCEEDED`。
- 诊断事件与 SQLite 存储层统一执行敏感信息脱敏（OM03），不记录命令参数、脚本路径、原始业务报文、SQL 参数及 Token/Password/Cookie/API Key 等凭证。

---

## 5. 版本升级、数据保留与回退方法

### 5.1 数据库路径、备份范围与多实例隔离

- **Windows 默认数据库目录**：
  ```text
  %LOCALAPPDATA%\.smart-workbench\state\
  ```
- **需要同时备份的两个 SQLite 数据库**：
  1. `embedded.sqlite`（工作台主嵌入式数据库）；
  2. `institution-api.sqlite`（机构报文排查 API 任务、幂等与执行诊断数据库）。
- **自定义数据库路径环境变量**（如部署时覆盖了默认位置，按实际配置路径备份与恢复）：
  - `HARNESS_SQLITE_PATH`：自定义 `embedded.sqlite` 文件绝对路径；
  - `HARNESS_INSTITUTION_API_DB_PATH`：自定义 `institution-api.sqlite` 文件绝对路径（须位于业务工作目录之外）。
- **多实例部署的数据库隔离要求**：
  - 同一台 Windows 主机使用不同业务工作目录启动多个实例时，**不同工作目录严禁共用同一个机构任务数据库（`institution-api.sqlite`）**；
  - 多个启用机构 API 的实例必须各自配置独立的 `HARNESS_INSTITUTION_API_DB_PATH`（以及独立的 `HARNESS_SQLITE_PATH` 与监听端口）；启动检查若发现租约被其他实例占用或数据库与工作目录不匹配，会显式报错并隔离该机构 API 模块（API07）；
  - 仅用于普通页面、不需要机构 API 的同机实例应配置 `HARNESS_INSTITUTION_API_ENABLED=0`，避免抢占机构任务数据库租约。

### 5.2 版本升级步骤

1. **停止旧版服务**：停止正在运行的旧版智能工作台窗口/进程（正常关闭会持久化当前任务阶段状态，且确保 SQLite 停止写入）。
2. **保留原有配置并完成同一批次完整备份**：
   - 保留原有业务工作目录及其 `.workbench` 配置（`.workbench/scenarios.json`、`.workbench/config-access.json`）；
   - 停止工作台后，将 `%LOCALAPPDATA%\.smart-workbench\state\`（或 `HARNESS_SQLITE_PATH` / `HARNESS_INSTITUTION_API_DB_PATH` 指向路径）下的 `embedded.sqlite`、`institution-api.sqlite` **以及同目录对应的 `-wal`、`-shm` 文件（若存在）**完整复制到同一批次的带时间戳备份目录（例如 `backup-YYYYMMDD-HHMMSS`）。
3. **部署新版离线包**：将新版 Windows 离线包解压至独立新目录（避免与旧版 `node_modules` 混放），按 `OFFLINE-MANIFEST.json` 核验完整性。
4. **原方式启动**：不修改现有业务工作目录、场景配置、Skill 与 Python 脚本，按原方式启动新版 `启动工作台.cmd "D:\teamai"`（或双击后选择原业务工作目录）。
5. **升级后核验**：检查 `/api/v1/health`、`/api/v1/institution-startup-health` 与 `/institution-tasks`，确认历史任务与结果可见，再使用**新的 `requestId`** 发起一次机构报文排查联调验证。

### 5.3 数据保留与自动维护

- SQLite 兼容既有库结构自动升级（新增 `created_at` 独立索引、`delivery_stage`、`fingerprint`、`prompt_sent_at` 等字段），**历史任务记录与排查结果完整保留，同时仍受现有 7 天保留策略约束**。
- 超过 **7 天**有效期的过期任务在查询侧不可见，并仅在服务启动与每 15 分钟定时任务中按 200 行分批清理（同时保留待回收 Session 关联记录）；高频 `GET` 查询不触发 `DELETE`。

### 5.4 回退方法

1. **停止新版服务**：先停止正在运行的新版工作台服务进程。
2. **回退前先备份当前数据**：将当前目录中的 `embedded.sqlite`、`institution-api.sqlite` 及对应存在的 `-wal`、`-shm` 文件另存为独立备份目录（如 `pre-rollback-YYYYMMDD-HHMMSS`），**避免回退直接覆盖升级后新增的任务记录**。
3. **使用同一批次完整备份恢复**：清理当前数据库目录中残留的旧 `-wal`/`-shm` 文件后，将升级前**同一批次**备份的 `embedded.sqlite`、`institution-api.sqlite` 及其配套 `-wal`/`-shm` 文件（若备份时存在）整体恢复回原路径；原有业务工作目录与 `.workbench` 配置无需改动。
4. **启动旧版验证**：切回旧版离线包目录，按原方式启动旧版 `启动工作台.cmd` 并核验健康检查与历史任务记录。

---

## 6. 本阶段稳定性整改汇总与已知技术边界

### 6.1 核心稳定性成果汇总

- **第一批基础能力（AG01/AG05/AG06/API01/API06/API07/OM02/OM03）**：统一执行状态机、原生终态/表单/权限阻断、统一 Skill 发现与重试、SQLite 索引与分批清理（5 万行 GET 查询提速约 232 倍）、启动租约校验与故障隔离、重启分阶段恢复与禁止重复投递、受限端口/来源白名单/令牌隔离、诊断敏感信息递归脱敏。
- **R16 ～ R18 执行判定与兼容性建设**：取消默认场景下对查询脚本环境变量与固定 JSON 字段格式的强绑定；统一读取 OpenCode 2.4.2 原生 `input.workdir`、Windows `cd /d` 与相对/绝对路径；三态区分脚本成功、明确失败/未执行与正常无输出辅助脚本；拦截版本/环境/依赖检查准备类命令；统一前后端成功依据与诊断展示。
- **R18-23 ～ R18-24 Windows 启动兼容性**：补齐无参数双击 `启动工作台.cmd` 交互式目录输入/拖入/`browse`/取消能力，并修复 `start-chat.cmd` 先 `pushd` 后解析相对路径的问题，已纳入 Windows CI 真实 CMD 专项验证。

### 6.2 已知技术边界与处理方案（零配置脚本角色识别）

- **协议边界**：OpenCode 当前 `shell` 工具协议仅提供 `{ command, workdir?, exitCode, stdout }`，不含区分「业务查询脚本」与「纯参数解析/报告生成等辅助脚本」的语义角色字段。
  - 可可靠拦截：仅加载 Skill/读文件/列目录、`--help`/`--version`、Python 版本/环境/依赖检查（如 `python -m pip --version`）、仅有无输出辅助脚本、查询脚本明确失败/未执行后仅辅助或报告脚本成功、不同目录同名脚本失败隔离。
  - 边界场景：若整轮**没有任何查询失败记录**，且 Agent 仅独立调用单个 `.py` 辅助脚本并输出非空自定义 JSON/文本，工作台在不引入脚本文件名黑名单、业务 JSON 字段白名单或自然语言正则的前提下，无法仅凭 `shell` 协议区分它与任意命名的业务查询脚本。
- **当前与演进方案**：
  1. 默认零配置保持开箱即用，不要求现场改造 Skill 或 Python 脚本；
  2. 对需要严格限定可信查询脚本范围的部署场景，可按需配置 `HARNESS_INSTITUTION_QUERY_SCRIPTS` 白名单；
  3. 后续如需在零配置下严格区分脚本角色，建议通过 Skill 元数据或 OpenCode 工具扩展元数据显式声明脚本角色。

---

## 7. 现场验收核对表

| 核对项 | 验收结论 | 备注 |
| --- | --- | --- |
| Windows 离线包解压、带参/相对路径/双击启动 | 待现场填写 | 校验目录不存在重输、`q` 取消 |
| 默认零配置执行机构报文排查（无需脚本环境变量） | 待现场填写 | 含自定义 JSON / 普通文本 / 零条结果 |
| 重新发起同一业务排查使用新 `requestId` | 待现场填写 | 相同 `requestId` 验证幂等复用与 409 冲突 |
| 严格查询证据为 0 时有效业务执行正常 `SUCCEEDED` | 待现场填写 | 检查 `/institution-tasks` 无采纳/不采纳矛盾 |
| 历史数据升级保留、重启只读恢复不重投 Prompt | 待现场填写 | 核对诊断无明文凭证泄露 |
| 兼容模式防火墙来源放行 / 受限端口隔离 | 待现场填写 | 按实际内网模式选填 |
