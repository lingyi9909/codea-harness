/**
 * 诊断日志凭证脱敏（OM03，入库前统一处理）。
 *
 * 业务背景：
 * - 维护人员需要完整的原生错误分类、SQL 结构、表名、错误码和堆栈来排障；
 * - 但异常字符串、嵌套字段、堆栈或连接串中可能带有密码、Token、Authorization、
 *   Cookie、Secret 等敏感凭证，不能以原文形式写入 SQLite 或展示给管理员页面。
 *
 * 设计原则（Java 阅读提示，可类比 Logback 的 MaskingConverter）：
 * - 只替换凭证值，保留字段名、SQL 关键字、表名、错误码与堆栈调用路径；
 * - 对嵌套对象序列化后的整段文本做一次统一扫描，避免遗漏深层字段；
 * - 正则不依赖第三方库，保持确定性、幂等且不改变任务成功/失败判定。
 */
const REDACTED = '[REDACTED]';

/** 凭证字段名：覆盖常见大小写、下划线、连字符与驼峰命名。 */
const SECRET_KEY =
  '(?:password|passwd|pwd|token|api[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|' +
  'api[_-]?key|secret|client[_-]?secret|authorization|cookie|credential|private[_-]?key|' +
  'session[_-]?key|signature)';

/** 字段名边界：允许 api_token、clientSecret 等复合命名，不误伤普通标识符。 */
const KEY_BOUNDARY_LEFT = '(?<![A-Za-z0-9_])';
const KEY_BOUNDARY_RIGHT = '(?![A-Za-z0-9_])';

/** 带引号的值（JSON / SQL 字符串）：保留引号与结构，仅替换内部凭证。 */
const QUOTED_ASSIGNMENT = new RegExp(
  '(' + KEY_BOUNDARY_LEFT + SECRET_KEY + KEY_BOUNDARY_RIGHT + ')(["\']?\\s*[:=]\\s*)(["\'])([\\s\\S]*?)\\3',
  'gi',
);
/** 不带引号的值（URL 查询串、连接串、命令行参数）：以分隔符为边界。 */
const UNQUOTED_ASSIGNMENT = new RegExp(
  '(' + KEY_BOUNDARY_LEFT + SECRET_KEY + KEY_BOUNDARY_RIGHT + ')(["\']?\\s*[:=]\\s*)([^\\s\'"&;,}\\]\\)\\r\\n]+)',
  'gi',
);
/** Authorization / Cookie 头部整行：头部值可能包含任意字符或分号。 */
const HEADER_LINE = /\b(authorization|(?:set-)?cookie)\b(\s*[:=]\s*)([^\r\n;]+)/gi;
/** 独立出现的 Bearer 凭证。 */
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
/** 数据库/服务连接串中的 user:password@host 片段。 */
const CONNECTION_STRING = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/g;

/**
 * 对已序列化（或原始字符串）的诊断文本做凭证脱敏。
 * 多次调用是幂等的：已替换为 [REDACTED] 的内容不再匹配凭证值规则。
 */
export function redactDiagnosticText(text: string): string {
  let result = text;
  result = result.replace(CONNECTION_STRING, (_match, prefix: string, _secret: string, at: string) =>
    prefix + REDACTED + at);
  result = result.replace(HEADER_LINE, (_match, name: string, separator: string) =>
    name + separator + REDACTED);
  result = result.replace(BEARER_TOKEN, 'Bearer ' + REDACTED);
  result = result.replace(QUOTED_ASSIGNMENT, (_match, key: string, separator: string, quote: string) =>
    key + separator + quote + REDACTED + quote);
  result = result.replace(UNQUOTED_ASSIGNMENT, (_match, key: string, separator: string) =>
    key + separator + REDACTED);
  return result;
}
