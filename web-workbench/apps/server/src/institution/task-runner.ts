/**
 * 机构排查单任务执行生命周期（R1/R2/R3/R9）。
 *
 * 业务背景：
 * - 原 runTask() 集中在 institution-integration.ts，超过 200 行且混合了配置准备、
 *   Session 创建、Prompt 投递、轮询判定、中断确认与异常落库，不利于维护人员审阅。
 * - 审核要求明确区分「Agent 执行结束」「业务成功」「业务失败」「结果未知」，
 *   并要求无法确认原生执行停止时保留并发占位与后续对账能力。
 *
 * 设计说明（Java 阅读提示，可类比拆分为多个私有方法的 Spring Service）：
 * - 本模块只负责任务执行编排，依赖通过 TaskRunnerHost 注入，不直接访问 SQLite 连接或 Fastify；
 * - 阅读顺序：runInstitutionTask -> prepareExecution -> createSession -> deliverPrompt
 *   -> waitForOutcome；
 * - 正常执行与启动恢复对账共用 InstitutionExecutionState 判定规则，
 *   保证「失败优先于成功证据」「无查询证据不得成功」在两条路径上一致。
 */
import {setTimeout as delay} from 'node:timers/promises';
import {AuthProblem} from '../auth.ts';
import type {chatConnection} from '../modules/chat/connection.ts';
import type {InstitutionTaskStore, TaskRow} from '../institution-task-store.ts';
import type {InstitutionIntegrationDeps} from '../institution-integration.ts';
import {
  DIAGNOSTIC_EVENT,
  EXECUTION_VERDICT,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
  NATIVE_EVENT_CAPABILITY,
  type NativeEventCapability,
  httpStatusForInstitutionCode,
  transientInstitutionPollError,
} from './constants.ts';
import {
  InstitutionExecutionState,
  type RoundBaseline,
  type SnapshotFacts,
} from './execution-state.ts';
import type {SnapshotMessage} from './result-evidence.ts';
import type {ChildSessionMessages} from './child-session-reader.ts';
import {type QueryEvidencePolicy, serializeQueryEvidenceDiagnostics} from './query-evidence.ts';
import {interruptAndVerifyStop} from './native-stop.ts';
import type {UnconfirmedStopEntry} from './unconfirmed-stop-monitor.ts';
import type {ResolvedExecutionConfig} from './execution-config.ts';
import {institutionPrompt} from './request-contract.ts';
import {encodeSafeFailure} from '../institution-failure-diagnostics.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
type Snapshot = {
  active: Record<string, unknown>;
  inboxCount: number;
  messages: readonly SnapshotMessage[];
  permissions: SnapshotFacts['permissions'];
  forms: SnapshotFacts['forms'];
  formCheckUnavailable: boolean;
  /** R14-2：已按 parentID 链与目录核验的子会话快照，用于补偿主会话未直接执行的查询证据。 */
  childSessions?: readonly ChildSessionMessages[];
  /** R14-7：子会话归属核验被拒绝的具体原因码（目录/归属/轮次），用于可追踪诊断。 */
  childRejections?: readonly string[];
};

/** 由 InstitutionIntegration 提供的运行时宿主能力，避免本模块持有全局状态。 */
export type TaskRunnerHost = {
  readonly deps: InstitutionIntegrationDeps;
  readonly tasks: InstitutionTaskStore;
  readonly stop: AbortController;
  readonly nativeTasks: Map<string, string>;
  readonly roundStates: Map<string, InstitutionExecutionState>;
  readonly nativeWakeups: Map<string, () => void>;
  readonly recentNativeTerminal: Map<string, number>;
  /** 已请求中断但停止状态不可确认的任务：保留并发占位，运行期低频复核并安全释放。 */
  readonly unconfirmedStops: Map<string, UnconfirmedStopEntry>;
  registerUnconfirmedStop(taskId: string, sessionID: string, reason: string): void;
  isClosed(): boolean;
  getEventCapability(): NativeEventCapability;
  note(taskId: string, eventType: string, level?: 'INFO' | 'WARN' | 'ERROR', detail?: string): void;
  enableNativeEvents(client: NativeClient): boolean;
  awaitNativeProgress(sessionId: string, usingEvents: boolean): Promise<void>;
  recordSnapshotToolFailures(
    taskId: string,
    messages: readonly SnapshotMessage[],
    observedFailures: Set<string>,
  ): void;
  readMessageBaseline(client: NativeClient, sessionID: string): Promise<Set<string>>;
  readStatusSnapshot(
    client: NativeClient,
    sessionID: string,
    options?: {expectedDirectory?: string; submittedAt?: number},
  ): Promise<Snapshot>;
  verifyExecutionConfig(
    client: NativeClient,
    expectedFingerprint: string | null | undefined,
    taskId: string,
  ): Promise<ResolvedExecutionConfig>;
};

/** 标记无法确认原生执行停止：上层不得写 FAILED，也不得释放并发占位。 */
class UnconfirmedStopError extends Error {
  constructor() {
    super('INSTITUTION_INTERRUPT_UNVERIFIED');
  }
}

/**
 * 第 1 步：按当前有效配置解析 Skill、模型与权限，并与入队指纹校验一致性（R4）。
 * 拒绝使用 B 平台传入的执行目标，确保实际投递要素与数据库记录完全一致。
 */
async function prepareExecution(
  host: TaskRunnerHost,
  task: TaskRow,
  client: NativeClient,
): Promise<ResolvedExecutionConfig> {
  const config = await host.verifyExecutionConfig(client, task.fingerprint, task.id);
  host.note(task.id, DIAGNOSTIC_EVENT.SKILL_BINDING_RESOLVED, 'INFO',
    JSON.stringify({skill: config.binding.executor.name, source: config.source}));
  host.note(task.id, 'SKILL_READY');
  host.note(task.id, 'MODEL_READY');
  return config;
}

/**
 * 第 2 步：创建独立原生 Session 并校验目录/权限未被原生服务篡改。
 * session() 在同一事务内标记 DISPATCHED 并登记待回收关联，是「禁止盲目重放」的分界点。
 */
async function createSession(
  host: TaskRunnerHost,
  task: TaskRow,
  client: NativeClient,
  prepared: ResolvedExecutionConfig,
): Promise<{sessionId: string; usingEvents: boolean}> {
  const session = await client.session.create({
    location: {directory: prepared.binding.directory},
    title: '机构报文排查 API',
    model: {providerID: prepared.model.providerID, id: prepared.model.id},
    metadata: {
      harnessScenario: 'institution-message-inspection',
      harnessOwner: task.id,
      harnessIntegration: 'platform-b',
    },
    ...(prepared.permissions ? {permissions: prepared.permissions} : {}),
  });
  if (!session?.id || session.location?.directory !== prepared.binding.directory ||
    (prepared.permissions &&
      JSON.stringify(session.permissions) !== JSON.stringify(prepared.permissions))) {
    if (session?.id) {
      await client.session.remove({sessionID: session.id}).catch(() => {});
    }
    throw new AuthProblem(409, INSTITUTION_ERROR_CODE.SESSION_MISMATCH);
  }
  if (host.isClosed()) {
    await client.session.remove({sessionID: session.id}).catch(() => {});
    throw new Error('SERVER_STOPPED');
  }
  host.tasks.session(task.id, session.id);
  host.nativeTasks.set(session.id, task.id);
  try {
    return {sessionId: session.id, usingEvents: host.enableNativeEvents(client)};
  } catch {
    // 事件订阅诊断能力不得拒绝已创建的 Session；由只读轮询兜底。
    return {sessionId: session.id, usingEvents: false};
  }
}

/** 第 3 步：绑定本轮消息/事件基线并初始化状态机。 */
function beginRound(
  host: TaskRunnerHost,
  sessionID: string,
  baselineMessageIds: ReadonlySet<string>,
  queryPolicy?: QueryEvidencePolicy,
  sceneDirectory?: string,
): {state: InstitutionExecutionState; submittedAt: number} {
  const state = new InstitutionExecutionState();
  const baseline: RoundBaseline = {
    sessionID,
    submittedAt: Date.now(),
    baselineMessageIds,
    baselineEventIds: new Set(host.recentNativeTerminal.keys()),
    ...(sceneDirectory ? {expectedDirectory: sceneDirectory} : {}),
  };
  state.beginRound(baseline, queryPolicy ? {queryPolicy} : {});
  host.roundStates.set(sessionID, state);
  return {state, submittedAt: baseline.submittedAt};
}

/** 第 4 步：投递 Prompt；原生 HTTP 4xx 由调用方按确定拒绝分类。 */
async function deliverPrompt(
  host: TaskRunnerHost,
  task: TaskRow,
  client: NativeClient,
  sessionID: string,
  skill: {id: string},
): Promise<void> {
  await client.session.prompt({
    sessionID,
    text: institutionPrompt(task.day, task.msg_sn, task.gateway_service_name),
    skills: [skill],
    delivery: 'queue',
  });
  host.note(task.id, DIAGNOSTIC_EVENT.PROMPT_ACCEPTED);
}

/** 将失败错误码映射为管理员可读的诊断事件，避免多层嵌套三元表达式。 */
function diagnosticForFailureCode(code: string): string {
  switch (code) {
    case INSTITUTION_ERROR_CODE.FORM_REQUIRED:
      return DIAGNOSTIC_EVENT.FORM_REQUIRED;
    case INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED:
      return DIAGNOSTIC_EVENT.PERMISSION_REQUIRED;
    case INSTITUTION_ERROR_CODE.BUSINESS_BLOCKED:
      return DIAGNOSTIC_EVENT.BUSINESS_BLOCKED;
    case INSTITUTION_ERROR_CODE.BUSINESS_FAILED:
      return DIAGNOSTIC_EVENT.BUSINESS_FAILED;
    default:
      return DIAGNOSTIC_EVENT.TASK_EXECUTION_ERROR;
  }
}

/**
 * 统一处理确定失败：必要时先确认原生会话已停止，再写诊断并抛出业务异常。
 * 停止不可确认时抛出 UnconfirmedStopError，由上层保留并发占位等待对账（R3）。
 */
async function failTask(
  host: TaskRunnerHost,
  task: TaskRow,
  client: NativeClient,
  sessionID: string,
  errorCode: string,
  interruptRequired: boolean,
  definiteFailure: {value: boolean},
): Promise<never> {
  if (interruptRequired) {
    const stopped = await interruptAndVerifyStop(client, sessionID);
    if (!stopped) {
      throw new UnconfirmedStopError();
    }
  }
  definiteFailure.value = true;
  host.note(task.id, diagnosticForFailureCode(errorCode), 'ERROR');
  throw new AuthProblem(httpStatusForInstitutionCode(errorCode), errorCode);
}

/**
 * 第 5 步：轮询只读快照并结合原生事件判定终态。
 * 返回确定成立的最终结论；任何失败或不可确认场景均以异常向上传递。
 */
async function waitForOutcome(
  host: TaskRunnerHost,
  task: TaskRow,
  client: NativeClient,
  sessionID: string,
  state: InstitutionExecutionState,
  usingEvents: boolean,
  reportedToolFailures: Set<string>,
  definiteFailure: {value: boolean},
  sceneDirectory: string,
  submittedAt: number,
): Promise<string> {
  const end = Date.now() + INSTITUTION_LIMITS.EXECUTION_TIMEOUT_MS;
  let consecutivePollErrors = 0;
  let evidenceRechecks = 0;
  let samplingReported = false;
  let lastQueryEvidenceLogText = '';
  const logQueryEvidenceDiagnostic = (
    diagnostics: Parameters<typeof serializeQueryEvidenceDiagnostics>[0],
  ) => {
    const text = serializeQueryEvidenceDiagnostics(diagnostics);
    if (text === lastQueryEvidenceLogText) {
      return;
    }
    lastQueryEvidenceLogText = text;
    host.note(task.id, DIAGNOSTIC_EVENT.QUERY_EVIDENCE_DIAGNOSTIC,
      diagnostics.rejectionReason === 'NONE' ? 'INFO' : 'WARN', text);
  };

  while (!host.isClosed() && Date.now() < end) {
    let snapshot: Snapshot;
    try {
      snapshot = await host.readStatusSnapshot(client, sessionID, {expectedDirectory: sceneDirectory, submittedAt});
      if (consecutivePollErrors > 0) {
        host.note(task.id, DIAGNOSTIC_EVENT.STATUS_READ_RECOVERED);
      }
      consecutivePollErrors = 0;
    } catch (error) {
      // 只读查询失败不代表 Session 失败，绝不重发 Prompt。
      if (error instanceof AuthProblem && /^OPENCODE_HTTP_4\d\d$/.test(error.code)) {
        definiteFailure.value = true;
        throw error;
      }
      if (!transientInstitutionPollError(error)) {
        throw error;
      }
      consecutivePollErrors++;
      host.note(task.id, DIAGNOSTIC_EVENT.STATUS_READ_RETRY, 'WARN', String(consecutivePollErrors));
      if (consecutivePollErrors > INSTITUTION_LIMITS.MAX_CONSECUTIVE_POLL_ERRORS || Date.now() >= end) {
        throw new AuthProblem(503, INSTITUTION_ERROR_CODE.POLL_UNAVAILABLE);
      }
      await delay(Math.min(consecutivePollErrors, 3) * 1200, undefined, {signal: host.stop.signal});
      continue;
    }

    const capability = usingEvents
      ? host.getEventCapability()
      : NATIVE_EVENT_CAPABILITY.UNSUPPORTED;
    if (capability !== NATIVE_EVENT_CAPABILITY.ONLINE) {
      host.recordSnapshotToolFailures(task.id, snapshot.messages, reportedToolFailures);
    }
    if (snapshot.formCheckUnavailable) {
      host.note(task.id, DIAGNOSTIC_EVENT.FORM_CHECK_UNAVAILABLE, 'WARN');
    }

    const facts: SnapshotFacts = {
      messages: snapshot.messages,
      active: Boolean(snapshot.active[sessionID]),
      inboxCount: snapshot.inboxCount,
      permissions: snapshot.permissions,
      forms: snapshot.forms,
      // R2：CONNECTING 与 ONLINE 均由状态机禁止旧版成功推断；
      // 只有 UNSUPPORTED / UNAVAILABLE 才允许快照等价终态兜底。
      eventCapability: capability,
      // P0-1：表单接口瞬断时不得锁定 SUCCEEDED 终态，否则下次快照恢复后
      // 状态机幂等返回的无答案结论会导致任务死等到十分钟超时。
      formCheckUnavailable: snapshot.formCheckUnavailable,
      childSessions: snapshot.childSessions ?? [],
      childRejections: snapshot.childRejections ?? [],
    };
    const assessment = state.observeSnapshot(facts);
    // P0-5：新旧判定并行采样只写一次诊断；差异以 WARN 标记，便于持续校准业务契约。
    if (assessment.sampling && !samplingReported) {
      samplingReported = true;
      host.note(task.id, DIAGNOSTIC_EVENT.BUSINESS_OUTCOME_SAMPLING,
        assessment.sampling.diverged ? 'WARN' : 'INFO', JSON.stringify(assessment.sampling));
    }

    if (assessment.verdict === EXECUTION_VERDICT.FAILED && assessment.errorCode) {
      logQueryEvidenceDiagnostic(assessment.evidence?.queryEvidence ?? state.queryDiagnostics());
      await failTask(host, task, client, sessionID, assessment.errorCode,
        assessment.interruptRequired, definiteFailure);
    }

    if (assessment.verdict === EXECUTION_VERDICT.UNKNOWN) {
      // 整轮已明确结束但无业务证据/证据不足：短复核后落 UNKNOWN，不挂满十分钟。
      if (assessment.errorCode === INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED &&
        evidenceRechecks < INSTITUTION_LIMITS.EVIDENCE_RECHECK_DELAYS_MS.length &&
        Date.now() < end) {
        const recheckDelay = INSTITUTION_LIMITS.EVIDENCE_RECHECK_DELAYS_MS[evidenceRechecks++];
        host.note(task.id, DIAGNOSTIC_EVENT.RESULT_EVIDENCE_RECHECK, 'WARN',
          JSON.stringify({
            reason: assessment.reason,
            recheck: evidenceRechecks,
            rejectionReason: assessment.evidence?.queryEvidence?.rejectionReason ?? assessment.reason,
          }));
        await delay(recheckDelay, undefined, {signal: host.stop.signal});
        continue;
      }
      // 整轮执行已结束但业务证据不足：对外落 UNKNOWN，绝不写 FAILED 或 SUCCEEDED。
      // R14-3：在短复核全部结束后落最终七字段诊断，避免停留在首次 UNKNOWN 的旧快照。
      logQueryEvidenceDiagnostic(assessment.evidence?.queryEvidence ?? state.queryDiagnostics());
      host.note(task.id, DIAGNOSTIC_EVENT.RESULT_EVIDENCE_MISSING, 'WARN', assessment.reason);
      throw new AuthProblem(502, assessment.errorCode ?? INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
    }

    if (assessment.verdict === EXECUTION_VERDICT.SUCCEEDED && assessment.answer !== undefined) {
      // 表单核验不可用时不能凭快照认定成功，继续等待可核验的快照。
      if (snapshot.formCheckUnavailable) {
        await host.awaitNativeProgress(sessionID, usingEvents);
        continue;
      }
      // R2：只要事件能力尚未确认不可用（含 CONNECTING / ONLINE），
      // 就给迟到的整轮失败/中断事件留出短确认窗口，再复核状态机；
      // 失败始终覆盖先前的 SUCCEEDED，避免提前落库。
      if (capability !== NATIVE_EVENT_CAPABILITY.UNAVAILABLE && !host.isClosed()) {
        await delay(INSTITUTION_LIMITS.SUCCEEDED_EVENT_CONFIRM_MS, undefined, {signal: host.stop.signal});
        const confirmed = state.observeSnapshot(facts);
        if (confirmed.verdict === EXECUTION_VERDICT.FAILED && confirmed.errorCode) {
          await failTask(host, task, client, sessionID, confirmed.errorCode,
            confirmed.interruptRequired, definiteFailure);
        }
      }
      logQueryEvidenceDiagnostic(state.queryDiagnostics());
      if (assessment.legacyFallback) {
        host.note(task.id, DIAGNOSTIC_EVENT.LEGACY_TERMINAL_FALLBACK, 'INFO',
          assessment.evidence?.queryToolNames.join(','));
      }
      host.note(task.id, DIAGNOSTIC_EVENT.FINAL_RESULT_RECEIVED);
      const answer = assessment.answer;
      if (answer.length > INSTITUTION_LIMITS.MAX_RESULT_LENGTH) {
        host.note(task.id, DIAGNOSTIC_EVENT.RESULT_TRUNCATED, 'WARN',
          String(INSTITUTION_LIMITS.MAX_RESULT_LENGTH));
        return answer.slice(0, INSTITUTION_LIMITS.MAX_RESULT_LENGTH);
      }
      return answer;
    }

    await host.awaitNativeProgress(sessionID, usingEvents);
  }

  if (!host.isClosed()) {
    const stopped = await interruptAndVerifyStop(client, sessionID);
    if (!stopped) {
      throw new UnconfirmedStopError();
    }
  }
  // P0-4：超时后原生执行结果不可确认，必须落 UNKNOWN（与恢复路径和 V1 契约一致），
  // 不得标记 definiteFailure 将任务误落 FAILED。
  logQueryEvidenceDiagnostic(state.queryDiagnostics());
  host.note(task.id, DIAGNOSTIC_EVENT.EXECUTION_TIMEOUT, 'WARN');
  throw new AuthProblem(504, INSTITUTION_ERROR_CODE.EXECUTION_TIMEOUT);
}

/**
 * 单任务主流程入口。
 * accepted 表示 Prompt 可能已被受理；只有在明确拒绝或确定结论时才可落 FAILED，
 * 其余不确定异常一律落 UNKNOWN，防止误判为“未执行”后重放。
 */
export async function runInstitutionTask(host: TaskRunnerHost, task: TaskRow): Promise<void> {
  if (host.isClosed()) {
    return;
  }
  let accepted = false;
  let nativeId: string | undefined;
  const hadExistingSession = Boolean(task.session_id);
  const definiteFailure = {value: false};
  const reportedToolFailures = new Set<string>();
  host.note(task.id, 'NATIVE_CONNECTING');

  try {
    const answer = await host.deps.execution.run(task.id, async () => {
      const client = await host.deps.nativeConnection();
      host.note(task.id, 'NATIVE_CONNECTED');
      const prepared = await prepareExecution(host, task, client);
      const {sessionId, usingEvents} = await createSession(host, task, client, prepared);
      nativeId = sessionId;
      host.note(task.id, 'NATIVE_SESSION_CREATED');

      // 新建 Session 不可能存在上一轮消息；仅恢复原 Session 时读取投递前基线。
      const baselineMessageIds = hadExistingSession
        ? await host.readMessageBaseline(client, sessionId)
        : new Set<string>();
      const {state, submittedAt} = beginRound(
        host, sessionId, baselineMessageIds, prepared.queryPolicy, prepared.binding.directory);
      accepted = true;
      try {
        await deliverPrompt(host, task, client, sessionId, prepared.skill);
      } catch (error) {
        // 原生 HTTP 4xx 是确定的请求拒绝，可证明 Prompt 未被受理 -> FAILED；
        // 传输超时等未知异常仍按 UNKNOWN 处理，绝不重放。
        if (error instanceof AuthProblem &&
          /^OPENCODE_HTTP_(?:400|401|403|404|409|422)$/.test(error.code)) {
          definiteFailure.value = true;
        }
        throw error;
      }
      return waitForOutcome(host, task, client, sessionId, state, usingEvents,
        reportedToolFailures, definiteFailure, prepared.binding.directory, submittedAt);
    });
    if (!host.isClosed()) {
      host.tasks.finish(task.id, 'SUCCEEDED', answer, null);
    }
  } catch (error) {
    if (error instanceof UnconfirmedStopError) {
      // R3：停止不可确认，保留 RUNNING/DISPATCHED 与并发占位，
      // 由运行期低频复核确认停止后安全释放，或下次启动只读对账。
      host.registerUnconfirmedStop(task.id, nativeId ?? task.session_id ?? '',
        INSTITUTION_ERROR_CODE.INTERRUPT_UNVERIFIED);
      host.note(task.id, DIAGNOSTIC_EVENT.INTERRUPT_UNVERIFIED, 'ERROR',
        INSTITUTION_ERROR_CODE.INTERRUPT_UNVERIFIED);
      return;
    }
    if (!host.isClosed()) {
      const code = error instanceof AuthProblem ? error.code : INSTITUTION_ERROR_CODE.EXECUTION_UNAVAILABLE;
      // 异常摘要先做分类与安全编码，入库前再由 InstitutionTaskStore 统一脱敏。
      host.note(task.id, DIAGNOSTIC_EVENT.TASK_EXECUTION_ERROR, 'ERROR',
        encodeSafeFailure(error, undefined, undefined, 'worker'));
      host.tasks.finish(task.id, accepted && !definiteFailure.value ? 'UNKNOWN' : 'FAILED', null, code);
    }
  } finally {
    if (nativeId) {
      host.nativeTasks.delete(nativeId);
      host.roundStates.delete(nativeId);
      host.nativeWakeups.get(nativeId)?.();
      host.nativeWakeups.delete(nativeId);
      host.recentNativeTerminal.delete(nativeId);
    }
  }
}
