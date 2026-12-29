/**
 * P0 定向回归：OpenCode executed 字段语义（providerExecuted）不得作为「未执行」判据。
 *
 * OpenCode 2.4.2 的 executed 来源于 providerExecuted（是否由模型提供方执行），
 * 本地正常执行成功的工具同样可能返回 executed:false。
 * 工具执行状态只依据 OpenCode 成功/失败事件与 state.status，同时保留退出码、
 * 业务查询工具识别与脚本输出契约校验。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  InstitutionExecutionState,
  type NativeEventInput,
  type SnapshotFacts,
} from '../../apps/server/src/institution/execution-state.ts';
import {buildQueryEvidencePolicy, classifyToolObservation} from '../../apps/server/src/institution/query-evidence.ts';
import type {ToolObservation} from '../../apps/server/src/institution/query-evidence-policy.ts';
import type {SnapshotMessage} from '../../apps/server/src/institution/result-evidence.ts';

const policy = buildQueryEvidencePolicy({env: {}});
const SUBMITTED_AT = 10000;
const VALID_QUERY_OUTPUT = '{"records":[{"id":"M001"}]}';

// 模拟上游真实 OpenCode 事件携带 executed 字段，以变量传入状态机（不进入状态机类型）。
type RawNativeEvent = NativeEventInput & {executed?: boolean};

function makeState(sessionID = 'root-s'): InstitutionExecutionState {
  const state = new InstitutionExecutionState();
  state.beginRound({sessionID, submittedAt: SUBMITTED_AT,
    baselineMessageIds: new Set(), baselineEventIds: new Set()}, {queryPolicy: policy});
  return state;
}

function toolPart(input: {
  name: string;
  id: string;
  status?: string;
  input?: Record<string, unknown>;
  text?: string;
  executed?: boolean;
  exitCode?: number;
}): NonNullable<SnapshotMessage['content']>[number] {
  const part: Record<string, unknown> = {
    type: 'tool',
    name: input.name,
    id: input.id,
    ...(input.executed !== undefined ? {executed: input.executed} : {}),
    state: {
      status: input.status ?? 'completed',
      input: input.input ?? {},
      ...(input.exitCode !== undefined ? {metadata: {exitCode: input.exitCode}} : {}),
      content: [{type: 'text', text: input.text ?? ''}],
      ...(input.status === 'error'
        ? {error: {type: 'ToolError', message: 'script failed'}} : {}),
    },
  };
  return part as NonNullable<SnapshotMessage['content']>[number];
}

function assistant(id: string, text: string, parts: SnapshotMessage['content'] = [], created = 10250): SnapshotMessage {
  return {id, type: 'assistant', finish: 'stop', time: {created, completed: created + 50},
    content: [{type: 'text', text}, ...parts]};
}

function facts(messages: SnapshotMessage[], extra: Partial<SnapshotFacts> = {}): SnapshotFacts {
  return {messages, active: false, inboxCount: 0, permissions: [], forms: [],
    eventCapability: 'ONLINE', ...extra};
}

/** 模拟上游原始 ToolObservation 携带 executed 字段，验证分类器完全不依赖该字段。 */
function classifyRaw(observation: ToolObservation & {executed?: boolean}) {
  return classifyToolObservation(observation, policy);
}

test('P0-1 executed:false + completed + 有效查询结果：事件流、主会话快照、子会话快照三条路径均通过', () => {
  // 1. 事件流路径（session.tool.success 带 executed:false）。
  const eventState = makeState();
  eventState.observeNativeEvent({
    id: 'e1', type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-s', toolCallId: 'call-event', toolName: 'bash', executed: false,
  } as RawNativeEvent);
  eventState.observeNativeEvent({
    id: 'e2', type: 'session.tool.called', created: 10110,
    sessionID: 'root-s', toolCallId: 'call-event',
    toolInput: {command: 'python scripts/query_message.py --msgSn M1'}, executed: false,
  } as RawNativeEvent);
  eventState.observeNativeEvent({
    id: 'e3', type: 'session.tool.success', created: 10120,
    sessionID: 'root-s', toolCallId: 'call-event', executed: false,
    toolOutputText: VALID_QUERY_OUTPUT,
  } as RawNativeEvent);
  eventState.observeNativeEvent({id: 'e4', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const eventResult = eventState.observeSnapshot(facts([assistant('m1', '已完成排查，找到 1 条报文。')]));
  assert.equal(eventResult.verdict, 'SUCCEEDED');
  assert.equal(eventResult.evidence?.queryEvidence?.evidenceCount, 1);
  assert.ok(eventResult.evidence?.queryEvidence?.evidenceSource.includes('EVENT'));
  assert.ok(!eventResult.evidence?.queryEvidence?.ignoredTools.some(item => item.reason === 'TOOL_NOT_EXECUTED'));

  // 2. 主会话快照路径（part.executed:false + state.status='completed'）。
  const snapshotState = makeState();
  snapshotState.observeNativeEvent({id: 's-done', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const snapshotResult = snapshotState.observeSnapshot(facts([assistant('m2', '已完成排查，找到 1 条报文。', [
    toolPart({name: 'bash', id: 'call-snap', executed: false,
      input: {command: 'python scripts/query_message.py --msgSn M1'}, text: VALID_QUERY_OUTPUT}),
  ])]));
  assert.equal(snapshotResult.verdict, 'SUCCEEDED');
  assert.equal(snapshotResult.evidence?.queryEvidence?.evidenceCount, 1);
  assert.deepEqual(snapshotResult.evidence?.queryEvidence?.evidenceSource, ['SNAPSHOT']);

  // 3. 子会话快照路径（已归属子会话的 part.executed:false + state.status='completed'）。
  const subagentState = makeState();
  subagentState.observeNativeEvent({id: 'sub-done', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const subagentResult = subagentState.observeSnapshot(facts([assistant('m3', '已完成排查，找到 1 条报文。')], {
    childSessions: [{
      sessionID: 'child-1', createdAt: 10050,
      messages: [assistant('cm', '子会话查询完成', [
        toolPart({name: 'bash', id: 'call-sub', executed: false,
          input: {command: 'python scripts/query_message.py --msgSn M1'}, text: VALID_QUERY_OUTPUT}),
      ], 10200)],
    }],
  }));
  assert.equal(subagentResult.verdict, 'SUCCEEDED');
  assert.equal(subagentResult.evidence?.queryEvidence?.evidenceCount, 1);
  assert.deepEqual(subagentResult.evidence?.queryEvidence?.evidenceSource, ['SUBAGENT']);
});

test('P0-2 executed:false + error：工具判为失败，不得作为成功查询证据', () => {
  const classified = classifyRaw({
    name: 'bash', status: 'error', executed: false, source: 'EVENT',
    input: {command: 'python scripts/query_message.py'},
  });
  assert.equal(classified.succeeded, false);
  assert.equal(classified.isQuery, false);
  assert.equal(classified.reason, 'TOOL_FAILED');

  const state = makeState();
  state.observeNativeEvent({id: 'f1', type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-s', toolCallId: 'call-err', toolName: 'bash'});
  state.observeNativeEvent({id: 'f2', type: 'session.tool.called', created: 10110,
    sessionID: 'root-s', toolCallId: 'call-err',
    toolInput: {command: 'python scripts/query_message.py'}});
  state.observeNativeEvent({
    id: 'f3', type: 'session.tool.failed', created: 10120,
    sessionID: 'root-s', toolCallId: 'call-err', executed: false, error: {message: 'tool failed'},
  } as RawNativeEvent);
  state.observeNativeEvent({id: 'f4', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const result = state.observeSnapshot(facts([assistant('m1', '执行失败')]));
  assert.notEqual(result.verdict, 'SUCCEEDED');
  assert.equal(result.evidence?.queryEvidence?.evidenceCount, 0);
  assert.ok(result.evidence?.queryEvidence?.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'TOOL_FAILED'));

  // 快照 state.status='error' 同样判为失败，不因 executed:false 误报未执行。
  const snapshotState = makeState();
  snapshotState.observeNativeEvent({id: 'f5', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const snapshotResult = snapshotState.observeSnapshot(facts([assistant('m2', '执行失败', [
    toolPart({name: 'bash', id: 'call-err-snap', status: 'error', executed: false,
      input: {command: 'python scripts/query_message.py'}}),
  ])]));
  assert.notEqual(snapshotResult.verdict, 'SUCCEEDED');
  assert.equal(snapshotResult.evidence?.queryEvidence?.evidenceCount, 0);
  assert.ok(snapshotResult.evidence?.queryEvidence?.ignoredTools.some(item => item.reason === 'TOOL_FAILED'));
});

test('P0-3 executed:false + running：不得判定完成', () => {
  const classified = classifyRaw({
    name: 'bash', status: 'running', executed: false, source: 'SNAPSHOT',
    input: {command: 'python scripts/query_message.py'},
  });
  assert.equal(classified.succeeded, false);
  assert.equal(classified.isQuery, false);
  assert.equal(classified.reason, 'TOOL_NOT_COMPLETED');

  const state = makeState();
  state.observeNativeEvent({
    id: 'r1', type: 'session.tool.called', created: 10110,
    sessionID: 'root-s', toolCallId: 'call-running',
    toolInput: {command: 'python scripts/query_message.py'}, executed: false,
  } as RawNativeEvent);
  state.observeNativeEvent({id: 'r2', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const result = state.observeSnapshot(facts([assistant('m1', '正在查询', [
    toolPart({name: 'bash', id: 'call-running', status: 'running', executed: false,
      input: {command: 'python scripts/query_message.py'}}),
  ])]));
  assert.notEqual(result.verdict, 'SUCCEEDED');
  assert.equal(result.evidence?.queryEvidence?.evidenceCount, 0);
  assert.ok(result.evidence?.queryEvidence?.ignoredTools.some(item => item.reason === 'TOOL_NOT_COMPLETED'));
});

test('P0-4 查询脚本非零退出或明确执行失败：即使 executed:false 仍不得通过', () => {
  const nonZero = classifyRaw({
    name: 'bash', status: 'completed', executed: false, exitCode: 1, source: 'EVENT',
    input: {command: 'python scripts/query_message.py'},
  });
  assert.equal(nonZero.succeeded, false);
  assert.equal(nonZero.isQuery, false);
  assert.equal(nonZero.reason, 'TOOL_FAILED');

  const failedOutput = classifyRaw({
    name: 'bash', status: 'completed', executed: false, exitCode: 0, source: 'SNAPSHOT',
    input: {command: 'python scripts/query_message.py'},
    outputText: '{"success":false,"message":"query backend error"}',
  });
  assert.equal(failedOutput.succeeded, false);
  assert.equal(failedOutput.isQuery, false);
  assert.equal(failedOutput.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');

  const state = makeState();
  state.observeNativeEvent({id: 'x1', type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-s', toolCallId: 'call-fail', toolName: 'bash'});
  state.observeNativeEvent({id: 'x2', type: 'session.tool.called', created: 10110,
    sessionID: 'root-s', toolCallId: 'call-fail',
    toolInput: {command: 'python scripts/query_message.py'}});
  state.observeNativeEvent({
    id: 'x3', type: 'session.tool.success', created: 10120,
    sessionID: 'root-s', toolCallId: 'call-fail', executed: false, exitCode: 2,
    toolOutputText: 'Traceback (most recent call last): RuntimeError',
  } as RawNativeEvent);
  state.observeNativeEvent({id: 'x4', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const result = state.observeSnapshot(facts([assistant('m1', '查询失败')]));
  assert.notEqual(result.verdict, 'SUCCEEDED');
  const diagnostics = state.queryDiagnostics();
  assert.equal(diagnostics.evidenceCount, 0);
  assert.ok(diagnostics.ignoredTools.some(item => item.reason === 'TOOL_FAILED'));
});

test('P0-5 仅执行 read / write 等非查询操作：即使 executed:false 仍不得作为业务查询证据', () => {
  assert.equal(classifyRaw({
    name: 'read', status: 'completed', executed: false, source: 'SNAPSHOT',
  }).reason, 'PREPARATION_ONLY');
  assert.equal(classifyRaw({
    name: 'write', status: 'completed', executed: false, source: 'SNAPSHOT',
  }).reason, 'NON_QUERY_TOOL');

  const state = makeState();
  state.observeNativeEvent({
    id: 'n1', type: 'session.tool.success', created: 10120,
    sessionID: 'root-s', toolCallId: 'read-1', toolName: 'read', executed: false,
    toolInput: {filePath: 'SKILL.md'},
  } as RawNativeEvent);
  state.observeNativeEvent({
    id: 'n2', type: 'session.tool.success', created: 10130,
    sessionID: 'root-s', toolCallId: 'write-1', toolName: 'write', executed: false,
    toolInput: {filePath: 'notes.md'},
  } as RawNativeEvent);
  state.observeNativeEvent({id: 'n3', type: 'session.execution.succeeded', created: 10300, sessionID: 'root-s'});
  const result = state.observeSnapshot(facts([assistant('m1', '已读取并写入文件', [
    toolPart({name: 'read', id: 'read-snap', executed: false, input: {filePath: 'SKILL.md'}}),
    toolPart({name: 'write', id: 'write-snap', executed: false, input: {filePath: 'notes.md'}}),
  ])]));
  assert.notEqual(result.verdict, 'SUCCEEDED');
  assert.equal(result.evidence?.queryEvidence?.evidenceCount, 0);
  assert.ok(result.evidence?.queryEvidence?.ignoredTools.some(item =>
    item.name === 'read' && item.reason === 'PREPARATION_ONLY'));
  assert.ok(result.evidence?.queryEvidence?.ignoredTools.some(item =>
    item.name === 'write' && item.reason === 'NON_QUERY_TOOL'));
});
