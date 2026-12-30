/**
 * 脚本输出契约解析：把工具 stdout 判定为明确成功、业务数据、明确失败或证据不足。
 *
 * 设计原则（R16）：
 * - 只按独占整行的独立 JSON 采纳执行契约或业务结果；日志内嵌的 `[1]`、`[]` 等语法片段
 *   仅保留来源标记，绝不更新有效结果边界或覆盖明确失败；截断判断只看最后一个有效结果。
 * - 支持显式配置的业务查询脚本通过 `resultFields` 声明既有返回字段及类型（如非负整数计数、
 *   数组、对象等），避免把具体业务字段名硬编码进通用工作台逻辑，同时仍严格拦截错误对象、
 *   无关 JSON、空输出、进度日志与截断输出。
 */
export type ScriptOutputKind =
  | 'EXPLICIT_SUCCESS'
  | 'EXPLICIT_FAILURE'
  | 'VERIFIED_BUSINESS_DATA'
  | 'VERIFIED_EMPTY_RESULT'
  | 'PROGRESS_ONLY'
  | 'QUERY_NOT_EXECUTED'
  | 'UNVERIFIED_OUTPUT'
  | 'NO_OUTPUT'
  | 'TRUNCATED_UNVERIFIED';

/** 显式配置的业务查询脚本可声明的结果字段类型（通用结构类型，不绑定具体业务字段名）。 */
export type ScriptFieldType = 'nonneg-int' | 'number' | 'array' | 'object' | 'string' | 'boolean';
export type ScriptFieldContract = {
  readonly field: string;
  readonly type: ScriptFieldType;
};

export type ScriptOutputAssessment = {
  kind: ScriptOutputKind;
  /** R16-12：结构化输出明确表明查得 0 条记录（用于无数据提前结束判定，不依赖自然语言）。 */
  isEmptyResult?: boolean;
  /** R17-10：输出中是否包含实际业务结果载荷（仅状态信封如 {"success":true} 为 false）。 */
  hasBusinessPayload?: boolean;
  hasExplicitFailure?: boolean;
  lastFailureStart?: number;
  lastPositiveStart?: number;
};

export type JsonCandidateSource = 'STANDALONE_JSON' | 'EMBEDDED_FRAGMENT';
export type JsonCandidate = {
  start: number;
  end: number;
  value: unknown;
  standalone: boolean;
  source: JsonCandidateSource;
};

type EffectiveResult = {
  start: number;
  end: number;
  verdict?: Verdict;
  businessKind?: ScriptOutputKind;
  emptyPayload?: boolean;
  /** R16-17：状态信封自身是否携带业务结果；仅携带成功状态的信封不覆盖此前已确认的结果语义。 */
  carriesPayload?: boolean;
};
type Verdict = 'SUCCESS' | 'FAILURE' | 'NOT_EXECUTED' | 'PROGRESS';
type OutputRegion = {text: string; offset: number};

const HEAD_WINDOW = 16 * 1024;
const TAIL_WINDOW = 48 * 1024;
const MAX_CANDIDATES = 128;
const MAX_JSON_CHARS = 128 * 1024;
const BUSINESS_KEYS = ['records', 'rows', 'items', 'list', 'data', 'result', 'messages', 'packets'];
const FAIL_STATUS = new Set(['failed', 'failure', 'error']);
const OK_STATUS = new Set(['success', 'succeeded', 'ok', 'completed']);
const PROGRESS_STATUS = new Set([
  'running', 'pending', 'initializing', 'in_progress', 'processing', 'started', 'queued', 'progress',
]);
const TRACEBACK = 'Traceback (most recent call last)';
const TRUNCATION_MARKER =
  /output\s+(?:was\s+)?truncated|truncated\s+output|\.\.\.\s*\(\s*truncated\s*\)|\[truncated\]|输出已截断|内容已截断/gi;
const TEXT_COUNT = /共(?:查询到|查到|找到|检索到)\s*(\d+)\s*条|(?:查询到|查到|找到)\s*(\d+)\s*条/;
const TEXT_EMPTY = /未查询到(?:匹配)?(?:报文|数据|记录)|未查到(?:匹配)?(?:报文|数据|记录)|无匹配(?:数据|报文|记录)/;
const LOG_PREFIX = /^(?:\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+)?(?:INFO|DEBUG|TRACE|WARN|WARNING)\b/i;
const PROGRESS_LINE = /^(?:starting|connecting|connected|initializing|loading|preparing|start|begin)\b/i;
const PROGRESS_CN = /^(?:正在|初始化|连接中|连接成功|加载中|准备中|开始执行)/;
const RESULT_WORDS =
  /查询|检索|匹配|成功|失败|记录|数据|结果|报文|条|\b(?:success|failure|failed|result|record|data|count|found)\b/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function outputHasNonZeroExit(outputText: string | undefined): boolean {
  return Boolean(outputText) &&
    (/(?:^|\n)\s*Exit code:\s*[1-9]\d*\s*$/m.test(outputText!) ||
      /exited with (?:code|status)\s+[1-9]\d*/i.test(outputText!));
}

/** 头尾独立区域：绝不拼接被省略的中间文本。 */
function buildRegions(text: string): {regions: OutputRegion[]; headCut: boolean} {
  if (text.length <= HEAD_WINDOW + TAIL_WINDOW) return {regions: [{text, offset: 0}], headCut: false};
  return {
    regions: [
      {text: text.slice(0, HEAD_WINDOW), offset: 0},
      {text: text.slice(-TAIL_WINDOW), offset: text.length - TAIL_WINDOW},
    ],
    headCut: true,
  };
}

function businessArray(obj: Record<string, unknown>): unknown[] | undefined {
  for (const key of BUSINESS_KEYS) {
    if (Array.isArray(obj[key])) return obj[key] as unknown[];
  }
  return undefined;
}

/**
 * 校验显式配置脚本声明的字段及类型契约（R16-2）：
 * 仅在对象已通过失败信封检查后调用；要求字段存在且值符合约定类型，
 * 无关 JSON 或类型不符一律返回 null（不采纳）。
 */
function configuredFieldsKind(
  obj: Record<string, unknown>,
  contracts?: readonly ScriptFieldContract[],
): ScriptOutputKind | null {
  if (!contracts?.length || obj.queryExecuted === false) return null;
  for (const {field, type} of contracts) {
    if (!Object.prototype.hasOwnProperty.call(obj, field)) continue;
    const value = obj[field];
    if (type === 'nonneg-int' && typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      return value === 0 ? 'VERIFIED_EMPTY_RESULT' : 'VERIFIED_BUSINESS_DATA';
    }
    if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
      return 'VERIFIED_BUSINESS_DATA';
    }
    if (type === 'array' && Array.isArray(value)) {
      return value.length ? 'VERIFIED_BUSINESS_DATA' : 'VERIFIED_EMPTY_RESULT';
    }
    if (type === 'object' && isRecord(value) && Object.keys(value).length > 0) {
      return 'VERIFIED_BUSINESS_DATA';
    }
    if (type === 'string' && typeof value === 'string' && value.trim().length > 0) {
      return 'VERIFIED_BUSINESS_DATA';
    }
    if (type === 'boolean' && value === true) {
      return 'VERIFIED_BUSINESS_DATA';
    }
  }
  return null;
}

/** 状态信封自身是否携带业务结果（业务数组、非空业务对象、计数字段或已配置结果字段）。 */
function carriesBusinessResult(
  obj: Record<string, unknown>,
  contracts?: readonly ScriptFieldContract[],
): boolean {
  return businessArray(obj) !== undefined ||
    BUSINESS_KEYS.some(key => isRecord(obj[key]) && Object.keys(obj[key] as Record<string, unknown>).length > 0) ||
    obj.recordCount !== undefined || obj.total !== undefined ||
    configuredFieldsKind(obj, contracts) !== null;
}

function envelopeVerdict(obj: Record<string, unknown>): Verdict | null {
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  // R16-6：顶层显式错误（非空字符串或非空对象）优先否决，不得被 total_logs:0 等配置字段覆盖。
  if (obj.success === false || obj.ok === false || FAIL_STATUS.has(status) ||
    (typeof obj.error === 'string' && obj.error.trim() !== '') ||
    (isRecord(obj.error) && Object.keys(obj.error).length > 0)) return 'FAILURE';
  if (obj.queryExecuted === false || obj.skipped === true || obj.querySkipped === true) return 'NOT_EXECUTED';
  if (PROGRESS_STATUS.has(status) && !businessArray(obj)?.length) return 'PROGRESS';
  if (obj.success === true || obj.ok === true || OK_STATUS.has(status)) return 'SUCCESS';
  return null;
}

/**
 * 单次线性栈扫描区域内的顶层 JSON 区间（O(n)，不回溯、不跨区域拼接）。
 * 独占整行且无其他非空白字符的区间标为 STANDALONE_JSON，日志内嵌片段标为 EMBEDDED_FRAGMENT。
 */
function extractRegionCandidates(region: OutputRegion): JsonCandidate[] {
  const {text, offset} = region;
  const blankBefore = (pos: number) => {
    for (let i = pos - 1; i >= 0 && text[i] !== '\n'; i--) {
      if (/\S/.test(text[i])) return false;
    }
    return true;
  };
  const blankAfter = (pos: number) => {
    for (let i = pos; i < text.length && text[i] !== '\n'; i++) {
      if (/\S/.test(text[i])) return false;
    }
    return true;
  };
  const found: JsonCandidate[] = [];
  const stack: Array<{open: string; pos: number}> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!stack.length) {
      if (ch === '{' || ch === '[') stack.push({open: ch, pos: i});
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{' || ch === '[') { stack.push({open: ch, pos: i}); continue; }
    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack.length && stack[stack.length - 1].open === expected) {
        const closed = stack.pop()!;
        if (!stack.length) {
          const raw = text.slice(closed.pos, i + 1);
          inString = false;
          escaped = false;
          if (raw.length <= MAX_JSON_CHARS) {
            try {
              const standalone = blankBefore(closed.pos) && blankAfter(i + 1);
              found.push({
                start: offset + closed.pos, end: offset + i,
                value: JSON.parse(raw) as unknown, standalone,
                source: standalone ? 'STANDALONE_JSON' : 'EMBEDDED_FRAGMENT',
              });
            } catch {
              // 非合法 JSON 片段忽略。
            }
          }
        }
      } else if (stack.length) {
        stack.pop();
      }
    }
  }
  return found;
}

/** 按原始位置提取顶层 JSON 候选（单行完整 JSON 与日志内嵌片段分开标注）。 */
export function extractJsonCandidates(text: string): JsonCandidate[] {
  return buildRegions(text).regions.flatMap(extractRegionCandidates)
    .sort((a, b) => a.start - b.start).slice(-MAX_CANDIDATES);
}

/** 检查最后一个有效结果之后是否存在未闭合括号（疑似新契约未读取完整）。 */
function hasUnmatchedOpenBracket(text: string, from: number): boolean {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = Math.max(0, from); i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{' || ch === '[') stack.push(ch);
    else if ((ch === '}' || ch === ']') && stack.length) stack.pop();
  }
  return stack.length > 0;
}

function businessObjectKind(
  obj: Record<string, unknown>,
  contracts?: readonly ScriptFieldContract[],
): ScriptOutputKind | null {
  const arr = businessArray(obj);
  if (arr) return arr.length ? 'VERIFIED_BUSINESS_DATA' : 'VERIFIED_EMPTY_RESULT';
  if ((obj.recordCount === 0 || obj.total === 0) && obj.queryExecuted !== false) {
    return 'VERIFIED_EMPTY_RESULT';
  }
  return configuredFieldsKind(obj, contracts);
}

function businessArrayKind(value: unknown[], wholeOutput: boolean): ScriptOutputKind | null {
  if (!value.length) return wholeOutput ? 'VERIFIED_EMPTY_RESULT' : null;
  return value.every(item => isRecord(item) && Object.keys(item).length > 0)
    ? 'VERIFIED_BUSINESS_DATA' : null;
}

function assessPlainText(text: string): ScriptOutputKind {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines.filter(item => !LOG_PREFIX.test(item))) {
    const count = TEXT_COUNT.exec(line);
    if (count) return Number(count[1] ?? count[2] ?? '0') === 0
      ? 'VERIFIED_EMPTY_RESULT' : 'VERIFIED_BUSINESS_DATA';
    if (TEXT_EMPTY.test(line)) return 'VERIFIED_EMPTY_RESULT';
  }
  if (lines.length && lines.every(line =>
    LOG_PREFIX.test(line) || PROGRESS_LINE.test(line) || PROGRESS_CN.test(line))) {
    return 'PROGRESS_ONLY';
  }
  return 'UNVERIFIED_OUTPUT';
}

export function hasPositiveResultContract(text: string): boolean {
  const kind = assessScriptOutput(text).kind;
  return kind === 'EXPLICIT_SUCCESS' ||
    kind === 'VERIFIED_BUSINESS_DATA' || kind === 'VERIFIED_EMPTY_RESULT';
}

/** 回显文本安全性：静态且不含结果语义（如 echo done）才允许忽略。 */
export function isNeutralEchoText(text: string): boolean {
  const trimmed = text.trim();
  return Boolean(trimmed) && !/[{}\[\]]/.test(trimmed) &&
    !hasPositiveResultContract(trimmed) && !RESULT_WORDS.test(trimmed);
}

export type TruncationAssessment = {
  declaredTruncated: boolean;
  markerTruncated: boolean;
  internalBoundedRead: boolean;
  finalResultUnverifiable: boolean;
};

/** 截断判断只看最后一个有效结果及最后一次截断标记的位置关系。 */
export function assessOutputTruncation(
  outputText: string,
  options: {truncated?: boolean},
  lastRegion: OutputRegion,
  lastEffectiveEndInRegion: number,
  internalBoundedRead: boolean,
): TruncationAssessment {
  const declaredTruncated = Boolean(options.truncated);
  let lastMarkerIndex = -1;
  let match: RegExpExecArray | null;
  TRUNCATION_MARKER.lastIndex = 0;
  while ((match = TRUNCATION_MARKER.exec(outputText)) !== null) lastMarkerIndex = match.index;
  const markerTruncated = lastMarkerIndex >= 0;
  const trailingIncomplete = hasUnmatchedOpenBracket(lastRegion.text, lastEffectiveEndInRegion + 1);
  const trailingActivity = lastRegion.text.slice(lastEffectiveEndInRegion + 1).trim().length > 0;
  const markerAfterFinal = markerTruncated &&
    (lastMarkerIndex > lastRegion.offset + lastEffectiveEndInRegion || trailingActivity);
  return {
    declaredTruncated,
    markerTruncated,
    internalBoundedRead,
    finalResultUnverifiable: declaredTruncated || trailingIncomplete || markerAfterFinal,
  };
}

export function assessScriptOutput(
  outputText: string | undefined,
  options: {truncated?: boolean; resultFields?: readonly ScriptFieldContract[]} = {},
): ScriptOutputAssessment {
  if (!outputText || !outputText.trim()) {
    return {kind: options.truncated ? 'TRUNCATED_UNVERIFIED' : 'NO_OUTPUT'};
  }
  const {regions, headCut} = buildRegions(outputText);
  const lastRegion = regions[regions.length - 1];
  let lastEnvelope: EffectiveResult | undefined;
  let lastBusiness: EffectiveResult | undefined;
  /** R16-17：记录同一次输出内最近一次已确认业务结果是否为空（遇失败/未执行则清空）。 */
  let lastPayloadEmpty: {start: number; empty: boolean} | undefined;
  let lastEffectiveEnd = -1;
  let hasExplicitFailure = false;
  let lastFailureStart = -1;
  let jsonDeclaredTruncated = false;

  for (const item of extractJsonCandidates(outputText)) {
    if (isRecord(item.value)) {
      if (item.standalone && (item.value.truncated === true || item.value.outputTruncated === true)) {
        jsonDeclaredTruncated = true;
      }
      const verdict = envelopeVerdict(item.value);
      if (verdict === 'FAILURE') {
        hasExplicitFailure = true;
        lastFailureStart = item.start;
      }
      if (item.standalone) {
        if (verdict) {
          const carriesPayload = carriesBusinessResult(item.value, options.resultFields);
          const emptyPayload = verdict === 'SUCCESS' && (
            businessArray(item.value)?.length === 0 ||
            item.value.recordCount === 0 ||
            item.value.total === 0 ||
            configuredFieldsKind(item.value, options.resultFields) === 'VERIFIED_EMPTY_RESULT'
          );
          if (verdict === 'FAILURE' || verdict === 'NOT_EXECUTED') {
            lastPayloadEmpty = undefined;
          } else if (verdict === 'SUCCESS' && carriesPayload) {
            lastPayloadEmpty = {start: item.start, empty: emptyPayload};
          }
          lastEnvelope = {
            start: item.start, end: item.end, verdict, emptyPayload, carriesPayload,
          };
          lastEffectiveEnd = Math.max(lastEffectiveEnd, item.end);
        } else {
          const kind = businessObjectKind(item.value, options.resultFields);
          if (kind) {
            lastBusiness = {start: item.start, end: item.end, businessKind: kind};
            lastPayloadEmpty = {start: item.start, empty: kind === 'VERIFIED_EMPTY_RESULT'};
            lastEffectiveEnd = Math.max(lastEffectiveEnd, item.end);
          }
        }
      }
    } else if (Array.isArray(item.value) && item.standalone) {
      const wholeOutput = outputText.slice(item.start, item.end + 1).trim() === outputText.trim();
      const kind = businessArrayKind(item.value, wholeOutput);
      if (kind) {
        lastBusiness = {start: item.start, end: item.end, businessKind: kind};
        lastPayloadEmpty = {start: item.start, empty: kind === 'VERIFIED_EMPTY_RESULT'};
        lastEffectiveEnd = Math.max(lastEffectiveEnd, item.end);
      }
    }
  }

  const lastPositiveStart = Math.max(
    lastEnvelope?.verdict === 'SUCCESS' ? lastEnvelope.start : -1,
    lastBusiness?.start ?? -1,
  );
  const lastEffectiveEndInRegion = lastEffectiveEnd >= lastRegion.offset
    ? lastEffectiveEnd - lastRegion.offset : -1;
  const meta = {hasExplicitFailure, lastFailureStart, lastPositiveStart};

  const tracebackAt = outputText.lastIndexOf(TRACEBACK);
  if (tracebackAt >= 0 && !(lastEnvelope?.verdict === 'SUCCESS' && lastEnvelope.start > tracebackAt)) {
    return {kind: 'EXPLICIT_FAILURE', ...meta};
  }

  let finalKind: ScriptOutputKind | null = null;
  let isEmptyResult = false;
  if ((lastEnvelope?.start ?? -1) >= (lastBusiness?.start ?? -1) && lastEnvelope?.verdict) {
    finalKind = {
      FAILURE: 'EXPLICIT_FAILURE', SUCCESS: 'EXPLICIT_SUCCESS',
      NOT_EXECUTED: 'QUERY_NOT_EXECUTED', PROGRESS: 'PROGRESS_ONLY',
    }[lastEnvelope.verdict] as ScriptOutputKind;
    isEmptyResult = Boolean(lastEnvelope.emptyPayload);
    // R16-17：同一次调用中，末尾仅表示执行成功、不携带新业务结果的信封，
    // 保留其前最近一次已确认业务结果的空结果语义（若中间出现非空业务结果、失败或 Traceback 则不继承）。
    // 仅在同一次输出内判断，不跨工具调用或脚本拼接。
    if (lastEnvelope.verdict === 'SUCCESS' && !lastEnvelope.carriesPayload &&
      lastPayloadEmpty?.empty && lastPayloadEmpty.start < lastEnvelope.start &&
      !(tracebackAt >= 0 && lastPayloadEmpty.start < tracebackAt)) {
      isEmptyResult = true;
    }
  } else if (lastBusiness && (lastBusiness.start ?? -1) > (lastEnvelope?.start ?? -1)) {
    finalKind = lastBusiness.businessKind ?? null;
    isEmptyResult = finalKind === 'VERIFIED_EMPTY_RESULT';
  }
  if (finalKind === 'EXPLICIT_FAILURE') return {kind: finalKind, ...meta};
  if (assessOutputTruncation(
    outputText,
    {truncated: Boolean(options.truncated || jsonDeclaredTruncated)},
    lastRegion,
    lastEffectiveEndInRegion,
    headCut,
  ).finalResultUnverifiable) {
    return {kind: 'TRUNCATED_UNVERIFIED', ...meta};
  }
  const resolvedKind = finalKind ?? assessPlainText(outputText);
  const priorPayloadValid = Boolean(
    lastPayloadEmpty &&
    lastEnvelope &&
    lastPayloadEmpty.start < lastEnvelope.start &&
    !(tracebackAt >= 0 && lastPayloadEmpty.start < tracebackAt),
  );
  const hasBusinessPayload =
    resolvedKind === 'VERIFIED_BUSINESS_DATA' ||
    resolvedKind === 'VERIFIED_EMPTY_RESULT' ||
    (resolvedKind === 'EXPLICIT_SUCCESS' &&
      (Boolean(lastEnvelope?.carriesPayload) || priorPayloadValid));
  return {
    kind: resolvedKind,
    ...(isEmptyResult || resolvedKind === 'VERIFIED_EMPTY_RESULT' ? {isEmptyResult: true} : {}),
    ...(hasBusinessPayload ? {hasBusinessPayload: true} : {}),
    ...meta,
  };
}
