/**
 * 业务查询证据识别与证据归属（R14-1 / R14-2 / R14-3）。
 *
 * 业务背景：
 * - 内网机构排查既可能使用 DBHub，也可能通过 bash/shell/PowerShell 调用内部 Python 查询脚本、
 *   自定义 MCP 工具或由主 Agent 委派 Subagent 执行查询。
 * - 旧实现按固定前缀匹配工具名，导致「页面正常执行、接口落 UNKNOWN(QUERY_EVIDENCE_MISSING)」；
 *   同时不能反过来把所有 Shell/MCP 成功调用都当作业务查询，否则会放松 R14-4 安全约束。
 *
 * 设计原则（Java 阅读提示，可类比纯函数 Strategy + 每轮聚合器）：
 * 1. 本模块纯内存计算，不访问 SQLite、文件系统或网络；只在内存中短暂查看工具 input/output
 *    用于判断是否属于查询脚本及脚本是否真正执行成功，绝不把命令行参数或输出写入诊断。
 * 2. 工具执行状态与工具语义分开判断：先判断是否成功完成且实际执行，再判断是否业务查询。
 * 3. 查询证据按调用 ID 归属当前轮次/当前主会话或经核验的子会话，支持 EVENT、SNAPSHOT、SUBAGENT 三种来源。
 * 4. 证据聚合结果直接产出 R14-3 要求的七个结构化诊断字段，供状态机与任务管理页复用。
 */
import type {SnapshotMessage} from './result-evidence.ts';

/** 证据来源：原生事件、主会话快照或经归属验证的子会话。 */
export type EvidenceSource = 'EVENT' | 'SNAPSHOT' | 'SUBAGENT';

/** 未采纳工具的诊断条目（只含固定工具名与原因码，不含参数）。 */
export type IgnoredToolDiagnostic = {
  name: string;
  reason: string;
};

/** R14-3 要求的结构化证据诊断。 */
export type QueryEvidenceDiagnostics = {
  observedTools: string[];
  successfulTools: string[];
  recognizedQueryTools: string[];
  ignoredTools: IgnoredToolDiagnostic[];
  evidenceSource: EvidenceSource[];
  evidenceCount: number;
  rejectionReason: string;
};

/** 查询证据识别策略：由场景/执行上下文与环境配置组装，不硬编码具体机构脚本名。 */
export type QueryEvidencePolicy = {
  /** 显式配置的业务查询脚本标识（文件名或路径后缀，支持省略 .py）。 */
  readonly scriptIdentifiers: readonly string[];
  /** 显式配置的业务查询 MCP 工具名称（支持完整名或 __ 后的裸工具名）。 */
  readonly mcpToolNames: readonly string[];
  /** 显式配置的只读业务查询命令前缀（按命令开头匹配）。 */
  readonly shellCommandPrefixes: readonly string[];
};

export type QueryEvidencePolicyOverrides = {
  scriptIdentifiers?: readonly string[];
  mcpToolNames?: readonly string[];
  shellCommandPrefixes?: readonly string[];
  /** 可注入环境变量来源，便于单元测试隔离 process.env。 */
  env?: Record<string, string | undefined>;
};

function parseListEnv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value.split(/[,;\n]/).map(item => item.trim()).filter(Boolean);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))].sort();
}

/** 从显式参数与环境变量构建策略；环境变量只在策略构建时读取一次。 */
export function buildQueryEvidencePolicy(overrides: QueryEvidencePolicyOverrides = {}): QueryEvidencePolicy {
  const env = overrides.env ?? process.env;
  return {
    scriptIdentifiers: uniqueStrings([
      ...parseListEnv(env.HARNESS_INSTITUTION_QUERY_SCRIPTS),
      ...(overrides.scriptIdentifiers ?? []),
    ]),
    mcpToolNames: uniqueStrings([
      ...parseListEnv(env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS),
      ...(overrides.mcpToolNames ?? []),
    ]),
    shellCommandPrefixes: uniqueStrings([
      ...parseListEnv(env.HARNESS_INSTITUTION_QUERY_COMMANDS),
      ...(overrides.shellCommandPrefixes ?? []),
    ]),
  };
}

/** 默认策略每次按需读取当前环境配置，供状态机单测与恢复路径兜底使用。 */
export function defaultQueryEvidencePolicy(): QueryEvidencePolicy {
  return buildQueryEvidencePolicy();
}

/**
 * 工具观测输入（来自快照工具 part 或原生工具事件，统一转换为该结构）。
 * outputText / exitCode 只在内存中用于脚本成败判定，不进入任何诊断输出。
 */
export type ToolObservation = {
  callId?: string;
  name?: unknown;
  status?: unknown;
  input?: unknown;
  outputText?: string;
  exitCode?: number | null;
  executed?: boolean;
  source: EvidenceSource;
};

export type ToolClassification = {
  toolName: string;
  succeeded: boolean;
  isQuery: boolean;
  /** 未采纳时的原因码（isQuery=true 时为 'QUERY_RECOGNIZED'）。 */
  reason: string;
};

export const TOOL_IGNORE_REASON = {
  PREPARATION_ONLY: 'PREPARATION_ONLY',
  NON_QUERY_TOOL: 'NON_QUERY_TOOL',
  DIRECTORY_OR_FILE_READ: 'DIRECTORY_OR_FILE_READ',
  QUERY_SCRIPT_NOT_RECOGNIZED: 'QUERY_SCRIPT_NOT_RECOGNIZED',
  SCRIPT_HELP_ONLY: 'SCRIPT_HELP_ONLY',
  QUERY_SCRIPT_EXECUTION_FAILED: 'QUERY_SCRIPT_EXECUTION_FAILED',
  TOOL_FAILED: 'TOOL_FAILED',
  TOOL_NOT_COMPLETED: 'TOOL_NOT_COMPLETED',
  TOOL_NOT_EXECUTED: 'TOOL_NOT_EXECUTED',
  MCP_TOOL_NOT_QUERY: 'MCP_TOOL_NOT_QUERY',
  METADATA_LOOKUP_ONLY: 'METADATA_LOOKUP_ONLY',
  ORCHESTRATION_WRAPPER_ONLY: 'ORCHESTRATION_WRAPPER_ONLY',
  TOOL_NAME_UNKNOWN: 'TOOL_NAME_UNKNOWN',
} as const;

const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;

/** 只读准备或文件修改类内建工具：即使成功也不代表查询了业务数据。 */
const PREPARATION_TOOLS = new Set([
  'skill', 'read', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'question',
  'todo', 'todowrite', 'todoread', 'todo_write', 'todo_read', 'lsp', 'diagnostics',
]);
const WRITE_FILE_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'patch', 'apply_patch', 'applypatch', 'notebookedit',
]);
const SHELL_TOOLS = new Set([
  'bash', 'shell', 'powershell', 'pwsh', 'cmd', 'cmd.exe', 'sh', 'zsh', 'terminal', 'bash_shell',
]);
const ORCHESTRATION_TOOLS = new Set([
  'task', 'subagent', 'sub_agent', 'agent', 'delegate', 'spawn_agent', 'handoff', 'execute',
]);

/** Shell 普通目录/文件查看或环境探测命令（含 Windows PowerShell/CMD 别名）。 */
const READ_ONLY_SHELL_COMMAND = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'more', 'less', 'head', 'tail', 'find', 'tree',
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'sls', 'findstr',
  'echo', 'write-output', 'cd', 'chdir', 'whoami', 'env', 'printenv', 'which', 'where',
  'where.exe', 'stat', 'get-location', 'gl', 'clear', 'cls',
]);

const QUERY_SCRIPT_WORDS = new Set([
  'query', 'search', 'fetch', 'inspect', 'trace', 'lookup',
]);
const MCP_QUERY_VERB =
  /(?:^|[_\-.])(?:query|select|search|fetch|find|lookup|trace|inspect)(?:[_\-.]|$)/i;
const MCP_MUTATION_VERB =
  /(?:^|[_\-.])(?:insert|update|delete|drop|create|write|edit|save|put|post|send|submit|approve|reject|cancel|exec|execute(?![_\-.](?:sql|query)(?:[_\-.]|$))|run|shell|command)(?:[_\-.]|$)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 工具名规范化：仅允许固定标识字符，异常名称统一标记 unknown，避免把参数或文本带进诊断。 */
export function safeToolName(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_TOOL_NAME.test(value)) {
    return 'unknown';
  }
  return value;
}

function lowerName(name: string): string {
  return name.toLowerCase();
}

/** 判断工具执行状态是否属于「已完成且成功」（兼容 OpenCode 2.x completed 与旧版 success）。 */
export function isSuccessfulToolStatus(status: unknown): boolean {
  return status === 'completed' || status === 'success';
}

function isFailedToolStatus(status: unknown): boolean {
  return status === 'error' || status === 'failed';
}

/** 提取 MCP 工具的裸工具名（支持 mcp__server__tool 以及 server__tool）。 */
function bareToolSegment(toolName: string): string {
  const lower = lowerName(toolName);
  if (lower.includes('__')) {
    const parts = lower.split('__').filter(Boolean);
    return parts[parts.length - 1] ?? lower;
  }
  return lower;
}

function isConfiguredMcpTool(toolName: string, policy: QueryEvidencePolicy): boolean {
  const full = lowerName(toolName);
  const bare = bareToolSegment(toolName);
  return policy.mcpToolNames.some(configured => {
    const target = lowerName(configured);
    return target === full || target === bare;
  });
}

/** DBHub 业务查询工具：execute_sql / query 等；search_objects 等表结构检索属于元数据准备。 */
function classifyDbHubTool(toolName: string, policy: QueryEvidencePolicy):
  'QUERY' | 'METADATA' | 'OTHER' {
  const lower = lowerName(toolName);
  if (isConfiguredMcpTool(toolName, policy)) {
    return 'QUERY';
  }
  const action = lower.startsWith('dbhub_') ? lower.slice('dbhub_'.length) : bareToolSegment(lower);
  if (action === 'execute_sql' || action === 'execute_query' || action === 'run_sql' ||
    action === 'run_query' || action === 'query' || action === 'sql_query' ||
    action.endsWith('_execute_sql') || action.endsWith('_sql_query')) {
    return 'QUERY';
  }
  if (action.includes('search') || action.includes('list') || action.includes('describe') ||
    action.includes('schema') || action.includes('metadata')) {
    return 'METADATA';
  }
  return 'OTHER';
}

/**
 * 按 shell 分隔符（`&&`、`||`、`;`、`|`）在引号外切分命令段，并逐段切分 token。
 * 单个 `&` 不切分，以兼容 PowerShell 调用运算符 `& python ...` 与重定向 `2>&1`。
 * 仅用于内存识别查询脚本，token 与命令原文绝不写入日志。
 */
function splitCommandSegments(command: string): Array<{text: string; tokens: string[]}> {
  const rawSegments: string[] = [];
  let current = '';
  let quote: string | undefined;
  const pushSegment = () => {
    if (current.trim()) {
      rawSegments.push(current.trim());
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
    if (ch === ';' || ch === '|' || (ch === '&' && command[i + 1] === '&')) {
      pushSegment();
      if ((ch === '|' && command[i + 1] === '|') || (ch === '&' && command[i + 1] === '&')) {
        i++;
      }
      continue;
    }
    current += ch;
  }
  pushSegment();

  return rawSegments.map(text => {
    const tokens: string[] = [];
    let token = '';
    let q: string | undefined;
    for (const ch of text) {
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
    return {text, tokens: normalized};
  }).filter(segment => segment.tokens.length > 0);
}

function basenameKeepCase(pathValue: string): string {
  const normalized = pathValue.replace(/\\/g, '/');
  return normalized.split('/').filter(Boolean).pop() ?? '';
}

function basenameLower(pathValue: string): string {
  return basenameKeepCase(pathValue).toLowerCase();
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
  const base = basenameLower(token).replace(/\.exe$/, '');
  return /^python(?:3(?:\.\d+)?|w)?$/.test(base) || base === 'py';
}

/**
 * 从 Shell 命令 token 中定位 Python 业务脚本入口。
 * 跳过常见虚拟环境包装器（uv run / poetry run / conda run）与解释器只读参数。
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

/** 判断脚本输出是否在进程退出码为 0 的情况下仍报告了脚本级执行失败。 */
function scriptOutputIndicatesFailure(outputText: string | undefined): boolean {
  if (!outputText) {
    return false;
  }
  if (outputText.includes('Traceback (most recent call last)')) {
    return true;
  }
  const trimmed = outputText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && trimmed.length <= 65536) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        if (parsed.success === false || parsed.ok === false || parsed.status === 'error') {
          return true;
        }
      }
    } catch {
      // 非完整 JSON 文本不据此判失败，交给业务契约层处理。
    }
  }
  return false;
}

/** 从命令行文本中检查非零退出码提示（OpenCode bash 工具常在文本末尾追加 Exit code: N）。 */
function outputHasNonZeroExit(outputText: string | undefined): boolean {
  if (!outputText) {
    return false;
  }
  return /(?:^|\n)\s*Exit code:\s*[1-9]\d*\s*$/m.test(outputText) ||
    /exited with (?:code|status)\s+[1-9]\d*/i.test(outputText);
}

/**
 * 分类单次工具调用：先判定是否成功完成，再判定是否属于业务查询。
 * 分类顺序是安全边界：准备工具、写文件工具、Shell 非查询命令、无查询语义的 MCP 全部落 IGNORED。
 */
export function classifyToolObservation(
  observation: ToolObservation,
  policy: QueryEvidencePolicy,
): ToolClassification {
  const toolName = safeToolName(observation.name);
  const lower = lowerName(toolName);

  if (toolName === 'unknown') {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_NAME_UNKNOWN};
  }

  const succeeded = observation.executed !== false &&
    isSuccessfulToolStatus(observation.status) &&
    !(typeof observation.exitCode === 'number' && observation.exitCode !== 0) &&
    !outputHasNonZeroExit(observation.outputText);

  if (observation.executed === false) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_NOT_EXECUTED};
  }
  if (isFailedToolStatus(observation.status)) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
  }
  if (!isSuccessfulToolStatus(observation.status)) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_NOT_COMPLETED};
  }

  // 1. 明确非查询的内建工具与编排包装器。
  if (PREPARATION_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, reason: TOOL_IGNORE_REASON.PREPARATION_ONLY};
  }
  if (WRITE_FILE_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, reason: TOOL_IGNORE_REASON.NON_QUERY_TOOL};
  }
  if (ORCHESTRATION_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, reason: TOOL_IGNORE_REASON.ORCHESTRATION_WRAPPER_ONLY};
  }

  // 2. Shell / bash / PowerShell：必须命中已识别的 Python 查询脚本或显式配置的查询命令。
  if (SHELL_TOOLS.has(lower)) {
    // 区分两类失败：进程非零退出/显式非零退出码属于工具执行失败（TOOL_FAILED）；
    // 进程退出码 0 但脚本输出 Traceback / success:false 属于「假成功」（QUERY_SCRIPT_EXECUTION_FAILED）。
    if (typeof observation.exitCode === 'number' && observation.exitCode !== 0 ||
      outputHasNonZeroExit(observation.outputText)) {
      return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
    }
    if (scriptOutputIndicatesFailure(observation.outputText)) {
      return {toolName, succeeded: false, isQuery: false,
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED};
    }
    const input = isRecord(observation.input) ? observation.input : undefined;
    const rawCommand = typeof observation.input === 'string' ? observation.input :
      typeof input?.command === 'string' ? input.command :
      typeof input?.script === 'string' ? input.script :
      typeof input?.cmd === 'string' ? input.cmd : '';
    const trimmedCommand = rawCommand.trim();
    if (!trimmedCommand) {
      return {toolName, succeeded, isQuery: false,
        reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED};
    }
    // 逐段评估命令（支持 `cd 目录 && python query_xxx.py`、管道后接 `head`/`Select-Object` 截断输出）：
    // 跳过纯目录切换/只读查看段，只要存在一段明确的业务查询脚本即认定为查询。
    const segments = splitCommandSegments(trimmedCommand);
    const workSegments = segments.filter(segment => {
      const cmd = basenameLower(segment.tokens[0] ?? '').replace(/\.exe$/, '');
      return !READ_ONLY_SHELL_COMMAND.has(cmd);
    });
    if (!workSegments.length) {
      return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.DIRECTORY_OR_FILE_READ};
    }
    let specificIgnoreReason: string = TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED;
    for (const segment of workSegments) {
      const result = classifyShellTokens(
        segment.tokens, segment.text, policy, toolName, succeeded, observation);
      if (result.isQuery) {
        return result;
      }
      if (result.reason !== TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED) {
        specificIgnoreReason = result.reason;
      }
    }
    return {toolName, succeeded, isQuery: false, reason: specificIgnoreReason};
  }

  // 3. DBHub：区分业务数据查询与表结构元数据检索。
  if (lower.startsWith('dbhub') || lower.includes('__dbhub')) {
    const kind = classifyDbHubTool(toolName, policy);
    if (kind === 'QUERY' && succeeded) {
      return {toolName, succeeded, isQuery: true, reason: 'QUERY_RECOGNIZED'};
    }
    return {toolName, succeeded, isQuery: false,
      reason: kind === 'METADATA' ? TOOL_IGNORE_REASON.METADATA_LOOKUP_ONLY : TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY};
  }

  // 4. 自定义 MCP / 业务查询工具：显式配置优先；否则要求工具段含明确查询动词且不含写操作动词。
  if (!succeeded) {
    return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
  }
  if (isConfiguredMcpTool(toolName, policy)) {
    return {toolName, succeeded, isQuery: true, reason: 'QUERY_RECOGNIZED'};
  }
  const bare = bareToolSegment(toolName);
  if (MCP_QUERY_VERB.test(bare) && !MCP_MUTATION_VERB.test(bare)) {
    return {toolName, succeeded, isQuery: true, reason: 'QUERY_RECOGNIZED'};
  }
  return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY};
}

function classifyShellTokens(
  tokens: readonly string[],
  fullCommand: string,
  policy: QueryEvidencePolicy,
  toolName: string,
  succeeded: boolean,
  observation: ToolObservation,
): ToolClassification {
  const firstToken = basenameLower(tokens[0] ?? '').replace(/\.exe$/, '');
  if (READ_ONLY_SHELL_COMMAND.has(firstToken)) {
    return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.DIRECTORY_OR_FILE_READ};
  }
  const scriptArg = findPythonScriptArgument(tokens);
  if (scriptArg) {
    if (tokens.includes('--help') || tokens.includes('-h')) {
      return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.SCRIPT_HELP_ONLY};
    }
    const matched = scriptArg.kind === 'module'
      ? policy.scriptIdentifiers.some(id => id.replace(/\\/g, '/').toLowerCase() === scriptArg.value.toLowerCase())
      : (matchesScriptIdentifier(scriptArg.value, policy.scriptIdentifiers) ||
        hasQueryScriptName(basenameKeepCase(scriptArg.value)));
    if (matched) {
      if (scriptOutputIndicatesFailure(observation.outputText)) {
        return {toolName, succeeded: false, isQuery: false,
          reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED};
      }
      return {toolName, succeeded: true, isQuery: true, reason: 'QUERY_RECOGNIZED'};
    }
  }
  const configuredPrefixMatch = policy.shellCommandPrefixes.some(prefix =>
    prefix.trim() && fullCommand.startsWith(prefix.trim()));
  if (configuredPrefixMatch) {
    return {toolName, succeeded: true, isQuery: true, reason: 'QUERY_RECOGNIZED'};
  }
  return {toolName, succeeded, isQuery: false,
    reason: TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED};
}

/** 从消息 part 的 state.content 提取有限长度文本（仅内存判定脚本成败，不入库）。 */
function extractContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts = content.flatMap(item =>
    isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []);
  return texts.length ? texts.join('\n').slice(0, 8000) : undefined;
}

function extractExitCode(source: Record<string, unknown> | undefined): number | null | undefined {
  if (!source) {
    return undefined;
  }
  const raw = source.exitCode ?? source.exit;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** 把快照工具 part 转换为统一观测输入（同时兼容真实 OpenCode 的 name/id 与旧测试的 tool/callID）。 */
export function observationFromToolPart(
  part: NonNullable<SnapshotMessage['content']>[number],
  source: EvidenceSource,
): ToolObservation {
  const raw = part as unknown as Record<string, unknown>;
  const state = isRecord(raw.state) ? raw.state : {};
  const metadata = isRecord(state.metadata) ? state.metadata : undefined;
  const input = state.input !== undefined ? state.input : raw.input;
  const outputText = extractContentText(state.content) ??
    (typeof state.output === 'string' ? state.output : undefined);
  const exitCode = extractExitCode(metadata) ??
    (typeof raw.exitCode === 'number' ? raw.exitCode : undefined);
  const executed = typeof raw.executed === 'boolean' ? raw.executed :
    typeof state.executed === 'boolean' ? state.executed : undefined;
  return {
    callId: typeof raw.callID === 'string' ? raw.callID :
      typeof raw.id === 'string' ? raw.id : undefined,
    name: typeof raw.name === 'string' ? raw.name :
      typeof raw.tool === 'string' ? raw.tool : undefined,
    status: state.status ?? raw.status,
    input,
    outputText,
    exitCode,
    executed,
    source,
  };
}

/**
 * 从原生工具事件提取观测输入；name 由调用方（状态机内按 callId 跟踪 input.started/called）补全。
 * content 仅用于内存判定脚本输出是否失败，绝不传给诊断落库。
 */
export function observationFromNativeEvent(event: {
  toolName?: string;
  toolCallId?: string;
  toolInput?: unknown;
  toolOutputText?: string;
  exitCode?: number | null;
  executed?: boolean;
  status: string;
}, source: EvidenceSource = 'EVENT'): ToolObservation {
  return {
    callId: event.toolCallId,
    name: event.toolName,
    status: event.status,
    input: event.toolInput,
    outputText: event.toolOutputText,
    exitCode: event.exitCode ?? undefined,
    executed: event.executed,
    source,
  };
}

/** 从工具事件 data.content 提取纯文本供内存判定（不写入事件日志）。 */
export function textFromEventContent(content: unknown): string | undefined {
  return extractContentText(content);
}

type RecordEntry = {
  key: string;
  priority: number;
  classification: ToolClassification;
  source: EvidenceSource;
};

const SOURCE_PRIORITY: Record<EvidenceSource, number> = {
  EVENT: 1,
  SNAPSHOT: 2,
  SUBAGENT: 3,
};

/**
 * 单轮工具证据聚合器：合并事件流、主会话快照与已验证子会话快照。
 * - 同一 callId 在事件与快照中重复出现时只计一条证据，来源标签合并记录；
 * - 同一调用键合并时以信息更完整的快照/子会话快照分类为准，避免事件缺 input 误判为未识别；
 * - 快照每次按当前完整消息重建，工具从 running 变为 completed 后旧中间状态不会残留；
 * - 状态机只持有本聚合器，不直接堆叠工具分类细节。
 */
export class ToolEvidenceAccumulator {
  private readonly policy: QueryEvidencePolicy;
  private eventRecords = new Map<string, RecordEntry>();
  private snapshotRecords = new Map<string, RecordEntry>();
  private subagentRecords = new Map<string, RecordEntry>();

  constructor(policy: QueryEvidencePolicy = defaultQueryEvidencePolicy()) {
    this.policy = policy;
  }

  reset(): void {
    this.eventRecords.clear();
    this.snapshotRecords.clear();
    this.subagentRecords.clear();
  }

  private static keyOf(observation: ToolObservation, scope = ''): string {
    const name = safeToolName(observation.name);
    const id = observation.callId?.trim();
    const prefix = scope ? `${scope}:` : '';
    return id ? `${prefix}id:${id}` : `${prefix}name:${name}`;
  }

  recordEvent(observation: ToolObservation, scope = ''): void {
    const classification = classifyToolObservation(observation, this.policy);
    const key = ToolEvidenceAccumulator.keyOf(observation, scope);
    const previous = this.eventRecords.get(key);
    this.eventRecords.set(key, {
      key,
      priority: SOURCE_PRIORITY.EVENT,
      classification,
      // 事件先记录工具名（input.started/called）后收到 success 时，保留已知的工具输入。
      source: observation.source,
      ...(previous?.classification.isQuery && !classification.isQuery &&
        classification.reason === TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED &&
        !observation.input
        ? {classification: previous.classification}
        : {}),
    });
  }

  /** 重建主会话快照观测；投递基线之前或明显早于投递时间的 assistant 消息一律排除。 */
  recordSnapshot(
    messages: readonly SnapshotMessage[],
    baselineMessageIds: ReadonlySet<string>,
    submittedAt?: number,
    timeSkewMs = 2000,
  ): void {
    const next = new Map<string, RecordEntry>();
    for (const message of messages) {
      if (message.type !== 'assistant' || (message.id && baselineMessageIds.has(message.id)) ||
        (submittedAt !== undefined && typeof message.time?.created === 'number' &&
          message.time.created < submittedAt - timeSkewMs)) {
        continue;
      }
      for (const part of message.content ?? []) {
        if (part.type !== 'tool') {
          continue;
        }
        const observation = observationFromToolPart(part, 'SNAPSHOT');
        const classification = classifyToolObservation(observation, this.policy);
        const key = ToolEvidenceAccumulator.keyOf(observation);
        next.set(key, {key, priority: SOURCE_PRIORITY.SNAPSHOT, classification, source: 'SNAPSHOT'});
      }
    }
    this.snapshotRecords = next;
  }

  /** 追加某个已验证子会话的快照观测；只归属本子会话消息。 */
  recordSubagentSnapshot(
    childSessionID: string,
    messages: readonly SnapshotMessage[],
    submittedAt: number,
    timeSkewMs: number,
  ): void {
    for (const message of messages) {
      if (message.type !== 'assistant' ||
        (typeof message.time?.created === 'number' &&
          message.time.created < submittedAt - timeSkewMs)) {
        continue;
      }
      for (const part of message.content ?? []) {
        if (part.type !== 'tool') {
          continue;
        }
        const observation = observationFromToolPart(part, 'SUBAGENT');
        const classification = classifyToolObservation(observation, this.policy);
        const key = ToolEvidenceAccumulator.keyOf(observation, `sub:${childSessionID}`);
        this.subagentRecords.set(key, {
          key, priority: SOURCE_PRIORITY.SUBAGENT, classification, source: 'SUBAGENT',
        });
      }
    }
  }

  /** 子会话每轮轮询前清理旧子会话快照记录，避免子会话已撤回的工具状态残留。 */
  beginSubagentRefresh(): void {
    this.subagentRecords = new Map();
  }

  /** 汇总去重后的证据与 R14-3 诊断。 */
  summarize(): {hasCompletedQueryTool: boolean; queryToolNames: string[]; diagnostics: QueryEvidenceDiagnostics} {
    const merged = new Map<string, {classification: ToolClassification; priority: number; sources: Set<EvidenceSource>}>();

    const mergeEntry = (entry: RecordEntry) => {
      const existing = merged.get(entry.key);
      if (existing) {
        existing.sources.add(entry.source);
        if (entry.priority >= existing.priority) {
          existing.classification = entry.classification;
          existing.priority = entry.priority;
        }
      } else {
        merged.set(entry.key, {
          classification: entry.classification,
          priority: entry.priority,
          sources: new Set([entry.source]),
        });
      }
    };
    for (const entry of this.eventRecords.values()) {
      mergeEntry(entry);
    }
    for (const entry of this.snapshotRecords.values()) {
      mergeEntry(entry);
    }
    for (const entry of this.subagentRecords.values()) {
      mergeEntry(entry);
    }

    const observed = new Set<string>();
    const successful = new Set<string>();
    const recognized = new Set<string>();
    const ignoredMap = new Map<string, IgnoredToolDiagnostic>();
    const sources = new Set<EvidenceSource>();
    let evidenceCount = 0;

    for (const {classification, sources: entrySources} of merged.values()) {
      observed.add(classification.toolName);
      if (classification.succeeded) {
        successful.add(classification.toolName);
      }
      if (classification.isQuery) {
        evidenceCount++;
        recognized.add(classification.toolName);
        for (const src of entrySources) {
          sources.add(src);
        }
      } else {
        const ignoredKey = classification.toolName + ':' + classification.reason;
        if (!ignoredMap.has(ignoredKey)) {
          ignoredMap.set(ignoredKey, {name: classification.toolName, reason: classification.reason});
        }
      }
    }

    const evidenceSource = (['EVENT', 'SNAPSHOT', 'SUBAGENT'] as const).filter(src => sources.has(src));
    return {
      hasCompletedQueryTool: evidenceCount > 0,
      queryToolNames: [...recognized].sort(),
      diagnostics: {
        observedTools: [...observed].sort(),
        successfulTools: [...successful].sort(),
        recognizedQueryTools: [...recognized].sort(),
        ignoredTools: [...ignoredMap.values()],
        evidenceSource,
        evidenceCount,
        rejectionReason: evidenceCount > 0 ? 'NONE' : 'QUERY_EVIDENCE_MISSING',
      },
    };
  }
}

/** 从已落库的事件 detail 文本还原查询证据诊断；非合法结构返回 null，绝不抛错。 */
export function parseQueryEvidenceDiagnostics(detail: unknown): QueryEvidenceDiagnostics | null {
  if (typeof detail !== 'string' || !detail.startsWith('{')) {
    return null;
  }
  try {
    const parsed = JSON.parse(detail) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.observedTools) ||
      !Array.isArray(parsed.successfulTools) || !Array.isArray(parsed.recognizedQueryTools) ||
      !Array.isArray(parsed.ignoredTools) || !Array.isArray(parsed.evidenceSource) ||
      typeof parsed.evidenceCount !== 'number' || typeof parsed.rejectionReason !== 'string') {
      return null;
    }
    const strings = (list: unknown[]): string[] => list.filter((item): item is string => typeof item === 'string');
    return {
      observedTools: strings(parsed.observedTools),
      successfulTools: strings(parsed.successfulTools),
      recognizedQueryTools: strings(parsed.recognizedQueryTools),
      ignoredTools: parsed.ignoredTools.flatMap(item =>
        isRecord(item) && typeof item.name === 'string' && typeof item.reason === 'string'
          ? [{name: item.name, reason: item.reason}] : []),
      evidenceSource: strings(parsed.evidenceSource).filter(
        (src): src is EvidenceSource => src === 'EVENT' || src === 'SNAPSHOT' || src === 'SUBAGENT'),
      evidenceCount: parsed.evidenceCount,
      rejectionReason: parsed.rejectionReason,
    };
  } catch {
    return null;
  }
}

/**
 * 序列化 R14-3 诊断 JSON：长度始终控制在 limit 以内且保证 JSON 完整可解析，
 * 避免 appendEvent 的 1024 字符截断把诊断 JSON 切成半截。
 */
export function serializeQueryEvidenceDiagnostics(
  diagnostics: QueryEvidenceDiagnostics,
  limit = 960,
): string {
  const compact: QueryEvidenceDiagnostics = {
    ...diagnostics,
    observedTools: diagnostics.observedTools.slice(0, 20).map(name => name.slice(0, 48)),
    successfulTools: diagnostics.successfulTools.slice(0, 20).map(name => name.slice(0, 48)),
    recognizedQueryTools: diagnostics.recognizedQueryTools.slice(0, 20).map(name => name.slice(0, 48)),
    ignoredTools: diagnostics.ignoredTools.slice(0, 16).map(item => ({
      name: item.name.slice(0, 32),
      reason: item.reason.slice(0, 36),
    })),
  };
  let text = JSON.stringify(compact);
  while (text.length > limit) {
    if (compact.ignoredTools.length > 4) {
      compact.ignoredTools = compact.ignoredTools.slice(0, Math.ceil(compact.ignoredTools.length / 2));
    } else if (compact.observedTools.length > 8 || compact.successfulTools.length > 8) {
      compact.observedTools = compact.observedTools.slice(0, Math.ceil(compact.observedTools.length / 2));
      compact.successfulTools = compact.successfulTools.slice(0, Math.ceil(compact.successfulTools.length / 2));
    } else if (compact.recognizedQueryTools.length > 6) {
      compact.recognizedQueryTools = compact.recognizedQueryTools.slice(0, Math.ceil(compact.recognizedQueryTools.length / 2));
    } else {
      break;
    }
    text = JSON.stringify(compact);
  }
  return text;
}
