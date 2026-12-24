/**
 * OM02 机构接口访问边界专项测试。
 *
 * 覆盖：
 * 1. 兼容模式保持 V1 共享端口直连，健康检查明确报告共享端口尚未隔离；
 * 2. 受限模式在独立端口仅开放创建与查询，网页端口不再暴露 B 路由；
 * 3. 来源 IP 白名单（含 CIDR）与服务令牌鉴权，拒绝普通 LAN 客户端；
 * 4. 新旧路径跨端口查回同一任务，共用幂等域与租约，不重复投递 Prompt；
 * 5. 配置缺失、端口冲突、暂停模式的显式行为；
 * 6. R8：服务令牌场景强制 HTTPS 传输，仅信任受控 TLS 终止代理的转发头。
 */
import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {createApp} from '../../apps/server/src/app.ts';
import {
  INSTITUTION_AUTH_MODE,
  INSTITUTION_PORT_MODE,
  institutionAccessConfig,
  isAllowedInstitutionSource,
} from '../../apps/server/src/institution/access-config.ts';
import {createRestrictedInstitutionApp} from '../../apps/server/src/institution/public-routes.ts';
import {API_ROOT} from '../../apps/server/src/institution/request-contract.ts';
import type {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type Fixture = {
  root: string;
  db: string;
  workspace: string;
  sceneConfig: SceneConfigStore;
  sceneAccess: SceneAccessStore;
  execution: ExecutionRegistry;
  connection: () => Promise<any>;
  calls: {prompt: number; create: number};
  dispose: () => Promise<void>;
};

async function createFixture(): Promise<Fixture> {
  const root = await realTempDir('institution-access-');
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
  const calls = {prompt: 0, create: 0};
  const native = {
    skill: {list: async () => ({location: {directory: workspace},
      data: [{id: 'skill-id', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input: Record<string, unknown>) => {
        calls.create++;
        return {id: 'native-' + calls.create, location: input.location, permissions: input.permissions};
      },
      prompt: async () => {
        calls.prompt++;
        return {id: 'submitted'};
      },
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
    },
    message: {list: async () => ({data: [
      {id: 'tool-done', type: 'assistant', finish: 'tool-calls', time: {completed: Date.now()},
        content: [{type: 'tool', tool: 'dbhub_execute_sql', callID: 'call-ok', state: {status: 'success'}}]},
      {id: 'answer', type: 'assistant', finish: 'stop', time: {completed: Date.now()},
        content: [{type: 'text', text: '机构报文排查结论'}]},
    ]})},
    permission: {list: async () => []},
  };
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], connection, {
    workspace,
    singleServiceIdentity: 'single:' + 'f'.repeat(64),
  });
  return {
    root, db, workspace, sceneConfig, sceneAccess, execution, connection, calls,
    dispose: () => rm(root, {recursive: true, force: true}),
  };
}

const BODY = {date: '2026-11-25', msgSn: '000123', requestId: 'req-access-1', gatewayServiceName: 'gateway-01'};
const HEADERS = {'x-workbench-user-id': 'customer-01', host: '10.10.40.50:4176'};

function setEnv(fixture: Fixture, values: Record<string, string>): () => void {
  const keys = [
    'HARNESS_INSTITUTION_API_DB_PATH',
    'HARNESS_INSTITUTION_API_PORT_MODE',
    'HARNESS_INSTITUTION_API_PORT',
    'HARNESS_INSTITUTION_API_BIND',
    'HARNESS_INSTITUTION_API_ALLOWED_IPS',
    'HARNESS_INSTITUTION_API_AUTH_MODE',
    'HARNESS_INSTITUTION_API_SERVICE_TOKEN',
    'HARNESS_INSTITUTION_API_STARTUP_MODE',
    'HARNESS_INSTITUTION_API_ENABLED',
  ];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.HARNESS_INSTITUTION_API_DB_PATH = fixture.db;
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value;
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  };
}

async function createBApp(fixture: Fixture) {
  return createApp({
    localOnly: true,
    workspace: fixture.workspace,
    auth: new LocalAuth('unused', 4176),
    execution: fixture.execution,
    nativeConnection: fixture.connection,
  });
}

test('access config enforces explicit restricted port and source policy', () => {
  const compat = institutionAccessConfig({});
  assert.equal(compat.portMode, INSTITUTION_PORT_MODE.COMPATIBILITY);
  assert.equal(compat.sharedPortIsolated, false);
  assert.throws(() => institutionAccessConfig({HARNESS_INSTITUTION_API_PORT_MODE: 'invalid'}),
    /PORT_MODE_INVALID/);
  assert.throws(() => institutionAccessConfig({HARNESS_INSTITUTION_API_PORT_MODE: 'restricted'}),
    /PORT_REQUIRED/);
  assert.throws(() => institutionAccessConfig({
    HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
    HARNESS_INSTITUTION_API_PORT: '4188',
  }), /SOURCE_POLICY_REQUIRED/);
  assert.throws(() => institutionAccessConfig({
    HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
    HARNESS_INSTITUTION_API_PORT: '99',
    HARNESS_INSTITUTION_API_ALLOWED_IPS: '10.10.0.1',
  }), /PORT_REQUIRED/);
  assert.throws(() => institutionAccessConfig({
    HARNESS_INSTITUTION_API_AUTH_MODE: 'service-token',
    HARNESS_INSTITUTION_API_SERVICE_TOKEN: 'short',
  }), /SERVICE_TOKEN_REQUIRED/);
  const restricted = institutionAccessConfig({
    HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
    HARNESS_INSTITUTION_API_PORT: '4188',
    HARNESS_INSTITUTION_API_ALLOWED_IPS: '10.10.20.0/24, 192.168.1.10',
    HARNESS_INSTITUTION_API_AUTH_MODE: 'service-token',
    HARNESS_INSTITUTION_API_SERVICE_TOKEN: 'SYNTH_SERVICE_TOKEN_FOR_TEST_ONLY',
    HARNESS_INSTITUTION_API_TLS_PROXY_IPS: '10.10.30.5',
  });
  assert.equal(restricted.sharedPortIsolated, true);
  assert.equal(restricted.requireHttps, true);
  assert.equal(restricted.restrictedPort, 4188);
  assert.deepEqual(restricted.allowedSources, ['10.10.20.0/24', '192.168.1.10']);
  assert.equal(isAllowedInstitutionSource('10.10.20.31', restricted.allowedSources), true);
  assert.equal(isAllowedInstitutionSource('::ffff:192.168.1.10', restricted.allowedSources), true);
  assert.equal(isAllowedInstitutionSource('10.10.21.31', restricted.allowedSources), false);
});

test('R8 service token mode enforces HTTPS via trusted TLS proxy only', () => {
  const tokenEnv = {
    HARNESS_INSTITUTION_API_AUTH_MODE: 'service-token',
    HARNESS_INSTITUTION_API_SERVICE_TOKEN: 'SYNTH_SERVICE_TOKEN_FOR_TEST_ONLY',
  };
  // 缺少 TLS 代理时显式拒绝启动，禁止明文 Bearer 令牌下发。
  assert.throws(() => institutionAccessConfig(tokenEnv), /INSTITUTION_API_TLS_PROXY_REQUIRED/);
  assert.throws(() => institutionAccessConfig({
    ...tokenEnv,
    HARNESS_INSTITUTION_API_TLS_PROXY_IPS: 'not-an-ip',
  }), /INSTITUTION_API_TLS_PROXY_IPS_INVALID/);
  const secure = institutionAccessConfig({
    ...tokenEnv,
    HARNESS_INSTITUTION_API_TLS_PROXY_IPS: '10.10.30.5, 10.10.40.0/24',
  });
  assert.equal(secure.requireHttps, true);
  assert.deepEqual(secure.tlsProxyIps, ['10.10.30.5', '10.10.40.0/24']);
  // 不能通过 REQUIRE_HTTPS=0 降级已启用的服务令牌保护。
  assert.equal(institutionAccessConfig({
    ...tokenEnv,
    HARNESS_INSTITUTION_API_REQUIRE_HTTPS: '0',
    HARNESS_INSTITUTION_API_TLS_PROXY_IPS: '10.10.30.5',
  }).requireHttps, true);
  // 无令牌场景也可显式开启 HTTPS 保护。
  assert.equal(institutionAccessConfig({
    HARNESS_INSTITUTION_API_REQUIRE_HTTPS: '1',
    HARNESS_INSTITUTION_API_TLS_PROXY_IPS: '10.10.30.5',
  }).requireHttps, true);
  assert.throws(() => institutionAccessConfig({HARNESS_INSTITUTION_API_REQUIRE_HTTPS: 'yes'}),
    /INSTITUTION_API_REQUIRE_HTTPS_INVALID/);
});

test('compatibility mode keeps V1 shared port routes and reports shared port not isolated', async () => {
  const fixture = await createFixture();
  const restore = setEnv(fixture, {HARNESS_INSTITUTION_API_PORT_MODE: 'compatibility'});
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createBApp(fixture);
    const created = await app.inject({method: 'POST', url: API_ROOT, headers: HEADERS, payload: BODY});
    assert.equal(created.statusCode, 202, created.body);
    const taskId = created.json().data.taskId;
    const fetched = await app.inject({url: API_ROOT + '/' + taskId, headers: HEADERS});
    assert.equal(fetched.statusCode, 200, fetched.body);
    const adminAuth = {
      isLocal: () => true,
      origin: () => true,
      session: () => ({scope: 'local', ownerId: 'local:editor', profile: {name: 'zhangzhanhui'}}),
    } as unknown as LocalAuth;
    const {registerInstitutionIntegration} = await import('../../apps/server/src/institution-integration.ts');
    const Fastify = (await import('fastify')).default;
    const probe = Fastify();
    try {
      await registerInstitutionIntegration(probe, {
        workspace: fixture.workspace,
        sceneConfig: fixture.sceneConfig,
        sceneAccess: fixture.sceneAccess,
        auth: adminAuth,
        execution: fixture.execution,
        nativeConnection: fixture.connection,
      }, {clientId: 'platform-b', databasePath: fixture.db});
      const health = await probe.inject({url: '/api/v1/institution-startup-health'});
      assert.equal(health.json().data.sharedPortIsolated, false);
      assert.ok(health.json().data.checks.some(
        (check: {name: string; detail?: string}) => check.name === 'api-port-isolation' &&
          check.detail === 'SHARED_PORT_NOT_ISOLATED'));
    } finally {
      await probe.close();
    }
  } finally {
    await app?.close();
    restore();
    await fixture.dispose();
  }
});

test('restricted port serves only B create/query, blocks ordinary LAN clients and shares the same manager', async () => {
  const fixture = await createFixture();
  const restore = setEnv(fixture, {
    HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
    HARNESS_INSTITUTION_API_PORT: '4191',
    HARNESS_INSTITUTION_API_BIND: '127.0.0.1',
    HARNESS_INSTITUTION_API_ALLOWED_IPS: '127.0.0.1',
  });
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createBApp(fixture);
    await app.ready();
    // 网页端口不再提供 B 平台两条路由。
    const oldCreate = await app.inject({method: 'POST', url: API_ROOT, headers: HEADERS, payload: BODY});
    assert.equal(oldCreate.statusCode, 404);
    const oldGet = await app.inject({url: API_ROOT + '/00000000-0000-4000-8000-000000000000', headers: HEADERS});
    assert.equal(oldGet.statusCode, 404);
    // 独立受限端口可通过授权来源创建与查询。
    const createResponse = await fetch('http://127.0.0.1:4191' + API_ROOT, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-workbench-user-id': 'customer-01'},
      body: JSON.stringify(BODY),
    });
    assert.equal(createResponse.status, 202);
    const taskId = (await createResponse.json() as any).data.taskId;
    const getResponse = await fetch('http://127.0.0.1:4191' + API_ROOT + '/' + taskId, {
      headers: {'x-workbench-user-id': 'customer-01'},
    });
    assert.equal(getResponse.status, 200);
    // 受限端口不提供管理接口、嵌入页或静态页面。
    const adminProbe = await fetch('http://127.0.0.1:4191/api/v1/institution-tasks');
    assert.equal(adminProbe.status, 404);
    const embedProbe = await fetch('http://127.0.0.1:4191/embed/institution-message');
    assert.equal(embedProbe.status, 404);
    // 来源白名单拒绝普通 LAN 客户端；服务令牌模式另行校验。
    const fakeManager = {} as InstitutionIntegration;
    const guarded = createRestrictedInstitutionApp(() => fakeManager, {
      portMode: 'restricted',
      authMode: 'none',
      restrictedPort: 4191,
      bindHost: '127.0.0.1',
      allowedSources: ['10.10.20.0/24'],
      serviceToken: null,
      sharedPortIsolated: true,
      requireHttps: false,
      tlsProxyIps: [],
    });
    try {
      const lan = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.30.9',
        headers: {'x-workbench-user-id': 'customer-01'}, payload: BODY});
      assert.equal(lan.statusCode, 403);
      assert.equal(lan.json().error.code, 'INSTITUTION_SOURCE_FORBIDDEN');
      const allowed = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.20.7',
        headers: {'x-workbench-user-id': 'customer-01'}, payload: BODY});
      // fakeManager 没有 create 方法，能到达业务处理即说明来源准入通过。
      assert.notEqual(allowed.statusCode, 403);
    } finally {
      await guarded.close();
    }
  } finally {
    await app?.close();
    restore();
    await fixture.dispose();
  }
});

test('restricted port supports service token auth over HTTPS and rejects missing or wrong credentials', async () => {
  const fakeManager = {} as InstitutionIntegration;
  const guarded = createRestrictedInstitutionApp(() => fakeManager, {
    portMode: 'restricted',
    authMode: INSTITUTION_AUTH_MODE.SERVICE_TOKEN,
    restrictedPort: 4192,
    bindHost: '127.0.0.1',
    allowedSources: ['10.10.20.0/24', '10.10.30.5'],
    serviceToken: 'SYNTH_SERVICE_TOKEN_FOR_TEST_ONLY',
    sharedPortIsolated: true,
    requireHttps: true,
    tlsProxyIps: ['10.10.30.5'],
  });
  const httpsHeaders = {'x-forwarded-proto': 'https'};
  try {
    // R8：携带有效令牌但走明文 HTTP 时，必须在鉴权前被拒绝。
    const plainHttp = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.20.7',
      headers: {'x-workbench-user-id': 'customer-01',
        authorization: 'Bearer SYNTH_SERVICE_TOKEN_FOR_TEST_ONLY'}, payload: BODY});
    assert.equal(plainHttp.statusCode, 403);
    assert.equal(plainHttp.json().error.code, 'INSTITUTION_HTTPS_REQUIRED');
    // 不可信对端伪造 X-Forwarded-Proto: https 无效。
    const forgedProto = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.20.7',
      headers: {...httpsHeaders, 'x-workbench-user-id': 'customer-01',
        authorization: 'Bearer SYNTH_SERVICE_TOKEN_FOR_TEST_ONLY'}, payload: BODY});
    assert.equal(forgedProto.statusCode, 403);
    assert.equal(forgedProto.json().error.code, 'INSTITUTION_HTTPS_REQUIRED');
    const noToken = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.30.5',
      headers: {...httpsHeaders, 'x-workbench-user-id': 'customer-01'}, payload: BODY});
    assert.equal(noToken.statusCode, 401);
    assert.equal(noToken.json().error.code, 'INSTITUTION_SERVICE_AUTH_REQUIRED');
    const wrongToken = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.30.5',
      headers: {...httpsHeaders, 'x-workbench-user-id': 'customer-01',
        authorization: 'Bearer SYNTH_WRONG_TOKEN_12345'}, payload: BODY});
    assert.equal(wrongToken.statusCode, 401);
    const ok = await guarded.inject({method: 'POST', url: API_ROOT, remoteAddress: '10.10.30.5',
      headers: {...httpsHeaders, 'x-workbench-user-id': 'customer-01',
        authorization: 'Bearer SYNTH_SERVICE_TOKEN_FOR_TEST_ONLY'}, payload: BODY});
    assert.notEqual(ok.statusCode, 401);
    assert.notEqual(ok.statusCode, 403);
  } finally {
    await guarded.close();
  }
});

test('old task is queryable across port switch with the same idempotency domain and no duplicate prompt', async () => {
  const fixture = await createFixture();
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    let restore = setEnv(fixture, {HARNESS_INSTITUTION_API_PORT_MODE: 'compatibility'});
    app = await createBApp(fixture);
    const created = await app.inject({method: 'POST', url: API_ROOT, headers: HEADERS, payload: BODY});
    assert.equal(created.statusCode, 202, created.body);
    const taskId = created.json().data.taskId;
    // 等待兼容模式下的任务完成，确保旧任务有查询结果。
    for (let i = 0; i < 60; i++) {
      const state = await app.inject({url: API_ROOT + '/' + taskId, headers: HEADERS});
      if (state.json().data.status === 'SUCCEEDED') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await app.close();
    restore();

    restore = setEnv(fixture, {
      HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
      HARNESS_INSTITUTION_API_PORT: '4193',
      HARNESS_INSTITUTION_API_BIND: '127.0.0.1',
      HARNESS_INSTITUTION_API_ALLOWED_IPS: '127.0.0.1',
    });
    app = await createBApp(fixture);
    await app.ready();
    const oldTask = await fetch('http://127.0.0.1:4193' + API_ROOT + '/' + taskId, {
      headers: {'x-workbench-user-id': 'customer-01'},
    });
    assert.equal(oldTask.status, 200);
    assert.equal((await oldTask.json() as any).data.taskId, taskId);
    const replay = await fetch('http://127.0.0.1:4193' + API_ROOT, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-workbench-user-id': 'customer-01'},
      body: JSON.stringify(BODY),
    });
    assert.equal(replay.status, 200, 'same requestId must reuse the original task');
    assert.equal((await replay.json() as any).data.taskId, taskId);
    const conflict = await fetch('http://127.0.0.1:4193' + API_ROOT, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-workbench-user-id': 'customer-01'},
      body: JSON.stringify({...BODY, gatewayServiceName: 'another-gateway'}),
    });
    assert.equal(conflict.status, 409);
    assert.equal(fixture.calls.prompt, 1, 'port switch must not redeliver the Prompt');
  } finally {
    await app?.close();
    await fixture.dispose();
  }
});

test('disabled port mode removes B routes and strict mode reports restricted port conflict explicitly', async () => {
  const {createServer} = await import('node:net');
  const fixture = await createFixture();
  let restore = setEnv(fixture, {HARNESS_INSTITUTION_API_PORT_MODE: 'disabled'});
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createBApp(fixture);
    const blocked = await app.inject({method: 'POST', url: API_ROOT, headers: HEADERS, payload: BODY});
    assert.equal(blocked.statusCode, 404);
  } finally {
    await app?.close();
    restore();
  }
  // 占用受限端口，验证端口冲突时隔离/严格两种启动策略。
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen({host: '127.0.0.1', port: 4194}, resolve);
  });
  try {
    restore = setEnv(fixture, {
      HARNESS_INSTITUTION_API_PORT_MODE: 'restricted',
      HARNESS_INSTITUTION_API_PORT: '4194',
      HARNESS_INSTITUTION_API_BIND: '127.0.0.1',
      HARNESS_INSTITUTION_API_ALLOWED_IPS: '127.0.0.1',
      HARNESS_INSTITUTION_API_STARTUP_MODE: 'strict',
    });
    const strictApp = await createBApp(fixture);
    try {
      await assert.rejects(async () => {
        await strictApp.ready();
      }, /INSTITUTION_API_PORT_CONFLICT/);
    } finally {
      await strictApp.close();
    }
    process.env.HARNESS_INSTITUTION_API_STARTUP_MODE = 'isolated';
    app = await createBApp(fixture);
    await app.ready();
    const oldRoute = await app.inject({method: 'POST', url: API_ROOT, headers: HEADERS, payload: BODY});
    assert.equal(oldRoute.statusCode, 404, 'port conflict must never fall back to shared port');
  } finally {
    await app?.close();
    restore();
    await new Promise<void>(resolve => blocker.close(() => resolve()));
    await fixture.dispose();
  }
});
