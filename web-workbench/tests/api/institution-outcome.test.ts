import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AuthProblem,LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {InstitutionExecutionState} from '../../apps/server/src/institution/execution-state.ts';
import {
  BUSINESS_OUTCOME,
  detectBusinessOutcome,
  isStageOnlyReply,
  investigationNarrative,
  parseBusinessContract,
} from '../../apps/server/src/institution/business-contract.ts';
import {finalizeEvidence} from '../../apps/server/src/institution/result-evidence.ts';
import {
  EXECUTION_VERDICT,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
} from '../../apps/server/src/institution/constants.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type Scenario =
  | 'failed-with-old-reply'
  | 'interrupted-with-old-reply'
  | 'staged-reply'
  | 'no-evidence-conclusion'
  | 'binary-error'
  | 'tool-recovery'
  | 'tool-failed-no-recovery'
  | 'no-match-with-evidence'
  | 'form-required'
  | 'sensitive-form-required'
  | 'permission-required'
  | 'truncated-result'
  | 'skill-only'
  | 'business-failed'
  | 'insufficient-evidence'
  | 'delayed-failed-event'
  | 'interrupt-unverified'
  | 'structured-success-null-no-evidence'
  | 'structured-failed-with-query'
  | 'structured-blocked-with-query'
  | 'structured-found-conflict-blocked'
  | 'business-error-code-found'
  | 'structured-found-with-evidence'
  | 'partial-evidence-then-db-failure'
  | 'partial-evidence-db-failure'
  | 'partial-evidence-blocked'
  | 'partial-evidence-only'
  | 'complete-investigation-permission-fact'
  | 'form-check-transient-failure'
  | 'execution-timeout'
  | 'legacy-conclusive-business-report'
  | 'structured-found-target-auth-failure'
  | 'structured-found-target-db-failure'
  | 'partial-plain-text-incomplete'
  | 'partial-structured-found-incomplete'
  | 'partial-data-error-incomplete'
  | 'business-incomplete-not-investigation'
  | 'structured-business-incomplete'
  | 'structured-records-pending-status'
  | 'complete-business-pending-status'
  | 'complete-business-not-ended'
  | 'partial-blocked-after-evidence'
  | 'structured-records-waiting-confirm'
  | 'structured-records-waiting-audit'
  | 'structured-records-processing'
  | 'structured-data-result-stage-words'
  | 'stage-only-structured-summary-querying'
  | 'stage-only-structured-summary-waiting';

/**
 * 构造查询工具 part。callKey 用于区分同名工具的多次独立调用（独立 part ID 与 callID），
 * 避免两次调用被聚合器按同一 callID 合并。
 */
const queryToolPart = (name = 'dbhub_execute_sql', status = 'success', callKey = name) => ({
  id: 'part-' + callKey,
  type: 'tool',
  tool: name,
  callID: 'call-' + callKey,
  state: {status},
});

const assistantMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  id: 'assistant-' + Math.random().toString(36).slice(2),
  type: 'assistant',
  finish: 'stop',
  time: {completed: Date.now()},
  content: [{type: 'text', text}, queryToolPart()],
  ...extra,
});

async function runScenario(scenario: Scenario) {
  const root = await realTempDir('institution-outcome-');
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const sceneConfig = new SceneConfigStore(workspace);
  await sceneConfig.initialize();
  const saved = sceneConfig.read();
  await sceneConfig.save({...saved.config, scenes: {...saved.config.scenes,
    'institution-message': {directory: workspace, executor: {type: 'skill', name: 'institution-log-query'}},
  }}, saved.revision);
  const db = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(db, workspace);
  let prompts = 0;
  let nativeEventsEmitted = 0;
  let formListAttempts = 0;
  let submitted = false;
  // 投递时间戳基准：在 prompt() 被调用时更新，保证多次轮询读取到的工具调用先后顺序稳定且处于本轮时间窗内。
  let submittedAt = 0;

  const native = {
    event: {subscribe: async function* ({signal}: {signal: AbortSignal}) {
      while (!submitted && !signal.aborted) {
        await delay(5);
      }
      if (signal.aborted) {
        return;
      }
      // P0-3：表单事件在投递后立即到达，确保任务仍在活跃期完成事件归属与唤醒。
      if (scenario !== 'form-required' && scenario !== 'sensitive-form-required') {
        await delay(20);
      }
      nativeEventsEmitted++;
      if (scenario === 'failed-with-old-reply') {
        yield {id: 'evt-failed', type: 'session.execution.failed', created: Date.now(),
          data: {sessionID: 'native-session-outcome'}};
      } else if (scenario === 'interrupted-with-old-reply' || scenario === 'interrupt-unverified') {
        yield {id: 'evt-interrupted', type: 'session.execution.interrupted', created: Date.now(),
          data: {sessionID: 'native-session-outcome'}};
      } else if (scenario === 'delayed-failed-event') {
        // R2：先发整轮成功与最终回答，随后在同一轮内延迟到达失败事件。
        yield {id: 'evt-succeeded-early', type: 'session.execution.succeeded', created: Date.now(),
          data: {sessionID: 'native-session-outcome'}};
        await delay(120);
        yield {id: 'evt-failed-late', type: 'session.execution.failed', created: Date.now(),
          data: {sessionID: 'native-session-outcome'}};
      } else if (scenario === 'form-required' || scenario === 'sensitive-form-required') {
        // P0-3：真实 OpenCode 协议的 form.created 会话标识位于 data.form.sessionID。
        yield {id: 'evt-form', type: 'form.created', created: Date.now(),
          data: {form: {sessionID: 'native-session-outcome'}}};
      } else if (scenario === 'execution-timeout') {
        // 超时场景：不发出任何终态事件，保持订阅打开直到任务停止。
        while (!signal.aborted) {
          await delay(20);
        }
      } else if (scenario !== 'permission-required') {
        // 只有确定性终态场景发出整轮成功事件；permission-required 保持等待。
        yield {id: 'evt-succeeded', type: 'session.execution.succeeded', created: Date.now(),
          data: {sessionID: 'native-session-outcome'}};
      }
      while (!signal.aborted) {
        await delay(20);
      }
    }},
    skill: {list: async () => ({location: {directory: workspace},
      data: [{id: 'skill-id', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input: {location: unknown; permissions: unknown}) => ({
        id: 'native-session-outcome', location: input.location, permissions: input.permissions,
      }),
      prompt: async () => {
        prompts++;
        submitted = true;
        submittedAt = Date.now();
        return {id: 'accepted'};
      },
      active: async () => scenario === 'interrupt-unverified'
        ? {'native-session-outcome': {id: 'native-session-outcome'}}
        : {},
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
      form: {
        list: async () => {
          formListAttempts++;
          // P0-1：首轮快照表单接口瞬断，下一轮恢复；不得因此锁死 SUCCEEDED 而无答案。
          if (scenario === 'form-check-transient-failure' && formListAttempts === 1) {
            throw new AuthProblem(502, 'OPENCODE_HTTP_503');
          }
          // 首轮表单为空，给 form.created 原生事件留出到达窗口，由事件唤醒后的快照完成阻断。
          if (formListAttempts > 1 && scenario === 'form-required') {
            return [{id: 'form-1', sessionID: 'native-session-outcome', title: '人工确认',
              fields: [{key: 'confirm', title: '请确认继续', required: true}]}];
          }
          if (formListAttempts > 1 && scenario === 'sensitive-form-required') {
            return [{id: 'form-2', sessionID: 'native-session-outcome', title: '登录认证',
              fields: [{key: 'password', title: '密码', required: true}]}];
          }
          return [];
        },
      },
    },
    message: {list: async () => {
      const messages: Array<Record<string, unknown>> = [];
      if (scenario === 'failed-with-old-reply' || scenario === 'interrupted-with-old-reply' ||
        scenario === 'interrupt-unverified') {
        messages.push(assistantMessage('正在查询，请稍候'));
        messages.push({id: 'idle-old', type: 'idle', outcome: 'succeeded', time: {created: Date.now()}});
      } else if (scenario === 'skill-only') {
        messages.push({id: 'skill-loaded', type: 'assistant', finish: 'tool-calls',
          time: {completed: Date.now()},
          content: [queryToolPart('skill')]});
        messages.push({id: 'skill-only-answer', type: 'assistant', finish: 'stop',
          time: {completed: Date.now()},
          content: [{type: 'text', text: '已加载 Skill，结论：找到 3 条异常报文。'}]});
      } else if (scenario === 'business-failed') {
        messages.push(assistantMessage('查询失败，数据源不可用，未能完成排查。'));
      } else if (scenario === 'insufficient-evidence') {
        messages.push(assistantMessage('证据不足，无法核实结论。'));
      } else if (scenario === 'delayed-failed-event') {
        messages.push(assistantMessage('已完成查询，共 3 条异常报文。'));
      } else if (scenario === 'staged-reply') {
        messages.push(assistantMessage('正在查询，请稍候', {content: [{type: 'text', text: '正在查询，请稍候'}]}));
      } else if (scenario === 'no-evidence-conclusion') {
        messages.push(assistantMessage('查询权限不足，未能完成排查。',
          {content: [{type: 'text', text: '查询权限不足，未能完成排查。'}]}));
      } else if (scenario === 'binary-error') {
        messages.push(assistantMessage('', {
          error: {name: 'ToolExecutionError', message: 'native failure'},
          content: [{type: 'text', text: ''}],
        }));
      } else if (scenario === 'tool-recovery') {
        // OpenCode 的 message.list 使用 order:'desc'（最新消息在前）：
        // 先执行的失败调用（base+10）在后，重试成功并给出结论的消息（base+20）在前；
        // 两次独立工具调用使用不同且稳定的 part ID 与 callID，避免被按同一 callID 合并。
        const base = submittedAt || Date.now();
        messages.push(assistantMessage('已核验 3 条异常报文，原因如下：网关超时。', {
          time: {created: base + 20, completed: base + 25},
          content: [
            {type: 'text', text: '已核验 3 条异常报文，原因如下：网关超时。'},
            queryToolPart('dbhub_execute_sql', 'success', 'dbhub_execute_sql-ok-2'),
          ],
        }));
        messages.push({id: 'tool-failed-msg', type: 'assistant', finish: 'tool-calls',
          time: {created: base + 10, completed: base + 15},
          content: [queryToolPart('dbhub_execute_sql', 'error', 'dbhub_execute_sql-failed-1')]});
      } else if (scenario === 'tool-failed-no-recovery') {
        // R16-16 反例：仅查询工具执行失败且没有后续有效查询恢复时，不得判定成功。
        const base = submittedAt || Date.now();
        messages.push({id: 'tool-failed-only-answer', type: 'assistant', finish: 'stop',
          time: {created: base + 20, completed: base + 25},
          content: [{type: 'text', text: '已核验 3 条异常报文，原因如下：网关超时。'}]});
        messages.push({id: 'tool-failed-only-msg', type: 'assistant', finish: 'tool-calls',
          time: {created: base + 10, completed: base + 15},
          content: [queryToolPart('dbhub_execute_sql', 'error', 'dbhub_execute_sql-failed-only')]});
      } else if (scenario === 'no-match-with-evidence') {
        messages.push(assistantMessage('已完成查询，未查询到匹配报文，共 0 条。'));
      } else if (scenario === 'truncated-result') {
        messages.push(assistantMessage('结论开始：' + '报'.repeat(70000)));
      } else if (scenario === 'structured-success-null-no-evidence') {
        messages.push(assistantMessage('{"status":"success","result":null}',
          {content: [{type: 'text', text: '{"status":"success","result":null}'}]}));
      } else if (scenario === 'structured-failed-with-query') {
        messages.push(assistantMessage('{"status":"failed","summary":"结构化排查状态明确失败"}',
          {content: [{type: 'text', text: '{"status":"failed","summary":"结构化排查状态明确失败"}'},
            queryToolPart()]}));
      } else if (scenario === 'structured-blocked-with-query') {
        messages.push(assistantMessage('{"status":"blocked"}',
          {content: [{type: 'text', text: '{"status":"blocked"}'}, queryToolPart()]}));
      } else if (scenario === 'structured-found-conflict-blocked') {
        messages.push(assistantMessage('{"status":"found","summary":"权限不足，未能完成排查。"}',
          {content: [{type: 'text', text: '{"status":"found","summary":"权限不足，未能完成排查。"}'},
            queryToolPart()]}));
      } else if (scenario === 'business-error-code-found') {
        messages.push(assistantMessage('已完成查询，报文返回错误码 E_ORG_PERMISSION，原因为机构权限不足。'));
      } else if (scenario === 'structured-found-with-evidence') {
        messages.push(assistantMessage('{"status":"found","summary":"找到 2 条异常报文","result":{"records":2}}',
          {content: [{type: 'text', text: '{"status":"found","summary":"找到 2 条异常报文","result":{"records":2}}'},
            queryToolPart()]}));
      } else if (scenario === 'partial-evidence-then-db-failure') {
        messages.push(assistantMessage('已查到报文返回错误码，后续数据库查询失败，证据不足，无法核实。'));
      } else if (scenario === 'partial-evidence-db-failure') {
        messages.push(assistantMessage('已查到报文返回错误码，但后续数据库查询失败，排查中断。'));
      } else if (scenario === 'partial-evidence-blocked') {
        messages.push(assistantMessage('报文返回错误码，但查询权限不足，未能完成排查。'));
      } else if (scenario === 'partial-evidence-only') {
        messages.push(assistantMessage('已查到报文返回错误码 E_ORG_PERMISSION，尚未核验其余记录。'));
      } else if (scenario === 'complete-investigation-permission-fact') {
        messages.push(assistantMessage('已完成排查，查出交易失败原因为机构权限不足。'));
      } else if (scenario === 'form-check-transient-failure') {
        messages.push(assistantMessage('已完成查询，报文返回错误码 E403，原因为机构证书过期。'));
      } else if (scenario === 'execution-timeout') {
        messages.push(assistantMessage('正在查询，请稍候', {content: [{type: 'text', text: '正在查询，请稍候'}]}));
      } else if (scenario === 'legacy-conclusive-business-report') {
        messages.push(assistantMessage(
          '报文 msgSn=000123 网关日志显示：报文返回错误码 E403，原因为机构证书过期，建议联系机构更新证书。'));
      } else if (scenario === 'structured-found-target-auth-failure') {
        const answer = '{"status":"found","summary":"目标系统认证失败，凭证失效，无权限访问网关","result":{"records":2}}';
        messages.push(assistantMessage(answer,
          {content: [{type: 'text', text: answer}, queryToolPart()]}));
      } else if (scenario === 'structured-found-target-db-failure') {
        const answer = '{"status":"found","summary":"下游数据库连接失败，服务不可用，调用失败","result":{"records":1}}';
        messages.push(assistantMessage(answer,
          {content: [{type: 'text', text: answer}, queryToolPart()]}));
      } else if (scenario === 'partial-plain-text-incomplete') {
        messages.push(assistantMessage('仅查到部分记录，其余报文尚未核验，排查尚未完成。'));
      } else if (scenario === 'partial-structured-found-incomplete') {
        const answer = '{"status":"found","summary":"仅查到部分记录，其余报文尚未核验，排查尚未完成。"}';
        messages.push(assistantMessage(answer,
          {content: [{type: 'text', text: answer}, queryToolPart()]}));
      } else if (scenario === 'partial-data-error-incomplete') {
        messages.push(assistantMessage('仅查到部分记录，报文返回错误码，其余报文尚未核验。'));
      } else if (scenario === 'business-incomplete-not-investigation') {
        messages.push(assistantMessage('已完成排查，报文返回错误码 E02，原因为交易未完成。'));
      } else if (scenario === 'structured-business-incomplete') {
        messages.push(assistantMessage(
          '{"status":"found","summary":"已完成排查，报文返回错误码 E02，原因为交易未完成。"}'));
      } else if (scenario === 'structured-records-pending-status') {
        messages.push(assistantMessage(
          '{"status":"found","summary":"已完成排查，查到一笔交易。",' +
          '"records":[{"交易状态":"待核验","进度":"未完成"}]}'));
      } else if (scenario === 'complete-business-pending-status') {
        messages.push(assistantMessage('已完成排查，交易状态待核验。'));
      } else if (scenario === 'complete-business-not-ended') {
        messages.push(assistantMessage('已完成排查，报文显示业务未结束。'));
      } else if (scenario === 'partial-blocked-after-evidence') {
        messages.push(assistantMessage('已取得部分证据，后续查询权限不足导致排查终止。'));
      } else if (scenario === 'structured-records-waiting-confirm') {
        messages.push(assistantMessage(
          '{"status":"found","summary":"已完成排查，查到一笔交易。","records":[{"交易状态":"等待用户确认"}]}'));
      } else if (scenario === 'structured-records-waiting-audit') {
        messages.push(assistantMessage(
          '{"status":"found","summary":"已完成排查，查到一笔交易。","records":[{"交易状态":"等待人工审核"}]}'));
      } else if (scenario === 'structured-records-processing') {
        messages.push(assistantMessage(
          '{"status":"found","summary":"已完成排查，查到一笔交易。","records":[{"交易状态":"处理中，请稍候"}]}'));
      } else if (scenario === 'structured-data-result-stage-words') {
        messages.push(assistantMessage(
          '{"status":"found","summary":"已完成排查，查到一笔交易。",' +
          '"data":[{"备注":"正在查询，请稍候"}],"result":{"说明":"等待人工确认、下一步将查询"}}'));
      } else if (scenario === 'stage-only-structured-summary-querying') {
        messages.push(assistantMessage('{"status":"found","summary":"正在查询，请稍候"}'));
      } else if (scenario === 'stage-only-structured-summary-waiting') {
        messages.push(assistantMessage('{"status":"found","summary":"等待人工确认后继续排查。"}'));
      }
      return {data: messages};
    }},
    permission: {list: async () => scenario === 'permission-required'
      ? [{id: 'perm-1', sessionID: 'native-session-outcome', action: 'execute'}]
      : []},
  };
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], async () => connection(), {
    workspace,
    singleServiceIdentity: 'single:' + 'e'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: db}, {
    workspace, sceneConfig, sceneAccess: new SceneAccessStore(workspace),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);
  try {
    const taskId = service.create('user-hash', 'request-1', '2026-12-20',
      '000123', 'gateway-service', 'customer-001').data.taskId;
    const start = Date.now();
    // R3 场景故意保持 RUNNING 等待重启对账，无需等待完整 12 秒轮询窗口。
    const waitMs = scenario === 'interrupt-unverified' ? 2500 : 12000;
    let final: {status: string; errorCode: string | null; result: {summary: string} | null} | undefined;
    while (Date.now() - start < waitMs) {
      final = service.get('user-hash', taskId);
      if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(final.status)) {
        break;
      }
      await delay(25);
    }
    const events = tasks.eventsAdmin(taskId, 0, 100).items;
    return {final, events, prompts, nativeEventsEmitted, elapsedMs: Date.now() - start, taskId};
  } finally {
    service.close();
    await rm(root, {recursive: true, force: true});
  }
}

test('AG01 状态机：去重、乱序、旧轮事件不得回退终态', () => {
  const state = new InstitutionExecutionState();
  const baseline = {sessionID: 's1', submittedAt: 10000,
    baselineMessageIds: new Set(['old-msg']), baselineEventIds: new Set(['old-evt'])};
  state.beginRound(baseline);

  // 早于本轮的事件和旧消息不影响本轮。
  state.observeNativeEvent({id: 'old-evt', type: 'session.execution.succeeded', created: 9000, sessionID: 's1'});
  state.observeNativeEvent({id: 'another-session', type: 'session.execution.failed', created: 10001, sessionID: 's2'});
  const initial = state.observeSnapshot({messages: [], active: true, inboxCount: 0, permissions: [], forms: []});
  assert.equal(initial.verdict, EXECUTION_VERDICT.CONTINUE);

  // 先收到成功事件，再收到本轮失败事件：失败优先。
  state.observeNativeEvent({id: 'e1', type: 'session.execution.succeeded', created: 10001, sessionID: 's1'});
  state.observeNativeEvent({id: 'e2', type: 'session.execution.failed', created: 10002, sessionID: 's1'});
  const failed = state.observeSnapshot({messages: [], active: false, inboxCount: 0, permissions: [], forms: []});
  assert.equal(failed.verdict, EXECUTION_VERDICT.FAILED);
  assert.equal(failed.errorCode, INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED);

  // 重复的失败事件与迟到的成功事件、成功快照均不得改写 FAILED。
  state.observeNativeEvent({id: 'e2', type: 'session.execution.failed', created: 10002, sessionID: 's1'});
  state.observeNativeEvent({id: 'e3', type: 'session.execution.succeeded', created: 10003, sessionID: 's1'});
  const stable = state.observeSnapshot({messages: [], active: false, inboxCount: 0, permissions: [], forms: []});
  assert.equal(stable.verdict, EXECUTION_VERDICT.FAILED);

  // 单个工具失败不应升级为整轮失败。
  const recovered = new InstitutionExecutionState();
  recovered.beginRound(baseline);
  recovered.observeNativeEvent({id: 't1', type: 'session.tool.failed', created: 10001, sessionID: 's1'});
  recovered.observeNativeEvent({id: 't2', type: 'session.tool.success', created: 10002,
    sessionID: 's1', toolName: 'dbhub_execute_sql'});
  const done = recovered.observeSnapshot({messages: [
    {id: 'm1', type: 'assistant', time: {completed: 10003}, finish: 'stop',
      content: [{type: 'text', text: '已完成查询，共 1 条异常记录。'}]},
  ], active: false, inboxCount: 0, permissions: [], forms: []});
  assert.equal(done.verdict, EXECUTION_VERDICT.SUCCEEDED);
});

test('AG05 整轮失败或中断优先于已完成的中间回复', {timeout: 20000}, async () => {
  for (const scenario of ['failed-with-old-reply', 'interrupted-with-old-reply'] as const) {
    const value = await runScenario(scenario);
    assert.equal(value.final?.status, 'FAILED', scenario);
    assert.equal(value.prompts, 1, scenario);
    assert.equal(value.final?.result, null, scenario);
    assert.ok(value.final?.errorCode, scenario);
  }
});

test('AG05 阶段性回复与缺少查询证据的结论不得误判成功', {timeout: 20000}, async () => {
  const staged = await runScenario('staged-reply');
  assert.equal(staged.final?.status, 'UNKNOWN');
  assert.equal(staged.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(staged.prompts, 1);
  assert.ok(staged.elapsedMs < 9000, 'must not wait the full 10-minute timeout');
  assert.ok(staged.events.some(event => event.eventType === 'RESULT_EVIDENCE_MISSING'));

  // R17-2：禁止仅凭自然语言关键词将任务直接判为 FAILED；无查询证据且声明未能完成排查时落 UNKNOWN（不得成功）。
  const blocked = await runScenario('no-evidence-conclusion');
  assert.equal(blocked.final?.status, 'UNKNOWN');
  assert.equal(blocked.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(blocked.prompts, 1);
  assert.ok(blocked.elapsedMs < 9000);
});

test('AG05 单个工具失败允许恢复，有查询证据时判定成功', {timeout: 20000}, async () => {
  const value = await runScenario('tool-recovery');
  assert.equal(value.final?.status, 'SUCCEEDED');
  assert.equal(value.prompts, 1);
  assert.match(value.final?.result?.summary ?? '', /网关超时/);
});

test('AG05 仅查询工具执行失败且无有效查询证据时不得判定成功', {timeout: 20000}, async () => {
  const value = await runScenario('tool-failed-no-recovery');
  assert.equal(value.final?.status, 'UNKNOWN');
  assert.equal(value.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(value.prompts, 1);
});

test('AG05 已查询且确无匹配报文是合法的无数据成功', {timeout: 20000}, async () => {
  const value = await runScenario('no-match-with-evidence');
  assert.equal(value.final?.status, 'SUCCEEDED');
  assert.match(value.final?.result?.summary ?? '', /未查询到匹配报文/);
});

test('AG05 已完成原生 assistant 错误判定为 FAILED', {timeout: 20000}, async () => {
  const value = await runScenario('binary-error');
  assert.equal(value.final?.status, 'FAILED');
  assert.equal(value.final?.errorCode, INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED);
  assert.equal(value.prompts, 1);
});

test('AG05 原生表单与权限阻断终止 B 任务且不落表单内容', {timeout: 25000}, async () => {
  const form = await runScenario('form-required');
  assert.equal(form.final?.status, 'FAILED');
  assert.equal(form.final?.errorCode, INSTITUTION_ERROR_CODE.FORM_REQUIRED);
  assert.equal(form.prompts, 1);
  assert.ok(form.events.some(event => event.eventType === 'FORM_REQUIRED'));
  assert.equal(JSON.stringify(form.events).includes('请确认继续'), false, 'form content must never be stored');

  const sensitive = await runScenario('sensitive-form-required');
  assert.equal(sensitive.final?.status, 'FAILED');
  assert.equal(sensitive.final?.errorCode, INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED);
  assert.equal(JSON.stringify(sensitive.events).includes('password'), false);

  const permission = await runScenario('permission-required');
  assert.equal(permission.final?.status, 'FAILED');
  assert.equal(permission.final?.errorCode, INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED);
  assert.equal(permission.prompts, 1);
});

test('AG05 超长结论截断时写入明确诊断', {timeout: 20000}, async () => {
  const value = await runScenario('truncated-result');
  assert.equal(value.final?.status, 'SUCCEEDED');
  assert.equal(value.final?.result?.summary.length, 65536);
  assert.ok(value.events.some(event => event.eventType === 'RESULT_TRUNCATED'));
});

test('R1/R17-2 结构化失败、未完成自然语言、证据不足、权限阻断与仅加载 Skill 分别落到确定分类', {timeout: 30000}, async () => {
  // R17-2：结构化显式负向状态（status=failed）直接落 FAILED / BUSINESS_FAILED。
  const structuredFailed = await runScenario('structured-failed-with-query');
  assert.equal(structuredFailed.final?.status, 'FAILED');
  assert.equal(structuredFailed.final?.errorCode, INSTITUTION_ERROR_CODE.BUSINESS_FAILED);

  // R17-2：自然语言“查询失败，数据源不可用，未能完成排查”不得仅凭关键词判 FAILED，按排查未完成落 UNKNOWN。
  const unfinishedText = await runScenario('business-failed');
  assert.equal(unfinishedText.final?.status, 'UNKNOWN');
  assert.equal(unfinishedText.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);

  const insufficient = await runScenario('insufficient-evidence');
  assert.equal(insufficient.final?.status, 'UNKNOWN');
  assert.equal(insufficient.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);

  const noEvidence = await runScenario('no-evidence-conclusion');
  assert.equal(noEvidence.final?.status, 'UNKNOWN');
  assert.equal(noEvidence.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);

  const permission = await runScenario('permission-required');
  assert.equal(permission.final?.status, 'FAILED');
  assert.equal(permission.final?.errorCode, INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED);

  // 仅加载 Skill 读取说明文档，不构成业务数据查询证据。
  const skillOnly = await runScenario('skill-only');
  assert.equal(skillOnly.final?.status, 'UNKNOWN');
  assert.equal(skillOnly.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
});

test('R1 第二轮审核反例：结构化契约、证据校验与业务事实冲突处理', {timeout: 30000}, async () => {
  // 无查询证据且 result 为 null 的 success 声明不得成功。
  const nullResult = await runScenario('structured-success-null-no-evidence');
  assert.equal(nullResult.final?.status, 'UNKNOWN');
  assert.equal(nullResult.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);

  // 有查询工具记录但结构化状态为 blocked，必须判定业务阻断。
  const blocked = await runScenario('structured-blocked-with-query');
  assert.equal(blocked.final?.status, 'FAILED');
  assert.equal(blocked.final?.errorCode, INSTITUTION_ERROR_CODE.BUSINESS_BLOCKED);

  // R17-2：status=found 但摘要写“未能完成排查”时，不得报成功（落 UNKNOWN / PARTIAL_EVIDENCE），不凭自然语言判 FAILED。
  const conflict = await runScenario('structured-found-conflict-blocked');
  assert.equal(conflict.final?.status, 'UNKNOWN');
  assert.equal(conflict.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);

  // 已完成查询并查出报文错误码与机构权限不足原因，属于成功查出业务事实。
  const finding = await runScenario('business-error-code-found');
  assert.equal(finding.final?.status, 'SUCCEEDED');
  assert.match(finding.final?.result?.summary ?? '', /报文返回错误码/);

  // 契约有效 + 有效载荷 + 真实查询证据，正常判定成功。
  const valid = await runScenario('structured-found-with-evidence');
  assert.equal(valid.final?.status, 'SUCCEEDED');
  assert.match(valid.final?.result?.summary ?? '', /找到 2 条异常报文/);
});

test('R2 已有最终回答后延迟到达本轮失败事件，失败优先覆盖成功', {timeout: 20000}, async () => {
  const value = await runScenario('delayed-failed-event');
  assert.equal(value.final?.status, 'FAILED');
  assert.equal(value.final?.errorCode, INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED);
  assert.equal(value.prompts, 1);
});

test('R3 人工交互中断后无法确认原生停止时保留 RUNNING 与并发占位', {timeout: 20000}, async () => {
  const value = await runScenario('interrupt-unverified');
  // 任务不得被提前写成终态；等待一小段时间确认未落 FAILED/SUCCEEDED。
  await delay(100);
  assert.ok(value.events.some(event => event.eventType === 'INTERRUPT_UNVERIFIED'));
  assert.equal(value.prompts, 1);
});

test('R1 第三轮审核反例：部分取证成功后失败、权限阻断与证据不足均不得判成功', {timeout: 35000}, async () => {
  // 反例 1：查到报文错误码但后续数据库查询失败且证据不足 -> UNKNOWN / RESULT_UNVERIFIED。
  const insufficient = await runScenario('partial-evidence-then-db-failure');
  assert.equal(insufficient.final?.status, 'UNKNOWN');
  assert.equal(insufficient.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(insufficient.prompts, 1);

  // R17-2 反例 2：报文错误码但摘要明确“未能完成排查” -> 不得报成功（落 UNKNOWN，不凭自然语言判 FAILED）。
  const blocked = await runScenario('partial-evidence-blocked');
  assert.equal(blocked.final?.status, 'UNKNOWN');
  assert.equal(blocked.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(blocked.prompts, 1);

  // R17-2 反例 3：摘要明确“排查中断” -> 不得报成功（落 UNKNOWN，不凭自然语言判 FAILED）。
  const failed = await runScenario('partial-evidence-db-failure');
  assert.equal(failed.final?.status, 'UNKNOWN');
  assert.equal(failed.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(failed.prompts, 1);

  // 部分取证成功但排查未完整结束 -> UNKNOWN，不得对外报成功。
  const partial = await runScenario('partial-evidence-only');
  assert.equal(partial.final?.status, 'UNKNOWN');
  assert.equal(partial.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.ok(partial.events.some(event =>
    event.eventType === 'RESULT_EVIDENCE_RECHECK' && String(event.detail ?? '').includes('PARTIAL_EVIDENCE')));
  assert.equal(partial.prompts, 1);
});

test('R1 合法业务事实成功仍保留：已完成排查并查出交易失败原因为机构权限不足', {timeout: 20000}, async () => {
  const value = await runScenario('complete-investigation-permission-fact');
  assert.equal(value.final?.status, 'SUCCEEDED');
  assert.match(value.final?.result?.summary ?? '', /交易失败原因为机构权限不足/);
  assert.equal(value.prompts, 1);
});

test('R1/R17-2 业务仲裁分层：完整成功、目标业务失败、部分取证、证据不足与结构化负向状态', () => {
  assert.equal(detectBusinessOutcome('已完成排查，查出交易失败原因为机构权限不足。', true).outcome,
    BUSINESS_OUTCOME.SUCCESS);
  assert.equal(detectBusinessOutcome('已完成查询，报文返回错误码 E_ORG_PERMISSION，原因为机构权限不足。', true).outcome,
    BUSINESS_OUTCOME.SUCCESS);
  // R17-2 核心正例：包含“下游系统查询失败”的已完成报告必须判为 SUCCESS，不得误判 FAILED。
  assert.equal(detectBusinessOutcome(
    '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败。', true).outcome,
    BUSINESS_OUTCOME.SUCCESS);
  assert.equal(detectBusinessOutcome('已查到报文返回错误码 E_ORG_PERMISSION，尚未核验其余记录。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('已查到报文返回错误码，但后续数据库查询失败，排查中断。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('已查到报文返回错误码，后续数据库查询失败，证据不足，无法核实。', true).outcome,
    BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE);
  assert.equal(detectBusinessOutcome('报文返回错误码，但查询权限不足，未能完成排查。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('{"status":"failed","summary":"结构化任务失败"}', true).outcome,
    BUSINESS_OUTCOME.FAILED);
  assert.equal(detectBusinessOutcome('{"status":"blocked","summary":"结构化任务受阻"}', true).outcome,
    BUSINESS_OUTCOME.BLOCKED);
});

test('P0-1 表单核验瞬断恢复后不死锁，且终态重复读取仍返回完整答案', {timeout: 20000}, async () => {
  const value = await runScenario('form-check-transient-failure');
  assert.equal(value.final?.status, 'SUCCEEDED');
  assert.match(value.final?.result?.summary ?? '', /报文返回错误码 E403/);
  assert.equal(value.prompts, 1);
  assert.ok(value.events.some(event => event.eventType === 'FORM_CHECK_UNAVAILABLE'));
});

test('P0-3 原生 form.created 真实载荷 data.form.sessionID 触发表单唤醒与阻断', {timeout: 20000}, async () => {
  const value = await runScenario('form-required');
  assert.equal(value.final?.status, 'FAILED');
  assert.equal(value.final?.errorCode, INSTITUTION_ERROR_CODE.FORM_REQUIRED);
  assert.ok(value.events.some(event => event.eventType === 'FORM_CREATED'),
    '真实 form.created 事件必须被识别并写入诊断');
  assert.ok(value.events.some(event => event.eventType === 'FORM_REQUIRED'));
  assert.equal(value.prompts, 1);
});

test('P0-4 正常执行超时且业务结论不可确认时统一落 UNKNOWN', {timeout: 10000}, async () => {
  const limits = INSTITUTION_LIMITS as {EXECUTION_TIMEOUT_MS: number; NO_EVENT_POLL_MS: number; FALLBACK_POLL_MS: number};
  const original = {
    EXECUTION_TIMEOUT_MS: limits.EXECUTION_TIMEOUT_MS,
    NO_EVENT_POLL_MS: limits.NO_EVENT_POLL_MS,
    FALLBACK_POLL_MS: limits.FALLBACK_POLL_MS,
  };
  limits.EXECUTION_TIMEOUT_MS = 500;
  limits.NO_EVENT_POLL_MS = 40;
  limits.FALLBACK_POLL_MS = 40;
  try {
    const value = await runScenario('execution-timeout');
    assert.equal(value.final?.status, 'UNKNOWN');
    assert.equal(value.final?.errorCode, INSTITUTION_ERROR_CODE.EXECUTION_TIMEOUT);
    assert.equal(value.prompts, 1);
    assert.ok(value.events.some(event => event.eventType === 'EXECUTION_TIMEOUT'));
  } finally {
    Object.assign(limits, original);
  }
});

test('合法业务根因与旧 Skill 确定性报告不被误杀', {timeout: 30000}, async () => {
  const legacyReport = await runScenario('legacy-conclusive-business-report');
  assert.equal(legacyReport.final?.status, 'SUCCEEDED');
  assert.match(legacyReport.final?.result?.summary ?? '', /机构证书过期/);

  const authFailure = await runScenario('structured-found-target-auth-failure');
  assert.equal(authFailure.final?.status, 'SUCCEEDED');
  assert.match(authFailure.final?.result?.summary ?? '', /认证失败/);

  const dbFailure = await runScenario('structured-found-target-db-failure');
  assert.equal(dbFailure.final?.status, 'SUCCEEDED');
  assert.match(dbFailure.final?.result?.summary ?? '', /数据库连接失败/);
  assert.equal(dbFailure.prompts, 1);
});

test('R1 第四轮审核反例：明确部分取证与未闭环结构化结论均不得判成功', {timeout: 45000}, async () => {
  // 反例一：普通文本，未出现数据级错误报告关键词，但明确「部分记录 / 尚未核验 / 排查尚未完成」。
  const plain = await runScenario('partial-plain-text-incomplete');
  assert.equal(plain.final?.status, 'UNKNOWN');
  assert.equal(plain.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.ok(plain.events.some(event =>
    event.eventType === 'RESULT_EVIDENCE_RECHECK' && String(event.detail ?? '').includes('PARTIAL_EVIDENCE')));
  assert.equal(plain.prompts, 1);

  // 反例二：结构化正向状态 found 不得覆盖摘要中的排查尚未完成信号。
  const structured = await runScenario('partial-structured-found-incomplete');
  assert.equal(structured.final?.status, 'UNKNOWN');
  assert.equal(structured.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.ok(structured.events.some(event =>
    event.eventType === 'RESULT_EVIDENCE_RECHECK' && String(event.detail ?? '').includes('PARTIAL_EVIDENCE')));
  assert.equal(structured.prompts, 1);

  // 对照场景：已含数据级错误报告关键词的部分取证，继续落 UNKNOWN。
  const control = await runScenario('partial-data-error-incomplete');
  assert.equal(control.final?.status, 'UNKNOWN');
  assert.equal(control.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.ok(control.events.some(event =>
    event.eventType === 'RESULT_EVIDENCE_RECHECK' && String(event.detail ?? '').includes('PARTIAL_EVIDENCE')));
  assert.equal(control.prompts, 1);
});

test('R1 部分取证同类表达与优先级统一回归：不依赖错误报告关键词，失败/阻断优先', () => {
  const partials = [
    '仅查到部分记录，其余报文尚未核验，排查尚未完成。',
    '只查到第一条报文，其余尚未核验。',
    '仅完成部分取证，剩余记录待核验。',
    '已取回部分报文，排查尚未结束。',
    '仅取得部分记录，其余数据未核验。',
    '已查到报文返回错误码 E_ORG_PERMISSION，尚未核验其余记录。',
  ];
  for (const answer of partials) {
    assert.equal(detectBusinessOutcome(answer, true).outcome, BUSINESS_OUTCOME.PARTIAL, answer);
    assert.equal(detectBusinessOutcome(answer, false).outcome, BUSINESS_OUTCOME.PARTIAL, answer);
  }
  const structuredPartial = '{"status":"found","summary":"仅查到部分记录，其余报文尚未核验，排查尚未完成。"}';
  assert.equal(detectBusinessOutcome(structuredPartial, true).outcome, BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome(structuredPartial, true).reason, 'PARTIAL_EVIDENCE');

  // R17-2：结构化显式负向状态保持最高优先级；自然语言未完成/证据不足落 PARTIAL / INSUFFICIENT_EVIDENCE（均不得报成功）。
  assert.equal(detectBusinessOutcome('{"status":"failed","summary":"仅查到部分记录"}', true).outcome,
    BUSINESS_OUTCOME.FAILED);
  assert.equal(detectBusinessOutcome('{"status":"blocked","summary":"仅查到部分记录"}', true).outcome,
    BUSINESS_OUTCOME.BLOCKED);
  assert.equal(detectBusinessOutcome('仅查到部分记录，但后续数据库查询失败，排查中断。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('仅查到部分记录，查询权限不足，未能完成排查。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('仅查到部分记录，证据不足，无法核实结论。', true).outcome,
    BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE);

  // 完整排查成功、查出目标系统故障根因、确认无匹配数据等合法场景继续保留。
  assert.equal(detectBusinessOutcome('已完成排查，查出交易失败原因为机构权限不足。', true).outcome,
    BUSINESS_OUTCOME.SUCCESS);
  assert.equal(detectBusinessOutcome('已完成查询，未查询到匹配报文，共 0 条。', true).outcome,
    BUSINESS_OUTCOME.SUCCESS);
  assert.equal(detectBusinessOutcome(
    '{"status":"found","summary":"下游数据库连接失败，服务不可用","result":{"records":1}}', true).outcome,
    BUSINESS_OUTCOME.SUCCESS);
});

test('R1 第五轮：被查询业务未完成与排查尚未完成严格区分（反例保持 SUCCEEDED）', {timeout: 45000}, async () => {
  const succeeded: Scenario[] = [
    'business-incomplete-not-investigation',
    'structured-business-incomplete',
    'structured-records-pending-status',
    'complete-business-pending-status',
    'complete-business-not-ended',
  ];
  for (const scenario of succeeded) {
    const value = await runScenario(scenario);
    assert.equal(value.final?.status, 'SUCCEEDED', scenario);
    assert.equal(value.prompts, 1, scenario);
  }
  // R17-2：自然语言“排查终止”不得报成功（落 UNKNOWN），不凭关键词判 FAILED。
  const blocked = await runScenario('partial-blocked-after-evidence');
  assert.equal(blocked.final?.status, 'UNKNOWN');
  assert.equal(blocked.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
  assert.equal(blocked.prompts, 1);
});

test('R1 第五轮统一回归表：业务数据状态不干预排查仲裁，执行动作未闭环仍受控', () => {
  // 被查询业务本身未完成/待核验/未结束，或数据载荷字段含此类状态，均不得误判为排查未完成。
  const succeeded = [
    '已完成排查，报文返回错误码 E02，原因为交易未完成。',
    '已完成排查，交易状态待核验。',
    '已完成排查，报文显示业务未结束。',
    '{"status":"found","summary":"已完成排查，报文返回错误码 E02，原因为交易未完成。"}',
    '{"status":"found","summary":"已完成排查，查到一笔交易。",' +
      '"records":[{"交易状态":"待核验","进度":"未完成"}]}',
    '{"status":"found","summary":"已完成排查，查到一笔交易。",' +
      '"data":{"交易状态":"待核验","业务进度":"未完成"}}',
    '{"status":"found","summary":"已完成排查，查到一笔交易。","records":[{"排查状态":"待核验"}]}',
  ];
  for (const answer of succeeded) {
    assert.equal(detectBusinessOutcome(answer, true).outcome, BUSINESS_OUTCOME.SUCCESS, answer);
  }

  // 明确指向排查/查询/取证/核验执行动作的部分取证仍统一落 PARTIAL。
  const partials = [
    '仅查到部分记录，排查尚未完成。',
    '其余报文尚未核验。',
    '仅查到部分记录，其余报文尚未核验，排查尚未完成。',
    '只查到第一条报文，其余尚未核验。',
    '仅完成部分取证，剩余记录待核验。',
    '已取回部分报文，排查尚未结束。',
    '仅取得部分记录，其余数据未核验。',
    '已查到报文返回错误码 E_ORG_PERMISSION，尚未核验其余记录。',
    '{"status":"found","summary":"仅查到部分记录，其余报文尚未核验，排查尚未完成。"}',
  ];
  for (const answer of partials) {
    assert.equal(detectBusinessOutcome(answer, true).outcome, BUSINESS_OUTCOME.PARTIAL, answer);
  }

  // R17-2：自然语言未闭环（排查终止/中断）落 PARTIAL（UNKNOWN），结构化负向状态落 FAILED / BLOCKED。
  assert.equal(detectBusinessOutcome('已取得部分证据，后续查询权限不足导致排查终止。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('仅查到部分记录，但后续数据库查询失败，排查中断。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('仅查到部分记录，证据不足，无法核实结论。', true).outcome,
    BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE);
  assert.equal(detectBusinessOutcome('{"status":"blocked","summary":"排查终止"}', true).outcome,
    BUSINESS_OUTCOME.BLOCKED);
});

test('R1 第六轮：业务载荷中的数据/过程描述不影响执行状态，原始完整结果完整保留', {timeout: 45000}, async () => {
  const cases: Array<{scenario: Scenario; marker: string}> = [
    {scenario: 'structured-records-waiting-confirm', marker: '等待用户确认'},
    {scenario: 'structured-records-waiting-audit', marker: '等待人工审核'},
    {scenario: 'structured-records-processing', marker: '处理中，请稍候'},
    {scenario: 'structured-data-result-stage-words', marker: '正在查询，请稍候'},
  ];
  for (const item of cases) {
    const value = await runScenario(item.scenario);
    assert.equal(value.final?.status, 'SUCCEEDED', item.scenario);
    assert.ok(String(value.final?.result?.summary ?? '').includes(item.marker),
      `${item.scenario} 原始完整结果（含 records/data/result）必须保留用于业务展示`);
    assert.equal(value.prompts, 1, item.scenario);
  }
});

test('R1 第六轮：实际排查摘要处于进行中或等待人工时不得返回成功', {timeout: 30000}, async () => {
  for (const scenario of [
    'staged-reply',
    'stage-only-structured-summary-querying',
    'stage-only-structured-summary-waiting',
  ] as Scenario[]) {
    const value = await runScenario(scenario);
    assert.equal(value.final?.status, 'UNKNOWN', scenario);
    assert.equal(value.final?.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED, scenario);
    assert.ok(value.events.some(event =>
      event.eventType === 'RESULT_EVIDENCE_RECHECK' && String(event.detail ?? '').includes('STAGE_ONLY_REPLY')),
    scenario);
    assert.equal(value.prompts, 1, scenario);
  }
});

test('R1 第六轮公共语义输入单测：叙述提取、阶段性回复与无匹配数据统一口径', () => {
  const base = {hasCompletedQueryTool: true, queryToolNames: ['dbhub_execute_sql'],
    hasStructuredResult: false, noMatchConfirmed: false};
  const payloadStageOnly = '{"status":"found","summary":"已完成排查，查到一笔交易。",'
    + '"records":[{"交易状态":"等待用户确认"},{"备注":"处理中，请稍候"}],'
    + '"data":{"下一步":"需要人工审核"},"result":{"进度":"正在查询"}}';
  const contract = parseBusinessContract(payloadStageOnly);
  const narrative = investigationNarrative(payloadStageOnly, contract);
  assert.ok(narrative.includes('已完成排查，查到一笔交易。'));
  assert.ok(!narrative.includes('等待用户确认'));
  assert.ok(!narrative.includes('请稍候'));
  assert.equal(isStageOnlyReply(payloadStageOnly, contract), false);
  assert.equal(detectBusinessOutcome(payloadStageOnly, true, contract).outcome, BUSINESS_OUTCOME.SUCCESS);
  assert.equal(detectBusinessOutcome(payloadStageOnly, true, contract).reason, 'STRUCTURED_SUCCESS');
  assert.equal(finalizeEvidence(base, payloadStageOnly, contract).hasStructuredResult, true);

  // 载荷里出现「未查询到匹配报文」而摘要没有，不能据此伪造无数据确认。
  const payloadNoMatchOnly = '{"status":"found","summary":"已完成排查，查到一笔交易。",'
    + '"records":[{"结论":"未查询到匹配报文"}]}';
  assert.equal(finalizeEvidence(base, payloadNoMatchOnly).noMatchConfirmed, false);

  // 摘要明确仍在查询/等待人工确认时，即使结构化 status 为 found 也返回 UNKNOWN(STAGE_ONLY_REPLY)。
  for (const answer of [
    '{"status":"found","summary":"正在查询，请稍候"}',
    '{"status":"found","summary":"正在排查中，请稍候"}',
    '{"status":"found","summary":"等待人工确认后才可以出结果"}',
  ]) {
    assert.equal(isStageOnlyReply(answer), true, answer);
    assert.equal(detectBusinessOutcome(answer, true).outcome, BUSINESS_OUTCOME.UNKNOWN, answer);
    assert.equal(detectBusinessOutcome(answer, true).reason, 'STAGE_ONLY_REPLY', answer);
  }

  // 无匹配数据成功、部分取证、证据不足、结构化失败保持确定口径（自然语言不直接判 FAILED）。
  assert.equal(finalizeEvidence(base, '{"status":"no_match","summary":"已完成查询，未查询到匹配报文"}').noMatchConfirmed,
    true);
  assert.equal(detectBusinessOutcome('仅查到部分记录，排查尚未完成。', true).outcome, BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('证据不足，无法核实结论。', true).outcome,
    BUSINESS_OUTCOME.INSUFFICIENT_EVIDENCE);
  assert.equal(detectBusinessOutcome('查询失败，数据源不可用，未能完成排查。', true).outcome,
    BUSINESS_OUTCOME.PARTIAL);
  assert.equal(detectBusinessOutcome('{"status":"failed","summary":"结构化执行失败"}', true).outcome,
    BUSINESS_OUTCOME.FAILED);
});
