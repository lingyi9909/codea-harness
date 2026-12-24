import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthProblem} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {effectiveSceneBinding,resolveSceneSkill} from '../../apps/server/src/institution/skill-discovery.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type CatalogResponse = {location: {directory: string}; data: Array<{id: string; name: string}>};

function fakeClient(read: (attempt: number) => CatalogResponse | Promise<CatalogResponse>) {
  let attempt = 0;
  const client = {
    skill: {list: async () => read(++attempt)},
  };
  return {client: client as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>, getAttempts: () => attempt};
}

test('AG06 机构内置 chat 继承 message Skill，来源与实际绑定一致', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ag06-binding-')));
  try {
    const store = new SceneConfigStore(root);
    await store.initialize();
    const initial = store.read();
    await store.save({...initial.config, scenes: {...initial.config.scenes,
      message: {directory: root, executor: {type: 'skill', name: 'message-query'}},
    }}, initial.revision);
    const inherited = effectiveSceneBinding(store, 'institution-message');
    const message = effectiveSceneBinding(store, 'message');
    assert.equal(inherited.source, 'inherited-from-message');
    assert.deepEqual(inherited.binding.executor, message.binding.executor);
    assert.equal(inherited.binding.directory, message.binding.directory);

    const current = store.read();
    await store.save({...current.config, scenes: {...current.config.scenes,
      'institution-message': {directory: root, executor: {type: 'skill', name: 'institution-only'}},
    }}, current.revision);
    const explicit = effectiveSceneBinding(store, 'institution-message');
    assert.equal(explicit.source, 'configured');
    assert.equal(explicit.binding.executor.name, 'institution-only');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('AG06 统一重试：暂缺和临时故障有限重查，重名/空 ID/目录不符/4xx 立即失败', async () => {
  const directory = '/private/tmp/ag06-skill-dir';

  const recovered = fakeClient(attempt => ({
    location: {directory},
    data: attempt === 1 ? [] : [{id: 'skill-1', name: 'institution-log-query'}],
  }));
  const ok = await resolveSceneSkill(recovered.client, directory, 'institution-log-query', {
    profile: 'institution',
    retryDelaysMs: [1, 1],
    note: () => {},
  });
  assert.equal(ok.id, 'skill-1');
  assert.equal(ok.attempts, 2);
  assert.equal(recovered.getAttempts(), 2);

  const missing = fakeClient(() => ({location: {directory}, data: []}));
  await assert.rejects(
    () => resolveSceneSkill(missing.client, directory, 'institution-log-query', {
      profile: 'institution', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'INSTITUTION_SKILL_NOT_FOUND',
  );
  assert.equal(missing.getAttempts(), 3);

  const ambiguous = fakeClient(() => ({location: {directory},
    data: [{id: 'a', name: 'log-query'}, {id: 'b', name: 'log-query'}]}));
  await assert.rejects(
    () => resolveSceneSkill(ambiguous.client, directory, 'log-query', {
      profile: 'log-query', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'LOG_QUERY_SKILL_AMBIGUOUS',
  );
  assert.equal(ambiguous.getAttempts(), 1);

  const emptyId = fakeClient(() => ({location: {directory}, data: [{id: '', name: 'target'}]}));
  await assert.rejects(
    () => resolveSceneSkill(emptyId.client, directory, 'target', {
      profile: 'scene', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'SCENE_EXECUTOR_ID_INVALID',
  );
  assert.equal(emptyId.getAttempts(), 1);

  const wrongDirectory = fakeClient(() => ({location: {directory: directory + '/other'}, data: []}));
  await assert.rejects(
    () => resolveSceneSkill(wrongDirectory.client, directory, 'target', {
      profile: 'institution', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'INSTITUTION_SKILL_DIRECTORY_MISMATCH',
  );
  assert.equal(wrongDirectory.getAttempts(), 1);

  const rejected = fakeClient(() => {throw new AuthProblem(502, 'OPENCODE_HTTP_400');});
  await assert.rejects(
    () => resolveSceneSkill(rejected.client, directory, 'target', {
      profile: 'institution', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'OPENCODE_HTTP_400',
  );
  assert.equal(rejected.getAttempts(), 1);

  const persistent503 = fakeClient(() => {throw new AuthProblem(502, 'OPENCODE_HTTP_503');});
  await assert.rejects(
    () => resolveSceneSkill(persistent503.client, directory, 'target', {
      profile: 'institution', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'OPENCODE_HTTP_503',
  );
  assert.equal(persistent503.getAttempts(), 3);

  const page503 = fakeClient(() => {throw new AuthProblem(502, 'OPENCODE_HTTP_503');});
  await assert.rejects(
    () => resolveSceneSkill(page503.client, directory, 'log-query', {
      profile: 'log-query', retryDelaysMs: [1, 1],
    }),
    (error: unknown) => error instanceof AuthProblem && error.code === 'LOG_QUERY_CATALOG_UNAVAILABLE',
  );
  assert.equal(page503.getAttempts(), 3);
});

test('AG06 诊断只记录目录指纹，不暴露真实路径或 Skill 内容', async () => {
  const directory = '/private/tmp/private-institution-workspace';
  const notes: string[] = [];
  const client = fakeClient(() => ({location: {directory},
    data: [{id: 'secret-skill-id', name: 'institution-log-query'}]}));
  await resolveSceneSkill(client.client, directory, 'institution-log-query', {
    profile: 'institution', note: (event, level, detail) => notes.push(event + ':' + String(detail)),
  });
  const serialized = notes.join('\n');
  assert.ok(serialized.includes('SKILL_LOOKUP_RESULT'));
  assert.equal(serialized.includes(directory), false);
  assert.equal(serialized.includes('secret-skill-id'), false);
});

test('R7 Skill 不存在、匹配歧义、标识非法与目录不符返回不同错误码且页面均有文案', async () => {
  const directory = '/private/tmp/skill-error-directory';
  const expected = {
    institution: {
      NOT_FOUND: 'INSTITUTION_SKILL_NOT_FOUND',
      AMBIGUOUS: 'INSTITUTION_SKILL_AMBIGUOUS',
      ID_INVALID: 'INSTITUTION_SKILL_ID_INVALID',
      DIRECTORY_MISMATCH: 'INSTITUTION_SKILL_DIRECTORY_MISMATCH',
    },
    scene: {
      NOT_FOUND: 'SCENE_EXECUTOR_NOT_FOUND',
      AMBIGUOUS: 'SCENE_EXECUTOR_AMBIGUOUS',
      ID_INVALID: 'SCENE_EXECUTOR_ID_INVALID',
      DIRECTORY_MISMATCH: 'SCENE_EXECUTOR_DIRECTORY_MISMATCH',
    },
    'log-query': {
      NOT_FOUND: 'LOG_QUERY_SKILL_MISSING',
      AMBIGUOUS: 'LOG_QUERY_SKILL_AMBIGUOUS',
      ID_INVALID: 'LOG_QUERY_SKILL_ID_INVALID',
      DIRECTORY_MISMATCH: 'LOG_QUERY_SKILL_DIRECTORY_MISMATCH',
    },
  } as const;
  const catalogs = {
    NOT_FOUND: () => ({location: {directory}, data: []}),
    AMBIGUOUS: () => ({location: {directory}, data: [{id: 'a', name: 'target'}, {id: 'b', name: 'target'}]}),
    ID_INVALID: () => ({location: {directory}, data: [{id: '  ', name: 'target'}]}),
    DIRECTORY_MISMATCH: () => ({location: {directory: directory + '/other'}, data: []}),
  };
  const codes = new Set<string>();
  for (const [profile, cases] of Object.entries(expected)) {
    for (const [kind, code] of Object.entries(cases)) {
      const client = fakeClient(catalogs[kind as keyof typeof catalogs]);
      await assert.rejects(
        () => resolveSceneSkill(client.client, directory, 'target', {
          profile: profile as any, retryDelaysMs: [1, 1],
        }),
        (error: unknown) => error instanceof AuthProblem &&
          error.code === code && error.status === 409,
        profile + '/' + kind,
      );
      codes.add(code);
    }
  }
  const {readFile} = await import('node:fs/promises');
  const pageSources = await Promise.all([
    readFile(new URL('../../apps/web/src/InstitutionTaskManagementPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../apps/web/src/DirectChat.tsx', import.meta.url), 'utf8'),
  ]);
  for (const code of codes) {
    assert.ok(pageSources.some(source => source.includes(code + ':')),
      '页面缺少错误码文案：' + code);
  }
});
