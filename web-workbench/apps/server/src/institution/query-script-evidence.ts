/**
 * Shell 查询命令分段、执行确定性与输出归属判定。
 *
 * 「查询脚本是否必然执行」与「合并 stdout 是否只来自该脚本」是两个独立问题：
 * 前者沿条件链判断，后者要求所有可能产生业务结果的命令段来源可证明。
 * 无法可靠解析或来源无法证明时统一返回证据不足，绝不把其他命令的成功输出归给查询脚本。
 */
import {TOOL_IGNORE_REASON, type QueryRecognitionStatus} from './query-evidence-diagnostics.ts';
import {
  classifyCommandSource,
  isDirectoryOrEnvSegment,
  isRecognizedScriptSegment,
  isStaticNeutralEcho,
  matchRequiredScriptSegment,
  matchScriptSegment,
  type CommandSourceClass,
  type ConfiguredQueryScriptRule,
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
  isEmptyQueryResult?: boolean;
  queryRecognized: QueryRecognitionStatus;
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

function mapOutputToClassification(
  output: ScriptOutputAssessment,
  options: {allowGeneralNonEmptyOutput: boolean; requireBusinessPayloadForEnvelope: boolean},
): ShellClassification {
  switch (output.kind) {
    case 'EXPLICIT_SUCCESS':
      // R17-10：仅凭名称推测（INFERRED）的脚本，单独的成功标志不足以证明完成业务查询，
      // 必须携带实际业务结果，或通过 HARNESS_INSTITUTION_QUERY_SCRIPTS 显式配置脚本名。
      if (options.requireBusinessPayloadForEnvelope && !output.hasBusinessPayload) {
        return {succeeded: true, isQuery: false, queryRecognized: 'YES',
          reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_OUTPUT_UNVERIFIED};
      }
      return {
        succeeded: true, isQuery: true, queryRecognized: 'YES', reason: 'QUERY_RECOGNIZED',
        ...(output.isEmptyResult ? {isEmptyQueryResult: true} : {}),
      };
    case 'VERIFIED_BUSINESS_DATA':
    case 'VERIFIED_EMPTY_RESULT':
      return {
        succeeded: true, isQuery: true, queryRecognized: 'YES', reason: 'QUERY_RECOGNIZED',
        ...(output.isEmptyResult ? {isEmptyQueryResult: true} : {}),
      };
    case 'EXPLICIT_FAILURE':
      return {succeeded: false, isQuery: false, queryRecognized: 'YES',
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED};
    case 'NO_OUTPUT':
      return {succeeded: true, isQuery: false, queryRecognized: 'YES',
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_NO_OUTPUT};
    case 'PROGRESS_ONLY':
    case 'QUERY_NOT_EXECUTED':
      return {succeeded: true, isQuery: false, queryRecognized: 'YES',
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_PROGRESS_ONLY};
    case 'TRUNCATED_UNVERIFIED':
      return {succeeded: true, isQuery: false, queryRecognized: 'YES',
        reason: TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED};
    case 'UNVERIFIED_OUTPUT':
      // R17-1：已明确识别的可信业务查询脚本在无失败、非空且来源明确时允许直接采纳，
      // 不强制要求固定 JSON 字段（兼容自定义 JSON、普通业务文本与多行输出）。
      if (options.allowGeneralNonEmptyOutput) {
        return {succeeded: true, isQuery: true, queryRecognized: 'YES', reason: 'QUERY_RECOGNIZED'};
      }
      return {succeeded: true, isQuery: false, queryRecognized: 'YES',
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_OUTPUT_UNVERIFIED};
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
  const readonlyName = (segment: CommandSegment) =>
    READ_ONLY_COMMAND.has(segment.tokens[0]?.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '');
  if (!nonWrapper.length || nonWrapper.every(readonlyName)) {
    return TOOL_IGNORE_REASON.DIRECTORY_OR_FILE_READ;
  }
  return TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED;
}

/** 判断命令是否包含已识别查询脚本（供失败调用的 R16-5 诊断）。 */
export function shellCommandRecognizesQueryScript(
  command: string,
  policy: ShellScriptPolicy,
): QueryRecognitionStatus {
  const trimmed = command.trim();
  if (!trimmed) return 'UNKNOWN';
  const {segments} = parseShellCommand(trimmed);
  return segments.length
    ? (segments.some(segment => isRecognizedScriptSegment(segment.tokens, policy)) ? 'YES' : 'NO')
    : 'UNKNOWN';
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
  input: {command: string; outputText?: string; outputTruncated?: boolean},
  policy: ShellScriptPolicy,
): ShellClassification {
  const command = input.command.trim();
  if (!command) {
    // R16-9：即使快照缺失命令入参，也必须先检查明确失败与截断否决，避免覆盖判断漏掉权威失败。
    const output = assessScriptOutput(input.outputText, {truncated: input.outputTruncated});
    if (output.kind === 'EXPLICIT_FAILURE') {
      return {succeeded: false, isQuery: false, queryRecognized: 'UNKNOWN',
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED};
    }
    if (output.kind === 'TRUNCATED_UNVERIFIED') {
      return {succeeded: true, isQuery: false, queryRecognized: 'UNKNOWN',
        reason: TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED};
    }
    return {succeeded: true, isQuery: false, queryRecognized: 'UNKNOWN',
      reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED};
  }
  const {segments, reliable} = parseShellCommand(command);
  const execution = analyzeCommandExecution(segments, policy);
  const matchedIndex = segments.findIndex((segment, index) =>
    execution.guaranteedExec[index] &&
    classifyCommandSource(segment, segments, index, policy) === 'QUERY_SCRIPT');
  const matched = matchedIndex >= 0 ? matchScriptSegment(segments[matchedIndex].tokens, policy) : null;
  const resultFields = matched?.kind === 'CONFIGURED_SCRIPT' && matched.resultFields.length
    ? matched.resultFields : undefined;
  const output = assessScriptOutput(input.outputText, {
    truncated: input.outputTruncated,
    ...(resultFields ? {resultFields} : {}),
  });
  if (output.kind === 'EXPLICIT_FAILURE') {
    const recognized: QueryRecognitionStatus = matched
      ? 'YES'
      : segments.some(segment => isRecognizedScriptSegment(segment.tokens, policy)) ? 'YES' : 'UNKNOWN';
    return {succeeded: false, isQuery: false, queryRecognized: recognized,
      reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED};
  }
  if (execution.uncertainBranch) {
    return {succeeded: true, isQuery: false, queryRecognized: 'UNKNOWN',
      reason: TOOL_IGNORE_REASON.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }
  if (analyzeOutputAttribution(segments, policy, reliable)) {
    if (output.hasExplicitFailure &&
      (output.lastFailureStart ?? -1) > (output.lastPositiveStart ?? -1)) {
      return {succeeded: false, isQuery: false, queryRecognized: 'UNKNOWN',
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED};
    }
    return {succeeded: true, isQuery: false, queryRecognized: 'UNKNOWN',
      reason: TOOL_IGNORE_REASON.QUERY_COMMAND_OUTPUT_AMBIGUOUS};
  }
  if (matched) {
    // R17-7 / R17-10：
    // - 仅 HARNESS_INSTITUTION_QUERY_SCRIPTS 显式配置的可信查询脚本允许通用非空输出兼容；
    // - 仅凭名称推测（INFERRED）的脚本拒绝裸成功标志，须携带实际业务结果；
    // - 自定义命令前缀（COMMAND_PREFIX）继续保留 R16 输出校验能力。
    return mapOutputToClassification(output, {
      allowGeneralNonEmptyOutput: matched.kind === 'CONFIGURED_SCRIPT' &&
        !outputIsOnlyNeutralEcho(input.outputText, segments),
      requireBusinessPayloadForEnvelope: matched.kind === 'INFERRED',
    });
  }
  if (execution.conditionalQuerySegmentFound) {
    return {succeeded: true, isQuery: false, queryRecognized: 'YES',
      reason: TOOL_IGNORE_REASON.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }
  return {succeeded: true, isQuery: false, queryRecognized: 'NO',
    reason: classifyNonQueryReason(segments, policy)};
}
