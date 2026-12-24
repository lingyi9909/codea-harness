/**
 * 机构排查场景的模型选择（API06 / 执行主流程共用）。
 *
 * 业务背景：
 * - 执行任务与启动恢复指纹必须选择同一个模型，否则重启后指纹漂移，
 *   会把本来可以安全恢复的未投递任务误判为配置变化。
 * - 与 Skill 发现一样，模型由 C 侧工作台配置决定，不接受 B 平台指定。
 *
 * Java 阅读提示：相当于一个无状态的静态工具方法，输入原生模型列表，
 * 输出唯一可用模型；找不到时由调用方抛业务异常，不在本方法内产生副作用。
 */
import {AuthProblem} from '../auth.ts';
import {INSTITUTION_ERROR_CODE} from './constants.ts';

export type NativeModelOption = {
  id: string;
  name?: string;
  providerID: string;
  enabled?: boolean;
};

/** 优先使用管理员指定的模型，否则选择 Kimi；只有一个启用模型时允许回退到它。 */
export function selectInstitutionModel(
  models: readonly NativeModelOption[],
  preferredModelId?: string,
): NativeModelOption {
  const enabled = models.filter(model => model.enabled);
  const preferred = preferredModelId?.trim();
  const selected = preferred
    ? enabled.find(model => model.id === preferred)
    : enabled.find(model => model.id.toLowerCase() === 'kimi' || (model.name ?? '').toLowerCase() === 'kimi') ??
      enabled.find(model => (model.id + ' ' + (model.name ?? '')).toLowerCase().includes('kimi')) ??
      (enabled.length === 1 ? enabled[0] : undefined);
  if (!selected) {
    throw new AuthProblem(409, INSTITUTION_ERROR_CODE.MODEL_NOT_CONFIGURED);
  }
  return selected;
}
