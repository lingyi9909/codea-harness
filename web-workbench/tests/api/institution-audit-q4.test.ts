/**
 * 第四轮独立审核 P0-7 / P1-2 / P1-3 专项回归。
 *
 * 覆盖：配置退避探测期间并发 pump 不绕过指纹领取、单 POST 单次远端配置刷新、
 * startup 诊断落独立设置表、目录规范化与 AbortError 透传、启动故障分类、
 * 禁用模式不监听受限端口、接入概览反映 OM02 实际配置。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdir,rm} from 'node:fs/promises';
import {realpathSync as nativeRealpath} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import Fastify from 'fastify';
import {AuthProblem,LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {
  InstitutionIntegration,
  registerInstitutionIntegration,
} from '../../apps/server/src/institution-integration.ts';
import {DIAGNOSTIC_EVENT} from '../../apps/server/src/institution/constants.ts';
import {effectiveSceneBinding, resolveSceneSkill} from '../../apps/server/src/institution/skill-discovery.ts';
import {startupFailureCheckName} from '../../apps/server/src/institution/startup.ts';
import {realTempDir} from '../support/temp-dir.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

async function makeFixture() {
  const root = await realTempDir('institution-q4-');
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
  const failures: {modelFail: (call: number) => boolean | Promise<boolean>} = {
    modelFail: () => false,
  };
  const native: Record<string, any> = {
    skill: {list: async ({location}: {location: {directory: string}}) => {
      calls.skillList++;
      return {location, data: [{id: 'skill-id', name: 'institution-log-query'}]};
    }},
    model: {list: async () => {
      const call = ++calls.modelList;
      if (await failures.modelFail(call)) {
        throw new AuthProblem(502, 'OPENCODE_HTTP_503');
      }
      return {data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]};
    }},
    session: {
      create: async (input: {location: unknown; permissions: unknown}) => {
        calls.sessionCreate++;
        return {id: 'q4-session-' + calls.sessionCreate,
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
        content: [{type: 'text', text: '已完成排查，查出报文返回错误码 E403。'}]},
    ]})},
    permission: {list: async () => []},
  };
  const connection = async () => native as unknown as NativeClient;
  const execution = new ExecutionRegistry([], connection, {
    workspace, singleServiceIdentity: 'single:' + 'q'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: db}, {
    workspace, sceneConfig, sceneAccess,
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);
  return {root, db, workspace, sceneConfig, sceneAccess, execution, tasks, service, connection,
    calls, failures, dispose: () => rm(root, {recursive: true, force: true})};
}

async function waitFinal(service: InstitutionIntegration, taskId: string, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = service.get('user-hash', taskId);
    if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(row.status)) {
      return row;
    }
    await delay(25);
  }
  throw new Error('TASK_DID_NOT_FINISH');
}

test('P0-7 退避探测期间并发 pump 不绕过指纹领取任务，恢复后仅投递一次', {timeout: 25000}, async () => {
  const fixture = await makeFixture();
  try {
    const config = await fixture.service.refreshExecutionConfig();
    const baseline = fixture.calls.modelList;
    // 调度刷新失败 -> 进入 700ms 退避；退避探测调用放慢以制造并发 pump 窗口。
    fixture.failures.modelFail = async call => {
      if (call === baseline + 1) {
        return true;
      }
      if (call === baseline + 2) {
        await delay(180);
      }
      return false;
    };
    const created = fixture.tasks.create('platform-b', 'user-hash', 'req-q4-probe',
      '2026-12-25', '000001', 'gw', 'customer-01', config.fingerprint);
    const taskId = created.row.id;
    fixture.service.setConcurrency(5);
    await delay(780);
    // 探测在途时并发触发 pump（管理员调整并发/任务结束补位），不得领取任务。
    fixture.service.setConcurrency(5);
    assert.equal(fixture.service.get('user-hash', taskId).status, 'QUEUED');
    assert.equal(fixture.calls.sessionCreate, 0);
    assert.equal(fixture.calls.prompt, 0);

    const final = await waitFinal(fixture.service, taskId);
    assert.equal(final.status, 'SUCCEEDED');
    assert.equal(fixture.calls.sessionCreate, 1);
    assert.equal(fixture.calls.prompt, 1);
    const events = fixture.tasks.eventsAdmin(taskId, 0, 100).items;
    assert.ok(events.some(event => event.eventType === DIAGNOSTIC_EVENT.CONFIG_RECOVERY_BACKOFF));
    assert.ok(events.some(event => event.eventType === DIAGNOSTIC_EVENT.CONFIG_RECOVERY_RECOVERED));
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('P0-7 单 POST 仅读取一次远端配置，startup 诊断写入设置表且不伪造任务外键', {timeout: 15000}, async () => {
  const fixture = await makeFixture();
  try {
    await fixture.service.recover({awaitDispatched: true});
    await delay(50);
    const skillBefore = fixture.calls.skillList;
    const modelBefore = fixture.calls.modelList;
    const created = await fixture.service.createWithConfig(
      'user-hash', 'req-q4-single-refresh', '2026-12-25', '000002', 'gw', 'customer-01');
    assert.equal(fixture.calls.skillList - skillBefore, 1, '单 POST 不应双次读取 skill.list');
    assert.equal(fixture.calls.modelList - modelBefore, 1, '单 POST 不应双次读取 model.list');
    assert.equal((await waitFinal(fixture.service, created.data.taskId)).status, 'SUCCEEDED');

    // 服务级诊断写入 startup_health 设置表；不存在 task_id='startup' 的伪造外键事件。
    fixture.failures.modelFail = () => true;
    await assert.rejects(
      () => fixture.service.createWithConfig('user-hash', 'req-q4-fail',
        '2026-12-25', '000003', 'gw', 'customer-01'),
      (error: unknown) => error instanceof AuthProblem && error.status === 503,
    );
    const health = fixture.tasks.getStartupHealth();
    assert.ok(health, 'startup 诊断必须真实落库，不得因外键约束被静默吞掉');
    assert.equal(health.eventType, DIAGNOSTIC_EVENT.RECOVERY_ABORTED);
    assert.match(health.detail, /OPENCODE_HTTP_503/);
    const {DatabaseSync} = await import('node:sqlite');
    const reader = new DatabaseSync(fixture.db, {readOnly: true});
    try {
      assert.equal(reader.prepare("SELECT 1 FROM institution_api_task_events WHERE task_id='startup'").get(),
        undefined);
    } finally {
      reader.close();
    }
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('P1-2 effectiveSceneBinding 规范化真实路径且 AbortError 不被吞掉', async () => {
  const root = await realTempDir('institution-q4-binding-');
  try {
    const fs = await import('node:fs/promises');
    const real = await fs.realpath(root);
    const store = new SceneConfigStore(root);
    await store.initialize();
    const project = join(real, 'project');
    await fs.mkdir(project);
    const alias = join(real, 'alias');
    await fs.symlink(project, alias);
    const saved = store.read();
    await store.save({...saved.config, scenes: {...saved.config.scenes,
      'institution-message': {directory: alias,
        executor: {type: 'skill', name: 'institution-log-query'}},
    }}, saved.revision);
    const binding = effectiveSceneBinding(store, 'institution-message');
    assert.equal(binding.binding.directory, nativeRealpath.native(project),
      '软链目录必须规范化为 realpath.native 真实路径');

    // 手工编辑配置指向非目录路径时，必须在绑定读取阶段明确拒绝。
    const file = join(real, 'not-a-directory.txt');
    await fs.writeFile(file, 'x');
    const fileAlias = join(real, 'file-alias');
    await fs.symlink(file, fileAlias);
    const config = store.read().config;
    const institutionScene = config.scenes['institution-message'];
    assert.ok(institutionScene);
    institutionScene.directory = fileAlias;
    await fs.writeFile(store.file, JSON.stringify(config), 'utf8');
    assert.throws(
      () => effectiveSceneBinding(store, 'institution-message'),
      (error: unknown) => error instanceof AuthProblem && error.code === 'SCENE_DIRECTORY_INVALID',
    );

    const aborted = new AbortController();
    aborted.abort();
    const client = {skill: {list: async () => ({location: {directory: real}, data: [
      {id: 's1', name: 'institution-log-query'},
    ]})}} as unknown as NativeClient;
    await assert.rejects(
      () => resolveSceneSkill(client, real, 'institution-log-query', {
        profile: 'institution', signal: aborted.signal, retryDelaysMs: [1, 1], maxAttempts: 3,
      }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('P1-3 启动故障按来源分类，接入概览反映 OM02 实际配置', () => {
  assert.equal(startupFailureCheckName('INSTITUTION_SKILL_NOT_CONFIGURED'), 'execution-config');
  assert.equal(startupFailureCheckName('OPENCODE_HTTP_503'), 'execution-config');
  assert.equal(startupFailureCheckName('SQLITE_BUSY'), 'sqlite-lease');
  assert.equal(startupFailureCheckName('INSTITUTION_API_DB_PATH_INVALID'), 'sqlite-lease');
  assert.equal(startupFailureCheckName('INSTITUTION_API_DB_ALREADY_IN_USE'), 'sqlite-lease');
  assert.equal(startupFailureCheckName('INSTITUTION_API_DB_WORKSPACE_CONFLICT'), 'sqlite-lease');
  assert.equal(startupFailureCheckName('UNKNOWN_STARTUP_ERROR'), 'startup');
});

test('P1-3 usageAdmin 反映 OM02 实际认证模式与来源白名单', async () => {
  const fixture = await makeFixture();
  try {
    const none = fixture.service.usageAdmin({
      portMode: 'compatibility', authMode: 'none', restrictedPort: null,
      bindHost: '0.0.0.0', allowedSources: [], serviceToken: null,
      sharedPortIsolated: false, requireHttps: false, tlsProxyIps: [],
    });
    assert.equal(none.authMode, 'NONE');
    assert.equal(none.platformIdentityVerified, false);
    assert.equal(none.platformAllowlistEnabled, false);

    const secured = fixture.service.usageAdmin({
      portMode: 'restricted', authMode: 'service-token', restrictedPort: 4188,
      bindHost: '127.0.0.1', allowedSources: ['10.0.0.1'], serviceToken: 'x'.repeat(20),
      sharedPortIsolated: true, requireHttps: true, tlsProxyIps: ['127.0.0.1'],
    });
    assert.equal(secured.authMode, 'SERVICE_TOKEN');
    assert.equal(secured.platformIdentityVerified, true);
    assert.equal(secured.platformAllowlistEnabled, true);
  } finally {
    fixture.service.close();
    await fixture.dispose();
  }
});

test('P1-3 禁用模式下不监听受限端口', {timeout: 15000}, async () => {
  const root = await realTempDir('institution-q4-disabled-');
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as {port: number}).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const env = {...process.env,
    HARNESS_INSTITUTION_API_ENABLED: '0',
    HARNESS_INSTITUTION_API_DB_PATH: join(root, 'tasks.sqlite'),
    HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
    HARNESS_INSTITUTION_API_PORT: String(port),
    HARNESS_INSTITUTION_API_ALLOWED_IPS: '127.0.0.1',
  };
  const app = Fastify();
  const sceneConfig = new SceneConfigStore(root);
  await sceneConfig.initialize();
  const connection = async () => ({}) as unknown as NativeClient;
  const execution = new ExecutionRegistry([], connection, {
    workspace: root, singleServiceIdentity: 'single:' + 'd'.repeat(64),
  });
  try {
    await registerInstitutionIntegration(app, {
      workspace: root, sceneConfig, sceneAccess: new SceneAccessStore(root),
      auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
    }, {clientId: 'platform-b', databasePath: join(root, 'tasks.sqlite')},
    {enabled: false, mode: 'isolated'}, {accessEnv: env});
    await app.ready();
    // 禁用模式下受限端口必须空闲：能成功绑定即证明未监听 B 平台接口。
    await new Promise<void>((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve());
      });
    });
  } finally {
    await app.close();
    await rm(root, {recursive: true, force: true});
  }
});
