/**
 * 统一 Agent 执行状态模型与事件归属。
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
  DECISION_SOURCE,
  DIAGNOSTIC_EVENT,
  EXECUTION_VERDICT,
  INSTITUTION_ERROR_CODE,
  NATIVE_EVENT_CAPABILITY,
  type DecisionSource,
  type ExecutionVerdict,
  type NativeEventCapability,
} from './constants.ts';
import {
  BUSINESS_OUTCOME,
  detectBusinessOutcome,
  isStageOnlyReply,
  parseBusinessContract,
} from './business-contract.ts';
import {
  finalizeEvidence,
  findRoundFinalAnswer,
  findRoundIdleOutcome,
  hasEffectiveBusinessExecution,
  type BusinessEvidence,
  type SnapshotMessage,
} from './result-evidence.ts';
import {
  type QueryEvidenceDiagnostics,
  type QueryEvidencePolicy,
  ToolEvidenceAccumulator,
  defaultQueryEvidencePolicy,
  observationFromNativeEvent,
} from './query-evidence.ts';
import type {BusinessContract} from './business-contract.ts';
import {isWithinSceneDirectory} from './child-session-reader.ts';
import {REQUIRED_STEP_DIAGNOSTIC_NAME, TOOL_IGNORE_REASON} from './query-evidence-diagnostics.ts';

export type NativeEventInput = {
  id?: string;
  type: string;
  created?: number;
  sessionID?: string;
  toolName?: string;
  /** R14-2：原生工具调用 ID（OpenCode data.id），用于把 input.started/called 与 success/failed 对齐。 */
  toolCallId?: string;
  toolInput?: unknown;
  /** 仅在内存中供脚本成败判断使用，绝不写入诊断事件。 */
  toolOutputText?: string;
  /** 原生 metadata 携带的截断标记（供脚本输出契约区分截断不可核验）。 */
  outputTruncated?: boolean;
  exitCode?: number | null;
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
  /** R16-11：快照消息列表原始顺序（OpenCode message.list 为 'desc'），供聚合器还原调用先后。 */
  messageOrder?: 'desc' | 'asc';
  active: boolean;
  inboxCount: number;
  permissions: readonly PendingPermission[];
  forms: readonly PendingForm[];
  /**
   * 原生事件流能力状态：仅 UNSUPPORTED/UNAVAILABLE 允许旧版快照推断；
   * CONNECTING（首条事件尚未到达）与 ONLINE 必须等待真实整轮终态事件。
   */
  eventCapability?: NativeEventCapability;
  /** 表单读取接口失败时不得凭快照认定成功（恢复阶段交互状态读取失败的安全兜底）。 */
  formCheckUnavailable?: boolean;
  /**
   * 由宿主按 parentID 链与目录归属预先核验的子会话消息快照。
   * 状态机还会按本轮 submittedAt 做二次时间过滤，防止跨轮或跨会话复用查询证据。
   */
  childSessions?: ReadonlyArray<{
    sessionID: string;
    parentSessionID?: string;
    createdAt?: number;
    directory?: string;
    messages: readonly SnapshotMessage[];
    messageOrder?: 'desc' | 'asc';
  }>;
  /** 宿主读取器已核验并拒绝的子会话原因码（如目录不符、跨轮次），并入诊断可追踪。 */
  childRejections?: readonly string[];
};

/** 每轮开始时由 Service 捕获的投递前基线；原 Session ID 不改变。 */
export type RoundBaseline = {
  sessionID: string;
  submittedAt: number;
  baselineMessageIds: ReadonlySet<string>;
  baselineEventIds: ReadonlySet<string>;
  /** R14-7：本任务实际生效的场景目录（非工作台启动根目录），用于子会话边界复核。 */
  expectedDirectory?: string;
};

export type OutcomeAssessment = {
  verdict: ExecutionVerdict;
  errorCode?: string;
  /** R17-3：终态判定来源（区分原生执行、工具执行、查询证据、必要步骤、结构化状态、最终回答）。 */
  decisionSource?: DecisionSource;
  /** 是否需要尝试中断原生 Session（表单/权限阻断时）。 */
  interruptRequired: boolean;
  answer?: string;
  evidence?: BusinessEvidence;
  /** 使用旧版快照兜底时标记，供诊断日志区分证据来源。 */
  legacyFallback?: boolean;
  reason?: string;
};

/** 投递前事件的时间容差：原生事件时钟与工作台时钟可能有秒级偏差。 */
const EVENT_TIME_SKEW_MS = 2000;
const SENSITIVE_FORM_FIELD =
  /password|passwd|secret|token|credential|otp|verification.?code|sms.?code|one.?time|验证码|校验码|动态码|密码|口令/i;

/**
 * 锁定终态时同时保存完整结论与证据：
 * 快照可能多次重复调用 observeSnapshot()，只保存 verdict 会导致第二次调用返回
 * answer=undefined，使上层在表单读取瞬断恢复后死等到执行超时。
 */
type TerminalDecision = {
  verdict: 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
  errorCode: string | null;
  decisionSource: DecisionSource | null;
  reason: string | null;
  answer?: string;
  evidence?: BusinessEvidence;
  legacyFallback?: boolean;
};

/** 结果判定状态机：只依赖输入事实，可直接单元测试。 */
export class InstitutionExecutionState {
  private baseline: RoundBaseline | undefined;
  private readonly seenNativeEventIds = new Set<string>();
  private accumulator = new ToolEvidenceAccumulator();
  /** 原生 session.tool.success 不携带 name，这里按 callId 暂存 input.started/called 的工具名与输入。 */
  private readonly pendingToolInputs = new Map<string, {name?: string; input?: unknown}>();
  /** 经宿主归属核验且在本轮时间窗内的子会话 ID，允许其原生工具事件参与判定。 */
  private readonly childSessionIDs = new Set<string>();
  /** 本轮实际生效的场景目录边界与子会话拒绝原因（供 queryDiagnostics 输出一致）。 */
  private expectedSceneDirectory: string | undefined;
  private lastChildRejections: string[] = [];
  private terminal: TerminalDecision | undefined;
  private roundFailedCode: string | undefined;
  private roundSucceeded = false;
  private permissionRequired = false;
  private formBlockCode: string | undefined;
  private interruptRequired = false;
  /** 在投递 Prompt 之前绑定基线；旧事件与旧消息不会影响本轮。 */
  beginRound(baseline: RoundBaseline, options: {queryPolicy?: QueryEvidencePolicy} = {}): void {
    this.baseline = baseline;
    this.seenNativeEventIds.clear();
    for (const eventId of baseline.baselineEventIds) {
      this.seenNativeEventIds.add(eventId);
    }
    this.accumulator = new ToolEvidenceAccumulator(
      options.queryPolicy ?? defaultQueryEvidencePolicy(),
      baseline.expectedDirectory?.trim() || undefined);
    this.pendingToolInputs.clear();
    this.childSessionIDs.clear();
    this.expectedSceneDirectory = baseline.expectedDirectory?.trim() || undefined;
    this.lastChildRejections = [];
    this.terminal = undefined;
    this.roundFailedCode = undefined;
    this.roundSucceeded = false;
    this.permissionRequired = false;
    this.formBlockCode = undefined;
    this.interruptRequired = false;
  }

  /**
   * 记录属于本轮的原生事件。
   * 已锁定的 FAILED 不可改写；但延迟到达的本轮失败/中断事件允许覆盖先前的
   * SUCCEEDED（失败优先级始终高于成功证据），避免快照或早到事件误判成功。
   */
  observeNativeEvent(event: NativeEventInput): void {
    if (!this.baseline || this.terminal?.verdict === 'FAILED') {
      return;
    }
    // 除主会话外，仅接受已通过宿主 parentID/时间窗核验的子会话事件；其他 Session 一律拒绝。
    const isChildSession = Boolean(event.sessionID && event.sessionID !== this.baseline.sessionID);
    if (isChildSession && !this.childSessionIDs.has(event.sessionID!)) {
      return;
    }
    // 子会话的整轮终态/权限/表单事件只代表子会话自身，不得直接结束主会话或改变主会话终态；
    // 子会话仅通过工具调用事件和经快照核验的消息为主会话提供业务查询证据。
    if (isChildSession && !event.type.startsWith('session.tool.')) {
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
      case 'session.tool.input.started':
        // 原生 success/called 事件不带 name，工具名只在 input.started 事件中出现。
        if (event.toolCallId) {
          const key = this.pendingToolKey(event.sessionID, event.toolCallId);
          const previous = this.pendingToolInputs.get(key) ?? {};
          this.pendingToolInputs.set(key, {
            ...(event.toolName ? {name: event.toolName} : previous.name ? {name: previous.name} : {}),
            ...(event.toolInput !== undefined
              ? {input: event.toolInput}
              : previous.input !== undefined ? {input: previous.input} : {}),
          });
        }
        break;
      case 'session.tool.called':
        // 工具已调用但尚未确认完成：先登记为未完成，成功后由同一 callId 覆盖。
        this.recordToolEvent(event, 'running', isChildSession ? 'SUBAGENT' : 'EVENT');
        break;
      case 'session.tool.success':
        if (!this.terminal) {
          this.recordToolEvent(event, 'completed', isChildSession ? 'SUBAGENT' : 'EVENT');
        }
        break;
      case 'session.tool.failed':
        // 单个工具失败不升级为整轮失败，但进入诊断的 ignoredTools 便于区分「执行失败」。
        this.recordToolEvent(event, 'failed', isChildSession ? 'SUBAGENT' : 'EVENT');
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
        // session.step.failed 等其他事件仅用于诊断，不升级为整轮失败。
        break;
    }

    if (this.terminal?.verdict === 'SUCCEEDED' &&
      (this.roundFailedCode || this.permissionRequired || this.formBlockCode)) {
      this.decide(this.failureAssessment());
    }
  }

  private pendingToolKey(sessionID: string | undefined, callId: string): string {
    return `${sessionID ?? this.baseline?.sessionID ?? ''}:${callId}`;
  }

  /** 子会话原生工具事件归属判断（供事件订阅器把已核验子会话事件路由到主会话状态机）。 */
  acceptsChildSession(sessionID: string): boolean {
    return this.childSessionIDs.has(sessionID);
  }

  /** 将原生工具事件按 callId 关联 input.started/called 的上下文后交给统一证据聚合器。 */
  private recordToolEvent(
    event: NativeEventInput,
    status: 'running' | 'completed' | 'failed',
    source: 'EVENT' | 'SUBAGENT',
  ): void {
    const isChild = source === 'SUBAGENT' && Boolean(event.sessionID);
    const pendingKey = event.toolCallId ? this.pendingToolKey(event.sessionID, event.toolCallId) : '';
    const pending = pendingKey ? this.pendingToolInputs.get(pendingKey) : undefined;
    const toolName = event.toolName ?? pending?.name;
    const toolInput = event.toolInput ?? pending?.input;
    // input.started 与 called 可能分两次携带 name 与 input，这里把本次携带的字段并回缓存，
    // 确保随后不带 name/input 的 session.tool.success 仍能还原脚本命令。
    if (pendingKey && status === 'running') {
      this.pendingToolInputs.set(pendingKey, {
        ...(toolName ? {name: toolName} : {}),
        ...(toolInput !== undefined ? {input: toolInput} : {}),
      });
    }
    // 主会话事件作用域为空，与子会话事件隔离；子会话事件与对应子会话快照使用同一 scope 与 callId 去重。
    const scope = isChild ? `sub:${event.sessionID}` : '';
    this.accumulator.recordEvent(observationFromNativeEvent({
      toolName,
      toolCallId: event.toolCallId,
      toolInput,
      toolOutputText: event.toolOutputText,
      outputTruncated: event.outputTruncated,
      exitCode: event.exitCode,
      created: event.created,
      status,
    }, source), scope);
    if (status !== 'running' && pendingKey) {
      this.pendingToolInputs.delete(pendingKey);
    }
  }

  /** 供任务执行器读取当前最新查询证据诊断（七个标准字段）。 */
  queryDiagnostics(): QueryEvidenceDiagnostics {
    this.accumulator.setContextRejections(this.lastChildRejections);
    return this.accumulator.summarize().diagnostics;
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
    // 与恢复对账、原生事件保持同一轮次时间边界：即使消息 ID 不在基线集合中，
    // 明确早于本轮投递时间（扣除时钟容差）的消息也不作为本轮结论或证据。
    const roundMessages = facts.messages.filter(message =>
      !message.time?.created ||
      message.time.created >= this.baseline!.submittedAt - EVENT_TIME_SKEW_MS);
    // 事件与快照统一走 ToolEvidenceAccumulator：原生事件缺失时由快照补偿，
    // 原生事件先到时提供 input/name，快照到达后按同一 callId 合并去重。
    this.accumulator.recordSnapshot(roundMessages, baselineIds, undefined, EVENT_TIME_SKEW_MS, facts.messageOrder);
    this.accumulator.beginSubagentRefresh();
    this.childSessionIDs.clear();
    // 状态机对子会话再做一次与读取器相同的场景目录、归属字段与投递时间窗复核（纵深防御）。
    const childRejections = new Set<string>(facts.childRejections ?? []);
    for (const child of facts.childSessions ?? []) {
      if (!child?.sessionID || child.sessionID === this.baseline.sessionID) {
        continue;
      }
      if (typeof child.createdAt === 'number' &&
        child.createdAt < this.baseline.submittedAt - EVENT_TIME_SKEW_MS) {
        childRejections.add(TOOL_IGNORE_REASON.CHILD_SESSION_ROUND_MISMATCH);
        continue;
      }
      if (this.expectedSceneDirectory &&
        !isWithinSceneDirectory(this.expectedSceneDirectory, child.directory)) {
        childRejections.add(TOOL_IGNORE_REASON.CHILD_SESSION_DIRECTORY_MISMATCH);
        continue;
      }
      this.childSessionIDs.add(child.sessionID);
      this.accumulator.recordSubagentSnapshot(
        child.sessionID, child.messages, this.baseline.submittedAt, EVENT_TIME_SKEW_MS,
        child.messageOrder, child.directory);
    }
    this.lastChildRejections = [...childRejections];
    this.accumulator.setContextRejections(this.lastChildRejections);
    const toolSummary = this.accumulator.summarize();

    const formCode = this.detectFormBlock(facts.forms);
    if (formCode) {
      this.formBlockCode = formCode;
      this.interruptRequired = true;
    }
    if (facts.permissions.some(permission => permission.sessionID === this.baseline!.sessionID)) {
      this.permissionRequired = true;
      this.interruptRequired = true;
    }

    const idleOutcome = findRoundIdleOutcome(roundMessages, baselineIds);
    if (idleOutcome === 'failed') {
      this.roundFailedCode = INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED;
    } else if (idleOutcome === 'interrupted') {
      this.roundFailedCode = INSTITUTION_ERROR_CODE.EXECUTION_INTERRUPTED;
      this.interruptRequired = true;
    } else if (idleOutcome === 'succeeded') {
      this.roundSucceeded = true;
    }

    const final = findRoundFinalAnswer(roundMessages, baselineIds);
    // 同一快照只解析一次结构化契约，证据核验、业务仲裁、部分取证与阶段性回复
    // 统一复用 business-contract 的业务叙述文本；final.answer 原文始终保留用于最终展示。
    const parsedContract = final ? parseBusinessContract(final.answer) : null;
    const evidence = finalizeEvidence({
      hasCompletedQueryTool: toolSummary.hasCompletedQueryTool,
      hasCompletedBusinessExecution: toolSummary.hasCompletedBusinessExecution,
      hasUnrecoveredScriptFailure: toolSummary.hasUnrecoveredScriptFailure,
      hasFailedRequiredStep: toolSummary.hasFailedRequiredStep,
      hasMissingRequiredStep: toolSummary.hasMissingRequiredStep,
      allQueryResultsEmpty: toolSummary.allQueryResultsEmpty,
      queryToolNames: toolSummary.queryToolNames,
      hasStructuredResult: false,
      noMatchConfirmed: false,
      queryEvidence: toolSummary.diagnostics,
    }, final?.answer ?? '', parsedContract);
    // R18：区分工具执行事实、查询证据与任务终态；结构化 status 仍不得替代真实业务执行。
    const hasEffective = hasEffectiveBusinessExecution(evidence);
    const business = final
      ? detectBusinessOutcome(final.answer, hasEffective, parsedContract)
      : null;
    if (final?.hasError) {
      // 已完成的原生 assistant 错误回复属于整轮失败，不能被中间成功文本掩盖。
      this.roundFailedCode = INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED;
    }

    // 1. 失败判定始终高于成功证据：即使此前已得到 SUCCEEDED，本轮新出现的
    //    原生失败、阻断或结构化负向状态也必须升级为 FAILED。
    const failure = this.detectFailure(business?.outcome, business?.reason);
    if (failure) {
      return this.decide(failure);
    }
    if (this.terminal?.verdict === 'SUCCEEDED') {
      return evidence.hasFailedRequiredStep
        ? this.decide({
          verdict: EXECUTION_VERDICT.FAILED,
          errorCode: INSTITUTION_ERROR_CODE.BUSINESS_FAILED,
          decisionSource: DECISION_SOURCE.REQUIRED_STEP,
          reason: 'REQUIRED_STEP_FAILED',
          answer: final?.answer,
          evidence,
        })
        : this.toAssessment(this.terminal);
    }

    // idleOutcome === 'succeeded' 已在上方写入 roundSucceeded，此处只检查一次。
    if (this.roundSucceeded) {
      // 表单接口不可用时无法排除“需要人工填写表单”的阻断，继续等待或超时落 UNKNOWN。
      if (!final || facts.formCheckUnavailable) {
        return this.continueAssessment(evidence);
      }
      return this.evaluateCompletedAnswer(
        final.answer, evidence, false, business?.outcome, business?.reason, parsedContract);
    }

    // 2. 旧版 OpenCode 缺少 idle/execution.succeeded 信号时的兼容兜底：
    //    仅当事件能力明确为 UNSUPPORTED 或 UNAVAILABLE 时允许；
    //    CONNECTING（首条事件尚未到达）和 ONLINE 禁止用快照推断提前确认成功。
    const capability = facts.eventCapability ?? NATIVE_EVENT_CAPABILITY.UNSUPPORTED;
    const legacyInferenceAllowed = capability === NATIVE_EVENT_CAPABILITY.UNSUPPORTED ||
      capability === NATIVE_EVENT_CAPABILITY.UNAVAILABLE;
    if (legacyInferenceAllowed && !facts.active && facts.inboxCount === 0 && final &&
      !facts.formCheckUnavailable) {
      return this.evaluateCompletedAnswer(
        final.answer, evidence, true, business?.outcome, business?.reason, parsedContract);
    }

    return this.continueAssessment(evidence);
  }

  /**
   * 汇总确定失败信号（失败优先于任何成功证据）。
   * 单独抽取以便快照与延迟原生事件复用同一套业务规则。
   */
  private detectFailure(businessOutcome?: string, businessReason?: string): {
    verdict: 'FAILED';
    errorCode: string;
    decisionSource: DecisionSource;
    reason: string;
  } | null {
    if (this.roundFailedCode) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: this.roundFailedCode,
        decisionSource: DECISION_SOURCE.NATIVE_EXECUTION,
        reason: this.roundFailedCode === INSTITUTION_ERROR_CODE.EXECUTION_INTERRUPTED
          ? DIAGNOSTIC_EVENT.NATIVE_EXECUTION_INTERRUPTED
          : DIAGNOSTIC_EVENT.NATIVE_EXECUTION_FAILED,
      };
    }
    if (this.permissionRequired) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED,
        decisionSource: DECISION_SOURCE.NATIVE_EXECUTION,
        reason: DIAGNOSTIC_EVENT.PERMISSION_REQUIRED,
      };
    }
    if (this.formBlockCode) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: this.formBlockCode,
        decisionSource: DECISION_SOURCE.NATIVE_EXECUTION,
        reason: DIAGNOSTIC_EVENT.FORM_REQUIRED,
      };
    }
    if (businessOutcome === BUSINESS_OUTCOME.BLOCKED) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.BUSINESS_BLOCKED,
        decisionSource: DECISION_SOURCE.STRUCTURED_STATUS,
        reason: businessReason ?? 'STRUCTURED_STATUS_BLOCKED',
      };
    }
    if (businessOutcome === BUSINESS_OUTCOME.FAILED) {
      return {
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.BUSINESS_FAILED,
        decisionSource: DECISION_SOURCE.STRUCTURED_STATUS,
        reason: businessReason ?? 'STRUCTURED_STATUS_FAILED',
      };
    }
    return null;
  }

  private failureAssessment(): {
    verdict: 'FAILED';
    errorCode: string;
    decisionSource: DecisionSource;
    reason: string;
  } {
    return this.detectFailure() ?? {
      verdict: EXECUTION_VERDICT.FAILED,
      errorCode: INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED,
      decisionSource: DECISION_SOURCE.NATIVE_EXECUTION,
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
    businessReason?: string,
    contract?: BusinessContract | null,
  ): OutcomeAssessment {
    if (evidence.hasFailedRequiredStep) {
      // R16-8：显式配置的必要步骤最终失败且未恢复，按实际执行状态直接阻断成功，不依赖自然语言措辞。
      return this.decide({
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.BUSINESS_FAILED,
        decisionSource: DECISION_SOURCE.REQUIRED_STEP,
        reason: 'REQUIRED_STEP_FAILED',
        answer,
        evidence,
      });
    }
    if (!answer) {
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        decisionSource: DECISION_SOURCE.FINAL_ANSWER,
        reason: 'EMPTY_ANSWER',
      });
    }
    if (businessOutcome === BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE ||
      businessOutcome === BUSINESS_OUTCOME.PARTIAL) {
      const fromStructured = Boolean(businessReason?.startsWith('STRUCTURED_'));
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        decisionSource: fromStructured ? DECISION_SOURCE.STRUCTURED_STATUS : DECISION_SOURCE.FINAL_ANSWER,
        reason: fromStructured && businessReason
          ? businessReason
          : businessOutcome === BUSINESS_OUTCOME.PARTIAL ? 'PARTIAL_EVIDENCE' : 'INSUFFICIENT_EVIDENCE',
        answer,
        evidence,
      });
    }
    if (!hasEffectiveBusinessExecution(evidence)) {
      const stageOnly = isStageOnlyReply(answer, contract);
      const hadToolFailure = !stageOnly && (Boolean(evidence.hasUnrecoveredScriptFailure) ||
        Boolean(evidence.queryEvidence?.ignoredTools.some(item =>
          item.reason === TOOL_IGNORE_REASON.TOOL_FAILED ||
          item.reason === TOOL_IGNORE_REASON.QUERY_SCRIPT_EXECUTION_FAILED)));
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        decisionSource: stageOnly ? DECISION_SOURCE.FINAL_ANSWER
          : hadToolFailure ? DECISION_SOURCE.TOOL_EXECUTION : DECISION_SOURCE.QUERY_EVIDENCE,
        reason: stageOnly ? 'STAGE_ONLY_REPLY'
          : hadToolFailure ? 'TOOL_EXECUTION_FAILED' : 'QUERY_EVIDENCE_MISSING',
        answer,
        evidence,
      });
    }
    // R16-12：显式配置的必要步骤完全未调用时不得直接判定成功；
    // 仅当全部查询证据为明确空结果且结论确认无匹配数据时允许无数据提前结束。
    const allowEmptyEarlyExit = Boolean(evidence.allQueryResultsEmpty && evidence.noMatchConfirmed);
    if (evidence.hasMissingRequiredStep && !allowEmptyEarlyExit) {
      const missingEvidence = evidence.queryEvidence
        ? {
          ...evidence,
          queryEvidence: {
            ...evidence.queryEvidence,
            rejectionReason: TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING,
            ignoredTools: evidence.queryEvidence.ignoredTools.some(
              item => item.reason === TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING)
              ? evidence.queryEvidence.ignoredTools
              : [...evidence.queryEvidence.ignoredTools,
                {name: REQUIRED_STEP_DIAGNOSTIC_NAME, reason: TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING}],
          },
        }
        : evidence;
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        decisionSource: DECISION_SOURCE.QUERY_EVIDENCE,
        reason: TOOL_IGNORE_REASON.REQUIRED_STEP_MISSING,
        answer,
        evidence: missingEvidence,
      });
    }
    if (isStageOnlyReply(answer, contract) && !evidence.noMatchConfirmed) {
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        decisionSource: DECISION_SOURCE.FINAL_ANSWER,
        reason: 'STAGE_ONLY_REPLY',
        answer,
        evidence,
      });
    }
    return this.decide({
      verdict: EXECUTION_VERDICT.SUCCEEDED,
      decisionSource: evidence.hasCompletedQueryTool
        ? DECISION_SOURCE.QUERY_EVIDENCE
        : DECISION_SOURCE.TOOL_EXECUTION,
      reason: evidence.hasCompletedQueryTool
        ? 'VERIFIED_QUERY_EVIDENCE'
        : 'BUSINESS_EXECUTION_COMPLETED',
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

  private decide(input: {
    verdict: 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
    errorCode?: string;
    decisionSource?: DecisionSource;
    reason?: string;
    answer?: string;
    evidence?: BusinessEvidence;
    legacyFallback?: boolean;
  }): OutcomeAssessment {
    const decision: TerminalDecision = {
      verdict: input.verdict,
      errorCode: input.errorCode ?? null,
      decisionSource: input.decisionSource ?? null,
      reason: input.reason ?? null,
      ...(input.answer !== undefined ? {answer: input.answer} : {}),
      ...(input.evidence ? {evidence: input.evidence} : {}),
      ...(input.legacyFallback ? {legacyFallback: true} : {}),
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
      ...(decision.decisionSource ? {decisionSource: decision.decisionSource} : {}),
      ...(decision.reason ? {reason: decision.reason} : {}),
      ...(decision.answer !== undefined ? {answer: decision.answer} : {}),
      ...(decision.evidence ? {evidence: decision.evidence} : {}),
      ...(decision.legacyFallback ? {legacyFallback: true} : {}),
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
    this.accumulator.reset();
    this.pendingToolInputs.clear();
    this.childSessionIDs.clear();
    this.expectedSceneDirectory = undefined;
    this.lastChildRejections = [];
    this.terminal = undefined;
    this.roundFailedCode = undefined;
    this.roundSucceeded = false;
    this.permissionRequired = false;
    this.formBlockCode = undefined;
    this.interruptRequired = false;
  }
}
