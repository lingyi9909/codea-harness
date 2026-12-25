/**
 * 查询证据聚合器（R14-2 / R14-8 拆分：查询证据聚合模块）。
 *
 * 职责：
 * - 按调用归属合并 EVENT（原生事件）、SNAPSHOT（主会话快照）、SUBAGENT（已验证子会话快照）三种来源；
 * - 同源按 callId 去重、跨来源合并来源标签，快照每次重建避免 running 中间态残留；
 * - 汇总七个标准诊断字段，交给状态机做业务结果仲裁。
 *
 * 安全边界：只聚合分类结果与固定工具名/原因码，不保存也不输出 input/output 原文。
 */
import type {SnapshotMessage} from './result-evidence.ts';
import {
  CHILD_SESSION_DIAGNOSTIC_NAME,
  type EvidenceSource,
  type IgnoredToolDiagnostic,
  type QueryEvidenceDiagnostics,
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
};

const SOURCE_PRIORITY: Record<EvidenceSource, number> = {
  EVENT: 1,
  SNAPSHOT: 2,
  SUBAGENT: 3,
};

export type QueryEvidenceSummary = {
  hasCompletedQueryTool: boolean;
  queryToolNames: string[];
  diagnostics: QueryEvidenceDiagnostics;
};

/**
 * 单轮工具证据聚合器：合并事件流、主会话快照与已验证子会话快照。
 * - 同一 callId 在事件与快照中重复出现时只计一条证据，来源标签合并记录；
 * - 快照信息完整时以快照分类为准，避免事件缺 input 误判为未识别；
 * - 子会话记录使用 `sub:<childSessionID>:` 前缀作用域，不与主会话或其他子会话串号；
 * - 状态机只持有本聚合器，不直接堆叠工具分类细节。
 */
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

  recordEvent(observation: ToolObservation, scope = ''): void {
    const classification = classifyToolObservation(observation, this.policy);
    const key = ToolEvidenceAccumulator.keyOf(observation, scope);
    const previous = this.eventRecords.get(key);
    this.eventRecords.set(key, {
      key,
      priority: SOURCE_PRIORITY.EVENT,
      classification,
      source: observation.source,
      // 事件先记录工具名（input.started/called）后收到 success 时，保留已知的工具输入；
      // 但明确的脚本失败/分支不确定结论不允许被无参数事件覆盖回成功。
      ...(previous?.classification.isQuery && !classification.isQuery &&
        classification.reason === 'QUERY_SCRIPT_NOT_RECOGNIZED' &&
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

  /** 汇总去重后的证据与 R14-3 七字段诊断。 */
  summarize(): QueryEvidenceSummary {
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

    for (const reason of this.contextRejections) {
      const ignoredKey = CHILD_SESSION_DIAGNOSTIC_NAME + ':' + reason;
      if (!ignoredMap.has(ignoredKey)) {
        ignoredMap.set(ignoredKey, {name: CHILD_SESSION_DIAGNOSTIC_NAME, reason});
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
