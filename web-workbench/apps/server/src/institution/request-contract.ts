/**
 * 机构 B 平台接口的请求契约与 Prompt 构造（V1 保持兼容）。
 *
 * 阅读提示：纯函数与常量集中在此，HTTP 路由与执行服务各自复用，
 * 避免共享端口与独立受限端口出现两套不同的校验规则。
 */
import {AuthProblem} from '../auth.ts';

export const API_ROOT = '/api/v1/integrations/institution/investigations';
export const ADMIN_ROOT = '/api/v1/institution-tasks';

export const validId = (id: string): boolean => /^[A-Za-z0-9_.:-]{1,128}$/.test(id);
export const taskIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * 把业务日期转成上海时区的 [当天 00:00:00, 次日 00:00:00)。
 * 类比 Java 的 LocalDate -> ZonedDateTime -> Instant。
 * 右开区间避免跨天边界的精度和重复查询问题。
 */
export function institutionDayRange(day: string): {from: number; to: number} {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new AuthProblem(400, 'INVALID_INSTITUTION_DATE');
  }
  const from = Date.parse(day + 'T00:00:00+08:00');
  if (!Number.isFinite(from) || new Date(from + 8 * 3600000).toISOString().slice(0, 10) !== day) {
    throw new AuthProblem(400, 'INVALID_INSTITUTION_DATE');
  }
  return {from, to: from + 86400000};
}

/**
 * 生成发给 OpenCode 的完整任务说明（不是返回给 B 的结果）。
 * 为什么包含 JSON 和毫秒时间戳：防止模型猜测日期范围，保留 msgSn 前导零。
 */
export function institutionPrompt(day: string, msgSn: string, gatewayServiceName: string | null): string {
  if (!gatewayServiceName) {
    throw new AuthProblem(400, 'INSTITUTION_GATEWAY_SERVICE_REQUIRED');
  }
  const {from, to} = institutionDayRange(day);
  return [
    '机构报文排查：使用本场景绑定的 Skill，按以下条件查询并分析报文。',
    '这是一项完整的排查任务：连续定位业务、调用工具核验、分析证据并输出最终结论。',
    '不要停在某个中间阶段并要求继续。严禁编造工具查询证据。',
    '仅输出给业务人员的最终结论：事实、异常原因、证据及限制；不输出内部思考。',
    '不能继续执行、缺少必要输入或权限不足时，明确说明阻断原因，不要假装完成。',
    '业务时区：Asia/Shanghai (UTC+08:00)',
    '查询日期：' + day,
    '开始时间：' + day + ' 00:00:00',
    '结束时间：' + day + ' 23:59:59',
    '网管服务名：' + gatewayServiceName,
    '查询条件 JSON（含 from 不含 to，毫秒时间戳；msgSn 必须作为原始字符串处理）：',
    JSON.stringify({day, from, to, msgSn, gatewayServiceName}),
  ].join('\n');
}
