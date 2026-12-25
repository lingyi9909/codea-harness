# 智能工作台第一批稳定性优化：内网实测操作手册

> 适用范围：Windows 离线运行包（或等价 `web-workbench` 部署）+ 企业内网 OpenCode、私有模型、DBHub/MCP 与 Skill。
> 本手册用于现场真机与内网联调；自动化测试为模拟桩，不可替代本手册的实机验收。

## 1. 前置条件

1. Node `^22.16.0 || ^24.0.0 || ^26.0.0`、可访问的 OpenCode 服务、已配置的机构场景 Skill 与私有模型。
2. 解压离线包后进入 `web-workbench`，执行 `.\启动工作台.cmd "D:\teamai"`（将路径替换为唯一业务工作目录）。
3. 默认工作台 `http://127.0.0.1:4176/`，场景配置 `/config`，机构独立页 `/embed/institution-message`，管理员任务页 `/institution-tasks`。
4. 管理员账号需位于 `.workbench/config-access.json` 的 `editors` 名单，且从本机回环地址携带登录会话访问管理员接口。

## 2. 兼容模式接入（保持 B 平台原直连）

- 默认 `HARNESS_INSTITUTION_API_PORT_MODE=compatibility`，B 平台继续通过工作台 IP + 网页端口调用 `POST/GET /api/v1/integrations/institution/investigations`。
- 启动健康 `GET /api/v1/institution-startup-health` 会报告 `api-port-isolation: DEGRADED / SHARED_PORT_NOT_ISOLATED`；现场须在 Windows 防火墙仅放行 B 后端来源 IP 到网页端口。
- 验证要点：
  1. 提交正常报文排查请求，确认返回 `202` 与 `taskId`，轮询得到 `SUCCEEDED` 与最终结论；
  2. 相同 `requestId` 与相同参数重放返回原任务，不重复创建 Session、不重复投递 Prompt（含 OpenCode 配置瞬断期间）；
  3. 相同 `requestId` 不同参数返回 `409 REQUEST_ID_PAYLOAD_CONFLICT`；
  4. 管理员 `/institution-tasks/{taskId}/logs` 可见 `SKILL_BINDING_RESOLVED` / `PROMPT_ACCEPTED` / `FINAL_RESULT_RECEIVED` 与 `BUSINESS_OUTCOME_SAMPLING`；诊断中无明文凭证。

## 3. 独立受限端口接入（OM02 推荐）

```powershell
$env:HARNESS_INSTITUTION_API_PORT_MODE='restricted'
$env:HARNESS_INSTITUTION_API_PORT='4188'
$env:HARNESS_INSTITUTION_API_BIND='10.10.20.30'
$env:HARNESS_INSTITUTION_API_ALLOWED_IPS='10.10.20.10,10.10.21.0/24'
.\启动工作台.cmd "D:\teamai"
```

- 网页端口不再暴露 B 接口；仅 `10.10.20.10` 与 `10.10.21.0/24` 可访问 `10.10.20.30:4188`。
- Windows 防火墙仅放行上述来源到 `4188` 端口；不要用 `X-Forwarded-For` 代替 TCP 来源限制。
- 配置非法（缺端口/白名单/非法 CIDR）或端口占用时显式报错，不静默退回共享端口。
- `HARNESS_INSTITUTION_API_ENABLED=0` 时即使配置受限端口也不监听，纯页面实例保全数据。

## 4. 服务令牌与 HTTPS（OM02 / R8）

```powershell
$env:HARNESS_INSTITUTION_API_AUTH_MODE='service-token'
$env:HARNESS_INSTITUTION_API_SERVICE_TOKEN='<至少16位随机令牌>'
$env:HARNESS_INSTITUTION_API_TLS_PROXY_IPS='10.10.20.5'
$env:HARNESS_INSTITUTION_API_REQUIRE_HTTPS='1'
```

- 未配置受信任 TLS 代理时启动即报 `INSTITUTION_API_TLS_PROXY_REQUIRED`；明文 HTTP 请求以 `INSTITUTION_HTTPS_REQUIRED` 拒绝。
- 仅信任来自 `HARNESS_INSTITUTION_API_TLS_PROXY_IPS` 且携带 `X-Forwarded-Proto: https` 的请求；代理侧仍须限制 B 后端真实来源 IP。
- 管理员 `/api/v1/institution-access` 的 `authMode` 应显示 `SERVICE_TOKEN`、`platformIdentityVerified=true`，按白名单显示 `platformAllowlistEnabled`。

## 5. 稳定性与恢复现场核对项

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 配置瞬断自动恢复 | 临时停止 OpenCode 或制造一次 `model.list`/`skill.list` 瞬断，不新增 B 请求 | 排队任务写入 `CONFIG_RECOVERY_BACKOFF` 诊断，健康检查 `execution-config` 为 `DEGRADED`；配置恢复后约 0.7–10s 有界退避内自动续跑，无需重启、不重复投递 Prompt |
| 持续不可用 | 持续保持 OpenCode 不可用 | `CONFIG_RECOVERY_PERSISTENT` 诊断含错误码、退避间隔与处理策略；`GET` 任务仍为 `QUEUED` 且有明确解释，不会无提示长期滞留 |
| 表单/权限阻断 | 让 Skill 触发人工表单或权限请求 | 任务明确 `FAILED`（`INSTITUTION_FORM_REQUIRED` / `INSTITUTION_PERMISSION_REQUIRED`），诊断不落表单内容或凭证 |
| 超时不可确认 | 制造超过 10 分钟无结论场景 | 任务落 `UNKNOWN / INSTITUTION_EXECUTION_TIMEOUT`（与 V1 契约及恢复路径一致），不误报 `FAILED` |
| 重启恢复 | 在 `QUEUED`/`RUNNING` 期间停止服务并重启 | `CLAIMED` 校验指纹与有效期后恢复排队；`DISPATCHED` 只读对账原 Session，绝不重投 Prompt；指纹升级 v1→v2 采用 fail-closed |
| 七天边界 | 保留超过 7 天但未及物理清理的任务 | `GET` 与管理只读查询不可见；同 `requestId` POST 按过期幂等键处理；独立待回收 Session 关联仍保留 |

## 6. 验收记录表（现场填写）

| 项目 | 执行人 | 日期 | 结果 | 备注/证据 |
| --- | --- | --- | --- | --- |
| 兼容模式 B 创建/查询/幂等 | | | | |
| 受限端口 + Windows 防火墙 | | | | |
| 服务令牌 + TLS 代理 | | | | |
| 真实 OpenCode 事件流与延迟失败事件 | | | | |
| 真实私有模型与 DBHub 查询证据 | | | | |
| 配置瞬断自动恢复与退避诊断 | | | | |
| 重启恢复不重投 Prompt | | | | |
| 诊断脱敏落库抽查（SQLite 原表） | | | | |
