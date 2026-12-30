/**
 * 查询证据聚合器：按工具调用 ID、真实执行顺序与事件来源聚合业务查询证据。
 *
 * 职责：
 * - 按调用归属合并 EVENT（原生事件）、SNAPSHOT（主会话快照）、SUBAGENT（已验证子会话快照）三种来源；
 * - R16-4 / R16-9：同一 callId 下单纯信息缺失不抹掉事件流有效证据，明确失败/非零退出/截断优先否决；
 * - R16-11：数据来源优先级与执行时间顺序完全解耦；快照消息按真实时间及 order:'desc' 顺序还原，
 *   同一消息内保留原始工具调用顺序，确保必要步骤跨消息重试判定与 callRecords 顺序一致；
 * - R16-8 / R16-12：区分必要步骤执行失败、必要步骤缺失与重试恢复，并识别全量空结果以支持无数据提前结束。
 *
 * 安全边界：只聚合分类结果与固定工具名/枚举/原因码，不保存也不输出 input/output 原文。
 */
import type {SnapshotMessage} from './result-evidence.ts';
import {
  CHILD_SESSION_DIAGNOSTIC_NAME,
  REQUIRED_STEP_DIAGNOSTIC_NAME,
  TOOL_IGNORE_REASON,
  type EvidenceSource,
  type IgnoredToolDiagnostic,
  type QueryEvidenceDiagnostics,
  type ToolCallDiagnostic,
} from './query-evidence-diagnostics.ts';
import {
  classifyToolObservation,
  defaultQueryEvidencePolicy,
  observationFromToolPart,
  safeToolName,
  type QueryEvidencePolicy,
  type ToolClassification,
  type ToolObservation,
} from './query-evidence-policy.ts';

export type MessageOrder = 'desc' | 'asc';

type RecordEntry = {
  key: string;
  scope: string;
  priority: number;
  classification: ToolClassification;
  source: EvidenceSource;
  /** 仅记录布尔标记（不保存原文），用于 R16-4 / R16-9 区分单纯缺失与明确否决。 */
  hasInput: boolean;
  hasOutput: boolean;
  hasVeto: boolean;
  /** R16-11：真实执行顺序键，与数据来源优先级解耦。 */
  orderTime?: number;
  orderMsg: number;
  orderPart: number;
  orderSeq: number;
};

const SOURCE_PRIORITY: Record<EvidenceSource, number> = {
  EVENT: 1,
  SNAPSHOT: 2,
  SUBAGENT: 3,
};

export type QueryEvidenceSummary = {
  hasCompletedQueryTool: boolean;
  /** R18：存在真实完成的业务脚本/查询执行（用于默认零配置下与严格查询证据解耦）。 */
  hasCompletedBusinessExecution: boolean;
  /** R18：存在已执行 Python 脚本最终失败且未在后续重试中恢复。 */
  hasUnrecoveredScriptFailure: boolean;
  /** R16-8：存在显式配置的必要步骤脚本执行失败且后续未成功恢复。 */
  hasFailedRequiredStep: boolean;
  /** R16-12：存在显式配置的必要步骤脚本在本轮完全未找到调用记录。 */
  hasMissingRequiredStep: boolean;
  /** R16-12：本轮所有有效查询证据均为结构化空结果（用于无数据允许提前结束判定）。 */
  allQueryResultsEmpty: boolean;
  queryToolNames: string[];
  diagnostics: QueryEvidenceDiagnostics;
};

function hasMeaningfulInput(input: unknown): boolean {
  if (typeof input === 'string') return input.trim().length > 0;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return Object.keys(input as Record<string, unknown>).length > 0;
  }
  return false;
}

function messageTimestamp(message: SnapshotMessage): number | undefined {
  if (typeof message.time?.created === 'number' && Number.isFinite(message.time.created)) {
    return message.time.created;
  }
  if (typeof message.time?.completed === 'number' && Number.isFinite(message.time.completed)) {
    return message.time.completed;
  }
  return undefined;
}

/**
 * R16-11：按真实执行先后排列快照消息（仅用于证据提取，绝不改写原消息列表）：
 * - 优先按消息创建/完成时间升序；
 * - 同毫秒或缺少时间戳时，order='desc' 按原下标倒序还原先后，order='asc' 保持原顺序。
 */
function chronologicalMessages(
  messages: readonly SnapshotMessage[],
  order: MessageOrder = 'asc',
): Array<{message: SnapshotMessage; msgIndex: number; timestamp?: number}> {
  return messages
    .map((message, index) => ({message, index, timestamp: messageTimestamp(message)}))
    .sort((a, b) => {
      if (a.timestamp !== undefined && b.timestamp !== undefined && a.timestamp !== b.timestamp) {
        return a.timestamp - b.timestamp;
      }
      return order === 'desc' ? b.index - a.index : a.index - b.index;
    })
    .map((item, msgIndex) => ({message: item.message, msgIndex, timestamp: item.timestamp}));
}

function compareEntryOrder(a: RecordEntry, b: RecordEntry): number {
  if (a.orderTime !== undefined && b.orderTime !== undefined && a.orderTime !== b.orderTime) {
    return a.orderTime - b.orderTime;
  }
  if (a.scope === b.scope && a.orderMsg >= 0 && b.orderMsg >= 0) {
    if (a.orderMsg !== b.orderMsg) return a.orderMsg - b.orderMsg;
    if (a.orderPart !== b.orderPart) return a.orderPart - b.orderPart;
  }
  return a.orderSeq - b.orderSeq;
}

/**
 * R16-4 / R16-9 合并规则：判断是否用新来源（如 SNAPSHOT）覆盖已有同 callId 观测（如 EVENT）。
 * - 明确失败、非零退出、脚本失败信封、截断等权威否决（hasVeto）无论是否缺入参均始终覆盖；
 * - 仅当已有记录为有效查询证据，且新来源单纯因信息缺失（无否决信号）未能识别时，才保留已有有效证据。
 */
function shouldPreferIncoming(existing: RecordEntry, incoming: RecordEntry): boolean {
  if (incoming.priority < existing.priority) return false;
  if (incoming.hasVeto) return true;
  const existingAdopted = existing.classification.isQuery || Boolean(existing.classification.isBusinessExecution);
  const incomingAdopted = incoming.classification.isQuery || Boolean(incoming.classification.isBusinessExecution);
  if (existingAdopted && !incomingAdopted) {
    const reason = incoming.classification.reason;
    const incompleteSnapshot =
      reason === TOOL_IGNORE_REASON.TOOL_NOT_COMPLETED ||
      reason === TOOL_IGNORE_REASON.TOOL_NAME_UNKNOWN ||
      (reason === TOOL_IGNORE_REASON.QUERY_SCRIPT_NOT_RECOGNIZED && !incoming.hasInput) ||
      (reason === TOOL_IGNORE_REASON.QUERY_SCRIPT_NO_OUTPUT && !incoming.hasOutput);
    if (incompleteSnapshot) return false;
  }
  return true;
}

/** 合并同 callId 的数据权威与真实执行顺序（数据来源优先级绝不改写先后顺序）。 */
function mergeSameCallEntry(existing: RecordEntry, incoming: RecordEntry): RecordEntry {
  const chosen = shouldPreferIncoming(existing, incoming) ? incoming : existing;
  const stepId = chosen.classification.requiredStepId ??
    incoming.classification.requiredStepId ?? existing.classification.requiredStepId;
  const scriptId = chosen.classification.scriptId ??
    incoming.classification.scriptId ?? existing.classification.scriptId;
  const snapshotPos = incoming.orderMsg >= 0 ? incoming : (existing.orderMsg >= 0 ? existing : undefined);
  const orderTime = snapshotPos?.orderTime ?? incoming.orderTime ?? existing.orderTime;
  return {
    ...chosen,
    classification: {
      ...chosen.classification,
      ...(stepId ? {requiredStepId: stepId} : {}),
      ...(scriptId ? {scriptId} : {}),
    },
    orderTime,
    orderMsg: snapshotPos?.orderMsg ?? chosen.orderMsg,
    orderPart: snapshotPos?.orderPart ?? chosen.orderPart,
    orderSeq: Math.min(existing.orderSeq, incoming.orderSeq),
  };
}

/** 单轮工具证据聚合器：合并事件流、主会话快照与已验证子会话快照。 */
export class ToolEvidenceAccumulator {
  private readonly policy: QueryEvidencePolicy;
  /** R18-21：主会话及已验证子会话的默认工作目录（仅内存路径规范化，绝不落库）。 */
  private readonly defaultWorkdir?: string;
  private readonly childWorkdirs = new Map<string, string>();
  private eventRecords = new Map<string, RecordEntry>();
  private snapshotRecords = new Map<string, RecordEntry>();
  private subagentRecords = new Map<string, RecordEntry>();
  /** 非单个工具维度的拒绝原因（如子会话目录/归属/轮次不符），统一在 ignoredTools 中可追踪。 */
  private contextRejections = new Set<string>();
  private seqCounter = 0;

  constructor(policy: QueryEvidencePolicy = defaultQueryEvidencePolicy(), defaultWorkdir?: string) {
    this.policy = policy;
    this.defaultWorkdir = defaultWorkdir?.trim() || undefined;
  }

  reset(): void {
    this.eventRecords.clear();
    this.snapshotRecords.clear();
    this.subagentRecords.clear();
    this.childWorkdirs.clear();
    this.contextRejections.clear();
    this.seqCounter = 0;
  }

  /** 设置本轮上下文级拒绝原因（由状态机基于统一归属核验结果写入，每次快照重建覆盖）。 */
  setContextRejections(reasons: Iterable<string>): void {
    this.contextRejections = new Set(reasons);
  }

  private static keyOf(observation: ToolObservation, scope = ''): string {
    const name = safeToolName(observation.name);
    const id = observation.callId?.trim();
    const prefix = scope ? `${scope}:` : '';
    return id ? `${prefix}id:${id}` : `${prefix}name:${name}`;
  }

  private makeEntry(
    observation: ToolObservation,
    scope = '',
    position: {time?: number; msgIndex?: number; partIndex?: number; defaultWorkdir?: string} = {},
  ): RecordEntry {
    const resolvedWorkdir = observation.defaultWorkdir ?? position.defaultWorkdir ??
      (scope ? this.childWorkdirs.get(scope) : undefined) ?? this.defaultWorkdir;
    const effectiveObs = resolvedWorkdir && !observation.defaultWorkdir
      ? {...observation, defaultWorkdir: resolvedWorkdir}
      : observation;
    const classification = classifyToolObservation(effectiveObs, this.policy);
    const hasVeto = Boolean(observation.outputTruncated) ||
      classification.statusKind === 'FAILED' ||
      classification.reason === TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED ||
      classification.reason === TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED;
    return {
      key: ToolEvidenceAccumulator.keyOf(observation, scope),
      scope,
      priority: SOURCE_PRIORITY[observation.source],
      classification,
      source: observation.source,
      hasInput: hasMeaningfulInput(observation.input),
      hasOutput: Boolean(observation.outputText?.trim()),
      hasVeto,
      orderTime: position.time ?? observation.observedAt,
      orderMsg: position.msgIndex ?? -1,
      orderPart: position.partIndex ?? -1,
      orderSeq: ++this.seqCounter,
    };
  }

  recordEvent(observation: ToolObservation, scope = ''): void {
    const entry = this.makeEntry(observation, scope);
    entry.priority = SOURCE_PRIORITY.EVENT;
    const previous = this.eventRecords.get(entry.key);
    this.eventRecords.set(entry.key, previous ? mergeSameCallEntry(previous, entry) : entry);
  }

  /** 重建主会话快照观测；按真实执行先后提取工具调用，不改写传入的 messages 列表。 */
  recordSnapshot(
    messages: readonly SnapshotMessage[],
    baselineMessageIds: ReadonlySet<string>,
    submittedAt?: number,
    timeSkewMs = 2000,
    messageOrder: MessageOrder = 'asc',
  ): void {
    const next = new Map<string, RecordEntry>();
    for (const {message, msgIndex, timestamp} of chronologicalMessages(messages, messageOrder)) {
      if (message.type !== 'assistant' || (message.id && baselineMessageIds.has(message.id)) ||
        (submittedAt !== undefined && typeof message.time?.created === 'number' &&
          message.time.created < submittedAt - timeSkewMs)) {
        continue;
      }
      const parts = message.content ?? [];
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex];
        if (part.type !== 'tool') continue;
        const entry = this.makeEntry(
          observationFromToolPart(part, 'SNAPSHOT'),
          '',
          {time: timestamp, msgIndex, partIndex},
        );
        const previous = next.get(entry.key);
        next.set(entry.key, previous ? mergeSameCallEntry(previous, entry) : entry);
      }
    }
    this.snapshotRecords = next;
  }

  /** 追加某个已验证子会话的快照观测；按真实执行先后提取并只采纳投递后时间窗内的消息。 */
  recordSubagentSnapshot(
    childSessionID: string,
    messages: readonly SnapshotMessage[],
    submittedAt: number,
    timeSkewMs: number,
    messageOrder: MessageOrder = 'asc',
    childDirectory?: string,
  ): void {
    const scope = `sub:${childSessionID}`;
    const effectiveDir = childDirectory?.trim() || undefined;
    if (effectiveDir) this.childWorkdirs.set(scope, effectiveDir);
    for (const {message, msgIndex, timestamp} of chronologicalMessages(messages, messageOrder)) {
      if (message.type !== 'assistant' ||
        (typeof message.time?.created === 'number' &&
          message.time.created < submittedAt - timeSkewMs)) {
        continue;
      }
      const parts = message.content ?? [];
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex];
        if (part.type !== 'tool') continue;
        const entry = this.makeEntry(
          observationFromToolPart(part, 'SUBAGENT'),
          scope,
          {time: timestamp, msgIndex, partIndex, defaultWorkdir: effectiveDir},
        );
        const previous = this.subagentRecords.get(entry.key);
        this.subagentRecords.set(entry.key, previous ? mergeSameCallEntry(previous, entry) : entry);
      }
    }
  }

  /** 子会话每轮轮询前清理旧子会话快照记录，避免子会话已撤回的工具状态残留。 */
  beginSubagentRefresh(): void {
    this.subagentRecords = new Map();
  }

  /** 汇总去重后的证据、R14-3 七字段与 R16-5/R16-11 按真实调用顺序排列的诊断明细。 */
  summarize(): QueryEvidenceSummary {
    const merged = new Map<string, {entry: RecordEntry; sources: Set<EvidenceSource>}>();
    const mergeEntry = (incoming: RecordEntry) => {
      const existing = merged.get(incoming.key);
      if (existing) {
        existing.sources.add(incoming.source);
        existing.entry = mergeSameCallEntry(existing.entry, incoming);
      } else {
        merged.set(incoming.key, {entry: incoming, sources: new Set([incoming.source])});
      }
    };
    for (const entry of this.eventRecords.values()) mergeEntry(entry);
    for (const entry of this.snapshotRecords.values()) mergeEntry(entry);
    for (const entry of this.subagentRecords.values()) mergeEntry(entry);

    const ordered = [...merged.values()].sort((a, b) => compareEntryOrder(a.entry, b.entry));

    const observed = new Set<string>();
    const successful = new Set<string>();
    const recognized = new Set<string>();
    const ignoredMap = new Map<string, IgnoredToolDiagnostic>();
    const sources = new Set<EvidenceSource>();
    const callRecords: ToolCallDiagnostic[] = [];
    const requiredStepOutcome = new Map<string, boolean>();
    const unrecoveredFailedScripts = new Set<string>();
    let evidenceCount = 0;
    let businessExecutionCount = 0;
    let emptyQueryCount = 0;

    for (const {entry, sources: entrySources} of ordered) {
      const {classification} = entry;
      observed.add(classification.toolName);
      if (classification.succeeded) successful.add(classification.toolName);
      if (classification.requiredStepId) {
        if (classification.statusKind === 'SUCCEEDED') {
          requiredStepOutcome.set(classification.requiredStepId, true);
        } else if (classification.statusKind === 'FAILED' || !requiredStepOutcome.has(classification.requiredStepId)) {
          requiredStepOutcome.set(classification.requiredStepId, false);
        }
      }
      const adopted = classification.isQuery || Boolean(classification.isBusinessExecution);
      if (classification.scriptId) {
        // R18-16 / R18-22 三态区分：
        // 1. 有效查询或业务执行成功：采纳，并恢复同一脚本的历史失败；
        // 2. 明确执行失败、明确声明未执行（queryExecuted:false）或不可核验截断：记录未恢复失败；
        // 3. 正常退出但未形成查询证据（如无 stdout 辅助脚本、纯过程日志）：不新增失败，也不清除已有失败。
        if (adopted) {
          unrecoveredFailedScripts.delete(classification.scriptId);
        } else if (
          classification.statusKind === 'FAILED' ||
          classification.explicitNotExecuted ||
          classification.reason === TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED
        ) {
          unrecoveredFailedScripts.add(classification.scriptId);
        }
      }
      callRecords.push({
        seq: callRecords.length + 1,
        tool: classification.toolName,
        status: classification.statusKind,
        queryRecognized: classification.queryRecognized,
        recognitionSource: classification.recognitionSource,
        adopted,
        // R18-19：已被采纳为默认业务执行时不再复用未采纳原因码，避免同一行同时显示“采纳”与“不采纳”。
        verdict: !classification.isQuery && classification.isBusinessExecution
          ? 'BUSINESS_EXECUTION_ACCEPTED'
          : classification.reason,
      });
      if (adopted) {
        businessExecutionCount++;
      }
      if (classification.isQuery) {
        evidenceCount++;
        if (classification.isEmptyQueryResult) emptyQueryCount++;
        recognized.add(classification.toolName);
        for (const src of entrySources) sources.add(src);
      } else {
        const ignoredKey = classification.toolName + ':' + classification.reason;
        if (!ignoredMap.has(ignoredKey)) {
          ignoredMap.set(ignoredKey, {name: classification.toolName, reason: classification.reason});
        }
      }
    }

    for (const reason of this.contextRejections) {
      const ignoredKey = CHILD_SESSION_DIAGNOSTIC_NAME + ':' + reason;
      if (!ignoredMap.has(ignoredKey)) {
        ignoredMap.set(ignoredKey, {name: CHILD_SESSION_DIAGNOSTIC_NAME, reason});
      }
    }

    const requiredIds = this.policy.requiredScriptIdentifiers ?? [];
    const hasFailedRequiredStep = [...requiredStepOutcome.values()].some(ok => !ok);
    const hasMissingRequiredStep = requiredIds.some(id => !requiredStepOutcome.has(id));
    const hasUnrecoveredScriptFailure = unrecoveredFailedScripts.size > 0;
    const defaultBusinessAccepted = evidenceCount === 0 &&
      businessExecutionCount > 0 && !hasUnrecoveredScriptFailure;
    const allQueryResultsEmpty = evidenceCount > 0 && emptyQueryCount === evidenceCount;
    const blockMissingInSummary = !hasFailedRequiredStep &&
      (evidenceCount > 0 || defaultBusinessAccepted) &&
      hasMissingRequiredStep && !allQueryResultsEmpty;
    if (blockMissingInSummary) {
      ignoredMap.set(`${REQUIRED_STEP_DIAGNOSTIC_NAME}:${TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING}`, {
        name: REQUIRED_STEP_DIAGNOSTIC_NAME,
        reason: TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING,
      });
    }

    const evidenceSource = (['EVENT', 'SNAPSHOT', 'SUBAGENT'] as const).filter(src => sources.has(src));
    // R18-19：默认零配置业务脚本已被采纳且无未恢复失败时，严格查询证据数量允许为 0，
    // rejectionReason 置为 NONE，避免在成功任务中把 QUERY_EVIDENCE_MISSING 展示成失败原因。
    const rejectionReason = hasFailedRequiredStep
      ? TOOL_IGNORE_REASON.REQUIRED_STEP_FAILED
      : blockMissingInSummary
        ? TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING
        : evidenceCount > 0 || defaultBusinessAccepted
          ? 'NONE'
          : 'QUERY_EVIDENCE_MISSING';

    return {
      hasCompletedQueryTool: evidenceCount > 0,
      hasCompletedBusinessExecution: businessExecutionCount > 0,
      hasUnrecoveredScriptFailure,
      hasFailedRequiredStep,
      hasMissingRequiredStep,
      allQueryResultsEmpty,
      queryToolNames: [...recognized].sort(),
      diagnostics: {
        observedTools: [...observed].sort(),
        successfulTools: [...successful].sort(),
        recognizedQueryTools: [...recognized].sort(),
        ignoredTools: [...ignoredMap.values()],
        evidenceSource,
        evidenceCount,
        rejectionReason,
        ...(callRecords.length ? {callRecords} : {}),
      },
    };
  }
}
