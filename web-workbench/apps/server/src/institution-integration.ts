/**
 * 机构 B→C API 与调度
 *
 * 职责：封装创建任务、并发领取、独立 OpenCode Session 和管理员接口。
 * Java 研发阅读提示：主线为 create → pump → runTask；数据库逻辑在 institution-task-store.ts。
 *
 * 以下为模块说明注释，不改变原有执行逻辑。
 */
/**
 * 机构报文排查 API：HTTP 路由（Controller）+ 执行调度（Service）。
 *
 * 建议 Java 同学阅读顺序：
 *   1. registerInstitutionIntegration() —— Fastify 路由，类似 @RestController
 *   2. InstitutionIntegration.create()/pump() —— 任务入队与并发调度
 *   3. InstitutionIntegration.runTask() —— 一个任务调用 OpenCode 的生命周期
 *   4. institution-task-store.ts —— SQLite 仓储，类似 Repository/DAO
 *
 * 本文件没有 B 平台身份认证或 IP 白名单：X-Workbench-User-Id 只是 B 自报的标识。
 * 网络准入必须通过企业内网/网关实现，不能把这个请求头当成登录凭证。
 *
 * 每个任务都创建独立 OpenCode Session，对外只返回 taskId、状态和最终结论，
 * 不暴露 Session ID、内部推理、Skill 工具轨迹或数据库访问细节。
 */
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthProblem,type LocalAuth} from './auth.ts';

import {type ExecutionRegistry} from './execution-registry.ts';
import type {SceneConfigStore} from './scene-config.ts';
import type {SceneAccessStore} from './scene-access.ts';
import type {chatConnection} from './modules/chat/connection.ts';
import {InstitutionTaskStore,TASK_DELIVERY_STAGE,validConcurrency} from './institution-task-store.ts';
import {encodeSafeFailure} from './institution-failure-diagnostics.ts';
import type {InstitutionConcurrency,TaskRow,TaskStatus} from './institution-task-store.ts';
import {
  DIAGNOSTIC_EVENT,
  DIAGNOSTIC_NATIVE_EVENTS,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
  NATIVE_EVENT_CAPABILITY,
  type NativeEventCapability,
  httpStatusForInstitutionCode,
  institutionDigest,
  institutionIntegrationConfig,
  transientInstitutionPollError,
  type InstitutionIntegrationConfig,
} from './institution/constants.ts';
import type {
  InstitutionExecutionState,
  NativeEventInput,
  PendingForm,
  PendingPermission,
} from './institution/execution-state.ts';
import type {SnapshotMessage} from './institution/result-evidence.ts';
import {readVerifiedChildMessages} from './institution/child-session-reader.ts';
import {textFromEventContent} from './institution/query-evidence.ts';
import {recoverInstitutionTasks} from './institution/recovery.ts';
import type {RecoverySummary} from './institution/recovery.ts';
import {ExecutionConfigResolver, type ResolvedExecutionConfig} from './institution/execution-config.ts';
import {runInstitutionTask} from './institution/task-runner.ts';
import {
  recheckUnconfirmedStops,
  registerUnconfirmedStop as addUnconfirmedStop,
  type UnconfirmedStopEntry,
} from './institution/unconfirmed-stop-monitor.ts';
import {
  RECOVERY_PHASE,
  STARTUP_MODE,
  checkInstitutionPrerequisites,
  configRecoveryHealthCheck,
  handleInstitutionStartupFailure,
  institutionStartupConfig,
  recordStartupHealth,
  recoveryHealthCheck,
} from './institution/startup.ts';
import type {
  ConfigRecoveryHealth,
  InstitutionStartupHealth,
  InstitutionStartupConfig,
  RecoveryPhase,
} from './institution/startup.ts';
import {institutionAccessConfig} from './institution/access-config.ts';
import type {InstitutionAccessConfig} from './institution/access-config.ts';
import {institutionPrompt, validId} from './institution/request-contract.ts';
import {
  createRestrictedInstitutionApp,
  registerInstitutionPublicRoutes,
} from './institution/public-routes.ts';
import {registerInstitutionAdminRoutes} from './institution/admin-routes.ts';

// 兼容旧代码的 import 路径，避免本轮阅读性重构影响现有测试或调用方。
export {InstitutionTaskStore,INSTITUTION_CONCURRENCY_OPTIONS} from './institution-task-store.ts';
export {institutionIntegrationConfig} from './institution/constants.ts';
export {institutionDayRange,institutionPrompt} from './institution/request-contract.ts';
export type {InstitutionConcurrency} from './institution-task-store.ts';
export type {InstitutionIntegrationConfig} from './institution/constants.ts';

const FALLBACK_POLL_MS = INSTITUTION_LIMITS.FALLBACK_POLL_MS;
const NO_EVENT_POLL_MS = INSTITUTION_LIMITS.NO_EVENT_POLL_MS;
const DIGEST = institutionDigest;

/** 兼容原有导出路径；实现已统一迁移至 institution/constants.ts。 */
export {transientInstitutionPollError} from './institution/constants.ts';

/** 构造函数依赖（TypeScript 的依赖注入方式）：统一从 createApp() 传入。 */
export type InstitutionIntegrationDeps = {
  workspace: string;
  sceneConfig: SceneConfigStore;
  sceneAccess: SceneAccessStore;
  auth: LocalAuth;
  execution: ExecutionRegistry;
  nativeConnection: ReturnType<typeof chatConnection>;
};

/** 将数据库实体转为 B API 的安全 DTO：刻意过滤 nativeSessionId、msgSn 和内部日志。 */
export const institutionTaskStatus = (row: TaskRow) => ({
  taskId: row.id,
  status: row.status,
  requestId: row.request_id,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
  result: row.status === 'SUCCEEDED' && row.result_text ? {summary: row.result_text} : null,
  errorCode: row.status === 'FAILED' || row.status === 'UNKNOWN' ? row.error_code : null,
});
const status = institutionTaskStatus;

/**
 * 任务执行服务（类比 Java 的 @Service + 有界线程池 ExecutorService）。
 *
 * 区别：Node.js 单线程事件循环通过 async/await 并发等待 I/O，
 * 不是每个任务分配一个 Java Thread。
 *
 * 核心不变量：
 * - active.size <= 当前最大并发数（缩容期间可暂时超限，直到运行任务自然结束）
 * - 一个任务 -> 一个 Promise -> 一个 OpenCode Session
 * - 只在 SQLite take() 成功后执行；任务结束才释放名额
 * - 只有确认可安全失败时记 FAILED；调用是否已送达不确定时记 UNKNOWN
 */
type NativeToolCallMetaMap = Map<string, {name?: string; input?: Record<string, unknown>}>;

export class InstitutionIntegration {
  /** 活跃任务的 Promise 集合，相当于 Java 线程池里正在执行的 Future。 */
  private readonly active=new Set<Promise<void>>();
  /** One shared native event subscription for all institution tasks (not one per task). */
  private eventStream?:Promise<void>;
  // R2：事件能力状态明确区分 UNSUPPORTED / CONNECTING / ONLINE / UNAVAILABLE。
  // 订阅已创建但首条事件未到达（CONNECTING）时禁止旧版成功推断，避免延迟失败事件被覆盖。
  private eventCapability: NativeEventCapability = NATIVE_EVENT_CAPABILITY.UNSUPPORTED;
  /** 以下四个运行时映射由事件订阅与 task-runner.ts 共享，仅本类与 runner 访问。 */
  readonly nativeTasks = new Map<string, string>();
  readonly nativeWakeups = new Map<string, () => void>();
  readonly recentNativeTerminal = new Map<string, number>();
  /** 每个原生 Session 对应一个本轮状态机，用于事件归属、去重与终态不可回退。 */
  readonly roundStates = new Map<string, InstitutionExecutionState>();
  /** R14-2：原生 session.tool.success 不带 name，按 Session+callId 缓存 input.started/called 的工具名与输入。 */
  private readonly nativeToolIndex = new Map<string, NativeToolCallMetaMap>();
  private closed=false;
  /** 启动恢复期间仍在对账的任务 ID：对账名额先于新任务计入 maxConcurrency。 */
  private readonly recoveryReserved = new Set<string>();
  /** 中断后无法确认原生停止的任务：保留并发占位，运行期低频复核并安全释放（R3）。 */
  readonly unconfirmedStops = new Map<string, UnconfirmedStopEntry>();
  private stopRecheckTimer?: ReturnType<typeof setInterval>;
  /** 当前有效执行配置与指纹；入队、领取与执行前实时刷新，避免运行时模型/Skill 切换失效。 */
  private currentConfig: ResolvedExecutionConfig | null = null;
  private readonly configResolver: ExecutionConfigResolver;
  /** 启动配置不可用（如 Skill/模型未就绪）时禁止领取新任务，等待人工修复后重启。 */
  private startupDegraded = false;
  /** R11：运行期配置读取瞬断的有界退避恢复调度；不阻塞队列，也不绕过指纹校验。 */
  private configRecoveryTimer?: ReturnType<typeof setTimeout>;
  private configProbing = false;
  private configRetryAttempt = 0;
  private configUnavailableCode: string | null = null;
  /** P0-7：仅跳过由 HTTP 创建入口刚刷新配置后触发的那一次调度刷新，避免双次远端读取。 */
  private skipNextPumpRefresh = false;
  /** R5：恢复阶段（扫描完成 / Session 对账中 / 全部完成），不得提前报告恢复完成。 */
  private recoveryPhase: RecoveryPhase = RECOVERY_PHASE.PENDING;
  private onRecoveryHealthChange?: () => void;
  /** AbortController ≈ Java 的取消信号：用于停止轮询等待，不直接撤销已执行的 SQL。 */
  readonly stop = new AbortController();
  private readonly cfg: InstitutionIntegrationConfig;
  /** 由 task-runner.ts 通过 TaskRunnerHost 读取，避免重复传递依赖。 */
  readonly deps: InstitutionIntegrationDeps;
  readonly tasks: InstitutionTaskStore;
  constructor(
    cfg: InstitutionIntegrationConfig,
    deps: InstitutionIntegrationDeps,
    tasks: InstitutionTaskStore,
  ) {
    this.cfg = cfg;
    this.deps = deps;
    this.tasks = tasks;
    if (!deps.execution.singleService()) {
      throw new Error('INSTITUTION_API_REQUIRES_SINGLE_SERVICE_RUNTIME');
    }
    this.configResolver = new ExecutionConfigResolver({
      clientId: cfg.clientId,
      workspace: deps.workspace,
      sceneConfig: deps.sceneConfig,
      sceneAccess: deps.sceneAccess,
      execution: deps.execution,
      note: (taskId, eventType, level, detail) => this.note(taskId, eventType, level, detail),
    });
  }

  /** P0-7：服务级诊断写入独立设置表，不再伪造 task_id='startup' 触发外键失败被静默吞掉。 */
  private noteStartup(eventType: string, level: 'INFO' | 'WARN' | 'ERROR', detail?: string): void {
    try {
      this.tasks.setStartupHealth(eventType, level, detail ?? '');
    } catch {
      // 启动诊断写入失败不得阻断服务运行。
    }
  }

  /** 实时解析当前有效执行配置（Skill/模型/Provider/目录/权限），并更新服务级当前配置。 */
  async refreshExecutionConfig(): Promise<ResolvedExecutionConfig> {
    const client = await this.deps.nativeConnection();
    const config = await this.configResolver.resolve(client, 'startup', {fresh: true});
    this.currentConfig = config;
    // 恢复成功时统一清理退避状态并唤醒调度，避免 HTTP 创建入口已恢复但退避计时器仍挡住 pump。
    if (this.configUnavailableCode !== null) {
      this.configUnavailableCode = null;
      this.configRetryAttempt = 0;
      if (this.configRecoveryTimer) {
        clearTimeout(this.configRecoveryTimer);
        this.configRecoveryTimer = undefined;
      }
      for (const taskId of this.tasks.queuedTaskIds(50)) {
        this.note(taskId, DIAGNOSTIC_EVENT.CONFIG_RECOVERY_RECOVERED, 'INFO',
          'EXECUTION_CONFIG_RECOVERED', 'config-recovery-recovered');
      }
      this.noteStartup(DIAGNOSTIC_EVENT.CONFIG_RECOVERY_RECOVERED, 'INFO', 'EXECUTION_CONFIG_RECOVERED');
      this.onRecoveryHealthChange?.();
    }
    return config;
  }

  /** R11：对外暴露运行期配置恢复状态，便于测试与管理员健康检查。 */
  getConfigRecoveryHealth(): ConfigRecoveryHealth {
    const available = this.configUnavailableCode === null;
    const delays = INSTITUTION_LIMITS.CONFIG_RECOVERY_BACKOFF_MS;
    const nextRetryMs = available ? 0 :
      delays[Math.min(Math.max(0, this.configRetryAttempt - 1), delays.length - 1)];
    return {
      available,
      errorCode: this.configUnavailableCode,
      attempt: this.configRetryAttempt,
      nextRetryMs,
    };
  }

  /**
   * R11：配置读取瞬断后启动有界退避恢复调度。
   * 排队任务均写入带去重键的明确诊断，持续不可用时给出处理策略，禁止无解释的 QUEUED。
   */
  private scheduleConfigRecovery(error: unknown): void {
    if (this.closed || this.startupDegraded) {
      return;
    }
    const code = error instanceof AuthProblem ? error.code :
      INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE;
    const attempt = ++this.configRetryAttempt;
    const delays = INSTITUTION_LIMITS.CONFIG_RECOVERY_BACKOFF_MS;
    const delayMs = delays[Math.min(attempt - 1, delays.length - 1)];
    const persistent = attempt > delays.length;
    this.configUnavailableCode = code;
    const eventType = persistent
      ? DIAGNOSTIC_EVENT.CONFIG_RECOVERY_PERSISTENT
      : DIAGNOSTIC_EVENT.CONFIG_RECOVERY_BACKOFF;
    const detail = JSON.stringify({
      code,
      attempt,
      nextRetryMs: delayMs,
      strategy: persistent ? 'BOUNDED_BACKOFF_CEILING' : 'BOUNDED_BACKOFF',
      action: 'CHECK_OPENCODE_AND_SKILL_MODEL_CONFIG;AUTO_RESUME_WHEN_AVAILABLE;NO_RESTART_REQUIRED',
    });
    const dedupeKey = 'config-recovery:' + code + ':' + attempt;
    for (const taskId of this.tasks.queuedTaskIds(50)) {
      this.note(taskId, eventType, persistent ? 'ERROR' : 'WARN', detail, dedupeKey);
    }
    this.noteStartup(eventType, persistent ? 'ERROR' : 'WARN', detail);
    this.onRecoveryHealthChange?.();
    if (this.configRecoveryTimer || this.configProbing) {
      return;
    }
    this.configRecoveryTimer = setTimeout(() => {
      // P0-7：探测期间保持 configProbing=true，禁止并发 pump() 绕过指纹领取任务。
      this.configRecoveryTimer = undefined;
      void this.probeConfigRecovery();
    }, delayMs);
    this.configRecoveryTimer.unref?.();
  }

  /** R11：退避到期后主动重读配置；成功即恢复调度，失败继续有界退避。 */
  private async probeConfigRecovery(): Promise<void> {
    if (this.closed || this.startupDegraded || this.configProbing) {
      return;
    }
    this.configProbing = true;
    try {
      await this.refreshExecutionConfig();
      this.configProbing = false;
      void this.pump();
    } catch (error) {
      this.configProbing = false;
      this.scheduleConfigRecovery(error);
    }
  }

  /** 执行前一致性校验：实际投递配置必须与任务入队指纹一致。 */
  async verifyExecutionConfig(
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    expectedFingerprint: string | null | undefined,
    taskId: string,
  ): Promise<ResolvedExecutionConfig> {
    return this.configResolver.verify(client, expectedFingerprint, taskId);
  }

  /**
   * 启动期分阶段恢复（API06/API07）：无首个 HTTP 请求也必须执行。
   * 先完成未投递任务排队与指纹计算，再启动原 Session 只读对账和正常调度。
   * 恢复失败时置 degraded，禁止领取新任务，由启动层按 isolated/strict 处理。
   */
  async recover(options: {awaitDispatched?: boolean} = {}): Promise<RecoverySummary> {
    if (this.closed) {
      throw new Error('SERVER_STOPPED');
    }
    try {
      this.currentConfig = await this.refreshExecutionConfig();
    } catch (error) {
      this.startupDegraded = true;
      this.noteStartup(DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'ERROR',
        error instanceof AuthProblem ? error.code : INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      throw error;
    }
    const summary = await recoverInstitutionTasks({
      tasks: this.tasks,
      execution: this.deps.execution,
      nativeConnection: this.deps.nativeConnection,
      note: (taskId, eventType, level, detail) => this.note(taskId, eventType, level, detail),
      stopSignal: this.stop.signal,
      workspace: this.deps.workspace,
      sceneDirectory: this.currentConfig?.binding.directory,
      fingerprint: this.currentConfig?.fingerprint ?? '',
      maxConcurrency: this.tasks.concurrency(),
      onDispatchStart: taskId => this.recoveryReserved.add(taskId),
      // R5：恢复对账释放名额后立即补位消费队列，无需等待新的 B 平台请求。
      onDispatchDone: taskId => {
        this.recoveryReserved.delete(taskId);
        this.pump();
      },
      onUnconfirmedStop: (taskId, sessionID, reason) =>
        this.registerUnconfirmedStop(taskId, sessionID, reason),
      awaitDispatched: options.awaitDispatched,
    });
    this.recoveryPhase = summary.phase;
    void summary.completion.then(() => {
      this.recoveryPhase = RECOVERY_PHASE.COMPLETE;
      this.onRecoveryHealthChange?.();
    });
    // 恢复阶段结束后才开放新任务调度；对账中的名额仍由 recoveryReserved 占位。
    void this.pump();
    return summary;
  }

  /** R5：对外提供实时恢复阶段，异步对账未完成时不得报告恢复完成。 */
  getRecoveryPhase(): RecoveryPhase {
    return this.recoveryPhase;
  }

  setRecoveryHealthListener(listener: () => void): void {
    this.onRecoveryHealthChange = listener;
  }

  /** 基于实时恢复阶段与配置恢复状态生成健康检查响应。 */
  startupHealth(base: InstitutionStartupHealth): InstitutionStartupHealth {
    const recoveryCompleted = this.recoveryPhase === RECOVERY_PHASE.COMPLETE;
    const configRecovery = this.getConfigRecoveryHealth();
    const checks = [
      ...base.checks.filter(check => check.name !== 'recovery' && check.name !== 'execution-config'),
      recoveryHealthCheck(this.recoveryPhase),
      ...(configRecovery.available ? [] : [configRecoveryHealthCheck(configRecovery)]),
    ];
    return {
      ...base,
      recoveryPhase: this.recoveryPhase,
      recoveryCompleted,
      configRecovery,
      ok: recoveryCompleted && configRecovery.available &&
        checks.every(check => check.status !== 'FAILED'),
      checks,
    };
  }
  /**
   * 读取业务用户标识并生成稳定摘要，用于同一用户的任务隔离和幂等。
   * 这里没有校验用户真实身份，因此不应该理解成 Spring Security 的认证。
   */
  ownerFor(req:FastifyRequest){
    // User IDs are asserted by the caller, NOT verified by C. Only use the API
    // behind network-level access control and a B backend enforcing identity.
    const subject=req.headers['x-workbench-user-id'];
    if (typeof subject !== 'string' || !validId(subject)) {
      throw new AuthProblem(400, 'INTEGRATION_USER_REQUIRED');
    }
    return DIGEST(JSON.stringify([this.cfg.clientId,subject]));
  }
  /**
   * API 创建任务：Repository.create() 先落库，再通知 pump() 消费。
   * 幂等重放不会重复创建 Session；调用方拿到 taskId 后即可异步轮询。
   * P0-7：允许直接传入本次已解析的 fingerprint，避免并发 pump 清空 currentConfig 后入库空指纹。
   */
  create(
    userHash: string,
    requestId: string,
    day: string,
    msgSn: string,
    gatewayServiceName: string,
    externalUserId: string,
    fingerprint?: string | null,
  ) {
    if (this.closed || this.startupDegraded) {
      throw new AuthProblem(503, 'INSTITUTION_MODULE_UNAVAILABLE');
    }
    // R4：入队即持久化当前有效配置指纹，保证从未领取即重启的 QUEUED 任务可安全恢复。
    const effectiveFingerprint = fingerprint !== undefined
      ? fingerprint
      : this.currentConfig?.fingerprint ?? null;
    const created = this.tasks.create(this.cfg.clientId, userHash, requestId, day, msgSn,
      gatewayServiceName, externalUserId, effectiveFingerprint);
    if (created.created) {
      void this.pump();
    }
    return {data: status(created.row), created: created.created};
  }

  /**
   * HTTP 入口（R12 / P0-7）：身份与参数校验通过后先做数据库幂等预检，再刷新有效配置。
   * 历史请求重试不依赖 OpenCode 可用性：相同 requestId 同参数返回原任务，异参返回 409；
   * 只有新任务才需要有效执行配置与指纹，create() 内的事务并发幂等校验保持不变。
   * 直接使用本次刷新返回的 fingerprint，且不以 await pump() 阻塞 HTTP 202 响应。
   */
  async createWithConfig(
    userHash: string,
    requestId: string,
    day: string,
    msgSn: string,
    gatewayServiceName: string,
    externalUserId: string,
  ) {
    if (this.closed || this.startupDegraded) {
      throw new AuthProblem(503, 'INSTITUTION_MODULE_UNAVAILABLE');
    }
    const existing = this.tasks.existingByRequest(
      this.cfg.clientId, userHash, requestId, day, msgSn, gatewayServiceName);
    if (existing) {
      return {data: status(existing), created: false};
    }
    let config: ResolvedExecutionConfig;
    try {
      config = await this.refreshExecutionConfig();
    } catch (error) {
      this.noteStartup(DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'WARN',
        error instanceof AuthProblem ? error.code : INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      throw new AuthProblem(503, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
    }
    // P0-7：本次已强制重读远端，仅让紧随其后的首次 pump 复用该结果；不以 await pump 阻塞响应。
    this.skipNextPumpRefresh = true;
    try {
      return this.create(userHash, requestId, day, msgSn, gatewayServiceName, externalUserId,
        config.fingerprint);
    } finally {
      // create() 内的 pump() 会同步消费标记；若因并发守卫未消费则在此复位，避免影响后续调度。
      this.skipNextPumpRefresh = false;
    }
  }

  /** B 平台按 taskId 查询本人任务（仅返回状态与最终结论）。 */
  get(userHash: string, id: string) {
    const row = this.tasks.get(this.cfg.clientId, userHash, id);
    if (!row) {
      throw new AuthProblem(404, 'INVESTIGATION_NOT_FOUND');
    }
    return status(row);
  }

  listAdmin(statusFilter: TaskStatus | undefined, query: string | undefined, offset: number,
    userHash?: string, limit = 50) {
    return this.tasks.listAdmin(statusFilter, query, offset, userHash, limit);
  }

  groupsAdmin(query: string | undefined, offset: number, limit = 50) {
    return this.tasks.groupsAdmin(query, offset, limit);
  }

  concurrencyStatus() {
    return {maxConcurrency: this.tasks.concurrency(), ...this.tasks.queueCounts()};
  }

  /** 管理员修改并发档位；升容立即补位，缩容不取消已运行任务。 */
  setConcurrency(n: InstitutionConcurrency) {
    this.tasks.setConcurrency(n);
    // Increase capacity immediately; reductions do not terminate running sessions.
    void this.pump();
    return this.concurrencyStatus();
  }

  detailAdmin(id: string) {
    return this.tasks.detailAdmin(id);
  }

  /** P1-3：接入概览反映实际生效的 OM02 认证与来源白名单，而非硬编码 NONE。 */
  usageAdmin(access?: InstitutionAccessConfig) {
    return {
      ...this.tasks.usageAdmin(),
      authMode: access?.authMode === 'service-token' ? 'SERVICE_TOKEN' : 'NONE',
      platformIdentityVerified: access?.authMode === 'service-token',
      platformAllowlistEnabled: Boolean(access?.allowedSources.length),
      currentPlatformLabel: this.cfg.clientId,
    };
  }

  eventsAdmin(id: string, offset: number, limit = 20) {
    return this.tasks.eventsAdmin(id, offset, limit);
  }
  /** 任务执行宿主接口：供 task-runner.ts 读取运行时状态，避免在 runner 中复制调度状态。 */
  isClosed(): boolean {
    return this.closed;
  }

  isEventStreamOnline(): boolean {
    return this.eventCapability === NATIVE_EVENT_CAPABILITY.ONLINE;
  }

  getEventCapability(): NativeEventCapability {
    return this.eventCapability;
  }

  /** Diagnostics are best effort, never block or re-run the native task. */
  note(taskId: string, eventType: string, level: 'INFO' | 'WARN' | 'ERROR' = 'INFO',
    detail?: string, nativeId?: string): void {
    try {
      this.tasks.appendEvent(taskId, eventType, level, detail, nativeId);
    } catch {
      // SQLite 诊断写入失败不得改变模型执行语义或已确定的任务终态。
    }
  }
  /**
   * Subscribe once to the OpenCode event feed and demultiplex by native session ID.
   * Events wake completion checks; a slower polling fallback covers stream gaps.
   * The feed never publishes raw prompts, private reasoning or tool contents.
   */
  enableNativeEvents(client:Awaited<ReturnType<ReturnType<typeof chatConnection>>>){
    if(!client.event||typeof client.event.subscribe!=='function'){
      this.eventCapability = NATIVE_EVENT_CAPABILITY.UNSUPPORTED;
      return false;
    }
    if(!this.eventStream){
      // R2：开始订阅并不等于订阅已在线；先进入 CONNECTING，等待首条事件或活动信号。
      this.eventCapability = NATIVE_EVENT_CAPABILITY.CONNECTING;
      const running=this.consumeNativeEvents(client);
      this.eventStream=running.finally(()=>{this.eventStream=undefined;});
    }
    return true;
  }
  private async consumeNativeEvents(client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>) {
    while (!this.closed) {
      this.eventCapability = NATIVE_EVENT_CAPABILITY.CONNECTING;
      try {
        for await (const event of client.event.subscribe({
          signal: this.stop.signal,
          onActivity: () => {
            this.eventCapability = NATIVE_EVENT_CAPABILITY.ONLINE;
          },
        })) {
          if (this.closed) {
            break;
          }
          this.eventCapability = NATIVE_EVENT_CAPABILITY.ONLINE;
          const data = event.data as unknown as Record<string, unknown>;
          // P0-3：对齐 OpenCode 原生协议，form.created 的会话标识位于 event.data.form.sessionID；
          // 兼容旧测试/旧版本在 data.sessionID 直接携带标识的载荷。
          const nativeForm = data.form as Record<string, unknown> | undefined;
          const sessionId = event.type === 'form.created' && typeof nativeForm?.sessionID === 'string'
            ? nativeForm.sessionID
            : typeof data.sessionID === 'string' ? data.sessionID : undefined;
          if (!sessionId) {
            continue;
          }
          let taskId = this.nativeTasks.get(sessionId);
          let stateOwnerSessionId = sessionId;
          let isChildToolEvent = false;
          if (!taskId && event.type.startsWith('session.tool.')) {
            // 子会话不在 nativeTasks（该表只登记根会话）。仅当某主会话本轮状态机
            // 已通过 parentID 链与时间窗核验该子会话时，才把其子会话工具事件归属到主任务。
            for (const [rootSessionID, roundState] of this.roundStates) {
              if (roundState.acceptsChildSession(sessionId)) {
                const ownerTaskId = this.nativeTasks.get(rootSessionID);
                if (ownerTaskId) {
                  taskId = ownerTaskId;
                  stateOwnerSessionId = rootSessionID;
                  isChildToolEvent = true;
                  break;
                }
              }
            }
          }
          if (!taskId) {
            continue;
          }
          // 先向本轮状态机记录原生事件，再写诊断和唤醒快照核验；
          // 乱序、重复或旧轮事件由状态机统一过滤，不得回退已确定终态。
          // R14-2：OpenCode 2.4.x 的 called/success/failed 只带 data.id 不带 name，
          // 工具名在 session.tool.input.started.data.name，输入在 called.data.input / input.started。
          const toolCallId = event.type.startsWith('session.tool.') &&
            typeof data.id === 'string' && data.id ? data.id : undefined;
          let callIndex = this.nativeToolIndex.get(sessionId);
          if (!callIndex) {
            callIndex = new Map();
            this.nativeToolIndex.set(sessionId, callIndex);
          }
          if ((event.type === 'session.tool.input.started' || event.type === 'session.tool.called') &&
            toolCallId) {
            const previous = callIndex.get(toolCallId) ?? {};
            const name = typeof data.name === 'string' ? data.name : previous.name;
            const input = data.input && typeof data.input === 'object' && !Array.isArray(data.input)
              ? data.input as Record<string, unknown> : previous.input;
            callIndex.set(toolCallId, {
              ...(name ? {name} : {}),
              ...(input ? {input} : {}),
            });
            if (callIndex.size > 500) {
              const oldest = callIndex.keys().next().value;
              if (oldest !== undefined) {
                callIndex.delete(oldest);
              }
            }
          }
          const indexed = toolCallId ? callIndex.get(toolCallId) : undefined;
          const toolName = event.type.startsWith('session.tool.')
            ? (typeof data.name === 'string' && /^[A-Za-z0-9_.:/-]{1,80}$/.test(data.name)
              ? data.name : indexed?.name)
            : undefined;
          const toolInput = data.input && typeof data.input === 'object'
            ? data.input : indexed?.input;
          const resultState = data.resultState && typeof data.resultState === 'object'
            ? data.resultState as Record<string, unknown> : undefined;
          const metadata = data.metadata && typeof data.metadata === 'object'
            ? data.metadata as Record<string, unknown> : undefined;
          const exitCodeRaw = resultState?.exitCode ?? resultState?.exit ??
            metadata?.exitCode ?? metadata?.exit;
          // toolInput / toolOutputText 只传给状态机在内存中判定脚本查询语义与成败，
          // 下方写入诊断的 detail 依然只包含固定 toolName 或脱敏后的失败摘要。
          const nativeEvent: NativeEventInput = {
            id: event.id,
            type: event.type,
            created: 'created' in event && typeof event.created === 'number' ? event.created : undefined,
            sessionID: sessionId,
            ...(toolName ? {toolName} : {}),
            ...(toolCallId ? {toolCallId} : {}),
            ...(toolInput !== undefined ? {toolInput} : {}),
            ...(typeof data.executed === 'boolean' ? {executed: data.executed} : {}),
            ...(typeof exitCodeRaw === 'number' ? {exitCode: exitCodeRaw} : {}),
            ...((metadata?.truncated === true || metadata?.outputTruncated === true ||
              data.truncated === true) ? {outputTruncated: true} : {}),
            ...(textFromEventContent(data.content) !== undefined
              ? {toolOutputText: textFromEventContent(data.content)} : {}),
            error: data.error,
          };
          if (toolCallId && (event.type === 'session.tool.success' ||
            event.type === 'session.tool.failed')) {
            callIndex.delete(toolCallId);
          }
          this.roundStates.get(stateOwnerSessionId)?.observeNativeEvent(nativeEvent);

          const kind = DIAGNOSTIC_NATIVE_EVENTS[event.type];
          if (!kind) {
            continue;
          }
          // 工具名是固定标识；绝不持久化参数、SQL、报文或模型输出。
          const detail = event.type === 'session.tool.failed' ||
            event.type === 'session.step.failed' || event.type === 'session.execution.failed'
            ? encodeSafeFailure(data.error, toolName, data.id, 'native-event')
            : toolName;
          this.note(taskId, kind.label, kind.level, detail ?? undefined, event.id);
          if (!isChildToolEvent &&
            (event.type === 'session.execution.succeeded' ||
              event.type === 'session.execution.failed' ||
              event.type === 'session.execution.interrupted')) {
            this.recentNativeTerminal.set(sessionId, Date.now());
            this.nativeToolIndex.delete(sessionId);
          }
          if (kind.wake) {
            // 子会话工具事件唤醒其归属的主会话快照轮询；主会话自身终态事件才写 recentNativeTerminal。
            this.nativeWakeups.get(stateOwnerSessionId)?.();
          }
        }
      } catch {
        // 订阅断线后仅重连本读取器，原有只读轮询继续兜底。
      } finally {
        // 订阅断线或异常结束：明确进入 UNAVAILABLE，恢复旧版只读快照兜底，
        // 同时进入重连流程，避免原生任务因事件流故障长期挂起。
        this.eventCapability = this.closed
          ? NATIVE_EVENT_CAPABILITY.UNSUPPORTED
          : NATIVE_EVENT_CAPABILITY.UNAVAILABLE;
      }
      if (this.closed) {
        break;
      }
      for (const taskId of new Set(this.nativeTasks.values())) {
        this.note(taskId, DIAGNOSTIC_EVENT.NATIVE_EVENT_STREAM_RECONNECT, 'WARN');
      }
      await delay(2000, undefined, {signal: this.stop.signal}).catch(() => {});
    }
  }

  async awaitNativeProgress(sessionId: string, usingEvents: boolean): Promise<void> {
    if (!usingEvents) {
      await delay(NO_EVENT_POLL_MS, undefined, {signal: this.stop.signal});
      return;
    }
    // R2：CONNECTING / UNAVAILABLE 也注册事件唤醒，使首条事件或整轮终态
    // 到达时立即进入快照核验，而不是等待固定长轮询。
    const controller = new AbortController();
    const wake = () => controller.abort();
    this.nativeWakeups.set(sessionId, wake);
    try {
      // 原生终态事件可能略早于最终消息落盘；仅在该窗口内提高复核频率。
      const terminal = this.recentNativeTerminal.get(sessionId);
      const online = this.eventCapability === NATIVE_EVENT_CAPABILITY.ONLINE;
      const recentTerminal = Boolean(terminal &&
        Date.now() - terminal < INSTITUTION_LIMITS.TERMINAL_EVENT_WINDOW_MS);
      const waitMs = online
        ? (recentTerminal ? INSTITUTION_LIMITS.TERMINAL_EVENT_POLL_MS : FALLBACK_POLL_MS)
        : NO_EVENT_POLL_MS;
      await delay(waitMs, undefined, {
        signal: AbortSignal.any([controller.signal, this.stop.signal]),
      });
    } catch (error) {
      if (!controller.signal.aborted && !this.stop.signal.aborted) {
        throw error;
      }
    } finally {
      if (this.nativeWakeups.get(sessionId) === wake) {
        this.nativeWakeups.delete(sessionId);
      }
    }
  }
  /**
   * 补足空闲执行名额：相当于线程池调度器。
   *
   * take() 是同步 SQLite 操作；每次只把一个 QUEUED 改成 RUNNING。
   * .catch() 给异常兜底，.finally() 回收名额并调度下一个任务。
   * 注意 JS 的 Promise 不等于“新建线程”：模型/DBHub 调用属于异步 I/O。
   */
  private pumping = false;

  private async pump(): Promise<void> {
    if (this.closed || this.startupDegraded || this.pumping) {
      return;
    }
    // P0-7：配置退避计时器或远端探测在途时，禁止并发 pump() 绕过指纹领取任务。
    if (this.configUnavailableCode !== null || this.configRecoveryTimer || this.configProbing) {
      return;
    }
    this.pumping = true;
    try {
      // R4/R11：生产态（已有当前配置）领取前实时刷新；瞬断时清空当前配置并启动有界退避恢复，
      // 绝不按旧指纹执行，也不静默停掉队列消费。
      // P0-7：仅当本次 pump 由 HTTP 创建入口刚刷新的配置触发时复用，避免双次远端请求；
      // 其余调度（任务结束补位、并发调整、恢复释放）仍实时重读配置。
      const reuseJustRefreshed = this.skipNextPumpRefresh;
      this.skipNextPumpRefresh = false;
      if (this.currentConfig && this.configUnavailableCode === null && !reuseJustRefreshed) {
        try {
          await this.refreshExecutionConfig();
        } catch (error) {
          this.currentConfig = null;
          this.scheduleConfigRecovery(error);
          return;
        }
      }
      if (this.closed || this.startupDegraded || this.configProbing) {
        return;
      }
      // 领取名额包含启动恢复对账与停止未确认的任务，确保原生占用不超额（R3/R5）。
      const capacity = this.tasks.concurrency();
      while (!this.closed && !this.startupDegraded && this.configUnavailableCode === null &&
        this.active.size + this.recoveryReserved.size + this.unconfirmedStops.size < capacity) {
        const task = this.tasks.take(this.currentConfig?.fingerprint);
        if (!task) {
          break;
        }
        // job 的 Promise 会一直跟踪此任务，直到数据库状态落为终态。
        let job: Promise<void>;
        job = this.runTask(task).catch(error => {
          if (!this.closed) {
            this.tasks.finish(task.id, 'UNKNOWN', null,
              error instanceof AuthProblem ? error.code : 'INSTITUTION_WORKER_UNEXPECTED');
          }
        }).finally(() => {
          this.active.delete(job);
          if (!this.closed) {
            void this.pump();
          }
        });
        this.active.add(job);
      }
    } catch (error) {
      // R11：非配置类调度异常也须留痕，禁止异常静默吞掉后长期保留无解释的 QUEUED。
      if (!this.closed) {
        const detail = error instanceof AuthProblem ? error.code : 'INSTITUTION_PUMP_UNEXPECTED';
        for (const taskId of this.tasks.queuedTaskIds(50)) {
          this.note(taskId, DIAGNOSTIC_EVENT.PUMP_RECOVERY_FAILED, 'ERROR', detail,
            'pump-recovery:' + detail);
        }
      }
    } finally {
      this.pumping = false;
    }
  }
  /**
   * R3：登记停止不可确认的任务并启动低频复核。
   * 服务运行期间持续复核，确认停止后复用原 Session 对账并安全释放并发占位。
   */
  registerUnconfirmedStop(taskId: string, sessionID: string, reason: string): void {
    if (this.closed || !sessionID) {
      return;
    }
    addUnconfirmedStop(this.unconfirmedStops, taskId, sessionID, reason);
    if (!this.stopRecheckTimer) {
      this.stopRecheckTimer = setInterval(() => {
        void this.recheckUnconfirmedStops();
      }, INSTITUTION_LIMITS.UNCONFIRMED_STOP_RECHECK_MS);
    }
  }

  /** 运行期低频复核入口；测试可直接调用以避免等待固定间隔。 */
  async recheckUnconfirmedStops(): Promise<string[]> {
    if (this.closed || !this.unconfirmedStops.size) {
      return [];
    }
    const released = await recheckUnconfirmedStops(this.unconfirmedStops, {
      tasks: this.tasks,
      execution: this.deps.execution,
      nativeConnection: this.deps.nativeConnection,
      note: (taskId, eventType, level, detail) => this.note(taskId, eventType, level, detail),
      stopSignal: this.stop.signal,
      workspace: this.deps.workspace,
      sceneDirectory: this.currentConfig?.binding.directory,
      fingerprint: this.currentConfig?.fingerprint,
      onUnconfirmedStop: (taskId, sessionID, reason) =>
        this.registerUnconfirmedStop(taskId, sessionID, reason),
      onRelease: () => this.pump(),
    });
    if (!this.unconfirmedStops.size && this.stopRecheckTimer) {
      clearInterval(this.stopRecheckTimer);
      this.stopRecheckTimer = undefined;
    }
    return released;
  }

  /**
   * 投递 Prompt 前读取当前 Session 的消息基线。
   * 新建 Session 没有历史消息；恢复原 Session 时可用它排除上一轮遗留回复。
   */
  async readMessageBaseline(
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    sessionID: string,
  ): Promise<Set<string>> {
    try {
      const page = await client.message.list({sessionID, order: 'desc', limit: 100});
      return new Set((page.data ?? []).map(message => message.id).filter(Boolean));
    } catch {
      // 基线读取失败不阻断任务，新建 Session 仍从空基线开始。
      return new Set<string>();
    }
  }

  /**
   * 读取本 Session 尚未解决的原生表单（AG05 表单阻断）。
   * - 旧版 OpenCode 明确不支持表单接口（404/405/501）时按兼容空列表处理；
   * - 其他读取失败不能当作“无表单”，通过 unavailable 标记阻止误判成功。
   * - 表单标题、字段与填写内容一律不落库，只记录阻断类别。
   */
  private async readNativeForms(
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    sessionID: string,
  ): Promise<{forms: PendingForm[]; unavailable: boolean}> {
    const formApi = client.session.form;
    if (!formApi || typeof formApi.list !== 'function') {
      return {forms: [], unavailable: false};
    }
    try {
      const native = await formApi.list({sessionID});
      return {
        forms: (Array.isArray(native) ? native : []).filter(form => form.sessionID === sessionID),
        unavailable: false,
      };
    } catch (error) {
      if (error instanceof AuthProblem &&
        ['OPENCODE_HTTP_404', 'OPENCODE_HTTP_405', 'OPENCODE_HTTP_501'].includes(error.code)) {
        return {forms: [], unavailable: false};
      }
      return {forms: [], unavailable: true};
    }
  }

  /**
   * 一次只读快照：并行读取活跃状态、收件箱、消息、权限、表单与已归属的子会话消息。
   * 子会话读取器内部自行容错，旧版 OpenCode 无 session.list 或无子会话时返回空列表。
   */
  async readStatusSnapshot(
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    sessionID: string,
    options?: {expectedDirectory?: string; submittedAt?: number},
  ): Promise<{
    active: Record<string, unknown>;
    inboxCount: number;
    messages: readonly SnapshotMessage[];
    permissions: readonly PendingPermission[];
    forms: readonly PendingForm[];
    formCheckUnavailable: boolean;
    childSessions: Awaited<ReturnType<typeof readVerifiedChildMessages>>;
    childRejections: string[];
  }> {
    // R14-7：子会话边界优先使用任务实际场景目录（prepared.binding.directory），
    // 仅在直接单元测试未传参时回退当前有效场景绑定目录，绝不优先退回工作台启动根目录。
    const expectedDirectory = options?.expectedDirectory?.trim() ||
      this.currentConfig?.binding.directory || this.deps.workspace;
    const childRejections: string[] = [];
    const [active, inbox, messages, permissionsPending, formResult, childSessions] =
      await Promise.all([
        client.session.active(),
        client.session.inbox.list({sessionID}),
        client.message.list({sessionID, order: 'desc', limit: 100}),
        client.permission.list({sessionID}),
        this.readNativeForms(client, sessionID),
        readVerifiedChildMessages(client, sessionID, {
          expectedDirectory,
          ...(options?.submittedAt !== undefined ? {submittedAt: options.submittedAt} : {}),
          onReject: reason => childRejections.push(reason),
        }),
      ]);
    return {
      active,
      inboxCount: inbox.length,
      messages: messages.data as unknown as readonly SnapshotMessage[],
      permissions: permissionsPending,
      forms: formResult.forms,
      formCheckUnavailable: formResult.unavailable,
      childSessions,
      childRejections,
    };
  }

  /** 仅把失败工具的固定标识与分类写入诊断；不采集工具参数、SQL 或输出。 */
  recordSnapshotToolFailures(
    taskId: string,
    messages: readonly SnapshotMessage[],
    observedFailures: Set<string>,
  ): void {
    for (const message of messages) {
      if (message.type !== 'assistant') {
        continue;
      }
      for (const part of message.content ?? []) {
        const data = part as unknown as Record<string, unknown>;
        const state = data.state as Record<string, unknown> | undefined;
        const toolCallId = typeof data.callID === 'string' ? data.callID :
          typeof data.id === 'string' ? data.id : undefined;
        if (data.type !== 'tool' || state?.status !== 'error' || !toolCallId ||
          observedFailures.has(toolCallId)) {
          continue;
        }
        observedFailures.add(toolCallId);
        const toolName = typeof data.name === 'string' ? data.name :
          typeof data.tool === 'string' ? data.tool : undefined;
        this.note(taskId, DIAGNOSTIC_EVENT.NATIVE_TOOL_FAILED, 'ERROR',
          encodeSafeFailure(state.error, toolName, toolCallId, 'session-snapshot'),
          'snapshot-tool:' + toolCallId);
      }
    }
  }

  /**
   * 单任务执行入口：将生命周期编排委托给 institution/task-runner.ts（R9）。
   * 本类只保留调度、事件订阅与运行时宿主状态，职责边界更清晰。
   */
  private async runTask(task: TaskRow): Promise<void> {
    await runInstitutionTask(this, task);
  }
  /**
   * 关闭 C：停止继续领取任务并向轮询发送取消信号。
   * API06：不把 QUEUED/RUNNING 统一改成 UNKNOWN，而是保留 delivery_stage 与 fingerprint，
   * 由下次启动按投递阶段恢复或只读对账，避免可证明未投递的任务被误判。
   */
  close() {
    this.closed = true;
    this.stop.abort();
    this.eventCapability = NATIVE_EVENT_CAPABILITY.UNSUPPORTED;
    this.nativeTasks.clear();
    this.roundStates.clear();
    this.nativeToolIndex.clear();
    this.nativeWakeups.clear();
    this.recentNativeTerminal.clear();
    this.recoveryReserved.clear();
    if (this.stopRecheckTimer) {
      clearInterval(this.stopRecheckTimer);
      this.stopRecheckTimer = undefined;
    }
    if (this.configRecoveryTimer) {
      clearTimeout(this.configRecoveryTimer);
      this.configRecoveryTimer = undefined;
    }
    this.configProbing = false;
    this.unconfirmedStops.clear();
    this.tasks.markStoppedDiagnostic();
    this.tasks.close();
  }
}

/**
 * 将机构 API 路由注册到 Fastify（类似 Spring 的 @RestController）。
 *
 * 注意这里有两组完全不同的路由：
 *  - B 平台：POST 创建 / GET 查单笔，不提供应用层密钥或 IP 白名单
 *  - C 本机管理员：只读统计、聚合、配置并发；由 institution/admin-routes.ts 注册
 */
export async function registerInstitutionIntegration(
  app: FastifyInstance,
  deps: InstitutionIntegrationDeps,
  cfg: InstitutionIntegrationConfig,
  startup: InstitutionStartupConfig = institutionStartupConfig(),
  options: {access?: InstitutionAccessConfig; accessEnv?: NodeJS.ProcessEnv} = {},
): Promise<void> {
  const access = options.access ?? institutionAccessConfig(options.accessEnv);
  let manager: InstitutionIntegration | undefined;
  let store: InstitutionTaskStore | undefined;
  const checks = checkInstitutionPrerequisites(cfg, deps);
  // 共享端口兼容模式下网页与 B API 尚未隔离，必须在健康检查中明确报告。
  if (!access.sharedPortIsolated) {
    checks.push({name: 'api-port-isolation', status: 'DEGRADED', detail: 'SHARED_PORT_NOT_ISOLATED'});
  } else {
    checks.push({name: 'api-port-isolation', status: 'READY', detail: access.portMode});
  }
  if (access.requireHttps) {
    checks.push({name: 'https-transport', status: 'READY', detail: 'TLS_PROXY_REQUIRED'});
  }
  let health: InstitutionStartupHealth;
  if (!startup.enabled) {
    // 纯页面实例不抢 SQLite 租约，也不执行机构任务恢复。
    health = {
      enabled: false,
      ok: true,
      mode: startup.mode,
      recoveryCompleted: false,
      recoveryPhase: RECOVERY_PHASE.PENDING,
      checks: [{name: 'institution-api', status: 'DEGRADED', detail: 'DISABLED_BY_CONFIG'}],
      errorCode: null,
      sharedPortIsolated: access.sharedPortIsolated,
    };
  } else {
    try {
      // API06/API07：启动期即取得唯一租约、完成迁移和分阶段恢复，
      // 然后才允许注册并开放新任务调度，不再等待首个 HTTP 请求。
      store = new InstitutionTaskStore(cfg.databasePath, deps.workspace, {autoReconcile: false});
      manager = new InstitutionIntegration(cfg, deps, store);
      await manager.recover();
      const apiEnabled = access.portMode !== 'disabled';
      health = {
        enabled: apiEnabled,
        ok: checks.every(check => check.status !== 'FAILED'),
        mode: startup.mode,
        recoveryCompleted: manager.getRecoveryPhase() === RECOVERY_PHASE.COMPLETE,
        recoveryPhase: manager.getRecoveryPhase(),
        checks,
        errorCode: null,
        sharedPortIsolated: access.sharedPortIsolated,
      };
      manager.setRecoveryHealthListener(() => {
        health = manager!.startupHealth(health);
        recordStartupHealth(store, health);
      });
    } catch (error) {
      // isolated（默认）仅隔离机构模块，普通工作台页面继续可用；strict 直接中断启动。
      health = handleInstitutionStartupFailure(error, startup, checks, access.sharedPortIsolated);
    }
  }
  health = manager ? manager.startupHealth(health) : health;
  recordStartupHealth(store, health);
  app.addHook('onClose', () => manager?.close());
  const requireManager = (): InstitutionIntegration => {
    if (!manager || (health.enabled === false && access.portMode === 'disabled')) {
      throw new AuthProblem(503, health.errorCode ?? 'INSTITUTION_MODULE_UNAVAILABLE');
    }
    return manager;
  };

  await registerInstitutionAdminRoutes(app, {
    deps,
    access,
    getManager: () => manager,
    requireManager,
    getStore: () => store,
    getHealth: () => health,
  });

  // -------- B 平台对外接口：兼容模式挂在共享端口，受限模式仅挂在独立端口 --------
  if (access.portMode === 'compatibility') {
    // 兼容模式同样执行访问准入钩子：默认无额外限制，启用服务令牌或显式 HTTPS 要求时生效。
    registerInstitutionPublicRoutes(app, requireManager, access);
  } else if (startup.enabled && access.portMode === 'restricted' && access.restrictedPort !== null) {
    // P1-3：禁用模式（HARNESS_INSTITUTION_API_ENABLED=0）的纯页面实例不得监听受限端口。
    // 与主实例共享 requireManager()：同一任务管理器、幂等域与 SQLite 租约。
    const restrictedApp = createRestrictedInstitutionApp(requireManager, access);
    app.addHook('onReady', async () => {
      try {
        await restrictedApp.listen({host: access.bindHost, port: access.restrictedPort!});
      } catch (error) {
        // 端口占用或绑定失败显式报错；隔离模式不自动退回共享端口暴露 B 路由。
        const code = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
          ? 'INSTITUTION_API_PORT_CONFLICT' : 'INSTITUTION_API_PORT_BIND_FAILED';
        if (startup.mode === STARTUP_MODE.STRICT) {
          throw new Error(code);
        }
        health = {
          ...health,
          ok: false,
          errorCode: code,
          checks: [
            ...health.checks.filter(check => check.name !== 'restricted-port'),
            {name: 'restricted-port', status: 'FAILED', detail: code},
          ],
        };
        recordStartupHealth(store, health);
      }
    });
    app.addHook('onClose', async () => {
      await restrictedApp.close();
    });
  }
}
