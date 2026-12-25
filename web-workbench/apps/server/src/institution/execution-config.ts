/**
 * 有效执行配置解析、缓存与一致性校验（R4 / R11）。
 *
 * 业务背景：
 * - 服务运行期间管理员可能切换模型、Provider、Skill 或绑定目录。
 * - 若入队时仅沿用启动阶段指纹，而实际投递使用了新配置，则数据库记录与真实执行不一致，
 *   恢复对账也会误判配置漂移。
 * - R11：旧实现先调用远端 skill.list/model.list 再拼缓存键，缓存永远无法命中；
 *   本地输入未变化时直接复用已解析配置，显著减少同一批任务的远程读取次数。
 *
 * 设计原则（Java 阅读提示，可类比带失效键的 ConfigurationResolver）：
 * 1. 每次入队、领取和执行前都基于当前有效配置解析 Skill/模型/目录/权限，
 *    指纹由实际投递使用的字段计算，确保「记录 = 校验 = 投递」完全一致。
 * 2. 缓存键只由本地配置（场景绑定、权限、Shell 策略、模型环境变量）构成，
 *    命中时不再请求 OpenCode；任一本地字段变化立即换键重算。
 * 3. 显式刷新（HTTP 创建入口、调度前与配置恢复探测）使用 fresh=true 强制重读远端，
 *    同一任务执行前的 verify() 复用刚解析的配置，避免重复远程请求。
 * 4. 已有指纹与当前有效指纹不一致时明确 RECOVERY_DRIFT，拒绝按新配置执行旧任务。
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
import {buildQueryEvidencePolicy, type QueryEvidencePolicy} from './query-evidence.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

export type ResolvedExecutionConfig = {
  /** 由实际投递要素计算的配置指纹。 */
  fingerprint: string;
  binding: Binding;
  source: BindingSource;
  skill: {id: string};
  model: {id: string; providerID: string};
  permissions: ReturnType<typeof applyToolPolicy>;
  /** R14-1：当前场景与部署环境配置的查询证据识别策略（不改变投递权限与指纹）。 */
  queryPolicy: QueryEvidencePolicy;
};

export type ExecutionConfigDeps = {
  clientId: string;
  workspace: string;
  sceneConfig: SceneConfigStore;
  sceneAccess: SceneAccessStore;
  execution: ExecutionRegistry;
  note?: (taskId: string, eventType: string, level?: 'INFO' | 'WARN' | 'ERROR', detail?: string) => void;
};

/** 1 秒内的同本地配置复用；fresh 刷新会绕过本缓存，不牺牲配置实时性。 */
const CACHE_TTL_MS = 1000;

export class ExecutionConfigResolver {
  private readonly deps: ExecutionConfigDeps;
  private cache?: {key: string; at: number; value: ResolvedExecutionConfig};

  constructor(deps: ExecutionConfigDeps) {
    this.deps = deps;
  }

  /** 只读取本地配置生成缓存键；不得包含任何需要调用 OpenCode 的字段。 */
  private localCacheKey(): string {
    const effective = effectiveSceneBinding(this.deps.sceneConfig, 'institution-message');
    const binding = effective.binding;
    const permissions = applyToolPolicy(
      this.deps.execution.permissions(),
      this.deps.sceneAccess.policy('institution-message'),
    );
    const allowInstitutionShell = this.deps.execution.institutionShellEnabled();
    return JSON.stringify([
      this.deps.clientId,
      this.deps.workspace,
      binding.directory,
      binding.executor.type,
      binding.executor.name,
      effective.source,
      process.env.HARNESS_INSTITUTION_API_MODEL_ID?.trim() ?? '',
      permissions,
      allowInstitutionShell,
      process.env.HARNESS_INSTITUTION_QUERY_SCRIPTS?.trim() ?? '',
      process.env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS?.trim() ?? '',
      process.env.HARNESS_INSTITUTION_QUERY_COMMANDS?.trim() ?? '',
    ]);
  }

  /** 仅在缓存未命中或显式强制刷新时请求 Skill/模型列表。 */
  private async compute(client: NativeClient, taskId: string, key: string): Promise<ResolvedExecutionConfig> {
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
      queryPolicy: buildQueryEvidencePolicy(),
    };
    // 解析期间本地配置若已变化，不写入缓存，避免旧解析结果被后续 verify 复用。
    if (this.localCacheKey() === key) {
      this.cache = {key, at: Date.now(), value};
    }
    return value;
  }

  /** 解析当前真正会用于投递的有效执行配置；fresh=true 强制重读远端。 */
  async resolve(
    client: NativeClient,
    taskId = 'startup',
    options: {fresh?: boolean} = {},
  ): Promise<ResolvedExecutionConfig> {
    const key = this.localCacheKey();
    if (!options.fresh && this.cache && this.cache.key === key && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.value;
    }
    return this.compute(client, taskId, key);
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
