/**
 * Shell 查询命令分段、执行确定性与输出归属判定。
 *
 * 「查询脚本是否必然执行」与「合并 stdout 是否只来自该脚本」是两个独立问题：
 * 前者沿条件链判断，后者要求所有可能产生业务结果的命令段来源可证明。
 * 无法可靠解析或来源无法证明时统一返回证据不足，绝不把其他命令的成功输出归给查询脚本。
 */
import {
  TOOL_IGNORE_REASON,
  type QueryRecognitionSource,
  type QueryRecognitionStatus,
} from './query-evidence-diagnostics.ts';
import {
  classifyCommandSource,
  extractPythonScriptIdentifier,
  extractWorkingDir,
  isDirectoryOrEnvSegment,
  isPureStdinFilter,
  isPythonPreparationSegment,
  isRecognizedScriptSegment,
  isStaticNeutralEcho,
  matchRequiredScriptSegment,
  matchScriptSegment,
  resolveNormalizedPath,
  type CommandSourceClass,
  type ConfiguredQueryScriptRule,
  type ScriptSegmentMatch,
  type ShellScriptPolicy,
} from './query-command-source.ts';
import {
  assessScriptOutput,
  outputHasNonZeroExit,
  type ScriptFieldContract,
  type ScriptFieldType,
  type ScriptOutputAssessment,
  type ScriptOutputKind,
} from './query-script-output.ts';

export {assessScriptOutput, outputHasNonZeroExit};
export type {
  ConfiguredQueryScriptRule,
  ScriptFieldContract,
  ScriptFieldType,
  ScriptOutputAssessment,
  ScriptOutputKind,
  ShellScriptPolicy,
};

export type ShellClassification = {
  succeeded: boolean;
  isQuery: boolean;
  /** R18：默认零配置下确定性业务脚本已真实执行且输出无失败/进度/截断异常（用于与严格查询证据解耦）。 */
  isBusinessExecution?: boolean;
  /** R18-22：脚本明确声明未执行查询（如 {"queryExecuted":false}），需记录为未恢复状态直至同脚本有效执行。 */
  explicitNotExecuted?: boolean;
  isEmptyQueryResult?: boolean;
  queryRecognized: QueryRecognitionStatus;
  recognitionSource: QueryRecognitionSource;
  /** 仅内存级脚本标识，用于同脚本失败/重试恢复追踪，绝不落库或写入诊断日志。 */
  scriptId?: string;
  reason: string;
};

type Op = '&&' | '||' | ';' | '|' | 'NEWLINE' | 'SINGLE_AMP';
type CommandSegment = {text: string; tokens: string[]; opAfter?: Op};

/** 控制流/嵌套语法不做解释，一律交给保守分支拒绝。 */
const COMPLEX_CONSTRUCT = new Set([
  'if', 'else', 'elif', 'for', 'foreach', 'while', 'until', 'do', 'done', 'then', 'fi',
  'case', 'esac', 'switch', 'function', 'try', 'catch', 'finally', 'begin', 'end',
  'call', 'start', 'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'eval', 'source', '.',
]);
const READ_ONLY_COMMAND = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'more', 'less', 'find', 'tree',
  'get-childitem', 'gci', 'get-content', 'gc', 'whoami', 'env', 'printenv',
  'which', 'where', 'stat', 'get-location', 'gl', 'clear', 'cls',
]);

/**
 * 引号外按 `;` `&&` `||` `|` LF/CRLF 切分，并保留引号内换行与合法续行；
 * 词首 `#` 到行尾按注释忽略；单 `&`（后台/连接）与 here-doc/未闭合引号标记不可靠。
 */
function parseShellCommand(command: string): {segments: CommandSegment[]; reliable: boolean} {
  const raw: Array<{text: string; opAfter?: Op}> = [];
  let current = '';
  let quote: string | undefined;
  let inComment = false;
  let reliable = true;
  const push = (opAfter?: Op) => {
    if (current.trim()) raw.push({text: current.trim(), ...(opAfter ? {opAfter} : {})});
    current = '';
  };
  const continuation = (i: number) =>
    (command[i] === '\\' || command[i] === '`' || command[i] === '^') &&
    (command[i + 1] === '\n' || (command[i + 1] === '\r' && command[i + 2] === '\n'));

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (inComment) {
      if (ch === '\n' || (ch === '\r' && command[i + 1] === '\n')) {
        push('NEWLINE');
        inComment = false;
        if (ch === '\r') i++;
      }
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (continuation(i)) {
      current += ' ';
      i += command[i + 1] === '\r' ? 2 : 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#' && (!current.trim() || /\s$/.test(current))) {
      inComment = true;
      continue;
    }
    if (ch === '<' && command[i + 1] === '<') {
      reliable = false;
      current += '<<';
      i++;
      continue;
    }
    if (ch === '\r' && command[i + 1] === '\n') {
      push('NEWLINE');
      i++;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      push(ch === '\n' ? 'NEWLINE' : ';');
      continue;
    }
    if (ch === '|' || (ch === '&' && command[i + 1] === '&')) {
      const op: Op = ch === '|' ? (command[i + 1] === '|' ? '||' : '|') : '&&';
      push(op);
      if (op !== '|') i++;
      continue;
    }
    if (ch === '&') {
      const prev = command[i - 1];
      const next = command[i + 1];
      if (prev === '>' || prev === '<' || next === '>') {
        current += ch; // 2>&1 等重定向
      } else if (!current.trim() && next !== undefined && !/[&|><;]/.test(next)) {
        current += ' '; // PowerShell 段首调用运算符 & python ...
      } else {
        reliable = false;
        push('SINGLE_AMP');
      }
      continue;
    }
    current += ch;
  }
  if (quote) reliable = false;
  push();

  const segments: CommandSegment[] = [];
  for (const item of raw) {
    const tokens: string[] = [];
    let token = '';
    let q: string | undefined;
    for (const ch of item.text) {
      if (q) {
        if (ch === q) q = undefined;
        else token += ch;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (/\s/.test(ch)) {
        if (token) tokens.push(token);
        token = '';
      } else {
        token += ch;
      }
    }
    if (token) tokens.push(token);
    if (!tokens.length) continue;
    if (COMPLEX_CONSTRUCT.has(tokens[0].toLowerCase()) || /^[({]/.test(tokens[0])) reliable = false;
    segments.push({text: item.text, tokens, ...(item.opAfter ? {opAfter: item.opAfter} : {})});
  }
  return {segments, reliable};
}

function recognitionSourceForMatch(match: ScriptSegmentMatch): QueryRecognitionSource {
  if (match.kind === 'CONFIGURED_SCRIPT') return 'CONFIGURED_SCRIPT';
  if (match.kind === 'INFERRED') return 'INFERRED_SCRIPT';
  return 'COMMAND_PREFIX';
}

function mapOutputToClassification(
  output: ScriptOutputAssessment,
  options: {
    recognitionSource: QueryRecognitionSource;
    scriptId?: string;
    allowGeneralNonEmptyOutput: boolean;
    allowBusinessExecution: boolean;
    requireBusinessPayloadForEnvelope: boolean;
  },
): ShellClassification {
  const base = {
    queryRecognized: 'YES' as const,
    recognitionSource: options.recognitionSource,
    ...(options.scriptId ? {scriptId: options.scriptId} : {}),
  };
  const rejected = (
    reason: string,
    succeeded = true,
    isBusinessExecution = false,
    explicitNotExecuted = false,
  ): ShellClassification => ({
    succeeded, isQuery: false, isBusinessExecution,
    ...(explicitNotExecuted ? {explicitNotExecuted: true} : {}),
    ...base, reason,
  });
  const accepted = (isEmptyResult?: boolean): ShellClassification => ({
    succeeded: true, isQuery: true, isBusinessExecution: true, ...base,
    reason: 'QUERY_RECOGNIZED', ...(isEmptyResult ? {isEmptyQueryResult: true} : {}),
  });

  switch (output.kind) {
    case 'EXPLICIT_SUCCESS':
      // R17-10 / R18：名称推测脚本的裸成功标志不计入严格查询证据，但在默认零配置且无未恢复失败时
      // 可作为业务执行事实（存在未恢复查询失败时仍由聚合层拦截）。
      return options.requireBusinessPayloadForEnvelope && !output.hasBusinessPayload
        ? rejected(TOOL_IGNORE_REASON.QUERY_SCRIPT_OUTPUT_UNVERIFIED, true, options.allowBusinessExecution)
        : accepted(output.isEmptyResult);
    case 'VERIFIED_BUSINESS_DATA':
    case 'VERIFIED_EMPTY_RESULT':
      return accepted(output.isEmptyResult);
    case 'EXPLICIT_FAILURE':
      return rejected(TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED, false);
    case 'NO_OUTPUT':
      return rejected(TOOL_IGNORE_REASON.QUERY_SCRIPT_NO_OUTPUT);
    case 'PROGRESS_ONLY':
      return rejected(TOOL_IGNORE_REASON.QUERY_SCRIPT_PROGRESS_ONLY);
    case 'QUERY_NOT_EXECUTED':
      return rejected(TOOL_IGNORE_REASON.QUERY_SCRIPT_PROGRESS_ONLY, true, false, true);
    case 'TRUNCATED_UNVERIFIED':
      return rejected(TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED);
    case 'UNVERIFIED_OUTPUT':
      return options.allowGeneralNonEmptyOutput
        ? accepted()
        : rejected(TOOL_IGNORE_REASON.QUERY_SCRIPT_OUTPUT_UNVERIFIED, true, options.allowBusinessExecution);
  }
}

/** 若命令包含静态中性回显（如 `; echo done`）且全部输出仅由该回显构成，说明查询脚本本身未产出有效输出。 */
function outputIsOnlyNeutralEcho(
  outputText: string | undefined,
  segments: readonly CommandSegment[],
): boolean {
  if (!outputText?.trim()) return false;
  const echoTexts = new Set(
    segments
      .filter(segment => isStaticNeutralEcho(segment.tokens))
      .map(segment => segment.tokens.slice(1).join(' ').trim())
      .filter(Boolean),
  );
  if (!echoTexts.size) return false;
  const lines = outputText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => echoTexts.has(line));
}

/** 只回答查询脚本是否必然执行，不参与 stdout 归属判断。 */
function analyzeCommandExecution(segments: readonly CommandSegment[], policy: ShellScriptPolicy) {
  const guaranteedExec: boolean[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (i === 0) {
      guaranteedExec.push(true);
      continue;
    }
    const prev = segments[i - 1];
    guaranteedExec.push(prev.opAfter === '&&'
      ? guaranteedExec[i - 1] && isDirectoryOrEnvSegment(prev.tokens)
      : prev.opAfter !== '||');
  }
  const uncertainBranch = segments.some(segment => segment.opAfter === '||');
  const conditionalQuerySegmentFound = segments.some((segment, i) =>
    !guaranteedExec[i] && !isDirectoryOrEnvSegment(segment.tokens) &&
    isRecognizedScriptSegment(segment.tokens, policy));
  return {guaranteedExec, uncertainBranch, conditionalQuerySegmentFound};
}

/** 恰有一个查询脚本且其余段来源可证明时，合并 stdout 才归属该脚本。 */
function analyzeOutputAttribution(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
  reliable: boolean,
): boolean {
  if (!reliable) return true;
  const classified = segments.map((segment, index) => ({
    segment,
    source: classifyCommandSource(segment, segments, index, policy),
  }));
  const ignorable = (source: CommandSourceClass) =>
    source === 'NEUTRAL_WRAPPER' || source === 'STDIN_FILTER';
  const candidates = classified.filter(item => !ignorable(item.source));
  const queryCount = candidates.filter(item => item.source === 'QUERY_SCRIPT').length;
  if (queryCount === 0) return candidates.length > 1;
  if (queryCount > 1) return true;
  return candidates.some(item =>
    item.source === 'UNPROVEN' && !isStaticNeutralEcho(item.segment.tokens));
}

function classifyNonQueryReason(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
): string {
  const nonWrapper = segments.filter(segment => {
    const index = segments.indexOf(segment);
    const src = classifyCommandSource(segment, segments, index, policy);
    return src !== 'NEUTRAL_WRAPPER' && !isStaticNeutralEcho(segment.tokens);
  });
  if (nonWrapper.some(segment =>
    (segment.tokens.includes('--help') || segment.tokens.includes('-h')) &&
    segment.tokens.some(token => /\.py$/i.test(token)))) {
    return TOOL_IGNORE_REASON.SCRIPT_HELP_ONLY;
  }
  if (nonWrapper.length && nonWrapper.every(segment => isPythonPreparationSegment(segment.tokens))) {
    return TOOL_IGNORE_REASON.PREPARATION_ONLY;
  }
  const readonlyName = (segment: CommandSegment) =>
    READ_ONLY_COMMAND.has(segment.tokens[0]?.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '');
  if (!nonWrapper.length || nonWrapper.every(readonlyName)) {
    return TOOL_IGNORE_REASON.DIRECTORY_OR_FILE_READ;
  }
  return TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED;
}

/** 计算每一段生效的目录切换上下文（R18-18 / R18-21：串联初始 workdir 与命令内 cd，仅内存使用）。 */
function segmentWorkingDirs(
  segments: readonly CommandSegment[],
  initialWorkdir?: string,
): Array<string | undefined> {
  const dirs: Array<string | undefined> = [];
  let current = initialWorkdir?.trim() ? resolveNormalizedPath(initialWorkdir) : undefined;
  for (const seg of segments) {
    dirs.push(current);
    const nextDir = extractWorkingDir(seg.tokens);
    if (nextDir) current = resolveNormalizedPath(nextDir, current);
  }
  return dirs;
}

/**
 * R18：未配置 HARNESS_INSTITUTION_QUERY_SCRIPTS 时，识别单一确定性 Python 脚本执行（含安全前置 cd/环境赋值与纯 stdin 管道过滤），
 * 不依赖脚本名关键词，也不放行多脚本拼接、条件分支、python -m 环境工具或普通非脚本 Shell 命令。
 */
function matchGeneralPythonExecution(
  segments: readonly CommandSegment[],
  guaranteedExec: readonly boolean[],
  reliable: boolean,
  policy: ShellScriptPolicy,
  workingDirs: readonly (string | undefined)[],
): string | null {
  if (!reliable || policy.scriptIdentifiers.length > 0) return null;
  let scriptIndex = -1;
  let scriptId: string | null = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (classifyCommandSource(seg, segments, i, policy) === 'NEUTRAL_WRAPPER' ||
      isStaticNeutralEcho(seg.tokens)) continue;
    const candidate = extractPythonScriptIdentifier(seg.tokens, workingDirs[i]);
    if (candidate) {
      if (!guaranteedExec[i] || scriptIndex >= 0) return null;
      scriptIndex = i;
      scriptId = candidate;
      continue;
    }
    if (scriptIndex >= 0 && i > 0 && segments[i - 1].opAfter === '|' &&
      segments.slice(scriptIndex + 1, i + 1).every(part => isPureStdinFilter(part.tokens))) {
      continue;
    }
    return null;
  }
  return scriptId;
}

function resolveSegmentsIdentity(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
  workingDirs: readonly (string | undefined)[] = segmentWorkingDirs(segments),
): {queryRecognized: QueryRecognitionStatus; recognitionSource: QueryRecognitionSource; scriptId?: string} {
  if (!segments.length) return {queryRecognized: 'UNKNOWN', recognitionSource: 'NONE'};
  for (let i = 0; i < segments.length; i++) {
    const matched = matchScriptSegment(segments[i].tokens, policy, workingDirs[i]);
    if (matched) {
      const scriptId = matched.kind === 'COMMAND_PREFIX' ? undefined : matched.scriptId;
      return {queryRecognized: 'YES', recognitionSource: recognitionSourceForMatch(matched),
        ...(scriptId ? {scriptId} : {})};
    }
  }
  for (let i = 0; i < segments.length; i++) {
    const scriptId = extractPythonScriptIdentifier(segments[i].tokens, workingDirs[i]);
    if (scriptId) return {queryRecognized: 'NO', recognitionSource: 'SCRIPT_EXECUTION', scriptId};
  }
  return {queryRecognized: 'NO', recognitionSource: 'NONE'};
}

/** 识别失败/未完成 Shell 调用的查询来源与脚本标识（R16-5 / R18-5 / R18-21，绝不落库脚本名）。 */
export function inspectShellScriptIdentity(
  command: string,
  policy: ShellScriptPolicy,
  workdir?: string,
): {queryRecognized: QueryRecognitionStatus; recognitionSource: QueryRecognitionSource; scriptId?: string} {
  const trimmed = command.trim();
  if (!trimmed) return {queryRecognized: 'UNKNOWN', recognitionSource: 'NONE'};
  const segments = parseShellCommand(trimmed).segments;
  return resolveSegmentsIdentity(segments, policy, segmentWorkingDirs(segments, workdir));
}

/** 识别命令中命中的显式配置必要步骤脚本标识（R16-8）。 */
export function matchRequiredShellScript(
  command: string,
  requiredIdentifiers: readonly string[] | undefined,
): string | undefined {
  if (!requiredIdentifiers?.length || !command.trim()) return undefined;
  for (const segment of parseShellCommand(command.trim()).segments) {
    const hit = matchRequiredScriptSegment(segment.tokens, requiredIdentifiers);
    if (hit) return hit;
  }
  return undefined;
}

export function classifyShellQueryCommand(
  input: {command: string; workdir?: string; outputText?: string; outputTruncated?: boolean},
  policy: ShellScriptPolicy,
): ShellClassification {
  const reject = (
    reason: string,
    opts: {succeeded?: boolean; explicitNotExecuted?: boolean; queryRecognized?: QueryRecognitionStatus;
      recognitionSource?: QueryRecognitionSource; scriptId?: string} = {},
  ): ShellClassification => ({
    succeeded: opts.succeeded ?? true, isQuery: false, isBusinessExecution: false,
    ...(opts.explicitNotExecuted ? {explicitNotExecuted: true} : {}),
    queryRecognized: opts.queryRecognized ?? 'UNKNOWN',
    recognitionSource: opts.recognitionSource ?? 'NONE',
    ...(opts.scriptId ? {scriptId: opts.scriptId} : {}),
    reason,
  });

  const command = input.command.trim();
  if (!command) {
    // R16-9：即使快照缺失命令入参，也必须先检查明确失败与截断否决，避免覆盖判断漏掉权威失败。
    const output = assessScriptOutput(input.outputText, {truncated: input.outputTruncated});
    if (output.kind === 'EXPLICIT_FAILURE') return reject(TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED, {succeeded: false});
    if (output.kind === 'TRUNCATED_UNVERIFIED') return reject(TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED);
    return reject(TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED);
  }
  const {segments, reliable} = parseShellCommand(command);
  const workingDirs = segmentWorkingDirs(segments, input.workdir);
  const execution = analyzeCommandExecution(segments, policy);
  const matchedIndex = segments.findIndex((segment, index) =>
    execution.guaranteedExec[index] &&
    classifyCommandSource(segment, segments, index, policy) === 'QUERY_SCRIPT');
  const matched = matchedIndex >= 0
    ? matchScriptSegment(segments[matchedIndex].tokens, policy, workingDirs[matchedIndex]) : null;
  const generalScriptId = !matched && !execution.uncertainBranch
    ? matchGeneralPythonExecution(segments, execution.guaranteedExec, reliable, policy, workingDirs) : null;
  const identity = resolveSegmentsIdentity(segments, policy, workingDirs);
  const resultFields = matched?.kind === 'CONFIGURED_SCRIPT' && matched.resultFields.length
    ? matched.resultFields : undefined;
  const output = assessScriptOutput(input.outputText, {
    truncated: input.outputTruncated,
    ...(resultFields ? {resultFields} : {}),
  });
  if (output.kind === 'EXPLICIT_FAILURE') {
    return reject(TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED, {
      succeeded: false,
      queryRecognized: matched || identity.queryRecognized === 'YES' ? 'YES' : 'UNKNOWN',
      recognitionSource: matched ? recognitionSourceForMatch(matched) : identity.recognitionSource,
      scriptId: identity.scriptId,
    });
  }
  if (execution.uncertainBranch) return reject(TOOL_IGNORE_REASON.QUERY_COMMAND_BRANCH_UNCERTAIN);
  if (generalScriptId) {
    const meta = {queryRecognized: 'NO' as const, recognitionSource: 'SCRIPT_EXECUTION' as const, scriptId: generalScriptId};
    if (output.kind === 'TRUNCATED_UNVERIFIED') return reject(TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED, meta);
    if (output.kind === 'QUERY_NOT_EXECUTED') {
      return reject(TOOL_IGNORE_REASON.QUERY_SCRIPT_PROGRESS_ONLY, {...meta, explicitNotExecuted: true});
    }
    if (output.kind === 'PROGRESS_ONLY') {
      return reject(TOOL_IGNORE_REASON.QUERY_SCRIPT_PROGRESS_ONLY, meta);
    }
    return {
      succeeded: true, isQuery: false,
      isBusinessExecution: output.kind !== 'NO_OUTPUT' && !outputIsOnlyNeutralEcho(input.outputText, segments),
      ...meta, reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED,
    };
  }
  if (analyzeOutputAttribution(segments, policy, reliable)) {
    const trailingFail = output.hasExplicitFailure &&
      (output.lastFailureStart ?? -1) > (output.lastPositiveStart ?? -1);
    return trailingFail
      ? reject(TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED, {succeeded: false, scriptId: identity.scriptId})
      : reject(TOOL_IGNORE_REASON.QUERY_COMMAND_OUTPUT_AMBIGUOUS);
  }
  if (matched) {
    const notOnlyEcho = !outputIsOnlyNeutralEcho(input.outputText, segments);
    return mapOutputToClassification(output, {
      recognitionSource: recognitionSourceForMatch(matched),
      scriptId: matched.kind === 'COMMAND_PREFIX' ? undefined : matched.scriptId,
      allowGeneralNonEmptyOutput: matched.kind === 'CONFIGURED_SCRIPT' && notOnlyEcho,
      allowBusinessExecution: (matched.kind === 'CONFIGURED_SCRIPT' || matched.kind === 'INFERRED') && notOnlyEcho,
      requireBusinessPayloadForEnvelope: matched.kind === 'INFERRED',
    });
  }
  if (execution.conditionalQuerySegmentFound) {
    return reject(TOOL_IGNORE_REASON.QUERY_COMMAND_BRANCH_UNCERTAIN, {
      queryRecognized: 'YES', recognitionSource: identity.recognitionSource, scriptId: identity.scriptId,
    });
  }
  return reject(classifyNonQueryReason(segments, policy), {queryRecognized: 'NO'});
}
