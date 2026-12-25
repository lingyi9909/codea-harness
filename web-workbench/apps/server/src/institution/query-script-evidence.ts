/**
 * Shell / Python 查询脚本识别与脚本输出契约（R14-1 / R14-4 / R14-6 / R14-8 拆分）。
 *
 * 职责边界：
 * - 只处理「Shell 命令文本是否调用已识别的 Python 查询脚本」与「脚本 stdout 是否报告脚本自身执行失败」；
 * - 工具状态、MCP 与 DBHub 分类在 query-evidence-policy.ts，证据去重聚合在 query-evidence-accumulator.ts。
 *
 * 关键安全设计：
 * 1. 脚本输出契约优先：优先读取 stdout 中明确的顶层 JSON 信封（success/ok/status 等），
 *    支持日志前缀混合输出（如 `INFO start\n{"success":false}`），以最后一条明确契约为准。
 * 2. 只检查顶层信封字段，绝不扫描 records/data/items 等业务明细数组里的失败关键词，
 *    因此「查询到交易失败记录（如 E02、交易失败、status=failed 明细）」不会被误判为脚本失败。
 * 3. 不能仅凭退出码 0 + 脚本名认定查询成功：空输出（无显式成功契约）判 QUERY_SCRIPT_OUTPUT_UNVERIFIED。
 * 4. 复合命令只按简单确定的分隔符语义判断（不实现 Shell 解释器）：
 *    - 出现 `||` 时查询分支可能因短路而未执行、或兜底分支掩盖失败，统一判分支不确定；
 *    - `A && B` 中 B 只有在 A 是纯目录切换/环境变量赋值时才确认可执行，否则不凭文本认定 B 已执行。
 * 5. 命令 token 与脚本 stdout 仅在内存短暂用于判定，绝不写入任何诊断字段。
 */
import {TOOL_IGNORE_REASON} from './query-evidence-diagnostics.ts';

/** 脚本输出契约判定结果。 */
export type ScriptOutputKind =
  | 'EXPLICIT_SUCCESS'
  | 'EXPLICIT_FAILURE'
  | 'OUTPUT_PRESENT'
  | 'NO_OUTPUT';

export type ScriptOutputAssessment = {
  kind: ScriptOutputKind;
};

/** 脚本分类器需要的最小策略视图（结构化子集，避免与工具策略模块形成循环引用）。 */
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

/** 纯目录切换命令：在 `cd dir && python ...` 中可安全确认后续命令紧随执行。 */
const DIRECTORY_NAV_COMMAND = new Set(['cd', 'chdir', 'set-location', 'pushd']);

const QUERY_SCRIPT_WORDS = new Set([
  'query', 'search', 'fetch', 'inspect', 'trace', 'lookup',
]);

const SCRIPT_FAIL_STATUS = new Set(['failed', 'failure', 'error']);
const SCRIPT_OK_STATUS = new Set(['success', 'succeeded', 'ok']);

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

/** 从命令行文本中检查非零退出码提示（OpenCode bash 工具常在文本末尾追加 Exit code: N）。 */
export function outputHasNonZeroExit(outputText: string | undefined): boolean {
  if (!outputText) {
    return false;
  }
  return /(?:^|\n)\s*Exit code:\s*[1-9]\d*\s*$/m.test(outputText) ||
    /exited with (?:code|status)\s+[1-9]\d*/i.test(outputText);
}

/**
 * 对象是否包含业务数据负载字段；有负载时不把孤立的 error 字符串当作脚本级信封失败，
 * 防止脚本正常返回带备注字段的业务数据时被误伤。
 */
function hasBusinessPayload(obj: Record<string, unknown>): boolean {
  return ['records', 'rows', 'items', 'list', 'data', 'result'].some(key =>
    obj[key] !== undefined && obj[key] !== null);
}

/** 判断顶层 JSON 对象是否表达明确的脚本信封契约（只读顶层字段，不下钻业务数组）。 */
function envelopeVerdict(obj: Record<string, unknown>): 'SUCCESS' | 'FAILURE' | null {
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  const failed = obj.success === false || obj.ok === false ||
    SCRIPT_FAIL_STATUS.has(status) ||
    (typeof obj.error === 'string' && obj.error.trim() !== '' && !hasBusinessPayload(obj));
  if (failed) {
    return 'FAILURE';
  }
  if (obj.success === true || obj.ok === true || SCRIPT_OK_STATUS.has(status)) {
    return 'SUCCESS';
  }
  return null;
}

/**
 * 从混合日志中提取顶层 JSON 对象（按出现顺序，去重）：
 * - 先用花括号配对扫描完整对象（跳过字符串与转义），跳过整个对象避免把嵌套业务记录当独立信封重复解析；
 * - 再按行补充解析纯 JSON 行，兼容日志中夹杂不完整 `{` 文本的场景；
 * - 仅做 JSON.parse，不执行任何代码，不保留到返回值之外。
 */
function extractRootJsonObjects(text: string): Array<Record<string, unknown>> {
  const source = text.slice(0, 32768);
  const objects: Array<Record<string, unknown>> = [];
  const seenText = new Set<string>();
  const tryPush = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') || trimmed.length > 65536 || seenText.has(trimmed)) {
      return;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        seenText.add(trimmed);
        objects.push(parsed);
      }
    } catch {
      // 非完整 JSON 片段忽略。
    }
  };

  for (let i = 0; i < source.length && objects.length < 64; i++) {
    if (source[i] !== '{') {
      continue;
    }
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    for (let j = i; j < source.length; j++) {
      const ch = source[j];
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
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          closedAt = j;
          break;
        }
      }
    }
    if (closedAt > start) {
      tryPush(source.slice(start, closedAt + 1));
      i = closedAt;
    }
  }

  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}') && !seenText.has(trimmed)) {
      tryPush(trimmed);
      if (objects.length >= 64) {
        break;
      }
    }
  }
  return objects;
}

/**
 * 评估脚本 stdout 的输出契约（R14-4）：
 * - 优先采用明确的脚本输出契约：取 stdout 中最后一条带明确信封标记（success/ok/status/error）的 JSON；
 * - Traceback 或明确失败信封（status=failed/error/failure、success=false、ok=false）判 EXPLICIT_FAILURE；
 * - 明确成功信封判 EXPLICIT_SUCCESS；无信封但有非空输出判 OUTPUT_PRESENT；完全空输出判 NO_OUTPUT。
 */
export function assessScriptOutput(outputText: string | undefined): ScriptOutputAssessment {
  if (!outputText || !outputText.trim()) {
    return {kind: 'NO_OUTPUT'};
  }
  if (outputText.includes('Traceback (most recent call last)')) {
    return {kind: 'EXPLICIT_FAILURE'};
  }
  const objects = extractRootJsonObjects(outputText);
  let lastVerdict: 'SUCCESS' | 'FAILURE' | null = null;
  for (const obj of objects) {
    const verdict = envelopeVerdict(obj);
    if (verdict) {
      lastVerdict = verdict;
    }
  }
  if (lastVerdict === 'FAILURE') {
    return {kind: 'EXPLICIT_FAILURE'};
  }
  if (lastVerdict === 'SUCCESS') {
    return {kind: 'EXPLICIT_SUCCESS'};
  }
  return {kind: 'OUTPUT_PRESENT'};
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
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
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
  // 纯环境变量赋值前缀（如 FOO=bar python ... 中的赋值部分单独成段时）不含可执行外部命令。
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

/** 对单段已确认会执行的命令段做查询脚本匹配（结合已评估的输出契约）。 */
function classifySegment(
  tokens: readonly string[],
  policy: ShellScriptPolicy,
  output: ScriptOutputAssessment,
): ShellClassification {
  const firstToken = normalizeCommandWord(tokens[0] ?? '');
  if (READ_ONLY_SHELL_COMMAND.has(firstToken) && firstToken !== 'cd' && firstToken !== 'chdir' &&
    firstToken !== 'set-location' && firstToken !== 'pushd') {
    return {succeeded: true, isQuery: false, reason: SHELL_COMMAND_TYPE.DIRECTORY_OR_FILE_READ};
  }
  const scriptArg = findPythonScriptArgument(tokens);
  if (scriptArg) {
    if (tokens.includes('--help') || tokens.includes('-h')) {
      return {succeeded: true, isQuery: false, reason: SHELL_COMMAND_TYPE.SCRIPT_HELP_ONLY};
    }
    const matched = scriptArg.kind === 'module'
      ? policy.scriptIdentifiers.some(id => id.replace(/\\/g, '/').toLowerCase() === scriptArg.value.toLowerCase())
      : (matchesScriptIdentifier(scriptArg.value, policy.scriptIdentifiers) ||
        hasQueryScriptName(basenameKeepCase(scriptArg.value)));
    if (matched) {
      // 显式成功契约与有非空输出的非失败结果均可确认；空输出不能仅凭退出码 0 认定成功。
      if (output.kind === 'NO_OUTPUT') {
        return {succeeded: true, isQuery: false,
          reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_OUTPUT_UNVERIFIED};
      }
      return {succeeded: true, isQuery: true, reason: 'QUERY_RECOGNIZED'};
    }
  }
  const configuredPrefixMatch = policy.shellCommandPrefixes.some(prefix => {
    const trimmed = prefix.trim();
    return Boolean(trimmed) && tokens.join(' ').startsWith(trimmed);
  });
  if (configuredPrefixMatch) {
    if (output.kind === 'NO_OUTPUT') {
      return {succeeded: true, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_OUTPUT_UNVERIFIED};
    }
    return {succeeded: true, isQuery: true, reason: 'QUERY_RECOGNIZED'};
  }
  return {succeeded: true, isQuery: false,
    reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED};
}

/**
 * 评估 Shell/bash/PowerShell 复合命令中的 Python 查询脚本（R14-4 / R14-6）。
 * 调用方需先排除非零退出码（TOOL_FAILED），本函数处理退出码 0 场景的脚本契约与命令分支语义。
 */
export function classifyShellQueryCommand(
  input: {command: string; outputText?: string},
  policy: ShellScriptPolicy,
): ShellClassification {
  const command = input.command.trim();
  if (!command) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED};
  }
  // 1. 优先判断脚本自身输出契约失败：不受命令段长短影响，退出码 0 也不采纳。
  const output = assessScriptOutput(input.outputText);
  if (output.kind === 'EXPLICIT_FAILURE') {
    return {succeeded: false, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_EXECUTION_FAILED};
  }

  // 2. 含 `||` 的复合命令：后续查询脚本可能因前段成功被短路跳过，或查询失败后被兜底命令覆盖退出码。
  //    无法仅凭文本确认查询分支执行，统一判不确定（不实现 Shell 求值器）。
  const segments = splitShellSegments(command);
  if (segments.some(segment => segment.opAfter === '||')) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }

  // 3. 逐段评估：跳过前导目录切换/环境赋值段；对通过 `&&` 连接的后续段，
  //    仅当其直接上游段也是纯目录切换/环境赋值（或本段位于命令首位）时才确认它一定会执行。
  const executableSegments: Array<{index: number; segment: CommandSegment}> = [];
  let uncertainBranchFound = false;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (isDirectoryOrEnvSegment(segment.tokens)) {
      continue;
    }
    if (i > 0 && segments[i - 1].opAfter === '&&' &&
      !isDirectoryOrEnvSegment(segments[i - 1].tokens)) {
      // 上游非目录切换命令退出码未知（如 false && python q.py），不能认定本段已执行。
      uncertainBranchFound = true;
      continue;
    }
    executableSegments.push({index: i, segment});
  }

  if (!executableSegments.length) {
    return {succeeded: true, isQuery: false,
      reason: uncertainBranchFound
        ? SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN
        : SHELL_COMMAND_TYPE.DIRECTORY_OR_FILE_READ};
  }

  let specificIgnoreReason: string = uncertainBranchFound
    ? SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN
    : SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED;
  for (const {segment} of executableSegments) {
    const result = classifySegment(segment.tokens, policy, output);
    if (result.isQuery) {
      return result;
    }
    if (result.reason !== SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED &&
      !uncertainBranchFound) {
      specificIgnoreReason = result.reason;
    }
  }
  return {succeeded: true, isQuery: false, reason: specificIgnoreReason};
}
