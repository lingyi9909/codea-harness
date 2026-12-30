/**
 * 机构排查专项：统一状态枚举、错误码、诊断事件名与运行常量。
 *
 * 阅读提示（Java/Spring Boot 背景）：
 * - 本文件相当于一个 Constants + ErrorCode + Enum 汇总类，集中管理第一批新增的枚举与配置默认值。
 * - 对外 API 仍沿用 V1 的五种任务状态：QUEUED / RUNNING / SUCCEEDED / FAILED / UNKNOWN。
 * - 内部“执行判定”与“对外任务状态”刻意分开：只有结果被证实或 definite 失败时，
 *   才把内部判定映射成对外终态；否则维持 RUNNING 或落 UNKNOWN，绝不误报 SUCCEEDED。
 */
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AuthProblem} from '../auth.ts';

/** 对外任务状态（与 SQLite institution_api_tasks.status 一致，禁止随意新增）。 */
export const INSTITUTION_TASK_STATUS = {
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
} as const;
export type InstitutionTaskStatus = (typeof INSTITUTION_TASK_STATUS)[keyof typeof INSTITUTION_TASK_STATUS];

/** 内部一次执行轮次的判定结果；CONTINUE 表示仍需继续轮询核验。 */
export const EXECUTION_VERDICT = {
  CONTINUE: 'CONTINUE',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
} as const;
export type ExecutionVerdict = (typeof EXECUTION_VERDICT)[keyof typeof EXECUTION_VERDICT];

/** R17-3：终态判定来源（固定枚举，写入诊断日志时不含业务报文、命令参数或原始输出）。 */
export const DECISION_SOURCE = {
  NATIVE_EXECUTION: 'NATIVE_EXECUTION',
  TOOL_EXECUTION: 'TOOL_EXECUTION',
  QUERY_EVIDENCE: 'QUERY_EVIDENCE',
  REQUIRED_STEP: 'REQUIRED_STEP',
  STRUCTURED_STATUS: 'STRUCTURED_STATUS',
  FINAL_ANSWER: 'FINAL_ANSWER',
} as const;
export type DecisionSource = (typeof DECISION_SOURCE)[keyof typeof DECISION_SOURCE];

/**
 * 原生事件流能力状态。
 * - UNSUPPORTED：原生接口不提供事件订阅，允许旧版快照等价终态推断；
 * - CONNECTING：具备订阅能力但首条事件/活动尚未到达，禁止用快照推断提前成功；
 * - ONLINE：订阅已建立且活跃，必须等待真实整轮终态事件；
 * - UNAVAILABLE：订阅失败或断线且正在等待重连，恢复旧版快照兜底以免任务挂起。
 */
export const NATIVE_EVENT_CAPABILITY = {
  UNSUPPORTED: 'UNSUPPORTED',
  CONNECTING: 'CONNECTING',
  ONLINE: 'ONLINE',
  UNAVAILABLE: 'UNAVAILABLE',
} as const;
export type NativeEventCapability = (typeof NATIVE_EVENT_CAPABILITY)[keyof typeof NATIVE_EVENT_CAPABILITY];

/**
 * 统一错误码。
 * - 保留 V1 已对外说明的错误码，避免破坏现有 B 平台与管理员页面解析。
 * - 第一批新增表单阻断与结果证据不足错误码；新增 429 属于联调开关，本批不启用。
 */
export const INSTITUTION_ERROR_CODE = {
  // Skill 发现与执行配置
  SKILL_NOT_CONFIGURED: 'INSTITUTION_SKILL_NOT_CONFIGURED',
  SKILL_NOT_FOUND: 'INSTITUTION_SKILL_NOT_FOUND',
  SKILL_AMBIGUOUS: 'INSTITUTION_SKILL_AMBIGUOUS',
  SKILL_ID_INVALID: 'INSTITUTION_SKILL_ID_INVALID',
  SKILL_DIRECTORY_MISMATCH: 'INSTITUTION_SKILL_DIRECTORY_MISMATCH',
  SKILL_CATALOG_UNAVAILABLE: 'INSTITUTION_SKILL_CATALOG_UNAVAILABLE',
  MODEL_NOT_CONFIGURED: 'INSTITUTION_MODEL_NOT_CONFIGURED',
  SESSION_MISMATCH: 'INSTITUTION_SESSION_MISMATCH',
  // 人工交互与权限阻断（B 端无人工交互入口，必须明确失败）
  FORM_REQUIRED: 'INSTITUTION_FORM_REQUIRED',
  PERMISSION_REQUIRED: 'INSTITUTION_PERMISSION_REQUIRED',
  // 终态与结果校验
  NATIVE_EXECUTION_FAILED: 'INSTITUTION_NATIVE_EXECUTION_FAILED',
  EXECUTION_INTERRUPTED: 'INSTITUTION_EXECUTION_INTERRUPTED',
  /** Agent 已正常结束，但业务排查文本或结构化结果明确表示失败/受阻。 */
  BUSINESS_FAILED: 'INSTITUTION_BUSINESS_FAILED',
  BUSINESS_BLOCKED: 'INSTITUTION_BUSINESS_BLOCKED',
  /** 已请求中断，但无法确认原生会话停止；保持 RUNNING 交由下次启动对账。 */
  INTERRUPT_UNVERIFIED: 'INSTITUTION_INTERRUPT_UNVERIFIED',
  EMPTY_RESULT: 'INSTITUTION_EMPTY_RESULT',
  RESULT_UNVERIFIED: 'INSTITUTION_RESULT_UNVERIFIED',
  EXECUTION_TIMEOUT: 'INSTITUTION_EXECUTION_TIMEOUT',
  POLL_UNAVAILABLE: 'INSTITUTION_POLL_UNAVAILABLE',
  WORKER_UNEXPECTED: 'INSTITUTION_WORKER_UNEXPECTED',
  EXECUTION_UNAVAILABLE: 'INSTITUTION_EXECUTION_UNAVAILABLE',
  PROCESS_RESTARTED: 'PROCESS_RESTARTED',
  SERVER_STOPPED: 'SERVER_STOPPED',
  // 恢复与指纹校验
  RECOVERY_EXPIRED: 'INSTITUTION_RECOVERY_EXPIRED',
  RECOVERY_DRIFT: 'INSTITUTION_RECOVERY_DRIFT',
  RECOVERY_UNVERIFIABLE: 'INSTITUTION_RECOVERY_UNVERIFIABLE',
} as const;

/** 任务诊断日志的事件类型，统一管理便于管理页与测试检索。 */
export const DIAGNOSTIC_EVENT = {
  TASK_CREATED: 'TASK_CREATED',
  TASK_RUNNING: 'TASK_RUNNING',
  TASK_SUCCEEDED: 'TASK_SUCCEEDED',
  TASK_FAILED: 'TASK_FAILED',
  TASK_UNKNOWN: 'TASK_UNKNOWN',
  TASK_RESTARTED: 'TASK_RESTARTED',
  TASK_STOPPED: 'TASK_STOPPED',
  NATIVE_EXECUTION_STARTED: 'NATIVE_EXECUTION_STARTED',
  NATIVE_EXECUTION_SUCCEEDED: 'NATIVE_EXECUTION_SUCCEEDED',
  NATIVE_EXECUTION_FAILED: 'NATIVE_EXECUTION_FAILED',
  NATIVE_EXECUTION_INTERRUPTED: 'NATIVE_EXECUTION_INTERRUPTED',
  NATIVE_STEP_FAILED: 'NATIVE_STEP_FAILED',
  NATIVE_TOOL_CALLED: 'NATIVE_TOOL_CALLED',
  NATIVE_TOOL_SUCCEEDED: 'NATIVE_TOOL_SUCCEEDED',
  NATIVE_TOOL_FAILED: 'NATIVE_TOOL_FAILED',
  NATIVE_EVENT_STREAM_RECONNECT: 'NATIVE_EVENT_STREAM_RECONNECT',
  PERMISSION_REQUIRED: 'PERMISSION_REQUIRED',
  FORM_REQUIRED: 'FORM_REQUIRED',
  FORM_CREATED: 'FORM_CREATED',
  FORM_CHECK_UNAVAILABLE: 'FORM_CHECK_UNAVAILABLE',
  PROMPT_ACCEPTED: 'PROMPT_ACCEPTED',
  FINAL_RESULT_RECEIVED: 'FINAL_RESULT_RECEIVED',
  RESULT_EVIDENCE_RECHECK: 'RESULT_EVIDENCE_RECHECK',
  RESULT_EVIDENCE_MISSING: 'RESULT_EVIDENCE_MISSING',
  /** R14-3：结构化查询证据诊断（工具名与忽略原因码，不含命令参数或业务报文）。 */
  QUERY_EVIDENCE_DIAGNOSTIC: 'QUERY_EVIDENCE_DIAGNOSTIC',
  RESULT_TRUNCATED: 'RESULT_TRUNCATED',
  LEGACY_TERMINAL_FALLBACK: 'LEGACY_TERMINAL_FALLBACK',
  BUSINESS_FAILED: 'BUSINESS_FAILED',
  BUSINESS_BLOCKED: 'BUSINESS_BLOCKED',
  INTERRUPT_UNVERIFIED: 'INTERRUPT_UNVERIFIED',
  INTERRUPT_STOP_CONFIRMED: 'INTERRUPT_STOP_CONFIRMED',
  EXECUTION_TIMEOUT: 'EXECUTION_TIMEOUT',
  STATUS_READ_RETRY: 'STATUS_READ_RETRY',
  STATUS_READ_RECOVERED: 'STATUS_READ_RECOVERED',
  TASK_EXECUTION_ERROR: 'TASK_EXECUTION_ERROR',
  SKILL_LOOKUP_RESULT: 'SKILL_LOOKUP_RESULT',
  SKILL_LOOKUP_RETRY: 'SKILL_LOOKUP_RETRY',
  SKILL_LOOKUP_RECOVERED: 'SKILL_LOOKUP_RECOVERED',
  SKILL_LOOKUP_UNAVAILABLE: 'SKILL_LOOKUP_UNAVAILABLE',
  SKILL_BINDING_RESOLVED: 'SKILL_BINDING_RESOLVED',
  RECOVERY_READY: 'RECOVERY_READY',
  RECOVERY_DISPATCHED: 'RECOVERY_DISPATCHED',
  RECOVERY_ABORTED: 'RECOVERY_ABORTED',
  STARTUP_HEALTH_CHECK: 'STARTUP_HEALTH_CHECK',
  /** R11：执行配置读取瞬断时的退避诊断与自动恢复。 */
  CONFIG_RECOVERY_BACKOFF: 'CONFIG_RECOVERY_BACKOFF',
  CONFIG_RECOVERY_PERSISTENT: 'CONFIG_RECOVERY_PERSISTENT',
  CONFIG_RECOVERY_RECOVERED: 'CONFIG_RECOVERY_RECOVERED',
  PUMP_RECOVERY_FAILED: 'PUMP_RECOVERY_FAILED',
} as const;

/**
 * OpenCode 原生事件到内部诊断事件的映射。
 * wake=true 表示事件可用于唤醒只读快照核验；工具参数、输出和模型推理永不入库。
 */
export const DIAGNOSTIC_NATIVE_EVENTS: Record<
  string,
  {label: string; level: 'INFO' | 'WARN' | 'ERROR'; wake: boolean}
> = {
  'session.execution.started': {label: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_STARTED, level: 'INFO', wake: false},
  'session.execution.succeeded': {label: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_SUCCEEDED, level: 'INFO', wake: true},
  'session.execution.failed': {label: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_FAILED, level: 'ERROR', wake: true},
  'session.step.failed': {label: DIAGNOSTIC_EVENT.NATIVE_STEP_FAILED, level: 'ERROR', wake: true},
  'session.execution.interrupted': {label: DIAGNOSTIC_EVENT.NATIVE_EXECUTION_INTERRUPTED, level: 'WARN', wake: true},
  'session.tool.called': {label: DIAGNOSTIC_EVENT.NATIVE_TOOL_CALLED, level: 'INFO', wake: false},
  'session.tool.success': {label: DIAGNOSTIC_EVENT.NATIVE_TOOL_SUCCEEDED, level: 'INFO', wake: false},
  'session.tool.failed': {label: DIAGNOSTIC_EVENT.NATIVE_TOOL_FAILED, level: 'WARN', wake: true},
  'permission.asked': {label: DIAGNOSTIC_EVENT.PERMISSION_REQUIRED, level: 'WARN', wake: true},
  // 原生 form.created 的会话 ID 位于 data.form.sessionID，必须唤醒表单快照复核。
  'form.created': {label: DIAGNOSTIC_EVENT.FORM_CREATED, level: 'WARN', wake: true},
};

/** 运行期阈值集中定义，避免魔法数字散落在调度与判定代码中。 */
export const INSTITUTION_LIMITS = {
  /** 单条 Prompt 受理后的最长等待时间（十分钟，与排队时长分开计算）。 */
  EXECUTION_TIMEOUT_MS: 10 * 60 * 1000,
  /** 只读状态查询连续失败上限。 */
  MAX_CONSECUTIVE_POLL_ERRORS: 5,
  /** 事件流在线时的兜底轮询间隔。 */
  FALLBACK_POLL_MS: 6500,
  /** 事件流不可用/无事件能力时的轮询间隔。 */
  NO_EVENT_POLL_MS: 1200,
  /** 原生终态事件到达后的短间隔复核窗口。 */
  TERMINAL_EVENT_WINDOW_MS: 5000,
  TERMINAL_EVENT_POLL_MS: 1200,
  /** R2：已有最终回答后，给迟到的原生失败/中断事件留出的短确认窗口。 */
  SUCCEEDED_EVENT_CONFIRM_MS: 350,
  /** R3：停止不可确认任务在运行期间的低频复核间隔与安全释放上限。 */
  UNCONFIRMED_STOP_RECHECK_MS: 15000,
  UNCONFIRMED_STOP_MAX_ATTEMPTS: 40,
  /** 已确认整轮成功但缺业务证据时的额外复核间隔（最多两次，受总截止时间约束）。 */
  EVIDENCE_RECHECK_DELAYS_MS: [500, 1500] as const,
  /** 最终结论保存长度上限（UTF-16 代码单元；超出必须写入截断诊断）。 */
  MAX_RESULT_LENGTH: 65536,
  /** 任务与诊断数据保留天数。 */
  RETENTION_DAYS: 7,
  RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
  /** 定时分批清理间隔与单批上限（API01）。 */
  CLEANUP_INTERVAL_MS: 15 * 60 * 1000,
  CLEANUP_BATCH_SIZE: 200,
  /** Skill 目录读取重试间隔，仅用于“暂缺”或临时传输故障。 */
  SKILL_LOOKUP_RETRY_MS: [300, 900] as const,
  /** R11：调度阶段执行配置读取瞬断的有界退避间隔；到达上限后维持上限低频探测。 */
  CONFIG_RECOVERY_BACKOFF_MS: [700, 1500, 3000, 6000, 10000] as const,
} as const;

/** 生成不可逆用户摘要与目录指纹；所有诊断记录只保存摘要，不保存原始业务标识。 */
export const institutionDigest = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const VALID_CLIENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** C 服务启动时读取的配置（对应 Java 的 @ConfigurationProperties）。 */
export type InstitutionIntegrationConfig = {
  clientId: string;
  databasePath: string;
};

/**
 * 读取机构 API 运行配置。
 * 说明：保留原有环境变量与默认路径；新增的独立端口配置在 access-config.ts 中解析，
 * 避免把网络边界配置混入任务持久化配置。
 */
export function institutionIntegrationConfig(env: NodeJS.ProcessEnv = process.env): InstitutionIntegrationConfig {
  const clientId = env.HARNESS_INSTITUTION_API_CLIENT_ID ?? 'platform-b';
  if (!VALID_CLIENT_ID.test(clientId)) {
    throw new Error('INSTITUTION_API_CLIENT_CONFIG_INVALID');
  }
  const databasePath = env.HARNESS_INSTITUTION_API_DB_PATH
    ?? join(env.LOCALAPPDATA ?? homedir(), '.smart-workbench', 'state', 'institution-api.sqlite');
  if (!isAbsolute(databasePath) || databasePath.startsWith('\\\\') || databasePath.startsWith('//')) {
    throw new Error('INSTITUTION_API_DB_PATH_INVALID');
  }
  return {clientId, databasePath};
}

/** 由错误码推导对外 HTTP 状态码；与现有 AuthProblem 约定保持一致。 */
export function httpStatusForInstitutionCode(code: string): number {
  if (code === 'INSTITUTION_SKILL_AMBIGUOUS' || code === 'INSTITUTION_SKILL_ID_INVALID' ||
      code === 'INSTITUTION_SKILL_DIRECTORY_MISMATCH' ||
      code === 'INSTITUTION_FORM_REQUIRED' || code === 'INSTITUTION_PERMISSION_REQUIRED' ||
      code === 'INSTITUTION_EXECUTION_INTERRUPTED' || code === 'INSTITUTION_BUSINESS_BLOCKED') {
    return 409;
  }
  if (code === 'INSTITUTION_EXECUTION_TIMEOUT' || code === 'INSTITUTION_POLL_UNAVAILABLE' ||
      code === 'INSTITUTION_NATIVE_EXECUTION_FAILED' || code === 'INSTITUTION_BUSINESS_FAILED' ||
      code === 'INSTITUTION_INTERRUPT_UNVERIFIED') {
    return 502;
  }
  return 500;
}

/** 构造统一的业务异常，避免各模块自行拼接状态码。 */
export function institutionProblem(code: string, status = httpStatusForInstitutionCode(code)): AuthProblem {
  return new AuthProblem(status, code);
}

/** R17-3：将失败错误码映射为管理员可读的诊断事件（正常执行与重启恢复共用）。 */
export function diagnosticEventForFailureCode(code: string): string {
  switch (code) {
    case INSTITUTION_ERROR_CODE.FORM_REQUIRED: return DIAGNOSTIC_EVENT.FORM_REQUIRED;
    case INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED: return DIAGNOSTIC_EVENT.PERMISSION_REQUIRED;
    case INSTITUTION_ERROR_CODE.BUSINESS_BLOCKED: return DIAGNOSTIC_EVENT.BUSINESS_BLOCKED;
    case INSTITUTION_ERROR_CODE.BUSINESS_FAILED: return DIAGNOSTIC_EVENT.BUSINESS_FAILED;
    default: return DIAGNOSTIC_EVENT.TASK_EXECUTION_ERROR;
  }
}

/** R17-3 / R18-5：终态判定来源摘要（只含固定枚举与原因码，不含业务报文或原始输出）。 */
export type DecisionSummary = {
  decisionSource: string;
  reason: string;
  errorCode: string | null;
};

/** R18-5：生成仅含固定枚举的终态判定来源摘要（不含业务报文、命令参数或原始输出）。 */
export function decisionDiagnosticDetail(
  errorCode?: string,
  decisionSource: DecisionSource = DECISION_SOURCE.NATIVE_EXECUTION,
  reason?: string,
): string {
  return JSON.stringify({
    decisionSource,
    reason: reason ?? errorCode ?? 'UNKNOWN',
    ...(errorCode ? {errorCode} : {}),
  });
}

/** R18-5：从已落库事件 detail 解析终态判定摘要；非判定事件返回 null。 */
export function parseDecisionSummary(detail: unknown): DecisionSummary | null {
  if (typeof detail !== 'string' || !detail.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    if (typeof parsed.decisionSource !== 'string' || typeof parsed.reason !== 'string') return null;
    return {
      decisionSource: parsed.decisionSource,
      reason: parsed.reason,
      errorCode: typeof parsed.errorCode === 'string' ? parsed.errorCode : null,
    };
  } catch {
    return null;
  }
}

/** R18-5：工作台构建版本与 Commit 标识（只读静态元信息，进程内缓存一次）。 */
export type WorkbenchBuildInfo = {version: string; commit: string | null};
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;
let cachedBuildInfo: WorkbenchBuildInfo | undefined;

function readJsonField(filePath: string, key: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = (JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>)[key];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function readGitCommit(repoRoot: string): string | null {
  try {
    const gitPath = join(repoRoot, '.git');
    if (!existsSync(gitPath)) return null;
    const head = readFileSync(join(gitPath, 'HEAD'), 'utf8').trim();
    const resolved = head.startsWith('ref:') ? readFileSync(join(gitPath, head.slice(4).trim()), 'utf8').trim() : head;
    return COMMIT_SHA.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export function workbenchBuildInfo(): WorkbenchBuildInfo {
  if (cachedBuildInfo) return cachedBuildInfo;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const version = readJsonField(join(root, 'package.json'), 'version') ?? '0.1.0';
  const envCommit = (process.env.HARNESS_BUILD_COMMIT ?? process.env.GITHUB_SHA ?? '').trim();
  const manifestCommit = readJsonField(join(root, 'OFFLINE-MANIFEST.json'), 'commit');
  const commit = COMMIT_SHA.test(envCommit) ? envCommit
    : manifestCommit && COMMIT_SHA.test(manifestCommit) ? manifestCommit
    : readGitCommit(root) ?? readGitCommit(resolve(root, '..'));
  cachedBuildInfo = {version, commit};
  return cachedBuildInfo;
}

/** 只重试只读原生状态/目录调用；绝不重试 session.create() 或 session.prompt()。 */
export function transientInstitutionPollError(error: unknown): boolean {
  if (error instanceof AuthProblem) {
    // SDK 会把原生 HTTP 4xx 包装成 AuthProblem(502)。它们是确定的请求/认证错误，
    // 不是可以重试的临时网络传输故障。
    if (/^OPENCODE_HTTP_4\d\d$/.test(error.code)) {
      return false;
    }
    return [502, 503, 504].includes(error.status);
  }
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError' ||
      /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up/i.test(error.message);
  }
  return false;
}
