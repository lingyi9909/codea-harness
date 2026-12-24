/**
 * macOS 临时目录路径兼容性专项测试（R9 / 审核补充场景）。
 *
 * 背景：macOS 的 os.tmpdir() 通常返回 /var/folders/...，其真实路径为
 * /private/var/folders/...。如果工作台配置、场景绑定、执行目录注册和 SQLite 租约
 * 对同一目录使用不同规范化形式，可能出现假性目录不符或目录禁止错误。
 *
 * 本测试用符号链接别名模拟该差异，验证：
 * 1. 启动前置检查与 SQLite 租约按真实路径归一化，不因别名失败；
 * 2. 场景绑定与执行目录注册在同一真实目录下保持一致；
 * 3. 完整任务创建、Skill 发现、Prompt 投递与成功结论链路可用。
 */
import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore, type TaskRow} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {checkInstitutionPrerequisites} from '../../apps/server/src/institution/startup.ts';
import {computeRecoveryFingerprint} from '../../apps/server/src/institution/recovery.ts';
import {applyToolPolicy} from '../../apps/server/src/scene-access.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

const skillName = 'institution-log-query';

test('macOS /var -> /private/var 风格的临时目录别名不影响机构任务全链路', async () => {
  const root = await realTempDir('institution-macos-path-');
  const aliasDir = join(root, 'var-alias');
  const canonicalProject = join(root, 'real-project');
  const aliasProject = join(aliasDir, 'project');
  await mkdir(canonicalProject, {recursive: true});
  await mkdir(aliasDir, {recursive: true});
  await symlink(canonicalProject, aliasProject, 'dir');
  const canonical = await realpath(canonicalProject);

  const sceneConfig = new SceneConfigStore(aliasProject);
  await sceneConfig.initialize();
  const current = sceneConfig.read();
  await sceneConfig.save({
    ...current.config,
    scenes: {
      ...current.config.scenes,
      'institution-message': {directory: canonical, executor: {type: 'skill', name: skillName}},
    },
  }, current.revision);

  const native: Record<string, any> = {
    skill: {list: async ({location}: {location: {directory: string}}) => {
      assert.equal(location.directory, canonical);
      return {location, data: [{id: 'skill-id', name: skillName}]};
    }},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input: Record<string, unknown>) => ({
        id: 'native-session-path-compat',
        location: input.location,
        permissions: input.permissions,
        metadata: input.metadata,
      }),
      prompt: async () => ({id: 'accepted'}),
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
    },
    message: {list: async () => ({data: [
      {id: 'tool-call', type: 'assistant', finish: 'tool-calls', time: {completed: Date.now()},
        content: [{type: 'tool', tool: 'dbhub_execute_sql', callID: 'call-1', state: {status: 'success'}}]},
      {id: 'answer', type: 'assistant', finish: 'stop', time: {completed: Date.now()},
        content: [{type: 'text', text: '实际排查结果'}]},
    ]})},
    permission: {list: async () => []},
  };
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const sceneAccess = new SceneAccessStore(aliasProject);
  const execution = new ExecutionRegistry([], connection, {
    workspace: canonical,
    singleServiceIdentity: 'single:' + 'f'.repeat(64),
  });
  const db = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(db, aliasProject, {scheduleCleanup: false});
  const service = new InstitutionIntegration(
    {clientId: 'platform-b', databasePath: db},
    {workspace: aliasProject, sceneConfig, sceneAccess, auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection},
    tasks,
  );
  try {
    const checks = checkInstitutionPrerequisites(
      {clientId: 'platform-b', databasePath: db},
      {workspace: aliasProject, sceneConfig, sceneAccess, auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection},
    );
    assert.ok(checks.every(check => check.status !== 'FAILED'), JSON.stringify(checks));
    assert.equal(checks.find(check => check.name === 'workspace')?.detail, canonical);
    const fingerprint = computeRecoveryFingerprint({
      clientId: 'platform-b',
      workspace: aliasProject,
      bindingDirectory: canonical,
      executorType: 'skill',
      executorName: skillName,
      modelProviderID: 'private',
      modelId: 'kimi',
      skillId: 'skill-id',
      permissions: applyToolPolicy(execution.permissions(), sceneAccess.policy('institution-message')),
      allowInstitutionShell: execution.institutionShellEnabled(),
    });
    await service.recover({awaitDispatched: true});
    const created = service.create('user-hash', 'req-macos-path', '2026-12-24', 'PRIVATE_SN', 'gateway-service', 'customer-001');
    const stored = tasks.get('platform-b', 'user-hash', created.data.taskId);
    assert.equal(stored?.fingerprint, fingerprint);
    const deadline = Date.now() + 6000;
    let row: TaskRow | undefined = stored;
    while (row && ['QUEUED', 'RUNNING'].includes(row.status) && Date.now() < deadline) {
      await delay(30);
      row = tasks.get('platform-b', 'user-hash', created.data.taskId);
    }
    assert.equal(row?.status, 'SUCCEEDED', JSON.stringify(row));
    assert.equal(row?.error_code, null);
    assert.equal(row?.result_text, '实际排查结果');
  } finally {
    service.close();
    tasks.close();
    await rm(root, {recursive: true, force: true});
  }
});
