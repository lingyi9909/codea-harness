/**
 * R11/R12 专项：执行配置瞬断恢复调度、有效缓存与 OpenCode 异常期间幂等。
 *
 * 覆盖审核要求：
 * 1. model.list 首次成功、调度阶段瞬断，恢复后自动消费队列且仅投递一次 Prompt；
 * 2. skill.list 瞬断后自动恢复调度；
 * 3. 无新增 B 平台请求时积压队列自动恢复；
 * 4. 配置持续不可用时写入明确诊断、有界退避与健康状态；
 * 5. 本地配置缓存真正减少 Skill/模型远程读取，显式刷新仍实时生效；
 * 6. OpenCode 不可用期间相同 requestId 同参返回原任务、异参 409，仅新任务需要配置。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AuthProblem,LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {DIAGNOSTIC_EVENT, INSTITUTION_ERROR_CODE} from '../../apps/server/src/institution/constants.ts';
import {RECOVERY_PHASE} from '../../apps/server/src/institution/startup.ts';
import {realTempDir} from '../support/temp-dir.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

type ConfigFixture = {
  root: string;
  db: string;
  workspace: string;
  sceneConfig: SceneConfigStore;
  sceneAccess: SceneAccessStore;
  execution: ExecutionRegistry;
  service: InstitutionIntegration;
  tasks: InstitutionTaskStore;
  connection: () => Promise<NativeClient>;
  calls: {skillList: number; modelList: number; sessionCreate: number; prompt: number};
  failures: {modelFail: (call: number) => boolean; skillFail: (call: number) => boolean};
  dispose: () => Promise<void>;
};

async function createFixture(): Promise<ConfigFixture> {
  const root = await realTempDir('institution-config-recovery-');
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const saved = sceneConfig.read();
  await sceneConfig.save({...saved.config, scenes: {...saved.config.scenes,
    'institution-message': {directory: workspace, executor: {type: 'skill', name: 'institution-log-query'}},
  }}, saved.revision);
  const sceneAccess = new SceneAccessStore(workspace);
  const db = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(db, workspace, {autoReconcile: false, scheduleCleanup: false});
  const calls = {skillList: 0, modelList: 0, sessionCreate: 0, prompt: 0};
  const failures: ConfigFixture['failures'] = {
    modelFail: () => false,
    skillFail: () => false,
  };
  const native: Record<string, any> = {
    skill: {list: async ({location}: {location: {directory: string}}) => {
      calls.skillList++;
      if (failures.skillFail(calls.skillList)) {
        throw new AuthProblem(502, 'OPENCODE_HTTP_503');
      }
      return {location, data: [{id: 'skill-id', name: 'institution-log-query'}]};
    }},
    model: {list: async () => {
      calls.modelList++;
      if (failures.modelFail(calls.modelList)) {
        throw new AuthProblem(502, 'OPENCODE_HTTP_503');
      }
      return {data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]};
    }},
    session: {
      create: async (input: {location: unknown; permissions: unknown}) => {
        calls.sessionCreate++;
        return {id: 'config-session-' + calls.sessionCreate,
          location: input.location, permissions: input.permissions};
      },
      prompt: async () => {calls.prompt++; return {id: 'accepted'};},
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
    },
    message: {list: async () => ({data: [
      {id: 'query-tool', type: 'assistant', finish: 'tool-calls', time: {completed: Date.now()},
        content: [{type: 'tool', tool: 'dbhub_execute_sql', callID: 'call-1', state: {status: 'success'}}]},
      {id: 'final-answer', type: 'assistant', finish: 'stop', time: {completed: Date.now()},
        content: [{type: 'text', text: '已完成排查，查出报文返回错误码 E_ORG_PERMISSION。'}]},
    ]})},
    permission: {list: async () => []},
  };
  const connection = async () => native as unknown as NativeClient;
  const execution = new ExecutionRegistry([], connection, {
    workspace, singleServiceIdentity: 'single:' + 'c'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: db}, {
    workspace, sceneConfig, sceneAccess,
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);
  return {
    root, db, workspace, sceneConfig, sceneAccess, execution, service, tasks, connection, calls,
    failures,
    dispose: () => rm(root, {recursive: true, force: true}),
  };
}

/** 等待启动恢复触发的首次 pump 结算，便于以当前调用计数为基准设置瞬断窗口。 */
async function readyFixture(): Promise<ConfigFixture> {
  const fixture = await createFixture();
  await fixture.service.recover({awaitDispatched: true});
  await delay(60);
  return fixture;
}

async function waitFinal(
  fixture: ConfigFixture,
  taskId: string,
  timeoutMs = 10000,
): Promise<{status: string; errorCode: string | null}> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = fixture.service.get('user-hash', taskId);
    if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(row.status)) {
      return {status: row.status, errorCode: row.errorCode};
    }
    await delay(25);
  }
  throw new Error('TASK_DID_NOT_FINISH');
}

test('R11 模型列表调度阶段瞬断后自动恢复消费，Prompt 仅投递一次', {timeout: 20000}, async () => {
  const fixture = await readyFixture();
  try {
    // 第一次 model.list（创建前配置解析）成功；调度阶段第二次 model.list 瞬断一次。
    // P0-7：HTTP 创建入口与紧随其后的 pump 合并为同一次远端刷新，因此通过
    // 入队 + 调度触发精确复现「首次成功、调度阶段第二次瞬断」。
    const config = await fixture.service.refreshExecutionConfig();
    const baseline = fixture.calls.modelList;
    fixture.failures.modelFail = call => call === baseline + 1;
    const created = fixture.tasks.create('platform-b', 'user-hash', 'req-model-blip',
      '2026-12-24', '000001', 'gw', 'customer-01', config.fingerprint);
    const taskId = created.row.id;
    fixture.service.setConcurrency(5);
    assert.equal(fixture.service.get('user-hash', taskId).status, 'QUEUED');
    assert.equal(fixture.calls.prompt, 0);

    // 无需新增任务、人工操作或重启；退避后自动恢复并消费积压队列。
    const final = await waitFinal(fixture, taskId, 9000);
    assert.equal(final.status, 'SUCCEEDED');
    assert.equal(fixture.calls.prompt, 1);
    assert.equal(fixture.calls.sessionCreate, 1);
    assert.equal(fixture.service.getConfigRecoveryHealth().available, true);
    const events = fixture.tasks.eventsAdmin(taskId, 0, 100).items;
    assert.ok(events.some(event => event.eventType === DIAGNOSTIC_EVENT.CONFIG_RECOVERY_BACKOFF));
    assert.ok(events.some(event => event.eventType === DIAGNOSTIC_EVENT.CONFIG_RECOVERY_RECOVERED));
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('R11 Skill 列表瞬断后自动恢复调度', {timeout: 25000}, async () => {
  const fixture = await readyFixture();
  try {
    // 创建请求刷新成功；调度阶段 skill.list 连续瞬断，触发 resolveSceneSkill 有限重查与退避恢复。
    const baseline = fixture.calls.skillList;
    fixture.failures.skillFail = call => call >= baseline + 2 && call <= baseline + 4;
    const created = await fixture.service.createWithConfig(
      'user-hash', 'req-skill-blip', '2026-12-24', '000002', 'gw', 'customer-01');
    const final = await waitFinal(fixture, created.data.taskId, 18000);
    assert.equal(final.status, 'SUCCEEDED');
    assert.equal(fixture.calls.prompt, 1);
    assert.equal(fixture.calls.sessionCreate, 1);
    assert.equal(fixture.service.getConfigRecoveryHealth().available, true);
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('R11 无新增 B 平台请求时积压队列在配置恢复后自动消费', {timeout: 20000}, async () => {
  const fixture = await readyFixture();
  try {
    const config = await fixture.service.refreshExecutionConfig();
    const fingerprint = config.fingerprint;
    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const row = fixture.tasks.create('platform-b', 'user-hash', 'req-backlog-' + i,
        '2026-12-24', '00001' + i, 'gw', 'customer-01', fingerprint);
      ids.push(row.row.id);
    }
    // 首次调度刷新瞬断；之后不再发起任何 B 平台创建请求。
    const baseline = fixture.calls.modelList;
    fixture.failures.modelFail = call => call === baseline + 1;
    fixture.service.setConcurrency(5);
    assert.equal(fixture.service.get('user-hash', ids[0]).status, 'QUEUED');
    for (const id of ids) {
      assert.equal((await waitFinal(fixture, id, 12000)).status, 'SUCCEEDED');
    }
    assert.equal(fixture.calls.prompt, 3, '积压任务各投递一次，绝不重复投递');
    assert.equal(fixture.calls.sessionCreate, 3);
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('R11 配置持续不可用期间提供有界退避诊断，恢复后无需重启自动续跑', {timeout: 25000}, async () => {
  const fixture = await readyFixture();
  try {
    // 仅放行首次配置解析，之后调度与退避探测持续不可用。
    const config = await fixture.service.refreshExecutionConfig();
    const baseline = fixture.calls.modelList;
    fixture.failures.modelFail = call => call > baseline;
    const created = fixture.tasks.create('platform-b', 'user-hash', 'req-persistent',
      '2026-12-24', '000004', 'gw', 'customer-01', config.fingerprint);
    const taskId = created.row.id;
    fixture.service.setConcurrency(5);
    await delay(2600);
    assert.equal(fixture.service.get('user-hash', taskId).status, 'QUEUED');
    const health = fixture.service.getConfigRecoveryHealth();
    assert.equal(health.available, false);
    assert.equal(health.errorCode, 'OPENCODE_HTTP_503');
    assert.ok(health.attempt >= 2);
    assert.ok(health.nextRetryMs >= 700 && health.nextRetryMs <= 10000, '退避必须有界');
    const startup = fixture.service.startupHealth({
      enabled: true, ok: true, mode: 'isolated', recoveryCompleted: true,
      recoveryPhase: RECOVERY_PHASE.COMPLETE, checks: [], errorCode: null, sharedPortIsolated: true,
    });
    assert.equal(startup.ok, false);
    assert.equal(startup.checks.find(check => check.name === 'execution-config')?.status, 'DEGRADED');
    assert.match(startup.checks.find(check => check.name === 'execution-config')?.detail ?? '',
      /CHECK_OPENCODE_AND_SKILL_MODEL_CONFIG/);
    const events = fixture.tasks.eventsAdmin(taskId, 0, 100).items;
    const backoff = events.find(event => event.eventType === DIAGNOSTIC_EVENT.CONFIG_RECOVERY_BACKOFF);
    assert.ok(backoff, 'QUEUED 任务必须有明确诊断，禁止无解释滞留');
    assert.match(String(backoff.detail ?? ''), /CHECK_OPENCODE_AND_SKILL_MODEL_CONFIG/);
    assert.equal(fixture.calls.prompt, 0);

    // 配置恢复后不重启、不新增请求，自动续跑。
    fixture.failures.modelFail = () => false;
    assert.equal((await waitFinal(fixture, taskId, 15000)).status, 'SUCCEEDED');
    assert.equal(fixture.calls.prompt, 1);
    assert.equal(fixture.calls.sessionCreate, 1);
    assert.equal(fixture.service.getConfigRecoveryHealth().available, true);
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('R11 本地配置缓存真正减少 Skill 与模型远程请求，显式刷新仍实时生效', {timeout: 15000}, async () => {
  const fixture = await readyFixture();
  try {
    const skillBefore = fixture.calls.skillList;
    const modelBefore = fixture.calls.modelList;
    const client = await fixture.connection();
    for (let i = 0; i < 5; i++) {
      await fixture.service.verifyExecutionConfig(client, undefined, 'cache-probe-' + i);
    }
    assert.equal(fixture.calls.skillList, skillBefore, '缓存命中时不应再请求 skill.list');
    assert.equal(fixture.calls.modelList, modelBefore, '缓存命中时不应再请求 model.list');
    await fixture.service.refreshExecutionConfig();
    assert.equal(fixture.calls.skillList, skillBefore + 1, '显式刷新应重新读取 Skill 列表');
    assert.equal(fixture.calls.modelList, modelBefore + 1, '显式刷新应重新读取模型列表');
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('R12 OpenCode 不可用期间相同 requestId 幂等重试与异参冲突不依赖配置读取', {timeout: 20000}, async () => {
  const fixture = await readyFixture();
  try {
    const first = await fixture.service.createWithConfig(
      'user-hash', 'req-idempotent', '2026-12-24', '000010', 'gw', 'customer-01');
    assert.equal((await waitFinal(fixture, first.data.taskId)).status, 'SUCCEEDED');
    assert.equal(fixture.calls.sessionCreate, 1);
    assert.equal(fixture.calls.prompt, 1);

    // OpenCode 配置接口不可用：历史请求重试仍返回原任务，异参返回 409。
    fixture.failures.modelFail = () => true;
    const retry = await fixture.service.createWithConfig(
      'user-hash', 'req-idempotent', '2026-12-24', '000010', 'gw', 'customer-01');
    assert.equal(retry.created, false);
    assert.equal(retry.data.taskId, first.data.taskId);
    assert.equal(retry.data.status, 'SUCCEEDED');
    await assert.rejects(
      fixture.service.createWithConfig(
        'user-hash', 'req-idempotent', '2026-12-24', '999999', 'gw', 'customer-01'),
      (error: unknown) => error instanceof AuthProblem && error.status === 409 &&
        error.code === 'REQUEST_ID_PAYLOAD_CONFLICT',
    );
    await assert.rejects(
      fixture.service.createWithConfig(
        'user-hash', 'req-new-task', '2026-12-24', '000011', 'gw', 'customer-01'),
      (error: unknown) => error instanceof AuthProblem && error.status === 503 &&
        error.code === INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE,
    );
    assert.equal(fixture.calls.sessionCreate, 1, '幂等重试不得重复创建 Session');
    assert.equal(fixture.calls.prompt, 1, '幂等重试不得重复投递 Prompt');
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});
