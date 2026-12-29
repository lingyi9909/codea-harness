/**
 * 查询证据聚合器：按工具调用 ID 与事件来源聚合业务查询证据。
 *
 * 职责：
 * - 按调用归属合并 EVENT（原生事件）、SNAPSHOT（主会话快照）、SUBAGENT（已验证子会话快照）三种来源；
 * - R16-3/R16-4：按 callId 独立判断；同一 callId 在事件流已取得可核验有效证据后，
 *   后续快照仅因信息缺失（缺 input/output 或仍在 running）不得抹掉已核验有效证据；
 *   但快照携带明确失败、非零退出、截断、来源不明或完整非查询输出时，仍以权威结果覆盖；
 * - R16-5：在汇总七字段的同时，按调用顺序输出脱敏的 callRecords 诊断明细。
 *
 * 安全边界：只聚合分类结果与固定工具名/枚举/原因码，不保存也不输出 input/output 原文。
 */
import type {SnapshotMessage} from './result-evidence.ts';
import {
  CHILD_SESSION_DIAGNOSTIC_NAME,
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

type RecordEntry = {
  key: string;
  priority: number;
  classification: ToolClassification;
  source: EvidenceSource;
  /** 仅记录布尔标记（不保存原文），用于 R16-4 / R16-9 区分单纯缺失与明确否决。 */
  hasInput: boolean;
  hasOutput: boolean;
  hasVeto: boolean;
};

const SOURCE_PRIORITY: Record<EvidenceSource, number> = {
  EVENT: 1,
  SNAPSHOT: 2,
  SUBAGENT: 3,
};

export type QueryEvidenceSummary = {
  hasCompletedQueryTool: boolean;
  /** R16-8：存在显式配置的必要步骤脚本执行失败且后续未成功恢复。 */
  hasFailedRequiredStep: boolean;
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

/**
 * R16-4 / R16-9 合并规则：判断是否用新来源（如 SNAPSHOT）覆盖已有同 callId 观测（如 EVENT）。
 * - 明确失败、非零退出、脚本失败信封、截断等权威否决（hasVeto）无论是否缺入参均始终覆盖；
 * - 仅当已有记录为有效查询证据，且新来源单纯因信息缺失（无否决信号）未能识别时，才保留已有有效证据。
 */
function shouldPreferIncoming(existing: RecordEntry, incoming: RecordEntry): boolean {
  if (incoming.priority < existing.priority) return false;
  if (incoming.hasVeto) return true;
  if (existing.classification.isQuery && !incoming.classification.isQuery) {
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

/** 单轮工具证据聚合器：合并事件流、主会话快照与已验证子会话快照。 */
export class ToolEvidenceAccumulator {
  private readonly policy: QueryEvidencePolicy;
  private eventRecords = new Map<string, RecordEntry>();
  private snapshotRecords = new Map<string, RecordEntry>();
  private subagentRecords = new Map<string, RecordEntry>();
  /** 非单个工具维度的拒绝原因（如子会话目录/归属/轮次不符），统一在 ignoredTools 中可追踪。 */
  private contextRejections = new Set<string>();

  constructor(policy: QueryEvidencePolicy = defaultQueryEvidencePolicy()) {
    this.policy = policy;
  }

  reset(): void {
    this.eventRecords.clear();
    this.snapshotRecords.clear();
    this.subagentRecords.clear();
    this.contextRejections.clear();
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

  private makeEntry(observation: ToolObservation, scope = ''): RecordEntry {
    const classification = classifyToolObservation(observation, this.policy);
    const hasVeto = Boolean(observation.outputTruncated) ||
      classification.statusKind === 'FAILED' ||
      classification.reason === TOOL_IGNORE_REASON.QUERY_OUTPUT_TRUNCATED ||
      classification.reason === TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED;
    return {
      key: ToolEvidenceAccumulator.keyOf(observation, scope),
      priority: SOURCE_PRIORITY[observation.source],
      classification,
      source: observation.source,
      hasInput: hasMeaningfulInput(observation.input),
      hasOutput: Boolean(observation.outputText?.trim()),
      hasVeto,
    };
  }

  recordEvent(observation: ToolObservation, scope = ''): void {
    const entry = this.makeEntry(observation, scope);
    entry.priority = SOURCE_PRIORITY.EVENT;
    const previous = this.eventRecords.get(entry.key);
    // 同一调用先有完整成功事件，后续收到无入参的重复事件时，保留已核验结果；
    // 明确的失败、截断或分支/来源否决仍直接覆盖。
    if (previous && !shouldPreferIncoming(previous, entry)) {
      return;
    }
    this.eventRecords.set(entry.key, entry);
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
        if (part.type !== 'tool') continue;
        const entry = this.makeEntry(observationFromToolPart(part, 'SNAPSHOT'));
        next.set(entry.key, entry);
      }
    }
    this.snapshotRecords = next;
  }

  /** 追加某个已验证子会话的快照观测；只归属本子会话消息且只采纳投递后时间窗内的消息。 */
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
        if (part.type !== 'tool') continue;
        const entry = this.makeEntry(observationFromToolPart(part, 'SUBAGENT'), `sub:${childSessionID}`);
        this.subagentRecords.set(entry.key, entry);
      }
    }
  }

  /** 子会话每轮轮询前清理旧子会话快照记录，避免子会话已撤回的工具状态残留。 */
  beginSubagentRefresh(): void {
    this.subagentRecords = new Map();
  }

  /** 汇总去重后的证据、R14-3 七字段与 R16-5 按调用诊断明细。 */
  summarize(): QueryEvidenceSummary {
    const merged = new Map<string, {entry: RecordEntry; sources: Set<EvidenceSource>}>();
    const mergeEntry = (incoming: RecordEntry) => {
      const existing = merged.get(incoming.key);
      if (existing) {
        existing.sources.add(incoming.source);
        if (shouldPreferIncoming(existing.entry, incoming)) {
          const stepId = incoming.classification.requiredStepId ?? existing.entry.classification.requiredStepId;
          existing.entry = stepId && !incoming.classification.requiredStepId
            ? {...incoming, classification: {...incoming.classification, requiredStepId: stepId}}
            : incoming;
        }
      } else {
        merged.set(incoming.key, {entry: incoming, sources: new Set([incoming.source])});
      }
    };
    for (const entry of this.eventRecords.values()) mergeEntry(entry);
    for (const entry of this.snapshotRecords.values()) mergeEntry(entry);
    for (const entry of this.subagentRecords.values()) mergeEntry(entry);

    const observed = new Set<string>();
    const successful = new Set<string>();
    const recognized = new Set<string>();
    const ignoredMap = new Map<string, IgnoredToolDiagnostic>();
    const sources = new Set<EvidenceSource>();
    const callRecords: ToolCallDiagnostic[] = [];
    const requiredStepOutcome = new Map<string, boolean>();
    let evidenceCount = 0;

    for (const {entry, sources: entrySources} of merged.values()) {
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
      callRecords.push({
        seq: callRecords.length + 1,
        tool: classification.toolName,
        status: classification.statusKind,
        queryRecognized: classification.queryRecognized,
        verdict: classification.reason,
      });
      if (classification.isQuery) {
        evidenceCount++;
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

    const hasFailedRequiredStep = [...requiredStepOutcome.values()].some(ok => !ok);
    const evidenceSource = (['EVENT', 'SNAPSHOT', 'SUBAGENT'] as const).filter(src => sources.has(src));
    return {
      hasCompletedQueryTool: evidenceCount > 0,
      hasFailedRequiredStep,
      queryToolNames: [...recognized].sort(),
      diagnostics: {
        observedTools: [...observed].sort(),
        successfulTools: [...successful].sort(),
        recognizedQueryTools: [...recognized].sort(),
        ignoredTools: [...ignoredMap.values()],
        evidenceSource,
        evidenceCount,
        rejectionReason: hasFailedRequiredStep
          ? TOOL_IGNORE_REASON.REQUIRED_STEP_FAILED
          : (evidenceCount > 0 ? 'NONE' : 'QUERY_EVIDENCE_MISSING'),
        ...(callRecords.length ? {callRecords} : {}),
      },
    };
  }
}
