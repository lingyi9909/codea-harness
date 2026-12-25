/**
 * Shell / Python 查询脚本识别与脚本输出契约（R14-4 / R14-6 第二轮专项整改）。
 *
 * 职责边界（对应 L1～L3 分层）：
 * - L1（工具调用完成）由 query-evidence-policy.ts 根据 OpenCode part/事件状态判断；
 * - L2（查询脚本实际执行）由本模块的复合命令执行链分析（guaranteedExec）与进程退出结果判断；
 * - L3（取得可验证业务结果）由本模块的 assessScriptOutput 正向契约判断。
 *
 * 正向证据原则（禁止 exitCode===0 && output.length>0）：
 * 1. 只有明确成功信封、可验证业务数据负载或明确无数据结果，才可作为 L3 查询证据；
 *    启动/连接/进度日志、queryExecuted:false、无契约非空文本一律不采纳。
 * 2. 多条 JSON 按原始出现位置排序、按位置去重（绝不按文本内容去重），取最后一条脚本级契约；
 *    只读取顶层信封字段，绝不下钻 records/data 等业务明细，因此交易本身 FAILED/E02 不误判脚本失败。
 * 3. 长输出采用头 16KB + 尾 48KB 有界窗口，花括号栈单次线性扫描（O(n)，不会嵌套重复扫描卡顿）；
 *    截断且末尾无完整明确契约时判 QUERY_OUTPUT_TRUNCATED。
 * 4. 复合命令不实现完整 Shell 解释器：含 `||` 统一判分支不确定；`&&` 后段只有在整条上游条件链
 *    均为纯目录切换/环境变量赋值且必然执行时才确认执行，避免 `false && cd ... && python ...` 被误判。
 * 5. 命令 token 与 stdout 仅在内存短暂用于判定，绝不写入诊断字段。
 */
import {TOOL_IGNORE_REASON} from './query-evidence-diagnostics.ts';

/** 脚本输出契约分类（方案一要求的语义分层）。 */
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
};

/** 脚本分类器需要的最小策略视图（避免与工具策略模块循环引用）。 */
export type ShellScriptPolicy = {
  readonly scriptIdentifiers: readonly string[];
  readonly shellCommandPrefixes: readonly string[];
};

export type ShellClassification = {
  succeeded: boolean;
  isQuery: boolean;
  reason: string;
};

type CommandSegment = {
  text: string;
  tokens: string[];
  /** 当前段之后紧跟的顶层连接符（引号外）。 */
  opAfter?: '&&' | '||' | ';' | '|';
};

const SHELL_COMMAND_TYPE = TOOL_IGNORE_REASON;

/** Shell 普通目录/文件查看或环境探测命令（含 Windows PowerShell/CMD 别名）。 */
const READ_ONLY_SHELL_COMMAND = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'more', 'less', 'head', 'tail', 'find', 'tree',
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'sls', 'findstr',
  'echo', 'write-output', 'cd', 'chdir', 'whoami', 'env', 'printenv', 'which', 'where',
  'where.exe', 'stat', 'get-location', 'gl', 'clear', 'cls', 'set-location', 'pushd',
]);

/** 纯目录切换命令：在 `cd dir && python ...` 中作为常规包装段。 */
const DIRECTORY_NAV_COMMAND = new Set(['cd', 'chdir', 'set-location', 'pushd']);

const QUERY_SCRIPT_WORDS = new Set([
  'query', 'search', 'fetch', 'inspect', 'trace', 'lookup',
]);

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

function basenameKeepCase(pathValue: string): string {
  const normalized = pathValue.replace(/\\/g, '/');
  return normalized.split('/').filter(Boolean).pop() ?? '';
}

function basenameLower(pathValue: string): string {
  return basenameKeepCase(pathValue).toLowerCase();
}

function normalizeCommandWord(token: string): string {
  return basenameLower(token).replace(/\.exe$/, '');
}

/** 检查文本中是否含非零退出码提示（OpenCode bash 工具常在末尾追加 Exit code: N）。 */
export function outputHasNonZeroExit(outputText: string | undefined): boolean {
  if (!outputText) {
    return false;
  }
  return /(?:^|\n)\s*Exit code:\s*[1-9]\d*\s*$/m.test(outputText) ||
    /exited with (?:code|status)\s+[1-9]\d*/i.test(outputText);
}

function buildHeadTailWindow(text: string): {window: string; headCut: boolean} {
  if (text.length <= HEAD_WINDOW_CHARS + TAIL_WINDOW_CHARS) {
    return {window: text, headCut: false};
  }
  return {
    window: text.slice(0, HEAD_WINDOW_CHARS) + '\n' + text.slice(-TAIL_WINDOW_CHARS),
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
function envelopeVerdict(
  obj: Record<string, unknown>,
): 'SUCCESS' | 'FAILURE' | 'NOT_EXECUTED' | 'PROGRESS' | null {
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

type PositionedJson = {start: number; value: unknown};

/**
 * 从混合日志中按真实位置提取顶层 JSON 候选：
 * 1. 主策略：花括号/方括号栈单次线性扫描（O(n) 时间、O(n) 内存上限），记录顶层闭合区间起点与终点，
 *    嵌套的业务记录对象不作为独立候选；重复文本但不同位置的对象全部保留；
 * 2. 兜底策略：逐行解析纯 JSON 行，修复前置日志含未闭合花括号导致主扫描栈未归零的情况；
 * 3. 合并时按原始起始位置去重并升序排序，绝不按 JSON 文本内容全局去重。
 */
function extractRootJsonCandidates(text: string): {
  items: PositionedJson[];
  unclosedRootTail: boolean;
} {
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
      // 遇到类型不匹配的闭合符时弹栈恢复，避免异常花括号文本卡死后续解析。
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

  const byStart = new Map<number, PositionedJson>();
  for (const span of spans) {
    const raw = text.slice(span.start, span.end + 1);
    if (raw.length > MAX_JSON_PARSE_CHARS) {
      continue;
    }
    try {
      byStart.set(span.start, {start: span.start, value: JSON.parse(raw) as unknown});
    } catch {
      // 非合法 JSON 片段忽略。
    }
  }

  // 逐行兜底：仅处理未被已闭合顶层区间覆盖的纯 JSON 行，位置仍取原始偏移。
  let lineOffset = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 2 && trimmed.length <= MAX_JSON_PARSE_CHARS &&
      (trimmed.startsWith('{') && trimmed.endsWith('}') || trimmed.startsWith('[') && trimmed.endsWith(']')) &&
      byStart.size < MAX_ROOT_CANDIDATES * 2) {
      const start = lineOffset + (line.length - line.trimStart().length);
      // 若该行本身已是顶层起点则去重跳过；若位于某个已闭合根对象内部（嵌套业务记录行）也跳过；
      // 仅当主扫描因前置未闭合花括号等原因遗漏了该根对象时才补充解析，位置仍取原始行偏移。
      const insideClosedRoot = spans.some(span => span.start < start && start <= span.end);
      if (!byStart.has(start) && !insideClosedRoot) {
        try {
          byStart.set(start, {start, value: JSON.parse(trimmed) as unknown});
        } catch {
          // 非完整 JSON 行忽略。
        }
      }
    }
    lineOffset += line.length + 1;
  }

  const items = [...byStart.values()].sort((a, b) => a.start - b.start).slice(-MAX_ROOT_CANDIDATES);
  return {items, unclosedRootTail: stack.length > 0};
}

/** 对无信封但有业务负载字段的顶层 JSON 判定业务数据/明确无数据。 */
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

function assessPlainTextOutput(window: string): ScriptOutputKind {
  const nonEmptyLines = window.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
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
 * 评估脚本输出契约（L3 正向证据判定）。
 * 输入：outputText（内存中的工具输出文本）与可选截断标记；
 * 输出：ScriptOutputKind；只有 EXPLICIT_SUCCESS / VERIFIED_BUSINESS_DATA / VERIFIED_EMPTY_RESULT 可作为 L3 证据。
 */
export function assessScriptOutput(
  outputText: string | undefined,
  options: {truncated?: boolean} = {},
): ScriptOutputAssessment {
  if (!outputText || !outputText.trim()) {
    return {kind: 'NO_OUTPUT'};
  }
  const {window} = buildHeadTailWindow(outputText);
  const {items, unclosedRootTail} = extractRootJsonCandidates(window);

  // 1. 在脚本级信封与业务数据候选中，取「真实输出位置最靠后」的一条有效结果。
  let lastEnvelope: {start: number; verdict: NonNullable<ReturnType<typeof envelopeVerdict>>} | null = null;
  let lastBusiness: {start: number; kind: ScriptOutputKind} | null = null;

  for (const item of items) {
    if (Array.isArray(item.value)) {
      lastBusiness = {start: item.start,
        kind: item.value.length > 0 ? 'VERIFIED_BUSINESS_DATA' : 'VERIFIED_EMPTY_RESULT'};
      continue;
    }
    if (!isRecord(item.value)) {
      continue;
    }
    const verdict = envelopeVerdict(item.value);
    if (verdict) {
      lastEnvelope = {start: item.start, verdict};
    } else {
      const businessKind = classifyBusinessDataObject(item.value);
      if (businessKind) {
        lastBusiness = {start: item.start, kind: businessKind};
      }
    }
  }

  const lastTracebackIndex = window.lastIndexOf(TRACEBACK_MARKER);
  if (lastTracebackIndex >= 0) {
    // 仅当 Traceback 之后没有任何更晚的明确成功信封时判脚本失败（支持脚本内部重试恢复）。
    const successAfterTraceback = lastEnvelope?.verdict === 'SUCCESS' &&
      lastEnvelope.start > lastTracebackIndex;
    if (!successAfterTraceback) {
      return {kind: 'EXPLICIT_FAILURE'};
    }
  }

  const envelopeStart = lastEnvelope?.start ?? -1;
  const businessStart = lastBusiness?.start ?? -1;
  if (envelopeStart >= 0 && envelopeStart >= businessStart && lastEnvelope) {
    switch (lastEnvelope.verdict) {
      case 'FAILURE':
        return {kind: 'EXPLICIT_FAILURE'};
      case 'SUCCESS':
        return {kind: 'EXPLICIT_SUCCESS'};
      case 'NOT_EXECUTED':
        return {kind: 'QUERY_NOT_EXECUTED'};
      case 'PROGRESS':
        return {kind: 'PROGRESS_ONLY'};
    }
  }
  if (businessStart > envelopeStart && lastBusiness) {
    return {kind: lastBusiness.kind};
  }

  // 2. 没有任何可确认的契约或业务负载时：截断/未闭合 JSON 判截断不可核验；日志归 PROGRESS_ONLY。
  const hasTruncationEvidence = Boolean(options.truncated) || TRUNCATION_MARKER.test(window) ||
    unclosedRootTail;
  if (hasTruncationEvidence) {
    return {kind: 'TRUNCATED_UNVERIFIED'};
  }
  return {kind: assessPlainTextOutput(window)};
}

/**
 * 在引号外按顶层 Shell 分隔符切分命令，并保留每段之后的连接符语义。
 * 单个 `&` 不切分，以兼容 PowerShell 调用运算符 `& python ...` 与重定向 `2>&1`。
 */
function splitShellSegments(command: string): CommandSegment[] {
  const raw: Array<{text: string; opAfter?: CommandSegment['opAfter']}> = [];
  let current = '';
  let quote: string | undefined;
  const push = (opAfter?: CommandSegment['opAfter']) => {
    if (current.trim()) {
      raw.push({text: current.trim(), ...(opAfter ? {opAfter} : {})});
    }
    current = '';
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      // 成对保留开闭引号原字符，避免后续按 token 拆分时引号配对错位、带空格路径与后续参数粘连。
      current += ch;
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      push(';');
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        push('||');
        i++;
      } else {
        push('|');
      }
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      push('&&');
      i++;
      continue;
    }
    current += ch;
  }
  push();

  return raw.map(item => {
    const tokens: string[] = [];
    let token = '';
    let q: string | undefined;
    for (const ch of item.text) {
      if (q) {
        if (ch === q) {
          q = undefined;
        } else {
          token += ch;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (token) {
          tokens.push(token);
          token = '';
        }
        continue;
      }
      token += ch;
    }
    if (token) {
      tokens.push(token);
    }
    // PowerShell 调用运算符 & python ...：去掉首 token '&'。
    const normalized = tokens[0] === '&' ? tokens.slice(1) : tokens;
    return {text: item.text, tokens: normalized, ...(item.opAfter ? {opAfter: item.opAfter} : {})};
  }).filter(segment => segment.tokens.length > 0);
}

function isDirectoryOrEnvSegment(tokens: readonly string[]): boolean {
  if (!tokens.length) {
    return false;
  }
  const first = normalizeCommandWord(tokens[0]);
  if (DIRECTORY_NAV_COMMAND.has(first)) {
    return true;
  }
  // 纯环境变量赋值前缀（不含外部命令）不改变后续脚本入口。
  return tokens.every(token => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
}

/** 脚本名是否明确表达「查询/检索/取证」意图（支持 snake_case 与 camelCase，调用前不得先转小写）。 */
function hasQueryScriptName(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (!lower.endsWith('.py') || lower.startsWith('test_') || basename.includes('__')) {
    return false;
  }
  const stem = basename.slice(0, -3).replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const words = stem.toLowerCase().split(/[\s_.-]+/).filter(Boolean);
  return words.some(word => QUERY_SCRIPT_WORDS.has(word));
}

/** 脚本标识匹配：支持配置完整路径后缀、文件名或省略 .py 的名称。 */
function matchesScriptIdentifier(scriptPath: string, identifiers: readonly string[]): boolean {
  const normalizedPath = scriptPath.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '');
  const base = basenameLower(normalizedPath);
  const stem = base.endsWith('.py') ? base.slice(0, -3) : base;
  return identifiers.some(raw => {
    const id = raw.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '').trim();
    if (!id) {
      return false;
    }
    const idStem = id.endsWith('.py') ? id.slice(0, -3) : id;
    return normalizedPath === id || normalizedPath.endsWith('/' + id) ||
      base === id || stem === idStem;
  });
}

function isPythonExecutable(token: string): boolean {
  const base = normalizeCommandWord(token).replace(/\.exe$/, '');
  return /^python(?:3(?:\.\d+)?|w)?$/.test(base) || base === 'py';
}

/**
 * 从 Shell 命令 token 中定位 Python 业务脚本入口。
 * 跳过解释器只读参数（-u/-3/-B、-X/-W 带值参数）。
 */
function findPythonScriptArgument(tokens: readonly string[]): {
  kind: 'script' | 'module';
  value: string;
} | null {
  for (let i = 0; i < tokens.length; i++) {
    if (!isPythonExecutable(tokens[i])) {
      continue;
    }
    for (let j = i + 1; j < tokens.length; j++) {
      const arg = tokens[j];
      if (arg === '-m') {
        const moduleName = tokens[j + 1];
        return moduleName ? {kind: 'module', value: moduleName} : null;
      }
      if (arg === '-X' || arg === '-W') {
        j++;
        continue;
      }
      if (/^-[3uBEOIqsS]+$/.test(arg)) {
        continue;
      }
      if (arg.startsWith('-')) {
        continue;
      }
      if (/\.py$/i.test(arg)) {
        return {kind: 'script', value: arg};
      }
      return null;
    }
  }
  return null;
}

/** 判断单段命令是否命中已识别 Python 查询脚本（不含输出判定，供分支存在性检查复用）。 */
function isRecognizedScriptSegment(tokens: readonly string[], policy: ShellScriptPolicy): boolean {
  if (!tokens.length || tokens.includes('--help') || tokens.includes('-h')) {
    return false;
  }
  const scriptArg = findPythonScriptArgument(tokens);
  if (scriptArg) {
    const matched = scriptArg.kind === 'module'
      ? policy.scriptIdentifiers.some(id =>
        id.replace(/\\/g, '/').toLowerCase() === scriptArg.value.toLowerCase())
      : (matchesScriptIdentifier(scriptArg.value, policy.scriptIdentifiers) ||
        hasQueryScriptName(basenameKeepCase(scriptArg.value)));
    if (matched) {
      return true;
    }
  }
  const commandText = tokens.join(' ');
  return policy.shellCommandPrefixes.some(prefix => {
    const trimmed = prefix.trim();
    return Boolean(trimmed) && commandText.startsWith(trimmed);
  });
}

/** 将输出契约分类映射为工具采纳/忽略结论；只有正向三类 L3 结果返回 isQuery=true。 */
function mapOutputToClassification(
  output: ScriptOutputAssessment,
  toolNameSucceeds: boolean,
): ShellClassification {
  switch (output.kind) {
    case 'EXPLICIT_SUCCESS':
    case 'VERIFIED_BUSINESS_DATA':
    case 'VERIFIED_EMPTY_RESULT':
      return {succeeded: true, isQuery: true, reason: 'QUERY_RECOGNIZED'};
    case 'EXPLICIT_FAILURE':
      return {succeeded: false, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_EXECUTION_FAILED};
    case 'NO_OUTPUT':
      return {succeeded: toolNameSucceeds, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_NO_OUTPUT};
    case 'PROGRESS_ONLY':
    case 'QUERY_NOT_EXECUTED':
      return {succeeded: toolNameSucceeds, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_PROGRESS_ONLY};
    case 'TRUNCATED_UNVERIFIED':
      return {succeeded: toolNameSucceeds, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_OUTPUT_TRUNCATED};
    case 'UNVERIFIED_OUTPUT':
      return {succeeded: toolNameSucceeds, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_OUTPUT_UNVERIFIED};
  }
}

/** 对单段已确认会执行的命令段做查询分类（脚本、配置命令前缀统一走同一输出契约，不绕过校验）。 */
function classifySegment(
  tokens: readonly string[],
  policy: ShellScriptPolicy,
  output: ScriptOutputAssessment,
): ShellClassification {
  const firstToken = normalizeCommandWord(tokens[0] ?? '');
  if (READ_ONLY_SHELL_COMMAND.has(firstToken) && !DIRECTORY_NAV_COMMAND.has(firstToken)) {
    return {succeeded: true, isQuery: false, reason: SHELL_COMMAND_TYPE.DIRECTORY_OR_FILE_READ};
  }
  const scriptArg = findPythonScriptArgument(tokens);
  if (scriptArg) {
    if (tokens.includes('--help') || tokens.includes('-h')) {
      return {succeeded: true, isQuery: false, reason: SHELL_COMMAND_TYPE.SCRIPT_HELP_ONLY};
    }
    const matched = scriptArg.kind === 'module'
      ? policy.scriptIdentifiers.some(id =>
        id.replace(/\\/g, '/').toLowerCase() === scriptArg.value.toLowerCase())
      : (matchesScriptIdentifier(scriptArg.value, policy.scriptIdentifiers) ||
        hasQueryScriptName(basenameKeepCase(scriptArg.value)));
    if (matched) {
      return mapOutputToClassification(output, true);
    }
  }
  // 自定义命令前缀仅放宽「脚本是否属于查询脚本」的识别，绝不放宽执行分支与 L3 输出契约判断。
  if (isRecognizedScriptSegment(tokens, policy)) {
    return mapOutputToClassification(output, true);
  }
  return {succeeded: true, isQuery: false,
    reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED};
}

/** 输出未采纳原因优先级：具体脚本契约/执行原因优先于笼统未识别，便于现场直接定位。 */
const SPECIFIC_REASON_PRIORITY: Record<string, number> = {
  QUERY_SCRIPT_EXECUTION_FAILED: 100,
  QUERY_SCRIPT_NO_OUTPUT: 90,
  QUERY_SCRIPT_PROGRESS_ONLY: 85,
  QUERY_OUTPUT_TRUNCATED: 80,
  QUERY_SCRIPT_OUTPUT_UNVERIFIED: 70,
  SCRIPT_HELP_ONLY: 60,
  QUERY_SCRIPT_NOT_RECOGNIZED: 10,
  DIRECTORY_OR_FILE_READ: 1,
};

/**
 * 评估 Shell/bash/PowerShell 复合命令中的 Python 查询脚本（R14-6 完整条件链）。
 * 调用方已排除进程非零退出（TOOL_FAILED）；本函数判断命令链执行确定性与脚本 L3 输出契约。
 */
export function classifyShellQueryCommand(
  input: {command: string; outputText?: string; outputTruncated?: boolean},
  policy: ShellScriptPolicy,
): ShellClassification {
  const command = input.command.trim();
  if (!command) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED};
  }
  const output = assessScriptOutput(input.outputText, {truncated: input.outputTruncated});
  // 1. 明确的脚本失败契约优先（即使后面接了 || echo 或 ; echo 兜底也不能翻成成功）。
  if (output.kind === 'EXPLICIT_FAILURE') {
    return {succeeded: false, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_EXECUTION_FAILED};
  }

  const segments = splitShellSegments(command);
  // 2. 任何含 `||` 的命令：查询脚本可能被前段成功短路，或失败被兜底命令掩盖 -> 分支不确定。
  if (segments.some(segment => segment.opAfter === '||')) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }

  // 3. 沿完整命令链递推每段是否「必然被执行」（guaranteedExec）：
  //    - 首段总是执行；
  //    - 以 `;` 或 `|` 连接的下一段总是执行（不受前段退出码约束）；
  //    - 以 `&&` 连接的下一段，只有「前段本身必然执行」且「前段是纯目录切换/环境赋值」时才保证执行。
  //    因此 false && cd scripts && python q.py 中的 cd 与 python 均 guaranteedExec=false。
  const guaranteedExec: boolean[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (i === 0) {
      guaranteedExec.push(true);
      continue;
    }
    const prev = segments[i - 1];
    if (prev.opAfter === '&&') {
      guaranteedExec.push(guaranteedExec[i - 1] && isDirectoryOrEnvSegment(prev.tokens));
    } else if (prev.opAfter === '||') {
      guaranteedExec.push(false);
    } else {
      guaranteedExec.push(true);
    }
  }

  let conditionalQuerySegmentFound = false;
  for (let i = 0; i < segments.length; i++) {
    if (!guaranteedExec[i] && !isDirectoryOrEnvSegment(segments[i].tokens) &&
      isRecognizedScriptSegment(segments[i].tokens, policy)) {
      conditionalQuerySegmentFound = true;
      break;
    }
  }

  // 4. 优先评估必然执行的命令段（管道下游的 head/Select-Object 只作过滤器，不算业务查询）。
  const guaranteedNonWrapper = segments
    .map((segment, index) => ({segment, index}))
    .filter(item => guaranteedExec[item.index] &&
      !(isDirectoryOrEnvSegment(item.segment.tokens) && !item.segment.tokens.some(isPythonExecutable)) &&
      !(item.index > 0 && segments[item.index - 1].opAfter === '|' &&
        READ_ONLY_SHELL_COMMAND.has(normalizeCommandWord(item.segment.tokens[0] ?? ''))));

  const results = guaranteedNonWrapper.map(item =>
    classifySegment(item.segment.tokens, policy, output));
  for (const result of results) {
    if (result.isQuery) {
      return result;
    }
  }

  // 5. 未确认任何必然执行的查询成功：若存在因条件链而未保证执行的查询脚本，明确报分支不确定。
  if (conditionalQuerySegmentFound) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }
  if (!results.length) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.DIRECTORY_OR_FILE_READ};
  }
  return results.reduce((best, current) =>
    (SPECIFIC_REASON_PRIORITY[current.reason] ?? 0) >
    (SPECIFIC_REASON_PRIORITY[best.reason] ?? 0) ? current : best);
}
