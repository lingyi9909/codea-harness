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
import {type Binding,type SceneConfigStore} from './scene-config.ts';
import {type SceneAccessStore,applyToolPolicy} from './scene-access.ts';
import type {chatConnection} from './modules/chat/connection.ts';
import {InstitutionTaskStore,TASK_DELIVERY_STAGE,validConcurrency} from './institution-task-store.ts';
import {encodeSafeFailure} from './institution-failure-diagnostics.ts';
import type {InstitutionConcurrency,TaskRow,TaskStatus} from './institution-task-store.ts';
import {
  DIAGNOSTIC_EVENT,
  DIAGNOSTIC_NATIVE_EVENTS,
  EXECUTION_VERDICT,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
  httpStatusForInstitutionCode,
  institutionDigest,
  institutionIntegrationConfig,
  transientInstitutionPollError,
  type InstitutionIntegrationConfig,
} from './institution/constants.ts';
import {
  InstitutionExecutionState,
  type NativeEventInput,
  type PendingForm,
  type PendingPermission,
  type RoundBaseline,
  type SnapshotFacts,
} from './institution/execution-state.ts';
import type {SnapshotMessage} from './institution/result-evidence.ts';
import {effectiveSceneBinding, resolveSceneSkill} from './institution/skill-discovery.ts';
import {selectInstitutionModel} from './institution/model-selection.ts';
import {computeRecoveryFingerprint, recoverInstitutionTasks} from './institution/recovery.ts';
import type {RecoverySummary} from './institution/recovery.ts';
import {
  checkInstitutionPrerequisites,
  handleInstitutionStartupFailure,
  institutionStartupConfig,
  recordStartupHealth,
} from './institution/startup.ts';
import type {InstitutionStartupHealth,InstitutionStartupConfig} from './institution/startup.ts';

// 兼容旧代码的 import 路径，避免本轮阅读性重构影响现有测试或调用方。
export {InstitutionTaskStore,INSTITUTION_CONCURRENCY_OPTIONS} from './institution-task-store.ts';
export {institutionIntegrationConfig} from './institution/constants.ts';
export type {InstitutionConcurrency} from './institution-task-store.ts';
export type {InstitutionIntegrationConfig} from './institution/constants.ts';

const API_ROOT = '/api/v1/integrations/institution/investigations';
const ADMIN_ROOT = '/api/v1/institution-tasks';
const TIMEOUT_MS = INSTITUTION_LIMITS.EXECUTION_TIMEOUT_MS;
const MAX_CONSECUTIVE_POLL_ERRORS = INSTITUTION_LIMITS.MAX_CONSECUTIVE_POLL_ERRORS;
const FALLBACK_POLL_MS = INSTITUTION_LIMITS.FALLBACK_POLL_MS;
const NO_EVENT_POLL_MS = INSTITUTION_LIMITS.NO_EVENT_POLL_MS;
const SKILL_LOOKUP_RETRY_MS = INSTITUTION_LIMITS.SKILL_LOOKUP_RETRY_MS;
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

const validId = (id: string): boolean => /^[A-Za-z0-9_.:-]{1,128}$/.test(id);
const taskIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADMIN_STATUSES: readonly TaskStatus[] = ['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'];

/** 将数据库实体转为 B API 的安全 DTO：刻意过滤 nativeSessionId、msgSn 和内部日志。 */
const status = (row: TaskRow) => ({
  taskId: row.id,
  status: row.status,
  requestId: row.request_id,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
  result: row.status === 'SUCCEEDED' && row.result_text ? {summary: row.result_text} : null,
  errorCode: row.status === 'FAILED' || row.status === 'UNKNOWN' ? row.error_code : null,
});

/**
 * 把业务日期转成上海时区的 [当天 00:00:00, 次日 00:00:00)。
 * 类比 Java 的 LocalDate -> ZonedDateTime -> Instant。
 * 右开区间避免跨天边界的精度和重复查询问题。
 */
export function institutionDayRange(day:string){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw new AuthProblem(400,'INVALID_INSTITUTION_DATE');
  const from=Date.parse(day+'T00:00:00+08:00');
  if(!Number.isFinite(from)||new Date(from+8*3600000).toISOString().slice(0,10)!==day)
    throw new AuthProblem(400,'INVALID_INSTITUTION_DATE');
  return {from,to:from+86400000};
}
/**
 * 生成发给 OpenCode 的完整任务说明（不是返回给 B 的结果）。
 * 为什么包含 JSON 和毫秒时间戳：防止模型猜测日期范围，保留 msgSn 前导零。
 */
export function institutionPrompt(day:string,msgSn:string,gatewayServiceName:string|null){
  if(!gatewayServiceName)throw new AuthProblem(400,'INSTITUTION_GATEWAY_SERVICE_REQUIRED');
  const {from,to}=institutionDayRange(day);
  return [
    '机构报文排查：使用本场景绑定的 Skill，按以下条件查询并分析报文。',
    '这是一项完整的排查任务：连续定位业务、调用工具核验、分析证据并输出最终结论。',
    '不要停在某个中间阶段并要求继续。严禁编造工具查询证据。',
    '仅输出给业务人员的最终结论：事实、异常原因、证据及限制；不输出内部思考。',
    '不能继续执行、缺少必要输入或权限不足时，明确说明阻断原因，不要假装完成。',
    '业务时区：Asia/Shanghai (UTC+08:00)',
    '查询日期：'+day,
    '开始时间：'+day+' 00:00:00',
    '结束时间：'+day+' 23:59:59',
    '网管服务名：'+gatewayServiceName,
    '查询条件 JSON（含 from 不含 to，毫秒时间戳；msgSn 必须作为原始字符串处理）：',
    JSON.stringify({day,from,to,msgSn,gatewayServiceName}),
  ].join('\n');
}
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
export class InstitutionIntegration {
  /** 活跃任务的 Promise 集合，相当于 Java 线程池里正在执行的 Future。 */
  private readonly active=new Set<Promise<void>>();
  /** One shared native event subscription for all institution tasks (not one per task). */
  private eventStream?:Promise<void>;
  // Event capability alone is not a healthy subscription. An offline stream
  // must retain the original fast read-only polling until it connects.
  private eventStreamOnline=false;
  private readonly nativeTasks = new Map<string, string>();
  private readonly nativeWakeups = new Map<string, () => void>();
  private readonly recentNativeTerminal = new Map<string, number>();
  /** 每个原生 Session 对应一个本轮状态机，用于事件归属、去重与终态不可回退。 */
  private readonly roundStates = new Map<string, InstitutionExecutionState>();
  private closed=false;
  /** 启动恢复期间仍在对账的任务 ID：对账名额先于新任务计入 maxConcurrency。 */
  private readonly recoveryReserved = new Set<string>();
  /** 首次启动时计算的配置指纹，写入 take() 供下次启动校验是否发生配置漂移。 */
  private recoveryFingerprint: string | null = null;
  /** 启动配置不可用（如 Skill/模型未就绪）时禁止领取新任务，等待人工修复后重启。 */
  private startupDegraded = false;
  /** AbortController ≈ Java 的取消信号：用于停止轮询等待，不直接撤销已执行的 SQL。 */
  private readonly stop=new AbortController();
  private readonly cfg:InstitutionIntegrationConfig;
  private readonly deps:InstitutionIntegrationDeps;
  private readonly tasks:InstitutionTaskStore;
  constructor(cfg:InstitutionIntegrationConfig,deps:InstitutionIntegrationDeps,tasks:InstitutionTaskStore){
    this.cfg=cfg;this.deps=deps;this.tasks=tasks;
    if(!deps.execution.singleService())throw new Error('INSTITUTION_API_REQUIRES_SINGLE_SERVICE_RUNTIME');
  }

  /**
   * 选择本服务使用的模型（与启动恢复指纹计算共用同一选择逻辑）。
   * 模型由工作台配置与原生目录决定，不接受 B 平台请求参数。
   */
  private async selectModel(
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    binding: Binding,
  ) {
    const models = await client.model.list({location: {directory: binding.directory}});
    return selectInstitutionModel(models.data, process.env.HARNESS_INSTITUTION_API_MODEL_ID?.trim());
  }

  /**
   * 计算当前启动配置指纹与恢复所需上下文。
   * 要素包括平台标识、工作目录、绑定目录/执行器、模型、工具权限与 Shell 放行开关；
   * 任一变化都不得把未投递任务按旧上下文恢复排队。
   */
  private async computeCurrentRecoveryFingerprint(): Promise<string> {
    const effective = effectiveSceneBinding(this.deps.sceneConfig, 'institution-message');
    const binding = effective.binding;
    if (binding.executor.type !== 'skill') {
      throw new AuthProblem(409, INSTITUTION_ERROR_CODE.SKILL_NOT_CONFIGURED);
    }
    const client = await this.deps.nativeConnection();
    const model = await this.selectModel(client, binding);
    const permissions = applyToolPolicy(
      this.deps.execution.permissions(),
      this.deps.sceneAccess.policy('institution-message'),
    );
    return computeRecoveryFingerprint({
      clientId: this.cfg.clientId,
      workspace: this.deps.workspace,
      bindingDirectory: binding.directory,
      executorType: binding.executor.type,
      executorName: binding.executor.name,
      modelId: model.id,
      permissions,
      allowInstitutionShell: this.deps.execution.institutionShellEnabled(),
    });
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
      this.recoveryFingerprint = await this.computeCurrentRecoveryFingerprint();
    } catch (error) {
      this.startupDegraded = true;
      this.note('startup', DIAGNOSTIC_EVENT.RECOVERY_ABORTED, 'ERROR',
        error instanceof AuthProblem ? error.code : INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      throw error;
    }
    const summary = await recoverInstitutionTasks({
      tasks: this.tasks,
      execution: this.deps.execution,
      nativeConnection: this.deps.nativeConnection,
      note: (taskId, eventType, level, detail) => this.note(taskId, eventType, level, detail),
      stopSignal: this.stop.signal,
      fingerprint: this.recoveryFingerprint,
      maxConcurrency: this.tasks.concurrency(),
      onDispatchStart: taskId => this.recoveryReserved.add(taskId),
      onDispatchDone: taskId => this.recoveryReserved.delete(taskId),
      awaitDispatched: options.awaitDispatched,
    });
    // 恢复阶段结束后才开放新任务调度；对账中的名额仍由 recoveryReserved 占位。
    this.pump();
    return summary;
  }
  /**
   * 读取业务用户标识并生成稳定摘要，用于同一用户的任务隔离和幂等。
   * 这里没有校验用户真实身份，因此不应该理解成 Spring Security 的认证。
   */
  ownerFor(req:FastifyRequest){
    // User IDs are asserted by the caller, NOT verified by C. Only use the API
    // behind network-level access control and a B backend enforcing identity.
    const subject=req.headers['x-workbench-user-id'];
    if(typeof subject!=='string'||!validId(subject))throw new AuthProblem(400,'INTEGRATION_USER_REQUIRED');
    return DIGEST(JSON.stringify([this.cfg.clientId,subject]));
  }
  /**
   * API 创建任务：Repository.create() 先落库，再通知 pump() 消费。
   * 幂等重放不会重复创建 Session；调用方拿到 taskId 后即可异步轮询。
   */
  create(userHash:string,requestId:string,day:string,msgSn:string,gatewayServiceName:string,externalUserId:string){
    if(this.closed||this.startupDegraded)throw new AuthProblem(503,'INSTITUTION_MODULE_UNAVAILABLE');
    const created=this.tasks.create(this.cfg.clientId,userHash,requestId,day,msgSn,gatewayServiceName,externalUserId);
    if(created.created)this.pump();
    return {data:status(created.row),created:created.created};
  }
  /** B 平台按 taskId 查询本人任务（仅返回状态与最终结论）。 */
  get(userHash:string,id:string){
    const row=this.tasks.get(this.cfg.clientId,userHash,id);
    if(!row)throw new AuthProblem(404,'INVESTIGATION_NOT_FOUND');
    return status(row);
  }
  listAdmin(statusFilter:TaskStatus|undefined,query:string|undefined,offset:number,userHash?:string,limit=50){
    return this.tasks.listAdmin(statusFilter,query,offset,userHash,limit);
  }
  groupsAdmin(query:string|undefined,offset:number,limit=50){return this.tasks.groupsAdmin(query,offset,limit);}
  concurrencyStatus(){return {maxConcurrency:this.tasks.concurrency(),...this.tasks.queueCounts()};}
  /** 管理员修改并发档位；升容立即补位，缩容不取消已运行任务。 */
  setConcurrency(n:InstitutionConcurrency){
    this.tasks.setConcurrency(n);
    // Increase capacity immediately; reductions do not terminate running sessions.
    this.pump();
    return this.concurrencyStatus();
  }
  detailAdmin(id:string){return this.tasks.detailAdmin(id);}
  usageAdmin(){return {...this.tasks.usageAdmin(),currentPlatformLabel:this.cfg.clientId};}
  eventsAdmin(id:string,offset:number,limit=20){return this.tasks.eventsAdmin(id,offset,limit);}
  /** Diagnostics are best effort, never block or re-run the native task. */
  private note(taskId:string,eventType:string,level:'INFO'|'WARN'|'ERROR'='INFO',detail?:string,nativeId?:string){
    try{this.tasks.appendEvent(taskId,eventType,level,detail,nativeId);}
    catch{/* SQLite diagnostic logging must not change model execution semantics. */}
  }
  /**
   * Subscribe once to the OpenCode event feed and demultiplex by native session ID.
   * Events wake completion checks; a slower polling fallback covers stream gaps.
   * The feed never publishes raw prompts, private reasoning or tool contents.
   */
  private enableNativeEvents(client:Awaited<ReturnType<ReturnType<typeof chatConnection>>>){
    if(!client.event||typeof client.event.subscribe!=='function')return false;
    if(!this.eventStream){
      const running=this.consumeNativeEvents(client);
      this.eventStream=running.finally(()=>{this.eventStream=undefined;});
    }
    return true;
  }
  private async consumeNativeEvents(client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>) {
    while (!this.closed) {
      try {
        for await (const event of client.event.subscribe({
          signal: this.stop.signal,
          onActivity: () => {
            this.eventStreamOnline = true;
          },
        })) {
          if (this.closed) {
            break;
          }
          this.eventStreamOnline = true;
          const data = event.data as unknown as Record<string, unknown>;
          const sessionId = typeof data.sessionID === 'string' ? data.sessionID : undefined;
          if (!sessionId) {
            continue;
          }
          const taskId = this.nativeTasks.get(sessionId);
          if (!taskId) {
            continue;
          }
          // 先向本轮状态机记录原生事件，再写诊断和唤醒快照核验；
          // 乱序、重复或旧轮事件由状态机统一过滤，不得回退已确定终态。
          const toolName = event.type.startsWith('session.tool.') && typeof data.name === 'string' &&
            /^[A-Za-z0-9_.:/-]{1,80}$/.test(data.name) ? data.name : undefined;
          const nativeEvent: NativeEventInput = {
            id: event.id,
            type: event.type,
            created: 'created' in event && typeof event.created === 'number' ? event.created : undefined,
            sessionID: sessionId,
            toolName,
            error: data.error,
          };
          this.roundStates.get(sessionId)?.observeNativeEvent(nativeEvent);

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
          if (event.type === 'session.execution.succeeded' ||
            event.type === 'session.execution.failed' ||
            event.type === 'session.execution.interrupted') {
            this.recentNativeTerminal.set(sessionId, Date.now());
          }
          if (kind.wake) {
            this.nativeWakeups.get(sessionId)?.();
          }
        }
      } catch {
        // 订阅断线后仅重连本读取器，原有只读轮询继续兜底。
      } finally {
        this.eventStreamOnline = false;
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

  private async awaitNativeProgress(sessionId:string,usingEvents:boolean){
    if(!usingEvents||!this.eventStreamOnline){
      await delay(NO_EVENT_POLL_MS,undefined,{signal:this.stop.signal});return;
    }
    const controller=new AbortController();
    const wake=()=>controller.abort();
    this.nativeWakeups.set(sessionId,wake);
    try{
      // A terminal native event can precede the final persisted message by a
      // fraction of a second; briefly retry more frequently only in that window.
      const terminal=this.recentNativeTerminal.get(sessionId);
      const waitMs=terminal&&Date.now()-terminal<5000?1200:FALLBACK_POLL_MS;
      await delay(waitMs,undefined,{
        signal:AbortSignal.any([controller.signal,this.stop.signal]),
      });
    }catch(error){
      if(!controller.signal.aborted&&!this.stop.signal.aborted)throw error;
    }finally{
      if(this.nativeWakeups.get(sessionId)===wake)this.nativeWakeups.delete(sessionId);
    }
  }
  /**
   * 补足空闲执行名额：相当于线程池调度器。
   *
   * take() 是同步 SQLite 操作；每次只把一个 QUEUED 改成 RUNNING。
   * .catch() 给异常兜底，.finally() 回收名额并调度下一个任务。
   * 注意 JS 的 Promise 不等于“新建线程”：模型/DBHub 调用属于异步 I/O。
   */
  private pump(){
    if(this.closed||this.startupDegraded)return;
    // 领取名额包含启动恢复对账中的任务，确保对账优先于新任务执行。
    const capacity=this.tasks.concurrency();
    while(!this.closed&&!this.startupDegraded&&
      this.active.size+this.recoveryReserved.size<capacity){
      const task=this.tasks.take(this.recoveryFingerprint??undefined);
      if(!task)break;
      // job 的 Promise 会一直跟踪此任务，直到数据库状态落为终态。
      let job:Promise<void>;
      job=this.runTask(task).catch(error=>{
        if(!this.closed)this.tasks.finish(task.id,'UNKNOWN',null,
          error instanceof AuthProblem?error.code:'INSTITUTION_WORKER_UNEXPECTED');
      }).finally(()=>{
        this.active.delete(job);
        if(!this.closed)this.pump();
      });
      this.active.add(job);
    }
  }
  /** 统一 Skill 发现：复用公共解析器，保留 B 平台原有错误码与诊断事件。 */
  private async resolveSkill(
    taskId: string,
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    binding: Binding,
    source: string,
  ) {
    const resolved = await resolveSceneSkill(client, binding.directory, binding.executor.name, {
      profile: 'institution',
      source: source === 'inherited-from-message' ? 'inherited-from-message' : 'configured',
      signal: this.stop.signal,
      note: (eventType, level, detail) => this.note(taskId, eventType, level, detail),
    });
    return {id: resolved.id};
  }
  /**
   * 投递 Prompt 前读取当前 Session 的消息基线。
   * 新建 Session 没有历史消息；恢复原 Session 时可用它排除上一轮遗留回复。
   */
  private async readMessageBaseline(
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

  /** 一次只读快照：并行读取活跃状态、收件箱、消息、权限与表单。 */
  private async readStatusSnapshot(
    client: Awaited<ReturnType<ReturnType<typeof chatConnection>>>,
    sessionID: string,
  ): Promise<{
    active: Record<string, unknown>;
    inboxCount: number;
    messages: readonly SnapshotMessage[];
    permissions: readonly PendingPermission[];
    forms: readonly PendingForm[];
    formCheckUnavailable: boolean;
  }> {
    const [active, inbox, messages, permissionsPending, formResult] = await Promise.all([
      client.session.active(),
      client.session.inbox.list({sessionID}),
      client.message.list({sessionID, order: 'desc', limit: 100}),
      client.permission.list({sessionID}),
      this.readNativeForms(client, sessionID),
    ]);
    return {
      active,
      inboxCount: inbox.length,
      messages: messages.data as unknown as readonly SnapshotMessage[],
      permissions: permissionsPending,
      forms: formResult.forms,
      formCheckUnavailable: formResult.unavailable,
    };
  }

  /** 仅把失败工具的固定标识与分类写入诊断；不采集工具参数、SQL 或输出。 */
  private recordSnapshotToolFailures(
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
        const toolName = typeof data.tool === 'string' ? data.tool : undefined;
        this.note(taskId, DIAGNOSTIC_EVENT.NATIVE_TOOL_FAILED, 'ERROR',
          encodeSafeFailure(state.error, toolName, toolCallId, 'session-snapshot'),
          'snapshot-tool:' + toolCallId);
      }
    }
  }

  /**
   * 单任务全生命周期：选 Skill/模型 -> 创建 Session -> 投递 Prompt ->
   * 等待模型执行 -> 依据统一状态机核验终态与业务证据 -> SQLite 落库。
   *
   * Java 对照：像 CompletableFuture 中执行远程 RPC，await 只暂停当前
   * async 函数，不阻塞事件循环，其余任务仍能继续访问 OpenCode。
   */
  private async runTask(task: TaskRow): Promise<void> {
    if (this.closed) {
      return;
    }

    // accepted=true 代表请求可能已被原生服务受理：
    // 哪怕后续网络抖动，也不能确定它完全没执行。
    let accepted = false;
    let definiteFailure = false;
    let nativeId: string | undefined;
    let usingEvents = false;
    const hadExistingSession = Boolean(task.session_id);
    const observedFailures = new Set<string>();
    this.note(task.id, 'NATIVE_CONNECTING');

    try {
      const result = await this.deps.execution.run(task.id, async () => {
        // execution.run 设置每个任务自己的执行上下文（类似 Java ThreadLocal）。
        const client = await this.deps.nativeConnection();
        this.note(task.id, 'NATIVE_CONNECTED');

        // 1. 从工作台配置确定 Skill/工作目录，拒绝使用调用者自定义的执行目标。
        // 与页面预检共用 effectiveSceneBinding()，保证 builtin/chat 继承规则一致。
        const effective = effectiveSceneBinding(this.deps.sceneConfig, 'institution-message');
        const binding = effective.binding;
        if (binding.executor.type !== 'skill') {
          throw new AuthProblem(409, INSTITUTION_ERROR_CODE.SKILL_NOT_CONFIGURED);
        }
        this.note(task.id, DIAGNOSTIC_EVENT.SKILL_BINDING_RESOLVED, 'INFO',
          JSON.stringify({skill: binding.executor.name, source: effective.source}));
        const skill = await this.resolveSkill(task.id, client, binding, effective.source);
        this.note(task.id, 'SKILL_READY');

        // 2. 在可用模型中选择 Kimi（与启动恢复指纹使用同一公共选择器）。
        const model = await this.selectModel(client, binding);
        this.note(task.id, 'MODEL_READY');

        // 3. 权限规则在 C 侧决定。每个任务都有独立的 OpenCode Session。
        const permissions = applyToolPolicy(
          this.deps.execution.permissions(),
          this.deps.sceneAccess.policy('institution-message'),
        );
        const session = await client.session.create({
          location: {directory: binding.directory},
          title: '机构报文排查 API',
          model: {providerID: model.providerID, id: model.id},
          metadata: {
            harnessScenario: 'institution-message-inspection',
            harnessOwner: task.id,
            harnessIntegration: 'platform-b',
          },
          ...(permissions ? {permissions} : {}),
        });

        // 校验原生服务没有悄悄修改 Session 的目录或权限。
        if (!session?.id || session.location?.directory !== binding.directory ||
          (permissions && JSON.stringify(session.permissions) !== JSON.stringify(permissions))) {
          if (session?.id) {
            await client.session.remove({sessionID: session.id}).catch(() => {});
          }
          throw new AuthProblem(409, INSTITUTION_ERROR_CODE.SESSION_MISMATCH);
        }
        if (this.closed) {
          await client.session.remove({sessionID: session.id}).catch(() => {});
          throw new Error('SERVER_STOPPED');
        }
        this.tasks.session(task.id, session.id);
        nativeId = session.id;
        this.nativeTasks.set(session.id, task.id);
        try {
          usingEvents = this.enableNativeEvents(client);
        } catch {
          usingEvents = false; // 诊断能力不得拒绝一个已成功创建的原生 Session。
        }
        this.note(task.id, 'NATIVE_SESSION_CREATED');

        // 4. 捕获本轮消息基线并初始化统一执行状态机；先标记「可能已受理」再投递 Prompt。
        // 新建 Session 不可能存在上一轮消息；仅恢复已有原 Session 时才读取投递前基线，
        // 避免把原生服务预先返回的占位消息误当成“上一轮消息”而漏判本轮结果。
        const baselineMessageIds = hadExistingSession
          ? await this.readMessageBaseline(client, session.id)
          : new Set<string>();
        const state = new InstitutionExecutionState();
        const baseline: RoundBaseline = {
          sessionID: session.id,
          submittedAt: Date.now(),
          baselineMessageIds,
          baselineEventIds: new Set(this.recentNativeTerminal.keys()),
        };
        state.beginRound(baseline);
        this.roundStates.set(session.id, state);

        accepted = true;
        try {
          await client.session.prompt({
            sessionID: session.id,
            text: institutionPrompt(task.day, task.msg_sn, task.gateway_service_name),
            skills: [skill],
            delivery: 'queue',
          });
        } catch (error) {
          // 原生 HTTP 4xx 是确定拒绝，不同于传输超时（Prompt 可能已送达）。
          if (error instanceof AuthProblem &&
            /^OPENCODE_HTTP_(?:400|401|403|404|409|422)$/.test(error.code)) {
            definiteFailure = true;
          }
          throw error;
        }
        this.note(task.id, DIAGNOSTIC_EVENT.PROMPT_ACCEPTED);

        // 5. 轮询只读快照 + 原生事件唤醒；由状态机按终态优先级给出判定。
        const end = Date.now() + TIMEOUT_MS;
        let consecutivePollErrors = 0;
        let evidenceRechecks = 0;
        while (!this.closed && Date.now() < end) {
          let snapshot: Awaited<ReturnType<InstitutionIntegration['readStatusSnapshot']>>;
          try {
            snapshot = await this.readStatusSnapshot(client, session.id);
            if (consecutivePollErrors > 0) {
              this.note(task.id, DIAGNOSTIC_EVENT.STATUS_READ_RECOVERED);
            }
            consecutivePollErrors = 0;
          } catch (error) {
            // 只读查询失败不代表正在运行的模型会话失败，不能重发 Prompt。
            if (!transientInstitutionPollError(error)) {
              throw error;
            }
            consecutivePollErrors++;
            this.note(task.id, DIAGNOSTIC_EVENT.STATUS_READ_RETRY, 'WARN', String(consecutivePollErrors));
            if (consecutivePollErrors > MAX_CONSECUTIVE_POLL_ERRORS || Date.now() >= end) {
              throw new AuthProblem(503, INSTITUTION_ERROR_CODE.POLL_UNAVAILABLE);
            }
            await delay(Math.min(consecutivePollErrors, 3) * 1200, undefined, {signal: this.stop.signal});
            continue;
          }

          if (!usingEvents || !this.eventStreamOnline) {
            this.recordSnapshotToolFailures(task.id, snapshot.messages, observedFailures);
          }
          if (snapshot.formCheckUnavailable) {
            this.note(task.id, DIAGNOSTIC_EVENT.FORM_CHECK_UNAVAILABLE, 'WARN');
          }

          const facts: SnapshotFacts = {
            messages: snapshot.messages,
            active: Boolean(snapshot.active[session.id]),
            inboxCount: snapshot.inboxCount,
            permissions: snapshot.permissions,
            forms: snapshot.forms,
          };
          const assessment = state.observeSnapshot(facts);

          if (assessment.verdict === EXECUTION_VERDICT.FAILED && assessment.errorCode) {
            if (assessment.interruptRequired) {
              await client.session.interrupt({sessionID: session.id}).catch(() => {});
            }
            definiteFailure = true;
            const diagnosticType = assessment.errorCode === INSTITUTION_ERROR_CODE.FORM_REQUIRED
              ? DIAGNOSTIC_EVENT.FORM_REQUIRED
              : assessment.errorCode === INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED
                ? DIAGNOSTIC_EVENT.PERMISSION_REQUIRED
                : DIAGNOSTIC_EVENT.TASK_EXECUTION_ERROR;
            this.note(task.id, diagnosticType, 'ERROR');
            throw new AuthProblem(httpStatusForInstitutionCode(assessment.errorCode), assessment.errorCode);
          }

          if (assessment.verdict === EXECUTION_VERDICT.UNKNOWN) {
            // 整轮成功已确认但无业务查询证据/仅有阶段性回复：短复核后明确 UNKNOWN，
            // 不挂满十分钟，也不把不可核验的结论写入结果。
            if (assessment.errorCode === INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED &&
              evidenceRechecks < INSTITUTION_LIMITS.EVIDENCE_RECHECK_DELAYS_MS.length &&
              Date.now() < end) {
              const recheckDelay = INSTITUTION_LIMITS.EVIDENCE_RECHECK_DELAYS_MS[evidenceRechecks++];
              this.note(task.id, DIAGNOSTIC_EVENT.RESULT_EVIDENCE_RECHECK, 'WARN',
                JSON.stringify({reason: assessment.reason, recheck: evidenceRechecks}));
              await delay(recheckDelay, undefined, {signal: this.stop.signal});
              continue;
            }
            this.note(task.id, DIAGNOSTIC_EVENT.RESULT_EVIDENCE_MISSING, 'WARN', assessment.reason);
            throw new AuthProblem(502, assessment.errorCode ?? INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
          }

          if (assessment.verdict === EXECUTION_VERDICT.SUCCEEDED && assessment.answer !== undefined) {
            // 表单核验不可用时不能凭快照认定成功，必须继续等待可核验的快照。
            if (snapshot.formCheckUnavailable) {
              await this.awaitNativeProgress(session.id, usingEvents);
              continue;
            }
            if (assessment.legacyFallback) {
              this.note(task.id, DIAGNOSTIC_EVENT.LEGACY_TERMINAL_FALLBACK, 'INFO',
                assessment.evidence?.queryToolNames.join(','));
            }
            this.note(task.id, DIAGNOSTIC_EVENT.FINAL_RESULT_RECEIVED);
            const answer = assessment.answer;
            if (answer.length > INSTITUTION_LIMITS.MAX_RESULT_LENGTH) {
              this.note(task.id, DIAGNOSTIC_EVENT.RESULT_TRUNCATED, 'WARN',
                String(INSTITUTION_LIMITS.MAX_RESULT_LENGTH));
              return answer.slice(0, INSTITUTION_LIMITS.MAX_RESULT_LENGTH);
            }
            return answer;
          }

          await this.awaitNativeProgress(session.id, usingEvents);
        }
        if (!this.closed) {
          await client.session.interrupt({sessionID: session.id}).catch(() => {});
        }
        this.note(task.id, DIAGNOSTIC_EVENT.EXECUTION_TIMEOUT, 'WARN');
        throw new AuthProblem(504, INSTITUTION_ERROR_CODE.EXECUTION_TIMEOUT);
      });

      // 6. 仅在 C 仍运行时写入最终结论；已关闭的服务统一进入 UNKNOWN。
      if (!this.closed) {
        this.tasks.finish(task.id, 'SUCCEEDED', result, null);
      }
    } catch (error) {
      if (!this.closed) {
        const code = error instanceof AuthProblem ? error.code : INSTITUTION_ERROR_CODE.EXECUTION_UNAVAILABLE;
        // Preserve the reason category without persisting raw exception text.
        this.note(task.id, DIAGNOSTIC_EVENT.TASK_EXECUTION_ERROR, 'ERROR',
          encodeSafeFailure(error, undefined, undefined, 'worker'));
        // 在 Prompt 投递后出现未知网络错误，不能断言任务没执行 -> UNKNOWN。
        this.tasks.finish(task.id, accepted && !definiteFailure ? 'UNKNOWN' : 'FAILED', null, code);
      }
    } finally {
      if (nativeId) {
        this.nativeTasks.delete(nativeId);
        this.roundStates.delete(nativeId);
        this.nativeWakeups.get(nativeId)?.();
        this.nativeWakeups.delete(nativeId);
        this.recentNativeTerminal.delete(nativeId);
      }
    }
  }
  /**
   * 关闭 C：停止继续领取任务并向轮询发送取消信号。
   * API06：不把 QUEUED/RUNNING 统一改成 UNKNOWN，而是保留 delivery_stage 与 fingerprint，
   * 由下次启动按投递阶段恢复或只读对账，避免可证明未投递的任务被误判。
   */
  close() {
    this.closed = true;
    this.stop.abort();
    this.eventStreamOnline = false;
    this.nativeTasks.clear();
    this.roundStates.clear();
    this.nativeWakeups.clear();
    this.recentNativeTerminal.clear();
    this.recoveryReserved.clear();
    this.tasks.markStoppedDiagnostic();
    this.tasks.close();
  }
}

/**
 * 将机构 API 路由注册到 Fastify（类似 Spring 的 @RestController）。
 *
 * 注意这里有两组完全不同的路由：
 *  - B 平台：POST 创建 / GET 查单笔，不提供应用层密钥或 IP 白名单
 *  - C 本机管理员：只读统计、聚合、配置并发；需本机会话+editors 权限
 */
export async function registerInstitutionIntegration(app:FastifyInstance,
  deps:InstitutionIntegrationDeps,cfg:InstitutionIntegrationConfig,
  startup:InstitutionStartupConfig=institutionStartupConfig(),
  options:{sharedPortIsolated?:boolean}={}){
  let manager:InstitutionIntegration|undefined;
  let store:InstitutionTaskStore|undefined;
  const checks=checkInstitutionPrerequisites(cfg,deps);
  // 共享端口兼容模式下网页与 B API 尚未隔离，必须在健康检查中明确报告。
  if(!options.sharedPortIsolated){
    checks.push({name:'api-port-isolation',status:'DEGRADED',detail:'SHARED_PORT_NOT_ISOLATED'});
  }
  let health:InstitutionStartupHealth;
  if(!startup.enabled){
    // 纯页面实例不抢 SQLite 租约，也不执行机构任务恢复。
    health={enabled:false,ok:true,mode:startup.mode,recoveryCompleted:false,
      checks:[{name:'institution-api',status:'DEGRADED',detail:'DISABLED_BY_CONFIG'}],
      errorCode:null,sharedPortIsolated:Boolean(options.sharedPortIsolated)};
  }else{
    try{
      // API06/API07：启动期即取得唯一租约、完成迁移和分阶段恢复，
      // 然后才允许注册并开放新任务调度，不再等待首个 HTTP 请求。
      store=new InstitutionTaskStore(cfg.databasePath,deps.workspace,{autoReconcile:false});
      manager=new InstitutionIntegration(cfg,deps,store);
      await manager.recover();
      health={enabled:true,ok:checks.every(check=>check.status!=='FAILED'),
        mode:startup.mode,recoveryCompleted:true,checks,errorCode:null,
        sharedPortIsolated:Boolean(options.sharedPortIsolated)};
    }catch(error){
      // isolated（默认）仅隔离机构模块，普通工作台页面继续可用；strict 直接中断启动。
      health=handleInstitutionStartupFailure(error,startup,checks,
        Boolean(options.sharedPortIsolated));
    }
  }
  recordStartupHealth(store,health);
  app.addHook('onClose',()=>manager?.close());
  const requireManager=()=>{
    if(!manager)throw new AuthProblem(503,health.errorCode??'INSTITUTION_MODULE_UNAVAILABLE');
    return manager;
  };
  // 管理接口共用 /config 编辑权限：真实回环地址 + 登录会话 + editors 名单。
  // PATCH 还要求 CSRF（防止从其他网站伪造管理员的更改请求）。
  // B 自报的 X-Workbench-User-Id 绝不能用于判定管理员身份。
  const authorizeAdmin=(req:FastifyRequest,mutating=false)=>{
    if(!deps.auth.isLocal(req)||!deps.auth.origin(req))
      throw new AuthProblem(403,'CONFIG_LOCAL_ONLY');
    const session=mutating?deps.auth.mutation(req):deps.auth.session(req);
    // Admin rights depend on a valid local Cookie plus the editor ACL, not a
    // shared user.json which another self-registered visitor can overwrite.
    if(session.scope==='lan'||!session.profile||!session.ownerId.startsWith('local:'))
      throw new AuthProblem(401,'PROFILE_LOGIN_REQUIRED');
    if(!deps.sceneConfig.canEdit(session.profile.name))
      throw new AuthProblem(403,'SCENE_CONFIG_EDIT_FORBIDDEN');
  };
  // 本机管理员可查看启动检查结果、租约异常与共享端口隔离状态，便于现场排障。
  app.get('/api/v1/institution-startup-health',async(req,reply)=>{
    authorizeAdmin(req);
    return reply.header('Cache-Control','no-store').send({data:{
      ...health,
      lastStartupHealth:store?.getStartupHealth()??null,
    },requestId:randomUUID()});
  });
  // -------- C 本机管理员接口（不可让 B 或普通 LAN 用户直接访问）--------
  app.get('/api/v1/institution-access',async(req,reply)=>{
    authorizeAdmin(req);
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().usageAdmin(),requestId:randomUUID()});
  });
  app.get('/api/v1/institution-concurrency',async(req,reply)=>{
    authorizeAdmin(req);
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().concurrencyStatus(),requestId:randomUUID()});
  });
  // Fastify 的 <{Body:...}> 相当于声明 Request DTO，schema 是运行时 JSON 校验。
  app.patch<{Body:{maxConcurrency:number}}>('/api/v1/institution-concurrency',{
    schema:{body:{type:'object',required:['maxConcurrency'],additionalProperties:false,
      properties:{maxConcurrency:{type:'integer',enum:[3,5,10,15]}}}},
  },async(req,reply)=>{
    authorizeAdmin(req,true);
    if(!validConcurrency(req.body.maxConcurrency))
      throw new AuthProblem(400,'INSTITUTION_CONCURRENCY_INVALID');
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().setConcurrency(req.body.maxConcurrency),requestId:randomUUID()});
  });
  const parseAdminOffset=(value:string)=>{
    if(!/^[0-9]{1,7}$/.test(String(value))||Number(value)>1000000)
      throw new AuthProblem(400,'INSTITUTION_TASK_FILTER_INVALID');
    return Number(value);
  };
  const parseAdminLimit=(value:string)=>{
    if(!['20','50','100'].includes(value))throw new AuthProblem(400,'INSTITUTION_TASK_FILTER_INVALID');
    return Number(value);
  };
  app.get<{Querystring:{q?:string;offset?:string;limit?:string}}>(ADMIN_ROOT+'/users',async(req,reply)=>{
    authorizeAdmin(req);
    const {q='',offset='0',limit='50'}=req.query;
    if(q&&!validId(q))throw new AuthProblem(400,'INSTITUTION_TASK_FILTER_INVALID');
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().groupsAdmin(q||undefined,parseAdminOffset(offset),parseAdminLimit(limit)),requestId:randomUUID()});
  });
  app.get<{Querystring:{status?:string;q?:string;offset?:string;limit?:string;userHash?:string}}>(ADMIN_ROOT,async(req,reply)=>{
    authorizeAdmin(req);
    const {status:state='ALL',q='',offset='0',limit='50',userHash}=req.query;
    if(state!=='ALL'&&!ADMIN_STATUSES.includes(state as TaskStatus))
      throw new AuthProblem(400,'INSTITUTION_TASK_FILTER_INVALID');
    if(q&&!validId(q)||userHash&&!/^[a-f0-9]{64}$/.test(userHash))
      throw new AuthProblem(400,'INSTITUTION_TASK_FILTER_INVALID');
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().listAdmin(state==='ALL'?undefined:state as TaskStatus,q||undefined,
        parseAdminOffset(offset),userHash,parseAdminLimit(limit)),requestId:randomUUID()});
  });
  // Logs are admin-only, paginated and never exposed by platform B's GET.
  app.get<{Params:{id:string};Querystring:{offset?:string;limit?:string}}>(ADMIN_ROOT+'/:id/logs',async(req,reply)=>{
    authorizeAdmin(req);
    if(!taskIdPattern.test(req.params.id))throw new AuthProblem(404,'INVESTIGATION_NOT_FOUND');
    const {offset='0',limit='20'}=req.query;
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().eventsAdmin(req.params.id,parseAdminOffset(offset),parseAdminLimit(limit)),requestId:randomUUID()});
  });
  app.get<{Params:{id:string}}>(ADMIN_ROOT+'/:id',async(req,reply)=>{
    authorizeAdmin(req);
    if(!taskIdPattern.test(req.params.id))throw new AuthProblem(404,'INVESTIGATION_NOT_FOUND');
    return reply.header('Cache-Control','no-store')
      .send({data:requireManager().detailAdmin(req.params.id),requestId:randomUUID()});
  });
  // -------- B 平台的外部接口：创建任务须同时提供网管服务名 --------
  app.post<{Body:{date:string;msgSn:string;requestId:string;gatewayServiceName:string}}>(API_ROOT,{
    schema:{body:{type:'object',additionalProperties:false,required:['date','msgSn','requestId','gatewayServiceName'],properties:{
      date:{type:'string',minLength:10,maxLength:10},msgSn:{type:'string',minLength:1,maxLength:256},
      requestId:{type:'string',minLength:1,maxLength:128},
      gatewayServiceName:{type:'string',minLength:1,maxLength:256},
    }}},
  },async(req,reply)=>{
    const service=requireManager();
    const user=service.ownerFor(req);
    const {date,msgSn,requestId,gatewayServiceName}=req.body;
    institutionDayRange(date);
    if(typeof msgSn!=='string'||!/^[A-Za-z0-9_.:-]{1,256}$/.test(msgSn)||
      typeof requestId!=='string'||!validId(requestId)||
      typeof gatewayServiceName!=='string'||!gatewayServiceName.trim()||/[\u0000-\u001f\u007f-\u009f]/.test(gatewayServiceName))
      throw new AuthProblem(400,'INSTITUTION_PARAMETERS_INVALID');
    const result=service.create(user,requestId,date,msgSn,gatewayServiceName.trim(),req.headers['x-workbench-user-id'] as string);
    return reply.code(result.created?202:200).header('Cache-Control','no-store')
      .send({data:result.data,requestId:randomUUID()});
  });
  app.get<{Params:{id:string}}>(API_ROOT+'/:id',async(req,reply)=>{
    const service=requireManager();
    const user=service.ownerFor(req);
    const id=req.params.id;
    if(!taskIdPattern.test(id))
      throw new AuthProblem(404,'INVESTIGATION_NOT_FOUND');
    return reply.header('Cache-Control','no-store')
      .send({data:service.get(user,id),requestId:randomUUID()});
  });
}
