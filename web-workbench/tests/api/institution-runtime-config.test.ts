/**
 * R4 运行时配置指纹失效专项测试。
 *
 * 验证服务启动后切换模型与 Provider 时：
 * 1. 新任务入队记录新的有效指纹，实际投递使用新模型/Provider；
 * 2. 沿用旧指纹的排队任务不会被新配置执行，明确落 RECOVERY_DRIFT；
 * 3. 缓存按全部解析要素失效，不存在启动期旧指纹残留。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {INSTITUTION_ERROR_CODE} from '../../apps/server/src/institution/constants.ts';
import {realTempDir} from '../support/temp-dir.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

async function waitFinal(service: InstitutionIntegration, taskId: string, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = service.get('user-hash', taskId);
    if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(row.status)) {
      return row;
    }
    await delay(20);
  }
  throw new Error('TASK_DID_NOT_FINISH');
}

test('R4 运行时切换模型与 Provider 后新任务使用新指纹，旧指纹排队任务明确漂移', async () => {
  const root = await realTempDir('institution-runtime-config-');
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const saved = sceneConfig.read();
  await sceneConfig.save({...saved.config,
    scenes: {...saved.config.scenes,
      'institution-message': {directory: workspace, executor: {type: 'skill', name: 'institution-log-query'}},
    },
  }, saved.revision);
  const db = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(db, workspace);
  const sessionModels: Array<{providerID: string; id: string}> = [];
  let promptCount = 0;
  let activeModel = {id: 'kimi', providerID: 'private-v1'};

  const native: Record<string, any> = {
    skill: {list: async () => ({location: {directory: workspace},
      data: [{id: 'skill-id', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{...activeModel, name: 'Kimi', enabled: true}]})},
    session: {
      create: async (input: {location: unknown; permissions: unknown; model: {providerID: string; id: string}}) => {
        sessionModels.push(input.model);
        return {id: 'runtime-session-' + (sessionModels.length),
          location: input.location, permissions: input.permissions};
      },
      prompt: async () => {promptCount++; return {id: 'accepted'};},
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
    },
    message: {list: async () => ({data: [
      {id: 'tool-1', type: 'assistant', finish: 'tool-calls', time: {completed: Date.now()},
        content: [{type: 'tool', tool: 'dbhub_execute_sql', callID: 'call-1', state: {status: 'success'}}]},
      {id: 'answer-1', type: 'assistant', finish: 'stop', time: {completed: Date.now()},
        content: [{type: 'text', text: '排查结论'}]},
    ]})},
    permission: {list: async () => []},
  };
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], connection, {
    workspace, singleServiceIdentity: 'single:' + 'a'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: db}, {
    workspace, sceneConfig, sceneAccess: new SceneAccessStore(workspace),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);
  try {
    await service.recover({awaitDispatched: true});
    const first = service.createWithConfig('user-hash', 'req-v1', '2026-12-24', '000001', 'gw', 'customer-01');
    const firstFinal = await waitFinal(service, (await first).data.taskId);
    assert.equal(firstFinal.status, 'SUCCEEDED');
    const firstFingerprint = tasks.byId(firstFinal.taskId)?.fingerprint;
    assert.ok(firstFingerprint, '入队必须保存有效执行指纹');
    assert.deepEqual(sessionModels[0], {providerID: 'private-v1', id: 'kimi'});

    // 运行中切换模型与 Provider。
    activeModel = {id: 'kimi-v2', providerID: 'private-v2'};
    // 旧指纹排队任务先入队（模拟切换前已入队但未领取）。
    const drifted = tasks.create('platform-b', 'user-hash', 'req-old-fingerprint',
      '2026-12-24', '000002', 'gw', 'customer-01', firstFingerprint);
    const second = await service.createWithConfig('user-hash', 'req-v2',
      '2026-12-24', '000003', 'gw', 'customer-01');
    const driftedFinal = await waitFinal(service, drifted.row.id);
    const secondFinal = await waitFinal(service, second.data.taskId);

    assert.equal(driftedFinal.status, 'FAILED');
    assert.equal(driftedFinal.errorCode, INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
    assert.equal(secondFinal.status, 'SUCCEEDED');
    const secondFingerprint = tasks.byId(secondFinal.taskId)?.fingerprint;
    assert.ok(secondFingerprint);
    assert.notEqual(secondFingerprint, firstFingerprint, '切换后必须生成新指纹');
    assert.deepEqual(sessionModels[1], {providerID: 'private-v2', id: 'kimi-v2'});
    assert.equal(promptCount, 2, '漂移任务不得投递 Prompt');
  } finally {
    service.close();
    await rm(root, {recursive: true, force: true});
  }
});
