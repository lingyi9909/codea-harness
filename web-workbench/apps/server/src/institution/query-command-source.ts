/**
 * 查询命令入口识别与输出来源判定。
 *
 * 输出来源仅分四类（拒绝无法证明来源的命令作为查询成功证据）：
 * - QUERY_SCRIPT：实际命令入口是已识别的查询脚本（区分「显式配置」与「名称推测」两类）；
 * - NEUTRAL_WRAPPER：目录切换、环境赋值或无输出守卫；
 * - STDIN_FILTER：仅消费当前管道 stdin 的简单过滤器；
 * - UNPROVEN：其他命令，包括注释、回显与普通参数中出现脚本名的命令。
 *
 * 入口判定只消除经过验证的启动包装（前置环境赋值、PowerShell 调用运算符 `&`），
 * 绝不在任意 token 位置搜索解释器或脚本名。
 */
import {posix} from 'node:path';
import {isNeutralEchoText, type ScriptFieldContract} from './query-script-output.ts';

/** 显式配置的业务查询脚本规则：绑定脚本标识与可选的约定结果字段声明（R16-2）。 */
export type ConfiguredQueryScriptRule = {
  readonly identifier: string;
  readonly resultFields: readonly ScriptFieldContract[];
};

export type ShellScriptPolicy = {
  readonly scriptIdentifiers: readonly string[];
  readonly scriptRules?: readonly ConfiguredQueryScriptRule[];
  readonly shellCommandPrefixes: readonly string[];
};

/** R17-7：明确区分显式配置查询脚本、名称推测脚本与自定义命令前缀三类来源。 */
export type ScriptSegmentMatch =
  | {readonly kind: 'CONFIGURED_SCRIPT'; readonly resultFields: readonly ScriptFieldContract[]; readonly scriptId?: string}
  | {readonly kind: 'INFERRED'; readonly scriptId?: string}
  | {readonly kind: 'COMMAND_PREFIX'};

export type CommandSourceClass = 'QUERY_SCRIPT' | 'NEUTRAL_WRAPPER' | 'STDIN_FILTER' | 'UNPROVEN';

export type CommandSourceSegment = {
  readonly text: string;
  readonly tokens: readonly string[];
  readonly opAfter?: '&&' | '||' | ';' | '|' | 'NEWLINE' | 'SINGLE_AMP';
};

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_VALUE = /^[^\s$`%&|<>()[\]{};=*?\\/]+$/;
const NO_OUTPUT_GUARD = new Set(['true', 'false', ':']);
const DIR_NAV = new Set(['cd', 'chdir', 'set-location', 'pushd']);

function normalizeWord(token: string): string {
  return (token.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '')
    .toLowerCase().replace(/\.exe$/, '');
}

/** 实际执行入口：仅剥离 PowerShell 调用运算符与前置环境变量赋值。 */
function commandEntry(tokens: readonly string[]): readonly string[] {
  let start = 0;
  while (start < tokens.length && (tokens[start] === '&' || ENV_ASSIGN.test(tokens[start]))) {
    start++;
  }
  return tokens.slice(start);
}

/** 纯目录切换或纯环境赋值段；执行分析与来源分析共用此唯一规则。 */
export function isDirectoryOrEnvSegment(tokens: readonly string[]): boolean {
  if (!tokens.length) return false;
  if (DIR_NAV.has(normalizeWord(tokens[0]))) return true;
  return tokens.every(token => ENV_ASSIGN.test(token));
}

/**
 * 提取 cd/chdir/pushd/set-location 的目标目录（仅用于内存级路径规范化，绝不落库）。
 * R18-21：兼容 Windows `cd /d <dir>`、PowerShell `-Path`/`-LiteralPath` 及 POSIX `-L`/`-P`/`--`。
 */
export function extractWorkingDir(tokens: readonly string[]): string | undefined {
  if (tokens.length < 2 || !DIR_NAV.has(normalizeWord(tokens[0]))) return undefined;
  let endOfFlags = false;
  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i];
    if (!arg) continue;
    if (!endOfFlags) {
      if (arg === '--') {
        endOfFlags = true;
        continue;
      }
      if (/^\/d$/i.test(arg)) continue;
      const psInline = /^-(?:literal)?path=(.+)$/i.exec(arg);
      if (psInline) return psInline[1].trim() || undefined;
      if (arg === '-') return undefined;
      if (arg.startsWith('-')) continue;
    }
    return arg.trim() || undefined;
  }
  return undefined;
}

function isHelpOrVersionFlag(token: string): boolean {
  const lower = token.toLowerCase();
  return lower === '--help' || lower === '-h' || lower === '--version' || token === '-V' || token === '-VV';
}

/**
 * R18-21：统一规范化 Windows 盘符、UNC、POSIX、相对路径与目录分隔符（仅内存判定，绝不落库）。
 * 同一脚本以 workdir+相对路径、cd+相对路径或绝对路径调用时产出一致标识；不同目录同名脚本严格隔离。
 */
export function resolveNormalizedPath(rawPath: string, baseDir?: string): string {
  const clean = rawPath.replace(/\\/g, '/').trim().toLowerCase();
  const base = baseDir ? baseDir.replace(/\\/g, '/').trim().toLowerCase() : '';
  if (!clean) return base ? resolveNormalizedPath(base) : '';
  const cleanDrive = /^[a-z]:$/.test(clean) ? `${clean}/` : clean;
  const baseDrive = /^[a-z]:$/.test(base) ? `${base}/` : base;
  let combined: string;
  if (/^[a-z]:\//.test(cleanDrive) || cleanDrive.startsWith('//')) {
    combined = cleanDrive;
  } else if (cleanDrive.startsWith('/')) {
    combined = /^[a-z]:\//.test(baseDrive) ? `${baseDrive.slice(0, 2)}${cleanDrive}` : cleanDrive;
  } else if (baseDrive) {
    combined = `${baseDrive}/${cleanDrive}`;
  } else {
    combined = cleanDrive;
  }
  if (/^[a-z]:\//.test(combined)) {
    const drive = combined.slice(0, 2);
    const rest = posix.normalize(combined.slice(2));
    return `${drive}${rest.startsWith('/') ? rest : '/' + rest}`;
  }
  if (combined.startsWith('//')) {
    return '//' + posix.normalize(combined.slice(2)).replace(/^\/+/, '');
  }
  return posix.normalize(combined).replace(/^\.\//, '');
}

function isPythonExecutable(token: string): boolean {
  const base = normalizeWord(token);
  return /^python(?:3(?:\.\d+)?|w)?$/.test(base) || base === 'py';
}

function hasQueryScriptName(basename: string): boolean {
  if (!basename.toLowerCase().endsWith('.py') ||
    basename.toLowerCase().startsWith('test_') || basename.includes('__')) return false;
  const words = basename.slice(0, -3).replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase().split(/[\s_.-]+/).filter(Boolean);
  return words.some(word =>
    word === 'query' || word === 'search' || word === 'fetch' ||
    word === 'inspect' || word === 'trace' || word === 'lookup');
}

function matchesOneIdentifier(scriptPath: string, raw: string): boolean {
  const id = raw.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '').trim();
  if (!id) return false;
  const normalized = scriptPath.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '');
  const base = normalizeWord(scriptPath);
  const stem = base.endsWith('.py') ? base.slice(0, -3) : base;
  const idStem = id.endsWith('.py') ? id.slice(0, -3) : id;
  return normalized === id || normalized.endsWith('/' + id) || base === id || stem === idStem;
}

/** 仅从入口解释器之后解析脚本位置；遇到未知选项或非 .py 首参数立即拒绝。 */
function pythonScriptArg(entry: readonly string[]): {kind: 'script' | 'module'; value: string} | null {
  if (!entry.length || !isPythonExecutable(entry[0])) return null;
  for (let i = 1; i < entry.length; i++) {
    const arg = entry[i];
    if (arg === '-m') {
      const module = entry[i + 1];
      return module && !/^[-/]/.test(module) ? {kind: 'module', value: module} : null;
    }
    if (arg === '-X' || arg === '-W') {
      i++;
      continue;
    }
    if (/^-[3uBEOIqsS]+$/.test(arg)) continue;
    if (arg.startsWith('-')) return null;
    return /\.py$/i.test(arg) ? {kind: 'script', value: arg} : null;
  }
  return null;
}

function matchesScriptArg(scriptArg: {kind: 'script' | 'module'; value: string}, identifier: string): boolean {
  return scriptArg.kind === 'module'
    ? identifier.replace(/\\/g, '/').toLowerCase() === scriptArg.value.toLowerCase()
    : matchesOneIdentifier(scriptArg.value, identifier);
}

function canonicalPythonScriptId(
  scriptArg: {kind: 'script' | 'module'; value: string},
  workingDir?: string,
): string | null {
  if (scriptArg.kind === 'module') {
    const mod = scriptArg.value.toLowerCase();
    return !mod || mod.startsWith('test_') || mod.includes('__') ? null : `module:${mod}`;
  }
  const base = (scriptArg.value.split(/[\\/]/).filter(Boolean).pop() ?? '').toLowerCase();
  if (!base.endsWith('.py') || base.startsWith('test_') || base.endsWith('_test.py') || base.includes('__')) {
    return null;
  }
  // R18-18 / R18-21：保留规范化相对/绝对路径（结合 workdir 与 cd 上下文），防止不同目录同名脚本互相清除失败状态。
  return resolveNormalizedPath(scriptArg.value, workingDir);
}

/**
 * 提取单段命令中的确定性 Python 脚本路径标识（仅用于内存级失败/重试归属与 R18 默认兼容，绝不落库）。
 * R18-17：排除帮助/版本检查（--help/-h/--version/-V）、`python -m` 工具模块与测试脚本。
 */
export function extractPythonScriptIdentifier(tokens: readonly string[], workingDir?: string): string | null {
  if (!tokens.length || tokens.some(isHelpOrVersionFlag)) return null;
  const scriptArg = pythonScriptArg(commandEntry(tokens));
  return scriptArg?.kind === 'script' ? canonicalPythonScriptId(scriptArg, workingDir) : null;
}

/** R18-17：识别 Python 版本/帮助/依赖/环境检查等准备类调用（不得认定为业务执行）。 */
export function isPythonPreparationSegment(tokens: readonly string[]): boolean {
  const entry = commandEntry(tokens);
  if (!entry.length || !isPythonExecutable(entry[0])) return false;
  if (entry.length === 1 || tokens.some(isHelpOrVersionFlag)) return true;
  return pythonScriptArg(entry)?.kind === 'module';
}

/**
 * 统一识别单段查询命令（R16-2 / R16-7）：
 * - 已显式配置可信查询脚本时，Python 脚本严格限定在已配置范围，不凭脚本名猜测冒充查询；
 * - 未显式配置时保留名称推测的向后兼容能力；显式命令前缀能力始终保留。
 */
export function matchScriptSegment(
  tokens: readonly string[],
  policy: ShellScriptPolicy,
  workingDir?: string,
): ScriptSegmentMatch | null {
  if (!tokens.length || tokens.some(isHelpOrVersionFlag)) return null;
  const entry = commandEntry(tokens);
  if (!entry.length) return null;
  const scriptArg = pythonScriptArg(entry);
  if (scriptArg) {
    const scriptId = canonicalPythonScriptId(scriptArg, workingDir) ?? undefined;
    const rules = policy.scriptRules?.length
      ? policy.scriptRules
      : policy.scriptIdentifiers.map(identifier => ({identifier, resultFields: []}));
    if (rules.length) {
      const matchedFields: ScriptFieldContract[] = [];
      let matched = false;
      for (const rule of rules) {
        if (matchesScriptArg(scriptArg, rule.identifier)) {
          matched = true;
          matchedFields.push(...rule.resultFields);
        }
      }
      if (matched) return {kind: 'CONFIGURED_SCRIPT', resultFields: matchedFields, ...(scriptId ? {scriptId} : {})};
    } else if (scriptArg.kind === 'script' &&
      hasQueryScriptName(scriptArg.value.split(/[\\/]/).filter(Boolean).pop() ?? '')) {
      return {kind: 'INFERRED', ...(scriptId ? {scriptId} : {})};
    }
  }
  const prefixMatched = policy.shellCommandPrefixes.some(prefix => {
    const parts = prefix.trim().split(/\s+/).filter(Boolean);
    return parts.length > 0 && parts.length <= entry.length &&
      parts.every((part, index) => entry[index] === part);
  });
  return prefixMatched ? {kind: 'COMMAND_PREFIX'} : null;
}

/** 识别单段命令是否命中显式配置的必要步骤脚本（R16-8，复用同一入口解析逻辑）。 */
export function matchRequiredScriptSegment(
  tokens: readonly string[],
  requiredIdentifiers: readonly string[],
): string | null {
  if (!requiredIdentifiers.length || !tokens.length || tokens.includes('--help') || tokens.includes('-h')) {
    return null;
  }
  const scriptArg = pythonScriptArg(commandEntry(tokens));
  if (!scriptArg) return null;
  return requiredIdentifiers.find(id => matchesScriptArg(scriptArg, id)) ?? null;
}

/** 单段命令是否为已识别查询脚本（执行分析与来源分析共用）。 */
export function isRecognizedScriptSegment(
  tokens: readonly string[],
  policy: ShellScriptPolicy,
): boolean {
  return matchScriptSegment(tokens, policy) !== null;
}

/**
 * 最小纯 stdin 过滤器白名单：只保留实际使用的 head/tail/grep/Select-Object/Select-String/wc。
 * 无值开关、必填值选项、显式表达式选项分别声明；可选值选项与文件输入选项一律不在白名单内，
 * 因此 `grep --color success previous.json` 会被保守拒绝，不会把文件误当表达式。
 */
type FilterRule = {
  flags?: readonly string[];
  valueOptions?: readonly string[];
  patternOptions?: readonly string[];
  numericShort?: boolean;
  attachedNumbers?: readonly string[];
  numericValues?: boolean;
  positionalPattern?: boolean;
  caseInsensitive?: boolean;
};

const GREP_RULE: FilterRule = {
  flags: ['-E', '-F', '-i', '-n', '-v', '-c', '-q'],
  patternOptions: ['-e', '--regexp'],
  positionalPattern: true,
};
const COUNT_RULE: FilterRule = {
  flags: ['-q', '-v'],
  valueOptions: ['-n', '--lines'],
  numericShort: true,
  attachedNumbers: ['-n'],
  numericValues: true,
};
const FILTER_RULES: Readonly<Record<string, FilterRule>> = {
  cat: {},
  head: COUNT_RULE,
  tail: COUNT_RULE,
  grep: GREP_RULE,
  egrep: GREP_RULE,
  fgrep: GREP_RULE,
  'select-object': {
    valueOptions: ['-first', '-last'], numericValues: true, caseInsensitive: true,
  },
  'select-string': {
    flags: ['-simplematch', '-casesensitive'], patternOptions: ['-pattern'], caseInsensitive: true,
  },
  wc: {flags: ['-l', '-w', '-c']},
};

export function isPureStdinFilter(tokens: readonly string[]): boolean {
  if (!tokens.length) return false;
  const rule = FILTER_RULES[normalizeWord(tokens[0])];
  if (!rule) return false;
  const key = (value: string) => rule.caseInsensitive ? value.toLowerCase() : value;
  const flags = new Set((rule.flags ?? []).map(key));
  const values = new Set((rule.valueOptions ?? []).map(key));
  const patterns = new Set((rule.patternOptions ?? []).map(key));
  let pending: 'value' | 'pattern' | null = null;
  let patternSeen = false;

  for (const arg of tokens.slice(1)) {
    if (pending) {
      const wasPattern = pending === 'pattern';
      const valid = rule.numericValues && !wasPattern ? /^\d+$/.test(arg) : SAFE_VALUE.test(arg);
      pending = null;
      if (!valid || arg.startsWith('-') || arg.startsWith('/')) return false;
      if (wasPattern) patternSeen = true;
      continue;
    }
    if (key(arg).startsWith('--') && key(arg).includes('=')) {
      const [name, value] = [key(arg).split('=')[0], arg.slice(arg.indexOf('=') + 1)];
      const okValue = rule.numericValues ? /^\d+$/.test(value) : SAFE_VALUE.test(value);
      if ((patterns.has(name) && !patternSeen) || (values.has(name) && okValue)) {
        if (patterns.has(name)) patternSeen = true;
        continue;
      }
      return false;
    }
    if (arg.startsWith('-') || arg.startsWith('/')) {
      const canonical = key(arg);
      if (flags.has(canonical)) continue;
      if (patterns.has(canonical)) {
        if (patternSeen) return false;
        patternSeen = true;
        pending = 'pattern';
        continue;
      }
      if (values.has(canonical)) {
        pending = 'value';
        continue;
      }
      if (rule.numericShort && /^-\d+$/.test(arg)) continue;
      if (rule.attachedNumbers?.some(opt => canonical.startsWith(opt) &&
        /^\d+$/.test(canonical.slice(opt.length)))) continue;
      return false;
    }
    // 显式指定表达式后或已有一个位置表达式后再出现位置参数，一律视为文件输入。
    if (patternSeen || !rule.positionalPattern || !SAFE_VALUE.test(arg)) return false;
    patternSeen = true;
  }
  return pending === null;
}

/** 静态中性回显：所有参数无变量/表达式，且不含正向业务结果语义。 */
export function isStaticNeutralEcho(tokens: readonly string[]): boolean {
  const first = normalizeWord(tokens[0] ?? '');
  if (first !== 'echo' && first !== 'write-output' && first !== 'write-host') return false;
  const args = tokens.slice(1);
  if (!args.length || args.some(arg => !/^[\p{L}\p{N}\s.,:/+\-]+$/u.test(arg))) return false;
  return isNeutralEchoText(args.join(' '));
}

export function classifyCommandSource(
  segment: CommandSourceSegment,
  segments: readonly CommandSourceSegment[],
  index: number,
  policy: ShellScriptPolicy,
): CommandSourceClass {
  const first = normalizeWord(segment.tokens[0] ?? '');
  if (NO_OUTPUT_GUARD.has(first) || isDirectoryOrEnvSegment(segment.tokens)) {
    return 'NEUTRAL_WRAPPER';
  }
  if (isRecognizedScriptSegment(segment.tokens, policy)) return 'QUERY_SCRIPT';
  // 仅当管道起点是可识别查询脚本且每一级都是可信纯 stdin 过滤器时，来源才可证明。
  if (index > 0 && segments[index - 1].opAfter === '|') {
    let start = index - 1;
    while (start > 0 && segments[start - 1].opAfter === '|') start--;
    if (isRecognizedScriptSegment(segments[start].tokens, policy) &&
      segments.slice(start + 1, index + 1).every(part => isPureStdinFilter(part.tokens))) {
      return 'STDIN_FILTER';
    }
  }
  return 'UNPROVEN';
}
