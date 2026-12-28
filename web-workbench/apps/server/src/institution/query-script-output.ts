/**
 * 脚本输出契约解析：把工具 stdout 判定为明确成功、业务数据、明确失败或证据不足。
 *
 * 只按独占整行的独立 JSON 采纳执行契约或业务结果；日志内嵌的 `[1]`、`[]` 等语法片段
 * 仅保留来源标记，绝不更新有效结果边界或覆盖明确失败。截断判断只看最后一个有效结果。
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

export type ScriptOutputAssessment = {
  kind: ScriptOutputKind;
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

type EffectiveResult = {start: number; end: number; verdict?: Verdict; businessKind?: ScriptOutputKind};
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

function envelopeVerdict(obj: Record<string, unknown>): Verdict | null {
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  const hasPayload = BUSINESS_KEYS.some(key => obj[key] !== undefined && obj[key] !== null);
  if (obj.success === false || obj.ok === false || FAIL_STATUS.has(status) ||
    (typeof obj.error === 'string' && obj.error.trim() !== '' && !hasPayload)) return 'FAILURE';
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

function businessObjectKind(obj: Record<string, unknown>): ScriptOutputKind | null {
  const arr = businessArray(obj);
  if (arr) return arr.length ? 'VERIFIED_BUSINESS_DATA' : 'VERIFIED_EMPTY_RESULT';
  if ((obj.recordCount === 0 || obj.total === 0) && obj.queryExecuted !== false) {
    return 'VERIFIED_EMPTY_RESULT';
  }
  return null;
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
  options: {truncated?: boolean} = {},
): ScriptOutputAssessment {
  if (!outputText || !outputText.trim()) return {kind: 'NO_OUTPUT'};
  const {regions, headCut} = buildRegions(outputText);
  const lastRegion = regions[regions.length - 1];
  const effective: EffectiveResult[] = [];
  let hasExplicitFailure = false;
  let lastFailureStart = -1;

  for (const item of extractJsonCandidates(outputText)) {
    if (isRecord(item.value)) {
      const verdict = envelopeVerdict(item.value);
      if (verdict === 'FAILURE') {
        hasExplicitFailure = true;
        lastFailureStart = item.start;
      }
      if (item.standalone) {
        if (verdict) effective.push({start: item.start, end: item.end, verdict});
        else {
          const kind = businessObjectKind(item.value);
          if (kind) effective.push({start: item.start, end: item.end, businessKind: kind});
        }
      }
    } else if (Array.isArray(item.value) && item.standalone) {
      const wholeOutput = outputText.slice(item.start, item.end + 1).trim() === outputText.trim();
      const kind = businessArrayKind(item.value, wholeOutput);
      if (kind) effective.push({start: item.start, end: item.end, businessKind: kind});
    }
  }

  const lastEnvelope = [...effective].reverse().find(item => item.verdict !== undefined);
  const lastBusiness = [...effective].reverse().find(item => item.businessKind !== undefined);
  const lastPositiveStart = Math.max(
    lastEnvelope?.verdict === 'SUCCESS' ? lastEnvelope.start : -1,
    lastBusiness?.start ?? -1,
  );
  const lastEffectiveEnd = effective.reduce((max, item) => Math.max(max, item.end), -1);
  const lastEffectiveEndInRegion = lastEffectiveEnd >= lastRegion.offset
    ? lastEffectiveEnd - lastRegion.offset : -1;
  const meta = {hasExplicitFailure, lastFailureStart, lastPositiveStart};

  const tracebackAt = outputText.lastIndexOf(TRACEBACK);
  if (tracebackAt >= 0 && !(lastEnvelope?.verdict === 'SUCCESS' && lastEnvelope.start > tracebackAt)) {
    return {kind: 'EXPLICIT_FAILURE', ...meta};
  }

  let finalKind: ScriptOutputKind | null = null;
  if ((lastEnvelope?.start ?? -1) >= (lastBusiness?.start ?? -1) && lastEnvelope?.verdict) {
    finalKind = {
      FAILURE: 'EXPLICIT_FAILURE', SUCCESS: 'EXPLICIT_SUCCESS',
      NOT_EXECUTED: 'QUERY_NOT_EXECUTED', PROGRESS: 'PROGRESS_ONLY',
    }[lastEnvelope.verdict] as ScriptOutputKind;
  } else if (lastBusiness && (lastBusiness.start ?? -1) > (lastEnvelope?.start ?? -1)) {
    finalKind = lastBusiness.businessKind ?? null;
  }
  if (finalKind === 'EXPLICIT_FAILURE') return {kind: finalKind, ...meta};
  if (assessOutputTruncation(outputText, options, lastRegion, lastEffectiveEndInRegion, headCut)
    .finalResultUnverifiable) {
    return {kind: 'TRUNCATED_UNVERIFIED', ...meta};
  }
  return {kind: finalKind ?? assessPlainText(outputText), ...meta};
}
