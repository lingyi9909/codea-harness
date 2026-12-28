/**
 * 脚本 stdout 结构化输出解析与 L3 业务结果契约（R14-4.1 / R14-4.2 第五轮专项整改）。
 *
 * 与复合命令归属判断（query-script-evidence.ts）职责分离：
 * - 本模块只回答「这一段脚本输出里，最后可核验的执行契约/业务结果是什么」；
 * - 绝不关心命令由哪些段组成，也不读取文件或 SQLite。
 *
 * 核心原则（对应任务书 R14-4.1 / R14-4.2）：
 * 1. 区分「语法完整的 JSON 候选（JsonCandidate）」与「具备执行契约或业务结果语义的有效结果
 *    （EffectiveResult）」：只有独占整行/完整输出的 STANDALONE_JSON 且命中脚本信封或业务负载，
 *    才构成有效结果；日志内嵌片段、普通步骤 JSON 等不得更新有效结果边界。
 * 2. 空数组需要完整输出边界：独立 `[]` 仅在它本身就是完整输出且未截断时才表示明确无数据；
 *    `INFO parameters: []` 之类只是日志参数。
 * 3. 截断优先于历史成功：截断判断只看最后一个有效结果是否完整可核验，以及最后一次截断标记
 *    之后是否存在可独立核验的有效最终结果；绝不因历史成功短路；已确认的明确失败诊断优先保留。
 * 4. 头尾有界窗口按独立区域解析，不在头部与尾部之间拼接字符串，避免凭空造出不存在的完整 JSON；
 *    单次线性栈扫描保证 O(n) 有界耗时。
 */
/** 脚本输出契约分类（L3 正向证据语义分层）。 */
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
  /** 是否出现明确失败契约（供复合命令输出归属层区分重试与跨脚本覆盖，不重复解析输出）。 */
  hasExplicitFailure?: boolean;
  /** 最后一个明确失败契约的原始位置；无则 -1。 */
  lastFailureStart?: number;
  /** 最后一个正向成功/业务契约的原始位置；无则 -1。 */
  lastPositiveStart?: number;
};

/** JSON 候选的来源语义：区分完整结构化输出与日志行内嵌片段。 */
export type JsonCandidateSource = 'STANDALONE_JSON' | 'EMBEDDED_FRAGMENT';

export type JsonCandidate = {
  start: number;
  end: number;
  value: unknown;
  standalone: boolean;
  source: JsonCandidateSource;
};

/** 有效结果：语法完整且具备脚本执行契约或业务结果语义的 JSON 候选（非普通日志/步骤对象）。 */
type EffectiveResult = {
  start: number;
  end: number;
  verdict?: EnvelopeVerdict;
  businessKind?: ScriptOutputKind;
};

type OutputRegion = {text: string; offset: number};
type EnvelopeVerdict = 'SUCCESS' | 'FAILURE' | 'NOT_EXECUTED' | 'PROGRESS';

const SCRIPT_FAIL_STATUS = new Set(['failed', 'failure', 'error']);
const SCRIPT_OK_STATUS = new Set(['success', 'succeeded', 'ok', 'completed']);
const SCRIPT_PROGRESS_STATUS = new Set([
  'running', 'pending', 'initializing', 'in_progress', 'processing', 'started', 'queued', 'progress',
]);

/** 业务数据负载字段名；信封判定与业务数据识别共用，保持语义一致。 */
const BUSINESS_PAYLOAD_KEYS = ['records', 'rows', 'items', 'list', 'data', 'result', 'messages', 'packets'];

/** 有界解析窗口：头 16KB 保留早期契约，尾 48KB 保证最终执行结果不被前置日志挤掉。 */
const HEAD_WINDOW_CHARS = 16 * 1024;
const TAIL_WINDOW_CHARS = 48 * 1024;
const MAX_JSON_PARSE_CHARS = 128 * 1024;
const MAX_ROOT_CANDIDATES = 128;

const TRACEBACK_MARKER = 'Traceback (most recent call last)';
const TRUNCATION_MARKER =
  /output\s+(?:was\s+)?truncated|truncated\s+output|\.\.\.\s*\(\s*truncated\s*\)|\[truncated\]|输出已截断|内容已截断/i;

/** 纯文本输出中的正向查询结果计数或明确无数据表述（非黑名单，需正向命中结果语义）。 */
const TEXT_COUNT_RESULT = /共(?:查询到|查到|找到|检索到)\s*(\d+)\s*条|(?:查询到|查到|找到)\s*(\d+)\s*条/;
const TEXT_EMPTY_RESULT = /未查询到(?:匹配)?(?:报文|数据|记录)|未查到(?:匹配)?(?:报文|数据|记录)|无匹配(?:数据|报文|记录)/;
/** 运行过程日志行特征：用于把仅含过程信息的输出精确归类为 PROGRESS_ONLY。 */
const LOG_LINE_PREFIX =
  /^(?:\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+)?(?:INFO|DEBUG|TRACE|WARN|WARNING)\b/i;
const PROGRESS_PHRASE =
  /^(?:starting|connecting|connected|initializing|loading|preparing|start|begin)\b/i;
const PROGRESS_CN_PREFIX = /^(?:正在|初始化|连接中|连接成功|加载中|准备中|开始执行)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 检查文本中是否含非零退出码提示（OpenCode bash 工具常在末尾追加 Exit code: N）。 */
export function outputHasNonZeroExit(outputText: string | undefined): boolean {
  if (!outputText) {
    return false;
  }
  return /(?:^|\n)\s*Exit code:\s*[1-9]\d*\s*$/m.test(outputText) ||
    /exited with (?:code|status)\s+[1-9]\d*/i.test(outputText);
}

/**
 * 头尾有界窗口按两个独立区域返回，绝不拼接中间被省略的片段。
 * 这样头尾读取边界恰好落在 JSON 内部时，不会拼出不存在的完整对象。
 */
function buildOutputRegions(text: string): {regions: OutputRegion[]; headCut: boolean} {
  if (text.length <= HEAD_WINDOW_CHARS + TAIL_WINDOW_CHARS) {
    return {regions: [{text, offset: 0}], headCut: false};
  }
  return {
    regions: [
      {text: text.slice(0, HEAD_WINDOW_CHARS), offset: 0},
      {text: text.slice(-TAIL_WINDOW_CHARS), offset: text.length - TAIL_WINDOW_CHARS},
    ],
    headCut: true,
  };
}

function hasBusinessPayload(obj: Record<string, unknown>): boolean {
  return BUSINESS_PAYLOAD_KEYS.some(key => obj[key] !== undefined && obj[key] !== null);
}

function findBusinessArray(obj: Record<string, unknown>): unknown[] | undefined {
  for (const key of BUSINESS_PAYLOAD_KEYS) {
    if (Array.isArray(obj[key])) {
      return obj[key] as unknown[];
    }
  }
  return undefined;
}

/**
 * 脚本级信封判定（只看顶层字段，不下钻业务明细）：
 * 优先级：明确失败 > 显式未执行查询/过程状态 > 明确成功。
 * 这样 {"success":true,"queryExecuted":false} 或 {"success":true,"status":"initializing"} 不会误判成功。
 */
function envelopeVerdict(obj: Record<string, unknown>): EnvelopeVerdict | null {
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  if (obj.success === false || obj.ok === false || SCRIPT_FAIL_STATUS.has(status) ||
    (typeof obj.error === 'string' && obj.error.trim() !== '' && !hasBusinessPayload(obj))) {
    return 'FAILURE';
  }
  if (obj.queryExecuted === false || obj.skipped === true || obj.querySkipped === true) {
    return 'NOT_EXECUTED';
  }
  if (SCRIPT_PROGRESS_STATUS.has(status) && !findBusinessArray(obj)?.length) {
    return 'PROGRESS';
  }
  if (obj.success === true || obj.ok === true || SCRIPT_OK_STATUS.has(status)) {
    return 'SUCCESS';
  }
  return null;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineIndexAt(starts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/**
 * 判定 JSON 候选是否为「完整独立的结构化输出」，还是普通日志行中嵌入的片段。
 * 通用边界规则（不针对任何具体日志文本做黑名单）：JSON 前后在同一行内还存在其他非空白字符，
 * 就说明它只是日志/提示文本的一部分，不能代表脚本整体输出契约。
 */
function candidateSource(
  regionText: string,
  lineStarts: readonly number[],
  start: number,
  end: number,
): {standalone: boolean; source: JsonCandidateSource} {
  const lineIdx = lineIndexAt(lineStarts, start);
  const lineStart = lineStarts[lineIdx];
  const lineEnd = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1] - 1 : regionText.length;
  const before = regionText.slice(lineStart, start).trim();
  const after = regionText.slice(end + 1, lineEnd).trim();
  const standalone = before === '' && after === '';
  return {standalone, source: standalone ? 'STANDALONE_JSON' : 'EMBEDDED_FRAGMENT'};
}

/**
 * 从单个区域内按真实位置提取顶层 JSON 候选并标注来源：
 * 1. 花括号/方括号栈单次线性扫描（O(n) 时间、O(n) 内存上限），只记录顶层闭合区间起点与终点，
 *    嵌套的业务明细对象不作为独立候选；相同文本不同位置的对象全部保留；
 * 2. 兜底策略：逐行解析未被已闭合顶层区间覆盖的纯 JSON 行，修复前置日志含未闭合括号的情况；
 * 3. 按原始起始位置去重并升序排序，绝不按 JSON 文本内容全局去重。
 */
export function extractJsonCandidates(text: string): JsonCandidate[] {
  return buildOutputRegions(text).regions.flatMap(extractRegionCandidates)
    .sort((a, b) => a.start - b.start);
}

function extractRegionCandidates(region: OutputRegion): JsonCandidate[] {
  const {text, offset} = region;
  const stack: Array<{open: '{' | '['; pos: number}> = [];
  const spans: Array<{start: number; end: number}> = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (stack.length === 0) {
      if (ch === '{' || ch === '[') {
        stack.push({open: ch, pos: i});
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push({open: ch, pos: i});
      continue;
    }
    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      // 遇到类型不匹配的闭合符时弹栈恢复，避免异常括号文本卡死后续解析。
      if (stack[stack.length - 1].open === expected) {
        const closed = stack.pop()!;
        if (stack.length === 0) {
          spans.push({start: closed.pos, end: i});
        }
      } else {
        stack.pop();
      }
    }
  }

  const lineStarts = buildLineStarts(text);
  const byStart = new Map<number, JsonCandidate>();
  for (const span of spans) {
    const raw = text.slice(span.start, span.end + 1);
    if (raw.length > MAX_JSON_PARSE_CHARS) {
      continue;
    }
    try {
      const provenance = candidateSource(text, lineStarts, span.start, span.end);
      byStart.set(span.start, {
        start: offset + span.start,
        end: offset + span.end,
        value: JSON.parse(raw) as unknown,
        ...provenance,
      });
    } catch {
      // 非合法 JSON 片段忽略。
    }
  }

  let lineOffset = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 2 && trimmed.length <= MAX_JSON_PARSE_CHARS &&
      (trimmed.startsWith('{') && trimmed.endsWith('}') || trimmed.startsWith('[') && trimmed.endsWith(']')) &&
      byStart.size < MAX_ROOT_CANDIDATES * 2) {
      const start = lineOffset + (line.length - line.trimStart().length);
      const end = start + trimmed.length - 1;
      // 若该行已是顶层起点或落在某个已闭合根对象内部（嵌套业务明细行）则跳过；
      // 仅当主扫描因前置未闭合括号等原因遗漏该根对象时补充解析，位置仍取原始偏移。
      const insideClosedRoot = spans.some(span => span.start < start && start <= span.end);
      if (!byStart.has(start) && !insideClosedRoot) {
        try {
          byStart.set(start, {
            start: offset + start,
            end: offset + end,
            value: JSON.parse(trimmed) as unknown,
            standalone: true,
            source: 'STANDALONE_JSON',
          });
        } catch {
          // 非完整 JSON 行忽略。
        }
      }
    }
    lineOffset += line.length + 1;
  }

  return [...byStart.values()].sort((a, b) => a.start - b.start).slice(-MAX_ROOT_CANDIDATES);
}

/**
 * 检查最后一条完整候选之后是否仍存在未闭合的 `{`/`[`（疑似新的、未完整读取的执行契约）。
 * 只做线性括号栈判断，不解析 JSON，也不回溯修改历史契约。
 */
function hasUnmatchedOpenBracket(text: string, from: number): boolean {
  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escaped = false;
  for (let i = Math.max(0, from); i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
      continue;
    }
    if (ch === '}' || ch === ']') {
      // 窗口起点落在对象内部时可能出现孤立闭合符，直接忽略，避免把尾部误判为截断。
      if (stack.length > 0) {
        stack.pop();
      }
    }
  }
  return stack.length > 0;
}

/** 对独立 JSON 数组做业务语义校验：仅有效业务记录数组，或作为完整输出的空数组可采纳。 */
function classifyBusinessArray(value: unknown[], wholeOutput: boolean): ScriptOutputKind | null {
  if (value.length === 0) {
    // 空数组结合完整输出边界判断：仅当整个输出本身就是 `[]` 且未截断时才表示明确无数据，
    // 避免把 `INFO parameters: []`、`INFO retry [2]` 这类日志内容当成查询结果。
    return wholeOutput ? 'VERIFIED_EMPTY_RESULT' : null;
  }
  return value.every(item => isRecord(item) && Object.keys(item).length > 0)
    ? 'VERIFIED_BUSINESS_DATA' : null;
}

/** 对无信封但有业务负载字段的独立顶层 JSON 判定业务数据/明确无数据。 */
function classifyBusinessDataObject(obj: Record<string, unknown>): ScriptOutputKind | null {
  const businessArray = findBusinessArray(obj);
  if (businessArray) {
    return businessArray.length > 0 ? 'VERIFIED_BUSINESS_DATA' : 'VERIFIED_EMPTY_RESULT';
  }
  if ((obj.recordCount === 0 || obj.total === 0) && obj.queryExecuted !== false) {
    return 'VERIFIED_EMPTY_RESULT';
  }
  return null;
}

/** 结果语义词汇：仅用于回显等外部文本的风险兜底，业务结果本身统一复用 L3 契约判定。 */
const RESULT_SEMANTIC_WORDS =
  /查询|检索|匹配|成功|失败|记录|数据|结果|报文|条|\b(?:success|failure|failed|result|record|data|count|found)\b/i;

function assessPlainTextOutput(text: string): ScriptOutputKind {
  const nonEmptyLines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // 1. 正向结果语义：明确的查询计数或明确的「未查询到/无匹配」结论（排除纯日志前缀行）。
  const nonLogLines = nonEmptyLines.filter(line => !LOG_LINE_PREFIX.test(line));
  for (const line of nonLogLines) {
    const countMatch = TEXT_COUNT_RESULT.exec(line);
    if (countMatch) {
      const count = Number(countMatch[1] ?? countMatch[2] ?? '0');
      return count === 0 ? 'VERIFIED_EMPTY_RESULT' : 'VERIFIED_BUSINESS_DATA';
    }
    if (TEXT_EMPTY_RESULT.test(line)) {
      return 'VERIFIED_EMPTY_RESULT';
    }
  }
  // 2. 全部非空行均为运行日志/进度信息 -> PROGRESS_ONLY（精确区分启动/连接日志）。
  if (nonEmptyLines.length > 0 && nonEmptyLines.every(line =>
    LOG_LINE_PREFIX.test(line) || PROGRESS_PHRASE.test(line) || PROGRESS_CN_PREFIX.test(line))) {
    return 'PROGRESS_ONLY';
  }
  // 3. 其余非空输出没有正向业务结果特征，一律不可核验。
  return 'UNVERIFIED_OUTPUT';
}

/**
 * 判断任意文本是否命中正向 L3 契约（复用评估器，避免业务结果正则在多处重复实现）。
 * 供复合命令的 echo / Write-Output 输出安全性判断使用。
 */
export function hasPositiveResultContract(text: string): boolean {
  const kind = assessScriptOutput(text).kind;
  return kind === 'EXPLICIT_SUCCESS' ||
    kind === 'VERIFIED_BUSINESS_DATA' ||
    kind === 'VERIFIED_EMPTY_RESULT';
}

/**
 * 判断回显命令参数是否只可能是无业务语义的普通提示（如 `echo done`）。
 * 先复用 L3 正向契约判定排除 JSON、中文计数与明确无数据结果，再用通用结果语义词汇兜底
 * 自然语言结果描述（如「查询成功」）与结构化符号；不针对具体测试字符串设特判。
 */
export function isNeutralEchoText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /[{}\[\]]/.test(trimmed) || hasPositiveResultContract(trimmed)) {
    return false;
  }
  return !RESULT_SEMANTIC_WORDS.test(trimmed);
}

export type TruncationAssessment = {
  /** OpenCode 元数据显式声明输出被截断。 */
  declaredTruncated: boolean;
  /** 输出文本中出现截断标记。 */
  markerTruncated: boolean;
  /** 仅因内部头尾有界读取而省略了中间文本（本身不代表外部截断）。 */
  internalBoundedRead: boolean;
  /** 末尾存在未闭合的新契约，或截断之后仍可能存在未被读取的最终结果。 */
  finalResultUnverifiable: boolean;
};

/** 查找最后一次出现的截断标记位置；多次截断时以最后一次为准。 */
function findLastTruncationMarker(text: string): number {
  const regex = new RegExp(TRUNCATION_MARKER.source, 'gi');
  let last = -1;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    last = match.index;
    if (match[0].length === 0) {
      regex.lastIndex++;
    }
  }
  return last;
}

/**
 * 独立判断输出截断风险（R14-4.2）：
 * 业务原则是「只看最后一个有效业务结果/执行契约是否完整可核验」，绝不因为历史上曾解析出成功契约
 * 或语法完整的普通日志 JSON 而放过截断。
 * - OpenCode 显式截断：截断后可能还有更晚的失败/重试结果，历史成功不可回退采纳；
 * - 最后一次截断标记之后必须存在可独立核验的有效最终结果，否则最终结果不可核验；
 * - 末尾未闭合括号：新的执行契约未读取完整；
 * - 内部头尾有界读取保留完整尾部契约：不视为截断风险。
 */
export function assessOutputTruncation(
  outputText: string,
  options: {truncated?: boolean},
  lastRegion: OutputRegion,
  lastEffectiveEndInRegion: number,
  internalBoundedRead: boolean,
): TruncationAssessment {
  const declaredTruncated = Boolean(options.truncated);
  const lastMarkerIndex = findLastTruncationMarker(outputText);
  const markerTruncated = lastMarkerIndex >= 0;
  const trailingIncomplete = hasUnmatchedOpenBracket(lastRegion.text, lastEffectiveEndInRegion + 1);
  const trailingActivity = lastRegion.text.slice(lastEffectiveEndInRegion + 1).trim().length > 0;
  // 最后一次截断标记出现在最后有效结果之后，或最后有效结果后仍有新日志且输出发生过截断，
  // 均说明最终结果不可核验；普通日志 JSON 不更新 lastEffectiveEndInRegion。
  const markerAfterFinal = markerTruncated &&
    (lastMarkerIndex > lastRegion.offset + lastEffectiveEndInRegion || trailingActivity);
  return {
    declaredTruncated,
    markerTruncated,
    internalBoundedRead,
    finalResultUnverifiable: declaredTruncated || trailingIncomplete || markerAfterFinal,
  };
}

/**
 * 评估脚本输出契约（L3 正向证据判定）。
 * 输入：outputText（内存中的工具输出文本）与可选 OpenCode 显式截断标记；
 * 输出：ScriptOutputKind；只有 EXPLICIT_SUCCESS / VERIFIED_BUSINESS_DATA / VERIFIED_EMPTY_RESULT 可作为 L3 证据。
 */
export function assessScriptOutput(
  outputText: string | undefined,
  options: {truncated?: boolean} = {},
): ScriptOutputAssessment {
  if (!outputText || !outputText.trim()) {
    return {kind: 'NO_OUTPUT'};
  }
  const {regions, headCut} = buildOutputRegions(outputText);
  const regionCandidates = regions.map(extractRegionCandidates);
  const syntaxCandidates = regionCandidates.flat()
    .sort((a, b) => a.start - b.start).slice(-MAX_ROOT_CANDIDATES);
  const lastRegion = regions[regions.length - 1];
  const effectiveResults: EffectiveResult[] = [];
  let hasExplicitFailure = false;
  let lastFailureStart = -1;

  for (const item of syntaxCandidates) {
    if (isRecord(item.value)) {
      const verdict = envelopeVerdict(item.value);
      if (verdict === 'FAILURE') {
        // 明确失败契约（含日志内嵌失败信封）始终保留用于诊断，但绝不用于放行成功。
        hasExplicitFailure = true;
        lastFailureStart = item.start;
      }
      if (item.standalone) {
        if (verdict) {
          // 只有独占整行/完整输出的信封才算脚本级契约，防止把日志里的任意 JSON 片段当结果。
          effectiveResults.push({start: item.start, end: item.end, verdict});
        } else {
          const businessKind = classifyBusinessDataObject(item.value);
          if (businessKind) {
            effectiveResults.push({start: item.start, end: item.end, businessKind});
          }
        }
      }
      continue;
    }
    if (Array.isArray(item.value) && item.standalone) {
      const wholeOutput = outputText.slice(item.start, item.end + 1).trim() === outputText.trim();
      const businessKind = classifyBusinessArray(item.value, wholeOutput);
      if (businessKind) {
        effectiveResults.push({start: item.start, end: item.end, businessKind});
      }
    }
  }

  const lastEnvelope = [...effectiveResults].reverse().find(item => item.verdict !== undefined);
  const lastBusiness = [...effectiveResults].reverse().find(item => item.businessKind !== undefined);
  const envelopeStart = lastEnvelope?.start ?? -1;
  const businessStart = lastBusiness?.start ?? -1;
  const lastPositiveStart = Math.max(
    lastEnvelope?.verdict === 'SUCCESS' ? lastEnvelope.start : -1,
    businessStart,
  );
  // 截断判定只依据最后一个有效执行契约/业务结果的结束位置；普通日志 JSON 与步骤对象不参与。
  const lastEffectiveEnd = effectiveResults.reduce((max, item) => Math.max(max, item.end), -1);
  const lastEffectiveEndInRegion = lastEffectiveEnd >= lastRegion.offset
    ? lastEffectiveEnd - lastRegion.offset : -1;
  const meta = {hasExplicitFailure, lastFailureStart, lastPositiveStart};

  const lastTracebackIndex = outputText.lastIndexOf(TRACEBACK_MARKER);
  if (lastTracebackIndex >= 0) {
    // 仅当 Traceback 之后没有任何更晚的明确成功信封时判脚本失败（支持脚本内部重试恢复）。
    const successAfterTraceback = lastEnvelope?.verdict === 'SUCCESS' &&
      lastEnvelope.start > lastTracebackIndex;
    if (!successAfterTraceback) {
      return {kind: 'EXPLICIT_FAILURE', ...meta};
    }
  }

  let finalKind: ScriptOutputKind | null = null;
  if (envelopeStart >= 0 && envelopeStart >= businessStart && lastEnvelope?.verdict) {
    switch (lastEnvelope.verdict) {
      case 'FAILURE':
        finalKind = 'EXPLICIT_FAILURE';
        break;
      case 'SUCCESS':
        finalKind = 'EXPLICIT_SUCCESS';
        break;
      case 'NOT_EXECUTED':
        finalKind = 'QUERY_NOT_EXECUTED';
        break;
      case 'PROGRESS':
        finalKind = 'PROGRESS_ONLY';
        break;
    }
  } else if (businessStart > envelopeStart && lastBusiness?.businessKind) {
    finalKind = lastBusiness.businessKind;
  }

  // 明确失败诊断优先保留；其余情况先看截断是否使最终结果不可核验，再采纳最终契约。
  if (finalKind === 'EXPLICIT_FAILURE') {
    return {kind: finalKind, ...meta};
  }
  const truncation = assessOutputTruncation(
    outputText, options, lastRegion, lastEffectiveEndInRegion, headCut);
  if (truncation.finalResultUnverifiable) {
    return {kind: 'TRUNCATED_UNVERIFIED', ...meta};
  }
  if (finalKind) {
    return {kind: finalKind, ...meta};
  }
  return {kind: assessPlainTextOutput(outputText), ...meta};
}
