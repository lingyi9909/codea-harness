/**
 * 查询工具分类与证据策略：按配置识别查询脚本与 MCP 工具。
 *
 * 职责：
 * - 从场景执行上下文与环境变量组装查询证据策略（QueryEvidencePolicy），
 *   兼容原有 HARNESS_INSTITUTION_QUERY_SCRIPTS 纯脚本名配置，并支持以
 *   `脚本标识=字段名:类型|字段2:类型2` 声明既有业务脚本的有效结果字段及类型（R16-2）；
 * - 统一把快照工具 part（合并校验 state.content 与 state.output，R16-4）或原生事件转换为 ToolObservation；
 * - 按「执行状态 → 工具类型（准备/Shell/DBHub/自定义 MCP）」做单次工具分类，
 *   同时输出按调用诊断所需的 statusKind 与 queryRecognized（R16-5）。
 */
import type {SnapshotMessage} from './result-evidence.ts';
import {
  TOOL_IGNORE_REASON,
  type EvidenceSource,
  type QueryRecognitionStatus,
  type ToolCallStatus,
} from './query-evidence-diagnostics.ts';
import {
  assessScriptOutput,
  classifyShellQueryCommand,
  outputHasNonZeroExit,
  shellCommandRecognizesQueryScript,
  type ConfiguredQueryScriptRule,
  type ScriptFieldContract,
  type ScriptFieldType,
} from './query-script-evidence.ts';

/** 查询证据识别策略：由场景/执行上下文与环境配置组装，不硬编码具体机构脚本名或业务字段名。 */
export type QueryEvidencePolicy = {
  /** 显式配置的业务查询脚本标识（文件名或路径后缀，支持省略 .py）。 */
  readonly scriptIdentifiers: readonly string[];
  /** R16-2：显式配置的查询脚本及其可选结果字段契约声明。 */
  readonly scriptRules?: readonly ConfiguredQueryScriptRule[];
  /** 显式配置的业务查询 MCP 工具名称（支持完整名或 __ 后的裸工具名）。 */
  readonly mcpToolNames: readonly string[];
  /** 显式配置的只读业务查询命令前缀（按命令开头匹配）。 */
  readonly shellCommandPrefixes: readonly string[];
};

export type QueryEvidencePolicyOverrides = {
  scriptIdentifiers?: readonly string[];
  scriptRules?: readonly ConfiguredQueryScriptRule[];
  mcpToolNames?: readonly string[];
  shellCommandPrefixes?: readonly string[];
  /** 可注入环境变量来源，便于单元测试隔离 process.env。 */
  env?: Record<string, string | undefined>;
};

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
  /** 原生工具 metadata 或 OpenCode 截断标记：截断且无完整末尾契约时按 QUERY_OUTPUT_TRUNCATED 处理。 */
  outputTruncated?: boolean;
  exitCode?: number | null;
  source: EvidenceSource;
};

export type ToolClassification = {
  toolName: string;
  succeeded: boolean;
  isQuery: boolean;
  /** R16-5：本次调用的执行状态（SUCCEEDED / FAILED / INCOMPLETE）。 */
  statusKind: ToolCallStatus;
  /** R16-5：本次调用是否识别为业务查询脚本或查询工具（YES / NO / UNKNOWN）。 */
  queryRecognized: QueryRecognitionStatus;
  /** 未采纳时的原因码（isQuery=true 时为 'QUERY_RECOGNIZED'）。 */
  reason: string;
};

const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;
const SAFE_FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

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
const KNOWLEDGE_NAMESPACE_TOKENS = new Set([
  'docs', 'doc', 'wiki', 'knowledge', 'knowledgebase', 'kb', 'faq', 'manual', 'helpcenter',
  'websearch', 'web_search', 'webfetch', 'browser', 'searxng', 'tavily', 'bing', 'google',
]);

const FIELD_TYPE_ALIASES: Readonly<Record<string, ScriptFieldType>> = {
  'nonneg-int': 'nonneg-int',
  uint: 'nonneg-int',
  count: 'nonneg-int',
  'int>=0': 'nonneg-int',
  number: 'number',
  num: 'number',
  array: 'array',
  list: 'array',
  object: 'object',
  record: 'object',
  string: 'string',
  str: 'string',
  boolean: 'boolean',
  bool: 'boolean',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseListEnv(value: string | undefined): string[] {
  return value ? value.split(/[,;\n]/).map(item => item.trim()).filter(Boolean) : [];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))].sort();
}

/** 解析单条 HARNESS_INSTITUTION_QUERY_SCRIPTS 配置项（兼容纯脚本名与 `脚本=字段:类型|...`）。 */
function parseConfiguredScriptEntry(raw: string): ConfiguredQueryScriptRule | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const eqIndex = trimmed.indexOf('=');
  if (eqIndex < 0) {
    return {identifier: trimmed, resultFields: []};
  }
  const identifier = trimmed.slice(0, eqIndex).trim();
  if (!identifier) return null;
  const resultFields: ScriptFieldContract[] = [];
  for (const spec of trimmed.slice(eqIndex + 1).split('|').map(item => item.trim()).filter(Boolean)) {
    const colon = spec.indexOf(':');
    if (colon <= 0) continue;
    const field = spec.slice(0, colon).trim();
    const type = FIELD_TYPE_ALIASES[spec.slice(colon + 1).trim().toLowerCase()];
    if (SAFE_FIELD_NAME.test(field) && type) {
      resultFields.push({field, type});
    }
  }
  return {identifier, resultFields};
}

function mergeScriptRules(
  entries: readonly string[],
  explicitRules: readonly ConfiguredQueryScriptRule[] = [],
): ConfiguredQueryScriptRule[] {
  const byId = new Map<string, ScriptFieldContract[]>();
  const addRule = (rule: ConfiguredQueryScriptRule) => {
    const id = rule.identifier.trim();
    if (!id) return;
    const existing = byId.get(id) ?? [];
    for (const contract of rule.resultFields) {
      if (!existing.some(item => item.field === contract.field && item.type === contract.type)) {
        existing.push(contract);
      }
    }
    byId.set(id, existing);
  };
  for (const raw of entries) {
    const parsed = parseConfiguredScriptEntry(raw);
    if (parsed) addRule(parsed);
  }
  for (const rule of explicitRules) {
    addRule(rule);
  }
  return [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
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

/** 工具名规范化：仅允许固定标识字符，异常名称统一标记 unknown，避免把参数或文本带进诊断。 */
export function safeToolName(value: unknown): string {
  return typeof value === 'string' && SAFE_TOOL_NAME.test(value) ? value : 'unknown';
}

/** 判断工具执行状态是否属于「已完成且成功」（兼容 OpenCode 2.x completed 与旧版 success）。 */
export function isSuccessfulToolStatus(status: unknown): boolean {
  return status === 'completed' || status === 'success';
}

function isFailedToolStatus(status: unknown): boolean {
  return status === 'error' || status === 'failed';
}

/** 提取 MCP 工具的裸工具名（支持 mcp__server__tool 以及 server__tool）。 */
function bareToolSegment(lowerToolName: string): string {
  if (lowerToolName.includes('__')) {
    const parts = lowerToolName.split('__').filter(Boolean);
    return parts[parts.length - 1] ?? lowerToolName;
  }
  return lowerToolName;
}

function isConfiguredMcpTool(lowerToolName: string, policy: QueryEvidencePolicy): boolean {
  const bare = bareToolSegment(lowerToolName);
  return policy.mcpToolNames.some(configured => {
    const target = configured.toLowerCase();
    return target === lowerToolName || target === bare;
  });
}

function isKnowledgeOrDocsTool(lowerToolName: string): boolean {
  const parts = lowerToolName.split(/[_\-.:/]+/).filter(Boolean);
  return parts.some(part => KNOWLEDGE_NAMESPACE_TOKENS.has(part)) ||
    lowerToolName.includes('knowledge') || lowerToolName.includes('wiki');
}

function classifyDbHubTool(lowerToolName: string, policy: QueryEvidencePolicy):
  'QUERY' | 'METADATA' | 'OTHER' {
  if (isConfiguredMcpTool(lowerToolName, policy)) return 'QUERY';
  const action = lowerToolName.startsWith('dbhub_')
    ? lowerToolName.slice('dbhub_'.length) : bareToolSegment(lowerToolName);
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

function extractShellCommand(input: unknown): string {
  if (typeof input === 'string') return input;
  if (!isRecord(input)) return '';
  if (typeof input.command === 'string') return input.command;
  if (typeof input.script === 'string') return input.script;
  if (typeof input.cmd === 'string') return input.cmd;
  return '';
}

function inferQueryRecognition(
  lower: string,
  input: unknown,
  policy: QueryEvidencePolicy,
): QueryRecognitionStatus {
  if (PREPARATION_TOOLS.has(lower) || WRITE_FILE_TOOLS.has(lower) || ORCHESTRATION_TOOLS.has(lower)) {
    return 'NO';
  }
  if (SHELL_TOOLS.has(lower)) {
    return shellCommandRecognizesQueryScript(extractShellCommand(input), policy);
  }
  if (lower.startsWith('dbhub') || lower.includes('__dbhub')) {
    return classifyDbHubTool(lower, policy) === 'QUERY' ? 'YES' : 'NO';
  }
  return isConfiguredMcpTool(lower, policy) ? 'YES' : 'NO';
}

/**
 * 分类单次工具调用：先判定是否成功完成，再判定是否属于业务查询。
 * OpenCode 的 executed 来源于 providerExecuted（本地正常工具恒为 false），不参与状态判定。
 */
export function classifyToolObservation(
  observation: ToolObservation,
  policy: QueryEvidencePolicy,
): ToolClassification {
  const toolName = safeToolName(observation.name);
  const lower = toolName.toLowerCase();

  if (toolName === 'unknown') {
    return {toolName, succeeded: false, isQuery: false, statusKind: 'INCOMPLETE',
      queryRecognized: 'UNKNOWN', reason: TOOL_IGNORE_REASON.TOOL_NAME_UNKNOWN};
  }
  if (isFailedToolStatus(observation.status)) {
    return {toolName, succeeded: false, isQuery: false, statusKind: 'FAILED',
      queryRecognized: inferQueryRecognition(lower, observation.input, policy),
      reason: TOOL_IGNORE_REASON.TOOL_FAILED};
  }
  if (!isSuccessfulToolStatus(observation.status)) {
    return {toolName, succeeded: false, isQuery: false, statusKind: 'INCOMPLETE',
      queryRecognized: inferQueryRecognition(lower, observation.input, policy),
      reason: TOOL_IGNORE_REASON.TOOL_NOT_COMPLETED};
  }

  const processOk = !(typeof observation.exitCode === 'number' && observation.exitCode !== 0) &&
    !outputHasNonZeroExit(observation.outputText);

  if (PREPARATION_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO', reason: TOOL_IGNORE_REASON.PREPARATION_ONLY};
  }
  if (WRITE_FILE_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO', reason: TOOL_IGNORE_REASON.NON_QUERY_TOOL};
  }
  if (ORCHESTRATION_TOOLS.has(lower)) {
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO', reason: TOOL_IGNORE_REASON.ORCHESTRATION_WRAPPER_ONLY};
  }

  if (SHELL_TOOLS.has(lower)) {
    const rawCommand = extractShellCommand(observation.input);
    if (!processOk) {
      return {toolName, succeeded: false, isQuery: false, statusKind: 'FAILED',
        queryRecognized: shellCommandRecognizesQueryScript(rawCommand, policy),
        reason: TOOL_IGNORE_REASON.TOOL_FAILED};
    }
    const result = classifyShellQueryCommand(
      {command: rawCommand, outputText: observation.outputText, outputTruncated: observation.outputTruncated},
      policy);
    return {toolName, ...result, statusKind: result.succeeded ? 'SUCCEEDED' : 'FAILED'};
  }

  if (!processOk) {
    return {toolName, succeeded: false, isQuery: false, statusKind: 'FAILED',
      queryRecognized: inferQueryRecognition(lower, observation.input, policy),
      reason: TOOL_IGNORE_REASON.TOOL_FAILED};
  }

  if (lower.startsWith('dbhub') || lower.includes('__dbhub')) {
    const kind = classifyDbHubTool(lower, policy);
    if (kind === 'QUERY') {
      return {toolName, succeeded: true, isQuery: true, statusKind: 'SUCCEEDED',
        queryRecognized: 'YES', reason: 'QUERY_RECOGNIZED'};
    }
    return {toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED',
      queryRecognized: 'NO',
      reason: kind === 'METADATA' ? TOOL_IGNORE_REASON.METADATA_LOOKUP_ONLY : TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY};
  }

  if (isConfiguredMcpTool(lower, policy)) {
    return {toolName, succeeded: true, isQuery: true, statusKind: 'SUCCEEDED',
      queryRecognized: 'YES', reason: 'QUERY_RECOGNIZED'};
  }
  return {
    toolName, succeeded: true, isQuery: false, statusKind: 'SUCCEEDED', queryRecognized: 'NO',
    reason: isKnowledgeOrDocsTool(lower) ? TOOL_IGNORE_REASON.MCP_KNOWLEDGE_RETRIEVAL : TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY,
  };
}

/** 从 OpenCode content 块提取有效非空文本（纯空白视为缺失，避免掩盖 state.output）。 */
function extractContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts = content.flatMap(item =>
    isRecord(item) && item.type === 'text' && typeof item.text === 'string' && item.text.trim()
      ? [item.text] : []);
  return texts.length ? texts.join('\n') : undefined;
}

/**
 * R16-4：合并读取 state.content（OpenCode 2.4.2 规范输出）与 state.output（兼容字段）。
 * 两者均存在且内容不同时：任一处含非零退出码或明确失败信封优先保留失败语义，
 * 否则按换行保留两处文本，避免忽略任一字段中的有效结构化结果。
 */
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

/** 把快照工具 part 转换为统一观测输入（同时兼容真实 OpenCode 的 name/id 与旧测试的 tool/callID）。 */
export function observationFromToolPart(
  part: NonNullable<SnapshotMessage['content']>[number],
  source: EvidenceSource,
): ToolObservation {
  const raw = part as unknown as Record<string, unknown>;
  const state = isRecord(raw.state) ? raw.state : {};
  const metadata = isRecord(state.metadata) ? state.metadata : undefined;
  const input = state.input !== undefined ? state.input : raw.input;
  const outputText = resolveToolOutputText(state.content, state.output);
  const exitCode = extractExitCode(metadata) ??
    (typeof raw.exitCode === 'number' ? raw.exitCode : undefined);
  return {
    callId: typeof raw.callID === 'string' ? raw.callID :
      typeof raw.id === 'string' ? raw.id : undefined,
    name: typeof raw.name === 'string' ? raw.name :
      typeof raw.tool === 'string' ? raw.tool : undefined,
    status: state.status ?? raw.status,
    input,
    outputText,
    outputTruncated: readOutputTruncatedFlag(metadata, state, raw),
    exitCode,
    source,
  };
}

/** 从原生工具事件提取观测输入；name 由状态机按 callId 跟踪 input.started/called 补全。 */
export function observationFromNativeEvent(event: {
  toolName?: string;
  toolCallId?: string;
  toolInput?: unknown;
  toolOutputText?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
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
    source,
  };
}

/** 从工具事件 data.content 提取纯文本供内存判定（不写入事件日志）。 */
export function textFromEventContent(content: unknown): string | undefined {
  return extractContentText(content);
}
