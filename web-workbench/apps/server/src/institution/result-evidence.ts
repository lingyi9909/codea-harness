/**
 * 机构排查结果证据核验（AG05 / R1）。
 *
 * 业务背景：
 * - B 平台没有人工交互入口，模型只回复“正在查询，请稍候”或“权限不足，未能完成”时，
 *   旧实现会把这段中间回复当成排查成功并返回给 B。
 * - 方案 D1 要求不能仅凭关键词或模型自报判断成功：必须有可核验的查询记录
 *   （原生工具成功事件/消息快照中的成功业务查询工具调用），再结合结构化业务契约仲裁。
 *
 * 设计说明（Java 阅读提示）：
 * - 本文件是纯函数模块，不访问 SQLite 或 OpenCode，便于用普通单元测试覆盖各类回复样本。
 * - 只读取原生消息与事件的固定结构字段，不持久化工具参数、SQL、报文内容或模型推理。
 * - 业务状态与冲突仲裁已拆分至 business-contract.ts，本文件专注查询证据与消息归属。
 */
import {DIAGNOSTIC_EVENT} from './constants.ts';
import {
  type BusinessContract,
  isStageOnlyReply,
  investigationNarrative,
  parseBusinessContract,
} from './business-contract.ts';
import {
  type QueryEvidenceDiagnostics,
  type QueryEvidencePolicy,
  ToolEvidenceAccumulator,
  classifyToolObservation,
  defaultQueryEvidencePolicy,
} from './query-evidence.ts';

export {BUSINESS_OUTCOME, detectBusinessOutcome, hasStructuredBusinessResult,
  isStageOnlyReply, type BusinessOutcome} from './business-contract.ts';
export {type QueryEvidenceDiagnostics, type QueryEvidencePolicy} from './query-evidence.ts';

/**
 * 只读快照中的消息结构（只声明本模块实际使用的字段，兼容不同 OpenCode 版本）。
 * OpenCode 2.4.x 工具 part 的真实字段是 name + id + state.status(completed)，
 * 同时保留 tool / callID / success 兼容历史测试夹具与旧版本。
 */
export type SnapshotMessage = {
  id?: string;
  type: string;
  time?: {created?: number; completed?: number};
  finish?: string;
  error?: unknown;
  outcome?: string;
  content?: Array<{
    type: string;
    text?: string;
    name?: string;
    tool?: string;
    callID?: string;
    id?: string;
    executed?: boolean;
    state?: {
      status?: string;
      error?: unknown;
      input?: unknown;
      content?: unknown;
      metadata?: Record<string, unknown>;
      output?: unknown;
      executed?: boolean;
    };
  }>;
};

export type BusinessEvidence = {
  /** 本轮存在已完成的业务查询工具调用。 */
  hasCompletedQueryTool: boolean;
  /** 工具调用名称白名单摘要（仅固定标识，不含参数）。 */
  queryToolNames: string[];
  /** Skill 返回了可识别的结构化业务结果。 */
  hasStructuredResult: boolean;
  /** 有查询记录，且结论明确表示无匹配报文（合法的无数据成功场景）。 */
  noMatchConfirmed: boolean;
  /** R14-3：观测工具、采纳/忽略原因与证据来源诊断（仅固定标识与原因码）。 */
  queryEvidence?: QueryEvidenceDiagnostics;
};

/** 明确表示无匹配报文的结论；必须同时有查询证据才允许判定为无数据成功。 */
const NO_MATCH_REPLY =
  /未(?:查询|查到|找到|检索到)(?:到)?(?:任何)?(?:匹配|相关|对应)?(?:的)?(?:报文|记录|数据)|无(?:匹配|相关|对应)(?:的)?(?:报文|记录|数据)|没有(?:匹配|相关|对应)(?:的)?(?:报文|记录|数据)|共\s*0\s*条|总计\s*0\s*条/;

/** 兼容旧调用方：返回解析后的结构化业务对象。 */
export function parseStructuredResult(answer: string): Record<string, unknown> | null {
  return parseBusinessContract(answer)?.structured ?? null;
}

/**
 * 仅按工具名称判断其是否属于业务查询名称（不含 Shell 命令上下文）。
 * Shell 脚本是否属于查询需要结合 input.command 由 classifyToolObservation 判定。
 */
export function isQueryTool(toolName: unknown): boolean {
  return classifyToolObservation({name: toolName, status: 'completed', source: 'EVENT'},
    defaultQueryEvidencePolicy()).isQuery;
}

/**
 * 从本轮消息中提取已完成的业务查询证据（统一走 query-evidence 识别器）。
 * 兼容真实 OpenCode 的 part.name / part.id / completed 以及历史夹具的 tool / callID / success。
 */
export function collectQueryEvidence(
  messages: readonly SnapshotMessage[],
  baselineMessageIds: ReadonlySet<string>,
  policy: QueryEvidencePolicy = defaultQueryEvidencePolicy(),
): BusinessEvidence {
  const accumulator = new ToolEvidenceAccumulator(policy);
  accumulator.recordSnapshot(messages, baselineMessageIds);
  const summary = accumulator.summarize();
  return {
    hasCompletedQueryTool: summary.hasCompletedQueryTool,
    queryToolNames: summary.queryToolNames,
    hasStructuredResult: false,
    noMatchConfirmed: false,
    queryEvidence: summary.diagnostics,
  };
}

/**
 * 结合最终结论补全证据判定；结构化声明不替代业务查询工具记录。
 * 无匹配数据与阶段性回复统一在业务叙述文本上判断，避免 records/data 中的数据状态误导；
 * 可传入已解析的 contract 复用结果，原 answer 不改写、完整保留用于业务展示。
 */
export function finalizeEvidence(
  evidence: BusinessEvidence,
  answer: string,
  contract?: BusinessContract | null,
): BusinessEvidence {
  const parsed = contract === undefined ? parseBusinessContract(answer) : contract;
  const narrative = investigationNarrative(answer, parsed);
  const hasQuery = evidence.hasCompletedQueryTool;
  return {
    ...evidence,
    hasStructuredResult: parsed !== null,
    noMatchConfirmed: hasQuery && NO_MATCH_REPLY.test(narrative) &&
      !isStageOnlyReply(answer, parsed),
  };
}

/**
 * 找出本轮最终完成的 assistant 文本消息。
 * 规则：
 * - 忽略投递前基线消息，防止旧回复覆盖本轮事实；
 * - 只采纳已完成的 assistant 消息，且排除工具调用回合（finish='tool-calls'）与错误回复；
 * - 若存在多条，取时间最新的一条（相同时间取快照靠前的一条，即消息列表较新的那条）。
 */
export function findRoundFinalAnswer(
  messages: readonly SnapshotMessage[],
  baselineMessageIds: ReadonlySet<string>,
): {messageId: string; answer: string; error: unknown; hasError: boolean} | null {
  const candidates: Array<{message: SnapshotMessage; answer: string}> = [];
  for (const message of messages) {
    if (message.type !== 'assistant' || (message.id && baselineMessageIds.has(message.id))) {
      continue;
    }
    if (!message.time?.completed || message.finish === 'tool-calls') {
      continue;
    }
    const answer = (message.content ?? [])
      .flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])
      .join('\n')
      .trim();
    candidates.push({message, answer});
  }
  if (!candidates.length) {
    return null;
  }
  candidates.sort((left, right) =>
    (right.message.time?.completed ?? 0) - (left.message.time?.completed ?? 0));

  // 明确错误回复优先于同轮其他文本，防止旧中间回复掩盖原生失败。
  const failed = candidates.find(item => Boolean(item.message.error) || item.message.finish === 'error');
  const selected = failed ?? candidates[0];
  return {
    messageId: selected.message.id ?? 'unknown',
    answer: selected.answer,
    error: selected.message.error ?? null,
    hasError: Boolean(selected.message.error) || selected.message.finish === 'error',
  };
}

/** 本轮空闲终态消息（OpenCode 的 type='idle'，outcome 表征整轮结果）。 */
export function findRoundIdleOutcome(
  messages: readonly SnapshotMessage[],
  baselineMessageIds: ReadonlySet<string>,
): string | undefined {
  for (const message of messages) {
    if (message.type !== 'idle' || (message.id && baselineMessageIds.has(message.id))) {
      continue;
    }
    if (typeof message.outcome === 'string') {
      return message.outcome;
    }
  }
  return undefined;
}

/** 诊断事件名集中引用，避免各模块硬编码字符串。 */
export const RESULT_DIAGNOSTIC_EVENTS = {
  EVIDENCE_RECHECK: DIAGNOSTIC_EVENT.RESULT_EVIDENCE_RECHECK,
  EVIDENCE_MISSING: DIAGNOSTIC_EVENT.RESULT_EVIDENCE_MISSING,
  RESULT_TRUNCATED: DIAGNOSTIC_EVENT.RESULT_TRUNCATED,
  LEGACY_TERMINAL_FALLBACK: DIAGNOSTIC_EVENT.LEGACY_TERMINAL_FALLBACK,
} as const;
