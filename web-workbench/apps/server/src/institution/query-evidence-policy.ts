/**
 * 查询工具分类与证据策略：按配置识别查询脚本、必要步骤脚本与 MCP 工具。
 *
 * 职责：
 * - 从场景上下文与环境变量组装 QueryEvidencePolicy：
 *   - HARNESS_INSTITUTION_QUERY_SCRIPTS：支持纯脚本名或 `脚本=字段:类型|...`（R16-2）；
 *   - HARNESS_INSTITUTION_REQUIRED_SCRIPTS：声明后续必要步骤脚本（R16-8，按实际执行状态判定）；
 * - 统一把快照工具 part（合并校验 state.content 与 state.output，R16-4）或原生事件转为 ToolObservation；
 * - 对单次工具调用进行分类，输出按调用诊断所需的 statusKind / queryRecognized 与必要步骤归属。
 */
import type {SnapshotMessage} from './result-evidence.ts';
import {
  TOOL_IGNORE_REASON,
  type EvidenceSource,
  type QueryRecognitionSource,
  type QueryRecognitionStatus,
  type ToolCallStatus,
} from './query-evidence-diagnostics.ts';
import {
  assessScriptOutput,
  classifyShellQueryCommand,
  inspectShellScriptIdentity,
  matchRequiredShellScript,
  outputHasNonZeroExit,
  type ConfiguredQueryScriptRule,
  type ScriptFieldContract,
  type ScriptFieldType,
} from './query-script-evidence.ts';
import {resolveNormalizedPath} from './query-command-source.ts';

/** 查询证据识别策略：不硬编码具体机构脚本名或业务字段名。 */
export type QueryEvidencePolicy = {
  readonly scriptIdentifiers: readonly string[];
  readonly scriptRules?: readonly ConfiguredQueryScriptRule[];
  /** R16-8：显式声明的必要步骤脚本标识（失败且未恢复时阻断任务成功）。 */
  readonly requiredScriptIdentifiers?: readonly string[];
  readonly mcpToolNames: readonly string[];
  readonly shellCommandPrefixes: readonly string[];
};

export type QueryEvidencePolicyOverrides = {
  scriptIdentifiers?: readonly string[];
  scriptRules?: readonly ConfiguredQueryScriptRule[];
  requiredScriptIdentifiers?: readonly string[];
  mcpToolNames?: readonly string[];
  shellCommandPrefixes?: readonly string[];
  env?: Record<string, string | undefined>;
};

/** 工具观测输入：outputText / exitCode 仅在内存中用于成败判定，不落库。 */
export type ToolObservation = {
  callId?: string;
  name?: unknown;
  status?: unknown;
  input?: unknown;
  outputText?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
  /** R16-11：调用所属事件或消息的时间戳（毫秒），仅用于还原真实执行顺序。 */
  observedAt?: number;
  /** R18-21：会话默认工作目录（如场景目录/子会话目录），仅用于内存路径规范化，绝不落库。 */
  defaultWorkdir?: string;
  source: EvidenceSource;
};

export type ToolClassification = {
  toolName: string;
  succeeded: boolean;
  isQuery: boolean;
  /** R18：默认零配置下确定性业务脚本已执行成功（用于区分诊断级查询证据与任务最终状态）。 */
  isBusinessExecution?: boolean;
  /** R18-22：脚本明确声明未执行查询（如 {"queryExecuted":false}）。 */
  explicitNotExecuted?: boolean;
  isEmptyQueryResult?: boolean;
  statusKind: ToolCallStatus;
  queryRecognized: QueryRecognitionStatus;
  recognitionSource: QueryRecognitionSource;
  /** 仅内存级脚本标识，用于同脚本失败/重试恢复追踪，绝不写入数据库。 */
  scriptId?: string;
  reason: string;
  /** R16-8：命中显式配置必要步骤时的规范标识（非必要步骤为 undefined）。 */
  requiredStepId?: string;
};

const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;
const SAFE_FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const VALID_FIELD_TYPES = new Set<ScriptFieldType>(['nonneg-int', 'number', 'array', 'object', 'string', 'boolean']);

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
const KNOWLEDGE_NAMESPACE_TOKENS = new Set([
  'docs', 'doc', 'wiki', 'knowledge', 'knowledgebase', 'kb', 'faq', 'manual', 'helpcenter',
  'websearch', 'web_search', 'webfetch', 'browser', 'searxng', 'tavily', 'bing', 'google',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const parseListEnv = (value: string | undefined): string[] =>
  value ? value.split(/[,;\n]/).map(item => item.trim()).filter(Boolean) : [];
const uniqueStrings = (values: readonly string[]): string[] =>
  [...new Set(values.map(value => value.trim()).filter(Boolean))].sort();

/** 解析单条 HARNESS_INSTITUTION_QUERY_SCRIPTS 配置项（兼容纯脚本名与 `脚本=字段:类型|...`）。 */
function parseScriptRule(raw: string): ConfiguredQueryScriptRule | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const eq = trimmed.indexOf('=');
  if (eq < 0) return {identifier: trimmed, resultFields: []};
  const identifier = trimmed.slice(0, eq).trim();
  if (!identifier) return null;
  const resultFields: ScriptFieldContract[] = [];
  for (const spec of trimmed.slice(eq + 1).split('|').map(item => item.trim()).filter(Boolean)) {
    const colon = spec.indexOf(':');
    const field = colon > 0 ? spec.slice(0, colon).trim() : '';
    const type = colon > 0 ? spec.slice(colon + 1).trim().toLowerCase() as ScriptFieldType : undefined;
    if (SAFE_FIELD_NAME.test(field) && type && VALID_FIELD_TYPES.has(type)) {
      resultFields.push({field, type});
    }
  }
  return {identifier, resultFields};
}

function mergeScriptRules(
  entries: readonly string[],
  explicit: readonly ConfiguredQueryScriptRule[] = [],
): ConfiguredQueryScriptRule[] {
  const byId = new Map<string, ScriptFieldContract[]>();
  const all = [...entries.flatMap(raw => { const r = parseScriptRule(raw); return r ? [r] : []; }), ...explicit];
  for (const rule of all) {
    const id = rule.identifier.trim();
    if (!id) continue;
    const list = byId.get(id) ?? [];
    for (const c of rule.resultFields) {
      if (!list.some(item => item.field === c.field && item.type === c.type)) list.push(c);
    }
    byId.set(id, list);
  }
  return [...byId.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([identifier, resultFields]) => ({identifier, resultFields}));
}

/** 从显式参数与环境变量构建策略；环境变量只在策略构建时读取一次。 */
export function buildQueryEvidencePolicy(overrides: QueryEvidencePolicyOverrides = {}): QueryEvidencePolicy {
  const env = overrides.env ?? process.env;
  const scriptRules = mergeScriptRules([
    ...parseListEnv(env.HARNESS_INSTITUTION_QUERY_SCRIPTS),
    ...(overrides.scriptIdentifiers ?? []),
  ], overrides.scriptRules);
  return {
    scriptIdentifiers: scriptRules.map(rule => rule.identifier),
    scriptRules,
    requiredScriptIdentifiers: uniqueStrings([
      ...parseListEnv(env.HARNESS_INSTITUTION_REQUIRED_SCRIPTS),
      ...(overrides.requiredScriptIdentifiers ?? []),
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

export function defaultQueryEvidencePolicy(): QueryEvidencePolicy {
  return buildQueryEvidencePolicy();
}

export function safeToolName(value: unknown): string {
  return typeof value === 'string' && SAFE_TOOL_NAME.test(value) ? value : 'unknown';
}

export function isSuccessfulToolStatus(status: unknown): boolean {
  return status === 'completed' || status === 'success';
}

function bareToolSegment(lowerToolName: string): string {
  if (!lowerToolName.includes('__')) return lowerToolName;
  const parts = lowerToolName.split('__').filter(Boolean);
  return parts[parts.length - 1] ?? lowerToolName;
}

function isConfiguredMcpTool(lowerToolName: string, policy: QueryEvidencePolicy): boolean {
  const bare = bareToolSegment(lowerToolName);
  return policy.mcpToolNames.some(cfg => cfg.toLowerCase() === lowerToolName || cfg.toLowerCase() === bare);
}

function isKnowledgeOrDocsTool(lowerToolName: string): boolean {
  return lowerToolName.split(/[_\-.:/]+/).some(part => KNOWLEDGE_NAMESPACE_TOKENS.has(part)) ||
    lowerToolName.includes('knowledge') || lowerToolName.includes('wiki');
}

function classifyDbHubTool(lowerToolName: string, policy: QueryEvidencePolicy): 'QUERY' | 'METADATA' | 'OTHER' {
  if (isConfiguredMcpTool(lowerToolName, policy)) return 'QUERY';
  const action = lowerToolName.startsWith('dbhub_')
    ? lowerToolName.slice('dbhub_'.length) : bareToolSegment(lowerToolName);
  if (action === 'execute_sql' || action === 'execute_query' || action === 'run_sql' ||
    action === 'run_query' || action === 'query' || action === 'sql_query' ||
    action.endsWith('_execute_sql') || action.endsWith('_sql_query')) return 'QUERY';
  if (action.includes('search') || action.includes('list') || action.includes('describe') ||
    action.includes('schema') || action.includes('metadata')) return 'METADATA';
  return 'OTHER';
}

function extractShellCommand(input: unknown): string {
  if (typeof input === 'string') return input;
  if (!isRecord(input)) return '';
  if (typeof input.command === 'string') return input.command;
  if (typeof input.script === 'string') return input.script;
  if (typeof input.cmd === 'string') return input.cmd;
  return '';
}

/** R18-21：读取 OpenCode 2.4.2 原生 shell.input.workdir（回退 cwd 与会话默认目录），仅内存使用。 */
function extractShellWorkdir(input: unknown, defaultWorkdir?: string): string | undefined {
  const base = defaultWorkdir?.trim() || undefined;
  if (isRecord(input)) {
    const raw = typeof input.workdir === 'string' ? input.workdir
      : typeof input.cwd === 'string' ? input.cwd : '';
    if (raw.trim()) return resolveNormalizedPath(raw, base);
  }
  return base ? resolveNormalizedPath(base) : undefined;
}

function inferToolIdentity(
  lower: string,
  rawCommand: string,
  policy: QueryEvidencePolicy,
  workdir?: string,
): {queryRecognized: QueryRecognitionStatus; recognitionSource: QueryRecognitionSource; scriptId?: string} {
  if (PREPARATION_TOOLS.has(lower) || WRITE_FILE_TOOLS.has(lower) || ORCHESTRATION_TOOLS.has(lower)) {
    return {queryRecognized: 'NO', recognitionSource: 'NONE'};
  }
  if (SHELL_TOOLS.has(lower)) return inspectShellScriptIdentity(rawCommand, policy, workdir);
  if (lower.startsWith('dbhub') || lower.includes('__dbhub')) {
    const isQuery = classifyDbHubTool(lower, policy) === 'QUERY';
    return {queryRecognized: isQuery ? 'YES' : 'NO', recognitionSource: isQuery ? 'DBHUB_SQL' : 'NONE'};
  }
  return isConfiguredMcpTool(lower, policy)
    ? {queryRecognized: 'YES', recognitionSource: 'CONFIGURED_MCP'}
    : {queryRecognized: 'NO', recognitionSource: 'NONE'};
}

/**
 * 分类单次工具调用：先判定执行状态与进程成败，再按工具类别判定查询证据与必要步骤归属。
 * OpenCode 的 executed 来源于 providerExecuted（本地正常工具恒为 false），不参与状态判定。
 */
export function classifyToolObservation(
  observation: ToolObservation,
  policy: QueryEvidencePolicy,
): ToolClassification {
  const toolName = safeToolName(observation.name);
  const lower = toolName.toLowerCase();
  const isShell = SHELL_TOOLS.has(lower);
  const rawCommand = isShell ? extractShellCommand(observation.input) : '';
  const rawWorkdir = isShell ? extractShellWorkdir(observation.input, observation.defaultWorkdir) : undefined;
  const requiredStepId = isShell
    ? matchRequiredShellScript(rawCommand, policy.requiredScriptIdentifiers) : undefined;
  const withStep = (base: ToolClassification): ToolClassification =>
    requiredStepId ? {...base, requiredStepId} : base;

  if (toolName === 'unknown') {
    return {toolName, succeeded: false, isQuery: false, statusKind: 'INCOMPLETE',
      queryRecognized: 'UNKNOWN', recognitionSource: 'NONE', reason: TOOL_IGNORE_REASON.TOOL_NAME_UNKNOWN};
  }
  const toolFailed = observation.status === 'error' || observation.status === 'failed';
  if (toolFailed || !isSuccessfulToolStatus(observation.status)) {
    const identity = inferToolIdentity(lower, rawCommand, policy, rawWorkdir);
    return withStep({
      toolName, succeeded: false, isQuery: false,
      statusKind: toolFailed ? 'FAILED' : 'INCOMPLETE',
      ...identity,
      reason: toolFailed
        ? (requiredStepId ? TOOL_IGNORE_REASON.REQUIRED_STEP_FAILED : TOOL_IGNORE_REASON.TOOL_FAILED)
        : TOOL_IGNORE_REASON.TOOL_NOT_COMPLETED,
    });
  }

  const processOk = !(typeof observation.exitCode === 'number' && observation.exitCode !== 0) &&
    !outputHasNonZeroExit(observation.outputText);

  if (PREPARATION_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO', recognitionSource: 'NONE', reason: TOOL_IGNORE_REASON.PREPARATION_ONLY};
  }
  if (WRITE_FILE_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO', recognitionSource: 'NONE', reason: TOOL_IGNORE_REASON.NON_QUERY_TOOL};
  }
  if (ORCHESTRATION_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO', recognitionSource: 'NONE', reason: TOOL_IGNORE_REASON.ORCHESTRATION_WRAPPER_ONLY};
  }
  if (!processOk) {
    const identity = inferToolIdentity(lower, rawCommand, policy, rawWorkdir);
    return withStep({
      toolName, succeeded: false, isQuery: false, statusKind: 'FAILED',
      ...identity,
      reason: requiredStepId ? TOOL_IGNORE_REASON.REQUIRED_STEP_FAILED : TOOL_IGNORE_REASON.TOOL_FAILED,
    });
  }

  if (isShell) {
    const result = classifyShellQueryCommand(
      {command: rawCommand, workdir: rawWorkdir, outputText: observation.outputText, outputTruncated: observation.outputTruncated},
      policy);
    const failedRequired = Boolean(requiredStepId && !result.succeeded);
    return withStep({
      toolName, ...result,
      statusKind: result.succeeded ? 'SUCCEEDED' : 'FAILED',
      reason: failedRequired ? TOOL_IGNORE_REASON.REQUIRED_STEP_FAILED : result.reason,
    });
  }

  if (lower.startsWith('dbhub') || lower.includes('__dbhub')) {
    const kind = classifyDbHubTool(lower, policy);
    const isQuery = kind === 'QUERY';
    return {
      toolName, succeeded: true, isQuery, ...(isQuery ? {isBusinessExecution: true} : {}),
      statusKind: 'SUCCEEDED',
      queryRecognized: isQuery ? 'YES' : 'NO',
      recognitionSource: isQuery ? 'DBHUB_SQL' : 'NONE',
      reason: isQuery ? 'QUERY_RECOGNIZED'
        : kind === 'METADATA' ? TOOL_IGNORE_REASON.METADATA_LOOKUP_ONLY : TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY,
    };
  }
  if (isConfiguredMcpTool(lower, policy)) {
    return {toolName, succeeded: true, isQuery: true, isBusinessExecution: true, statusKind: 'SUCCEEDED',
      queryRecognized: 'YES', recognitionSource: 'CONFIGURED_MCP', reason: 'QUERY_RECOGNIZED'};
  }
  return {
    toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
    queryRecognized: 'NO', recognitionSource: 'NONE',
    reason: isKnowledgeOrDocsTool(lower) ? TOOL_IGNORE_REASON.MCP_KNOWLEDGE_RETRIEVAL : TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY,
  };
}

function extractContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts = content.flatMap(item =>
    isRecord(item) && item.type === 'text' && typeof item.text === 'string' && item.text.trim()
      ? [item.text] : []);
  return texts.length ? texts.join('\n') : undefined;
}

/** R16-4：合并读取 state.content 与 state.output；任一处含明确失败/非零退出优先保留失败语义。 */
function resolveToolOutputText(content: unknown, rawOutput: unknown): string | undefined {
  const contentText = extractContentText(content);
  const outputText = typeof rawOutput === 'string' && rawOutput.trim() ? rawOutput : undefined;
  if (!contentText) return outputText;
  if (!outputText || contentText.trim() === outputText.trim()) return contentText;
  if (outputHasNonZeroExit(contentText) || assessScriptOutput(contentText).kind === 'EXPLICIT_FAILURE') {
    return contentText;
  }
  if (outputHasNonZeroExit(outputText) || assessScriptOutput(outputText).kind === 'EXPLICIT_FAILURE') {
    return outputText;
  }
  return `${outputText}\n${contentText}`;
}

function readOutputTruncatedFlag(...sources: Array<Record<string, unknown> | undefined>): boolean {
  return sources.some(source => Boolean(source) &&
    (source!.truncated === true || source!.outputTruncated === true));
}

function extractExitCode(source: Record<string, unknown> | undefined): number | null | undefined {
  if (!source) return undefined;
  const raw = source.exitCode ?? source.exit;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** 把快照工具 part 转换为统一观测输入（兼容 OpenCode 2.4.x 的 name/id 与旧夹具的 tool/callID）。 */
export function observationFromToolPart(
  part: NonNullable<SnapshotMessage['content']>[number],
  source: EvidenceSource,
): ToolObservation {
  const raw = part as unknown as Record<string, unknown>;
  const state = isRecord(raw.state) ? raw.state : {};
  const metadata = isRecord(state.metadata) ? state.metadata : undefined;
  return {
    callId: typeof raw.callID === 'string' ? raw.callID : typeof raw.id === 'string' ? raw.id : undefined,
    name: typeof raw.name === 'string' ? raw.name : typeof raw.tool === 'string' ? raw.tool : undefined,
    status: state.status ?? raw.status,
    input: state.input !== undefined ? state.input : raw.input,
    outputText: resolveToolOutputText(state.content, state.output),
    outputTruncated: readOutputTruncatedFlag(metadata, state, raw),
    exitCode: extractExitCode(metadata) ?? (typeof raw.exitCode === 'number' ? raw.exitCode : undefined),
    source,
  };
}

export function observationFromNativeEvent(event: {
  toolName?: string;
  toolCallId?: string;
  toolInput?: unknown;
  toolOutputText?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
  created?: number;
  status: string;
}, source: EvidenceSource = 'EVENT'): ToolObservation {
  return {
    callId: event.toolCallId,
    name: event.toolName,
    status: event.status,
    input: event.toolInput,
    outputText: event.toolOutputText,
    outputTruncated: event.outputTruncated,
    exitCode: event.exitCode ?? undefined,
    observedAt: typeof event.created === 'number' && Number.isFinite(event.created) ? event.created : undefined,
    source,
  };
}

export function textFromEventContent(content: unknown): string | undefined {
  return extractContentText(content);
}
