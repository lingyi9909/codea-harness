/**
 * OM03 诊断日志敏感信息脱敏专项测试。
 *
 * 合成敏感值仅用于本测试，不代表真实凭证。验证范围：
 * - 嵌套对象、Error.stack、SQL 字符串、连接串、HTTP 头部、URL 查询参数；
 * - Authorization / Bearer / Cookie / password / token / secret 与连接串密码；
 * - 入库前脱敏（SQLite 原始 detail 字段不含敏感值），同时保留 SQL 结构、
 *   表名、错误码、分类和堆栈路径，确保管理员仍可排障。
 */
import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {redactDiagnosticText} from '../../apps/server/src/institution/diagnostic-redaction.ts';
import {decodeSafeFailure,encodeSafeFailure,makeSafeFailure} from '../../apps/server/src/institution-failure-diagnostics.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';

test('redacts Authorization, Bearer, Cookie, password, token and secret in nested errors and SQL', () => {
  const error = {
    type: 'ToolExecutionError',
    code: 'ETIMEDOUT',
    message: "SELECT * FROM account WHERE password='SYNTH_PASSWORD_1' AND api_token='SYNTH_TOKEN_1'",
    data: {
      headers: {
        Authorization: 'Bearer SYNTH_BEARER_1',
        Cookie: 'session=SYNTH_COOKIE_1; theme=dark',
      },
      nested: {client_secret: 'SYNTH_SECRET_1', url: 'https://mcp.local/query?access_token=SYNTH_QUERY_TOKEN_1&page=1'},
    },
  };
  const failure = makeSafeFailure(error, 'dbhub_execute_sql', 'call-redact-1', 'native-event');
  assert.equal(failure.category, 'TIMEOUT');
  assert.equal(failure.errorCode, 'ETIMEDOUT');
  assert.equal(failure.toolName, 'dbhub_execute_sql');
  const raw = failure.rawError ?? '';
  for (const secret of [
    'SYNTH_PASSWORD_1', 'SYNTH_TOKEN_1', 'SYNTH_BEARER_1',
    'SYNTH_COOKIE_1', 'SYNTH_SECRET_1', 'SYNTH_QUERY_TOKEN_1',
  ]) {
    assert.ok(!raw.includes(secret), 'secret must not appear in diagnostic text: ' + secret);
  }
  // 排障信息保留：SQL 结构、表名、字段名、头部名、错误码与查询非敏感参数。
  assert.ok(raw.includes('SELECT * FROM account'));
  assert.ok(raw.includes("password='[REDACTED]'"));
  assert.ok(raw.includes('Authorization'));
  assert.ok(raw.includes('Cookie'));
  assert.ok(raw.includes('ETIMEDOUT'));
  assert.ok(raw.includes('page=1'));
});

test('redacts stack traces and connection string passwords while preserving stack frames', () => {
  const exception = new Error('connect mysql://svc:SYNTH_DB_PASSWORD@10.10.3.22:3306/orders failed');
  exception.stack = 'Error: connect mysql://svc:SYNTH_DB_PASSWORD@10.10.3.22:3306/orders failed\n' +
    '    at DbHubClient.query (C:\\\\service\\\\dbhub.js:88:19)';
  const failure = decodeSafeFailure(
    encodeSafeFailure(exception, 'dbhub.query', 'call-redact-2', 'worker'),
  );
  assert.ok(failure);
  assert.ok(!failure.rawError?.includes('SYNTH_DB_PASSWORD'));
  assert.ok(failure.rawError?.includes('mysql://svc:[REDACTED]@10.10.3.22:3306/orders'));
  assert.ok(failure.rawError?.includes('dbhub.js:88:19'));
  assert.equal(failure.origin, 'worker');
});

test('redaction is idempotent and preserves error classification', () => {
  const once = redactDiagnosticText("Authorization: Bearer SYNTH_BEARER_2, password='SYNTH_PASSWORD_2'");
  assert.equal(redactDiagnosticText(once), once);
  assert.ok(!once.includes('SYNTH_BEARER_2'));
  assert.ok(!once.includes('SYNTH_PASSWORD_2'));
  const failure = makeSafeFailure({message: 'PERMISSION_DENIED for token=SYNTH_TOKEN_2'},
    'shell', 'call-redact-3', 'session-snapshot');
  assert.equal(failure.category, 'PERMISSION');
  assert.ok(!failure.rawError?.includes('SYNTH_TOKEN_2'));
});

test('task store redacts free-form diagnostic details before writing SQLite', async () => {
  const root = await realTempDir('institution-redaction-');
  const db = join(root, 'tasks.sqlite');
  const store = new InstitutionTaskStore(db, undefined, {scheduleCleanup: false});
  try {
    const created = store.create('platform-b', 'hash', 'req-redact', '2026-11-25', '000123', 'gateway-01');
    store.appendEvent(created.row.id, 'CUSTOM_DIAGNOSTIC', 'ERROR',
      'Authorization: Bearer SYNTH_STORED_BEARER, password="SYNTH_STORED_PASSWORD"');
    store.setStartupHealth('STARTUP_HEALTH_CHECK', 'WARN', 'cookie=SYNTH_STORED_COOKIE');
    const events = store.eventsAdmin(created.row.id, 0, 20);
    const detail = events.items.find(item => item.eventType === 'CUSTOM_DIAGNOSTIC')?.detail ?? '';
    assert.ok(!detail.includes('SYNTH_STORED_BEARER'));
    assert.ok(!detail.includes('SYNTH_STORED_PASSWORD'));
    assert.ok(detail.includes('[REDACTED]'));
    const health = store.getStartupHealth();
    assert.ok(health);
    assert.ok(!health.detail.includes('SYNTH_STORED_COOKIE'));
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('R6 多 Cookie、Authorization、Token、Password 实际 SQLite 落库无明文', async () => {
  const root = await realTempDir('institution-redaction-sqlite-');
  const db = join(root, 'tasks.sqlite');
  const store = new InstitutionTaskStore(db, undefined, {scheduleCleanup: false});
  const secrets = [
    'SYNTH_COOKIE_A1', 'SYNTH_COOKIE_B2', 'SYNTH_COOKIE_C3',
    'SYNTH_AUTH_TOKEN_4', 'SYNTH_BEARER_5', 'SYNTH_PASSWORD_6',
    'SYNTH_API_SECRET_7', 'SYNTH_DB_PASS_8',
  ];
  try {
    const created = store.create('platform-b', 'hash', 'req-redact-sqlite', '2026-11-25', '000124', 'gateway-01');
    // 1) 多行/多 Cookie 头部：内层键名不含敏感词，必须由整行规则覆盖。
    store.appendEvent(created.row.id, 'R6_MULTI_COOKIE', 'ERROR',
      'Cookie: c1=SYNTH_COOKIE_A1; c2=SYNTH_COOKIE_B2; c3=SYNTH_COOKIE_C3\n' +
      'Set-Cookie: sid=SYNTH_COOKIE_B2; HttpOnly');
    // 2) 嵌套结构化诊断 + SAFE_FAILURE_V1 编码：入库前统一脱敏，不得绕过。
    const nested = JSON.stringify({
      headers: {Authorization: 'Bearer SYNTH_BEARER_5', Cookie: ['c1=SYNTH_COOKIE_A1', 'c2=SYNTH_COOKIE_C3']},
      auth: {access_token: 'SYNTH_AUTH_TOKEN_4', password: 'SYNTH_PASSWORD_6'},
      db: 'mysql://svc:SYNTH_DB_PASS_8@10.0.0.8:3306/orders',
      meta: {api_secret: 'SYNTH_API_SECRET_7', table: 'orders', errorCode: 'ETIMEDOUT'},
    });
    store.appendEvent(created.row.id, 'R6_NESTED_FAILURE', 'ERROR', 'SAFE_FAILURE_V1:' + nested);
    store.setStartupHealth('STARTUP_HEALTH_CHECK', 'WARN',
      'Authorization: Bearer SYNTH_BEARER_5, Cookie: c1=SYNTH_COOKIE_A1; c2=SYNTH_COOKIE_B2');

    // 直接读取 SQLite 原始表，而不是经过内存对象的脱敏视图。
    const Database = (await import('node:sqlite')).DatabaseSync;
    const reader = new Database(db, {readOnly: true});
    try {
      const eventRows = reader.prepare('SELECT detail FROM institution_api_task_events WHERE task_id=?').all(created.row.id) as {detail: string | null}[];
      const healthRows = reader.prepare("SELECT value FROM institution_api_settings WHERE key='startup_health'").all() as {value: string}[];
      const rawBlob = eventRows.map(row => row.detail ?? '').join('\n') + '\n' +
        healthRows.map(row => row.value ?? '').join('\n');
      for (const secret of secrets) {
        assert.ok(!rawBlob.includes(secret), 'SQLite must not persist plaintext secret: ' + secret);
      }
      assert.equal((rawBlob.match(/\[REDACTED\]/g) ?? []).length >= 8, true);
      // 业务诊断信息必须保留。
      assert.ok(rawBlob.includes('Cookie'));
      assert.ok(rawBlob.includes('Authorization'));
      assert.ok(rawBlob.includes('orders'));
      assert.ok(rawBlob.includes('ETIMEDOUT'));
      assert.ok(rawBlob.includes('Cookie: [REDACTED]'));
    } finally {
      reader.close();
    }
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('P0-2 含 Cookie 的 SAFE_FAILURE_V1 JSON 保持可解析，驼峰凭证键全部脱敏', async () => {
  const root = await realTempDir('institution-p02-redaction-');
  const db = join(root, 'tasks.sqlite');
  const store = new InstitutionTaskStore(db, undefined, {scheduleCleanup: false});
  try {
    const created = store.create('platform-b', 'hash', 'req-p02', '2026-12-25', '000777', 'gw');
    // 直接构造与大 JSON 同形态的 SAFE_FAILURE_V1：字段内含 Cookie 头部与驼峰凭证键。
    const failure = makeSafeFailure({message: 'ETIMEDOUT'}, 'dbhub.query', 'call-p02', 'worker');
    const body = JSON.stringify({
      ...failure,
      rawError: 'HTTP failed with Cookie: sid=SYNTH_P02_COOKIE; c2=SYNTH_P02_COOKIE2, errorCode=E403',
      dbPassword: 'SYNTH_P02_DB_PASSWORD',
      mysqlPassword: 'SYNTH_P02_MYSQL_PASSWORD',
      apiSecret: 'SYNTH_P02_API_SECRET',
      authToken: 'SYNTH_P02_AUTH_TOKEN',
      secretKey: 'SYNTH_P02_SECRET_KEY',
      sessionToken: 'SYNTH_P02_SESSION_TOKEN',
      table: 'orders',
    });
    store.appendEvent(created.row.id, 'TASK_EXECUTION_ERROR', 'ERROR', 'SAFE_FAILURE_V1:' + body);
    const Database = (await import('node:sqlite')).DatabaseSync;
    const reader = new Database(db, {readOnly: true});
    let rawDetail = '';
    try {
      const rows = reader.prepare(
        "SELECT detail FROM institution_api_task_events WHERE task_id=? AND event_type='TASK_EXECUTION_ERROR'",
      ).all(created.row.id) as {detail: string | null}[];
      rawDetail = rows[0]?.detail ?? '';
    } finally {
      reader.close();
    }
    const jsonText = rawDetail.slice('SAFE_FAILURE_V1:'.length);
    const parsed = decodeSafeFailure(rawDetail);
    assert.ok(parsed, 'SAFE_FAILURE_V1 JSON must stay parseable after redaction');
    assert.equal(parsed.errorCode, 'ETIMEDOUT');
    assert.ok(rawDetail.includes('E403'), '同行后续错误码不得被 Cookie 规则吞掉');
    assert.ok(rawDetail.includes('orders'));
    for (const secret of [
      'SYNTH_P02_COOKIE', 'SYNTH_P02_COOKIE2', 'SYNTH_P02_DB_PASSWORD',
      'SYNTH_P02_MYSQL_PASSWORD', 'SYNTH_P02_API_SECRET', 'SYNTH_P02_AUTH_TOKEN',
      'SYNTH_P02_SECRET_KEY', 'SYNTH_P02_SESSION_TOKEN',
    ]) {
      assert.ok(!rawDetail.includes(secret), '明文凭证落库: ' + secret);
    }
    assert.equal(redactDiagnosticText(jsonText), jsonText, '脱敏必须幂等');
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});
