/**
 * 机构排查结果证据核验（AG05）。
 *
 * 业务背景：
 * - B 平台没有人工交互入口，模型只回复“正在查询，请稍候”或“权限不足，未能完成”时，
 *   旧实现会把这段中间回复当成排查成功并返回给 B。
 * - 方案 D1 要求不能仅凭关键词或模型自报判断成功：必须有可核验的查询记录
 *   （原生工具成功事件/消息快照中的成功工具调用，或 Skill 输出的结构化业务结果）。
 *
 * 设计说明（Java 阅读提示）：
 * - 本文件是纯函数模块，不访问 SQLite 或 OpenCode，便于用普通单元测试覆盖各类回复样本。
 * - 只读取原生消息与事件的固定结构字段，不持久化工具参数、SQL、报文内容或模型推理。
 */
import {DIAGNOSTIC_EVENT} from './constants.ts';

/** 只读快照中的消息结构（只声明本模块实际使用的字段，兼容不同 OpenCode 版本）。 */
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
    tool?: string;
    callID?: string;
    id?: string;
    state?: {status?: string; error?: unknown};
  }>;
};

/** 可用于证明“确实发起并完成业务查询”的固定工具名前缀。 */
const QUERY_TOOL_PREFIXES = [
  'dbhub_',
  'dbhub',
  'mcp__dbhub',
  'shell',
  'skill',
  'read',
  'glob',
  'grep',
  'list',
] as const;

/** 只保留固定标识，拒绝把工具返回的业务文本写入诊断。 */
const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;

export type BusinessEvidence = {
  /** 本轮存在已完成的业务查询工具调用。 */
  hasCompletedQueryTool: boolean;
  /** 工具调用名称白名单摘要（仅固定标识，不含参数）。 */
  queryToolNames: string[];
  /** Skill 返回了可识别的结构化业务结果。 */
  hasStructuredResult: boolean;
  /** 有查询记录，且结论明确表示无匹配报文（合法的无数据成功场景）。 */
  noMatchConfirmed: boolean;
};

/** 阶段性回复特征：只表示过程，不能作为排查结论。 */
const STAGE_ONLY_REPLY =
  /正在(?:查询|排查|检索|执行|加载|分析)|(?:查询|排查|检索)中[，。！!…]*|请稍候|稍等(?:片刻|一下)|等待(?:下一|进一步|用户|人工)|需要(?:继续|确认|授权|补充输入)|是否继续|下一步(?:将|需要)/;

/** 明确表示无匹配报文的结论；必须同时有查询证据才允许判定为无数据成功。 */
const NO_MATCH_REPLY =
  /未(?:查询|查到|找到|检索到)(?:到)?(?:任何)?(?:匹配|相关|对应)?(?:的)?(?:报文|记录|数据)|无(?:匹配|相关|对应)(?:的)?(?:报文|记录|数据)|没有(?:匹配|相关|对应)(?:的)?(?:报文|记录|数据)|共\s*0\s*条|总计\s*0\s*条/;

export function isQueryTool(toolName: unknown): toolName is string {
  return typeof toolName === 'string' && SAFE_TOOL_NAME.test(toolName) &&
    QUERY_TOOL_PREFIXES.some(prefix => toolName === prefix || toolName.startsWith(prefix));
}

/**
 * 判断最终文本是否只是阶段性回复。
 * 注意：仅用于阻断“无查询证据的中间文本”，不用于否定带完整查询证据的最终结论。
 */
export function isStageOnlyReply(answer: string): boolean {
  return STAGE_ONLY_REPLY.test(answer);
}

/** 尝试解析 Skill 输出的结构化业务结果；旧版 Skill 的纯文本不解析。 */
export function hasStructuredBusinessResult(answer: string): boolean {
  const candidates: string[] = [];
  const fenced = answer.match(/```(?:json)?\s*([\s\S]*?)```/gi);
  if (fenced) {
    for (const block of fenced) {
      candidates.push(block.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim());
    }
  }
  const trimmed = answer.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        continue;
      }
      const hasStatus = typeof parsed.status === 'string' &&
        ['found', 'no_match', 'blocked', 'insufficient_evidence', 'success', 'empty'].includes(parsed.status);
      const hasPayload = ['result', 'summary', 'records', 'matches', 'evidence', 'conclusion']
        .some(key => Object.hasOwn(parsed, key));
      if (hasStatus && hasPayload) {
        return true;
      }
    } catch {
      // 普通 Markdown 文本中的花括号不是结构化结果，继续检查其他候选块。
    }
  }
  return false;
}

/**
 * 从本轮消息中提取已完成的业务查询证据。
 *
 * @param messages 快照中的消息（desc 或 asc 均可）
 * @param baselineMessageIds 投递 Prompt 之前已存在的消息 ID；旧消息不得作为本轮证据
 */
export function collectQueryEvidence(
  messages: readonly SnapshotMessage[],
  baselineMessageIds: ReadonlySet<string>,
): BusinessEvidence {
  const queryToolNames = new Set<string>();
  for (const message of messages) {
    if (message.type !== 'assistant' || (message.id && baselineMessageIds.has(message.id))) {
      continue;
    }
    for (const part of message.content ?? []) {
      if (part.type !== 'tool') {
        continue;
      }
      const stateStatus = part.state?.status;
      if (stateStatus !== 'success' && stateStatus !== 'completed') {
        continue;
      }
      if (isQueryTool(part.tool)) {
        queryToolNames.add(part.tool);
      }
    }
  }
  const names = [...queryToolNames].sort();
  return {
    hasCompletedQueryTool: names.length > 0,
    queryToolNames: names,
    hasStructuredResult: false,
    noMatchConfirmed: false,
  };
}

/** 结合最终结论补全证据判定。 */
export function finalizeEvidence(evidence: BusinessEvidence, answer: string): BusinessEvidence {
  const hasStructuredResult = hasStructuredBusinessResult(answer);
  const hasQuery = evidence.hasCompletedQueryTool || hasStructuredResult;
  return {
    ...evidence,
    hasStructuredResult,
    noMatchConfirmed: hasQuery && NO_MATCH_REPLY.test(answer),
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
