/**
 * 机构排查的结构化业务结果契约与有序仲裁（R1 / P0-5）。
 *
 * 业务背景：
 * - Agent 执行成功只代表「模型跑完了」，不等于「业务排查成功」。
 * - 必须把四类事实分开：完整排查成功、部分取证成功、排查执行失败/受阻、证据不足：
 *   `{"status":"success","result":null}` 无查询证据、`{"status":"blocked"}` 有查询工具、
 *   `{"status":"found","summary":"权限不足，未能完成排查。"}` 状态与摘要冲突，
 *   「已查到报文返回错误码，后续数据库查询失败，证据不足」与
 *   「报文返回错误码，但查询权限不足，未能完成排查」均不得返回成功；
 *   而「已完成排查/查询，报文返回错误码，原因为机构权限不足」或旧 Skill 直接给出
 *   「报文返回错误码 E403，原因为机构证书过期，建议联系机构更新证书」属于成功查出业务事实。
 * - 银行业务排查报告常常包含「认证失败」「无权限访问」「凭证失效」「数据库连接失败」
 *   等目标系统故障根因，绝不能把它们当成 Agent 自身执行失败/阻断而误杀合法结论（P0-5）；
 *   同理，「交易未完成」「交易状态待核验」「业务未结束」属于被查询业务数据状态，
 *   与 Agent 执行状态、排查完成状态必须严格区分（R1 第五轮）。
 *
 * 设计说明（Java 阅读提示，可类比有序 RuleChain + 新旧判定并行采样）：
 * - 第 1 层：结构化契约显式声明负向状态 -> 直接生效；
 * - 第 2 层：明确指向「排查动作本身」的阻断/证据不足/执行失败信号 -> 按冲突仲裁；
 *   对显式正向结构化契约只采用窄口径冲突信号，避免宽泛业务故障词翻盘；
 * - 第 3 层：明确部分取证/排查尚未闭环信号 -> PARTIAL；
 *   结构化 JSON 先解析再判断，仅扫描业务叙述字段，不扫描 JSON 原文或 records/data 数据载荷；
 *   普通文本与摘要中的部分取证必须指向排查/查询/取证/核验等执行动作，
 *   独立于是否出现数据级错误报告关键词，且优先于任何正向状态声明；
 * - 第 4 层：完整成功（结构化正向契约 + 载荷 + 查询证据，或完整排查/确定性业务事实报告）；
 * - 第 5 层：仅有局部数据级错误报告 -> PARTIAL；载荷为空、缺查询证据、阶段性回复或未知；
 * - 另提供 legacyBusinessOutcome() 供状态机做新旧判定并行采样与差异记录。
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
 * 排查动作级阻断（窄口径）：仅匹配「Agent 自身无法继续排查」的表达。
 * 目标系统故障根因（认证失败、无权限访问、凭证失效、数据库连接失败等）属于业务事实，
 * 只要没有「未能完成排查 / 查询权限不足」等动作受阻措辞，就不参与冲突仲裁。
 */
const AGENT_BLOCKED_SIGNAL =
  /查询权限不足|权限不足[，,]\s*(?:未能|无法)(?:完成|继续)?(?:排查|核验|查询)|需要(?:人工|登录|授权|认证|验证码|审批|用户确认)(?:才能|方可)(?:继续|完成)|(?:登录|凭证)(?:已)?失效[，,]\s*(?:未能|无法)(?:完成|继续)?排查/;
/** 排查动作级执行失败：必须明确指向查询/排查/核验动作或说明排查中断。 */
const AGENT_FAILED_SIGNAL =
  /(?:查询|排查|取证|核验)(?:过程)?失败|(?:后续|随后)(?:数据库)?查询失败|数据源(?:不可用|异常)|未能(?:完成|继续|取证|核实|获取查询)|排查(?:被)?中断/;
/** 证据不足与排查未闭环信号。 */
const INSUFFICIENT_SIGNAL =
  /证据不足|缺少(?:必要)?证据|无法(?:核实|证明|形成结论)|数据不足|不足以(?:判断|确认|得出结论)|无有效证据/;
/**
 * 排查动作未闭环的部分取证信号（统一规则，不按业务状态或单个反例堆叠正则）：
 * 1. 排查/查询/取证/核验等执行动作 + 尚未/未/待/未能 + 完成/结束/闭环；
 * 2. 尚未/未/待 + 完成/结束 + 执行动作，或 尚未/待 + 执行动作 + 其余/剩余/全部；
 * 3. 其余/剩余（记录/报文/数据）+ 尚未/未/待 + 执行动作/完成；
 * 4. 仅/只 + 查到/查询到/完成/取得/核验 + 部分/第一条（明示局部取证）。
 * 「交易未完成」「交易状态待核验」「业务未结束」属于被查询业务数据状态，不指向执行动作，故不命中。
 */
const INVESTIGATION_ACTION = '排查|查询|取证|核验|查证|检索|核对';
const PARTIAL_SIGNAL = new RegExp(
  `(?:${INVESTIGATION_ACTION})(?:过程)?(?:尚未|未|待|未能|无法)(?:完成|结束|闭环|查完|核验完)` +
  `|(?:尚未|未|待)(?:完成|结束)(?:全部)?(?:的)?(?:${INVESTIGATION_ACTION})` +
  `|(?:尚未|待)(?:核验|查询|取证|排查)(?:其余|剩余|其他|全部|所有)` +
  `|(?:其余|剩余)(?:记录|报文|数据|部分)?(?:尚未|未|待)(?:核验|查询|排查|取证|完成)` +
  `|(?:仅|只)(?:查到|查询到|完成|取得|核验|查得)(?:部分|第一条)`,
);
/** 结构化结果中仅用于评估排查完成度的业务叙述字段；records/data/result 等为被查询业务数据。 */
const NARRATIVE_KEYS = ['summary', 'message', 'conclusion', 'reason', 'detail', 'description'];
/**
 * 数据级错误报告：查询已取回报文，报文内容本身携带错误码与原因。
 * 只有不存在排查动作级负向信号、且形成确定性结论时才属于业务事实成功。
 */
const DATA_LEVEL_ERROR_REPORT =
  /报文返回(?:错误码|异常|失败)|返回错误码[，,]\s*原因为|报文(?:中|的)?(?:错误码|响应码)/;
/** 完整排查确认：区分「已查完并下结论」与「只完成了一部分取证」。 */
const INVESTIGATION_COMPLETE = /已(?:完成|结束)(?:全部)?(?:查询|排查|核验)|排查(?:已)?完成/;
/** 确定性业务事实报告：给出错误码/原因/处置建议，且未声明排查未闭环。 */
const CONCLUSIVE_DATA_REPORT = /原因为|原因[:：]|建议(?:联系|检查|更新|处理)|错误码\s*[A-Za-z0-9_-]{2,}/;

/** 阶段性回复特征：只表示过程，不能作为排查结论。 */
const STAGE_ONLY_REPLY =
  /正在(?:查询|排查|检索|执行|加载|分析)|(?:查询|排查|检索)中[，。！!…]*|请稍候|稍等(?:片刻|一下)|等待(?:下一|进一步|用户|人工)|需要(?:继续|确认|授权|补充输入)|是否继续|下一步(?:将|需要)/;

/** 旧版判定口径（并行采样对照）：仅按粗粒度关键词与查询证据判断。 */
const LEGACY_BLOCKED_RE = /查询权限不足|权限不足|未能完成排查|需要人工|需要授权|认证失败|凭证失效|无权限访问/;
const LEGACY_FAILED_RE = /查询失败|排查失败|数据源不可用|数据库连接失败|服务不可用|调用失败/;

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
 * 统一提取用于排查状态判断的业务叙述文本（R1 第五/六轮公共语义输入）：
 * 结构化结果先解析再判断，只取摘要/结论等业务叙述字段；
 * records/data/result 等载荷是被查询业务数据，其中的状态或过程描述（如「待核验」
 * 「等待用户确认」「处理中，请稍候」）只反映业务本身，不得影响 Agent 执行状态与排查完成判断。
 * 可传入已解析的 contract 复用结果，避免各模块重复解析同一 JSON；原 answer 始终保留用于展示。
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

/**
 * 判断最终文本是否只是阶段性回复：统一基于业务叙述文本判断，不扫描 JSON 原文与数据载荷；
 * 可传入已解析的 contract 复用解析结果。
 */
export function isStageOnlyReply(answer: string, contract?: BusinessContract | null): boolean {
  return STAGE_ONLY_REPLY.test(investigationNarrative(answer, contract));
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
 * 旧版判定口径：供新旧判定并行采样，记录宽泛关键词规则与新契约的差异（P0-5）。
 * 仅用于观测诊断，不参与最终状态判定。
 */
export function legacyBusinessOutcome(answer: string, hasQueryEvidence: boolean): BusinessOutcome {
  if (LEGACY_BLOCKED_RE.test(answer)) {
    return BUSINESS_OUTCOME.BLOCKED;
  }
  if (LEGACY_FAILED_RE.test(answer) || INSUFFICIENT_SIGNAL.test(answer)) {
    return BUSINESS_OUTCOME.FAILED;
  }
  return hasQueryEvidence ? BUSINESS_OUTCOME.SUCCESS : BUSINESS_OUTCOME.UNKNOWN;
}

/**
 * 业务结果仲裁（有序分层，失败优先于任何局部取证结果）：
 * 1. 结构化契约的负向状态直接生效（BLOCKED / FAILED / INSUFFICIENT_EVIDENCE）；
 * 2. 排查动作级负向信号统一先于正向证据生效：
 *    阻断(BLOCKED) > 证据不足(INSUFFICIENT_EVIDENCE) > 执行失败(FAILED)。
 *    显式正向结构化契约仅接受窄口径「排查动作未完成」冲突，不接受目标系统故障词；
 * 3. 明确部分取证/排查尚未闭环信号 -> PARTIAL，不依赖数据级错误报告关键词，
 *    也不允许结构化正向状态（如 status=found）覆盖；
 *    阶段性回复统一按业务叙述文本判定为 UNKNOWN（STAGE_ONLY_REPLY）；
 * 4. 完整排查成功：结构化正向契约（有效载荷 + 查询证据），或
 *    完整排查确认 / 确定性数据级错误报告 + 查询证据；
 * 5. 仅有局部数据级错误报告与查询证据 -> PARTIAL；
 * 6. 正向契约载荷为空或缺少查询证据 -> INSUFFICIENT_EVIDENCE；
 * 7. 其余为阶段性回复或 UNKNOWN，交由查询证据规则继续核验。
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
  const complete = INVESTIGATION_COMPLETE.test(narrative);
  const partial = PARTIAL_SIGNAL.test(narrative);
  const dataFinding = hasQueryEvidence && DATA_LEVEL_ERROR_REPORT.test(narrative);
  // 显式结构化正向契约不允许宽泛业务故障词翻盘，只检查窄口径的排查动作冲突。
  const structuredPositive = Boolean(contract && contract.outcome === BUSINESS_OUTCOME.SUCCESS);

  // 第 1 层：结构化契约明确声明负向业务结果，直接生效。
  if (contract && contract.outcome !== BUSINESS_OUTCOME.SUCCESS) {
    return {outcome: contract.outcome, structured: contract.structured, reason: 'STRUCTURED_NEGATIVE'};
  }
  // 第 2 层：排查动作级负向信号优先于数据级错误报告与正向状态声明。
  if (AGENT_BLOCKED_SIGNAL.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.BLOCKED, structured, reason: 'AGENT_BLOCKED'};
  }
  if (INSUFFICIENT_SIGNAL.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE, structured, reason: 'INSUFFICIENT_EVIDENCE'};
  }
  if ((!structuredPositive || partial) && AGENT_FAILED_SIGNAL.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.FAILED, structured, reason: 'AGENT_FAILED'};
  }
  // 第 3 层：明确部分取证/排查尚未闭环，统一优先于正向结论与结构化正向状态，
  // 不以数据级错误报告关键词为前提；仅匹配指向执行动作的表达。
  if (partial) {
    return {outcome: BUSINESS_OUTCOME.PARTIAL, structured, reason: 'PARTIAL_EVIDENCE'};
  }
  // 阶段性回复统一基于业务叙述判断：摘要明确仍在查询/等待人工确认时，即使声明正向状态也不报成功。
  if (STAGE_ONLY_REPLY.test(narrative)) {
    return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured, reason: 'STAGE_ONLY_REPLY'};
  }

  // 第 4 层：完整排查成功。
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
  if (hasQueryEvidence && !partial && (complete || (dataFinding && CONCLUSIVE_DATA_REPORT.test(narrative)))) {
    return {outcome: BUSINESS_OUTCOME.SUCCESS, structured: null,
      reason: dataFinding ? 'BUSINESS_ERROR_CODE_FOUND' : 'INVESTIGATION_COMPLETE'};
  }

  // 第 5 层：部分取证成功，已取得业务事实但不足以形成完整结论。
  if (dataFinding) {
    return {outcome: BUSINESS_OUTCOME.PARTIAL, structured: null, reason: 'PARTIAL_EVIDENCE'};
  }
  return {outcome: BUSINESS_OUTCOME.UNKNOWN, structured: null, reason: 'NO_STRUCTURED_CONTRACT'};
}
