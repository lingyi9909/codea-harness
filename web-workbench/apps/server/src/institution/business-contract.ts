/**
 * 机构排查的结构化业务结果契约与冲突处理（R1）。
 *
 * 业务背景：
 * - Agent 执行成功只代表「模型跑完了」，不等于「业务排查成功」。
 * - 必须把四类事实分开：Agent 执行失败、业务排查成功（含查到业务失败原因）、
 *   业务排查受阻/失败、业务结果未知。
 * - 审核反例显示，不能仅凭 `status: success` 或大量关键词正则得出结论：
 *   `{"status":"success","result":null}` 无查询证据、`{"status":"blocked"}` 有查询工具、
 *   `{"status":"found","summary":"权限不足，未能完成排查。"}` 状态与摘要冲突，
 *   都必须按契约与证据核验；而「已完成查询，报文返回错误码，原因为机构权限不足」
 *   是成功查出业务事实，不是 Agent 失败。
 *
 * 设计说明（Java 阅读提示）：
 * - 本模块是纯函数，相当于业务结果解析器 + 冲突仲裁器；
 * - 判定时先解析结构化契约，再用少量「排查动作级」信号做冲突仲裁，
 *   避免把报文内容里的业务错误码误当成 Agent 执行失败。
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

/** Agent 执行结束后的业务结果分类。SUCCESS 仍须通过有效查询证据核验。 */
export const BUSINESS_OUTCOME = {
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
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
 * 数据级错误报告：Agent 已完成查询并取回报文，报文内容本身携带错误码与原因。
 * 这属于业务排查成功查出的客观事实，必须保留为 SUCCEEDED 返回 B 平台。
 */
const DATA_LEVEL_ERROR_REPORT =
  /报文返回(?:错误码|异常|失败)|返回错误码[，,]\s*原因为|报文(?:中|的)?(?:错误码|响应码)/;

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
 * 业务结果仲裁（R1）：
 * 1. 数据级错误报告 + 已查询证据 -> 成功查出业务失败原因，判定 SUCCESS；
 * 2. 结构化契约的负向状态直接生效（失败优先于成功证据）；
 * 3. 结构化正向状态与排查动作级负向文本冲突时，按负向文本判定；
 * 4. 正向结论必须有有效载荷和已完成查询工具证据；否则 INSUFFICIENT_EVIDENCE（UNKNOWN）；
 * 5. 无结构化契约时只采用少量排查动作级信号，其余交由查询证据规则处理。
 */
export function detectBusinessOutcome(answer: string, hasQueryEvidence: boolean): {
  outcome: BusinessOutcome;
  structured: Record<string, unknown> | null;
  reason: string;
} {
  const contract = parseBusinessContract(answer);
  const dataFinding = hasQueryEvidence && DATA_LEVEL_ERROR_REPORT.test(answer) &&
    (!contract || contract.outcome === BUSINESS_OUTCOME.SUCCESS);
  if (dataFinding) {
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured: contract?.structured ?? null,
      reason: 'BUSINESS_ERROR_CODE_FOUND'};
  }

  if (contract) {
    if (contract.outcome !== BUSINESS_OUTCOME.SUCCESS) {
      return {outcome: contract.outcome, structured: contract.structured, reason: 'STRUCTURED_NEGATIVE'};
    }
    if (AGENT_BLOCKED_SIGNAL.test(answer)) {
      return {outcome: BUSINESS_OUTCOME.BLOCKED, structured: contract.structured,
        reason: 'STRUCTURED_TEXT_CONFLICT_BLOCKED'};
    }
    if (INSUFFICIENT_SIGNAL.test(answer)) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured: contract.structured,
        reason: 'STRUCTURED_TEXT_CONFLICT_INSUFFICIENT'};
    }
    if (AGENT_FAILED_SIGNAL.test(answer)) {
      return {outcome: BUSINESS_OUTCOME.FAILED, structured: contract.structured,
        reason: 'STRUCTURED_TEXT_CONFLICT_FAILED'};
    }
    if (!contract.hasEffectivePayload) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured: contract.structured,
        reason: 'STRUCTURED_PAYLOAD_EMPTY'};
    }
    if (!hasQueryEvidence) {
      return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured: contract.structured,
        reason: 'STRUCTURED_QUERY_EVIDENCE_MISSING'};
    }
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured: contract.structured, reason: 'STRUCTURED_SUCCESS'};
  }

  // 无结构化契约的旧版 Skill：仅识别明确的排查动作级失败，避免误伤业务报文内容。
  if (AGENT_BLOCKED_SIGNAL.test(answer)) {
    return {outcome: BUSINESS_OUTCOME.BLOCKED, structured: null, reason: 'AGENT_BLOCKED'};
  }
  if (INSUFFICIENT_SIGNAL.test(answer)) {
    return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured: null, reason: 'INSUFFICIENT_EVIDENCE'};
  }
  if (AGENT_FAILED_SIGNAL.test(answer)) {
    return {outcome: BUSINESS_OUTCOME.FAILED, structured: null, reason: 'AGENT_FAILED'};
  }
  if (isStageOnlyReply(answer)) {
    return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured: null, reason: 'STAGE_ONLY_REPLY'};
  }
  return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured: null, reason: 'NO_STRUCTURED_CONTRACT'};
}
