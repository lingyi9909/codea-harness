/**
 * 查询工具分类与证据策略（R14-1 / R14-5 / R14-8 拆分：工具分类及证据策略模块）。
 *
 * 职责：
 * - 从场景执行上下文与环境变量组装查询证据策略（QueryEvidencePolicy）；
 * - 把快照工具 part 或原生工具事件统一转换为 ToolObservation；
 * - 按「执行状态 → 工具类型（准备/Shell/DBHub/自定义 MCP）」顺序做单次工具分类。
 *
 * R14-5 自定义 MCP 原则：
 * - 明确区分业务查询、知识/文档检索、元数据查询与普通工具；
 * - 自定义 MCP 只认显式场景配置（HARNESS_INSTITUTION_QUERY_MCP_TOOLS 或策略入参），
 *   禁止仅凭 query/search/fetch 等通用动词认定为业务查询；
 * - 保留 DBHub 业务 SQL 工具兼容（search_objects 等元数据工具仍不计业务查询）。
 */
import type {SnapshotMessage} from './result-evidence.ts';
import {
  TOOL_IGNORE_REASON,
  type EvidenceSource,
} from './query-evidence-diagnostics.ts';
import {
  classifyShellQueryCommand,
  outputHasNonZeroExit,
} from './query-script-evidence.ts';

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

/** 知识库/文档/网页检索类 MCP 命名片段：即使含 search/query 也绝不作为机构业务查询。 */
const KNOWLEDGE_NAMESPACE_TOKENS = new Set([
  'docs', 'doc', 'wiki', 'knowledge', 'knowledgebase', 'kb', 'faq', 'manual', 'helpcenter',
  'websearch', 'web_search', 'webfetch', 'browser', 'searxng', 'tavily', 'bing', 'google',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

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

/** 是否属于文档/知识库/网页检索命名空间（用于给出明确未采纳原因）。 */
function isKnowledgeOrDocsTool(lowerToolName: string): boolean {
  const parts = lowerToolName.split(/[_\-.:/]+/).filter(Boolean);
  // `mcp__server__tool` 结构同时检查 server 段（parts[1]）与工具段，避免 mcp__docs__search 漏判。
  return parts.some(part => KNOWLEDGE_NAMESPACE_TOKENS.has(part)) ||
    lowerToolName.includes('knowledge') || lowerToolName.includes('wiki');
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
 * 分类单次工具调用：先判定是否成功完成，再判定是否属于业务查询。
 * 分类顺序是安全边界：准备工具、写文件工具、Shell 非查询命令、未配置的 MCP 全部落 IGNORED。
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

  if (observation.executed === false) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_NOT_EXECUTED};
  }
  if (isFailedToolStatus(observation.status)) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
  }
  if (!isSuccessfulToolStatus(observation.status)) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_NOT_COMPLETED};
  }

  const succeeded = !(typeof observation.exitCode === 'number' && observation.exitCode !== 0) &&
    !outputHasNonZeroExit(observation.outputText);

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

  // 2. Shell / bash / PowerShell：统一委托脚本识别与输出契约模块。
  if (SHELL_TOOLS.has(lower)) {
    // 进程非零退出/显式非零退出码属于工具执行失败（TOOL_FAILED）；
    // 退出码 0 的脚本输出契约失败由 classifyShellQueryCommand 判定为 QUERY_SCRIPT_EXECUTION_FAILED。
    if (!succeeded) {
      return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
    }
    const input = isRecord(observation.input) ? observation.input : undefined;
    const rawCommand = typeof observation.input === 'string' ? observation.input :
      typeof input?.command === 'string' ? input.command :
      typeof input?.script === 'string' ? input.script :
      typeof input?.cmd === 'string' ? input.cmd : '';
    const result = classifyShellQueryCommand(
      {command: rawCommand, outputText: observation.outputText, outputTruncated: observation.outputTruncated},
      policy);
    return {toolName, ...result};
  }

  // 3. DBHub：区分业务数据查询与表结构元数据检索（保持既有兼容）。
  if (lower.startsWith('dbhub') || lower.includes('__dbhub')) {
    if (!succeeded) {
      return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
    }
    const kind = classifyDbHubTool(toolName, policy);
    if (kind === 'QUERY') {
      return {toolName, succeeded, isQuery: true, reason: 'QUERY_RECOGNIZED'};
    }
    return {toolName, succeeded, isQuery: false,
      reason: kind === 'METADATA' ? TOOL_IGNORE_REASON.METADATA_LOOKUP_ONLY : TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY};
  }

  // 4. 自定义 MCP / 外部工具（R14-5）：只认明确的业务场景配置，不凭 query/search/fetch 通用动词放行。
  if (!succeeded) {
    return {toolName, succeeded: false, isQuery: false, reason: TOOL_IGNORE_REASON.TOOL_FAILED};
  }
  if (isConfiguredMcpTool(toolName, policy)) {
    return {toolName, succeeded, isQuery: true, reason: 'QUERY_RECOGNIZED'};
  }
  if (isKnowledgeOrDocsTool(lower)) {
    return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.MCP_KNOWLEDGE_RETRIEVAL};
  }
  return {toolName, succeeded, isQuery: false, reason: TOOL_IGNORE_REASON.MCP_TOOL_NOT_QUERY};
}

/**
 * 从内容块提取有界文本供内存判定：保留头 16KB 与尾 48KB，绝不只截前 8000 字符。
 * 原因：脚本最终结果契约通常在 stdout 末尾，只取前缀会漏掉末尾的 success:false / 错误信封。
 */
const CONTENT_HEAD_CHARS = 16 * 1024;
const CONTENT_TAIL_CHARS = 48 * 1024;

function boundOutputText(text: string): string {
  if (text.length <= CONTENT_HEAD_CHARS + CONTENT_TAIL_CHARS) {
    return text;
  }
  return text.slice(0, CONTENT_HEAD_CHARS) + '\n' + text.slice(-CONTENT_TAIL_CHARS);
}

function extractContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts = content.flatMap(item =>
    isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []);
  return texts.length ? boundOutputText(texts.join('\n')) : undefined;
}

function readOutputTruncatedFlag(...sources: Array<Record<string, unknown> | undefined>): boolean {
  return sources.some(source => Boolean(source) &&
    (source!.truncated === true || source!.outputTruncated === true));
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
  const rawOutputText = typeof state.output === 'string' ? state.output : undefined;
  const outputText = extractContentText(state.content) ??
    (rawOutputText !== undefined ? boundOutputText(rawOutputText) : undefined);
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
    outputTruncated: readOutputTruncatedFlag(metadata, state, raw) ||
      (rawOutputText !== undefined && rawOutputText.length > CONTENT_HEAD_CHARS + CONTENT_TAIL_CHARS),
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
  outputTruncated?: boolean;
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
    outputTruncated: event.outputTruncated,
    exitCode: event.exitCode ?? undefined,
    executed: event.executed,
    source,
  };
}

/** 从工具事件 data.content 提取纯文本供内存判定（不写入事件日志）。 */
export function textFromEventContent(content: unknown): string | undefined {
  return extractContentText(content);
}
