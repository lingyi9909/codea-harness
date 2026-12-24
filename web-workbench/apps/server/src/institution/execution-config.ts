/**
 * 有效执行配置解析、缓存与一致性校验（R4）。
 *
 * 业务背景：
 * - 服务运行期间管理员可能切换模型、Provider、Skill 或绑定目录。
 * - 若入队时仅沿用启动阶段指纹，而实际投递使用了新配置，则数据库记录与真实执行不一致，
 *   恢复对账也会误判配置漂移。
 *
 * 设计原则（Java 阅读提示，可类比带失效键的 ConfigurationResolver）：
 * 1. 每次入队、领取和执行前都基于当前有效配置解析 Skill/模型/目录/权限，
 *    指纹由实际投递使用的字段计算，确保「记录 = 校验 = 投递」完全一致。
 * 2. 允许 1 秒内的进程内缓存，但缓存键覆盖全部解析结果；
 *    任意字段变化都会立即换键重算，不存在旧配置缓存漂移。
 * 3. 已有指纹与当前有效指纹不一致时明确 RECOVERY_DRIFT，拒绝按新配置执行旧任务。
 */
import {AuthProblem} from '../auth.ts';
import {applyToolPolicy, type SceneAccessStore} from '../scene-access.ts';
import type {Binding, SceneConfigStore} from '../scene-config.ts';
import type {ExecutionRegistry} from '../execution-registry.ts';
import type {chatConnection} from '../modules/chat/connection.ts';
import {INSTITUTION_ERROR_CODE} from './constants.ts';
import {computeRecoveryFingerprint} from './recovery.ts';
import {effectiveSceneBinding, resolveSceneSkill, type BindingSource} from './skill-discovery.ts';
import {selectInstitutionModel} from './model-selection.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

export type ResolvedExecutionConfig = {
  /** 由实际投递要素计算的配置指纹。 */
  fingerprint: string;
  binding: Binding;
  source: BindingSource;
  skill: {id: string};
  model: {id: string; providerID: string};
  permissions: ReturnType<typeof applyToolPolicy>;
};

export type ExecutionConfigDeps = {
  clientId: string;
  workspace: string;
  sceneConfig: SceneConfigStore;
  sceneAccess: SceneAccessStore;
  execution: ExecutionRegistry;
  note?: (taskId: string, eventType: string, level?: 'INFO' | 'WARN' | 'ERROR', detail?: string) => void;
};

/** 1 秒内的同配置复用；键包含全部解析结果，配置变更立即失效。 */
const CACHE_TTL_MS = 1000;

export class ExecutionConfigResolver {
  private readonly deps: ExecutionConfigDeps;
  private cache?: {key: string; at: number; value: ResolvedExecutionConfig};

  constructor(deps: ExecutionConfigDeps) {
    this.deps = deps;
  }

  /** 解析当前真正会用于投递的有效执行配置。 */
  async resolve(client: NativeClient, taskId = 'startup'): Promise<ResolvedExecutionConfig> {
    const effective = effectiveSceneBinding(this.deps.sceneConfig, 'institution-message');
    const binding = effective.binding;
    if (binding.executor.type !== 'skill') {
      throw new AuthProblem(409, INSTITUTION_ERROR_CODE.SKILL_NOT_CONFIGURED);
    }
    const resolvedSkill = await resolveSceneSkill(client, binding.directory, binding.executor.name, {
      profile: 'institution',
      source: effective.source === 'inherited-from-message' ? 'inherited-from-message' : 'configured',
      note: this.deps.note
        ? (eventType, level, detail) => this.deps.note?.(taskId, eventType, level, detail)
        : undefined,
    });
    const model = await selectInstitutionModel(
      (await client.model.list({location: {directory: binding.directory}})).data,
      process.env.HARNESS_INSTITUTION_API_MODEL_ID?.trim(),
    );
    const permissions = applyToolPolicy(
      this.deps.execution.permissions(),
      this.deps.sceneAccess.policy('institution-message'),
    );
    const allowInstitutionShell = this.deps.execution.institutionShellEnabled();

    // 缓存键覆盖全部影响指纹与投递的字段；任一变化立即失效并重新计算。
    const key = JSON.stringify([
      this.deps.clientId,
      this.deps.workspace,
      binding.directory,
      binding.executor.type,
      binding.executor.name,
      effective.source,
      resolvedSkill.id,
      model.providerID,
      model.id,
      permissions,
      allowInstitutionShell,
    ]);
    if (this.cache && this.cache.key === key && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.value;
    }
    const value: ResolvedExecutionConfig = {
      fingerprint: computeRecoveryFingerprint({
        clientId: this.deps.clientId,
        workspace: this.deps.workspace,
        bindingDirectory: binding.directory,
        executorType: binding.executor.type,
        executorName: binding.executor.name,
        modelProviderID: model.providerID,
        modelId: model.id,
        skillId: resolvedSkill.id,
        permissions,
        allowInstitutionShell,
      }),
      binding,
      source: effective.source,
      skill: {id: resolvedSkill.id},
      model: {id: model.id, providerID: model.providerID},
      permissions,
    };
    this.cache = {key, at: Date.now(), value};
    return value;
  }

  /** 执行前一致性校验：实际配置与任务入队指纹必须一致。 */
  async verify(client: NativeClient, expectedFingerprint: string | null | undefined, taskId: string): Promise<ResolvedExecutionConfig> {
    const current = await this.resolve(client, taskId);
    if (expectedFingerprint && expectedFingerprint !== current.fingerprint) {
      throw new AuthProblem(409, INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
    }
    return current;
  }
}
