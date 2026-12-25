/**
 * 诊断日志凭证脱敏（OM03 / R6 / P0-2，入库前统一处理）。
 *
 * 业务背景：
 * - 维护人员需要原生错误分类、SQL 结构、表名、错误码与堆栈来排障；
 * - 但异常字符串、嵌套对象、堆栈、Cookie 数组或连接串中可能带有密码、Token、
 *   Authorization、Cookie、Secret 等凭证，绝不能以明文写入 SQLite 或展示给管理员页面。
 *
 * 设计原则（Java 阅读提示，可类比 Logback 的 MaskingConverter + 结构化脱敏）：
 * 1. 对可解析的 JSON 递归处理每个字段：命中敏感键时整值（含数组/嵌套对象）替换为
 *    [REDACTED]，字符串叶子单独脱敏后重新序列化；绝不对整行序列化 JSON 再跑文本正则，
 *    避免 Cookie:/Authorization: 等头部规则跨引号截断 JSON 结构（P0-2）；
 * 2. 对非结构化文本（堆栈、SQL、头部行）做正则兜底，头部值在逗号后的下一个
 *    key=value / key: value 之前停止，保留同行错误码与后续凭证assignment；
 * 3. 敏感键匹配覆盖下划线、连字符与驼峰命名（dbPassword / apiSecret / authToken 等）；
 * 4. 只替换凭证值，保留字段名、SQL 关键字、表名、错误码与堆栈调用路径；
 * 5. 确定性、幂等，且不改变任务成功/失败判定。
 */
const REDACTED = '[REDACTED]';

/**
 * 凭证关键词：贯穿整段标识符即可命中，兼容驼峰与下划线命名。
 * 例如 dbPassword、mysqlPassword、apiSecret、authToken、secretKey、sessionToken、
 * set_cookie、client_secret、X-API-Key、Authorization。
 */
const SECRET_WORD =
  '(?:passwords?|passwd|pwd|secrets?|tokens?|api[_-]?keys?|cookies?|credentials?|' +
  'private[_-]?keys?|authorizations?|proxy[_-]?authorization|signatures?)';
const SECRET_KEY = '[A-Za-z0-9_-]*' + SECRET_WORD + '[A-Za-z0-9_-]*';

const KEY_BOUNDARY_LEFT = '(?<![A-Za-z0-9_])';
const KEY_BOUNDARY_RIGHT = '(?![A-Za-z0-9_-])';

/** JSON 递归脱敏使用的敏感键判定（不区分大小写）。 */
const SENSITIVE_KEY_RE = new RegExp('^' + SECRET_KEY + '$', 'i');

/** 带引号的值（JSON / SQL 字符串）：保留引号与结构，仅替换内部凭证。 */
const QUOTED_ASSIGNMENT = new RegExp(
  '(' + KEY_BOUNDARY_LEFT + SECRET_KEY + KEY_BOUNDARY_RIGHT + ')(["\']?\\s*[:=]\\s*)(["\'])([\\s\\S]*?)\\3',
  'gi',
);
/**
 * 不带引号的值（URL 查询串、连接串、命令行参数）：以分隔符为边界。
 * (?!\\[REDACTED) 避免把已脱敏标记的前半段 [REDACTED 当成新凭证再次替换，
 * 否则会在标记后追加多余的右方括号（破坏幂等性）。
 */
const UNQUOTED_ASSIGNMENT = new RegExp(
  '(' + KEY_BOUNDARY_LEFT + SECRET_KEY + KEY_BOUNDARY_RIGHT + ')(["\']?\\s*[:=]\\s*)(?!\\[REDACTED)([^\\s\'"&;,}\\]\\)\\r\\n]+)',
  'gi',
);
/**
 * Cookie / Authorization 整值：多 Cookie 以分号分隔，单个内层键名可能完全不含敏感词
 * （如 c1=aaa; c2=bbb），因此必须整值替换。值在换行、JSON 引号/闭合括号或
 * 「逗号 + 下一组 key=value / key: value」之前停止，既不吞掉同行错误码，
 * 也不会破坏单行 JSON 结构。
 */
const HEADER_VALUE =
  '(?:\\[REDACTED\\]|(?:(?!,\\s*[A-Za-z_][A-Za-z0-9_ -]*\\s*[:=])[^\\r\\n"\'}\\]])+)+';
const HEADER_LINE = new RegExp(
  '((?<![A-Za-z0-9_])(?:set[-_]?)?cookies?|authorization|proxy-authorization)(\\s*[:=]\\s*)(' +
    HEADER_VALUE + ')',
  'gi',
);
/** 独立出现的 Bearer 凭证。 */
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
/** 数据库/服务连接串中的 user:password@host 片段。 */
const CONNECTION_STRING = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/g;

/** 递归处理可解析 JSON 的每个字段；敏感键的整个子树不进入诊断。 */
function redactJsonValue(value: unknown, key?: string): unknown {
  if (key !== undefined && SENSITIVE_KEY_RE.test(key)) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactJsonValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      result[childKey] = redactJsonValue(childValue, childKey);
    }
    return result;
  }
  if (typeof value === 'string') {
    return redactText(value);
  }
  return value;
}

/** 对非结构化文本（堆栈、SQL、头部行）做正则兜底脱敏。 */
function redactText(text: string): string {
  let result = text;
  result = result.replace(CONNECTION_STRING, (_match, prefix: string, _secret: string, at: string) =>
    prefix + REDACTED + at);
  // 先替换 cookie/authorization 头部整值，防止多 Cookie 分号列表遗漏。
  result = result.replace(HEADER_LINE, (_match, name: string, separator: string) =>
    name + separator + REDACTED);
  result = result.replace(BEARER_TOKEN, 'Bearer ' + REDACTED);
  result = result.replace(QUOTED_ASSIGNMENT, (_match, key: string, separator: string, quote: string) =>
    key + separator + quote + REDACTED + quote);
  result = result.replace(UNQUOTED_ASSIGNMENT, (_match, key: string, separator: string) =>
    key + separator + REDACTED);
  return result;
}

/**
 * 对已序列化（或原始字符串）的诊断文本做凭证脱敏。
 * 多次调用是幂等的：已替换为 [REDACTED] 的内容不再匹配凭证值规则。
 */
export function redactDiagnosticText(text: string): string {
  // 仅在文本明显为 JSON 对象/数组时尝试结构化解析，避免把普通错误堆栈误当 JSON。
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        // P0-2：仅对叶子字符串脱敏后重新序列化，禁止对整行 JSON 再执行文本正则。
        return JSON.stringify(redactJsonValue(parsed));
      }
    } catch {
      // 非完整 JSON（如截断堆栈）继续走正则兜底。
    }
  }
  return redactText(text);
}
