/**
 * 机构排查结果证据核验。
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
import {
  type BusinessContract,
  isStageOnlyReply,
  investigationNarrative,
  parseBusinessContract,
} from './business-contract.ts';
import type {QueryEvidenceDiagnostics} from './query-evidence.ts';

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
    state?: {
      status?: string;
      error?: unknown;
      input?: unknown;
      content?: unknown;
      metadata?: Record<string, unknown>;
      output?: unknown;
    };
  }>;
};

export type BusinessEvidence = {
  /** 本轮存在已完成的业务查询工具调用（严格查询证据）。 */
  hasCompletedQueryTool: boolean;
  /** R18：默认零配置下本轮存在真实完成的业务脚本执行（与严格查询证据解耦）。 */
  hasCompletedBusinessExecution?: boolean;
  /** R18：本轮存在已执行 Python 脚本最终失败且未在后续重试中恢复。 */
  hasUnrecoveredScriptFailure?: boolean;
  /** R16-8：显式配置的必要步骤脚本执行失败且未在后续重试中恢复。 */
  hasFailedRequiredStep?: boolean;
  /** R16-12：显式配置的必要步骤脚本在本轮完全未找到调用记录。 */
  hasMissingRequiredStep?: boolean;
  /** R16-12：本轮全部有效查询证据均为明确空结果（支持无数据提前结束）。 */
  allQueryResultsEmpty?: boolean;
  /** 工具调用名称白名单摘要（仅固定标识，不含参数）。 */
  queryToolNames: string[];
  /** Skill 返回了可识别的结构化业务结果。 */
  hasStructuredResult: boolean;
  /** 有查询记录或有效业务执行，且结论明确表示无匹配报文（合法的无数据成功场景）。 */
  noMatchConfirmed: boolean;
  /** R14-3：观测工具、采纳/忽略原因与证据来源诊断（仅固定标识与原因码）。 */
  queryEvidence?: QueryEvidenceDiagnostics;
};

/**
 * R18：判断本轮是否具备足以支撑最终成功判定的真实业务执行事实。
 * - 具备严格查询证据（DBHub / 显式配置脚本 / 配置 MCP / 结构化业务数据查询）直接通过；
 * - 未命中严格查询证据但存在默认业务脚本执行且无未恢复脚本失败时，允许按真实业务执行放行。
 */
export function hasEffectiveBusinessExecution(
  evidence: Pick<BusinessEvidence, 'hasCompletedQueryTool' | 'hasCompletedBusinessExecution' | 'hasUnrecoveredScriptFailure'>,
): boolean {
  return evidence.hasCompletedQueryTool ||
    (Boolean(evidence.hasCompletedBusinessExecution) && !evidence.hasUnrecoveredScriptFailure);
}

/** 明确表示无匹配报文的结论；必须同时有查询证据才允许判定为无数据成功。 */
const NO_MATCH_REPLY =
  /未(?:查询|查到|找到|检索到)(?:到)?(?:任何)?(?:匹配|相关|对应)?(?:的)?(?:报文|记录|数据)|无(?:匹配|相关|对应)(?:的)?(?:报文|记录|数据)|没有(?:匹配|相关|对应)(?:的)?(?:报文|记录|数据)|共\s*0\s*条|总计\s*0\s*条/;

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
  const hasEffective = hasEffectiveBusinessExecution(evidence);
  return {
    ...evidence,
    hasStructuredResult: parsed !== null,
    noMatchConfirmed: hasEffective && NO_MATCH_REPLY.test(narrative) &&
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
