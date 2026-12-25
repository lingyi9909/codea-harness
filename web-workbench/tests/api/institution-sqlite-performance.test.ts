import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {INSTITUTION_LIMITS} from '../../apps/server/src/institution/constants.ts';

async function makeStore() {
  const root = await realTempDir('api01-sqlite-');
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const db = join(root, 'tasks.sqlite');
  const store = new InstitutionTaskStore(db, workspace, {scheduleCleanup: false});
  return {root, workspace, db, store};
}

test('API01 created_at 时间索引生效，GET 与只读查询不再执行全局 DELETE', {timeout: 15000}, async () => {
  const {root, db, store} = await makeStore();
  try {
    const writer = new DatabaseSync(db);
    const now = Date.now();
    writer.exec('BEGIN');
    const insert = writer.prepare(
      "INSERT INTO institution_api_tasks (id,client_id,user_hash,request_id,payload_hash,day,msg_sn,status,created_at,updated_at) " +
      "VALUES (?,?,?,?,?,?,?,'SUCCEEDED',?,?)",
    );
    for (let i = 0; i < 5000; i++) {
      insert.run('id-' + i, 'platform-b', 'hash-' + i, 'req-' + i, 'ph', '2026-01-01', '000001', now - i * 1000, now);
    }
    writer.exec('COMMIT');
    const plan = writer.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM institution_api_tasks WHERE created_at<?',
    ).all(now - INSTITUTION_LIMITS.RETENTION_MS) as Array<{detail: string}>;
    assert.ok(plan.some(row => row.detail.includes('ix_institution_api_tasks_created')),
      'expired lookup must hit the created_at index: ' + JSON.stringify(plan));

    // 另一连接持有写事务时，纯 SELECT 应在 WAL 下立即可读；
    // 若 GET 仍执行全局 DELETE，会在此处遇到写锁冲突或明显超时。
    writer.exec('BEGIN IMMEDIATE');
    const start = Date.now();
    try {
      assert.ok(store.get('platform-b', 'hash-10', 'id-10'));
      assert.equal(store.listAdmin(undefined, undefined, 0).total >= 5000, true);
      assert.ok(store.groupsAdmin(undefined, 0).total >= 5000);
      assert.ok(store.detailAdmin('id-10'));
      assert.ok(store.usageAdmin().users.length >= 1);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
    assert.ok(Date.now() - start < 1000, 'read-only queries must not wait on a foreign write transaction');
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('API01 七天边界、分批清理、级联事件与独立待回收记录', {timeout: 15000}, async () => {
  const {root, db, store} = await makeStore();
  let reopened: InstitutionTaskStore | undefined;
  try {
    const now = Date.now();
    const cutoff = now - INSTITUTION_LIMITS.RETENTION_MS;
    const writer = new DatabaseSync(db);
    const insert = writer.prepare(
      "INSERT INTO institution_api_tasks (id,client_id,user_hash,request_id,payload_hash,day,msg_sn,session_id,status,created_at,updated_at) " +
      "VALUES (?,?,?,?,?,?,?,?,'SUCCEEDED',?,?)",
    );
    insert.run('expired-1', 'platform-b', 'h-expired', 'req-expired', 'ph', '2026-01-01', '000001', 'native-expired', now, now);
    insert.run('boundary', 'platform-b', 'h-boundary', 'req-boundary', 'ph', '2026-01-01', '000002', 'native-boundary', cutoff + 5000, now);
    insert.run('fresh', 'platform-b', 'h-fresh', 'req-fresh', 'ph', '2026-01-01', '000003', 'native-fresh', now, now);
    writer.prepare("INSERT INTO institution_api_task_events(task_id,at,level,event_type) VALUES (?,?,'INFO','TASK_SUCCEEDED')")
      .run('expired-1', now);
    writer.close();

    // 重开仓储以触发存量待回收关联回填，再模拟超过 7 天有效期。
    store.close();
    reopened = new InstitutionTaskStore(db, join(root, 'project'), {scheduleCleanup: false});
    assert.equal(reopened.cleanupCandidates().some(item => item.taskId === 'expired-1'), true);
    const update = new DatabaseSync(db);
    update.prepare('UPDATE institution_api_tasks SET created_at=? WHERE id=?').run(cutoff - 1, 'expired-1');
    update.close();

    // 后续断言统一使用重开后的仓储实例。
    assert.equal(reopened.pruneExpiredBatch(cutoff, 1), 1, 'batch limit must be respected');
    assert.equal(reopened.pruneExpiredBatch(cutoff, 1), 0, 'only rows strictly older than cutoff are deleted');
    const check = new DatabaseSync(db);
    assert.equal(check.prepare('SELECT 1 FROM institution_api_tasks WHERE id=?').get('expired-1'), undefined);
    assert.ok(check.prepare('SELECT 1 FROM institution_api_tasks WHERE id=?').get('boundary'));
    assert.ok(check.prepare('SELECT 1 FROM institution_api_tasks WHERE id=?').get('fresh'));
    assert.equal(check.prepare('SELECT 1 FROM institution_api_task_events WHERE task_id=?').get('expired-1'), undefined,
      'associated diagnostic events must cascade-delete');
    assert.ok(check.prepare('SELECT 1 FROM institution_api_session_cleanup WHERE task_id=?').get('expired-1'),
      'cleanup association must survive task deletion');
    check.close();
  } finally {
    reopened?.close();
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('API01 过期幂等键按单行删除后允许新请求，未过期幂等键继续复用', {timeout: 15000}, async () => {
  const {root, db, store} = await makeStore();
  try {
    const now = Date.now();
    const cutoff = now - INSTITUTION_LIMITS.RETENTION_MS;
    const first = store.create('platform-b', 'hash-1', 'req-1', '2026-01-01', '000123', 'gw-1');
    assert.equal(first.created, true);
    const reused = store.create('platform-b', 'hash-1', 'req-1', '2026-01-01', '000123', 'gw-1');
    assert.equal(reused.created, false);
    assert.equal(reused.row.id, first.row.id);

    const writer = new DatabaseSync(db);
    writer.prepare('UPDATE institution_api_tasks SET created_at=? WHERE id=?').run(cutoff - 1000, first.row.id);
    writer.close();
    const recreated = store.create('platform-b', 'hash-1', 'req-1', '2026-01-01', '000123', 'gw-1');
    assert.equal(recreated.created, true, 'expired idempotency key must not block a new request');
    assert.notEqual(recreated.row.id, first.row.id);
    const check = new DatabaseSync(db);
    assert.equal(check.prepare('SELECT 1 FROM institution_api_tasks WHERE id=?').get(first.row.id), undefined);
    check.close();
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('API01 5 万条任务下 GET 平均耗时显著低于旧版扫描基线', {timeout: 30000}, async () => {
  const {root, db, store} = await makeStore();
  try {
    const writer = new DatabaseSync(db);
    const now = Date.now();
    writer.exec('BEGIN');
    const insert = writer.prepare(
      "INSERT INTO institution_api_tasks (id,client_id,user_hash,request_id,payload_hash,day,msg_sn,status,created_at,updated_at) " +
      "VALUES (?,?,?,?,?,?,?,'SUCCEEDED',?,?)",
    );
    for (let i = 0; i < 50000; i++) {
      insert.run('id-' + i, 'platform-b', 'hash-' + i, 'req-' + i, 'ph', '2026-01-01', '000001', now, now);
    }
    writer.exec('COMMIT');
    writer.close();

    const start = performance.now();
    for (let i = 0; i < 150; i++) {
      assert.ok(store.get('platform-b', 'hash-' + i, 'id-' + i));
    }
    const avgMs = (performance.now() - start) / 150;
    // 基线为 SCAN + DELETE 平均 2.675 ms；索引只读应至少快 5 倍。
    assert.ok(avgMs < 0.5, 'indexed read-only get must be faster than baseline 2.675 ms, got ' + avgMs.toFixed(4));
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('P0-6 超过七天但未物理清理的行在所有查询侧与领取侧均不可见', {timeout: 15000}, async () => {
  const {root, db, store} = await makeStore();
  try {
    const fresh = store.create('platform-b', 'h-fresh', 'req-fresh', '2026-12-25', '000001', 'gw');
    const stale = store.create('platform-b', 'h-stale', 'req-stale', '2026-12-25', '000002', 'gw');
    const writer = new DatabaseSync(db);
    writer.prepare('UPDATE institution_api_tasks SET created_at=? WHERE id=?')
      .run(Date.now() - INSTITUTION_LIMITS.RETENTION_MS - 1000, stale.row.id);
    writer.close();
    // 过期行仍物理存在（尚未到 15 分钟分批清理窗口）。
    const check = new DatabaseSync(db, {readOnly: true});
    assert.ok(check.prepare('SELECT 1 FROM institution_api_tasks WHERE id=?').get(stale.row.id));
    check.close();

    assert.equal(store.get('platform-b', 'h-stale', stale.row.id), undefined);
    assert.ok(store.get('platform-b', 'h-fresh', fresh.row.id));
    assert.equal(store.byId(stale.row.id), undefined);
    assert.equal(store.listAdmin(undefined, undefined, 0).total, 1);
    assert.equal(store.groupsAdmin(undefined, 0).total, 1);
    assert.equal(store.usageAdmin().users.length, 1);
    assert.throws(() => store.detailAdmin(stale.row.id));
    assert.equal(store.take('any-fingerprint')?.id, fresh.row.id);
    assert.equal(store.take('any-fingerprint'), undefined);
    assert.equal(store.queuedTaskIds().includes(stale.row.id), false);
    assert.equal(store.hasQueued(), false);
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});
