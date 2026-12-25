/**
 * R14 内网验收专项：业务查询证据识别、OpenCode 2.4.x 字段对齐、Subagent 归属与七字段诊断。
 *
 * 覆盖验收通知第四节全部 13 个测试场景，以及：
 * - 原生事件 success 不带 name 时通过 input.started/called 关联工具名；
 * - 事件与快照同源调用按 callId 去重（evidenceCount 不翻倍）；
 * - 明确配置的 Python 脚本标识与自定义 MCP 查询工具标识；
 * - 诊断落库只含工具名与原因码，不含脚本参数、Token 或业务报文，JSON 完整可解析。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {realTempDir} from '../support/temp-dir.ts';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {InstitutionExecutionState} from '../../apps/server/src/institution/execution-state.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  parseQueryEvidenceDiagnostics,
  serializeQueryEvidenceDiagnostics,
} from '../../apps/server/src/institution/query-evidence.ts';
import type {SnapshotMessage} from '../../apps/server/src/institution/result-evidence.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

/** 按真实 OpenCode 2.4.x 协议构造工具 part：name + id + state.status='completed'。 */
type ToolPart = NonNullable<SnapshotMessage['content']>[number];

function nativeToolPart(input: {
  name: string;
  id: string;
  status?: string;
  input?: Record<string, unknown>;
  text?: string;
  executed?: boolean;
}): ToolPart {
  return {
    type: 'tool',
    name: input.name,
    id: input.id,
    ...(input.executed !== undefined ? {executed: input.executed} : {}),
    state: {
      status: input.status ?? 'completed',
      input: input.input ?? {},
      content: [{type: 'text', text: input.text ?? '查询成功'}],
      ...(input.status === 'error'
        ? {error: {type: 'ToolError', message: 'script failed'}} : {}),
    },
  };
}

function assistantWithParts(
  id: string, text: string, parts: ToolPart[] = [], created = Date.now(),
): SnapshotMessage {
  return {
    id,
    type: 'assistant',
    finish: parts.length ? 'stop' : 'stop',
    time: {created, completed: created + 50},
    content: [...(text ? [{type: 'text', text}] : []), ...parts],
  };
}

// ---------------------------------------------------------------------------
// 1. 纯分类器单测：Shell/Python、PowerShell、MCP、DBHub 与脚本退出码边界
// ---------------------------------------------------------------------------

test('R14-1 分类器：DBHub/Python/bash/shell/PowerShell/自定义 MCP 识别与准备类排除', () => {
  const policy = buildQueryEvidencePolicy({env: {}});
  const queryCases: Array<{name: string; input?: Record<string, unknown>}> = [
    {name: 'dbhub_execute_sql', input: {sql: 'select 1'}},
    {name: 'mcp__dbhub__execute_sql', input: {sql: 'select 1'}},
    {name: 'bash', input: {command: 'python scripts/query_message.py --msgSn M001'}},
    {name: 'bash', input: {command: 'python3 -u ./scripts/queryPacket.py'}},
    {name: 'shell', input: {command: 'python3 scripts/query_report.py | head -20'}},
    {name: 'powershell', input: {command: '& python scripts\\query_message.py --day 2026-12-25'}},
    {name: 'powershell', input: {command: 'python.exe scripts/inspect_message.py'}},
    {name: 'bash', input: {command: 'cd /app/scripts && python query_message.py --msgSn M1'}},
    {name: 'powershell', input: {command: 'python scripts/query_msg.py | Select-Object -First 20'}},
  ];
  for (const item of queryCases) {
    const result = classifyToolObservation({
      name: item.name, status: 'completed', input: item.input,
      outputText: '{"records":[{"id":1}]}', source: 'SNAPSHOT',
    }, policy);
    assert.equal(result.isQuery, true, `${item.name} 应识别为业务查询: ${result.reason}`);
  }

  // R14-5：自定义 MCP 默认不因通用动词放行（含 docs/search/query 组合），必须显式配置。
  for (const unconfigured of ['mcp__institution__query_packets', 'mcp__biz__fetch_report', 'institution_search_message']) {
    const result = classifyToolObservation(
      {name: unconfigured, status: 'completed', source: 'SNAPSHOT'}, policy);
    assert.equal(result.isQuery, false, `${unconfigured} 未配置时不应仅凭动词识别为查询`);
  }

  const ignoredCases: Array<{name: string; input?: Record<string, unknown>; status?: string;
    exitCode?: number; outputText?: string; executed?: boolean; reason: string}> = [
    {name: 'skill', input: {name: 'institution-log-query'}, reason: 'PREPARATION_ONLY'},
    {name: 'read', input: {filePath: 'SKILL.md'}, reason: 'PREPARATION_ONLY'},
    {name: 'glob', input: {pattern: '*.md'}, reason: 'PREPARATION_ONLY'},
    {name: 'bash', input: {command: 'ls -la'}, reason: 'DIRECTORY_OR_FILE_READ'},
    {name: 'powershell', input: {command: 'Get-ChildItem -Force'}, reason: 'DIRECTORY_OR_FILE_READ'},
    {name: 'bash', input: {command: 'cat README.md'}, reason: 'DIRECTORY_OR_FILE_READ'},
    {name: 'bash', input: {command: 'python scripts/deploy_tool.py --help'}, reason: 'SCRIPT_HELP_ONLY'},
    {name: 'bash', input: {command: 'python scripts/helper.py --token secret-value'},
      reason: 'QUERY_SCRIPT_NOT_RECOGNIZED'},
    {name: 'bash', input: {command: 'python scripts/query_msg.py'},
      outputText: '{"success":false,"message":"query backend error"}',
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: 'bash', input: {command: 'python scripts/query_msg.py'},
      outputText: 'Traceback (most recent call last):\nRuntimeError: connect timeout',
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: 'bash', input: {command: 'python scripts/query_msg.py'}, exitCode: 1,
      reason: 'TOOL_FAILED'},
    {name: 'dbhub_execute_sql', status: 'error', reason: 'TOOL_FAILED'},
    {name: 'dbhub_search_objects', reason: 'METADATA_LOOKUP_ONLY'},
    {name: 'mcp__ticket__create_ticket', reason: 'MCP_TOOL_NOT_QUERY'},
    {name: 'mcp__filesystem__read_text_file', reason: 'MCP_TOOL_NOT_QUERY'},
    {name: 'task', reason: 'ORCHESTRATION_WRAPPER_ONLY'},
    {name: 'bash', input: {command: 'python query_msg.py'}, executed: false, reason: 'TOOL_NOT_EXECUTED'},
  ];
  for (const item of ignoredCases) {
    const result = classifyToolObservation({
      name: item.name, status: item.status ?? 'completed', input: item.input,
      outputText: item.outputText, exitCode: item.exitCode, executed: item.executed, source: 'SNAPSHOT',
    }, policy);
    assert.equal(result.isQuery, false, `${item.name} 不应识别为业务查询`);
    assert.equal(result.reason, item.reason, item.name);
  }

  // 配置扩展：显式声明非典型命名的业务脚本与自定义 MCP 工具后可识别。
  const customPolicy = buildQueryEvidencePolicy({
    scriptIdentifiers: ['collect_info.py'],
    mcpToolNames: ['biz_rpc_01', 'mcp__institution__query_packets'],
    env: {},
  });
  assert.equal(classifyToolObservation({
    name: 'bash', status: 'completed', input: {command: 'python scripts/collect_info.py --msg 1'},
    outputText: '{"records":[1]}', source: 'EVENT',
  }, customPolicy).isQuery, true);
  assert.equal(classifyToolObservation(
    {name: 'biz_rpc_01', status: 'completed', source: 'EVENT'}, customPolicy).isQuery, true);
  assert.equal(classifyToolObservation(
    {name: 'mcp__institution__query_packets', status: 'completed', source: 'EVENT'}, customPolicy).isQuery, true);
});

// ---------------------------------------------------------------------------
// 2. 状态机单测：原生事件 name 关联、事件+快照去重、跨会话与旧轮证据隔离
// ---------------------------------------------------------------------------

function makeRoundState(policy = buildQueryEvidencePolicy({env: {}})) {
  const state = new InstitutionExecutionState();
  state.beginRound({
    sessionID: 'root-s',
    submittedAt: 10000,
    baselineMessageIds: new Set<string>(),
    baselineEventIds: new Set<string>(),
  }, {queryPolicy: policy});
  return state;
}

test('R14-2 事件流 success 无 name 时按 callId 关联工具名，快照补偿并与事件去重', () => {
  const state = makeRoundState();
  state.observeNativeEvent({id: 'e1', type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-s', toolCallId: 'call-bash-1', toolName: 'bash'});
  state.observeNativeEvent({id: 'e2', type: 'session.tool.called', created: 10120,
    sessionID: 'root-s', toolCallId: 'call-bash-1',
    toolInput: {command: 'python scripts/query_message.py --msgSn M1'}});
  // success 事件刻意不带 toolName，且不含 input：完全依赖 callId 关联。
  state.observeNativeEvent({id: 'e3', type: 'session.tool.success', created: 10200,
    sessionID: 'root-s', toolCallId: 'call-bash-1', executed: true,
    toolOutputText: '{"records":[{"id":1}]}'});

  const afterEvent = state.observeSnapshot({
    messages: [assistantWithParts('m1', '已完成排查，找到 1 条报文。', [], 10150)],
    active: false, inboxCount: 0, permissions: [], forms: [],
    eventCapability: 'UNAVAILABLE',
  });
  assert.equal(afterEvent.verdict, 'SUCCEEDED');
  assert.ok(afterEvent.evidence?.queryEvidence?.evidenceSource.includes('EVENT'));

  // 另一轮验证同一 callId 同时出现在事件与快照时只计 1 条证据。
  const state2 = makeRoundState();
  state2.observeNativeEvent({type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-s', toolCallId: 'call-9', toolName: 'dbhub_execute_sql'});
  state2.observeNativeEvent({type: 'session.tool.success', created: 10200,
    sessionID: 'root-s', toolCallId: 'call-9', executed: true});
  state2.observeNativeEvent({type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const merged = state2.observeSnapshot({
    messages: [assistantWithParts('m2', '已完成排查，找到 2 条记录。', [
      nativeToolPart({name: 'dbhub_execute_sql', id: 'call-9', text: '{"rows":2}'}),
    ], 10150)],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'ONLINE',
  });
  assert.equal(merged.verdict, 'SUCCEEDED');
  assert.equal(merged.evidence?.queryEvidence?.evidenceCount, 1);
  assert.deepEqual(merged.evidence?.queryEvidence?.evidenceSource, ['EVENT', 'SNAPSHOT']);
});

test('R14-2 其他 Session 事件、过期子会话与基线前旧消息均不得复用为当前轮证据', () => {
  const state = makeRoundState();
  state.observeNativeEvent({type: 'session.tool.input.started', created: 10100,
    sessionID: 'foreign-s', toolCallId: 'foreign-call', toolName: 'dbhub_execute_sql'});
  state.observeNativeEvent({type: 'session.tool.success', created: 10150,
    sessionID: 'foreign-s', toolCallId: 'foreign-call', toolName: 'dbhub_execute_sql'});
  // 子会话 createdAt 早于本轮投递，属于旧轮子会话。
  const result = state.observeSnapshot({
    messages: [
      assistantWithParts('old', '旧回复', [
        {type: 'tool', name: 'dbhub_execute_sql', id: 'old-call',
          state: {status: 'completed', input: {}, content: [{type: 'text', text: 'ok'}]}},
      ], 5000),
    ],
    active: false, inboxCount: 0, permissions: [], forms: [],
    eventCapability: 'UNAVAILABLE',
    childSessions: [{
      sessionID: 'old-child', createdAt: 5000,
      messages: [assistantWithParts('cm', '旧子会话查询', [
        nativeToolPart({name: 'dbhub_execute_sql', id: 'old-sub-call'}),
      ], 5100)],
    }],
  });
  // 主会话旧消息（created 5000 << submittedAt 10000）被时间边界剔除后，本轮无最终结论，保持 CONTINUE；
  // 外部 Session 事件与过期子会话均不得产生任何查询证据。
  assert.equal(result.verdict, 'CONTINUE');
  assert.equal(result.evidence?.queryEvidence?.evidenceCount, 0);
  assert.deepEqual(result.evidence?.queryEvidence?.observedTools, []);
  assert.equal(result.evidence?.queryEvidence?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
});

test('R14-2 子会话原生终态事件不提前结束主会话，子会话事件与快照按子会话+callId 合并', () => {
  const state = makeRoundState();
  const first = state.observeSnapshot({
    messages: [],
    active: true, inboxCount: 1, permissions: [], forms: [],
    eventCapability: 'ONLINE',
    childSessions: [{sessionID: 'child-1', createdAt: 10050, messages: []}],
  });
  assert.equal(first.verdict, 'CONTINUE');
  // 子会话自己的 execution.succeeded 不能让主会话 roundSucceeded 置位。
  state.observeNativeEvent({type: 'session.execution.succeeded', created: 10200, sessionID: 'child-1'});
  // 子会话原生工具事件按 EVENT 之外归属 SUBAGENT，随后同一 callId 的子会话快照合并去重。
  state.observeNativeEvent({type: 'session.tool.input.started', created: 10210,
    sessionID: 'child-1', toolCallId: 'shared-sub-call', toolName: 'bash'});
  state.observeNativeEvent({type: 'session.tool.called', created: 10215,
    sessionID: 'child-1', toolCallId: 'shared-sub-call',
    toolInput: {command: 'python scripts/query_message.py'}});
  state.observeNativeEvent({type: 'session.tool.success', created: 10220,
    sessionID: 'child-1', toolCallId: 'shared-sub-call', executed: true});
  const merged = state.observeSnapshot({
    messages: [assistantWithParts('m-child', '已完成排查，找到 1 条记录。', [], 10250)],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'ONLINE',
    childSessions: [{
      sessionID: 'child-1', createdAt: 10050,
      messages: [assistantWithParts('cm', '子会话查询完成', [
        nativeToolPart({name: 'bash', id: 'shared-sub-call',
          input: {command: 'python scripts/query_message.py'}, text: '{"records":[{"id":"SUB001"}]}'}),
      ], 10225)],
    }],
  });
  // 子会话事件与快照已合并成 1 条 SUBAGENT 证据，但主会话尚未收到自身 execution.succeeded，仍为 CONTINUE。
  assert.equal(merged.verdict, 'CONTINUE');
  assert.equal(merged.evidence?.queryEvidence?.evidenceCount, 1);
  assert.deepEqual(merged.evidence?.queryEvidence?.evidenceSource, ['SUBAGENT']);
  state.observeNativeEvent({type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const afterRootDone = state.observeSnapshot({
    messages: [assistantWithParts('m-child', '已完成排查，找到 1 条记录。', [], 10250)],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'ONLINE',
    childSessions: [{
      sessionID: 'child-1', createdAt: 10050,
      messages: [assistantWithParts('cm', '子会话查询完成', [
        nativeToolPart({name: 'bash', id: 'shared-sub-call',
          input: {command: 'python scripts/query_message.py'}, text: '{"records":[{"id":"SUB001"}]}'}),
      ], 10225)],
    }],
  });
  assert.equal(afterRootDone.verdict, 'SUCCEEDED');
  assert.equal(afterRootDone.evidence?.queryEvidence?.evidenceCount, 1);
});

test('R14-3 诊断序列化保持 JSON 完整且不超过 960 字符预算', () => {
  const many = Array.from({length: 40}, (_, i) => `very_long_mcp_tool_name_prefix_${i}_abcdefg`);
  const text = serializeQueryEvidenceDiagnostics({
    observedTools: many,
    successfulTools: many,
    recognizedQueryTools: [],
    ignoredTools: many.map(name => ({name, reason: 'QUERY_SCRIPT_NOT_RECOGNIZED'})),
    evidenceSource: [],
    evidenceCount: 0,
    rejectionReason: 'QUERY_EVIDENCE_MISSING',
  });
  assert.ok(text.length <= 960);
  const parsed = parseQueryEvidenceDiagnostics(text);
  assert.equal(parsed?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
  assert.ok((parsed?.observedTools.length ?? 0) >= 4);
});

// ---------------------------------------------------------------------------
// 3. 端到端场景：真实 InstitutionIntegration + SQLite 跑通知要求的 13 个场景
// ---------------------------------------------------------------------------

type E2EScenario =
  | 'dbhub-success'
  | 'bash-python'
  | 'shell-python'
  | 'powershell-python'
  | 'custom-mcp'
  | 'subagent-query'
  | 'skill-only'
  | 'dir-only'
  | 'python-failed'
  | 'exit0-script-error'
  | 'exit0-target-error-code'
  | 'no-match-success'
  | 'snapshot-compensation'
  | 'foreign-session-rejected'
  | 'unrecognized-tool-diag'
  | 'subagent-native-event';

type ToolSpec = Parameters<typeof nativeToolPart>[0];

const SCENARIO_SETUP: Record<E2EScenario, {
  answer: string;
  parts: ToolSpec[];
  extraMessages?: (created: number) => SnapshotMessage[];
  emitSuccessEvent: boolean;
  emitForeignToolEvents?: boolean;
  children?: (rootID: string, created: number) => Array<Record<string, unknown>>;
  childMessages?: Record<string, SnapshotMessage[]>;
}> = {
  'dbhub-success': {
    answer: '已完成排查，查到 3 条异常报文，原因为机构证书过期。',
    parts: [{name: 'dbhub_execute_sql', id: 'c-db', text: '{"rows":[{"err":"E403"}]}'}],
    emitSuccessEvent: true,
  },
  'bash-python': {
    answer: '已完成排查，报文返回错误码 E02，原因为交易未完成。',
    parts: [{name: 'bash', id: 'c-bash',
      input: {command: 'python scripts/query_message.py --msgSn M001 --token secret-abc'},
      text: '{"records":[{"code":"E02"}]}'}],
    emitSuccessEvent: true,
  },
  'shell-python': {
    answer: '已完成排查，查到 2 条记录。',
    parts: [{name: 'shell', id: 'c-sh', input: {command: 'python3 ./scripts/queryPacket.py'},
      text: '{"records":[{"id":"S1"},{"id":"S2"}]}'}],
    emitSuccessEvent: true,
  },
  'powershell-python': {
    answer: '已完成排查，查到 1 条记录。',
    parts: [{name: 'powershell', id: 'c-ps', input: {command: 'python.exe scripts\\query_msg.py -Id M9'},
      text: '{"records":[{"id":"M9"}]}'}],
    emitSuccessEvent: true,
  },
  'custom-mcp': {
    answer: '已完成排查，查到 4 条匹配报文。',
    parts: [{name: 'mcp__institution__query_packets', id: 'c-mcp', input: {day: '2026-12-20'}}],
    emitSuccessEvent: true,
  },
  'subagent-query': {
    answer: '已完成排查，子 Agent 查到 1 条交易失败原因记录。',
    parts: [{name: 'task', id: 'c-task', input: {description: '查询报文'}}],
    emitSuccessEvent: true,
  },
  'skill-only': {
    answer: '已加载 Skill，结论：找到 3 条异常报文。',
    parts: [{name: 'skill', id: 'c-skill', input: {name: 'institution-log-query'}}],
    emitSuccessEvent: true,
  },
  'dir-only': {
    answer: '已完成排查，目录中共有 5 个文件。',
    parts: [{name: 'bash', id: 'c-dir', input: {command: 'ls -la'}}],
    emitSuccessEvent: true,
  },
  'python-failed': {
    answer: '已完成排查，找到 2 条异常报文（实际脚本超时未完成）。',
    parts: [{name: 'bash', id: 'c-fail',
      input: {command: 'python scripts/query_message.py --msgSn M002'}, status: 'error',
      text: 'TimeoutError'}],
    emitSuccessEvent: true,
  },
  'exit0-script-error': {
    answer: '已完成排查，找到 2 条异常报文。',
    parts: [{name: 'bash', id: 'c-exit0',
      input: {command: 'python scripts/query_message.py --msgSn M003'},
      text: '{"success":false,"message":"查询服务返回业务错误"}'}],
    emitSuccessEvent: true,
  },
  'exit0-target-error-code': {
    answer: '已完成排查，报文返回错误码 E02，原因为交易未完成。',
    parts: [{name: 'bash', id: 'c-biz-err',
      input: {command: 'python scripts/query_message.py --msgSn M004'},
      text: '{"records":[{"code":"E02","desc":"交易未完成"}]}'}],
    emitSuccessEvent: true,
  },
  'no-match-success': {
    answer: '已完成查询，未查询到匹配报文，共 0 条。',
    parts: [{name: 'dbhub_execute_sql', id: 'c-zero', text: '{"rows":[],"count":0}'}],
    emitSuccessEvent: true,
  },
  'snapshot-compensation': {
    answer: '已完成排查，快照记录显示查到 2 条报文。',
    parts: [{name: 'bash', id: 'c-snap-only',
      input: {command: 'python scripts/query_message.py'}, text: '{"records":[1,2]}'}],
    // 事件流只发整轮成功，不发任何工具事件，验证快照补偿。
    emitSuccessEvent: true,
  },
  'foreign-session-rejected': {
    answer: '已完成排查，找到 9 条异常报文。',
    parts: [{name: 'skill', id: 'c-skill-foreign', input: {name: 'institution-log-query'}}],
    emitSuccessEvent: true,
    emitForeignToolEvents: true,
  },
  'unrecognized-tool-diag': {
    answer: '已完成排查，找到 2 条异常报文。',
    parts: [{name: 'bash', id: 'c-unknown',
      input: {command: 'python scripts/collect_helper.py --token top-secret-token-999 --msgSn M009'},
      text: 'ok'}],
    emitSuccessEvent: true,
  },
  'subagent-native-event': {
    answer: '已完成排查，子 Agent 找到 1 条异常报文。',
    // 根会话与子会话快照中都不放业务查询工具 part，只保留 task 包装器；
    // 业务查询证据只能来自事件订阅路由过来的子会话原生工具事件。
    parts: [{name: 'task', id: 'c-task-native', input: {description: '查询报文'}}],
    emitSuccessEvent: true,
  },
};

async function runEvidenceScenario(scenario: E2EScenario) {
  const spec = SCENARIO_SETUP[scenario];
  // R14-5：自定义 MCP 业务查询通过场景环境变量显式配置，E2E 结束后恢复原环境变量。
  const savedMcpEnv = process.env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS;
  if (scenario === 'custom-mcp') {
    process.env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS = 'mcp__institution__query_packets';
  } else {
    delete process.env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS;
  }
  const root = await realTempDir('inst-r14-');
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
  const db = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(db, workspace);
  let submittedAt = 0;
  let promptDelivered = false;
  const rootSessionID = 'native-r14-root';
  const childID = 'native-r14-child';
  const childCreatedAt = Date.now();
  const subMessages = scenario === 'subagent-query'
    ? [assistantWithParts('sub-final', '子会话完成查询', [
      nativeToolPart({name: 'bash', id: 'sub-bash',
        input: {command: 'python scripts/query_message.py --msgSn M008'},
        text: '{"records":[{"msgSn":"M008"}]}'}),
    ], childCreatedAt)]
    : [];
  let childDiscovered = false;
  const foreignChildMessages = scenario === 'foreign-session-rejected'
    ? [assistantWithParts('foreign-child-msg', '其他会话查询', [
      nativeToolPart({name: 'dbhub_execute_sql', id: 'foreign-sub-q'}),
    ], childCreatedAt)]
    : [];

  const native = {
    event: {subscribe: async function* ({signal}: {signal: AbortSignal}) {
      while (!promptDelivered && !signal.aborted) {
        await delay(5);
      }
      if (signal.aborted) {
        return;
      }
      if (spec.emitForeignToolEvents) {
        yield {id: 'foreign-e1', type: 'session.tool.input.started', created: Date.now(),
          data: {sessionID: 'foreign-session', id: 'foreign-tc', name: 'dbhub_execute_sql'}};
        yield {id: 'foreign-e2', type: 'session.tool.success', created: Date.now(),
          data: {sessionID: 'foreign-session', id: 'foreign-tc', executed: true}};
      }
      if (scenario === 'subagent-native-event') {
        // 等子会话先被快照归属核验（进入状态机 childSessionIDs），再发送子会话原生工具事件。
        for (let i = 0; i < 200 && !childDiscovered && !signal.aborted; i++) {
          await delay(5);
        }
        // 同一 toolCallId 用不同事件 ID 重复发送三轮，既保证至少一轮落在 childSessionIDs 登记之后，
        // 也验证事件 ID 去重与同一 callId 证据不重复计数。
        for (let round = 1; round <= 3 && !signal.aborted; round++) {
          const ts = Date.now();
          yield {id: `sub-e1-${round}`, type: 'session.tool.input.started', created: ts,
            data: {sessionID: childID, id: 'sub-native-q', name: 'bash'}};
          yield {id: `sub-e2-${round}`, type: 'session.tool.called', created: ts + 1,
            data: {sessionID: childID, id: 'sub-native-q',
              input: {command: 'python scripts/query_message.py --msgSn SUB001'}}};
          yield {id: `sub-e3-${round}`, type: 'session.tool.success', created: ts + 3,
            data: {sessionID: childID, id: 'sub-native-q', executed: true,
              content: [{type: 'text', text: '{"records":[{"id":"SUB001"}]}'}]}};
          await delay(40);
        }
      }
      if (spec.emitSuccessEvent) {
        yield {id: 'evt-ok-' + scenario, type: 'session.execution.succeeded', created: Date.now(),
          data: {sessionID: rootSessionID}};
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
        id: rootSessionID, location: input.location, permissions: input.permissions,
      }),
      list: async (input: {parentID?: string}) => {
        if ((scenario === 'subagent-query' || scenario === 'subagent-native-event') &&
          input?.parentID === rootSessionID) {
          childDiscovered = true;
          return {data: [{id: childID, parentID: rootSessionID, time: {created: childCreatedAt},
            location: {directory: workspace}}]};
        }
        // 故意把不属于当前根的会话塞入返回，验证严格 parentID 复核。
        if (scenario === 'foreign-session-rejected' && input?.parentID === rootSessionID) {
          return {data: [{id: 'foreign-child-not-mine', parentID: 'some-other-parent',
            time: {created: Date.now()}, location: {directory: workspace}}]};
        }
        return {data: []};
      },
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
      if (sessionID === childID) {
        return {data: subMessages};
      }
      if (sessionID === 'foreign-child-not-mine') {
        return {data: foreignChildMessages};
      }
      if (sessionID !== rootSessionID) {
        return {data: []};
      }
      const created = submittedAt || childCreatedAt;
      const messages: SnapshotMessage[] = [];
      if (spec.parts.length) {
        messages.push({
          id: 'tool-msg', type: 'assistant', finish: 'tool-calls',
          time: {created, completed: created + 20},
          content: spec.parts.map(p => nativeToolPart(p)),
        });
      }
      messages.push(assistantWithParts('final-msg', spec.answer, [], created + 30));
      return {data: messages};
    }},
    permission: {list: async () => []},
  };

  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], async () => connection(), {
    workspace, singleServiceIdentity: 'single:' + 'f'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: db}, {
    workspace, sceneConfig, sceneAccess: new SceneAccessStore(workspace),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);

  try {
    const taskId = service.create('user-hash-r14', 'req-r14-' + scenario, '2026-12-20',
      '000123', 'gateway-service', 'customer-r14').data.taskId;
    const deadline = Date.now() + 15000;
    let final = service.get('user-hash-r14', taskId);
    while (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(final.status) && Date.now() < deadline) {
      await delay(25);
      final = service.get('user-hash-r14', taskId);
    }
    const detail = tasks.detailAdmin(taskId);
    const logItems = tasks.eventsAdmin(taskId, 0, 100).items;
    const diagLog = logItems.find(item => item.eventType === 'QUERY_EVIDENCE_DIAGNOSTIC');
    return {
      final,
      detail,
      diag: detail.queryEvidence,
      diagLog,
      rawDetail: diagLog?.detail ?? '',
    };
  } finally {
    service.close();
    if (savedMcpEnv === undefined) {
      delete process.env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS;
    } else {
      process.env.HARNESS_INSTITUTION_QUERY_MCP_TOOLS = savedMcpEnv;
    }
    await rm(root, {recursive: true, force: true});
  }
}

async function withScenario<T>(scenario: E2EScenario, fn: (result: {
  final: {status: string; errorCode: string | null; result: {summary: string} | null};
  detail: ReturnType<InstitutionTaskStore['detailAdmin']>;
  diag: ReturnType<typeof parseQueryEvidenceDiagnostics>;
  diagLog: ReturnType<InstitutionTaskStore['eventsAdmin']>['items'][number] | undefined;
  rawDetail: string;
}) => Promise<T>): Promise<T> {
  return fn(await runEvidenceScenario(scenario));
}

test('R14 必测表：DBHub、bash/shell/PowerShell Python 脚本与自定义 MCP 查询均 SUCCEEDED', async () => {
  for (const scenario of ['dbhub-success', 'bash-python', 'shell-python',
    'powershell-python', 'custom-mcp'] as const) {
    await withScenario(scenario, async result => {
      assert.equal(result.final.status, 'SUCCEEDED', scenario);
      assert.ok(result.detail.result?.summary.length, scenario);
      assert.ok((result.diag?.evidenceCount ?? 0) >= 1, scenario);
      assert.equal(result.diag?.rejectionReason, 'NONE');
      assert.equal(result.diagLog?.queryEvidence?.evidenceCount, result.diag?.evidenceCount);
    });
  }
});

test('R14 必测表：Subagent 完成可验证的业务查询 -> SUCCEEDED 且来源标记 SUBAGENT', async () => {
  await withScenario('subagent-query', async result => {
    assert.equal(result.final.status, 'SUCCEEDED');
    assert.ok(result.diag?.evidenceSource.includes('SUBAGENT'));
    assert.ok(!result.diag?.evidenceSource.includes('SNAPSHOT'));
    assert.ok(result.diag?.ignoredTools.some(item =>
      item.name === 'task' && item.reason === 'ORCHESTRATION_WRAPPER_ONLY'));
    assert.equal(result.diag?.evidenceCount, 1);
  });
});

test('R14 必测表：仅加载 Skill、仅目录查看、Python 失败与退出码 0 脚本错误均不得成功', async () => {
  await withScenario('skill-only', async result => {
    assert.notEqual(result.final.status, 'SUCCEEDED');
    assert.equal(result.final.status, 'UNKNOWN');
    assert.ok(result.diag?.ignoredTools.some(item =>
      item.name === 'skill' && item.reason === 'PREPARATION_ONLY'));
  });
  await withScenario('dir-only', async result => {
    assert.notEqual(result.final.status, 'SUCCEEDED');
    assert.ok(result.diag?.successfulTools.includes('bash'));
    assert.ok(result.diag?.ignoredTools.some(item =>
      item.name === 'bash' && item.reason === 'DIRECTORY_OR_FILE_READ'));
  });
  await withScenario('python-failed', async result => {
    assert.notEqual(result.final.status, 'SUCCEEDED');
    assert.equal(result.final.status, 'UNKNOWN');
    assert.ok(result.diag?.ignoredTools.some(item =>
      item.name === 'bash' && item.reason === 'TOOL_FAILED'));
    assert.equal(result.diag?.evidenceCount, 0);
  });
  await withScenario('exit0-script-error', async result => {
    assert.notEqual(result.final.status, 'SUCCEEDED');
    assert.equal(result.final.status, 'UNKNOWN');
    assert.ok(result.diag?.ignoredTools.some(item =>
      item.name === 'bash' && item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'));
  });
  // 对照：脚本退出码 0 且正常返回业务数据（目标交易本身报错 E02）仍然允许 SUCCEEDED。
  await withScenario('exit0-target-error-code', async result => {
    assert.equal(result.final.status, 'SUCCEEDED');
    assert.match(result.detail.result?.summary ?? '', /E02/);
  });
});

test('R14 必测表：无匹配数据成功、原生事件缺失快照补偿、其他 Session 禁止复用', async () => {
  await withScenario('no-match-success', async result => {
    assert.equal(result.final.status, 'SUCCEEDED');
    assert.equal(result.diag?.rejectionReason, 'NONE');
  });
  await withScenario('snapshot-compensation', async result => {
    assert.equal(result.final.status, 'SUCCEEDED');
    assert.ok(result.diag?.evidenceSource.includes('SNAPSHOT'));
    assert.ok(!result.diag?.evidenceSource.includes('EVENT'));
    assert.equal(result.diag?.evidenceCount, 1);
  });
  await withScenario('foreign-session-rejected', async result => {
    assert.notEqual(result.final.status, 'SUCCEEDED');
    assert.equal(result.final.status, 'UNKNOWN');
    assert.equal(result.diag?.evidenceCount, 0);
    assert.deepEqual(result.diag?.recognizedQueryTools, []);
    assert.ok(!result.diag?.observedTools.includes('dbhub_execute_sql'));
  });
});

test('R14-2 子会话快照无查询 part 时，已归属子会话的原生工具事件可独立支撑 SUCCEEDED', async () => {
  await withScenario('subagent-native-event', async result => {
    assert.equal(result.final.status, 'SUCCEEDED');
    assert.ok(result.diag?.evidenceSource.includes('SUBAGENT'));
    assert.ok(!result.diag?.evidenceSource.includes('SNAPSHOT'));
    assert.equal(result.diag?.evidenceCount, 1);
    assert.deepEqual(result.diag?.recognizedQueryTools, ['bash']);
  });
});

test('R14-3 工具成功但未识别：七字段诊断齐全、明确原因且不泄露脚本参数与 Token', async () => {
  await withScenario('unrecognized-tool-diag', async result => {
    assert.equal(result.final.status, 'UNKNOWN');
    assert.equal(result.final.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
    const diag = result.diag;
    assert.ok(diag);
    assert.ok(diag.observedTools.includes('bash'));
    assert.ok(diag.successfulTools.includes('bash'));
    assert.deepEqual(diag.recognizedQueryTools, []);
    assert.ok(diag.ignoredTools.some(item =>
      item.name === 'bash' && item.reason === 'QUERY_SCRIPT_NOT_RECOGNIZED'));
    assert.deepEqual(diag.evidenceSource, []);
    assert.equal(diag.evidenceCount, 0);
    assert.equal(diag.rejectionReason, 'QUERY_EVIDENCE_MISSING');

    assert.ok(result.rawDetail.length > 0 && result.rawDetail.length <= 1024);
    assert.ok(JSON.parse(result.rawDetail));
    for (const sensitive of ['top-secret-token-999', '--token', 'collect_helper.py', 'M009']) {
      assert.ok(!result.rawDetail.includes(sensitive), `诊断不应泄露 ${sensitive}`);
    }
  });
});
