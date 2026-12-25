# Code-Harness → 平台 B：机构报文排查 API V1

> 分支：`feature/workbench-institution-b-proxy-access`（PR #116，基于 PR #115）。只提供创建排查任务和查询任务最终结果两个接口。原有机构嵌入页、其他工作台场景和 OpenCode 能力保持不变。真实内网模型/数据库/网络尚须现场验收。

> 2026-12-04 更新：机构页面和创建任务接口均新增必填“网管服务名” `gatewayServiceName`。B 平台调用方须同步增加该字段；缺失、空白、超过 256 字符或包含控制字符时返回 HTTP 400。服务会自动为旧 SQLite 增加可空字段，历史任务和排查结果保留，不需要手动建表。

## 1. 适用场景与网络

```text
客户浏览器 → B 平台前端 → B 平台后端 → C 智能工作台 API → OpenCode → 机构排查 Skill
```

客户只需要访问 B；由 B 后端调用 C，不使用 iframe，不要求客户直接访问 C。

**按最新要求：不配置 API Key、Bearer Token，也不配置来源 IP 白名单。** C 不再验证请求是否来自 B：任何网络层能连接 C 服务端口的客户端都能够调用这两个 API。必须由企业网络/防火墙/网关限制 C 的可达范围。

## 2. API 契约（只有两条）

### 创建任务

```http
POST http://<C内网IP>:<端口>/api/v1/integrations/institution/investigations
Content-Type: application/json
X-Workbench-User-Id: customer-001

{
  "date": "2026-11-22",
  "msgSn": "000012345678",
  "gatewayServiceName": "institution-gateway-service",
  "requestId": "B-20261122-001"
}
```

- `date`：严格的 YYYY-MM-DD，按 Asia/Shanghai UTC+08:00 计算全天 [00:00:00, 次日 00:00:00)。
- `msgSn`：1–256 位字符串，保留前导 0；允许英文字母、数字、下划线、点、冒号、连字符。
- `gatewayServiceName`：必填网管服务名，1–256 字符，允许中文；自动去除首尾空格，不能为全空白或包含控制字符。作为排查条件传给绑定 Skill，管理员任务详情可查看。
- `requestId`：1–128 位调用方幂等号。同一用户+同一请求号+相同 date/msgSn/gatewayServiceName 复用旧任务，不重复执行；同号不同参数返回 409。网管服务名比较使用去除首尾空格后的值，区分大小写。
- `X-Workbench-User-Id`：B 后端根据已登录用户生成的稳定业务标识。**C 不认证此标识**；仍以 SHA-256 摘要执行任务归属匹配。自新增管理员接入查询功能起，新任务还将保存调用方声明的原始用户标识，供 C 本机管理员查看；旧任务只有不可逆摘要，不能恢复原始 ID。可达 C 的调用方可以伪造该标识。

新任务 HTTP 202；相同幂等号重复提交 HTTP 200。响应例：

```json
{
  "data": {
    "taskId": "550e8400-e29b-41d4-a716-446655440000",
    "status": "QUEUED",
    "requestId": "B-20261122-001",
    "createdAt": "2026-11-22T04:00:00.000Z",
    "updatedAt": "2026-11-22T04:00:00.000Z",
    "result": null,
    "errorCode": null
  },
  "requestId": "response-trace-id"
}
```

### 查询任务状态与最终结果

```http
GET http://<C内网IP>:<端口>/api/v1/integrations/institution/investigations/{taskId}
X-Workbench-User-Id: customer-001
```

返回状态及完成后的结论；使用不同的业务用户标识查询他人任务返回 404，但标识本身不是安全凭证。

```json
{
  "data": {
    "taskId": "550e8400-e29b-41d4-a716-446655440000",
    "status": "SUCCEEDED",
    "requestId": "B-20261122-001",
    "createdAt": "...",
    "updatedAt": "...",
    "result": {"summary": "面向业务人员的最终排查结论（Markdown 文本）"},
    "errorCode": null
  },
  "requestId": "response-trace-id"
}
```

状态：`QUEUED`（排队）、`RUNNING`（执行中）、`SUCCEEDED`（已得到最终结论）、`FAILED`（确定失败）、`UNKNOWN`（重启、超时或传输异常使最终结果不确定，**不自动重跑模型任务**）。

失败可能有 HTTP 400（参数格式不合法）、404（找不到此业务用户任务）、409（幂等号冲突）。**不再因缺少密钥或不在应用 IP 白名单而产生 401/403。**

B 可间隔 2–5 秒轮询查询接口；创建任务立刻返回，不需要维持长连接。当前不提供 SSE、追问、取消、客户端自定义模型或 Skill 接口。

## 3. C 工作台部署

**不需要新的接口启用环境变量**。本地单服务工作台启动后自动注册这两个 API；不会在不支持的多用户/隔离执行模式下强行注册。

如 C 需要对 B 开放 LAN 监听，可沿用既有的工作台启动菜单选择局域网地址和端口；示意配置如下（具体 IP 请替换为 C 自己的 IP）：

```cmd
set "HARNESS_ENABLE_LAN=1"
set "HARNESS_HTTP_BIND=10.20.30.40"
set "HARNESS_HTTP_PORT=4176"
set "HARNESS_PUBLIC_ORIGIN=http://10.20.30.40:4176"
.\启动工作台.cmd "D:\teamai"
```

上述网络监听参数本来就属于工作台现有部署配置，不是 B 接口专属设置。如果采用启动菜单选择 LAN 地址/端口，按实际菜单启动即可。

可选：`HARNESS_INSTITUTION_API_MODEL_ID` 精确指定已启用模型；未指定时优先寻找 Kimi，或在只启用了一个模型时使用该模型。默认 `HARNESS_INSTITUTION_API_CLIENT_ID` 是 platform-b，只有未来接入场景需要另行分组时才考虑配置。

接口不读取历史遗留的 `HARNESS_INSTITUTION_API_KEY`（不提供应用层密钥）；`HARNESS_INSTITUTION_API_ALLOWED_IPS` 在兼容模式下不参与请求校验，但在受限端口模式下作为来源 IPv4 / CIDR 白名单生效（详见第 13 节 OM02）。

机构场景必须绑定有效 Skill；API V1 不允许由 B 指定任意 Skill、工作目录、模型、SQL、Shell 或 Prompt。沿用当前机构场景权限和 C 启动时配置的 Shell 策略。

任务状态及最终结论保存在独立 SQLite，默认是运行账户目录的 `.smart-workbench/state/institution-api.sqlite`，也可用 `HARNESS_INSTITUTION_API_DB_PATH` 指向业务工作目录外的本地绝对路径；保存最近 7 天，不需要新建 MySQL 表。

## 4. B 平台接入示例

仅需 B 后端发 HTTP 请求，**不要把 C 的地址开放给 B 客户端浏览器**。

```bash
curl -X POST 'http://10.20.30.40:4176/api/v1/integrations/institution/investigations' \
  -H 'Content-Type: application/json' \
  -H 'X-Workbench-User-Id: customer-001' \
  -d '{"date":"2026-11-22","msgSn":"000012345678","gatewayServiceName":"institution-gateway-service","requestId":"B-20261122-001"}'
```

得到 taskId 后：

```bash
curl 'http://10.20.30.40:4176/api/v1/integrations/institution/investigations/<taskId>' \
  -H 'X-Workbench-User-Id: customer-001'
```

B 请求 POST 网络超时，应使用原 `requestId` 和完全相同参数幂等重试，不要换号造成重复执行。B 自己负责客户登录、机构数据访问权限及审计。

升级前已创建的任务仍可用原 taskId 查询；其网管服务名显示为“历史任务未记录”。旧请求没有保存网管服务名，不能把同一 requestId 加上新服务名当作旧请求重放（返回 409）。如果需要发起新的排查，请使用新 requestId。

## 5. 权限与风险边界

- API 层**没有密钥，没有 IP 白名单，没有用户身份认证**。任何能连接 C 服务端口的用户均可以创建机构排查任务、消耗模型/DBHub 查询资源。
- 有任务 ID 且能伪造 `X-Workbench-User-Id` 的可达调用方可能读取该用户的排查结论。虽然仍用摘要匹配任务归属，但新任务会额外保存原始用户标识用于本地管理员审计；这不代表已认证。
- **必须确认** C 网络端口不向公网、不可信内网或 B 客户终端暴露；若工作台的其他 LAN 页面面向较宽用户群，其端口所处的共享网络也可能让这些用户直接调用 API。推荐网络侧 ACL、企业网关或单独网络隔离。
- B 后端不得信任浏览器直接传来的业务用户 ID；应从自己已登录会话中生成标识、检查报文查询授权，并限制调用频率。
- 业务数据和任务结果保留 7 天；接口不返回 OpenCode Session ID、原始思考、工具调用轨迹或密钥。现在可以由 C 本机管理员设置最多同时执行 3、5、10 或 15 个独立 Session；超出上限排队。进程重启后未完成任务标记 UNKNOWN，不会自动重跑。

## 6. 联调验收

- [ ] B 后端无需密钥、无需 IP 白名单配置，就能调用 C 的两条接口。
- [ ] 不同 IP 的可达测试机均能得到 API 响应，证明应用层已取消白名单。
- [ ] B 真实已认证用户与任务对应；请求号幂等，错参数返回 409；不同业务标识查不到别的任务。
- [ ] 真实 OpenCode/机构 Skill 执行成功，最终只返回业务结论，机构 msgSn 保留前导零。
- [ ] 两位 B 客户并发不互串，重启时不重复执行；原机构嵌入页和其他场景无回归。
- [ ] C 的端口已由公司网络侧限定可达范围，B 客户端浏览器不能直接访问 C。

CI 的模拟 OpenCode 测试不能代替公司内网真实业务及网络验证。

## 7. C 本机管理员：接口任务管理页面（PR #116 增量）

**打开地址：** `http://127.0.0.1:4176/institution-tasks`（如修改启动端口，替换为实际端口）。从工作台本机侧栏或 `/config` 页顶部也可进入。

- 页面按创建时间倒序展示由 B API 发起的全部机构排查任务；包含任务 ID、请求号、来源系统、排查日期、提交时间、最后更新时间和执行状态；可以按状态筛选、按完整任务 ID 或 `requestId` 精确查询；每页可选择 20 / 50 / 100 条，并支持翻页和跳页。
- 状态有 `QUEUED`、`RUNNING`、`SUCCEEDED`、`FAILED`、`UNKNOWN`；每 5 秒自动刷新，也可手工刷新。运行中状态不会自动发起新的执行。
- 点击“详情”查看状态、错误代码，以及 **`SUCCEEDED` 后实际返回给 B 的完整 `result.summary` Markdown 结论**。失败或不确定状态不会编造结论。
- 完成的任务清理了原始 `msgSn`，因此详情会显示“已清理”，避免延长业务敏感报文的存储周期。任务库仅保留最近 7 天。

**权限与配置页管理权限保持一致：** 两个新只读管理接口 `GET /api/v1/institution-tasks` 和 `GET /api/v1/institution-tasks/{taskId}` 必须同时满足 C 服务器真实回环地址访问、本地已登录工作台会话，以及工作目录 `.workbench/config-access.json` 的 `editors` 名单校验；普通内网用户、未登录者和非管理员不得读取任务和最终结论。

这些 **管理接口不是平台 B 的对外接口**；B 仍只有第 2 节定义的 POST 创建任务和 GET 查询单笔任务两个接口，接口参数和响应保持不变。管理页不会提供重试、停止、删除、修改权限等危险操作。

提示：姓名登录和 `editors` 列表沿用当前工作台已有的管理机制，这不是企业 SSO 或强身份认证；在生产场景仍需配合本机访问控制及系统账号保护。

## 8. 系统管理目录与接口接入情况

工作台侧栏「**系统管理**」是独立可折叠菜单，**位于“最近对话”上方，不再把管理页面混在聊天历史之后**。仅在 C 服务器本机登录，并通过 `/api/v1/scene-access` 的配置管理员访问校验时显示，下属页面：

- 场景配置：`/config`
- 接口任务管理：`/institution-tasks`
- 接口接入情况：`/institution-tasks?view=access`
- 访问统计：`/analytics`
- 组件测试：`/component-lab`

「接口接入情况」通过管理专用 `GET /api/v1/institution-access` 返回：

- **当前接入模式：NONE（无密钥、无来源白名单、无平台身份验证）**；
- 当前服务端来源标签：默认 `platform-b`，可由 `HARNESS_INSTITUTION_API_CLIENT_ID` 配置；这个标签**不证明**请求真来自平台 B；
- 过去 7 天任务中观察到的调用方标识 `X-Workbench-User-Id`、该标识提交任务数、成功数及最近提交时间，最多 100 个不同标识。**不是授权名册**。
- 管理任务列表可按 `taskId`、`requestId` 或原始 `X-Workbench-User-Id` 精确搜索。

**数据迁移：** 旧 `institution-api.sqlite` 首次使用时自动增量添加 `external_user_id` 列，不删除已有任务或结论。旧任务仅能展示前 12 位不可逆用户摘要；新任务仅在本机管理员查询接口中显示原始业务用户 ID。数据库文件继续限制为当前服务进程私有，保留 7 天。

**重要：** 因为此前选择取消密钥和 IP 白名单，当前系统**没有可查询的“已授权平台列表”**，也没有平台级拒绝开关。若将来要真正按平台禁用访问，必须增加可信调用方身份验证或通过企业网络网关进行认证和准入；仅登记一个可由调用方自行填写的 `X-Workbench-User-Id` 不能起到授权作用。B 对外接口数量不变，以上接口仅供 C 本机配置管理员读取。

## 9. API 并发执行与按业务用户聚合（PR #116 二次增强）

管理入口：`http://127.0.0.1:4176/institution-tasks`

### 并发上限

- 页面提供 **3 / 5 / 10 / 15** 四档，默认 **3**；当前设置持久化在同一个 `institution-api.sqlite` 的 `institution_api_settings` 表，C 服务重启后保留。
- 每个 B API 任务继续创建独立 OpenCode Session，任务领取由单串行调度改为限流并行调度。一个任务释放执行名额后，队列自动补位；SQLite 条件领取和 `requestId` 幂等语义不变。
- C 本机管理员专用：
  - `GET /api/v1/institution-concurrency`：查询 `maxConcurrency`、`running`、`queued`。
  - `PATCH /api/v1/institution-concurrency`，body `{"maxConcurrency":5}`：修改生效上限。必须有真实本机访问、已登录管理会话、`config-access.json` editors 权限、有效 CSRF 和匹配 Origin。
- 增大并发数时立即领取后续排队任务；降低并发数时不终止已执行的任务，等待运行中数量降到新上限以下后再补位。
- 页面每 5 秒刷新运行中和排队中的任务数量。**15 并发仅代表本系统最多同时提交 15 个 Session，并不保证私有模型、DBHub 或底层业务系统能够真正支持 15 路同步处理**；建议内网逐档压测、校验响应时延/限流/DB 资源。
- 本轮仍是**单 C 进程**调度，勿让两个独立进程共享该 SQLite 库。重启时已领取任务标记为 UNKNOWN，不自动重做任何模型、SQL 或业务动作。

### 业务用户聚合

在「接口任务管理」切换「**按业务用户聚合**」视图，按调用方自报 `X-Workbench-User-Id` 分组，支持对业务用户 ID 精确搜索和分页。每个用户独立显示 **总任务数 / 运行中 / 排队中 / 成功 / 失败 / 未知**。选中用户可展开全部任务，进一步查看对应任务详情和最终 `result.summary` Markdown 结论。

- 聚合使用 SQLite 存储的 `client_id + user_hash` 作为主分组键，避免相似 ID 或同名不同来源的任务误聚合；新请求将展示原始用户 ID。
- 升级前的历史任务保留了不可逆摘要，仍然归入正确的哈希分组，但不能还原原始用户 ID。
- 管理接口 `GET /api/v1/institution-tasks/users?q=customer-001&offset=0` 返回用户分组和计数（每页最多 50 个）。`GET /api/v1/institution-tasks?userHash=<64-hex>` 返回该分组的任务；二者均与配置编辑使用同一组本机管理员鉴权条件。
- B 的创建任务 POST 和单笔任务 GET 两条对外接口 **保持原样**；无新密钥或 IP 白名单，用户 ID 依旧是调用方主动提供的信息，不能当作平台认证。

## 10. 任务执行诊断与状态轮询优化（PR #117）

本轮只覆盖机构 B API 任务；B 原有创建与查询接口不变，不向 B 返回诊断日志、Session ID 或原生工具信息。

- 本机管理员进入 `/institution-tasks`，点击任务行的「诊断」（或「详情」下方的诊断区）查看按任务 ID 保存的阶段时间线，日志**最新在前**。
- 管理员只读接口：`GET /api/v1/institution-tasks/{taskId}/logs?offset=0&limit=20`，`limit` 允许 20/50/100；分页有 `total` / `offset` / `limit` / `items`。
- 日志事件写在同一个 `institution-api.sqlite` 的 `institution_api_task_events` 表，随关联任务的 7 天保留期级联清理。一般阶段只记录日期、枚举和元数据；原生工具/执行失败事件以 `SAFE_FAILURE_V1` 结构化记录**脱敏后的**错误分类、错误码、SQL 结构、表名与堆栈路径（OM03：写入前统一递归脱敏 Cookie / Authorization / Bearer / Token / Password / Secret 及驼峰凭证键，绝不保留原始令牌或完整凭证对象），不主动采集正常工具输入、模型推理或 Prompt。
- 任务执行阶段记录连接、Skill/模型检查、Session 创建、Prompt 受理、原生工具调用状态、状态读取重试、最终结果接收及任务终态。服务关闭/重启时对未完成任务补记异常阶段，不自动重投 Prompt。
- 同一 C 进程的机构任务复用**一条** OpenCode 原生事件流，以 Session ID 将事件匹配回任务。终态与权限事件可以唤醒状态核验；若事件流缺失/断线，正常原生客户端约每 6.5 秒只读轮询一次。测试桩不提供事件接口时继续使用原 1.2 秒轮询作兼容。最多等待 10 分钟、不确定结果标记 UNKNOWN 的安全语义不变。
- 仅 C 真实回环地址、有效登录会话及 `.workbench/config-access.json` 的 editors 可以读取日志；LAN 普通用户及 B 对外接口不能读取。

**验收要求：** 检查两个并发用户日志不串、原生事件订阅丢失时仍能最终完成、真实私有 OpenCode 的事件类型与读取行为、高并发下轮询量与延迟；确认 B 原接口完全不变。旧任务不会补录当时没有采集到的日志。

## 11. 机构工具失败原因定位（PR #117 诊断增强）

当 OpenCode 返回 `session.tool.failed` 时，本地管理员的「接口任务管理 → 诊断」会显示失败阶段，并允许展开「查看失败原因与排查建议」。

- **能看到**：工具名称、工具调用 ID（如果原生事件提供）、原生错误类型、经过白名单处理的技术错误码、故障分类、规范化说明和下一步检查建议。
- **来源**：优先接收 OpenCode 原生失败事件；事件流不可用时，从已存在的只读 `message.list` 快照中查找已失败的工具状态；也记录执行步骤及任务终态错误。来源标识会展示在诊断卡内。
- **维护方要求（入库前脱敏）**：本地管理员可查看原生工具错误详情，包括 `message`、`stack`、附带的错误字段和数据库/MCP/Shell 返回错误；保留 SQL 结构、表名、错误码、故障分类与堆栈路径以便排障。所有诊断文本在写入 SQLite 前统一处理密码、Token、Authorization、Bearer、Cookie、Secret 及连接串密码等凭证，将其替换为 `[REDACTED]`；按 7 天任务保留期保存，单条错误最多 128K 字符，超限则标识截断。仅 C 本机管理员有权调用日志 API；B 对外 API 和普通 LAN 用户没有权限。升级前已入库的历史日志不做追溯改写，不要将此类日志对外发布。
- **不改变任务执行**：不会重发 Prompt、重试工具或改变既有 `SUCCEEDED`/`FAILED`/`UNKNOWN` 判定；一个工具失败不等于整个任务失败，原生会话可能自行恢复并继续执行。
- **历史日志**：此前已存储的「工具调用失败」事件未保存错误对象，升级后不能补出原先不存在的具体原因；请用新包复现问题并抓取新的诊断记录。

**内网验收案例**：MCP 连接超时/拒绝、权限拒绝、SQL 字段或表不存在、工具不存在以及无可识别错误类型；检查错误码/建议是否准确、脱敏后的错误堆栈与 SQL 结构是否在本机管理员详情中可见且不含凭证、不同任务是否隔离、B 对外 API/普通 LAN 是否被禁止读取、原业务执行结果不受影响。

## 12. 机构 API 的 Skill 发现与失败区分

每个任务使用配置中的机构场景目录和 Skill 名称查询 OpenCode 的当前列表。首次成功即执行；未找到名称或遇到临时网络错误、原生 HTTP 502/503/504 时，最多再查询两次，间隔 300ms、900ms。原生 HTTP 4xx、列表结构无效或目录不匹配直接失败。同名冲突不会任选一个执行。

| 错误码 | 含义 |
| --- | --- |
| `INSTITUTION_SKILL_NOT_FOUND` | 三次列表查询仍未发现配置的名称，不能单凭此错误断言磁盘上的 Skill 不存在 |
| `INSTITUTION_SKILL_AMBIGUOUS` | 当前目录的列表返回多个同名 Skill，需要检查重复安装或来源冲突 |
| `INSTITUTION_SKILL_CATALOG_UNAVAILABLE` | 列表格式无效、返回目录与配置目录不匹配，或匹配项没有可用 ID |
| `INSTITUTION_SKILL_ID_INVALID` | 匹配到唯一 Skill 但标识为空或不是字符串（AG06 新增分类） |
| `INSTITUTION_SKILL_DIRECTORY_MISMATCH` | 实际绑定目录经 `realpathSync.native` 规范化后与 OpenCode 目录不一致（AG06 新增分类） |

管理员任务诊断新增 `SKILL_LOOKUP_RESULT`、`SKILL_LOOKUP_RETRY`、`SKILL_LOOKUP_RECOVERED`、`SKILL_LOOKUP_UNAVAILABLE`。匹配结果仅记录配置 Skill 名称、工作目录 SHA-256 指纹前 16 位、尝试序号、列表总数和同名数量；不保存真实目录、Skill 内容或完整列表。对比成功与失败任务的指纹和数量，可区分运行目录变化、列表暂时缺失和同名冲突。

重查发生在创建 Session、投递 Prompt 之前，执行配置解析缓存仅以本地绑定/权限/模型环境为键，命中时不再请求 OpenCode；显式刷新（HTTP 创建入口、调度前与配置恢复探测）强制重读远端，也不自动重跑已失败的任务。持续 HTTP/网络错误保留原失败分类；停止服务会取消尚未开始的重查。统一 Skill 发现（AG06）由页面预检、配置展示和 B 任务执行共用；场景绑定目录读取阶段统一执行 `realpathSync.native` 与目录合法性校验。现场偶发问题的具体触发原因仍需结合新版任务诊断确认。

## 13. 访问边界与独立受限端口（OM02）

保留 B 后端通过 Windows 工作台所在电脑 IP + 网页端口直连的兼容路径；现有启动命令无需任何新增必答项。通过以下环境变量选择访问边界，主实例与独立端口共用同一任务管理器、幂等域与 SQLite 租约：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HARNESS_INSTITUTION_API_PORT_MODE` | `compatibility` | `compatibility`（共享端口兼容）/ `restricted`（独立受限端口）/ `disabled`（暂停 B 接口，保全旧任务） |
| `HARNESS_INSTITUTION_API_PORT` | 无 | `restricted` 模式必填，独立监听端口（1024–65535），不得与网页端口相同 |
| `HARNESS_INSTITUTION_API_BIND` | `0.0.0.0` | 独立端口监听 IPv4 地址；Windows 直连场景一般保持默认并配合防火墙 |
| `HARNESS_INSTITUTION_API_ALLOWED_IPS` | 空 | 独立端口来源 IPv4 / CIDR 白名单（逗号分隔），只认真实 TCP 对端，不信任 `X-Forwarded-For` |
| `HARNESS_INSTITUTION_API_AUTH_MODE` | `none` | `none` 或 `service-token`（`Authorization: Bearer <token>`，按摘要恒定时间比较） |
| `HARNESS_INSTITUTION_API_SERVICE_TOKEN` | 无 | `service-token` 模式必填，至少 16 字符，不写日志或数据库 |
| `HARNESS_INSTITUTION_API_REQUIRE_HTTPS` | `0` | `1` 强制 HTTPS 传输；`service-token` 模式自动强制开启，不能通过 `0` 降级 |
| `HARNESS_INSTITUTION_API_TLS_PROXY_IPS` | 空 | 开启 HTTPS 保护时必填，受信任 TLS 终止代理的 IPv4 / CIDR 白名单；仅信任来自这些对端且带 `X-Forwarded-Proto: https` 的请求 |
| `HARNESS_INSTITUTION_API_STARTUP_MODE` | `isolated` | `isolated` 仅隔离机构模块；`strict` 在租约/端口冲突时中断启动 |
| `HARNESS_INSTITUTION_API_ENABLED` | `1` | 设为 `0` 时纯页面实例不抢 SQLite 租约、不执行恢复 |

约束与验收：
- `restricted` 模式必须配置来源 IP 白名单或服务令牌之一，否则显式报 `INSTITUTION_API_SOURCE_POLICY_REQUIRED`；端口占用报 `INSTITUTION_API_PORT_CONFLICT`，绝不自动回退到共享端口暴露 B 路由。
- 独立受限端口只开放 POST 创建与 GET 查询两条 V1 路由，不提供管理接口、嵌入页或静态资源；本机管理员可通过 `/api/v1/institution-startup-health` 查看启动检查、`sharedPortIsolated` 与受限端口状态。
- 兼容模式下健康检查明确报告 `SHARED_PORT_NOT_ISOLATED`；上线前须核实 B 后端实际来源 IP、是否共享 NAT，并由 Windows 防火墙按来源 IP 放行。共享出口无法区分来源时启用 `service-token` 或受控代理，不得仅信任 `X-Workbench-User-Id` 请求头。
- HTTPS 传输保护（R8）：使用 `service-token` 时自动强制 HTTPS，明文 HTTP 请求在进入令牌校验前即以 `INSTITUTION_HTTPS_REQUIRED` 拒绝；未配置 `HARNESS_INSTITUTION_API_TLS_PROXY_IPS` 时启动即报 `INSTITUTION_API_TLS_PROXY_REQUIRED`，禁止服务令牌在局域网明文下发。TLS 由前置受信任代理终止，工作台只认可来自代理对端且携带 `X-Forwarded-Proto: https` 的请求；代理侧仍须限制 B 后端真实来源 IP，并将自身地址加入 `HARNESS_INSTITUTION_API_ALLOWED_IPS`（若启用该白名单）。
- 切换步骤：先用旧端口创建任务，切换至受限端口后用原 `taskId` 查回，以相同 `requestId` 重放不重复执行、异参仍返回 409；确认后再关闭网页端口的两条 B 路由。回退时设为 `disabled` 可暂停新建并保全在途任务，禁止故障自动开放旧路由。

## 14. 第一批稳定性优化：配置瞬断恢复、幂等与指纹升级（R11-R13）

- **配置读取瞬断主动恢复（R11）**：调度阶段读取 Skill/模型配置发生瞬时故障时，
  不再静默停止队列消费。服务按有界退避间隔 `700ms → 1.5s → 3s → 6s → 10s`（到达上限后维持 10s 低频探测）
  自动重读配置并补位消费排队任务，无需新增请求、人工操作或重启；退避期间仍按数据库
  `requestId` 幂等与配置指纹校验执行，绝不绕过指纹校验或重复投递 Prompt。
  排队任务会收到 `CONFIG_RECOVERY_BACKOFF` / `CONFIG_RECOVERY_PERSISTENT` 诊断（含错误码、下次重试间隔和
  「检查 OpenCode 与 Skill/模型配置，恢复后自动续跑，无需重启」处理策略），
  本机管理员可通过 `/api/v1/institution-startup-health` 查看 `execution-config` 检查项与 `configRecovery` 状态。
  有效配置缓存仅以本地配置（场景绑定、权限、Shell 策略、模型环境变量）为键，命中时不再请求 OpenCode；
  HTTP 创建入口与退避探测强制重读远端，确保运行时切换立即生效。
- **OpenCode 异常期间的幂等重试（R12）**：`POST` 先完成身份与参数校验，再在数据库事务层按
  `(client_id, user_hash, request_id)` 做幂等预检；相同参数重放直接返回原任务，异参返回 409，
  均不依赖 OpenCode 可用性。只有新任务会读取有效执行配置并写入指纹；并发重复创建仍由数据库
  `UNIQUE` 约束与 `payload_hash` 校验保证不重复创建 Session、不重复投递 Prompt。
- **配置指纹 v2 升级兼容（R13）**：当前恢复指纹为 v2（显式版本号 + 实际投递 `skillId`），
  与 v1（无版本号、无 `skillId`）不兼容。由于本批为开发分支、未正式部署，升级不引入迁移框架：
  遗留未完成的 v1 记录采用安全失败策略——`CLAIMED` 明确 `FAILED(INSTITUTION_RECOVERY_DRIFT)`，
  `DISPATCHED` 保持 `UNKNOWN(INSTITUTION_RECOVERY_DRIFT)`，绝不按新 Skill/模型重放；
  已落终态与幂等键不受影响，7 天保留期后自然清理。
