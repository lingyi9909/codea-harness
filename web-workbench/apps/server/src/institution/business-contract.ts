/**
 * 机构排查的结构化业务结果契约与冲突处理（R1）。
 *
 * 业务背景：
 * - Agent 执行成功只代表「模型跑完了」，不等于「业务排查成功」。
 * - 必须把完整排查成功、部分取证成功、排查执行失败、排查受阻与证据不足分开：
 *   `{"status":"success","result":null}` 无查询证据、`{"status":"blocked"}` 有查询工具、
 *   `{"status":"found","summary":"权限不足，未能完成排查。"}` 状态与摘要冲突，
 *   「已查到报文返回错误码，后续数据库查询失败，证据不足」与
 *   「报文返回错误码，但查询权限不足，未能完成排查」均不得返回成功；
 *   而「已完成查询/排查，报文返回错误码，原因为机构权限不足」或
 *   「已完成排查，查出交易失败原因为机构权限不足」属于成功查出业务事实。
 *
 * 设计说明（Java 阅读提示）：
 * - 本模块是纯函数，相当于业务结果解析器 + 有序冲突仲裁器；
 * - 仲裁顺序固定为：结构化负向状态 -> 排查动作级负向信号 -> 完整成功证据
 *   -> 部分取证成功 -> 证据不足/未知；数据级错误报告只允许出现在正向证据层，
 *   绝不提前返回成功，也不靠堆叠特例正则修补反例。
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
  /** 部分取证成功：已取得局部业务事实，但排查未完整结束，不得对外报成功。 */
  PARTIAL: 'PARTIAL',
  /** 排查执行失败：排查动作本身失败，与“查到业务失败事实”严格区分。 */
  FAILED: 'FAILED',
  /** 排查受阻：权限、登录、授权、人工确认等阻断继续排查。 */
  BLOCKED: 'BLOCKED',
  /** 证据不足：无法核实结论。 */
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

/**
 * 排查动作级阻断信号：只匹配「Agent 自身无法继续排查」的表达，
 * 不把「查到的报文内容含机构权限不足」误判为 Agent 阻断。
 */
const AGENT_BLOCKED_SIGNAL =
  /查询权限不足|权限不足[，,]\s*(?:未能|无法)|无权限(?:访问|查询|执行)|访问被拒绝|需要(?:人工|登录|授权|认证|验证码|审批|用户确认)|认证失败|登录(?:已)?失效|凭证失效/;
const AGENT_FAILED_SIGNAL =
  /(?:查询|排查|执行|调用|核验)(?:过程)?失败|数据源(?:不可用|异常)|(?:数据库|连接|服务)(?:连接)?(?:失败|不可用)|未能(?:取证|核实|获取查询)/;
const INSUFFICIENT_SIGNAL =
  /证据不足|缺少(?:必要)?证据|无法(?:核实|证明|形成结论)|数据不足|不足以(?:判断|确认|得出结论)|无有效证据/;
/**
 * 数据级错误报告：查询已取回报文，报文内容本身携带错误码与原因。
 * 仅在「无排查动作失败/受阻/证据不足」且完整排查成立时，才属于业务事实成功。
 */
const DATA_LEVEL_ERROR_REPORT =
  /报文返回(?:错误码|异常|失败)|返回错误码[，,]\s*原因为|报文(?:中|的)?(?:错误码|响应码)/;
/** 完整排查确认：区分「已查完并下结论」与「只完成了一部分取证」。 */
const INVESTIGATION_COMPLETE = /已(?:完成|结束)(?:全部)?(?:查询|排查|核验)|排查(?:已)?完成/;

/** 阶段性回复特征：只表示过程，不能作为排查结论。 */
const STAGE_ONLY_REPLY =
  /正在(?:查询|排查|检索|执行|加载|分析)|(?:查询|排查|检索)中[，。！!…]*|请稍候|稍等(?:片刻|一下)|等待(?:下一|进一步|用户|人工)|需要(?:继续|确认|授权|补充输入)|是否继续|下一步(?:将|需要)/;

/** 判断最终文本是否只是阶段性回复（仅用于阻断无证据的中间文本）。 */
export function isStageOnlyReply(answer: string): boolean {
  return STAGE_ONLY_REPLY.test(answer);
}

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

/** 判断载荷字段是否包含实际业务内容；null、空串、空数组、空对象都不是有效结论。 */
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

/**
 * 解析 Skill 的结构化业务结果；只要有可识别 status 就解析，
 * 载荷是否充分交由 hasEffectivePayload 与查询证据共同判断。
 */
export function parseBusinessContract(answer: string): BusinessContract | null {
  for (const candidate of extractJsonCandidates(answer)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      // Markdown 文本中的花括号不是结构化结果，继续检查其他候选块。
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

/** 兼容旧调用方：是否存在可识别的结构化业务结果。 */
export function hasStructuredBusinessResult(answer: string): boolean {
  return parseBusinessContract(answer) !== null;
}

/**
 * 业务结果仲裁（R1 有序分层，失败优先于任何局部取证结果）：
 * 1. 结构化契约的负向状态直接生效（BLOCKED / FAILED / INSUFFICIENT_EVIDENCE）；
 * 2. 排查动作级负向信号统一先于正向证据生效：
 *    阻断(BLOCKED) > 证据不足(INSUFFICIENT_EVIDENCE) > 执行失败(FAILED)，
 *    因此「已查到错误码但后续失败/权限不足/无法核实」不会被数据级错误报告提前判成功；
 * 3. 完整排查成功：结构化正向契约（有效载荷 + 查询证据），或
 *    完整排查确认 + 查询证据（含查出报文错误码等业务事实）；
 * 4. 部分取证成功：仅有局部数据级错误报告与查询证据，排查未完整结束 -> PARTIAL；
 * 5. 正向契约载荷为空或缺少查询证据 -> INSUFFICIENT_EVIDENCE；
 * 6. 其余为阶段性回复或 UNKNOWN，交由查询证据规则继续核验。
 */
export function detectBusinessOutcome(answer: string, hasQueryEvidence: boolean): {
  outcome: BusinessOutcome;
  structured: Record<string, unknown> | null;
  reason: string;
} {
  const contract = parseBusinessContract(answer);
  const structured = contract?.structured ?? null;
  const complete = INVESTIGATION_COMPLETE.test(answer);
  const dataFinding = hasQueryEvidence && DATA_LEVEL_ERROR_REPORT.test(answer);

  // 第 1 层：结构化契约明确声明负向业务结果，直接生效。
  if (contract && contract.outcome !== BUSINESS_OUTCOME.SUCCESS) {
    return {outcome: contract.outcome, structured: contract.structured, reason: 'STRUCTURED_NEGATIVE'};
  }
  // 第 2 层：排查动作级负向信号优先于数据级错误报告与正向状态声明。
  if (AGENT_BLOCKED_SIGNAL.test(answer)) {
    return {outcome: BUSINESS_OUTCOME.BLOCKED, structured, reason: 'AGENT_BLOCKED'};
  }
  if (INSUFFICIENT_SIGNAL.test(answer)) {
    return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured, reason: 'INSUFFICIENT_EVIDENCE'};
  }
  if (AGENT_FAILED_SIGNAL.test(answer)) {
    return {outcome: BUSINESS_OUTCOME.FAILED, structured, reason: 'AGENT_FAILED'};
  }

  // 第 3 层：完整排查成功。
  if (contract) {
    if (!contract.hasEffectivePayload) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured,
        reason: 'STRUCTURED_PAYLOAD_EMPTY'};
    }
    if (!hasQueryEvidence) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured,
        reason: 'STRUCTURED_QUERY_EVIDENCE_MISSING'};
    }
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured, reason: 'STRUCTURED_SUCCESS'};
  }
  if (hasQueryEvidence && complete) {
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured: null,
      reason: dataFinding ? 'BUSINESS_ERROR_CODE_FOUND' : 'INVESTIGATION_COMPLETE'};
  }

  // 第 4 层：部分取证成功，已取得业务事实但不足以形成完整结论。
  if (dataFinding) {
    return {outcome: BUSINESS_OUTCOME.PARTIAL, structured: null, reason: 'PARTIAL_EVIDENCE'};
  }
  if (isStageOnlyReply(answer)) {
    return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured: null, reason: 'STAGE_ONLY_REPLY'};
  }
  return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured: null, reason: 'NO_STRUCTURED_CONTRACT'};
}
