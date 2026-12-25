/**
 * API06 服务重启恢复与 API07 启动检查、故障隔离专项测试。
 *
 * 覆盖的关键边界：
 * 1. 领取未投递（CLAIMED）恢复排队，沿用原任务 ID，单次投递；
 * 2. 可能已投递（DISPATCHED）只读核对原 Session，绝不重发 Prompt；
 * 3. 原 Session 404 / 身份不符 / 配置指纹漂移 / 七天过期 / 旧库无指纹的安全降级；
 * 4. 优雅关闭保留可恢复阶段，无首个 HTTP 请求也完成恢复；
 * 5. 启动期 SQLite 租约冲突在 isolated 模式仅隔离机构模块，strict 模式启动失败；
 * 6. 纯页面实例（HARNESS_INSTITUTION_API_ENABLED=0）不抢租约，共享端口未隔离需明确报告。
 */
import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import Fastify, {type FastifyInstance} from 'fastify';
import {AuthProblem,LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {applyToolPolicy} from '../../apps/server/src/scene-access.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {registerInstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {computeRecoveryFingerprint} from '../../apps/server/src/institution/recovery.ts';
import {RECOVERY_PHASE, STARTUP_MODE} from '../../apps/server/src/institution/startup.ts';
import {INSTITUTION_ERROR_CODE,INSTITUTION_LIMITS,institutionDigest} from '../../apps/server/src/institution/constants.ts';
import {createApp} from '../../apps/server/src/app.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

const API_ROOT = '/api/v1/integrations/institution/investigations';

type NativeSession = {
  id: string;
  location: {directory: string};
  permissions: unknown;
  metadata: Record<string, unknown>;
};

type FixtureOptions = {
  /** 覆盖 session.get 的行为，用于模拟 404 或身份不符。 */
  sessionGet?: (sessionID: string) => Promise<unknown>;
  /** 覆盖 message.list 的返回，用于模拟恢复时的最终结论。 */
  messages?: (sessionID: string) => unknown[];
  /** 禁用成功查询证据，用于验证恢复对账不会误判成功。 */
  omitQueryEvidence?: boolean;
};

type Fixture = {
  root: string;
  db: string;
  workspace: string;
  sceneConfig: SceneConfigStore;
  sceneAccess: SceneAccessStore;
  execution: ExecutionRegistry;
  native: Record<string, any>;
  connection: () => Promise<any>;
  fingerprint: string;
  calls: {create: number; prompt: number; get: string[]};
  sessions: Map<string, NativeSession>;
  dispose: () => Promise<void>;
};

function finalMessages(taskId: string, omitQueryEvidence = false): unknown[] {
  return [
    ...(omitQueryEvidence ? [] : [
      {id: 'query-' + taskId, type: 'assistant', finish: 'tool-calls', time: {completed: Date.now()},
        content: [{type: 'tool', tool: 'dbhub_execute_sql', callID: 'call-1', state: {status: 'success'}}]},
    ]),
    {id: 'answer-' + taskId, type: 'assistant', finish: 'stop', time: {completed: Date.now()},
      content: [{type: 'text', text: '恢复对账得到的报文排查结论'}]},
  ];
}

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const root = await realTempDir('institution-recovery-');
  const db = join(root, 'tasks.sqlite');
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const current = sceneConfig.read();
  await sceneConfig.save({
    version: 1,
    scenes: {
      ...current.config.scenes,
      'institution-message': {directory: workspace, executor: {type: 'skill', name: 'institution-log-query'}},
    },
  }, current.revision);
  const sceneAccess = new SceneAccessStore(workspace);
  const calls = {create: 0, prompt: 0, get: [] as string[]};
  const sessions = new Map<string, NativeSession>();
  const native: Record<string, any> = {
    skill: {list: async () => ({location: {directory: workspace},
      data: [{id: 'skill-id', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input: Record<string, unknown>) => {
        calls.create++;
        const created: NativeSession = {
          id: 'native-' + (calls.create + 1),
          location: input.location as {directory: string},
          permissions: input.permissions,
          metadata: (input.metadata ?? {}) as Record<string, unknown>,
        };
        sessions.set(created.id, created);
        return created;
      },
      get: async ({sessionID}: {sessionID: string}) => {
        calls.get.push(sessionID);
        if (options.sessionGet) {
          return options.sessionGet(sessionID);
        }
        return sessions.get(sessionID);
      },
      prompt: async (input: {sessionID: string}) => {
        calls.prompt++;
        sessions.set(input.sessionID, {
          id: input.sessionID,
          location: {directory: workspace},
          permissions: undefined,
          metadata: {harnessIntegration: 'platform-b', harnessOwner: ''},
        });
        return {id: 'submitted'};
      },
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
    },
    message: {list: async ({sessionID}: {sessionID: string}) => ({
      data: options.messages ? options.messages(sessionID) : finalMessages(sessionID, options.omitQueryEvidence),
    })},
    permission: {list: async () => []},
  };
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], connection, {
    workspace,
    singleServiceIdentity: 'single:' + 'f'.repeat(64),
  });
  const fingerprint = computeRecoveryFingerprint({
    clientId: 'platform-b',
    workspace,
    bindingDirectory: workspace,
    executorType: 'skill',
    executorName: 'institution-log-query',
    modelProviderID: 'private',
    modelId: 'kimi',
    skillId: 'skill-id',
    permissions: applyToolPolicy(execution.permissions(), sceneAccess.policy('institution-message')),
    allowInstitutionShell: execution.institutionShellEnabled(),
  });
  return {
    root, db, workspace, sceneConfig, sceneAccess, execution, native, connection, fingerprint, calls, sessions,
    dispose: () => rm(root, {recursive: true, force: true}),
  };
}

function makeService(fixture: Fixture, store: InstitutionTaskStore): InstitutionIntegration {
  return new InstitutionIntegration(
    {clientId: 'platform-b', databasePath: fixture.db},
    {
      workspace: fixture.workspace,
      sceneConfig: fixture.sceneConfig,
      sceneAccess: fixture.sceneAccess,
      auth: new LocalAuth('unused', 4176),
      execution: fixture.execution,
      nativeConnection: fixture.connection,
    },
    store,
  );
}

function makeDeps(fixture: Fixture) {
  return {
    workspace: fixture.workspace,
    sceneConfig: fixture.sceneConfig,
    sceneAccess: fixture.sceneAccess,
    auth: new LocalAuth('unused', 4176),
    execution: fixture.execution,
    nativeConnection: fixture.connection,
  };
}

/** 与 createApp 的错误响应保持一致，便于在独立 Fastify 实例上断言业务错误码。 */
function withProblemHandler(app: FastifyInstance): FastifyInstance {
  app.setErrorHandler((error, _req, reply) => {
    const problem = error instanceof AuthProblem ? error : null;
    reply.status(problem?.status ?? 503).send({error: {code: problem?.code ?? 'SERVICE_UNAVAILABLE'}});
  });
  return app;
}

async function waitForTerminal(store: InstitutionTaskStore, taskId: string, timeoutMs = 8000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = store.get('platform-b', 'user-hash', taskId);
    if (row && ['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(row.status)) {
      return row.status;
    }
    await delay(30);
  }
  throw new Error('TASK_DID_NOT_REACH_TERMINAL');
}

test('CLAIMED task before Prompt delivery is restored to QUEUED with the same task ID and delivered once', async () => {
  const fixture = await createFixture();
  try {
    let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const created = store.create('platform-b', 'user-hash', 'req-claimed', '2026-11-25', '000123', 'gateway-01');
    // 模拟领取成功但尚未创建 Session/投递 Prompt 时进程退出。
    const claimed = store.take(fixture.fingerprint);
    assert.equal(claimed?.id, created.row.id);
    assert.equal(claimed?.delivery_stage, 'CLAIMED');
    store.close();

    store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: true});
      assert.equal(summary.queuedRestored, 1);
      assert.equal(summary.dispatchedScheduled, 0);
      const finalStatus = await waitForTerminal(store, created.row.id);
      assert.equal(finalStatus, 'SUCCEEDED');
      assert.equal(fixture.calls.prompt, 1, 'restored task must deliver Prompt exactly once');
      assert.equal(fixture.calls.create, 1);
      assert.equal(store.listAdmin(undefined, undefined, 0).items.length, 1, 'no duplicate business task');
      assert.equal(store.get('platform-b', 'user-hash', created.row.id)?.result_text, '恢复对账得到的报文排查结论');
    } finally {
      service.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('R4 创建后从未调用 take() 的真实排队任务重启后凭入队指纹恢复并仅投递一次', async () => {
  const fixture = await createFixture();
  try {
    let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    // 入队时即持久化有效配置指纹，进程在 take() 之前退出。
    const created = store.create('platform-b', 'user-hash', 'req-never-taken',
      '2026-11-25', '000125', 'gateway-01', undefined, fixture.fingerprint);
    assert.equal(created.row.fingerprint, fixture.fingerprint);
    assert.equal(created.row.status, 'QUEUED');
    store.close();

    store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: true});
      assert.equal(summary.queuedRestored, 1);
      assert.equal(summary.unknownUnverifiable, 0);
      assert.equal(await waitForTerminal(store, created.row.id), 'SUCCEEDED');
      assert.equal(fixture.calls.create, 1);
      assert.equal(fixture.calls.prompt, 1);
      assert.equal(fixture.calls.get.length, 0, '未投递任务恢复排队后按正常流程执行，无需 DISPATCHED 对账');
    } finally {
      service.close();
      store.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('R5 满并发恢复完成后无需新增请求即继续消费队列，且恢复名额先于新任务计数', async () => {
  const fixture = await createFixture();
  let releaseGate: (() => void) | undefined;
  const gate = new Promise<void>(resolve => {releaseGate = resolve;});
  try {
    let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    store.setConcurrency(3);
    const dispatchedIds: string[] = [];
    const dispatchedSessionIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const created = store.create('platform-b', 'user-hash', 'req-recovered-' + i,
        '2026-11-25', '0002' + i, 'gateway-01', undefined, fixture.fingerprint);
      store.take(fixture.fingerprint);
      const nativeId = 'recovered-session-' + i;
      store.session(created.row.id, nativeId);
      fixture.sessions.set(nativeId, {
        id: nativeId,
        location: {directory: fixture.workspace},
        permissions: undefined,
        metadata: {harnessOwner: created.row.id, harnessIntegration: 'platform-b'},
      });
      dispatchedIds.push(created.row.id);
      dispatchedSessionIds.push(nativeId);
    }
    const queued = store.create('platform-b', 'user-hash', 'req-queued-after-recovery',
      '2026-11-25', '000299', 'gateway-01', undefined, fixture.fingerprint);
    // 三个恢复对账阻塞在只读快照上，占满 maxConcurrency=3。
    const recoveredSet = new Set(dispatchedSessionIds);
    fixture.native.message.list = async ({sessionID}: {sessionID: string}) => {
      if (recoveredSet.has(sessionID)) {
        await gate;
      }
      return {data: finalMessages(sessionID)};
    };
    store.close();

    store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: false});
      assert.equal(summary.dispatchedScheduled, 3);
      // 等待三个恢复对账进入只读快照，确认并发名额已全部被恢复占用。
      const waitStart = Date.now();
      while (fixture.calls.get.length < 3 && Date.now() - waitStart < 4000) {
        await delay(20);
      }
      assert.equal(fixture.calls.get.length, 3);
      await delay(120);
      assert.equal(store.get('platform-b', 'user-hash', queued.row.id)?.status, 'QUEUED');
      assert.equal(fixture.calls.create, 0, '恢复名额必须先于新任务计数');

      releaseGate?.();
      // 全程无任何新的 B 平台请求；恢复名额释放后必须自动补位消费队列。
      assert.equal(await waitForTerminal(store, queued.row.id, 8000), 'SUCCEEDED');
      for (const id of dispatchedIds) {
        assert.equal(await waitForTerminal(store, id, 8000), 'SUCCEEDED');
      }
      assert.equal(fixture.calls.create, 1);
      assert.equal(fixture.calls.prompt, 1);
    } finally {
      releaseGate?.();
      service.close();
      store.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('DISPATCHED task is reconciled read-only against the original Session and never re-prompts', async () => {
  const fixture = await createFixture();
  try {
    let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const created = store.create('platform-b', 'user-hash', 'req-dispatched', '2026-11-25', '000123', 'gateway-01');
    const claimed = store.take(fixture.fingerprint);
    assert.ok(claimed);
    // 原 Session 已创建并落盘可能已投递阶段；模拟投递瞬间崩溃。
    store.session(created.row.id, 'existing-native-session');
    fixture.sessions.set('existing-native-session', {
      id: 'existing-native-session',
      location: {directory: fixture.workspace},
      permissions: undefined,
      metadata: {harnessOwner: created.row.id, harnessIntegration: 'platform-b'},
    });
    store.close();

    store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: true});
      assert.equal(summary.dispatchedScheduled, 1);
      assert.deepEqual(fixture.calls.get, ['existing-native-session']);
      assert.equal(fixture.calls.create, 0, 'must not create a second native Session');
      assert.equal(fixture.calls.prompt, 0, 'must not resend Prompt for a possibly dispatched task');
      assert.equal(store.get('platform-b', 'user-hash', created.row.id)?.status, 'SUCCEEDED');
    } finally {
      service.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('DISPATCHED reconciliation fails closed to UNKNOWN on 404 or owner mismatch without resending Prompt', async () => {
  for (const mode of ['not-found', 'owner-mismatch'] as const) {
    const fixture = await createFixture({
      sessionGet: async (sessionID: string) => {
        if (mode === 'not-found') {
          throw new AuthProblem(502, 'OPENCODE_HTTP_404');
        }
        return {id: sessionID, metadata: {harnessOwner: 'another-task', harnessIntegration: 'platform-b'}};
      },
    });
    try {
      const store = new InstitutionTaskStore(fixture.db, fixture.workspace,
        {autoReconcile: false, scheduleCleanup: false});
      const created = store.create('platform-b', 'user-hash', 'req-' + mode, '2026-11-25', '000123', 'gateway-01');
      const claimed = store.take(fixture.fingerprint);
      assert.ok(claimed);
      store.session(created.row.id, 'existing-native-session');
      const service = makeService(fixture, store);
      try {
        await service.recover({awaitDispatched: true});
        const row = store.get('platform-b', 'user-hash', created.row.id);
        assert.equal(row?.status, 'UNKNOWN');
        assert.equal(row?.error_code, INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
        assert.equal(fixture.calls.prompt, 0);
        assert.equal(fixture.calls.create, 0);
      } finally {
        service.close();
      }
    } finally {
      await fixture.dispose();
    }
  }
});

test('fingerprint drift fails CLAIMED recovery and keeps DISPATCHED recovery UNKNOWN without Prompt', async () => {
  const fixture = await createFixture();
  try {
    const store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const claimedRow = store.create('platform-b', 'user-hash', 'req-drift-claimed', '2026-11-25', '000123', 'gateway-01');
    store.take('stale-fingerprint');
    const dispatchedRow = store.create('platform-b', 'user-hash', 'req-drift-dispatched', '2026-11-25', '000124', 'gateway-01');
    store.take('stale-fingerprint');
    store.session(dispatchedRow.row.id, 'existing-native-session');
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: true});
      assert.equal(summary.failedDrift, 2);
      assert.equal(store.get('platform-b', 'user-hash', claimedRow.row.id)?.status, 'FAILED');
      assert.equal(store.get('platform-b', 'user-hash', claimedRow.row.id)?.error_code,
        INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
      assert.equal(store.get('platform-b', 'user-hash', dispatchedRow.row.id)?.status, 'UNKNOWN');
      assert.equal(store.get('platform-b', 'user-hash', dispatchedRow.row.id)?.error_code,
        INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
      assert.equal(fixture.calls.prompt, 0);
      assert.equal(fixture.calls.create, 0);
    } finally {
      service.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('expired recoverable tasks and legacy rows without fingerprint never replay Prompt', async () => {
  const fixture = await createFixture();
  try {
    const store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const expired = store.create('platform-b', 'user-hash', 'req-expired', '2026-11-25', '000123', 'gateway-01');
    store.take(fixture.fingerprint);
    const legacy = store.create('platform-b', 'user-hash', 'req-legacy', '2026-11-25', '000124', 'gateway-01');
    // 旧库没有投递阶段与指纹，直接处于 RUNNING。
    const raw = store as unknown as {db: {prepare: (sql: string) => {run: (...args: unknown[]) => unknown}}};
    raw.db.prepare('UPDATE institution_api_tasks SET created_at=?,status=\'RUNNING\' WHERE id=?')
      .run(Date.now() - INSTITUTION_LIMITS.RETENTION_MS - 1000, expired.row.id);
    raw.db.prepare('UPDATE institution_api_tasks SET status=\'RUNNING\' WHERE id=?').run(legacy.row.id);
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: true});
      assert.equal(summary.failedExpired, 1);
      assert.equal(summary.unknownUnverifiable, 1);
      // P0-6：过期但未物理清理的行对 GET 不可见，直接读库核验恢复落库结果。
      assert.equal(store.get('platform-b', 'user-hash', expired.row.id), undefined);
      const rawReader = store as unknown as {db: {prepare: (sql: string) => {get: (...args: unknown[]) => any}}};
      const expiredRow = rawReader.db.prepare('SELECT status,error_code FROM institution_api_tasks WHERE id=?')
        .get(expired.row.id);
      assert.equal(expiredRow.status, 'FAILED');
      assert.equal(expiredRow.error_code, INSTITUTION_ERROR_CODE.RECOVERY_EXPIRED);
      assert.equal(store.get('platform-b', 'user-hash', legacy.row.id)?.status, 'UNKNOWN');
      assert.equal(store.get('platform-b', 'user-hash', legacy.row.id)?.error_code,
        INSTITUTION_ERROR_CODE.RECOVERY_UNVERIFIABLE);
      assert.equal(fixture.calls.prompt, 0);
    } finally {
      service.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('graceful close preserves recoverable stage and startup recovery works without any HTTP request', async () => {
  const fixture = await createFixture();
  const oldKeys = ['HARNESS_INSTITUTION_API_DB_PATH', 'HARNESS_INSTITUTION_API_ENABLED'] as const;
  const saved = Object.fromEntries(oldKeys.map(key => [key, process.env[key]]));
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    process.env.HARNESS_INSTITUTION_API_DB_PATH = fixture.db;
    process.env.HARNESS_INSTITUTION_API_ENABLED = '1';
    const userHash = institutionDigest(JSON.stringify(['platform-b', 'customer-01']));
    const store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const created = store.create('platform-b', userHash, 'req-graceful', '2026-11-25', '000123', 'gateway-01');
    store.take(fixture.fingerprint);
    const first = makeService(fixture, store);
    first.close();
    // 优雅关闭保留 RUNNING/CLAIMED；启动恢复前不得处于 UNKNOWN。
    const inspect = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    assert.equal(inspect.get('platform-b', userHash, created.row.id)?.status, 'RUNNING',
      'graceful shutdown must not overwrite recoverable RUNNING with UNKNOWN');
    inspect.close();

    app = await createApp({
      localOnly: true,
      workspace: fixture.workspace,
      auth: new LocalAuth('unused', 4176),
      execution: fixture.execution,
      nativeConnection: fixture.connection,
    });
    // 不发起任何创建请求，只用只读查单确认启动恢复已完成并投递一次 Prompt。
    let finalStatus = 'RUNNING';
    const start = Date.now();
    while (Date.now() - start < 8000 && finalStatus === 'RUNNING') {
      const response: {statusCode: number; body: string; json: () => any} = await app.inject({
        url: API_ROOT + '/' + created.row.id,
        headers: {'x-workbench-user-id': 'customer-01'},
      });
      assert.equal(response.statusCode, 200, response.body);
      finalStatus = response.json().data.status;
      if (finalStatus === 'RUNNING' || finalStatus === 'QUEUED') {
        await delay(30);
      }
    }
    assert.equal(finalStatus, 'SUCCEEDED');
    assert.equal(fixture.calls.prompt, 1);
  } finally {
    await app?.close();
    for (const key of oldKeys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    await fixture.dispose();
  }
});

test('startup lease conflict isolates institution routes in isolated mode and fails in strict mode', async () => {
  const fixture = await createFixture();
  try {
    // 占用租约，模拟同一 SQLite 上已有存活实例。
    const holder = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const localAuth = {
      isLocal: () => true,
      origin: () => true,
      session: () => ({scope: 'local', ownerId: 'local:editor', profile: {name: 'zhangzhanhui'}}),
      mutation: () => ({scope: 'local', ownerId: 'local:editor', profile: {name: 'zhangzhanhui'}}),
    } as unknown as LocalAuth;
    const deps = {...makeDeps(fixture), auth: localAuth};
    const cfg = {clientId: 'platform-b', databasePath: fixture.db};
    try {
      const isolated = withProblemHandler(Fastify());
      try {
        await registerInstitutionIntegration(isolated, deps, cfg,
          {enabled: true, mode: STARTUP_MODE.ISOLATED});
        const rejected = await isolated.inject({
          method: 'POST',
          url: API_ROOT,
          headers: {'x-workbench-user-id': 'customer-01'},
          payload: {date: '2026-11-25', msgSn: '000123', requestId: 'req-conflict', gatewayServiceName: 'gateway-01'},
        });
        assert.equal(rejected.statusCode, 503);
        assert.equal(rejected.json().error.code, 'INSTITUTION_API_DB_ALREADY_IN_USE');
        const health = await isolated.inject({url: '/api/v1/institution-startup-health'});
        assert.equal(health.statusCode, 200);
        assert.equal(health.json().data.ok, false);
        assert.equal(health.json().data.errorCode, 'INSTITUTION_API_DB_ALREADY_IN_USE');
        assert.equal(health.json().data.sharedPortIsolated, false);
        assert.ok(health.json().data.checks.some(
          (check: {name: string; detail?: string}) => check.name === 'api-port-isolation' &&
            check.detail === 'SHARED_PORT_NOT_ISOLATED'));
      } finally {
        await isolated.close();
      }
      const strict = Fastify();
      try {
        await assert.rejects(
          registerInstitutionIntegration(strict, deps, cfg, {enabled: true, mode: STARTUP_MODE.STRICT}),
          /INSTITUTION_API_DB_ALREADY_IN_USE/,
        );
      } finally {
        await strict.close();
      }
      const disabled = withProblemHandler(Fastify());
      try {
        await registerInstitutionIntegration(disabled, deps, cfg, {enabled: false, mode: STARTUP_MODE.ISOLATED});
        const rejected = await disabled.inject({
          method: 'POST',
          url: API_ROOT,
          headers: {'x-workbench-user-id': 'customer-01'},
          payload: {date: '2026-11-25', msgSn: '000123', requestId: 'req-disabled', gatewayServiceName: 'gateway-01'},
        });
        assert.equal(rejected.statusCode, 503);
        assert.equal(rejected.json().error.code, 'INSTITUTION_MODULE_UNAVAILABLE');
        const health = await disabled.inject({url: '/api/v1/institution-startup-health'});
        assert.equal(health.json().data.enabled, false);
      } finally {
        await disabled.close();
      }
    } finally {
      holder.close();
    }
    // 禁用模式不应创建 SQLite 文件；禁用阶段由上方独立 app 验证。
    const disabledDb = join(fixture.root, 'disabled.sqlite');
    const disabledCheck = Fastify();
    try {
      await registerInstitutionIntegration(disabledCheck,
        {...makeDeps(fixture), auth: localAuth},
        {clientId: 'platform-b', databasePath: disabledDb},
        {enabled: false, mode: STARTUP_MODE.ISOLATED});
      assert.equal(existsSync(disabledDb), false, 'pure page instance must not acquire SQLite lease');
    } finally {
      await disabledCheck.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('R5 恢复阶段交互状态读取失败不得凭快照误判成功', async () => {
  for (const mode of ['form-list-failed', 'permission-list-failed'] as const) {
    const fixture = await createFixture();
    try {
      let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
        {autoReconcile: false, scheduleCleanup: false});
      const created = store.create('platform-b', 'user-hash', 'req-interaction-' + mode,
        '2026-11-25', '000310', 'gateway-01', undefined, fixture.fingerprint);
      store.take(fixture.fingerprint);
      const nativeId = 'interaction-session-' + mode;
      store.session(created.row.id, nativeId);
      fixture.sessions.set(nativeId, {
        id: nativeId,
        location: {directory: fixture.workspace},
        permissions: undefined,
        metadata: {harnessOwner: created.row.id, harnessIntegration: 'platform-b'},
      });
      if (mode === 'form-list-failed') {
        fixture.native.session.form = {list: async () => {throw new Error('FORM_LIST_UNAVAILABLE');}};
      } else {
        fixture.native.permission.list = async () => {throw new Error('PERMISSION_LIST_UNAVAILABLE');};
      }
      store.close();
      // 仅剩 300ms 到期，避免测试等待完整 10 分钟窗口。
      const Database = (await import('node:sqlite')).DatabaseSync;
      const writer = new Database(fixture.db);
      try {
        writer.prepare('UPDATE institution_api_tasks SET prompt_sent_at=? WHERE id=?')
          .run(Date.now() - INSTITUTION_LIMITS.EXECUTION_TIMEOUT_MS + 300, created.row.id);
      } finally {
        writer.close();
      }

      store = new InstitutionTaskStore(fixture.db, fixture.workspace,
        {autoReconcile: false, scheduleCleanup: false});
      const service = makeService(fixture, store);
      try {
        await service.recover({awaitDispatched: true});
        const final = store.get('platform-b', 'user-hash', created.row.id);
        assert.equal(final?.status, 'UNKNOWN', mode);
        assert.notEqual(final?.error_code, null, mode);
        assert.equal(fixture.calls.prompt, 0, '恢复对账绝不重发 Prompt');
      } finally {
        service.close();
        store.close();
      }
    } finally {
      await fixture.dispose();
    }
  }
});

test('R5 恢复健康区分扫描完成、Session 对账中与全部对账完成', async () => {
  const fixture = await createFixture();
  try {
    const store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const created = store.create('platform-b', 'user-hash', 'req-recovery-phase',
      '2026-11-25', '000312', 'gateway-01', undefined, fixture.fingerprint);
    store.take(fixture.fingerprint);
    const nativeId = 'recovery-phase-session';
    store.session(created.row.id, nativeId);
    fixture.sessions.set(nativeId, {
      id: nativeId,
      location: {directory: fixture.workspace},
      permissions: undefined,
      metadata: {harnessOwner: created.row.id, harnessIntegration: 'platform-b'},
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalMessageList = fixture.native.message.list;
    fixture.native.message.list = async (input: {sessionID: string}) => {
      await gate;
      return originalMessageList(input);
    };

    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: false});
      assert.equal(summary.scanCompleted, true);
      assert.equal(summary.phase, RECOVERY_PHASE.RECONCILING_SESSIONS);
      assert.equal(service.getRecoveryPhase(), RECOVERY_PHASE.RECONCILING_SESSIONS);
      const base = {
        enabled: true, ok: true, mode: STARTUP_MODE.ISOLATED,
        recoveryCompleted: true, recoveryPhase: RECOVERY_PHASE.COMPLETE,
        checks: [], errorCode: null, sharedPortIsolated: true,
      };
      const inProgress = service.startupHealth(base);
      assert.equal(inProgress.recoveryCompleted, false);
      assert.equal(inProgress.ok, false);
      assert.equal(inProgress.checks.find(check => check.name === 'recovery')?.detail,
        'SESSION_RECONCILIATION_IN_PROGRESS');
      release?.();
      await summary.completion;
      assert.equal(service.getRecoveryPhase(), RECOVERY_PHASE.COMPLETE);
      const completed = service.startupHealth(base);
      assert.equal(completed.recoveryCompleted, true);
      assert.equal(completed.checks.find(check => check.name === 'recovery')?.detail,
        'RECONCILIATION_COMPLETE');
    } finally {
      release?.();
      service.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('R3 恢复阶段 active 且有权限请求时复用中断确认，停止不可确认保留占位并运行期安全释放', async () => {
  const fixture = await createFixture();
  try {
    let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const created = store.create('platform-b', 'user-hash', 'req-r3-interrupt',
      '2026-11-25', '000311', 'gateway-01', undefined, fixture.fingerprint);
    store.take(fixture.fingerprint);
    const nativeId = 'r3-interrupt-session';
    store.session(created.row.id, nativeId);
    fixture.sessions.set(nativeId, {
      id: nativeId,
      location: {directory: fixture.workspace},
      permissions: undefined,
      metadata: {harnessOwner: created.row.id, harnessIntegration: 'platform-b'},
    });
    let active = true;
    let interruptCalls = 0;
    fixture.native.session.interrupt = async () => {
      interruptCalls++;
      return {interrupted: true};
    };
    fixture.native.session.active = async () => active ? {[nativeId]: {}} : {};
    fixture.native.permission.list = async () => active
      ? [{id: 'perm-r3', sessionID: nativeId, action: 'execute'}]
      : [];
    fixture.native.message.list = async () => ({data: []});
    store.close();

    // 仅剩 400ms 到期，确保复核后能快速结束原 Session 对账。
    const Database = (await import('node:sqlite')).DatabaseSync;
    const writer = new Database(fixture.db);
    try {
      writer.prepare('UPDATE institution_api_tasks SET prompt_sent_at=? WHERE id=?')
        .run(Date.now() - INSTITUTION_LIMITS.EXECUTION_TIMEOUT_MS + 400, created.row.id);
    } finally {
      writer.close();
    }

    store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const service = makeService(fixture, store);
    try {
      await service.recover({awaitDispatched: true});
      assert.ok(interruptCalls >= 1, '恢复阶段 active + 权限请求必须实际调用 interrupt');
      assert.equal(store.byId(created.row.id)?.status, 'RUNNING', '停止不可确认时不得直接写 FAILED');
      assert.equal(service.unconfirmedStops.size, 1);

      await service.recheckUnconfirmedStops();
      assert.equal(store.byId(created.row.id)?.status, 'RUNNING', '仍活跃时必须保留安全占位');

      active = false;
      await service.recheckUnconfirmedStops();
      assert.equal(service.unconfirmedStops.size, 0, '确认停止后应安全释放并发占位');
      assert.ok(['FAILED', 'UNKNOWN', 'SUCCEEDED'].includes(store.byId(created.row.id)?.status ?? ''));
      assert.equal(fixture.calls.prompt, 0, '恢复路径绝不重发 Prompt');
    } finally {
      service.close();
      store.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('R13 指纹 v2 升级兼容：旧版 v1 指纹安全失败且 skillId 变化触发漂移', async () => {
  const fixture = await createFixture();
  try {
    // 显式构造 v1（无版本号、无 skillId）历史开发态指纹，与当前 v2 不一致。
    const legacyV1Fingerprint = institutionDigest(JSON.stringify([
      'platform-b', fixture.workspace, fixture.workspace, 'skill', 'institution-log-query',
      'private', 'kimi',
      applyToolPolicy(fixture.execution.permissions(), fixture.sceneAccess.policy('institution-message')),
      fixture.execution.institutionShellEnabled(),
    ]));
    assert.notEqual(legacyV1Fingerprint, fixture.fingerprint);
    assert.notEqual(
      computeRecoveryFingerprint({
        clientId: 'platform-b', workspace: fixture.workspace, bindingDirectory: fixture.workspace,
        executorType: 'skill', executorName: 'institution-log-query',
        modelProviderID: 'private', modelId: 'kimi', skillId: 'another-skill-id',
        permissions: applyToolPolicy(fixture.execution.permissions(),
          fixture.sceneAccess.policy('institution-message')),
        allowInstitutionShell: fixture.execution.institutionShellEnabled(),
      }),
      fixture.fingerprint,
      'v2 指纹必须覆盖实际投递的 skillId',
    );

    let store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const claimed = store.create('platform-b', 'user-hash', 'req-v1-claimed',
      '2026-11-25', '000401', 'gateway-01', undefined, legacyV1Fingerprint);
    store.take(legacyV1Fingerprint);
    const dispatched = store.create('platform-b', 'user-hash', 'req-v1-dispatched',
      '2026-11-25', '000402', 'gateway-01', undefined, legacyV1Fingerprint);
    store.take(legacyV1Fingerprint);
    const nativeId = 'v1-existing-session';
    store.session(dispatched.row.id, nativeId);
    fixture.sessions.set(nativeId, {
      id: nativeId, location: {directory: fixture.workspace}, permissions: undefined,
      metadata: {harnessOwner: dispatched.row.id, harnessIntegration: 'platform-b'},
    });
    store.close();

    store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const service = makeService(fixture, store);
    try {
      const summary = await service.recover({awaitDispatched: true});
      assert.equal(summary.failedDrift, 2);
      assert.equal(store.get('platform-b', 'user-hash', claimed.row.id)?.status, 'FAILED');
      assert.equal(store.get('platform-b', 'user-hash', claimed.row.id)?.error_code,
        INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
      assert.equal(store.get('platform-b', 'user-hash', dispatched.row.id)?.status, 'UNKNOWN');
      assert.equal(store.get('platform-b', 'user-hash', dispatched.row.id)?.error_code,
        INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
      assert.equal(fixture.calls.create, 0, 'v1 升级不得按新配置重放 Session');
      assert.equal(fixture.calls.prompt, 0, 'v1 升级不得重投 Prompt');
    } finally {
      service.close();
      store.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('DISPATCHED recovery without business query evidence stays UNKNOWN instead of false SUCCEEDED', async () => {
  const fixture = await createFixture({omitQueryEvidence: true});
  try {
    const store = new InstitutionTaskStore(fixture.db, fixture.workspace,
      {autoReconcile: false, scheduleCleanup: false});
    const created = store.create('platform-b', 'user-hash', 'req-no-evidence', '2026-11-25', '000123', 'gateway-01');
    store.take(fixture.fingerprint);
    store.session(created.row.id, 'existing-native-session');
    fixture.sessions.set('existing-native-session', {
      id: 'existing-native-session',
      location: {directory: fixture.workspace},
      permissions: undefined,
      metadata: {harnessOwner: created.row.id, harnessIntegration: 'platform-b'},
    });
    const service = makeService(fixture, store);
    try {
      await service.recover({awaitDispatched: true});
      const row = store.get('platform-b', 'user-hash', created.row.id);
      assert.equal(row?.status, 'UNKNOWN');
      assert.equal(row?.result_text, null);
      assert.equal(fixture.calls.prompt, 0);
    } finally {
      service.close();
    }
  } finally {
    await fixture.dispose();
  }
});
