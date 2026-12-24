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
  type ExecutionVerdict,
} from './constants.ts';
import {
  collectQueryEvidence,
  finalizeEvidence,
  findRoundFinalAnswer,
  findRoundIdleOutcome,
  isQueryTool,
  isStageOnlyReply,
  type BusinessEvidence,
  type SnapshotMessage,
} from './result-evidence.ts';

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
};

/** 投递前事件的时间容差：原生事件时钟与工作台时钟可能有秒级偏差。 */
const EVENT_TIME_SKEW_MS = 2000;
const SENSITIVE_FORM_FIELD =
  /password|passwd|secret|token|credential|otp|verification.?code|sms.?code|one.?time|验证码|校验码|动态码|密码|口令/i;

type TerminalDecision = {
  verdict: 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
  errorCode: string | null;
  reason: string | null;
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
  }

  /** 记录属于本轮的原生事件；返回是否触发终态判定。 */
  observeNativeEvent(event: NativeEventInput): void {
    if (!this.baseline || this.terminal) {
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
        this.roundSucceeded = true;
        break;
      case 'session.tool.success':
        if (isQueryTool(event.toolName)) {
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
  }

  /** 根据一次只读快照重新评估本轮状态；重复或乱序调用不会回退终态。 */
  observeSnapshot(facts: SnapshotFacts): OutcomeAssessment {
    if (!this.baseline) {
      throw new Error('INSTITUTION_EXECUTION_ROUND_NOT_STARTED');
    }
    if (this.terminal) {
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

    // 1. 明确的整轮失败或中断，直接阻断成功分支。
    if (this.roundFailedCode) {
      return this.decide({
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: this.roundFailedCode,
        reason: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_FAILED,
      });
    }

    // 2. 必需的人工表单输入或权限确认：B 端不代填，明确终止并尝试中断。
    if (this.permissionRequired) {
      return this.decide({
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED,
        reason: DIAGNOSTIC_EVENT.PERMISSION_REQUIRED,
      });
    }
    if (this.formBlockCode) {
      return this.decide({
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: this.formBlockCode,
        reason: DIAGNOSTIC_EVENT.FORM_REQUIRED,
      });
    }

    // 3. 已完成的原生 assistant 错误回复属于确定失败。
    if (final?.hasError) {
      return this.decide({
        verdict: EXECUTION_VERDICT.FAILED,
        errorCode: INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED,
        reason: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_FAILED,
      });
    }

    const evidence = finalizeEvidence({
      hasCompletedQueryTool: this.queryToolNames.size > 0,
      queryToolNames: [...this.queryToolNames].sort(),
      hasStructuredResult: false,
      noMatchConfirmed: false,
    }, final?.answer ?? '');

    // 4. 已确认整轮成功：必须再核对最终文本与业务查询证据。
    const wholeRoundSucceeded = this.roundSucceeded || idleOutcome === 'succeeded';
    if (wholeRoundSucceeded) {
      if (!final) {
        // 原生终态事件可能先于最终消息落盘，继续短暂轮询。
        return this.continueAssessment(evidence);
      }
      return this.evaluateCompletedAnswer(final.answer, evidence, false);
    }

    // 5. 旧版 OpenCode 缺少 idle/execution.succeeded 信号时的兼容兜底：
    //    仅在“无活跃、收件箱为空、有查询证据且非阶段性回复”时承认完成，并写入诊断标记。
    if (!facts.active && facts.inboxCount === 0 && final) {
      return this.evaluateCompletedAnswer(final.answer, evidence, true);
    }

    return this.continueAssessment(evidence);
  }

  /**
   * 整轮成功或等价终态已确认后的业务结果判定。
   * 缺少查询证据或只有阶段性回复时不能落 SUCCEEDED，由 Service 进行最多两次短复核后落 UNKNOWN。
   */
  private evaluateCompletedAnswer(
    answer: string,
    evidence: BusinessEvidence,
    legacyFallback: boolean,
  ): OutcomeAssessment {
    if (!answer) {
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        reason: 'EMPTY_ANSWER',
      });
    }
    if (!evidence.hasCompletedQueryTool && !evidence.hasStructuredResult) {
      return this.decide({
        verdict: EXECUTION_VERDICT.UNKNOWN,
        errorCode: INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED,
        reason: isStageOnlyReply(answer) ? 'STAGE_ONLY_REPLY' : 'QUERY_EVIDENCE_MISSING',
        answer,
        evidence,
      });
    }
    if (isStageOnlyReply(answer) && !evidence.noMatchConfirmed) {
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

  private decide(input: {
    verdict: 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
    errorCode?: string;
    reason?: string;
    answer?: string;
    evidence?: BusinessEvidence;
    legacyFallback?: boolean;
  }): OutcomeAssessment {
    const decision: TerminalDecision = {
      verdict: input.verdict,
      errorCode: input.errorCode ?? null,
      reason: input.reason ?? null,
    };
    // 只有确定成功或确定失败会锁定状态机；UNKNOWN 是暂定判定，
    // 可能被随后到达的本轮原生失败/中断事件覆盖（满足事件与快照乱序回放要求）。
    if (input.verdict === EXECUTION_VERDICT.FAILED || input.verdict === EXECUTION_VERDICT.SUCCEEDED) {
      this.terminal = decision;
    }
    return this.toAssessment(decision, input.answer, input.evidence, input.legacyFallback);
  }

  private toAssessment(
    decision: TerminalDecision,
    answer?: string,
    evidence?: BusinessEvidence,
    legacyFallback?: boolean,
  ): OutcomeAssessment {
    return {
      verdict: decision.verdict,
      ...(decision.errorCode ? {errorCode: decision.errorCode} : {}),
      ...(decision.reason ? {reason: decision.reason} : {}),
      ...(answer !== undefined ? {answer} : {}),
      ...(evidence ? {evidence} : {}),
      ...(legacyFallback ? {legacyFallback: true} : {}),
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
  }
}
