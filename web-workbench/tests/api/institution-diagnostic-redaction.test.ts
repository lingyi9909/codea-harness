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
  const root = await mkdtemp(join(tmpdir(), 'institution-redaction-'));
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
