/**
 * 统一 Skill 发现机制（AG06）。
 *
 * 业务背景：
 * - 公管排查（logs）、报文排查（message）、机构独立页面（institution-message）
 *   和机构 B API 各自实现了一套 Skill 列表查询，错误分类、重试次数与继承规则不一致。
 * - 机构场景的 builtin/chat 默认继承 message 场景已配置的 Skill；后端、页面预检和
 *   B 任务执行必须返回同一份“实际生效绑定及来源”，避免页面显示一套、执行用另一套。
 *
 * 设计说明（Java 阅读提示）：
 * - resolveSceneSkill() 相当于一个公共 Service 方法，按 profile 映射到各入口原有错误码，
 *   兼容既有前端文案与 B 平台契约，同时统一内部判定与有限重试。
 * - 仅“名称暂缺”和“只读目录查询临时传输故障”会有限重查；
 *   重名、目录不匹配、ID 无效与原生 HTTP 4xx 立即失败，绝不任选一个 Skill 执行。
 * - 诊断只记录配置名称、目录指纹、尝试次数和匹配数量，不记录目录原文或 Skill 内容。
 */
import {realpathSync, statSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {AuthProblem} from '../auth.ts';
import {
  DIAGNOSTIC_EVENT,
  INSTITUTION_LIMITS,
  institutionDigest,
  transientInstitutionPollError,
} from './constants.ts';
import type {Binding, SceneConfigStore, SceneKey} from '../scene-config.ts';
import type {chatConnection} from '../modules/chat/connection.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

/** 调用入口类型；用于把统一的内部错误分类映射为各入口既有错误码。 */
export type SkillDiscoveryProfile = 'institution' | 'scene' | 'log-query';

/** 统一内部错误分类，便于日志与管理页诊断。 */
export const SKILL_DISCOVERY_CLASS = {
  NOT_FOUND: 'NOT_FOUND',
  AMBIGUOUS: 'AMBIGUOUS',
  CATALOG_UNAVAILABLE: 'CATALOG_UNAVAILABLE',
  ID_INVALID: 'ID_INVALID',
  DIRECTORY_MISMATCH: 'DIRECTORY_MISMATCH',
  TRANSIENT_UNAVAILABLE: 'TRANSIENT_UNAVAILABLE',
  DEFINITE_REJECTED: 'DEFINITE_REJECTED',
} as const;
export type SkillDiscoveryClass = (typeof SKILL_DISCOVERY_CLASS)[keyof typeof SKILL_DISCOVERY_CLASS];

/** 绑定来源：页面预检、配置展示和 B 执行共用。 */
export const BINDING_SOURCE = {
  CONFIGURED: 'configured',
  INHERITED_FROM_MESSAGE: 'inherited-from-message',
  DEFAULT: 'default',
} as const;
export type BindingSource = (typeof BINDING_SOURCE)[keyof typeof BINDING_SOURCE];

export type EffectiveBinding = {
  binding: Binding;
  source: BindingSource;
};

export type ResolvedSceneSkill = {
  id: string;
  name: string;
  directory: string;
  source: BindingSource;
  attempts: number;
};

export type SkillDiscoveryNote = (
  eventType: string,
  level: 'INFO' | 'WARN' | 'ERROR',
  detail?: string,
) => void;

/**
 * 各入口的错误码映射（R7）。
 * 区分“不存在 / 匹配歧义 / 标识非法 / 目录不符 / 目录不可用”，
 * 避免页面把所有 Skill 异常笼统显示为“未发现”或“列表无效”。
 */
const PROFILE_ERROR_CODES: Record<SkillDiscoveryProfile, Record<SkillDiscoveryClass, string>> = {
  institution: {
    NOT_FOUND: 'INSTITUTION_SKILL_NOT_FOUND',
    AMBIGUOUS: 'INSTITUTION_SKILL_AMBIGUOUS',
    ID_INVALID: 'INSTITUTION_SKILL_ID_INVALID',
    DIRECTORY_MISMATCH: 'INSTITUTION_SKILL_DIRECTORY_MISMATCH',
    CATALOG_UNAVAILABLE: 'INSTITUTION_SKILL_CATALOG_UNAVAILABLE',
    TRANSIENT_UNAVAILABLE: 'INSTITUTION_SKILL_CATALOG_UNAVAILABLE',
    DEFINITE_REJECTED: 'INSTITUTION_SKILL_CATALOG_UNAVAILABLE',
  },
  scene: {
    NOT_FOUND: 'SCENE_EXECUTOR_NOT_FOUND',
    AMBIGUOUS: 'SCENE_EXECUTOR_AMBIGUOUS',
    ID_INVALID: 'SCENE_EXECUTOR_ID_INVALID',
    DIRECTORY_MISMATCH: 'SCENE_EXECUTOR_DIRECTORY_MISMATCH',
    CATALOG_UNAVAILABLE: 'SCENE_EXECUTOR_CATALOG_UNAVAILABLE',
    TRANSIENT_UNAVAILABLE: 'SCENE_EXECUTOR_CATALOG_UNAVAILABLE',
    DEFINITE_REJECTED: 'SCENE_EXECUTOR_CATALOG_UNAVAILABLE',
  },
  'log-query': {
    NOT_FOUND: 'LOG_QUERY_SKILL_MISSING',
    AMBIGUOUS: 'LOG_QUERY_SKILL_AMBIGUOUS',
    ID_INVALID: 'LOG_QUERY_SKILL_ID_INVALID',
    DIRECTORY_MISMATCH: 'LOG_QUERY_SKILL_DIRECTORY_MISMATCH',
    CATALOG_UNAVAILABLE: 'LOG_QUERY_CATALOG_UNAVAILABLE',
    TRANSIENT_UNAVAILABLE: 'LOG_QUERY_CATALOG_UNAVAILABLE',
    DEFINITE_REJECTED: 'LOG_QUERY_CATALOG_UNAVAILABLE',
  },
};

/** 内部失败标记：区分“有限重查”与“立即失败”，避免把业务码当异常类型判断。 */
class SkillLookupFailure extends Error {
  readonly kind: SkillDiscoveryClass;
  readonly retryable: boolean;
  readonly upstream?: AuthProblem;

  constructor(kind: SkillDiscoveryClass, retryable: boolean, upstream?: AuthProblem) {
    super(kind);
    this.kind = kind;
    this.retryable = retryable;
    this.upstream = upstream;
  }
}

function statusForClass(kind: SkillDiscoveryClass, upstream?: AuthProblem): number {
  if (upstream && /^OPENCODE_HTTP_\d+$/.test(upstream.code)) {
    return upstream.status;
  }
  if (kind === SKILL_DISCOVERY_CLASS.NOT_FOUND ||
    kind === SKILL_DISCOVERY_CLASS.AMBIGUOUS ||
    kind === SKILL_DISCOVERY_CLASS.ID_INVALID ||
    kind === SKILL_DISCOVERY_CLASS.DIRECTORY_MISMATCH) {
    return 409;
  }
  if (kind === SKILL_DISCOVERY_CLASS.TRANSIENT_UNAVAILABLE) {
    return 503;
  }
  return 502;
}

function httpStatusForProfileCode(code: string): number {
  if (/_NOT_FOUND$|_MISSING$|_AMBIGUOUS$|_ID_INVALID$|_DIRECTORY_MISMATCH$/.test(code)) {
    return 409;
  }
  return 502;
}

/** 生成供诊断日志使用的固定元数据，不包含真实路径或 Skill 正文。 */
function diagnosticContext(directory: string, skillName: string) {
  return {
    skill: skillName,
    directoryFingerprint: institutionDigest(directory).slice(0, 16),
  };
}

function makeDiscoveryProblem(
  profile: SkillDiscoveryProfile,
  kind: SkillDiscoveryClass,
  upstream?: AuthProblem,
): AuthProblem {
  // 机构 API 在持续 5xx 时保留上游原生错误码，便于 B 平台与管理员分类；
  // 页面入口统一映射为各自原有的目录不可用错误码。
  const code = kind === SKILL_DISCOVERY_CLASS.TRANSIENT_UNAVAILABLE &&
    profile === 'institution' && upstream && /^OPENCODE_HTTP_5\d\d$/.test(upstream.code)
    ? upstream.code
    : PROFILE_ERROR_CODES[profile][kind];
  return new AuthProblem(statusForClass(kind, upstream), code);
}

/** 供其他模块按分类直接构造对应入口的错误码。 */
export function discoveryProblem(profile: SkillDiscoveryProfile, kind: SkillDiscoveryClass): AuthProblem {
  const code = PROFILE_ERROR_CODES[profile][kind];
  return new AuthProblem(httpStatusForProfileCode(code), code);
}

/**
 * 从原生 Skill 目录发现指定名称的唯一 Skill。
 *
 * @param client 当前执行上下文的 OpenCode 客户端
 * @param directory 管理员配置的场景目录（已做 realpath 校验）
 * @param skillName 配置中的 Skill 名称
 * @param options.profile 调用入口，决定映射后的错误码
 * @param options.note 可选的诊断写入回调（机构任务使用）
 * @param options.signal 可选的取消信号（服务停止时中断重查）
 */
export async function resolveSceneSkill(
  client: NativeClient,
  directory: string,
  skillName: string,
  options: {
    profile: SkillDiscoveryProfile;
    note?: SkillDiscoveryNote;
    signal?: AbortSignal;
    source?: BindingSource;
    maxAttempts?: number;
    retryDelaysMs?: readonly number[];
  },
): Promise<ResolvedSceneSkill> {
  const retryDelays = options.retryDelaysMs ?? INSTITUTION_LIMITS.SKILL_LOOKUP_RETRY_MS;
  const maxAttempts = options.maxAttempts ?? retryDelays.length + 1;
  const context = diagnosticContext(directory, skillName);
  let lastClass: SkillDiscoveryClass = SKILL_DISCOVERY_CLASS.NOT_FOUND;
  let lastUpstream: AuthProblem | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    options.signal?.throwIfAborted();
    let retryReason: SkillDiscoveryClass | undefined;
    let nameMatches = 0;
    try {
      const catalog = await client.skill.list({location: {directory}});
      options.signal?.throwIfAborted();
      if (catalog?.location?.directory !== directory) {
        throw new SkillLookupFailure(SKILL_DISCOVERY_CLASS.DIRECTORY_MISMATCH, false);
      }
      if (!Array.isArray(catalog.data)) {
        throw new SkillLookupFailure(SKILL_DISCOVERY_CLASS.CATALOG_UNAVAILABLE, false);
      }
      const matches = catalog.data.filter(skill => skill?.name === skillName);
      nameMatches = matches.length;
      options.note?.(DIAGNOSTIC_EVENT.SKILL_LOOKUP_RESULT, 'INFO', JSON.stringify({
        ...context, attempt, totalSkills: catalog.data.length, nameMatches,
      }));

      if (matches.length > 1) {
        throw new SkillLookupFailure(SKILL_DISCOVERY_CLASS.AMBIGUOUS, false);
      }
      if (matches.length === 1) {
        if (typeof matches[0].id !== 'string' || !matches[0].id.trim()) {
          throw new SkillLookupFailure(SKILL_DISCOVERY_CLASS.ID_INVALID, false);
        }
        if (attempt > 1) {
          options.note?.(DIAGNOSTIC_EVENT.SKILL_LOOKUP_RECOVERED, 'INFO',
            JSON.stringify({...context, attempt}));
        }
        return {
          id: matches[0].id,
          name: skillName,
          directory,
          source: options.source ?? BINDING_SOURCE.CONFIGURED,
          attempts: attempt,
        };
      }
      throw new SkillLookupFailure(SKILL_DISCOVERY_CLASS.NOT_FOUND, true);
    } catch (error) {
      // P1-2：取消信号必须向上透传，不能被末次尝试的 catch 转成目录不可用错误码。
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      if (error instanceof SkillLookupFailure) {
        lastClass = error.kind;
        if (!error.retryable) {
          if (error.kind === SKILL_DISCOVERY_CLASS.ID_INVALID ||
            error.kind === SKILL_DISCOVERY_CLASS.DIRECTORY_MISMATCH) {
            options.note?.(DIAGNOSTIC_EVENT.SKILL_LOOKUP_UNAVAILABLE, 'ERROR',
              JSON.stringify({...context, attempt, classification: error.kind}));
          }
          throw makeDiscoveryProblem(options.profile, error.kind, error.upstream);
        }
        retryReason = error.kind;
      } else {
        // 原生 HTTP 4xx（由 SDK 包装为 AuthProblem）是确定拒绝；其余目录读取异常
        // 统一视作只读查询故障并有限重查，最终映射为各入口原有的“目录不可用”错误码。
        if (error instanceof AuthProblem && !transientInstitutionPollError(error)) {
          throw error;
        }
        lastClass = SKILL_DISCOVERY_CLASS.TRANSIENT_UNAVAILABLE;
        lastUpstream = error instanceof AuthProblem ? error : undefined;
        retryReason = lastClass;
      }
    }

    if (attempt >= maxAttempts) {
      throw makeDiscoveryProblem(options.profile, lastClass, lastUpstream);
    }
    options.note?.(DIAGNOSTIC_EVENT.SKILL_LOOKUP_RETRY, 'WARN', JSON.stringify({
      ...context, attempt, reason: retryReason, totalSkills: null, nameMatches,
    }));
    await delay(retryDelays[attempt - 1], undefined, {signal: options.signal});
  }
  throw makeDiscoveryProblem(options.profile, lastClass, lastUpstream);
}

/**
 * 读取指定场景的实际生效绑定及其来源。
 * 机构场景 builtin/chat 继续继承 message 场景的 Skill（保持原有兼容规则），
 * 并将来源返回给页面预检、配置展示和 B 任务执行，确保三处一致。
 */
export function effectiveSceneBinding(
  store: SceneConfigStore,
  key: SceneKey,
): EffectiveBinding {
  const scenes = store.read().config.scenes;
  const configured = scenes[key];
  if (!configured) {
    throw new AuthProblem(409, 'SCENE_NOT_CONFIGURED');
  }
  let binding: Binding = configured;
  let source: BindingSource = BINDING_SOURCE.CONFIGURED;
  if (key === 'institution-message' &&
    configured.executor.type === 'builtin' && configured.executor.name === 'chat') {
    const message = scenes.message;
    if (message?.executor.type === 'skill') {
      binding = {...message, executor: {...message.executor}};
      source = BINDING_SOURCE.INHERITED_FROM_MESSAGE;
    } else {
      source = BINDING_SOURCE.DEFAULT;
    }
  }
  // P1-2：与 scene-config.ts binding() 保持同一路径规范化口径，避免软链或
  // 非规范大小写路径在 OpenCode 目录比对时误报 INSTITUTION_SKILL_DIRECTORY_MISMATCH。
  try {
    const directory = realpathSync.native(binding.directory);
    if (!statSync(directory).isDirectory()) {
      throw new Error('NOT_DIRECTORY');
    }
    return {binding: {...binding, directory}, source};
  } catch {
    throw new AuthProblem(409, 'SCENE_DIRECTORY_INVALID');
  }
}
