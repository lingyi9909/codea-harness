/**
 * Shell / Python 查询脚本识别、分段与复合命令输出归属（R14-4 / R14-6 专项整改）。
 *
 * 职责边界（对应 L1～L3 分层）：
 * - L1（工具调用完成）由 query-evidence-policy.ts 根据 OpenCode part/事件状态判断；
 * - L2（查询脚本实际执行）由本模块的命令分段（parseShellCommand）与条件链执行分析
 *   （analyzeCommandExecution）及进程退出结果判断；
 * - L3（取得可验证业务结果）由 query-script-output.ts 的正向契约判断；
 * - 命令输出来源证明（已识别查询脚本 / 中性包装 / 纯 stdin 过滤器 / 无法证明）独立收敛在
 *   query-command-source.ts，本模块只负责把合并 stdout 归属到具体命令段，绝不把其他独立脚本、
 *   历史文件、环境变量回显的成功输出分配给查询脚本。
 *
 * 复合命令保守原则（R14-6.1 第六轮，不实现完整 Shell 解释器）：
 * 1. 「执行确定性」与「输出归属」是两项独立判断：前者沿条件链推断查询脚本是否必然执行；
 *    后者考察所有可能产生业务结果的命令段（含 && / ; / 引号外换行 / 单 & 后段）是否污染合并 stdout；
 * 2. 引号外 LF/CRLF 与无法可靠判定方言的单 `&` 独立命令均纳入归属判断；
 *    引号内换行、合法续行（`\` / `` ` `` / `^` + 换行）、PowerShell 段首调用运算符 `& python ...`
 *    与 `2>&1` 重定向不当作独立执行主体；
 * 3. 含 `||` 统一判分支不确定；`&&` 后段只有整条上游条件链均为纯目录切换/环境赋值且必然执行时才确认执行；
 * 4. 来源归属不明时返回 QUERY_COMMAND_OUTPUT_AMBIGUOUS，明确失败诊断优先保留；
 * 5. 命令 token 与 stdout 仅在内存短暂用于判定，绝不写入诊断字段。
 */
import {TOOL_IGNORE_REASON} from './query-evidence-diagnostics.ts';
import {
  classifyCommandSource,
  isRecognizedScriptSegment,
  isStaticNeutralEcho,
  type CommandSourceClass,
  type ShellScriptPolicy,
} from './query-command-source.ts';
import {
  assessScriptOutput,
  outputHasNonZeroExit,
  type ScriptOutputAssessment,
  type ScriptOutputKind,
} from './query-script-output.ts';

export {assessScriptOutput, outputHasNonZeroExit};
export type {ScriptOutputAssessment, ScriptOutputKind, ShellScriptPolicy};

export type ShellClassification = {
  succeeded: boolean;
  isQuery: boolean;
  reason: string;
};

type CommandSegment = {
  text: string;
  tokens: string[];
  /** 当前段之后紧跟的顶层连接符（引号外）；NEWLINE 与 `;` 同为串行执行语义。 */
  opAfter?: '&&' | '||' | ';' | '|' | 'NEWLINE' | 'SINGLE_AMP';
};

type ShellCommandParse = {
  segments: CommandSegment[];
  /** 无未闭合引号、here-doc、控制流块或方言不明的单 `&` 连接符。 */
  reliable: boolean;
};

const SHELL_COMMAND_TYPE = TOOL_IGNORE_REASON;

/** Shell / PowerShell / CMD 控制流与命令嵌套关键字：不做完整解释，保守判复杂语法。 */
const COMPLEX_SHELL_CONSTRUCT = new Set([
  'if', 'else', 'elif', 'for', 'foreach', 'while', 'until', 'do', 'done', 'then', 'fi',
  'case', 'esac', 'switch', 'function', 'try', 'catch', 'finally', 'begin', 'end',
  'call', 'start', 'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'eval', 'source', '.',
]);

const DIRECTORY_NAV_COMMAND = new Set(['cd', 'chdir', 'set-location', 'pushd']);

/**
 * 在引号外按顶层 Shell 分隔符切分命令，并保留每段之后的连接符语义：
 * - `;`、`&&`、`||`、`|` 与引号外独立 LF/CRLF（含 CRLF）均为命令边界；
 * - 引号内换行、合法续行（`\` / `` ` `` / `^` + 换行）与管道/条件符后的换行不产生独立命令；
 * - 单 `&`：段首 `& python ...` 作为 PowerShell 调用运算符消除；`2>&1`、`>&2` 等重定向保留；
 *   其余单 `&` 在 Bash 为后台执行、CMD 为串行连接，方言不明且存在多个独立执行主体，标记不可靠；
 * - 未闭合引号、here-doc、Shell 控制流块标记为不可靠解析，交由输出归属门保守拒绝。
 */
function parseShellCommand(command: string): ShellCommandParse {
  const raw: Array<{text: string; opAfter?: CommandSegment['opAfter']}> = [];
  let current = '';
  let quote: string | undefined;
  let reliable = true;
  const push = (opAfter?: CommandSegment['opAfter']) => {
    if (current.trim()) {
      raw.push({text: current.trim(), ...(opAfter ? {opAfter} : {})});
    }
    current = '';
  };
  const isContinuation = (index: number): boolean => {
    const ch = command[index];
    if (ch !== '\\' && ch !== '`' && ch !== '^') {
      return false;
    }
    return command[index + 1] === '\n' ||
      (command[index + 1] === '\r' && command[index + 2] === '\n');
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
    if (isContinuation(i)) {
      current += ' ';
      i += command[i + 1] === '\r' ? 2 : 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '<' && command[i + 1] === '<') {
      // here-doc / here-string 正文可能包含任意命令文本，不做解释器展开。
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
    if (ch === '|') {
      if (command[i + 1] === '|') {
        push('||');
        i++;
      } else {
        push('|');
      }
      continue;
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        push('&&');
        i++;
        continue;
      }
      const prev = command[i - 1];
      const next = command[i + 1];
      // 重定向 `2>&1` / `>&2` / `<&0` 与 PowerShell `&>` 不产生独立执行主体。
      if (prev === '>' || prev === '<' || next === '>') {
        current += ch;
        continue;
      }
      // PowerShell 调用运算符：位于命令段首且后跟命令，不作为独立连接符。
      if (!current.trim() && next !== undefined && !/[&|><;]/.test(next)) {
        current += ' ';
        continue;
      }
      // Bash 后台执行 / CMD 命令连接：方言与输出来源均无法可靠证明。
      reliable = false;
      push('SINGLE_AMP');
      continue;
    }
    current += ch;
  }
  if (quote) {
    reliable = false;
  }
  push();

  const segments = raw.map(item => {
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
    return {text: item.text, tokens, ...(item.opAfter ? {opAfter: item.opAfter} : {})};
  }).filter(segment => segment.tokens.length > 0);

  for (const segment of segments) {
    const first = segment.tokens[0] ?? '';
    if (COMPLEX_SHELL_CONSTRUCT.has(first.toLowerCase()) || /^[({]/.test(first)) {
      reliable = false;
      break;
    }
  }
  return {segments, reliable};
}

function isDirectoryOrEnvSegment(tokens: readonly string[]): boolean {
  if (!tokens.length) {
    return false;
  }
  const first = tokens[0].replace(/\\/g, '/').split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
  if (DIRECTORY_NAV_COMMAND.has(first)) {
    return true;
  }
  return tokens.every(token => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
}

/** 将输出契约分类映射为工具采纳/忽略结论；只有正向三类 L3 结果返回 isQuery=true。 */
function mapOutputToClassification(output: ScriptOutputAssessment): ShellClassification {
  switch (output.kind) {
    case 'EXPLICIT_SUCCESS':
    case 'VERIFIED_BUSINESS_DATA':
    case 'VERIFIED_EMPTY_RESULT':
      return {succeeded: true, isQuery: true, reason: 'QUERY_RECOGNIZED'};
    case 'EXPLICIT_FAILURE':
      return {succeeded: false, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_EXECUTION_FAILED};
    case 'NO_OUTPUT':
      return {succeeded: true, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_NO_OUTPUT};
    case 'PROGRESS_ONLY':
    case 'QUERY_NOT_EXECUTED':
      return {succeeded: true, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_PROGRESS_ONLY};
    case 'TRUNCATED_UNVERIFIED':
      return {succeeded: true, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_OUTPUT_TRUNCATED};
    case 'UNVERIFIED_OUTPUT':
      return {succeeded: true, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_OUTPUT_UNVERIFIED};
  }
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

/** 判断单段命令是否属于可忽略的中性来源类别。 */
function isIgnorableSource(source: CommandSourceClass): boolean {
  return source === 'NEUTRAL_WRAPPER' || source === 'STDIN_FILTER';
}

/**
 * 职责二：复合命令输出归属分析（R14-6.1）。
 * 所有可能产生结果的命令段（包括 `&&`、`;`、引号外换行后段）都参与归属判断，无论是否保证执行：
 * 「查询是否执行」与「其他命令是否污染合并 stdout」是两个独立问题。
 * 恰有一个已识别查询脚本且其余段只可能是中性包装/可信过滤器/静态中性回显时，归属才明确。
 */
function analyzeOutputAttribution(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
  reliable: boolean,
): {ambiguous: boolean} {
  if (!reliable) {
    return {ambiguous: true};
  }
  const classified = segments.map((segment, index) => ({
    segment,
    source: classifyCommandSource(segment, segments, index, policy),
  }));
  const candidates = classified.filter(item => !isIgnorableSource(item.source));
  const querySegments = candidates.filter(item => item.source === 'QUERY_SCRIPT');
  if (querySegments.length === 0) {
    // 单一未识别命令的 stdout 来源本身明确，只是不属于查询脚本；保留 SCRIPT_HELP_ONLY /
    // QUERY_SCRIPT_NOT_RECOGNIZED 等具体诊断原因。多个独立主体仍判归属不明。
    return {ambiguous: candidates.length > 1};
  }
  if (querySegments.length > 1) {
    return {ambiguous: true};
  }
  const ambiguous = candidates.some(item =>
    item.source === 'UNPROVEN' && !isStaticNeutralEcho(item.segment.tokens));
  return {ambiguous};
}

/** 单段只读目录/文件查看命令（仅用于无查询脚本时的原因码归类，不参与输出来源放行）。 */
const READ_ONLY_SHELL_COMMAND = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'more', 'less', 'find', 'tree',
  'get-childitem', 'gci', 'get-content', 'gc', 'whoami', 'env', 'printenv',
  'which', 'where', 'where.exe', 'stat', 'get-location', 'gl', 'clear', 'cls',
]);

/** 未识别出查询脚本时保留具体原因码（帮助脚本 / 目录文件读取 / 未识别脚本）。 */
function classifyNonQueryReason(
  segments: readonly CommandSegment[],
  policy: ShellScriptPolicy,
): string {
  const nonWrapper = segments.filter(segment =>
    classifyCommandSource(segment, segments, segments.indexOf(segment), policy) !== 'NEUTRAL_WRAPPER' &&
    !isStaticNeutralEcho(segment.tokens));
  if (nonWrapper.some(segment =>
    (segment.tokens.includes('--help') || segment.tokens.includes('-h')) &&
    segment.tokens.some(token => /\.py$/i.test(token)))) {
    return SHELL_COMMAND_TYPE.SCRIPT_HELP_ONLY;
  }
  if (!nonWrapper.length || nonWrapper.every(segment =>
    READ_ONLY_SHELL_COMMAND.has(segment.tokens[0]?.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''))) {
    return SHELL_COMMAND_TYPE.DIRECTORY_OR_FILE_READ;
  }
  return SHELL_COMMAND_TYPE.QUERY_SCRIPT_NOT_RECOGNIZED;
}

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

  const {segments, reliable} = parseShellCommand(command);
  const execution = analyzeCommandExecution(segments, policy);
  // 2. 任何含 `||` 的命令：查询脚本可能被前段成功短路，或失败被兜底命令掩盖 -> 分支不确定。
  if (execution.uncertainBranch) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }

  // 3. 输出归属门：独立于 guaranteedExec，覆盖所有可能产生业务结果的命令段；
  //    绝不允许查询脚本失败后由 cleanup.py、历史文件、echo 环境变量等把任务翻转成 SUCCEEDED。
  if (analyzeOutputAttribution(segments, policy, reliable).ambiguous) {
    if (output.hasExplicitFailure &&
      (output.lastFailureStart ?? -1) > (output.lastPositiveStart ?? -1)) {
      return {succeeded: false, isQuery: false,
        reason: SHELL_COMMAND_TYPE.QUERY_SCRIPT_EXECUTION_FAILED};
    }
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_OUTPUT_AMBIGUOUS};
  }

  // 4. 只有必然执行的已识别查询脚本才进入 L3 业务结果判断。
  const guaranteedQuery = segments.some((segment, index) =>
    execution.guaranteedExec[index] &&
    classifyCommandSource(segment, segments, index, policy) === 'QUERY_SCRIPT');
  if (guaranteedQuery) {
    return mapOutputToClassification(output);
  }

  // 5. 未确认任何必然执行的查询脚本：若存在因条件链而未保证执行的查询脚本，明确报分支不确定。
  if (execution.conditionalQuerySegmentFound) {
    return {succeeded: true, isQuery: false,
      reason: SHELL_COMMAND_TYPE.QUERY_COMMAND_BRANCH_UNCERTAIN};
  }
  return {succeeded: true, isQuery: false,
    reason: classifyNonQueryReason(segments, policy)};
}
