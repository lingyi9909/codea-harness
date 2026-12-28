/**
 * Shell / Python 查询脚本识别与复合命令输出归属（R14-4 / R14-6 专项整改）。
 *
 * 职责边界（对应 L1～L3 分层）：
 * - L1（工具调用完成）由 query-evidence-policy.ts 根据 OpenCode part/事件状态判断；
 * - L2（查询脚本实际执行）由本模块的复合命令执行链分析（guaranteedExec）与进程退出结果判断；
 * - L3（取得可验证业务结果）由 query-script-output.ts 的正向契约判断，本模块负责将合并 stdout
 *   归属到具体命令段，绝不把其他独立脚本或 echo 的成功输出分配给查询脚本。
 *
 * 复合命令保守原则（R14-6.1，不实现完整 Shell 解释器）：
 * 1. 「执行确定性」与「输出归属」是两项独立判断：前者沿条件链推断查询脚本是否必然执行；
 *    后者考察所有可能产生业务结果的命令段（含 && / ; 后段）是否污染合并 stdout；
 * 2. 含 `||` 统一判分支不确定；`&&` 后段只有整条上游条件链均为纯目录切换/环境赋值且必然执行时才确认执行；
 * 3. 单一查询脚本（含 `cd ... && python ...`、脚本内部重试、中性回显、管道只读过滤器）输出归属明确，按最终契约判断；
 * 4. 多个独立可输出命令段（如 `python query_message.py && python cleanup.py`）或携带业务语义的
 *    echo/Write-Output 无法凭合并 stdout 确认结果来源时，返回 QUERY_COMMAND_OUTPUT_AMBIGUOUS；
 *    明确失败诊断优先保留；
 * 5. 命令 token 与 stdout 仅在内存短暂用于判定，绝不写入诊断字段。
 */
import {TOOL_IGNORE_REASON} from './query-evidence-diagnostics.ts';
import {
  assessScriptOutput,
  isNeutralEchoText,
  outputHasNonZeroExit,
  type ScriptOutputAssessment,
  type ScriptOutputKind,
} from './query-script-output.ts';

export {assessScriptOutput, outputHasNonZeroExit};
export type {ScriptOutputAssessment, ScriptOutputKind};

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
  'select-object', 'sort-object', 'where-object', 'format-table', 'format-list',
  'echo', 'write-output', 'cd', 'chdir', 'whoami', 'env', 'printenv', 'which', 'where',
  'where.exe', 'stat', 'get-location', 'gl', 'clear', 'cls', 'set-location', 'pushd',
]);

/** 纯目录切换命令：在 `cd dir && python ...` 中作为常规包装段。 */
const DIRECTORY_NAV_COMMAND = new Set(['cd', 'chdir', 'set-location', 'pushd']);

/** Shell 条件守卫内建命令：只以退出码控制分支，从不向 stdout 输出业务内容。 */
const NO_OUTPUT_GUARD_COMMAND = new Set(['true', 'false', ':']);

const QUERY_SCRIPT_WORDS = new Set([
  'query', 'search', 'fetch', 'inspect', 'trace', 'lookup',
]);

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

/**
 * 结构性包装段：目录切换、环境赋值、管道下游只读过滤器，本身不产生业务结果。
 * 注意 Python 解释器调用即使带环境变量前缀也不算包装，需保留参与归属分析。
 */
function isOutputNeutralWrapper(
  segment: CommandSegment,
  segments: readonly CommandSegment[],
  index: number,
): boolean {
  const first = normalizeCommandWord(segment.tokens[0] ?? '');
  if (NO_OUTPUT_GUARD_COMMAND.has(first)) {
    return true;
  }
  if (isDirectoryOrEnvSegment(segment.tokens) && !segment.tokens.some(isPythonExecutable)) {
    return true;
  }
  return index > 0 && segments[index - 1].opAfter === '|' &&
    READ_ONLY_SHELL_COMMAND.has(first);
}

/** 纯文本回显命令（echo / Write-Output / Write-Host）：仅中性回显可安全忽略。 */
function isNeutralTextEcho(tokens: readonly string[]): boolean {
  const first = normalizeCommandWord(tokens[0] ?? '');
  if (first !== 'echo' && first !== 'write-output' && first !== 'write-host') {
    return false;
  }
  return isNeutralEchoText(tokens.slice(1).join(' '));
}

/**
 * 职责一：命令执行确定性分析。
 * 只回答「查询脚本是否必然执行」，与 stdout 输出归属完全解耦，避免把不保证执行的其他段
 * 从输出污染分析中错误排除。
 */
function analyzeCommandExecution(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
): {guaranteedExec: boolean[]; uncertainBranch: boolean; conditionalQuerySegmentFound: boolean} {
  const uncertainBranch = segments.some(segment => segment.opAfter === '||');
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
  const conditionalQuerySegmentFound = segments.some((segment, i) =>
    !guaranteedExec[i] && !isDirectoryOrEnvSegment(segment.tokens) &&
    isRecognizedScriptSegment(segment.tokens, policy));
  return {guaranteedExec, uncertainBranch, conditionalQuerySegmentFound};
}

/**
 * 职责二：复合命令输出归属分析（R14-6.1）。
 * 所有可能产生结果的命令段（包括 `&&`、`;` 后续段）都参与归属判断，无论其是否保证执行：
 * 「查询是否执行」与「其他命令是否污染合并 stdout」是两个独立问题。
 * 恰有一个可识别查询脚本且其余段只可能是中性回显/结构包装时，归属才明确；
 * 多个独立脚本或带业务语义的 echo 均返回归属不可确认。
 */
function analyzeOutputAttribution(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
): {ambiguous: boolean} {
  const candidates = segments
    .map((segment, index) => ({segment, index}))
    .filter(item => !isOutputNeutralWrapper(item.segment, segments, item.index));
  const querySegments = candidates.filter(item =>
    isRecognizedScriptSegment(item.segment.tokens, policy));
  if (querySegments.length !== 1) {
    return {ambiguous: querySegments.length > 1};
  }
  const ambiguous = candidates.some(item =>
    !isRecognizedScriptSegment(item.segment.tokens, policy) &&
    !isNeutralTextEcho(item.segment.tokens));
  return {ambiguous};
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
  const execution = analyzeCommandExecution(segments, policy);
  // 2. 任何含 `||` 的命令：查询脚本可能被前段成功短路，或失败被兜底命令掩盖 -> 分支不确定。
  if (execution.uncertainBranch) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }

  // 3. 输出归属门（R14-6.1）：独立于 guaranteedExec，覆盖所有可能产生业务结果的命令段；
  //    绝不允许查询脚本失败后由 cleanup.py、echo 成功 JSON/中文结果或计数把任务翻转成 SUCCEEDED。
  if (analyzeOutputAttribution(segments, policy).ambiguous) {
    if (output.hasExplicitFailure &&
      (output.lastFailureStart ?? -1) > (output.lastPositiveStart ?? -1)) {
      return {succeeded: false, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_EXECUTION_FAILED};
    }
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_OUTPUT_AMBIGUOUS};
  }

  // 4. 评估必然执行且非结构包装的命令段（管道下游过滤器不算业务查询）。
  const guaranteedNonWrapper = segments
    .map((segment, index) => ({segment, index}))
    .filter(item => execution.guaranteedExec[item.index] &&
      !isOutputNeutralWrapper(item.segment, segments, item.index));

  const results = guaranteedNonWrapper.map(item =>
    classifySegment(item.segment.tokens, policy, output));
  for (const result of results) {
    if (result.isQuery) {
      return result;
    }
  }

  // 5. 未确认任何必然执行的查询成功：若存在因条件链而未保证执行的查询脚本，明确报分支不确定。
  if (execution.conditionalQuerySegmentFound) {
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
