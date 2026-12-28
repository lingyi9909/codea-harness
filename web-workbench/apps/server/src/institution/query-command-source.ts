/**
 * 查询命令输出来源可信性判定（R14-6.1 第六轮专项整改）。
 *
 * 职责边界：只回答「某一段命令的输出来源能否被证明」，不解析业务结果契约，
 * 不读取文件/环境变量，也不执行任何命令。命令分段与执行链分析在 query-script-evidence.ts，
 * L3 业务结果判定在 query-script-output.ts。
 *
 * 四类来源判定（拒绝持续增加散点黑名单）：
 * - QUERY_SCRIPT：已识别的查询脚本，允许进入业务结果判断；
 * - NEUTRAL_WRAPPER：可证明无独立业务输出的包装命令（目录切换、环境赋值、无输出守卫）；
 * - STDIN_FILTER：可证明仅消费当前管道 stdin 的过滤器（按命令形式白名单逐项校验参数语义）；
 * - UNPROVEN：无法证明输出来源的其他命令，拒绝作为查询成功证据。
 * 另对回显命令单独要求「静态中性文本」，变量展开/命令替换/动态表达式一律视为 UNPROVEN。
 */
import {isNeutralEchoText} from './query-script-output.ts';

export type ShellScriptPolicy = {
  readonly scriptIdentifiers: readonly string[];
  readonly shellCommandPrefixes: readonly string[];
};

export type CommandSourceClass =
  | 'QUERY_SCRIPT'
  | 'NEUTRAL_WRAPPER'
  | 'STDIN_FILTER'
  | 'UNPROVEN';

export type CommandSourceSegment = {
  readonly text: string;
  readonly tokens: readonly string[];
  readonly opAfter?: '&&' | '||' | ';' | '|' | 'NEWLINE' | 'SINGLE_AMP';
};

/** 纯输出重定向 token（不引入独立输入来源，如 `2>&1`、`>&2`）。 */
const PURE_REDIRECTION_TOKEN = /^(?:\d*>&\d*|\d*<&\d*)$/;

/** Shell / PowerShell 常见环境/变量/命令替换特征，静态回显不得包含。 */
const DYNAMIC_TEXT_PATTERN = /\$|`|%[A-Za-z0-9_~*?%]+%|![A-Za-z0-9_]+!|[()[\]{}<>|&=;*?\\]/;
/** 允许直接忽略的静态中性文本（中英文词、数字与常见标点，不含 Shell 元字符）。 */
const STATIC_NEUTRAL_WORD = /^[\p{L}\p{N}\s.,:/+\-]+$/u;

/**
 * 过滤器形式白名单：逐命令声明合法的布尔开关、带值选项与位置参数语义。
 * 关键约束：
 * - `-e`/`--regexp` 属于「显式表达式选项」，其后参数固定为表达式；显式指定后禁止位置参数，
 *   因为 grep 会将额外位置参数解释为独立文件输入；
 * - 不声明 `-f`/`--file`/`-Path`/`-LiteralPath`/`-InputObject` 等文件与外生对象输入选项；
 * - 未知选项、额外文件操作数、不明确的参数组合一律保守拒绝。
 */
type FilterForm = {
  readonly flags: readonly string[];
  readonly valueOptions: readonly string[];
  readonly patternOptions?: readonly string[];
  /** 允许未经由表达式选项指定的单个位置筛选表达式（仅限 grep 家族）。 */
  readonly allowPositionalPattern?: boolean;
  /** 仅 head/tail 允许 `-20` 这类数字简写；不同命令不复用同一消费规则。 */
  readonly allowNumericShortOption?: boolean;
  /** 允许 `-n20` 这类紧邻数字值（仅 head/tail 的 -n/-c）。 */
  readonly attachedValueOptions?: readonly string[];
  /** PowerShell 选项大小写不敏感；POSIX 命令（如 grep 的 -F/-f）必须区分大小写。 */
  readonly caseInsensitiveOptions?: boolean;
};

const GREP_FLAGS = [
  // 注意：-f/--file（外部模式文件）、-r/-R/-d（递归目录）属于独立文件输入，一律不列入白名单。
  '-E', '-F', '-G', '-P', '-i', '-n', '-v', '-x', '-w', '-c', '-l', '-L',
  '-o', '-q', '-s', '-H', '-h', '-a', '-I', '-Z',
  '--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp',
  '--ignore-case', '--line-number', '--invert-match', '--word-regexp',
  '--line-regexp', '--count', '--files-with-matches', '--files-without-match',
  '--only-matching', '--quiet', '--silent', '--no-messages', '--with-filename',
  '--no-filename', '--text', '--null',
];
const GREP_VALUE_OPTIONS = [
  '-A', '-B', '-C', '-m', '--after-context', '--before-context',
  '--context', '--max-count', '--color', '--colour', '--label',
];
const GREP_PATTERN_OPTIONS = ['-e', '--regexp'];

const FILTER_FORMS: Readonly<Record<string, FilterForm>> = {
  cat: {flags: [], valueOptions: []},
  head: {
    flags: ['-q', '-v', '-z', '--silent', '--verbose', '--zero-terminated'],
    valueOptions: ['-n', '-c', '--lines', '--bytes'],
    allowNumericShortOption: true,
    attachedValueOptions: ['-n', '-c'],
  },
  tail: {
    flags: ['-q', '-v', '-z', '--silent', '--verbose', '--zero-terminated', '-F', '--follow'],
    valueOptions: ['-n', '-c', '--lines', '--bytes'],
    allowNumericShortOption: true,
    attachedValueOptions: ['-n', '-c'],
  },
  sort: {
    flags: ['-r', '-u', '-n', '-f', '-i', '-b', '-M', '-R', '-s', '-m',
      '--reverse', '--unique', '--numeric-sort', '--ignore-case', '--stable', '--merge'],
    valueOptions: ['-t', '-k', '--field-separator', '--key', '--compress-program'],
  },
  uniq: {
    flags: ['-c', '-d', '-D', '-u', '-i', '-z', '--count', '--repeated', '--unique',
      '--ignore-case', '--zero-terminated'],
    valueOptions: ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'],
  },
  wc: {flags: ['-l', '-w', '-c', '-m', '-L', '--lines', '--words', '--bytes', '--chars', '--max-line-length'],
    valueOptions: []},
  cut: {
    flags: ['-s', '-z', '--only-delimited', '--zero-terminated'],
    valueOptions: ['-d', '-f', '-c', '--delimiter', '--fields', '--characters', '--complement'],
  },
  grep: {
    flags: GREP_FLAGS, valueOptions: GREP_VALUE_OPTIONS,
    patternOptions: GREP_PATTERN_OPTIONS, allowPositionalPattern: true,
  },
  egrep: {
    flags: GREP_FLAGS, valueOptions: GREP_VALUE_OPTIONS,
    patternOptions: GREP_PATTERN_OPTIONS, allowPositionalPattern: true,
  },
  fgrep: {
    flags: GREP_FLAGS, valueOptions: GREP_VALUE_OPTIONS,
    patternOptions: GREP_PATTERN_OPTIONS, allowPositionalPattern: true,
  },
  'select-object': {
    flags: ['-unique', '-readonly', '-wait'],
    valueOptions: ['-first', '-last', '-skip', '-skiplast', '-property', '-expandproperty', '-excludeproperty'],
    caseInsensitiveOptions: true,
  },
  'sort-object': {
    flags: ['-descending', '-unique', '-stable', '-caseinsensitive'],
    valueOptions: ['-property'],
    caseInsensitiveOptions: true,
  },
  'where-object': {
    flags: [],
    valueOptions: ['-property', '-eq', '-ne', '-gt', '-lt', '-ge', '-le', '-like', '-notlike',
      '-match', '-notmatch', '-contains', '-notcontains', '-in', '-notin'],
    caseInsensitiveOptions: true,
  },
  'format-table': {
    flags: ['-autosize', '-wrap', '-hideable'],
    valueOptions: ['-property'],
    caseInsensitiveOptions: true,
  },
  'format-list': {
    flags: ['-force'],
    valueOptions: ['-property'],
    caseInsensitiveOptions: true,
  },
  'select-string': {
    flags: ['-simplematch', '-casesensitive', '-allmatches', '-list', '-quiet', '-notmatch'],
    valueOptions: ['-pattern'],
    caseInsensitiveOptions: true,
  },
  sls: {
    flags: ['-simplematch', '-casesensitive', '-allmatches', '-list', '-quiet', '-notmatch'],
    valueOptions: ['-pattern'],
    caseInsensitiveOptions: true,
  },
  findstr: {
    flags: ['/i', '/l', '/v', '/n', '/m', '/x', '/s', '/b', '/e', '/r', '/offline'],
    valueOptions: ['/c:'],
  },
  'convertto-json': {
    flags: ['-compress'],
    valueOptions: ['-depth'],
  },
};

/** 安全选项值/表达式：不含空白、Shell 元字符、变量展开或路径分隔符。 */
const SAFE_PATTERN_VALUE = /^[^\s$`%&|<>()[\]{};=*?\\]+$/;

function normalizeCommandWord(token: string): string {
  const normalized = token.replace(/\\/g, '/');
  return (normalized.split('/').filter(Boolean).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
}

function isDirectoryOrEnvSegment(tokens: readonly string[]): boolean {
  if (!tokens.length) {
    return false;
  }
  const first = normalizeCommandWord(tokens[0]);
  if (first === 'cd' || first === 'chdir' || first === 'set-location' || first === 'pushd') {
    return true;
  }
  return tokens.every(token => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
}

function isPythonExecutable(token: string): boolean {
  const base = normalizeCommandWord(token).replace(/\.exe$/, '');
  return /^python(?:3(?:\.\d+)?|w)?$/.test(base) || base === 'py';
}

/** 内置条件守卫：只以退出码控制分支，从不向 stdout 输出业务内容。 */
const NO_OUTPUT_GUARD_COMMAND = new Set(['true', 'false', ':']);

/** 脚本名是否明确表达「查询/检索/取证」意图（支持 snake_case 与 camelCase）。 */
function hasQueryScriptName(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (!lower.endsWith('.py') || lower.startsWith('test_') || basename.includes('__')) {
    return false;
  }
  const stem = basename.slice(0, -3).replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const words = stem.toLowerCase().split(/[\s_.-]+/).filter(Boolean);
  return words.some(word =>
    word === 'query' || word === 'search' || word === 'fetch' ||
    word === 'inspect' || word === 'trace' || word === 'lookup');
}

function matchesScriptIdentifier(scriptPath: string, identifiers: readonly string[]): boolean {
  const normalizedPath = scriptPath.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '');
  const base = normalizeCommandWord(scriptPath);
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
      if (/^-[3uBEOIqsS]+$/.test(arg) || arg.startsWith('-')) {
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

/** 判断单段命令是否命中已识别查询脚本（供执行链与来源判定复用）。 */
export function isRecognizedScriptSegment(
  tokens: readonly string[],
  policy: ShellScriptPolicy,
): boolean {
  if (!tokens.length || tokens.includes('--help') || tokens.includes('-h')) {
    return false;
  }
  const scriptArg = findPythonScriptArgument(tokens);
  if (scriptArg) {
    const matched = scriptArg.kind === 'module'
      ? policy.scriptIdentifiers.some(id =>
        id.replace(/\\/g, '/').toLowerCase() === scriptArg.value.toLowerCase())
      : (matchesScriptIdentifier(scriptArg.value, policy.scriptIdentifiers) ||
        hasQueryScriptName(scriptArg.value.split(/[\\/]/).filter(Boolean).pop() ?? ''));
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

/**
 * 按具体命令的参数语义判断是否为纯 stdin 过滤器。
 * 同一选项在不同命令中的含义不混用（如 grep 的 -e 与 head 的 -n），未知选项一律拒绝。
 */
export function isPureStdinFilter(tokens: readonly string[]): boolean {
  if (!tokens.length) {
    return false;
  }
  const form = FILTER_FORMS[normalizeCommandWord(tokens[0])];
  if (!form) {
    return false;
  }
  const optionKey = (value: string) => form.caseInsensitiveOptions ? value.toLowerCase() : value;
  const flags = new Set(form.flags.map(optionKey));
  const valueOptions = new Set(form.valueOptions.map(optionKey));
  const patternOptions = new Set((form.patternOptions ?? []).map(optionKey));
  let pending: 'pattern' | 'value' | null = null;
  let explicitPatternSeen = false;
  let positionalPatternSeen = false;

  for (const arg of tokens.slice(1)) {
    if (PURE_REDIRECTION_TOKEN.test(arg)) {
      continue;
    }
    if (pending) {
      pending = null;
      if (arg.startsWith('-') || arg.startsWith('/') || !SAFE_PATTERN_VALUE.test(arg)) {
        return false;
      }
      continue;
    }
    // 带 = / : 的选项（如 --lines=20、/c:"msgSn"）
    const eqMatch = /^(-{1,2}[A-Za-z][A-Za-z0-9-]*|\/[A-Za-z]+)([=:])(.+)$/.exec(arg);
    if (eqMatch) {
      const name = optionKey(eqMatch[1] + eqMatch[2]);
      const value = eqMatch[3];
      if (patternOptions.has(name)) {
        if (positionalPatternSeen || !SAFE_PATTERN_VALUE.test(value) || value.startsWith('-')) {
          return false;
        }
        explicitPatternSeen = true;
        continue;
      }
      if (valueOptions.has(name) && SAFE_PATTERN_VALUE.test(value)) {
        continue;
      }
      return false;
    }
    if (arg.startsWith('-') || arg.startsWith('/')) {
      const canonical = optionKey(arg);
      if (flags.has(canonical)) {
        continue;
      }
      if (patternOptions.has(canonical)) {
        if (positionalPatternSeen) {
          return false;
        }
        explicitPatternSeen = true;
        pending = 'pattern';
        continue;
      }
      if (valueOptions.has(canonical)) {
        pending = 'value';
        continue;
      }
      if (form.allowNumericShortOption && /^-\d+$/.test(arg)) {
        continue;
      }
      const attached = form.attachedValueOptions?.find(option =>
        canonical.startsWith(option) && /^\d+$/.test(canonical.slice(option.length)));
      if (attached) {
        continue;
      }
      return false;
    }
    // 已用 -e/--regexp 指定表达式后，grep 将位置参数解释为独立文件输入；
    // 无显式表达式时最多允许一个位置筛选表达式，额外位置参数一律视为文件。
    if (explicitPatternSeen || positionalPatternSeen ||
      !form.allowPositionalPattern || !SAFE_PATTERN_VALUE.test(arg)) {
      return false;
    }
    positionalPatternSeen = true;
  }
  return pending === null;
}

/** 多级管道中任一环节来源不可证明时，整条管道均不得采纳。 */
function isNeutralPipeSegment(
  segments: readonly CommandSourceSegment[],
  index: number,
  policy: ShellScriptPolicy,
): boolean {
  if (index <= 0 || segments[index - 1].opAfter !== '|') {
    return false;
  }
  let start = index - 1;
  while (start > 0 && segments[start - 1].opAfter === '|') {
    start--;
  }
  if (!isRecognizedScriptSegment(segments[start].tokens, policy)) {
    return false;
  }
  for (let j = start + 1; j <= index; j++) {
    if (!isPureStdinFilter(segments[j].tokens)) {
      return false;
    }
  }
  return true;
}

/**
 * 静态中性回显：所有参数为静态文本（无变量展开、命令替换、动态表达式）
 * 且文本本身不含正向业务结果语义。绝不执行命令或读取环境变量内容。
 */
export function isStaticNeutralEcho(tokens: readonly string[]): boolean {
  const first = normalizeCommandWord(tokens[0] ?? '');
  if (first !== 'echo' && first !== 'write-output' && first !== 'write-host') {
    return false;
  }
  const args = tokens.slice(1);
  if (!args.length) {
    return false;
  }
  if (args.some(arg => DYNAMIC_TEXT_PATTERN.test(arg) || !STATIC_NEUTRAL_WORD.test(arg))) {
    return false;
  }
  return isNeutralEchoText(args.join(' '));
}

/**
 * 统一命令来源分类：四类互斥，供输出归属门与执行段评估共用同一套证明规则。
 */
export function classifyCommandSource(
  segment: CommandSourceSegment,
  segments: readonly CommandSourceSegment[],
  index: number,
  policy: ShellScriptPolicy,
): CommandSourceClass {
  const first = normalizeCommandWord(segment.tokens[0] ?? '');
  if (NO_OUTPUT_GUARD_COMMAND.has(first) ||
    (isDirectoryOrEnvSegment(segment.tokens) && !segment.tokens.some(isPythonExecutable))) {
    return 'NEUTRAL_WRAPPER';
  }
  if (isRecognizedScriptSegment(segment.tokens, policy)) {
    return 'QUERY_SCRIPT';
  }
  if (isNeutralPipeSegment(segments, index, policy)) {
    return 'STDIN_FILTER';
  }
  return 'UNPROVEN';
}
