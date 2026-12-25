/**
 * R14 第一轮独立审核定向整改专项（R14-4 / R14-5 / R14-6 / R14-7）。
 *
 * 与 institution-query-evidence.test.ts 相互独立、可并发运行：
 * - 一一对应审核通知「必须补充的专项测试」表的 10 个场景；
 * - 补充原生事件流（非快照）下的脚本假成功拦截与停止复核/恢复路径子会话归属校验；
 * - 敏感参数不落库断言直接读取 SQLite `institution_api_task_events` 原始 detail 列，而非只读 API 视图。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {realTempDir} from '../support/temp-dir.ts';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore, type TaskRow} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {InstitutionExecutionState} from '../../apps/server/src/institution/execution-state.ts';
import {reconcileDispatchedTask, type RecoveryContext} from '../../apps/server/src/institution/recovery.ts';
import {readVerifiedChildMessages} from '../../apps/server/src/institution/child-session-reader.ts';
import {
  assessScriptOutput,
  buildQueryEvidencePolicy,
  classifyToolObservation,
  type QueryEvidenceDiagnostics,
} from '../../apps/server/src/institution/query-evidence.ts';
import type {SnapshotMessage} from '../../apps/server/src/institution/result-evidence.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type ToolPart = NonNullable<SnapshotMessage['content']>[number];

type ToolSpec = {
  name: string;
  id: string;
  input?: Record<string, unknown>;
  text?: string;
  status?: string;
};

function toToolPart(spec: ToolSpec): ToolPart {
  return {
    type: 'tool',
    name: spec.name,
    id: spec.id,
    state: {
      status: spec.status ?? 'completed',
      input: spec.input ?? {},
      content: [{type: 'text', text: spec.text ?? '{"records":[{"id":"R1"}]}'}],
      ...(spec.status === 'error' ? {error: {type: 'ToolError', message: 'tool failed'}} : {}),
    },
  } as ToolPart;
}

function assistantMsg(id: string, text: string, parts: ToolPart[] = [], created = Date.now()): SnapshotMessage {
  return {
    id,
    type: 'assistant',
    finish: 'stop',
    time: {created, completed: created + 30},
    content: [...(text ? [{type: 'text', text}] : []), ...parts] as SnapshotMessage['content'],
  } as SnapshotMessage;
}

// ---------------------------------------------------------------------------
// 1. 端到端通用夹具：真实 InstitutionIntegration + SQLite，用完恢复环境变量
// ---------------------------------------------------------------------------

type E2EOverrides = {
  name: string;
  answer: string;
  parts: ToolSpec[];
  /** 场景运行期间注入的环境变量（如 HARNESS_INSTITUTION_QUERY_MCP_TOOLS），结束后恢复。 */
  env?: Record<string, string>;
};

async function runE2E(overrides: E2EOverrides): Promise<{
  finalStatus: string;
  errorCode: string | null;
  resultText: string;
  diag: QueryEvidenceDiagnostics | null;
  rawDbEvents: Array<{event_type: string; detail: string | null}>;
}> {
  const root = await realTempDir('inst-r14-audit-');
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const saved = sceneConfig.read();
  await sceneConfig.save({...saved.config, scenes: {...saved.config.scenes,
    'institution-message': {
      directory: workspace, executor: {type: 'skill', name: 'institution-log-query'},
    },
  }}, saved.revision);
  const dbPath = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(dbPath, workspace);
  let submittedAt = 0;
  let promptDelivered = false;
  const rootSessionID = 'audit-root-' + overrides.name;

  const native = {
    event: {subscribe: async function* ({signal}: {signal: AbortSignal}) {
      while (!promptDelivered && !signal.aborted) {
        await delay(5);
      }
      if (signal.aborted) {
        return;
      }
      // 整轮成功事件 + 快照工具 part 补偿：与真实 OpenCode 2.4.x 行为一致。
      yield {id: 'exec-ok-' + overrides.name, type: 'session.execution.succeeded', created: Date.now(),
        data: {sessionID: rootSessionID}};
      while (!signal.aborted) {
        await delay(25);
      }
    }},
    skill: {list: async () => ({location: {directory: workspace},
      data: [{id: 'skill-id', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input: {location: unknown; permissions: unknown}) => ({
        id: rootSessionID, location: input.location, permissions: input.permissions,
      }),
      get: async () => ({id: rootSessionID, location: {directory: workspace}}),
      list: async () => ({data: []}),
      prompt: async () => {
        submittedAt = Date.now();
        promptDelivered = true;
        return {id: 'accepted'};
      },
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
      form: {list: async () => []},
    },
    message: {list: async ({sessionID}: {sessionID: string}) => {
      if (sessionID !== rootSessionID) {
        return {data: []};
      }
      const created = submittedAt || Date.now();
      const messages: SnapshotMessage[] = [];
      if (overrides.parts.length) {
        messages.push({
          id: 'tool-msg', type: 'assistant', finish: 'tool-calls',
          time: {created, completed: created + 20},
          content: overrides.parts.map(toToolPart) as SnapshotMessage['content'],
        } as SnapshotMessage);
      }
      messages.push(assistantMsg('final-msg', overrides.answer, [], created + 30));
      return {data: messages};
    }},
    permission: {list: async () => []},
  };

  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides.env ?? {})) {
    savedEnv.set(key, process.env[key]);
    process.env[key] = overrides.env![key];
  }

  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], async () => connection(), {
    workspace, singleServiceIdentity: 'single:' + 'a'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: dbPath}, {
    workspace, sceneConfig, sceneAccess: new SceneAccessStore(workspace),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);
  let rawDb: DatabaseSync | undefined;

  try {
    const taskId = service.create('user-hash-audit', 'req-' + overrides.name, '2026-12-20',
      '000123', 'gateway-service', 'customer-audit').data.taskId;
    const deadline = Date.now() + 15000;
    let final = service.get('user-hash-audit', taskId);
    while (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(final.status) && Date.now() < deadline) {
      await delay(25);
      final = service.get('user-hash-audit', taskId);
    }
    // 直接查询 SQLite 原始事件表（只读连接），不经过任何 API 解析层。
    rawDb = new DatabaseSync(dbPath, {readOnly: true});
    const rawDbEvents = rawDb.prepare(
      'SELECT event_type, detail FROM institution_api_task_events WHERE task_id = ? ORDER BY rowid',
    ).all(taskId) as unknown as Array<{event_type: string; detail: string | null}>;
    const detail = tasks.detailAdmin(taskId);
    return {
      finalStatus: final.status,
      errorCode: final.errorCode,
      resultText: final.result?.summary ?? '',
      diag: detail.queryEvidence,
      rawDbEvents,
    };
  } finally {
    rawDb?.close();
    service.close();
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(root, {recursive: true, force: true});
  }
}

// ---------------------------------------------------------------------------
// 2. 审核必测表 10 个场景
// ---------------------------------------------------------------------------

test('审核场景 1：Python 正常执行查询 -> 正确识别并 SUCCEEDED', async () => {
  // 显式成功契约信封
  const contractCase = await runE2E({
    name: 'py-ok-contract',
    answer: '已完成排查，查到 2 条异常报文，原因是机构证书过期。',
    parts: [{name: 'bash', id: 'c-1', input: {command: 'python scripts/query_message.py --msgSn M100'},
      text: '{"success":true,"status":"ok","records":[{"msgSn":"M100","err":"E403"}]}'}],
  });
  assert.equal(contractCase.finalStatus, 'SUCCEEDED');
  assert.ok(contractCase.diag?.recognizedQueryTools.includes('bash'));
  assert.ok((contractCase.diag?.evidenceCount ?? 0) >= 1);

  // 无显式信封但有非空业务 JSON 输出（保持常规脚本兼容）
  const plainCase = await runE2E({
    name: 'py-ok-plain',
    answer: '已完成排查，报文返回错误码 E02，原因为交易未完成。',
    parts: [{name: 'powershell', id: 'c-2',
      input: {command: 'python scripts/query_message.py -MsgSn M101'}, text: '{"records":[{"code":"E02"}]}'}],
  });
  assert.equal(plainCase.finalStatus, 'SUCCEEDED');
  assert.ok(plainCase.diag?.recognizedQueryTools.includes('powershell'));
});

test('审核场景 2：Python 返回 status=failed（退出码 0）-> 不得成功，快照与原生事件双路径均拦截', async () => {
  const output = '{"status":"failed","error":"connection refused"}';
  assert.equal(assessScriptOutput(output).kind, 'EXPLICIT_FAILURE');

  const e2e = await runE2E({
    name: 'py-status-failed',
    answer: '已完成排查，找到 5 条异常报文（模拟模型未核实误报）。',
    parts: [{name: 'bash', id: 'c-fail-status',
      input: {command: 'python scripts/query_message.py --msgSn M200'}, text: output}],
  });
  assert.equal(e2e.finalStatus, 'UNKNOWN');
  assert.notEqual(e2e.finalStatus, 'SUCCEEDED');
  assert.equal(e2e.diag?.evidenceCount, 0);
  assert.equal(e2e.diag?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
  assert.ok(!e2e.diag?.successfulTools.includes('bash'));
  assert.ok(e2e.diag?.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'));

  // 纯原生事件流（success 不带 name，靠 input.started/called 关联），未提供快照 part 时同样拦截。
  const state = new InstitutionExecutionState();
  state.beginRound({sessionID: 's-evt', submittedAt: 10000,
    baselineMessageIds: new Set(), baselineEventIds: new Set()});
  state.observeNativeEvent({id: 'f1', type: 'session.tool.input.started', created: 10100,
    sessionID: 's-evt', toolCallId: 'tc-fail', toolName: 'bash'});
  state.observeNativeEvent({id: 'f2', type: 'session.tool.called', created: 10110,
    sessionID: 's-evt', toolCallId: 'tc-fail',
    toolInput: {command: 'python scripts/query_message.py --msgSn M200'}});
  state.observeNativeEvent({id: 'f3', type: 'session.tool.success', created: 10120,
    sessionID: 's-evt', toolCallId: 'tc-fail', executed: true, toolOutputText: output});
  const summary = state.queryDiagnostics();
  assert.equal(summary.evidenceCount, 0);
  assert.ok(!summary.successfulTools.includes('bash'));
  assert.ok(summary.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'));
});

test('审核场景 3：普通日志后输出 success=false（混合日志结构化失败）-> 不得成功', async () => {
  const mixedVariants = [
    'INFO start\n{"success":false}',
    '2026-12-25 16:00:01 INFO 正在连接报文服务...\n{"status":"failed","error":"connection refused"}',
    'INFO start\n{\n  "ok": false,\n  "error": "upstream timeout"\n}\nINFO done',
    'INFO step1 done\n{"status":"ok","records":[]}\n{"success":false,"error":"final commit failed"}',
  ];
  for (const text of mixedVariants) {
    assert.equal(assessScriptOutput(text).kind, 'EXPLICIT_FAILURE', `应识别为脚本失败输出: ${text}`);
  }

  const e2e = await runE2E({
    name: 'py-log-success-false',
    answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'bash', id: 'c-mixed', input: {command: 'python scripts/query_message.py --msgSn M201'},
      text: 'INFO start\n{"success":false}'}],
  });
  assert.equal(e2e.finalStatus, 'UNKNOWN');
  assert.equal(e2e.diag?.evidenceCount, 0);
  assert.ok(e2e.diag?.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'));
});

test('审核场景 4：Python 查询到交易失败记录 -> 保留合法排查成功，不做宽泛失败关键词扫描', async () => {
  // 业务明细 records 内含 status:"failed" 与 error 字段，属于被查询业务本身失败，不是脚本失败。
  const businessFailedJson =
    '{"records":[{"tradeNo":"T01","status":"failed","error":"交易失败","code":"E02"},' +
    '{"tradeNo":"T02","status":"failed","message":"余额不足"}]}';
  assert.notEqual(assessScriptOutput(businessFailedJson).kind, 'EXPLICIT_FAILURE');

  const e2e = await runE2E({
    name: 'py-biz-tx-failed',
    answer: '已完成排查，报文返回错误码 E02，原因为交易失败（余额不足）。',
    parts: [{name: 'bash', id: 'c-biz-tx',
      input: {command: 'python scripts/query_message.py --msgSn T01'}, text: businessFailedJson}],
  });
  assert.equal(e2e.finalStatus, 'SUCCEEDED');
  assert.ok(e2e.diag?.evidenceSource.length);

  // 显式成功信封包裹业务失败明细同样识别为脚本成功。
  const wrapped = '{"success":true,"data":{"records":[{"status":"failed","error":"交易失败"}]}}';
  assert.equal(assessScriptOutput(wrapped).kind, 'EXPLICIT_SUCCESS');
  const classified = classifyToolObservation({
    name: 'bash', status: 'completed', input: {command: 'python query_order.py --id T2'},
    outputText: wrapped, source: 'SNAPSHOT',
  }, buildQueryEvidencePolicy({env: {}}));
  assert.equal(classified.isQuery, true);
});

test('审核场景 5：无关文档 MCP 检索（mcp__docs__search）-> 不得作为有效查询', async () => {
  const policy = buildQueryEvidencePolicy({env: {}});
  const docsClassified = classifyToolObservation({
    name: 'mcp__docs__search', status: 'completed', input: {query: '报文排查'}, source: 'SNAPSHOT',
  }, policy);
  assert.equal(docsClassified.isQuery, false);
  assert.equal(docsClassified.reason, 'MCP_KNOWLEDGE_RETRIEVAL');
  // 未配置的其他含 search/query/fetch 通用动词 MCP 也不再放行。
  assert.equal(classifyToolObservation(
    {name: 'mcp__unknown_server__query_data', status: 'completed', source: 'SNAPSHOT'}, policy).isQuery, false);

  const e2e = await runE2E({
    name: 'mcp-docs-search',
    answer: '已完成排查，找到 5 条异常报文（实际只检索了文档）。',
    parts: [{name: 'mcp__docs__search', id: 'c-docs', input: {query: '机构报文错误码手册'},
      text: '找到 5 篇相关文档'}],
  });
  assert.equal(e2e.finalStatus, 'UNKNOWN');
  assert.equal(e2e.diag?.evidenceCount, 0);
  assert.deepEqual(e2e.diag?.recognizedQueryTools, []);
  assert.equal(e2e.diag?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
  assert.ok(e2e.diag?.ignoredTools.some(item =>
    item.name === 'mcp__docs__search' && item.reason === 'MCP_KNOWLEDGE_RETRIEVAL'));

  // 元数据检索与普通 DBHub 兼容边界保持原样。
  assert.equal(classifyToolObservation(
    {name: 'dbhub_search_objects', status: 'completed', source: 'SNAPSHOT'}, policy).reason,
  'METADATA_LOOKUP_ONLY');
  assert.equal(classifyToolObservation(
    {name: 'dbhub_execute_sql', status: 'completed', source: 'SNAPSHOT'}, policy).isQuery, true);
});

test('审核场景 6：已配置的业务 MCP 查询 -> 正确识别并 SUCCEEDED', async () => {
  const e2e = await runE2E({
    name: 'mcp-configured-biz',
    answer: '已完成排查，查到 2 条机构报文异常记录。',
    env: {HARNESS_INSTITUTION_QUERY_MCP_TOOLS: 'mcp__institution__query_packets'},
    parts: [{name: 'mcp__institution__query_packets', id: 'c-biz-mcp',
      input: {day: '2026-12-25'}, text: '{"records":[{"msgSn":"M600"}]}'}],
  });
  assert.equal(e2e.finalStatus, 'SUCCEEDED');
  assert.ok(e2e.diag?.recognizedQueryTools.includes('mcp__institution__query_packets'));
  assert.equal(e2e.diag?.evidenceCount, 1);
  assert.equal(e2e.diag?.rejectionReason, 'NONE');
});

test('审核场景 7：Shell 短路导致查询脚本未执行 -> 不得成功', async () => {
  const policy = buildQueryEvidencePolicy({env: {}});
  for (const command of [
    'true || python query_message.py',
    'python query_message.py || echo fallback-ok',
    'false && python query_message.py',
    'echo skip && python query_message.py',
  ]) {
    const result = classifyToolObservation({
      name: 'bash', status: 'completed', input: {command}, outputText: 'ok', source: 'SNAPSHOT',
    }, policy);
    assert.equal(result.isQuery, false, `复合命令分支不确定不得认定查询: ${command}`);
    assert.equal(result.reason, 'QUERY_COMMAND_BRANCH_UNCERTAIN');
  }
  // 正向对照：cd 目录后 && 执行查询脚本仍可识别；python 在首位先执行时不被后续 && echo 误判。
  for (const okCommand of [
    'cd scripts && python query_message.py',
    'python query_message.py && echo done',
  ]) {
    assert.equal(classifyToolObservation({
      name: 'bash', status: 'completed', input: {command: okCommand},
      outputText: '{"records":[1]}', source: 'SNAPSHOT',
    }, policy).isQuery, true, okCommand);
  }

  const e2e = await runE2E({
    name: 'shell-short-circuit',
    answer: '已完成排查，找到 2 条异常报文（实际查询脚本未执行）。',
    parts: [{name: 'bash', id: 'c-short',
      input: {command: 'true || python query_message.py --msgSn M701'}, text: 'ok'}],
  });
  assert.equal(e2e.finalStatus, 'UNKNOWN');
  assert.equal(e2e.diag?.evidenceCount, 0);
  assert.ok(e2e.diag?.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_COMMAND_BRANCH_UNCERTAIN'));
});

// ---------------------------------------------------------------------------
// 8. 其他目录子 Session：直接读取器、正常执行路径与真实恢复对账路径三重验证
// ---------------------------------------------------------------------------

type ChildFixture = {
  id: string;
  parentID: string;
  createdAt: number;
  directory?: string;
  queryText: string;
};

function buildChildAwareNative(options: {
  rootSessionID: string;
  workspace: string;
  rootParts: ToolSpec[];
  rootAnswer: string;
  children: ChildFixture[];
  onPrompt?: () => void;
  ownerTaskId?: string;
}) {
  let submittedAt = 0;
  let promptDelivered = false;
  const childByID = new Map(options.children.map(child => [child.id, child]));
  const native = {
    event: {subscribe: async function* ({signal}: {signal: AbortSignal}) {
      while (!promptDelivered && !signal.aborted) {
        await delay(5);
      }
      if (signal.aborted) {
        return;
      }
      yield {id: 'exec-ok-child', type: 'session.execution.succeeded', created: Date.now(),
        data: {sessionID: options.rootSessionID}};
      while (!signal.aborted) {
        await delay(25);
      }
    }},
    skill: {list: async () => ({location: {directory: options.workspace},
      data: [{id: 'skill-id', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input: {location: unknown; permissions: unknown}) => ({
        id: options.rootSessionID, location: input.location, permissions: input.permissions,
      }),
      get: async () => ({
        id: options.rootSessionID,
        location: {directory: options.workspace},
        metadata: options.ownerTaskId
          ? {harnessOwner: options.ownerTaskId, harnessIntegration: 'platform-b'}
          : undefined,
      }),
      list: async (input: {parentID?: string}) => {
        const children = options.children
          .filter(child => child.parentID === (input?.parentID ?? ''))
          .map(child => ({
            id: child.id,
            parentID: child.parentID,
            time: {created: child.createdAt},
            ...(child.directory !== undefined ? {location: {directory: child.directory}} : {}),
          }));
        return {data: children};
      },
      prompt: async () => {
        submittedAt = Date.now();
        promptDelivered = true;
        options.onPrompt?.();
        return {id: 'accepted'};
      },
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
      form: {list: async () => []},
    },
    message: {list: async ({sessionID}: {sessionID: string}) => {
      if (childByID.has(sessionID)) {
        const child = childByID.get(sessionID)!;
        const created = Math.max(child.createdAt, submittedAt || child.createdAt);
        return {data: [assistantMsg('child-tool-' + child.id, child.queryText, [
          toToolPart({name: 'dbhub_execute_sql', id: 'q-' + child.id, text: '{"rows":[1,2,3]}'}),
        ], created)]};
      }
      if (sessionID === options.rootSessionID) {
        const created = Date.now();
        const messages: SnapshotMessage[] = [];
        if (options.rootParts.length) {
          messages.push(assistantMsg('root-tools', '', options.rootParts.map(toToolPart), created));
        }
        messages.push(assistantMsg('root-final', options.rootAnswer, [], created + 30));
        return {data: messages};
      }
      return {data: []};
    }},
    permission: {list: async () => []},
    getSubmittedAt: () => submittedAt,
  };
  return native;
}

test('审核场景 8：其他目录子 Session 在正常执行与重启恢复路径均排除', async () => {
  const root = await realTempDir('inst-r14-child-dir-');
  const workspace = join(root, 'scene-workspace');
  const otherDirectory = join(root, 'other-scene-workspace');
  await mkdir(workspace);
  await mkdir(otherDirectory);
  const dbPath = join(root, 'tasks.sqlite');

  // 8.1 直接读取器层面：其他目录、目录缺失、旧轮时间与伪造 parentID 均排除，只保留合规子会话。
  const baseNow = Date.now();
  const directNative = {
    session: {list: async ({parentID}: {parentID: string}) => ({data: [
      {id: 'c-other-dir', parentID: 'root-1', time: {created: baseNow + 10},
        location: {directory: otherDirectory}},
      {id: 'c-no-dir', parentID: 'root-1', time: {created: baseNow + 10}},
      {id: 'c-old', parentID: 'root-1', time: {created: baseNow - 60000},
        location: {directory: workspace}},
      {id: 'c-forged-parent', parentID: 'someone-else', time: {created: baseNow + 10},
        location: {directory: workspace}},
      {id: 'c-valid', parentID: 'root-1', time: {created: baseNow + 20},
        location: {directory: workspace}},
    ].filter(item => item.parentID === parentID)})},
    message: {list: async () => ({data: []})},
  };
  const directChildren = await readVerifiedChildMessages(directNative, 'root-1',
    {expectedDirectory: workspace, submittedAt: baseNow});
  assert.deepEqual(directChildren.map(item => item.sessionID), ['c-valid']);
  assert.deepEqual(await readVerifiedChildMessages(directNative, 'root-1',
    {expectedDirectory: ''}), []);

  // 8.2 正常执行路径：其他目录子会话里有 dbhub 查询，主会话只有 task 包装器和正向回答 -> UNKNOWN。
  const tasks = new InstitutionTaskStore(dbPath, workspace);
  const nativeHolder = buildChildAwareNative({
    rootSessionID: 'shared-root-s',
    workspace,
    rootParts: [{name: 'task', id: 'task-wrapper', input: {description: '查询'}}],
    rootAnswer: '已完成排查，找到 3 条异常报文。',
    children: [{
      id: 'other-dir-child', parentID: 'shared-root-s', createdAt: baseNow + 5,
      directory: otherDirectory, queryText: '子会话在其他目录完成查询',
    }],
  });
  const connection = async () =>
    nativeHolder as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], async () => connection(), {
    workspace, singleServiceIdentity: 'single:' + 'b'.repeat(64),
  });
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const savedScene = sceneConfig.read();
  await sceneConfig.save({...savedScene.config, scenes: {...savedScene.config.scenes,
    'institution-message': {
      directory: workspace, executor: {type: 'skill', name: 'institution-log-query'},
    },
  }}, savedScene.revision);
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: dbPath}, {
    workspace, sceneConfig, sceneAccess: new SceneAccessStore(workspace),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);

  try {
    const created = service.create('user-hash-cd', 'req-other-dir', '2026-12-20',
      '000123', 'gateway-service', 'customer-cd').data.taskId;
    const deadline = Date.now() + 15000;
    let normalFinal = service.get('user-hash-cd', created);
    while (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(normalFinal.status) && Date.now() < deadline) {
      await delay(25);
      normalFinal = service.get('user-hash-cd', created);
    }
    assert.equal(normalFinal.status, 'UNKNOWN', '正常路径不应采纳其他目录子会话查询');
    assert.equal(tasks.detailAdmin(created).queryEvidence?.evidenceCount, 0);

    // 8.3 恢复/停止复核路径：对同一原生 Session 新建一条 DISPATCHED 任务行并直接调用真实对账函数。
    // 为不触发自动调度，使用独立 store（autoReconcile: false）模拟进程重启后的恢复对账。
    const recoveryDb = join(root, 'recovery.sqlite');
    const recoveryStore = new InstitutionTaskStore(recoveryDb, workspace,
      {autoReconcile: false, scheduleCleanup: false});
    try {
      const rowCreated = recoveryStore.create('platform-b', 'user-hash-rec', 'req-rec-other-dir',
        '2026-12-20', '000123', 'gateway-service', undefined, 'fp-test').row;
      const taken = recoveryStore.take('fp-test')!;
      recoveryStore.session(taken.id, 'shared-root-s');
      nativeHolder.session.get = async () => ({
        id: 'shared-root-s', location: {directory: workspace},
        metadata: {harnessOwner: rowCreated.id, harnessIntegration: 'platform-b'},
      });
      const row: TaskRow = {...recoveryStore.get('platform-b', 'user-hash-rec', rowCreated.id)!};
      const context: RecoveryContext = {
        tasks: recoveryStore,
        execution: new ExecutionRegistry([], async () => connection(), {
          workspace, singleServiceIdentity: 'single:' + 'c'.repeat(64),
        }),
        nativeConnection: connection,
        note: (taskId, eventType, level, detail) =>
          recoveryStore.appendEvent(taskId, eventType, level ?? 'INFO', detail),
        stopSignal: new AbortController().signal,
        workspace, // 与正常路径统一由 InstitutionIntegration 传入
      };
      await reconcileDispatchedTask(row, context);
      const recoveredRow = recoveryStore.get('platform-b', 'user-hash-rec', rowCreated.id)!;
      assert.equal(recoveredRow.status, 'UNKNOWN', '恢复对账不应采纳其他目录子会话查询');
      assert.notEqual(recoveredRow.status, 'SUCCEEDED');
      assert.equal(recoveryStore.detailAdmin(rowCreated.id).queryEvidence?.evidenceCount, 0);
    } finally {
      recoveryStore.close();
    }
  } finally {
    service.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('审核场景 8 补充：停止复核复用 reconcileDispatchedTask 时同样按 expectedDirectory 排除其他目录子会话', async () => {
  const root = await realTempDir('inst-r14-stop-recheck-');
  const workspace = join(root, 'scene-workspace');
  const otherDirectory = join(root, 'other-scene');
  await mkdir(workspace);
  await mkdir(otherDirectory);
  const now = Date.now();
  const recoveryStore = new InstitutionTaskStore(join(root, 'stop.sqlite'), workspace,
    {autoReconcile: false, scheduleCleanup: false});
  const nativeHolder = buildChildAwareNative({
    rootSessionID: 'stop-root-s',
    workspace,
    rootParts: [],
    rootAnswer: '已完成排查，找到 2 条异常报文。',
    children: [{
      id: 'stop-other-child', parentID: 'stop-root-s', createdAt: now + 5,
      directory: otherDirectory, queryText: '其他目录子会话查询',
    }],
    ownerTaskId: undefined,
  });
  const connection = async () =>
    nativeHolder as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  try {
    const rowCreated = recoveryStore.create('platform-b', 'user-hash-stop', 'req-stop-dir',
      '2026-12-20', '000123', 'gateway-service', undefined, 'fp-stop').row;
    // 让 session.get 返回匹配任务的 harnessOwner 元数据。
    const origGet = nativeHolder.session.get;
    nativeHolder.session.get = async () => ({...await origGet(),
      metadata: {harnessOwner: rowCreated.id, harnessIntegration: 'platform-b'}});
    const taken = recoveryStore.take('fp-stop')!;
    recoveryStore.session(taken.id, 'stop-root-s');
    const row = recoveryStore.get('platform-b', 'user-hash-stop', rowCreated.id)!;
    const context: RecoveryContext = {
      tasks: recoveryStore,
      execution: new ExecutionRegistry([], async () => connection(), {
        workspace, singleServiceIdentity: 'single:' + 'd'.repeat(64),
      }),
      nativeConnection: connection,
      note: (taskId, eventType, level, detail) =>
        recoveryStore.appendEvent(taskId, eventType, level ?? 'INFO', detail),
      stopSignal: new AbortController().signal,
      workspace,
    };
    // 未确认停止监控确认停止后正是调用 reconcileDispatchedTask(host)，此处直接验证该入口。
    const settled = await reconcileDispatchedTask(row, context);
    assert.equal(settled, true);
    const finalRow = recoveryStore.get('platform-b', 'user-hash-stop', rowCreated.id)!;
    assert.equal(finalRow.status, 'UNKNOWN');
    assert.equal(recoveryStore.detailAdmin(rowCreated.id).queryEvidence?.evidenceCount, 0);
  } finally {
    recoveryStore.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('审核场景 9：已验证归属子 Agent 完成业务查询 -> 正确识别并 SUCCEEDED', async () => {
  const root = await realTempDir('inst-r14-child-valid-');
  const workspace = join(root, 'scene-workspace');
  await mkdir(workspace);
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const saved = sceneConfig.read();
  await sceneConfig.save({...saved.config, scenes: {...saved.config.scenes,
    'institution-message': {
      directory: workspace, executor: {type: 'skill', name: 'institution-log-query'},
    },
  }}, saved.revision);

  const baseNow = Date.now();
  const native = buildChildAwareNative({
    rootSessionID: 'valid-child-root',
    workspace,
    rootParts: [{name: 'task', id: 'task-only', input: {description: '子 Agent 查询'}}],
    rootAnswer: '已完成排查，子 Agent 查到 3 条异常报文。',
    children: [{
      id: 'valid-sub-child', parentID: 'valid-child-root', createdAt: baseNow + 10,
      directory: workspace, queryText: '子会话完成业务数据查询',
    }],
  });
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const tasks = new InstitutionTaskStore(join(root, 'tasks.sqlite'), workspace);
  const execution = new ExecutionRegistry([], async () => connection(), {
    workspace, singleServiceIdentity: 'single:' + 'e'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: join(root, 'tasks.sqlite')}, {
    workspace, sceneConfig, sceneAccess: new SceneAccessStore(workspace),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);
  try {
    const taskId = service.create('user-hash-sub', 'req-valid-sub', '2026-12-20',
      '000123', 'gateway-service', 'customer-sub').data.taskId;
    const deadline = Date.now() + 15000;
    let final = service.get('user-hash-sub', taskId);
    while (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(final.status) && Date.now() < deadline) {
      await delay(25);
      final = service.get('user-hash-sub', taskId);
    }
    assert.equal(final.status, 'SUCCEEDED');
    const diag = tasks.detailAdmin(taskId).queryEvidence;
    assert.ok(diag?.evidenceSource.includes('SUBAGENT'));
    assert.ok(!diag?.evidenceSource.includes('SNAPSHOT'));
    assert.ok(diag?.recognizedQueryTools.includes('dbhub_execute_sql'));
    assert.equal(diag?.evidenceCount, 1);
  } finally {
    service.close();
    await rm(root, {recursive: true, force: true});
  }
});

test('审核场景 10：诊断日志包含敏感脚本参数 -> 直接查 SQLite 原始事件表确认无明文落库', async () => {
  const secrets = [
    'sk-live-token-998877665544',
    'SecretPwd#2026',
    'MSG-SN-CONFIDENTIAL-9911',
    '--token',
    '--password',
  ];
  // 场景 A：脚本被识别但因 status:failed 假成功被拒绝，诊断包含 bash 与失败原因码。
  const failedRun = await runE2E({
    name: 'sensitive-failed-script',
    answer: '已完成排查，找到 2 条异常报文。',
    parts: [{name: 'bash', id: 'c-sec-1',
      input: {command: 'python scripts/query_message.py --msgSn MSG-SN-CONFIDENTIAL-9911 --token sk-live-token-998877665544 --password SecretPwd#2026'},
      text: '{"status":"failed","error":"connection refused"}'}],
  });
  // 场景 B：脚本未被识别（collect_helper.py），ignoredTools 记录原因码，验证脚本路径也不入诊断。
  const unrecognizedRun = await runE2E({
    name: 'sensitive-unrecognized-script',
    answer: '已完成排查，找到 2 条异常报文。',
    parts: [{name: 'bash', id: 'c-sec-2',
      input: {command: 'python scripts/collect_helper.py --token sk-live-token-998877665544 --password SecretPwd#2026 --msgSn MSG-SN-CONFIDENTIAL-9911'},
      text: '普通非信封文本输出'}],
  });

  for (const run of [failedRun, unrecognizedRun]) {
    const diagRows = run.rawDbEvents.filter(row => row.event_type === 'QUERY_EVIDENCE_DIAGNOSTIC');
    assert.ok(diagRows.length >= 1, 'SQLite 中应存在七字段查询证据诊断日志');
    for (const row of diagRows) {
      const detail = row.detail ?? '';
      assert.ok(detail.length <= 1024);
      assert.ok(JSON.parse(detail));
    }
    const allRawDetails = run.rawDbEvents.map(row => row.detail ?? '').join('\n');
    for (const secret of [...secrets, 'collect_helper.py']) {
      assert.ok(!allRawDetails.includes(secret), `SQLite 原始事件 detail 不得包含敏感内容: ${secret}`);
    }
  }
  assert.equal(failedRun.diag?.ignoredTools[0]?.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');
  assert.equal(unrecognizedRun.diag?.ignoredTools[0]?.reason, 'QUERY_SCRIPT_NOT_RECOGNIZED');
});
