/**
 * 统一 Agent 执行状态模型与事件归属（AG01）。
 *
 * 业务背景：
 * - 同一 OpenCode Session 中可能存在上一轮遗留事件、延迟返回的快照、重复事件和乱序事件。
 * - 旧实现只按“最后一条 assistant 文本 + active/inbox 为空”判定成功，导致整轮失败、
 *   中断、仅阶段性回复或缺少查询证据时被误判为 SUCCEEDED。
 *
 * 设计原则（Java 阅读提示，可类比有状态的领域实体 + 不可回退的状态机）：
 * 1. 每轮以 Session ID + 投递前消息基线 + 投递时间归属事件；无法归属时保持不确定。
 * 2. 终态优先顺序：明确整轮失败/中断 > 必需表单/权限阻断 > 原生错误回复 >
 *    已核验业务成功的结论 > 继续核验。
 * 3. 终态一旦确定不可回退：迟到的 execution.succeeded、旧 idle 或旧回复均不得改写 FAILED。
 * 4. 单个工具失败不等于整轮失败，模型可自行恢复；仅整轮失败/中断阻断成功分支。
 * 5. 所有事件按原生事件 ID 去重，重复或乱序回放结果一致。
 */
import {
  DIAGNOSTIC_EVENT,
  EXECUTION_VERDICT,
  INSTITUTION_ERROR_CODE,
  NATIVE_EVENT_CAPABILITY,
  type ExecutionVerdict,
  type NativeEventCapability,
} from './constants.ts';
import {
  BUSINESS_OUTCOME,
  collectQueryEvidence,
  detectBusinessOutcome,
  finalizeEvidence,
  findRoundFinalAnswer,
  findRoundIdleOutcome,
  isQueryTool,
  isStageOnlyReply,
  type BusinessEvidence,
  type SnapshotMessage,
} from './result-evidence.ts';
import {
  type BusinessContract,
  legacyBusinessOutcome,
  parseBusinessContract,
} from './business-contract.ts';

export type NativeEventInput = {
  id?: string;
  type: string;
  created?: number;
  sessionID?: string;
  toolName?: string;
  error?: unknown;
};

export type PendingForm = {
  id?: string;
  sessionID: string;
  title?: string;
  fields?: Array<{
    key?: string;
    title?: string;
    description?: string;
    required?: boolean;
    format?: string;
  }>;
};

export type PendingPermission = {
  id?: string;
  sessionID: string;
  action?: string;
};

export type SnapshotFacts = {
  messages: readonly SnapshotMessage[];
  active: boolean;
  inboxCount: number;
  permissions: readonly PendingPermission[];
  forms: readonly PendingForm[];
  /**
   * 原生事件流能力状态（R2）：仅 UNSUPPORTED/UNAVAILABLE 允许旧版快照推断；
   * CONNECTING（首条事件尚未到达）与 ONLINE 必须等待真实整轮终态事件。
   */
  eventCapability?: NativeEventCapability;
  /** 表单读取接口失败时不得凭快照认定成功（恢复阶段交互状态读取失败的安全兜底）。 */
  formCheckUnavailable?: boolean;
};

/** 每轮开始时由 Service 捕获的投递前基线；原 Session ID 不改变。 */
export type RoundBaseline = {
  sessionID: string;
  submittedAt: number;
  baselineMessageIds: ReadonlySet<string>;
  baselineEventIds: ReadonlySet<string>;
};

export type OutcomeAssessment = {
  verdict: ExecutionVerdict;
  errorCode?: string;
  /** 是否需要尝试中断原生 Session（表单/权限阻断时）。 */
  interruptRequired: boolean;
  answer?: string;
  evidence?: BusinessEvidence;
  /** 使用旧版快照兜底时标记，供诊断日志区分证据来源。 */
  legacyFallback?: boolean;
  reason?: string;
  /** P0-5：新旧判定并行采样结果，仅含分类与原因码，不含回答正文。 */
  sampling?: {
    legacy: string;
    current: string;
    diverged: boolean;
    reason: string;
  };
};

/** 投递前事件的时间容差：原生事件时钟与工作台时钟可能有秒级偏差。 */
const EVENT_TIME_SKEW_MS = 2000;
const SENSITIVE_FORM_FIELD =
  /password|passwd|secret|token|credential|otp|verification.?code|sms.?code|one.?time|验证码|校验码|动态码|密码|口令/i;

/**
 * 锁定终态时同时保存完整结论与证据（P0-1）：
 * 快照可能多次重复调用 observeSnapshot()，只保存 verdict 会导致第二次调用返回
 * answer=undefined，使上层在表单读取瞬断恢复后死等到执行超时。
 */
type TerminalDecision = {
  verdict: 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
  errorCode: string | null;
  reason: string | null;
  answer?: string;
  evidence?: BusinessEvidence;
  legacyFallback?: boolean;
  sampling?: OutcomeAssessment['sampling'];
};

/** 结果判定状态机：只依赖输入事实，可直接单元测试。 */
export class InstitutionExecutionState {
  private baseline: RoundBaseline | undefined;
  private readonly seenNativeEventIds = new Set<string>();
  private readonly queryToolNames = new Set<string>();
  private terminal: TerminalDecision | undefined;
  private roundFailedCode: string | undefined;
  private roundSucceeded = false;
  private permissionRequired = false;
  private formBlockCode: string | undefined;
  private interruptRequired = false;
  /** 每个轮次只记录一次新旧判定并行采样，避免轮询重复写诊断。 */
  private samplingRecorded = false;

  /** 在投递 Prompt 之前绑定基线；旧事件与旧消息不会影响本轮。 */
  beginRound(baseline: RoundBaseline): void {
    this.baseline = baseline;
    this.seenNativeEventIds.clear();
    for (const eventId of baseline.baselineEventIds) {
      this.seenNativeEventIds.add(eventId);
    }
    this.queryToolNames.clear();
    this.terminal = undefined;
    this.roundFailedCode = undefined;
    this.roundSucceeded = false;
    this.permissionRequired = false;
    this.formBlockCode = undefined;
    this.interruptRequired = false;
    this.samplingRecorded = false;
  }

  /**
   * 记录属于本轮的原生事件（R2/R3）。
   * 已锁定的 FAILED 不可改写；但延迟到达的本轮失败/中断事件允许覆盖先前的
   * SUCCEEDED（失败优先级始终高于成功证据），避免快照或早到事件误判成功。
   */
  observeNativeEvent(event: NativeEventInput): void {
    if (!this.baseline || this.terminal?.verdict === 'FAILED') {
      return;
    }
    if (event.sessionID && event.sessionID !== this.baseline.sessionID) {
      return;
    }
    if (event.id && this.seenNativeEventIds.has(event.id)) {
      return;
    }
    if (event.created !== undefined && event.created < this.baseline.submittedAt - EVENT_TIME_SKEW_MS) {
      // 早于本轮投递的旧事件，不能结束新一轮。
      if (event.id) {
        this.seenNativeEventIds.add(event.id);
      }
      return;
    }
    if (event.id) {
      this.seenNativeEventIds.add(event.id);
    }

    switch (event.type) {
      case 'session.execution.failed':
        // 整轮失败优先于任何中间回复或迟到的成功事件。
        this.roundFailedCode = INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED;
        break;
      case 'session.execution.interrupted':
        this.roundFailedCode = INSTITUTION_ERROR_CODE.EXECUTION_INTERRUPTED;
        this.interruptRequired = true;
        break;
      case 'session.execution.succeeded':
        if (!this.terminal) {
          this.roundSucceeded = true;
        }
        break;
      case 'session.tool.success':
        if (!this.terminal && isQueryTool(event.toolName)) {
          this.queryToolNames.add(event.toolName);
        }
        break;
      case 'permission.asked':
        this.permissionRequired = true;
        this.interruptRequired = true;
        break;
      case 'form.created':
        this.formBlockCode ??= INSTITUTION_ERROR_CODE.FORM_REQUIRED;
        this.interruptRequired = true;
        break;
      default:
        // 单个 session.tool.failed / session.step.failed 仅用于诊断，不升级为整轮失败。
        break;
    }

    if (this.terminal?.verdict === 'SUCCEEDED' &&
      (this.roundFailedCode || this.permissionRequired || this.formBlockCode)) {
      this.decide(this.failureAssessment());
    }
  }

  /** 根据一次只读快照重新评估本轮状态；重复或乱序调用不会回退终态。 */
  observeSnapshot(facts: SnapshotFacts): OutcomeAssessment {
    if (!this.baseline) {
      throw new Error('INSTITUTION_EXECUTION_ROUND_NOT_STARTED');
    }
    if (this.terminal?.verdict === 'FAILED') {
      return this.toAssessment(this.terminal);
    }

    const baselineIds = this.baseline.baselineMessageIds;
    const snapshotEvidence = collectQueryEvidence(facts.messages, baselineIds);
    for (const toolName of snapshotEvidence.queryToolNames) {
      this.queryToolNames.add(toolName);
    }

    const formCode = this.detectFormBlock(facts.forms);
    if (formCode) {
      this.formBlockCode = formCode;
      this.interruptRequired = true;
    }
    if (facts.permissions.some(permission => permission.sessionID === this.baseline!.sessionID)) {
      this.permissionRequired = true;
      this.interruptRequired = true;
    }

    const idleOutcome = findRoundIdleOutcome(facts.messages, baselineIds);
    if (idleOutcome === 'failed') {
      this.roundFailedCode = INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED;
    } else if (idleOutcome === 'interrupted') {
      this.roundFailedCode = INSTITUTION_ERROR_CODE.EXECUTION_INTERRUPTED;
      this.interruptRequired = true;
    } else if (idleOutcome === 'succeeded') {
      this.roundSucceeded = true;
    }

    const final = findRoundFinalAnswer(facts.messages, baselineIds);
    // R1 第六轮：同一快照只解析一次结构化契约，证据核验、业务仲裁、部分取证与阶段性回复
    // 统一复用 business-contract 的业务叙述文本；final.answer 原文始终保留用于最终展示。
    const parsedContract = final ? parseBusinessContract(final.answer) : null;
    const evidence = finalizeEvidence({
      hasCompletedQueryTool: this.queryToolNames.size > 0,
      queryToolNames: [...this.queryToolNames].sort(),
      hasStructuredResult: false,
      noMatchConfirmed: false,
    }, final?.answer ?? '', parsedContract);
    // R1：业务结果仲裁以「已完成的业务查询工具证据」为前提，
    // 结构化 status 仅声明业务结论，不能代替真实查询记录。
    const business = final
      ? detectBusinessOutcome(final.answer, evidence.hasCompletedQueryTool, parsedContract)
      : null;
    if (final?.hasError) {
      // 已完成的原生 assistant 错误回复属于整轮失败，不能被中间成功文本掩盖。
      this.roundFailedCode = INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED;
    }

    // 1. 失败判定始终高于成功证据：即使此前已得到 SUCCEEDED，本轮新出现的
    //    原生失败、阻断或明确业务失败也必须升级为 FAILED（R2/R3）。
    const failure = this.detectFailure(business?.outcome);
    if (failure) {
      return this.decide(failure);
    }
    if (this.terminal?.verdict === 'SUCCEEDED') {
      return this.toAssessment(this.terminal);
    }

    // idleOutcome === 'succeeded' 已在上方写入 roundSucceeded，此处只检查一次。
    if (this.roundSucceeded) {
      // 表单接口不可用时无法排除“需要人工填写表单”的阻断，继续等待或超时落 UNKNOWN。
      if (!final || facts.formCheckUnavailable) {
        return this.continueAssessment(evidence);
      }
      return this.evaluateCompletedAnswer(
        final.answer, evidence, false, business?.outcome, parsedContract);
    }

    // 2. 旧版 OpenCode 缺少 idle/execution.succeeded 信号时的兼容兜底（R2）：
    //    仅当事件能力明确为 UNSUPPORTED 或 UNAVAILABLE 时允许；
    //    CONNECTING（首条事件未到达）和 ONLINE 禁止用快照推断提前确认成功。
    const capability = facts.eventCapability ?? NATIVE_EVENT_CAPABILITY.UNSUPPORTED;
    const legacyInferenceAllowed = capability === NATIVE_EVENT_CAPABILITY.UNSUPPORTED ||
      capability === NATIVE_EVENT_CAPABILITY.UNAVAILABLE;
    if (legacyInferenceAllowed && !facts.active && facts.inboxCount === 0 && final &&
      !facts.formCheckUnavailable) {
      return this.evaluateCompletedAnswer(
        final.answer, evidence, true, business?.outcome, parsedContract);
    }

    return this.continueAssessment(evidence);
  }

  /**
   * 汇总确定失败信号（失败优先于任何成功证据）。
   * 单独抽取以便快照与延迟原生事件复用同一套业务规则。
   */
  private detectFailure(businessOutcome?: string): {
    verdict: 'FAILED';
    errorCode: string;
    reason: string;
  } | null {
    if (this.roundFailedCode) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: this.roundFailedCode,
        reason: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_FAILED,
      };
    }
    if (this.permissionRequired) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED,
        reason: DIAGNOSTIC_EVENT.PERMISSION_REQUIRED,
      };
    }
    if (this.formBlockCode) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: this.formBlockCode,
        reason: DIAGNOSTIC_EVENT.FORM_REQUIRED,
      };
    }
    if (businessOutcome === BUSINESS_OUTCOME.BLOCKED) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.BUSINESS_BLOCKED,
        reason: DIAGNOSTIC_EVENT.BUSINESS_BLOCKED,
      };
    }
    if (businessOutcome === BUSINESS_OUTCOME.FAILED) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.BUSINESS_FAILED,
        reason: DIAGNOSTIC_EVENT.BUSINESS_FAILED,
      };
    }
    return null;
  }

  private failureAssessment(): {verdict: 'FAILED'; errorCode: string; reason: string} {
    return this.detectFailure() ?? {
      verdict: EXECUTION_VERDICT.FAILED,
      errorCode: INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED,
      reason: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_FAILED,
    };
  }

  /**
   * 整轮成功或等价终态已确认后的业务结果判定。
   * 缺少查询证据、仅加载 Skill、证据不足或只有阶段性回复时不得落 SUCCEEDED；
   * 由 Service 对 UNKNOWN 进行最多两次短复核后明确落库。
   */
  private evaluateCompletedAnswer(
    answer: string,
    evidence: BusinessEvidence,
    legacyFallback: boolean,
    businessOutcome?: string,
    contract?: BusinessContract | null,
  ): OutcomeAssessment {
    if (!answer) {
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        reason: 'EMPTY_ANSWER',
      });
    }
    if (businessOutcome === BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE ||
      businessOutcome === BUSINESS_OUTCOME.PARTIAL) {
      // R1：明确部分取证（含结构化正向状态包裹的未闭环摘要）与证据不足均不得对外报成功。
      // 部分取证由 business-contract 统一仲裁，不依赖是否命中数据级错误报告关键词；
      // 明确执行失败与权限阻断已在 detectFailure 中优先落 FAILED。
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        reason: businessOutcome === BUSINESS_OUTCOME.PARTIAL ? 'PARTIAL_EVIDENCE' : 'INSUFFICIENT_EVIDENCE',
        answer,
        evidence,
      });
    }
    if (!evidence.hasCompletedQueryTool) {
      // R1：结构化结果只是业务声明，必须同时存在已完成的业务查询工具记录。
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        reason: isStageOnlyReply(answer, contract) ? 'STAGE_ONLY_REPLY' : 'QUERY_EVIDENCE_MISSING',
        answer,
        evidence,
      });
    }
    if (isStageOnlyReply(answer, contract) && !evidence.noMatchConfirmed) {
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        reason: 'STAGE_ONLY_REPLY',
        answer,
        evidence,
      });
    }
    return this.decide({
      verdict: EXECUTION_VERDICT.SUCCEEDED,
      answer,
      evidence,
      legacyFallback,
    });
  }

  /** 检测本 Session 尚未解决的原生表单请求；不读取或持久化表单内容。 */
  private detectFormBlock(forms: readonly PendingForm[]): string | undefined {
    const ownForms = forms.filter(form => form.sessionID === this.baseline?.sessionID);
    if (!ownForms.length) {
      return undefined;
    }
    // 旧版 OpenCode 不支持表单接口时由 Service 解析 404/405/501 并返回空数组；
    // 其他读取失败不得被当作“无表单”，由 Service 单独处理。
    for (const form of ownForms) {
      const requiredFields = (form.fields ?? []).filter(field => field.required !== false);
      const sensitive = requiredFields.some(field =>
        SENSITIVE_FORM_FIELD.test([form.title, field.key, field.title, field.description, field.format ?? ''].join(' ')));
      if (sensitive) {
        return INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED;
      }
      if (requiredFields.length || !form.fields) {
        return INSTITUTION_ERROR_CODE.FORM_REQUIRED;
      }
    }
    return undefined;
  }

  /**
   * P0-5：对新契约判定与旧版关键词判定做并行采样，记录差异分类与原因码。
   * 只记录枚举分类，不记录回答正文、报文或凭证。
   */
  private buildSampling(
    answer: string,
    hasQueryEvidence: boolean,
    verdict: string,
    errorCode: string | undefined,
    reason: string,
  ): OutcomeAssessment['sampling'] {
    const legacy = legacyBusinessOutcome(answer, hasQueryEvidence);
    let current: string = BUSINESS_OUTCOME.UNKNOWN;
    if (verdict === EXECUTION_VERDICT.SUCCEEDED) {
      current = BUSINESS_OUTCOME.SUCCESS;
    } else if (errorCode === INSTITUTION_ERROR_CODE.BUSINESS_BLOCKED ||
      errorCode === INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED ||
      errorCode === INSTITUTION_ERROR_CODE.FORM_REQUIRED) {
      current = BUSINESS_OUTCOME.BLOCKED;
    } else if (verdict === EXECUTION_VERDICT.FAILED) {
      current = BUSINESS_OUTCOME.FAILED;
    } else if (errorCode === INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED) {
      current = reason === 'PARTIAL_EVIDENCE' ? BUSINESS_OUTCOME.PARTIAL : BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE;
    }
    return {legacy, current, diverged: legacy !== current, reason};
  }

  private decide(input: {
    verdict: 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
    errorCode?: string;
    reason?: string;
    answer?: string;
    evidence?: BusinessEvidence;
    legacyFallback?: boolean;
  }): OutcomeAssessment {
    const sampling = input.answer !== undefined && !this.samplingRecorded
      ? this.buildSampling(input.answer, Boolean(input.evidence?.hasCompletedQueryTool),
        input.verdict, input.errorCode, input.reason ?? '')
      : undefined;
    if (sampling) {
      this.samplingRecorded = true;
    }
    const decision: TerminalDecision = {
      verdict: input.verdict,
      errorCode: input.errorCode ?? null,
      reason: input.reason ?? null,
      ...(input.answer !== undefined ? {answer: input.answer} : {}),
      ...(input.evidence ? {evidence: input.evidence} : {}),
      ...(input.legacyFallback ? {legacyFallback: true} : {}),
      ...(sampling ? {sampling} : {}),
    };
    // 只有确定成功或确定失败会锁定状态机；UNKNOWN 是暂定判定，
    // 可能被随后到达的本轮原生失败/中断事件覆盖（满足事件与快照乱序回放要求）。
    // FAILED 具有最高优先级：允许覆盖先前的 SUCCEEDED，但一旦 FAILED 锁定后不可回退。
    if (this.terminal?.verdict !== 'FAILED' &&
      (input.verdict === EXECUTION_VERDICT.FAILED || input.verdict === EXECUTION_VERDICT.SUCCEEDED)) {
      this.terminal = decision;
    }
    return this.toAssessment(decision);
  }

  private toAssessment(decision: TerminalDecision): OutcomeAssessment {
    return {
      verdict: decision.verdict,
      ...(decision.errorCode ? {errorCode: decision.errorCode} : {}),
      ...(decision.reason ? {reason: decision.reason} : {}),
      ...(decision.answer !== undefined ? {answer: decision.answer} : {}),
      ...(decision.evidence ? {evidence: decision.evidence} : {}),
      ...(decision.legacyFallback ? {legacyFallback: true} : {}),
      ...(decision.sampling ? {sampling: decision.sampling} : {}),
      interruptRequired: decision.verdict === 'FAILED' && this.interruptRequired,
    };
  }

  private continueAssessment(evidence: BusinessEvidence): OutcomeAssessment {
    return {
      verdict: EXECUTION_VERDICT.CONTINUE,
      interruptRequired: false,
      evidence,
    };
  }

  /** 供 Service 在退出本轮时清理内存状态。 */
  reset(): void {
    this.baseline = undefined;
    this.seenNativeEventIds.clear();
    this.queryToolNames.clear();
    this.terminal = undefined;
    this.roundFailedCode = undefined;
    this.roundSucceeded = false;
    this.permissionRequired = false;
    this.formBlockCode = undefined;
    this.interruptRequired = false;
    this.samplingRecorded = false;
  }
}
