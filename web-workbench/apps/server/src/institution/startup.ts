/**
 * 启动阶段数据库租约检查、模块健康检查与异常隔离（API07）。
 *
 * 业务背景：
 * - 旧实现通过 getManager() 在首个 HTTP 请求时才懒加载机构模块；
 *   没有请求就不会完成恢复，租约冲突会直接让整个工作台启动失败。
 * - 方案要求在启动期先校验工作目录并取得唯一 SQLite 租约，再迁移与恢复，
 *   最后才开放新任务调度；共享实例租约冲突时仅禁用机构接口并明确报告。
 *
 * 设计说明（Java 阅读提示，可类比 Spring Boot 的启动健康检查 + @ConditionalOnProperty）：
 * - isolated（默认）：机构模块异常只隔离该模块，普通页面与管理功能继续可用。
 * - strict：专用实例可选择启动失败（HARNESS_INSTITUTION_API_STARTUP_MODE=strict）。
 * - 健康检查项按模块独立记录，运维可通过本机管理员接口查看 degradation 原因。
 */
import {existsSync,realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import type {InstitutionTaskStore} from '../institution-task-store.ts';
import type {InstitutionIntegrationConfig} from './constants.ts';
import {DIAGNOSTIC_EVENT} from './constants.ts';
import type {InstitutionIntegrationDeps} from '../institution-integration.ts';
import {effectiveSceneBinding} from './skill-discovery.ts';

export const STARTUP_MODE = {
  ISOLATED: 'isolated',
  STRICT: 'strict',
} as const;
export type StartupMode = (typeof STARTUP_MODE)[keyof typeof STARTUP_MODE];

export type InstitutionStartupConfig = {
  enabled: boolean;
  mode: StartupMode;
};

export type StartupCheck = {
  name: string;
  status: 'READY' | 'DEGRADED' | 'FAILED';
  detail?: string;
};

/** R5：恢复阶段细分，异步原 Session 对账未结束不得对外报告恢复完成。 */
export const RECOVERY_PHASE = {
  PENDING: 'PENDING',
  SCAN_COMPLETE: 'SCAN_COMPLETE',
  RECONCILING_SESSIONS: 'RECONCILING_SESSIONS',
  COMPLETE: 'COMPLETE',
} as const;
export type RecoveryPhase = (typeof RECOVERY_PHASE)[keyof typeof RECOVERY_PHASE];

/** R11：运行期执行配置读取状态，供管理员健康检查与排障。 */
export type ConfigRecoveryHealth = {
  available: boolean;
  errorCode: string | null;
  attempt: number;
  nextRetryMs: number;
};

export type InstitutionStartupHealth = {
  enabled: boolean;
  ok: boolean;
  mode: StartupMode;
  recoveryCompleted: boolean;
  recoveryPhase: RecoveryPhase;
  checks: StartupCheck[];
  errorCode: string | null;
  sharedPortIsolated: boolean;
  configRecovery?: ConfigRecoveryHealth;
};

/** 读取启动开关与故障隔离策略；默认兼容原有单服务启动命令。 */
export function institutionStartupConfig(env: NodeJS.ProcessEnv = process.env): InstitutionStartupConfig {
  const enabled = env.HARNESS_INSTITUTION_API_ENABLED !== '0';
  const mode = env.HARNESS_INSTITUTION_API_STARTUP_MODE === STARTUP_MODE.STRICT
    ? STARTUP_MODE.STRICT
    : STARTUP_MODE.ISOLATED;
  return {enabled, mode};
}

/** 逐一执行启动前静态检查，不依赖首个 HTTP 请求。 */
export function checkInstitutionPrerequisites(
  cfg: InstitutionIntegrationConfig,
  deps: InstitutionIntegrationDeps,
): StartupCheck[] {
  const checks: StartupCheck[] = [];
  if (!isAbsolute(deps.workspace) || !existsSync(deps.workspace)) {
    checks.push({name: 'workspace', status: 'FAILED', detail: 'WORKSPACE_NOT_FOUND'});
  } else {
    checks.push({name: 'workspace', status: 'READY', detail: realpathSync.native(deps.workspace)});
  }
  if (!isAbsolute(cfg.databasePath)) {
    checks.push({name: 'database-path', status: 'FAILED', detail: 'DB_PATH_INVALID'});
  } else {
    checks.push({name: 'database-path', status: 'READY'});
  }
  try {
    const effective = effectiveSceneBinding(deps.sceneConfig, 'institution-message');
    if (effective.binding.executor.type !== 'skill') {
      checks.push({name: 'scene-binding', status: 'DEGRADED',
        detail: 'INSTITUTION_SKILL_NOT_CONFIGURED'});
    } else if (!existsSync(effective.binding.directory)) {
      checks.push({name: 'scene-binding', status: 'FAILED', detail: 'SCENE_DIRECTORY_INVALID'});
    } else {
      checks.push({name: 'scene-binding', status: 'READY', detail: effective.source});
    }
  } catch (error) {
    checks.push({name: 'scene-binding', status: 'FAILED',
      detail: error instanceof Error ? error.message : 'SCENE_BINDING_ERROR'});
  }
  return checks;
}

/**
 * P1-3：按异常来源选择健康检查项名称，避免把 OpenCode/Skill/模型不可用误标为 sqlite-lease。
 * 只有 SQLite 租约或数据库路径异常才归入 sqlite-lease，其余归入 execution-config / startup。
 */
export function startupFailureCheckName(code: string): string {
  if (/SQLITE|DATABASE|_DB_|DB_PATH|LEASE/i.test(code)) {
    return 'sqlite-lease';
  }
  if (/OPENCODE|SKILL|MODEL|RECOVERY|PERMISSION/i.test(code)) {
    return 'execution-config';
  }
  return 'startup';
}

/** 处理启动异常：按启动模式决定隔离或中断启动，并生成可查询的健康报告。 */
export function handleInstitutionStartupFailure(
  error: unknown,
  startup: InstitutionStartupConfig,
  checks: StartupCheck[],
  sharedPortIsolated: boolean,
): InstitutionStartupHealth {
  const code = error instanceof Error ? error.message : 'INSTITUTION_STARTUP_FAILED';
  checks.push({name: startupFailureCheckName(code), status: 'FAILED', detail: code});
  const health: InstitutionStartupHealth = {
    enabled: startup.enabled,
    ok: false,
    mode: startup.mode,
    recoveryCompleted: false,
    recoveryPhase: RECOVERY_PHASE.PENDING,
    checks,
    errorCode: code,
    sharedPortIsolated,
  };
  if (startup.mode === STARTUP_MODE.STRICT) {
    throw error;
  }
  return health;
}

/** R5：把恢复阶段映射为健康检查项，避免异步对账未完成时误报全部就绪。 */
export function recoveryHealthCheck(phase: RecoveryPhase): StartupCheck {
  switch (phase) {
    case RECOVERY_PHASE.COMPLETE:
      return {name: 'recovery', status: 'READY', detail: 'RECONCILIATION_COMPLETE'};
    case RECOVERY_PHASE.RECONCILING_SESSIONS:
      return {name: 'recovery', status: 'DEGRADED', detail: 'SESSION_RECONCILIATION_IN_PROGRESS'};
    case RECOVERY_PHASE.SCAN_COMPLETE:
      return {name: 'recovery', status: 'DEGRADED', detail: 'RECOVERY_SCAN_COMPLETE'};
    default:
      return {name: 'recovery', status: 'DEGRADED', detail: 'RECOVERY_SCAN_PENDING'};
  }
}

/** R11：运行期配置瞬断时把退避状态与处理策略暴露给管理员健康检查。 */
export function configRecoveryHealthCheck(state: ConfigRecoveryHealth): StartupCheck {
  return {
    name: 'execution-config',
    status: state.available ? 'READY' : 'DEGRADED',
    detail: state.available ? 'EXECUTION_CONFIG_READY' :
      (state.errorCode ?? INSTITUTION_CONFIG_UNAVAILABLE_DETAIL) +
        ';BACKOFF_MS=' + state.nextRetryMs + ';ACTION=CHECK_OPENCODE_AND_SKILL_MODEL_CONFIG',
  };
}

const INSTITUTION_CONFIG_UNAVAILABLE_DETAIL = 'EXECUTION_CONFIG_UNAVAILABLE';

/** 记录启动健康结果到任务诊断；数据库不可用时静默跳过。 */
export function recordStartupHealth(store: InstitutionTaskStore | undefined, health: InstitutionStartupHealth): void {
  if (!store) {
    return;
  }
  const summary = health.checks.filter(check => check.status !== 'READY')
    .map(check => check.name + ':' + (check.detail ?? check.status)).join(',');
  try {
    store.setStartupHealth(DIAGNOSTIC_EVENT.STARTUP_HEALTH_CHECK, health.ok ? 'INFO' : 'WARN',
      summary || 'ALL_READY');
  } catch {
    // 诊断写入失败不得影响服务启动。
  }
}
