/**
 * 服务重启后的分阶段任务恢复与原 Session 只读对账。
 *
 * 业务背景：
 * - 旧版启动时把 QUEUED/RUNNING 一律改为 UNKNOWN，在途任务既无法恢复也缺少审计依据。
 * - 直接重放 Prompt 会导致可能已经执行的业务查询重复运行，违反幂等与用户隔离要求。
 *
 * 设计原则（Java 阅读提示，可类比启动期的 ReconciliationService）：
 * 1. CLAIMED（可证明未投递）：核对 7 天有效期、配置指纹、目录与权限后恢复排队，沿用原任务 ID。
 * 2. DISPATCHED（可能已投递）：先占用并发名额，再按原 Session ID 只读核对，
 *    绝不调用 session.create()/session.prompt()；404、身份不符或超时均落 UNKNOWN。
 * 3. 已落库终态：不再执行，仅保留独立待回收记录供后续清理。
 * 4. 恢复沿用首次投递时持久化的 10 分钟截止时间，重启不重置。
 */
import {setTimeout as delay} from 'node:timers/promises';
import type {ExecutionRegistry} from '../execution-registry.ts';
import {
  DECISION_SOURCE,
  DIAGNOSTIC_EVENT,
  EXECUTION_VERDICT,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
  NATIVE_EVENT_CAPABILITY,
  decisionDiagnosticDetail,
  diagnosticEventForFailureCode,
  institutionDigest,
} from './constants.ts';
import {TASK_DELIVERY_STAGE} from '../institution-task-store.ts';
import {RECOVERY_PHASE, type RecoveryPhase} from './startup.ts';
import {InstitutionExecutionState} from './execution-state.ts';
import {interruptWithUnconfirmedReport} from './native-stop.ts';
import type {SnapshotMessage} from './result-evidence.ts';
import {isSameSceneDirectory} from './child-session-reader.ts';
import {readSessionSnapshot} from './snapshot-reader.ts';
import {serializeQueryEvidenceDiagnostics} from './query-evidence.ts';
import {
  CHILD_SESSION_DIAGNOSTIC_NAME,
  TOOL_IGNORE_REASON,
  type QueryEvidenceDiagnostics,
} from './query-evidence-diagnostics.ts';
import type {InstitutionTaskStore,TaskRow} from '../institution-task-store.ts';
import type {chatConnection} from '../modules/chat/connection.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

/**
 * 恢复配置指纹格式版本。
 *
 * 兼容范围与升级行为：
 * - v1：第一批研发第二轮审核前计算、未包含版本号与 skillId 的开发态指纹；
 * - v2（当前）：显式带版本号与实际投递的 skillId，覆盖 Skill 切换导致的结果差异。
 * - v1 与 v2 不兼容，且本分支尚未正式部署：升级时不引入迁移框架，也不按新配置
 *   重放旧任务；未完成的 v1 记录沿用现有 fail-closed 策略——
 *   CLAIMED 明确 FAILED(RECOVERY_DRIFT)，DISPATCHED 保持 UNKNOWN(RECOVERY_DRIFT)，
 *   已落终态和幂等键不受影响，7 天保留期后自然清理。
 * - 未来若需跨版本滚动升级，应先引入双版本兼容窗口，再切换默认版本。
 */
export const RECOVERY_FINGERPRINT_VERSION = 2;

/** 计算影响任务结果的配置指纹；任一要素漂移都不得恢复排队。 */
export function computeRecoveryFingerprint(input: {
  clientId: string;
  workspace: string;
  bindingDirectory: string;
  executorType: string;
  executorName: string;
  /** 模型提供方 ID；与模型 ID 一起覆盖模型切换导致的结果差异（R4）。 */
  modelProviderID: string;
  modelId: string;
  /** 实际投递使用的 Skill ID；v2 必填，缺省空串仅用于显式构造旧版对照指纹的测试。 */
  skillId?: string;
  permissions: unknown;
  allowInstitutionShell: boolean;
}): string {
  return institutionDigest(JSON.stringify([
    RECOVERY_FINGERPRINT_VERSION,
    input.clientId,
    input.workspace,
    input.bindingDirectory,
    input.executorType,
    input.executorName,
    input.modelProviderID,
    input.modelId,
    input.skillId ?? '',
    input.permissions ?? null,
    input.allowInstitutionShell,
  ]));
}

export type RecoveryContext = {
  tasks: InstitutionTaskStore;
  execution: ExecutionRegistry;
  nativeConnection: () => Promise<NativeClient>;
  note: (taskId: string, eventType: string, level?: 'INFO' | 'WARN' | 'ERROR', detail?: string) => void;
  stopSignal: AbortSignal;
  /** 工作台启动根目录（仅作诊断上下文，绝不作为子会话证据边界）。 */
  workspace?: string;
  /** R14-7：当前有效场景绑定目录（prepared/currentConfig.binding.directory），恢复与停止复核共用。 */
  sceneDirectory?: string;
  /** 当前有效执行配置指纹：传入时校验 row.fingerprint 一致性，配置漂移不落任何跨配置证据。 */
  fingerprint?: string;
  /** 停止无法确认时保留安全并发占位，交由运行期低频复核或下次启动继续对账（R3/R5）。 */
  onUnconfirmedStop?: (taskId: string, sessionID: string, reason: string) => void;
};

/** 启动恢复结果摘要，便于运维与健康检查展示。 */
export type RecoverySummary = {
  queuedRestored: number;
  dispatchedScheduled: number;
  failedExpired: number;
  failedDrift: number;
  unknownUnverifiable: number;
  /** R5：恢复扫描与原生 Session 对账分阶段状态，逐步更新。 */
  phase: RecoveryPhase;
  scanCompleted: boolean;
  completion: Promise<void>;
};

export type RecoverInstitutionTasksInput = RecoveryContext & {
  /** 当前启动配置指纹；无法计算时调用方不得进入恢复流程。 */
  fingerprint: string;
  /** 恢复对账与新任务共用的最大并发数。 */
  maxConcurrency: number;
  /** 对账任务占用名额的回调，确保对账优先于新任务计数。 */
  onDispatchStart: (taskId: string) => void;
  onDispatchDone: (taskId: string) => void;
  /** 测试可等待后台只读对账全部结束；生产启动默认不阻塞 HTTP 服务。 */
  awaitDispatched?: boolean;
  /** R5：对账全部完成后的回调，供健康检查更新阶段。 */
  onReconciliationComplete?: () => void;
};

/** 生成仅含固定工具标识与归属原因码的诊断 JSON（用于恢复前归属拒绝诊断）。 */
function childMismatchDiagnostic(reason: string): string {
  const diagnostics: QueryEvidenceDiagnostics = {
    observedTools: [],
    successfulTools: [],
    recognizedQueryTools: [],
    ignoredTools: [{name: CHILD_SESSION_DIAGNOSTIC_NAME, reason}],
    evidenceSource: [],
    evidenceCount: 0,
    rejectionReason: 'QUERY_EVIDENCE_MISSING',
  };
  return serializeQueryEvidenceDiagnostics(diagnostics);
}

/**
 * 对可能已投递的任务执行原 Session 只读对账（重启恢复与停止复核 recheckUnconfirmedStops 共用本入口）。
 * 禁止在此方法内调用 session.prompt() 或 session.create()。
 */
export async function reconcileDispatchedTask(row: TaskRow, context: RecoveryContext): Promise<boolean> {
  const sessionID = row.session_id;
  if (!sessionID) {
    context.tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
    context.note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', 'MISSING_SESSION_ID');
    return true;
  }
  let unconfirmed = false;
  await context.execution.run(row.id, async () => {
    if (row.fingerprint && context.fingerprint && row.fingerprint !== context.fingerprint) {
      // 配置漂移（含场景目录/Skill/模型/权限变更）：已投递任务只读落 UNKNOWN，绝不扩大范围采证据。
      context.tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
      context.note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
      return;
    }
    const client = await context.nativeConnection();
    const native = await client.session.get({sessionID}).catch(() => undefined);
    const scenarioTag = native?.metadata?.harnessScenario;
    if (!native || native.metadata?.harnessOwner !== row.id ||
      native.metadata?.harnessIntegration !== 'platform-b' ||
      (scenarioTag !== undefined && scenarioTag !== 'institution-message-inspection')) {
      // 404、身份不符、场景归属不符或连接不可核实：保持 UNKNOWN，禁止重发 Prompt。
      context.tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      context.note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', 'ORIGINAL_SESSION_UNVERIFIABLE');
      context.note(row.id, DIAGNOSTIC_EVENT.QUERY_EVIDENCE_DIAGNOSTIC, 'WARN',
        childMismatchDiagnostic(TOOL_IGNORE_REASON.CHILD_SESSION_OWNER_MISMATCH));
      return;
    }
    context.note(row.id, DIAGNOSTIC_EVENT.RECOVERY_DISPATCHED, 'INFO');

    const submittedAt = row.prompt_sent_at ?? row.created_at;
    // 优先以「已核验归属的原根 Session 实际 location.directory」作为本任务场景边界；
    // 若当前有效场景目录已知，必须与之一致（防配置漂移）；绝不使用启动根目录 context.workspace 扩大边界。
    const nativeDirectory = (native as {location?: {directory?: unknown}}).location?.directory;
    const verifiedRootDirectory = typeof nativeDirectory === 'string' ? nativeDirectory.trim() : '';
    const sceneDrifted = !verifiedRootDirectory || Boolean(context.sceneDirectory?.trim()) &&
      !isSameSceneDirectory(verifiedRootDirectory, context.sceneDirectory);
    if (sceneDrifted) {
      context.tasks.markUnknownRecovery(row.id,
        verifiedRootDirectory ? INSTITUTION_ERROR_CODE.RECOVERY_DRIFT : INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      context.note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', 'SCENE_DIRECTORY_MISMATCH');
      context.note(row.id, DIAGNOSTIC_EVENT.QUERY_EVIDENCE_DIAGNOSTIC, 'WARN',
        childMismatchDiagnostic(TOOL_IGNORE_REASON.CHILD_SESSION_DIRECTORY_MISMATCH));
      return;
    }
    const expectedDirectory = verifiedRootDirectory;
    const state = new InstitutionExecutionState();
    state.beginRound({
      sessionID,
      submittedAt,
      baselineMessageIds: new Set<string>(),
      baselineEventIds: new Set<string>(),
      expectedDirectory,
    });
    // 沿用首次 Prompt 投递时持久化的截止时间，重启不重置十分钟；
    // 排队等待时间不计入执行超时，故以 prompt_sent_at 为基准。
    const end = submittedAt + INSTITUTION_LIMITS.EXECUTION_TIMEOUT_MS;
    let queryEvidenceDiagnosticLogged = false;
    const confirmStop = (reason: string) => interruptWithUnconfirmedReport(
      client, sessionID, row.id,
      {
        note: (eventType, detail) => context.note(row.id, eventType, 'ERROR', detail),
        onUnconfirmedStop: context.onUnconfirmedStop,
      },
      reason,
    );
    while (!context.stopSignal.aborted && Date.now() < end) {
      const snapshot = await readSessionSnapshot(client, sessionID, {
        expectedDirectory,
        submittedAt,
        onFormUnavailable: () => context.note(row.id, DIAGNOSTIC_EVENT.FORM_CHECK_UNAVAILABLE, 'WARN'),
      });
      // 只采用投递之后产生的消息，避免旧轮回复或旧 idle 结束恢复对账。
      const roundMessages = snapshot.messages.filter(message =>
        !message.time?.created || message.time.created >= submittedAt - 2000);
      const assessment = state.observeSnapshot({
        messages: roundMessages,
        messageOrder: snapshot.messageOrder,
        active: Boolean(snapshot.active[sessionID]),
        inboxCount: snapshot.inboxCount,
        permissions: snapshot.permissions,
        forms: snapshot.forms,
        formCheckUnavailable: snapshot.formCheckUnavailable,
        // 恢复对账只读取快照，不订阅原生事件；保留快照等价终态判定能力。
        eventCapability: NATIVE_EVENT_CAPABILITY.UNAVAILABLE,
        childSessions: snapshot.childSessions,
        childRejections: snapshot.childRejections,
      });
      if (assessment.verdict !== EXECUTION_VERDICT.CONTINUE && !queryEvidenceDiagnosticLogged) {
        queryEvidenceDiagnosticLogged = true;
        context.note(row.id, DIAGNOSTIC_EVENT.QUERY_EVIDENCE_DIAGNOSTIC,
          assessment.verdict === EXECUTION_VERDICT.SUCCEEDED ? 'INFO' : 'WARN',
          serializeQueryEvidenceDiagnostics(
            assessment.evidence?.queryEvidence ?? state.queryDiagnostics()));
      }
      if (assessment.verdict === EXECUTION_VERDICT.FAILED) {
        // 需要中断时必须确认原生会话已停止，否则保留 RUNNING/并发占位，不得写终态释放资源。
        if (assessment.interruptRequired) {
          const reason = assessment.errorCode ?? INSTITUTION_ERROR_CODE.INTERRUPT_UNVERIFIED;
          if (!await confirmStop(reason)) {
            unconfirmed = true;
            return;
          }
          context.note(row.id, DIAGNOSTIC_EVENT.INTERRUPT_STOP_CONFIRMED);
        }
        const failCode = assessment.errorCode ?? INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE;
        context.note(row.id, diagnosticEventForFailureCode(failCode), 'ERROR',
          decisionDiagnosticDetail(failCode, assessment.decisionSource, assessment.reason));
        context.tasks.finish(row.id, 'FAILED', null, failCode);
        return;
      }
      if (assessment.verdict === EXECUTION_VERDICT.SUCCEEDED && assessment.answer !== undefined) {
        context.note(row.id, DIAGNOSTIC_EVENT.FINAL_RESULT_RECEIVED, 'INFO',
          decisionDiagnosticDetail(undefined,
            assessment.decisionSource ?? DECISION_SOURCE.QUERY_EVIDENCE,
            assessment.reason ?? 'VERIFIED_QUERY_EVIDENCE'));
        const answer = assessment.answer;
        if (answer.length > INSTITUTION_LIMITS.MAX_RESULT_LENGTH) {
          context.note(row.id, DIAGNOSTIC_EVENT.RESULT_TRUNCATED, 'WARN',
            String(INSTITUTION_LIMITS.MAX_RESULT_LENGTH));
        }
        context.tasks.finish(row.id, 'SUCCEEDED',
          answer.slice(0, INSTITUTION_LIMITS.MAX_RESULT_LENGTH), null);
        return;
      }
      if (assessment.verdict === EXECUTION_VERDICT.UNKNOWN) {
        const unknownCode = assessment.errorCode ?? INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE;
        context.note(row.id, DIAGNOSTIC_EVENT.RESULT_EVIDENCE_MISSING, 'WARN',
          decisionDiagnosticDetail(unknownCode, assessment.decisionSource ?? DECISION_SOURCE.QUERY_EVIDENCE,
            assessment.reason));
        context.tasks.finish(row.id, 'UNKNOWN', null, unknownCode);
        return;
      }
      await delay(Math.min(INSTITUTION_LIMITS.NO_EVENT_POLL_MS, Math.max(1, end - Date.now())),
        undefined, {signal: context.stopSignal});
    }
    if (!context.stopSignal.aborted) {
      // 超时后必须确认原生会话已停止；无法确认时保留 RUNNING 与并发占位，禁止断言已结束。
      if (await confirmStop(INSTITUTION_ERROR_CODE.EXECUTION_TIMEOUT)) {
        context.tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.EXECUTION_TIMEOUT);
      } else {
        unconfirmed = true;
      }
    }
  }).catch(() => {
    if (unconfirmed) {
      return;
    }
    // 对账失败不得断言任务未执行，也不得改变为 FAILED。
    context.tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
    context.note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', 'RECONCILIATION_UNAVAILABLE');
  });
  return !unconfirmed;
}

/**
 * 启动期分阶段恢复入口。
 *
 * 执行顺序：
 * 1. 查询 7 天有效期内的 QUEUED/RUNNING 记录；
 * 2. 无法证明阶段（旧库缺指纹）、过期或配置漂移的记录先明确结论，绝不投递 Prompt；
 * 3. CLAIMED 且一致的记录恢复到 QUEUED，沿用原任务 ID 与幂等键；
 * 4. DISPATCHED 且一致的记录按 maxConcurrency 限额并发执行原 Session 只读对账；
 * 5. 所有恢复对账名额先于新任务计数，避免重启后瞬时超额执行。
 */
export async function recoverInstitutionTasks(
  input: RecoverInstitutionTasksInput,
): Promise<RecoverySummary> {
  const {tasks, note, fingerprint, maxConcurrency} = input;
  const cutoff = Date.now() - INSTITUTION_LIMITS.RETENTION_MS;
  // 取出所有未完成记录，再按有效期分类：过期未投递任务需明确失败，而非静默留在队列里。
  const rows = tasks.recoverableTasks(0);
  const dispatched: TaskRow[] = [];
  const summary: RecoverySummary = {
    queuedRestored: 0,
    dispatchedScheduled: 0,
    failedExpired: 0,
    failedDrift: 0,
    unknownUnverifiable: 0,
    phase: RECOVERY_PHASE.PENDING,
    scanCompleted: false,
    completion: Promise.resolve(),
  };

  for (const row of rows) {
    const isDispatched = row.delivery_stage === TASK_DELIVERY_STAGE.DISPATCHED;
    if (!row.fingerprint) {
      if (row.status === 'QUEUED' && !row.session_id && row.delivery_stage === TASK_DELIVERY_STAGE.CLAIMED) {
        // 创建后从未调用 take() 的真实排队任务不存在“可能已执行”的风险；
        // 补写当前有效配置指纹后恢复排队，避免因旧库缺字段误判 UNKNOWN。
        // 已被 take() 置为 RUNNING 的旧库记录仍按 fail-closed 保持 UNKNOWN。
        tasks.resetToQueued(row.id, fingerprint);
        note(row.id, DIAGNOSTIC_EVENT.RECOVERY_READY, 'INFO', 'LEGACY_QUEUED_FINGERPRINTED');
        summary.queuedRestored++;
        continue;
      }
      // 已可能投递却缺少上下文：保持 UNKNOWN，不重放。
      tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', 'MISSING_RECOVERY_FINGERPRINT');
      summary.unknownUnverifiable++;
      continue;
    }
    // 已过期或配置漂移：未投递任务明确 FAILED；可能已投递任务无法核实，落 UNKNOWN，绝不重发。
    const rejectedCode = row.created_at < cutoff ? INSTITUTION_ERROR_CODE.RECOVERY_EXPIRED
      : row.fingerprint !== fingerprint ? INSTITUTION_ERROR_CODE.RECOVERY_DRIFT : null;
    if (rejectedCode) {
      if (isDispatched) {
        tasks.markUnknownRecovery(row.id, rejectedCode);
      } else {
        tasks.failRecovery(row.id, rejectedCode);
      }
      note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', rejectedCode);
      if (rejectedCode === INSTITUTION_ERROR_CODE.RECOVERY_EXPIRED) {
        summary.failedExpired++;
      } else {
        summary.failedDrift++;
      }
      continue;
    }
    if (isDispatched && row.session_id) {
      dispatched.push(row);
    } else if (isDispatched) {
      tasks.markUnknownRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      note(row.id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN', 'MISSING_SESSION_ID');
      summary.unknownUnverifiable++;
    } else {
      tasks.resetToQueued(row.id);
      note(row.id, DIAGNOSTIC_EVENT.RECOVERY_READY, 'INFO', TASK_DELIVERY_STAGE.CLAIMED);
      summary.queuedRestored++;
    }
  }

  summary.dispatchedScheduled = dispatched.length;
  summary.scanCompleted = true;
  summary.phase = dispatched.length && !input.stopSignal.aborted
    ? RECOVERY_PHASE.RECONCILING_SESSIONS
    : RECOVERY_PHASE.COMPLETE;
  const recoveryContext: RecoveryContext = {
    tasks,
    execution: input.execution,
    nativeConnection: input.nativeConnection,
    note,
    stopSignal: input.stopSignal,
    workspace: input.workspace,
    sceneDirectory: input.sceneDirectory,
    fingerprint: input.fingerprint,
    onUnconfirmedStop: input.onUnconfirmedStop,
  };
  summary.completion = runBoundedReconciliation(dispatched, recoveryContext, {
    maxConcurrency: Math.max(1, maxConcurrency),
    onDispatchStart: input.onDispatchStart,
    onDispatchDone: input.onDispatchDone,
  }).then(() => {
    summary.phase = RECOVERY_PHASE.COMPLETE;
    input.onReconciliationComplete?.();
  });
  if (input.awaitDispatched) {
    await summary.completion;
  }
  return summary;
}

/** 有界并发对账：running 的恢复任务与新任务共享 maxConcurrency 名额。 */
async function runBoundedReconciliation(
  rows: TaskRow[],
  context: RecoveryContext,
  options: {
    maxConcurrency: number;
    onDispatchStart: (taskId: string) => void;
    onDispatchDone: (taskId: string) => void;
  },
): Promise<void> {
  if (!rows.length || context.stopSignal.aborted) {
    return;
  }
  let cursor = 0;
  const workerCount = Math.min(options.maxConcurrency, rows.length);
  const workers = Array.from({length: workerCount}, async () => {
    while (cursor < rows.length && !context.stopSignal.aborted) {
      const row = rows[cursor++];
      options.onDispatchStart(row.id);
      try {
        await reconcileDispatchedTask(row, context);
      } finally {
        options.onDispatchDone(row.id);
      }
    }
  });
  await Promise.all(workers);
}
