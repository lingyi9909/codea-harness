/**
 * 机构排查的结构化业务结果契约与有序仲裁（R17-2 简化版）。
 *
 * 设计原则：
 * - 严格区分「排查任务自身执行失败」与「排查发现的目标系统业务失败」：
 *   禁止仅凭最终自然语言回答中出现“查询失败”“数据源异常”“未能完成”等词将任务判为 FAILED；
 * - 仅接受显式结构化负向状态（status=failed/error/timeout/blocked/denied/forbidden）触发
 *   BUSINESS_FAILED / BUSINESS_BLOCKED；
 * - 明确指向排查未完成、仅取得部分证据、证据不足或阶段性回复的叙述仍拦截成功，统一落 UNKNOWN，
 *   不误报完整成功，也不误判为 FAILED；
 * - 已有有效查询证据且未声明上述未闭环状态时，包含目标系统故障根因的报告正常返回 SUCCEEDED。
 */
/** 结构化结果中的业务状态枚举（Skill 输出契约）。 */
export const STRUCTURED_BUSINESS_STATUS = {
  FOUND: 'found',
  SUCCESS: 'success',
  NO_MATCH: 'no_match',
  EMPTY: 'empty',
  BLOCKED: 'blocked',
  DENIED: 'denied',
  FORBIDDEN: 'forbidden',
  FAILED: 'failed',
  ERROR: 'error',
  TIMEOUT: 'timeout',
  INSUFFICIENT_EVIDENCE: 'insufficient_evidence',
  UNVERIFIED: 'unverified',
  UNKNOWN: 'unknown',
  INCOMPLETE: 'incomplete',
} as const;

/** Agent 执行结束后的业务结果分类；SUCCESS/PARTIAL 仍须通过查询证据核验。 */
export const BUSINESS_OUTCOME = {
  /** 完整排查成功：已形成可核验结论或查出业务事实。 */
  SUCCESS: 'SUCCESS',
  /** 部分取证或排查未闭环：不得对外报完整成功（状态机落 UNKNOWN）。 */
  PARTIAL: 'PARTIAL',
  /** 结构化排查状态明确声明失败（仅由显式结构化契约触发）。 */
  FAILED: 'FAILED',
  /** 结构化排查状态明确声明受阻（仅由显式结构化契约触发）。 */
  BLOCKED: 'BLOCKED',
  /** 证据不足：无法核实结论（状态机落 UNKNOWN）。 */
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  UNKNOWN: 'UNKNOWN',
} as const;
export type BusinessOutcome = (typeof BUSINESS_OUTCOME)[keyof typeof BUSINESS_OUTCOME];

export type BusinessContract = {
  status: string;
  structured: Record<string, unknown>;
  outcome: BusinessOutcome;
  /** found/success 必须携带非空业务载荷；no_match/empty 允许空结果。 */
  hasEffectivePayload: boolean;
};

const POSITIVE_STATUSES = new Set<string>([
  STRUCTURED_BUSINESS_STATUS.FOUND,
  STRUCTURED_BUSINESS_STATUS.SUCCESS,
  STRUCTURED_BUSINESS_STATUS.NO_MATCH,
  STRUCTURED_BUSINESS_STATUS.EMPTY,
]);
const BLOCKED_STATUSES = new Set<string>([
  STRUCTURED_BUSINESS_STATUS.BLOCKED,
  STRUCTURED_BUSINESS_STATUS.DENIED,
  STRUCTURED_BUSINESS_STATUS.FORBIDDEN,
]);
const FAILED_STATUSES = new Set<string>([
  STRUCTURED_BUSINESS_STATUS.FAILED,
  STRUCTURED_BUSINESS_STATUS.ERROR,
  STRUCTURED_BUSINESS_STATUS.TIMEOUT,
]);
const INSUFFICIENT_STATUSES = new Set<string>([
  STRUCTURED_BUSINESS_STATUS.INSUFFICIENT_EVIDENCE,
  STRUCTURED_BUSINESS_STATUS.UNVERIFIED,
  STRUCTURED_BUSINESS_STATUS.UNKNOWN,
  STRUCTURED_BUSINESS_STATUS.INCOMPLETE,
]);
const PAYLOAD_KEYS = ['result', 'summary', 'records', 'matches', 'evidence', 'conclusion', 'data', 'message'];

/** 结构化结果中用于评估排查完成度的业务叙述字段；records/data/result 等为被查询业务数据。 */
const NARRATIVE_KEYS = ['summary', 'message', 'conclusion', 'reason', 'detail', 'description'];

/** 证据不足信号：不得误报完整成功（映射为 UNKNOWN，绝不误判为 FAILED）。 */
const INSUFFICIENT_SIGNAL =
  /证据不足|缺少(?:必要)?证据|无法(?:核实|证明|形成结论)|数据不足|不足以(?:判断|确认|得出结论)|无有效证据/;

/**
 * 明确排查未完成或仅取得部分证据的信号（仅指向排查/取证/核验动作，不匹配目标系统“查询失败”“交易未完成”）：
 * 命中时统一返回 PARTIAL（状态机落 UNKNOWN），不凭自然语言直接判 FAILED。
 */
const PARTIAL_SIGNAL =
  /(?:排查|取证|核验)(?:过程)?(?:尚未|未能?|待|无法)(?:完成|结束|继续|闭环)|(?:排查|取证)(?:被)?(?:中断|终止)|(?:尚未|未能?|待|无法)(?:完成|结束|继续)(?:本次|当前|此次|本轮|全部){0,2}(?:的)?(?:排查|取证|核验)|(?:尚未|待)(?:核验|查询|取证|排查)(?:其余|剩余|其他|全部|所有)|(?:其余|剩余)(?:记录|报文|数据|部分)?(?:尚未|未|待)(?:核验|查询|排查|取证|完成)|(?:仅|只)(?:查到|查询到|完成|取得|核验|查得)(?:部分|第一条)/;

/** 阶段性回复特征：只表示过程，不能作为排查结论。 */
const STAGE_ONLY_REPLY =
  /正在(?:查询|排查|检索|执行|加载|分析)|(?:查询|排查|检索)中[，。！!…]*|请稍候|稍等(?:片刻|一下)|等待(?:下一|进一步|用户|人工)|需要(?:继续|确认|授权|补充输入)|是否继续|下一步(?:将|需要)/;

function extractJsonCandidates(answer: string): string[] {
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
  return candidates;
}

/**
 * 统一提取用于排查状态判断的业务叙述文本：
 * 结构化结果先解析再判断，只取摘要/结论等业务叙述字段；
 * records/data/result 等载荷是被查询业务数据，其中的状态或过程描述不得影响执行状态判断。
 */
export function investigationNarrative(
  answer: string,
  contract?: BusinessContract | null,
): string {
  const parsed = contract === undefined ? parseBusinessContract(answer) : contract;
  if (!parsed) {
    return answer;
  }
  let prose = answer;
  for (const candidate of extractJsonCandidates(answer)) {
    prose = prose.replace(candidate, ' ');
  }
  const narrative: string[] = [prose];
  for (const key of NARRATIVE_KEYS) {
    const value = parsed.structured[key];
    if (typeof value === 'string') {
      narrative.push(value);
    }
  }
  return narrative.join('\n');
}

/** 判断最终文本是否只是阶段性回复（仅基于业务叙述文本，不扫描数据载荷）。 */
export function isStageOnlyReply(answer: string, contract?: BusinessContract | null): boolean {
  return STAGE_ONLY_REPLY.test(investigationNarrative(answer, contract));
}

function hasEffectiveValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0 && value.trim().toLowerCase() !== 'null';
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

function outcomeForStatus(status: string, ok: unknown): BusinessOutcome | null {
  if (BLOCKED_STATUSES.has(status)) {
    return BUSINESS_OUTCOME.BLOCKED;
  }
  if (FAILED_STATUSES.has(status) || ok === false) {
    return BUSINESS_OUTCOME.FAILED;
  }
  if (INSUFFICIENT_STATUSES.has(status)) {
    return BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE;
  }
  if (POSITIVE_STATUSES.has(status)) {
    return BUSINESS_OUTCOME.SUCCESS;
  }
  return null;
}

/** 解析 Skill 的结构化业务结果；载荷是否充分交由 hasEffectivePayload 与查询证据共同判断。 */
export function parseBusinessContract(answer: string): BusinessContract | null {
  for (const candidate of extractJsonCandidates(answer)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const structured = parsed as Record<string, unknown>;
    const status = typeof structured.status === 'string' ? structured.status.trim().toLowerCase() : '';
    const outcome = outcomeForStatus(status, structured.ok);
    if (!outcome) {
      continue;
    }
    const requiresPayload = status === STRUCTURED_BUSINESS_STATUS.FOUND ||
      status === STRUCTURED_BUSINESS_STATUS.SUCCESS;
    const hasEffectivePayload = requiresPayload
      ? PAYLOAD_KEYS.some(key => hasEffectiveValue(structured[key]))
      : true;
    return {status, structured, outcome, hasEffectivePayload};
  }
  return null;
}

/**
 * 业务结果判定（R17-2 简化四层）：
 * 1. 显式结构化负向状态（blocked / failed / insufficient_evidence）直接生效；
 * 2. 明确证据不足、排查未闭环/部分取证或阶段性回复拦截成功（落 UNKNOWN，不判 FAILED）；
 * 3. 结构化正向契约校验有效载荷与查询证据；
 * 4. 普通业务报告只要具备已验证查询证据即正常成功，允许包含目标系统故障或业务失败原因。
 */
export function detectBusinessOutcome(
  answer: string,
  hasQueryEvidence: boolean,
  parsedContract?: BusinessContract | null,
): {
  outcome: BusinessOutcome;
  structured: Record<string, unknown> | null;
  reason: string;
} {
  const contract = parsedContract === undefined ? parseBusinessContract(answer) : parsedContract;
  const structured = contract?.structured ?? null;
  const narrative = investigationNarrative(answer, contract);

  // 第 1 层：结构化排查状态显式负向声明（确定性契约）。
  if (contract && contract.outcome !== BUSINESS_OUTCOME.SUCCESS) {
    const reason = contract.outcome === BUSINESS_OUTCOME.BLOCKED
      ? 'STRUCTURED_STATUS_BLOCKED'
      : contract.outcome === BUSINESS_OUTCOME.FAILED
        ? 'STRUCTURED_STATUS_FAILED'
        : 'STRUCTURED_STATUS_INSUFFICIENT';
    return {outcome: contract.outcome, structured: contract.structured, reason};
  }

  // 第 2 层：明确未完成/部分取证/证据不足/阶段性回复 -> 不得报完整成功（由状态机落 UNKNOWN）。
  if (INSUFFICIENT_SIGNAL.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured, reason: 'INSUFFICIENT_EVIDENCE'};
  }
  if (PARTIAL_SIGNAL.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.PARTIAL, structured, reason: 'PARTIAL_EVIDENCE'};
  }
  if (STAGE_ONLY_REPLY.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured, reason: 'STAGE_ONLY_REPLY'};
  }

  // 第 3 层：结构化正向契约必须载荷非空且具备真实查询证据。
  if (contract) {
    if (!contract.hasEffectivePayload) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured, reason: 'STRUCTURED_PAYLOAD_EMPTY'};
    }
    if (!hasQueryEvidence) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured,
        reason: 'STRUCTURED_QUERY_EVIDENCE_MISSING'};
    }
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured, reason: 'STRUCTURED_SUCCESS'};
  }

  // 第 4 层：已有真实查询证据且无未闭环信号，允许正常返回包含目标系统业务失败原因的分析报告。
  if (hasQueryEvidence) {
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured: null, reason: 'VERIFIED_QUERY_ANSWER'};
  }
  return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured: null, reason: 'QUERY_EVIDENCE_MISSING'};
}
