/**
 * 查询证据诊断定义与生成：结构化七字段与按调用明细的安全序列化及解析。
 *
 * 职责：
 * - 定义七字段诊断、按调用诊断明细（R16-5）、证据来源与未采纳原因码目录；
 * - 提供诊断 JSON 的安全序列化与解析（供 SQLite 落库、管理页查询与恢复复核复用）。
 *
 * 安全约束：
 * - 只序列化工具标识、序号、固定枚举与原因码，绝不接收命令行参数、脚本输出、SQL 或业务报文；
 * - 序列化结果控制在长度预算内且始终为完整可解析的 JSON，避免被存储层 1024 字截断破坏结构。
 */

/** 证据来源：原生事件、主会话快照或经归属验证的子会话。 */
export type EvidenceSource = 'EVENT' | 'SNAPSHOT' | 'SUBAGENT';

/** 未采纳工具的诊断条目（只含固定工具名与原因码，不含参数）。 */
export type IgnoredToolDiagnostic = {
  name: string;
  reason: string;
};

/** 单次工具调用的执行状态、查询识别状态与证据判定（R16-5 / R16-10 / R18-5）。 */
export type ToolCallStatus = 'SUCCEEDED' | 'FAILED' | 'INCOMPLETE' | 'OMITTED';
export type QueryRecognitionStatus = 'YES' | 'NO' | 'UNKNOWN';
/** R18-5：查询工具/脚本的识别来源，避免统一显示“是”导致无法区分显式配置与名称推测。 */
export type QueryRecognitionSource =
  | 'CONFIGURED_SCRIPT'
  | 'INFERRED_SCRIPT'
  | 'COMMAND_PREFIX'
  | 'DBHUB_SQL'
  | 'CONFIGURED_MCP'
  | 'SCRIPT_EXECUTION'
  | 'NONE';
export type ToolCallDiagnostic = {
  seq: number;
  tool: string;
  status: ToolCallStatus;
  queryRecognized: QueryRecognitionStatus;
  recognitionSource?: QueryRecognitionSource;
  adopted?: boolean;
  verdict: string;
};

/** R14-3 / R16-5 结构化证据诊断（兼容历史七字段记录，callRecords 可选）。 */
export type QueryEvidenceDiagnostics = {
  observedTools: string[];
  successfulTools: string[];
  recognizedQueryTools: string[];
  ignoredTools: IgnoredToolDiagnostic[];
  evidenceSource: EvidenceSource[];
  evidenceCount: number;
  rejectionReason: string;
  callRecords?: ToolCallDiagnostic[];
};

/** 未采纳原因码目录：前端中文标签与本常量一一对应。 */
export const TOOL_IGNORE_REASON = {
  PREPARATION_ONLY: 'PREPARATION_ONLY',
  NON_QUERY_TOOL: 'NON_QUERY_TOOL',
  DIRECTORY_OR_FILE_READ: 'DIRECTORY_OR_FILE_READ',
  QUERY_SCRIPT_NOT_RECOGNIZED: 'QUERY_SCRIPT_NOT_RECOGNIZED',
  SCRIPT_HELP_ONLY: 'SCRIPT_HELP_ONLY',
  QUERY_SCRIPT_EXECUTION_FAILED: 'QUERY_SCRIPT_EXECUTION_FAILED',
  /** 脚本进程退出码 0 但未输出任何内容，不能仅凭脚本名认定查询成功。 */
  QUERY_SCRIPT_NO_OUTPUT: 'QUERY_SCRIPT_NO_OUTPUT',
  /** 脚本仅打印启动/连接/进度等运行过程信息，未返回可核验业务结果。 */
  QUERY_SCRIPT_PROGRESS_ONLY: 'QUERY_SCRIPT_PROGRESS_ONLY',
  /** 进程退出码为 0，但输出不是可正向确认的业务结果或明确契约，不能认定查询成功。 */
  QUERY_SCRIPT_OUTPUT_UNVERIFIED: 'QUERY_SCRIPT_OUTPUT_UNVERIFIED',
  /** 工具输出被截断且未能从末尾确认最终结果契约。 */
  QUERY_OUTPUT_TRUNCATED: 'QUERY_OUTPUT_TRUNCATED',
  /** 复合命令含条件分支（如 || 短路或多段条件链），无法确认查询分支实际执行。 */
  QUERY_COMMAND_BRANCH_UNCERTAIN: 'QUERY_COMMAND_BRANCH_UNCERTAIN',
  /** 复合命令包含多个独立执行步骤，无法确认查询结果所属脚本。 */
  QUERY_COMMAND_OUTPUT_AMBIGUOUS: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS',
  TOOL_FAILED: 'TOOL_FAILED',
  TOOL_NOT_COMPLETED: 'TOOL_NOT_COMPLETED',
  /** 显式配置的后续必要步骤脚本执行失败且未成功恢复（R16-8）。 */
  REQUIRED_STEP_FAILED: 'REQUIRED_STEP_FAILED',
  /** 显式配置的后续必要步骤脚本在本轮完全未执行（R16-12）。 */
  REQUIRED_STEP_MISSING: 'REQUIRED_STEP_MISSING',
  MCP_TOOL_NOT_QUERY: 'MCP_TOOL_NOT_QUERY',
  /** 文档/知识库/网页检索类 MCP 工具，不属于机构业务数据查询。 */
  MCP_KNOWLEDGE_RETRIEVAL: 'MCP_KNOWLEDGE_RETRIEVAL',
  METADATA_LOOKUP_ONLY: 'METADATA_LOOKUP_ONLY',
  ORCHESTRATION_WRAPPER_ONLY: 'ORCHESTRATION_WRAPPER_ONLY',
  TOOL_NAME_UNKNOWN: 'TOOL_NAME_UNKNOWN',
  /** 子会话目录不属于当前实际场景目录（含目录缺失或跨场景目录）。 */
  CHILD_SESSION_DIRECTORY_MISMATCH: 'CHILD_SESSION_DIRECTORY_MISMATCH',
  /** 子会话归属元数据或 parentID 链与当前任务不一致。 */
  CHILD_SESSION_OWNER_MISMATCH: 'CHILD_SESSION_OWNER_MISMATCH',
  /** 子会话创建时间不属于本轮执行时间窗。 */
  CHILD_SESSION_ROUND_MISMATCH: 'CHILD_SESSION_ROUND_MISMATCH',
} as const;

/** 子会话未通过归属核验时在 ignoredTools 中使用的固定标识（不计入 observed/recognized 工具）。 */
export const CHILD_SESSION_DIAGNOSTIC_NAME = 'child_session';
/** 必要步骤缺失时在 ignoredTools 中使用的固定标识（不含脚本参数或业务内容）。 */
export const REQUIRED_STEP_DIAGNOSTIC_NAME = 'required_step';

const CALL_STATUSES = new Set<ToolCallStatus>(['SUCCEEDED', 'FAILED', 'INCOMPLETE', 'OMITTED']);
const RECOGNITION_STATUSES = new Set<QueryRecognitionStatus>(['YES', 'NO', 'UNKNOWN']);
const RECOGNITION_SOURCES = new Set<QueryRecognitionSource>([
  'CONFIGURED_SCRIPT', 'INFERRED_SCRIPT', 'COMMAND_PREFIX',
  'DBHUB_SQL', 'CONFIGURED_MCP', 'SCRIPT_EXECUTION', 'NONE',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseCallRecords(raw: unknown): ToolCallDiagnostic[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: ToolCallDiagnostic[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.seq !== 'number' || typeof item.tool !== 'string' ||
      typeof item.verdict !== 'string' ||
      !CALL_STATUSES.has(item.status as ToolCallStatus) ||
      !RECOGNITION_STATUSES.has(item.queryRecognized as QueryRecognitionStatus)) {
      continue;
    }
    const recognitionSource = RECOGNITION_SOURCES.has(item.recognitionSource as QueryRecognitionSource)
      ? (item.recognitionSource as QueryRecognitionSource) : undefined;
    items.push({
      seq: item.seq,
      tool: item.tool,
      status: item.status as ToolCallStatus,
      queryRecognized: item.queryRecognized as QueryRecognitionStatus,
      ...(recognitionSource ? {recognitionSource} : {}),
      ...(typeof item.adopted === 'boolean' ? {adopted: item.adopted} : {}),
      verdict: item.verdict,
    });
  }
  return items.length ? items : undefined;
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
    const callRecords = parseCallRecords(parsed.callRecords);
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
      ...(callRecords ? {callRecords} : {}),
    };
  } catch {
    return null;
  }
}

function isKeyCallRecord(item: ToolCallDiagnostic): boolean {
  return item.queryRecognized === 'YES' || item.adopted === true || item.status === 'FAILED' ||
    item.verdict === 'QUERY_RECOGNIZED' || item.verdict === TOOL_IGNORE_REASON.REQUIRED_STEP_FAILED;
}

/**
 * R16-10：在长度预算内优先保留关键查询、业务执行与失败记录，并显式写入省略条数提示，
 * 避免前面大量文件读取记录把真正查询调用挤出诊断明细。
 */
function selectCallRecords(records: readonly ToolCallDiagnostic[], maxItems: number): ToolCallDiagnostic[] {
  const clip = (item: ToolCallDiagnostic): ToolCallDiagnostic => ({
    seq: item.seq, tool: item.tool.slice(0, 32), status: item.status,
    queryRecognized: item.queryRecognized,
    ...(item.recognitionSource ? {recognitionSource: item.recognitionSource} : {}),
    ...(typeof item.adopted === 'boolean' ? {adopted: item.adopted} : {}),
    verdict: item.verdict.slice(0, 36),
  });
  if (records.length <= maxItems) return records.map(clip);
  const slots = Math.max(1, maxItems - 1);
  const keyItems = records.filter(isKeyCallRecord);
  const otherItems = records.filter(item => !isKeyCallRecord(item));
  const chosen = keyItems.length >= slots
    ? keyItems.slice(-slots)
    : [...keyItems, ...otherItems.slice(-(slots - keyItems.length))];
  chosen.sort((a, b) => a.seq - b.seq);
  const omitted = records.length - chosen.length;
  return [
    {seq: 0, tool: 'omitted', status: 'OMITTED', queryRecognized: 'UNKNOWN', verdict: `OMITTED_CALLS:${omitted}`},
    ...chosen.map(clip),
  ];
}

/**
 * 序列化查询证据诊断 JSON：长度始终控制在 limit 以内且保证 JSON 完整可解析，
 * 避免 appendEvent 的 1024 字符截断把诊断 JSON 切成半截。
 */
export function serializeQueryEvidenceDiagnostics(
  diagnostics: QueryEvidenceDiagnostics,
  limit = 960,
): string {
  const sourceCalls = diagnostics.callRecords ?? [];
  let callCap = Math.min(sourceCalls.length, 12);
  const compact: QueryEvidenceDiagnostics = {
    observedTools: diagnostics.observedTools.slice(0, 20).map(name => name.slice(0, 48)),
    successfulTools: diagnostics.successfulTools.slice(0, 20).map(name => name.slice(0, 48)),
    recognizedQueryTools: diagnostics.recognizedQueryTools.slice(0, 20).map(name => name.slice(0, 48)),
    ignoredTools: diagnostics.ignoredTools.slice(0, 16).map(item => ({
      name: item.name.slice(0, 32),
      reason: item.reason.slice(0, 36),
    })),
    evidenceSource: diagnostics.evidenceSource,
    evidenceCount: diagnostics.evidenceCount,
    rejectionReason: diagnostics.rejectionReason,
    ...(callCap > 0 ? {callRecords: selectCallRecords(sourceCalls, callCap)} : {}),
  };
  let text = JSON.stringify(compact);
  while (text.length > limit) {
    if (compact.callRecords && callCap > 2) {
      callCap = Math.max(2, Math.floor(callCap / 2));
      compact.callRecords = selectCallRecords(sourceCalls, callCap);
    } else if (compact.callRecords) {
      delete compact.callRecords;
    } else if (compact.ignoredTools.length > 4) {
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
