/**
 * R16 业务查询证据校验机制简化及向前兼容专项回归（T01～T18）。
 *
 * 覆盖：
 * - R16-1 / R16-2：显式配置查询脚本（HARNESS_INSTITUTION_QUERY_SCRIPTS=脚本=字段:类型）向前兼容
 *   与名称推测脚本的严格边界，不硬编码具体业务字段名；
 * - R16-3：多脚本按 callId 独立判断、辅助脚本不冒充、首次失败重试成功、后续必要步骤失败不误判；
 * - R16-4：state.content 与 state.output 合并读取优先级（不丢有效结果、不掩盖失败），
 *   以及事件流有效后快照信息缺失不覆盖证据、权威失败仍覆盖；
 * - R16-5：按调用顺序的脱敏诊断明细（callRecords）及 960 字节序列化预算与历史兼容；
 * - 真实 InstitutionIntegration + SQLite 落库 + 模拟 OpenCode + 真实 Python 子进程验证。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {realTempDir} from '../support/temp-dir.ts';
import {InstitutionExecutionState} from '../../apps/server/src/institution/execution-state.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  observationFromNativeEvent,
  observationFromToolPart,
  parseQueryEvidenceDiagnostics,
  serializeQueryEvidenceDiagnostics,
  ToolEvidenceAccumulator,
} from '../../apps/server/src/institution/query-evidence.ts';
import {
  assertSevenDiagnosticFields,
  runFullScenario,
} from '../support/institution-evidence-fixture.ts';

const PYTHON_BIN = ['python3', 'python'].find(bin =>
  spawnSync(bin, ['--version'], {stdio: 'ignore'}).status === 0);

const CONFIGURED_ENV = {
  HARNESS_INSTITUTION_QUERY_SCRIPTS:
    'log_collector.py=total_logs:nonneg-int,biz_detail.py=detail_info:object|matched_items:array',
};

// ---------------------------------------------------------------------------
// 1. R16-2 配置解析与分类器边界（T01–T09、T16、T18）
// ---------------------------------------------------------------------------

test('R16-2 配置化查询脚本字段契约：覆盖 T01–T09 与 T16', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});

  // T01：已配置查询脚本返回符合约定的日志数量 12 -> 有效证据
  const t01 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py --trace xxx'},
    outputText: '{"total_logs":12}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t01.isQuery, true);
  assert.equal(t01.queryRecognized, 'YES');
  assert.equal(t01.reason, 'QUERY_RECOGNIZED');

  // T02：已配置查询脚本返回符合约定的日志数量 0 -> 有效空结果
  const t02 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py --trace xxx'},
    outputText: '{"total_logs":0}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t02.isQuery, true);
  assert.equal(t02.reason, 'QUERY_RECOGNIZED');

  // T03：已配置查询脚本返回其他约定的合法业务结构 -> 有效证据
  const t03 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/biz_detail.py --id xxx'},
    outputText: '{"detail_info":{"code":"E02","gateway":"gw"}}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t03.isQuery, true);

  // T04 / T05 / T06 / T07：通用成功、明确失败、非零退出、纯过程日志
  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/query_packet.py'},
    outputText: '{"success":true}', source: 'SNAPSHOT',
  }, policy).isQuery, true);

  const t05 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"success":false,"total_logs":12}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t05.isQuery, false);
  assert.equal(t05.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');

  const t06 = classifyToolObservation({
    name: 'shell', status: 'completed', exitCode: 2,
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"total_logs":12}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t06.isQuery, false);
  assert.equal(t06.reason, 'TOOL_FAILED');
  assert.equal(t06.queryRecognized, 'YES');

  const t07 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: 'INFO connecting...\nINFO initializing...', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t07.isQuery, false);
  assert.equal(t07.reason, 'QUERY_SCRIPT_PROGRESS_ONLY');

  // T08 / T09：仅执行参数解析脚本或报告生成脚本（即使返回 success:true）均不采纳
  const t08 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/parse_input.py --raw xxx'},
    outputText: '{"input_type":"traceId"}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t08.isQuery, false);
  assert.equal(t08.queryRecognized, 'NO');
  assert.equal(t08.reason, 'QUERY_SCRIPT_NOT_RECOGNIZED');

  const t09 = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/generate_report.py'},
    outputText: '{"success":true}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t09.isQuery, false);
  assert.equal(t09.queryRecognized, 'NO');
  assert.equal(t09.reason, 'QUERY_SCRIPT_NOT_RECOGNIZED');

  // T16：已配置脚本仅返回错误对象或无关 JSON -> 不采纳
  const t16Err = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"error":{"code":"CONN_ERR","message":"timeout"}}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t16Err.isQuery, false);
  assert.equal(t16Err.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');

  const t16Unrelated = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"input_type":"traceId"}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t16Unrelated.isQuery, false);
  assert.equal(t16Unrelated.reason, 'QUERY_SCRIPT_OUTPUT_UNVERIFIED');

  // 未配置脚本（仅凭名称推测）不享有已配置脚本的自定义字段契约
  const inferredOnly = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/query_other.py'},
    outputText: '{"total_logs":12}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(inferredOnly.isQuery, false);
  assert.equal(inferredOnly.reason, 'QUERY_SCRIPT_OUTPUT_UNVERIFIED');
});

// ---------------------------------------------------------------------------
// 2. R16-4 工具输出双字段读取与事件/快照合并规则（T13、T14、T18）
// ---------------------------------------------------------------------------

test('R16-4 state.content 与 state.output 合并读取：不丢有效结果、不掩盖失败', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});

  // state.content 仅为空白或摘要，state.output 有有效结构化输出 -> 正常识别
  const fromOutput = observationFromToolPart({
    type: 'tool', name: 'shell', id: 'c-both-1',
    state: {
      status: 'completed',
      input: {command: 'python scripts/log_collector.py'},
      content: [{type: 'text', text: '   '}],
      output: '{"total_logs":12}',
    },
  }, 'SNAPSHOT');
  assert.equal(classifyToolObservation(fromOutput, policy).isQuery, true);

  const summaryPlusJson = observationFromToolPart({
    type: 'tool', name: 'shell', id: 'c-both-2',
    state: {
      status: 'completed',
      input: {command: 'python scripts/log_collector.py'},
      content: [{type: 'text', text: 'INFO finished'}],
      output: '{"total_logs":5}',
    },
  }, 'SNAPSHOT');
  assert.equal(classifyToolObservation(summaryPlusJson, policy).isQuery, true);

  // state.content 有正常 JSON，但 state.output 含明确失败 -> 保留失败否决
  const hiddenFailure = observationFromToolPart({
    type: 'tool', name: 'shell', id: 'c-both-3',
    state: {
      status: 'completed',
      input: {command: 'python scripts/log_collector.py'},
      content: [{type: 'text', text: '{"total_logs":12}'}],
      output: '{"success":false,"error":"db disconnected"}',
    },
  }, 'SNAPSHOT');
  const failCls = classifyToolObservation(hiddenFailure, policy);
  assert.equal(failCls.isQuery, false);
  assert.equal(failCls.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');
});

test('R16-4 证据合并：T13 快照信息缺失不覆盖事件有效证据；T14 权威失败仍覆盖成功', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});

  // T13：事件流已取得有效证据，后续快照缺 content/output 或缺 input 时，不误丢证据
  for (const incompletePart of [
    {type: 'tool', name: 'shell', id: 'call-13',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'}, content: []}},
    {type: 'tool', name: 'shell', id: 'call-13',
      state: {status: 'completed', input: {}, content: [{type: 'text', text: '{"total_logs":12}'}]}},
    {type: 'tool', name: 'shell', id: 'call-13',
      state: {status: 'running', input: {command: 'python scripts/log_collector.py'}}},
  ]) {
    const acc = new ToolEvidenceAccumulator(policy);
    acc.recordEvent(observationFromNativeEvent({
      toolName: 'shell', toolCallId: 'call-13', status: 'completed',
      toolInput: {command: 'python scripts/log_collector.py'},
      toolOutputText: '{"total_logs":12}',
    }, 'EVENT'));
    acc.recordSnapshot([{
      id: 'm1', type: 'assistant', time: {created: 1000, completed: 1010},
      content: [incompletePart],
    }], new Set());
    const summary = acc.summarize();
    assert.equal(summary.hasCompletedQueryTool, true);
    assert.equal(summary.diagnostics.evidenceCount, 1);
    assert.deepEqual(summary.diagnostics.evidenceSource, ['EVENT', 'SNAPSHOT']);
  }

  // T14：事件流曾判成功，但后续快照报告失败/非零退出/明确失败信封/截断 -> 权威结果必须否决
  for (const vetoCase of [
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'error', input: {command: 'python scripts/log_collector.py'},
        error: {type: 'tool.execution', message: 'crashed'}}}, reason: 'TOOL_FAILED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
        metadata: {exitCode: 1}, content: [{type: 'text', text: '{"total_logs":12}'}]}}, reason: 'TOOL_FAILED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
        content: [{type: 'text', text: '{"success":false,"error":"query failed"}'}]}},
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
        metadata: {truncated: true}, content: [{type: 'text', text: '{"total_logs":12}'}]}},
      reason: 'QUERY_OUTPUT_TRUNCATED'},
  ]) {
    const acc = new ToolEvidenceAccumulator(policy);
    acc.recordEvent(observationFromNativeEvent({
      toolName: 'shell', toolCallId: 'call-14', status: 'completed',
      toolInput: {command: 'python scripts/log_collector.py'},
      toolOutputText: '{"total_logs":12}',
    }, 'EVENT'));
    acc.recordSnapshot([{
      id: 'm1', type: 'assistant', time: {created: 1000, completed: 1010},
      content: [vetoCase.part],
    }], new Set());
    const summary = acc.summarize();
    assert.equal(summary.hasCompletedQueryTool, false, vetoCase.reason);
    assert.equal(summary.diagnostics.evidenceCount, 0);
    assert.ok(summary.diagnostics.ignoredTools.some(item => item.reason === vetoCase.reason));
  }
});

// ---------------------------------------------------------------------------
// 3. R16-5 按调用诊断明细与 960 字节预算及历史兼容
// ---------------------------------------------------------------------------

test('R16-5 按调用诊断明细区分四类状态、支持历史七字段解析且不超 960 字节预算', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});
  const acc = new ToolEvidenceAccumulator(policy);
  acc.recordSnapshot([{
    id: 'm1', type: 'assistant', time: {created: 1000, completed: 1100},
    content: [
      {type: 'tool', name: 'read', id: 'c1',
        state: {status: 'completed', input: {filePath: 'SKILL.md'}, content: [{type: 'text', text: '# skill'}]}},
      {type: 'tool', name: 'shell', id: 'c2',
        state: {status: 'completed', input: {command: 'python scripts/parse_input.py'},
          metadata: {exitCode: 1}, content: [{type: 'text', text: 'err'}]}},
      {type: 'tool', name: 'shell', id: 'c3',
        state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
          content: [{type: 'text', text: 'unstructured text'}]}},
      {type: 'tool', name: 'shell', id: 'c4',
        state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
          content: [{type: 'text', text: '{"total_logs":12}'}]}},
    ],
  }], new Set());

  const {diagnostics} = acc.summarize();
  assert.equal(diagnostics.evidenceCount, 1);
  assert.equal(diagnostics.callRecords?.length, 4);
  assert.deepEqual(diagnostics.callRecords, [
    {seq: 1, tool: 'read', status: 'SUCCEEDED', queryRecognized: 'NO', verdict: 'PREPARATION_ONLY'},
    {seq: 2, tool: 'shell', status: 'FAILED', queryRecognized: 'NO', verdict: 'TOOL_FAILED'},
    {seq: 3, tool: 'shell', status: 'SUCCEEDED', queryRecognized: 'YES', verdict: 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'},
    {seq: 4, tool: 'shell', status: 'SUCCEEDED', queryRecognized: 'YES', verdict: 'QUERY_RECOGNIZED'},
  ]);

  const serialized = serializeQueryEvidenceDiagnostics(diagnostics);
  assert.ok(serialized.length <= 960);
  const parsed = parseQueryEvidenceDiagnostics(serialized);
  assert.deepEqual(parsed?.callRecords, diagnostics.callRecords);

  // 历史七字段记录（无 callRecords）仍可正常解析
  const legacy = parseQueryEvidenceDiagnostics(JSON.stringify({
    observedTools: ['shell'], successfulTools: ['shell'], recognizedQueryTools: ['shell'],
    ignoredTools: [], evidenceSource: ['SNAPSHOT'], evidenceCount: 1, rejectionReason: 'NONE',
  }));
  assert.equal(legacy?.evidenceCount, 1);
  assert.equal(legacy?.callRecords, undefined);
});

// ---------------------------------------------------------------------------
// 4. 完整端到端集成（真实 InstitutionIntegration + SQLite + 模拟 OpenCode）
// ---------------------------------------------------------------------------

test('R16 完整集成矩阵：T01–T12、T15–T18 端到端任务终态、SQLite 落库与脱敏验证', async () => {
  // T01 / T02 / T03 / T04：正向场景
  for (const item of [
    {id: 'r16-t01', cmd: 'python scripts/log_collector.py --token secret-r16', out: '{"total_logs":12}',
      answer: '已完成排查，共定位 12 条相关异常日志。'},
    {id: 'r16-t02', cmd: 'python scripts/log_collector.py --msgSn M000', out: '{"total_logs":0}',
      answer: '已完成排查，未查询到匹配报文。'},
    {id: 'r16-t03', cmd: 'python scripts/biz_detail.py --id M001', out: '{"detail_info":{"retCode":"E02"}}',
      answer: '已完成排查，报文返回错误码 E02，原因为交易未完成。'},
    {id: 'r16-t04', cmd: 'python scripts/query_message.py', out: '{"success":true}',
      answer: '已完成排查，查到目标报文。'},
  ]) {
    const res = await runFullScenario({
      name: item.id, env: CONFIGURED_ENV, answer: item.answer,
      parts: [{name: 'shell', id: item.id, input: {command: item.cmd}, text: item.out}],
    });
    assert.equal(res.status, 'SUCCEEDED', item.id);
    assert.equal(res.diag?.evidenceCount, 1, item.id);
    assertSevenDiagnosticFields(res.diag);
    for (const raw of res.rawEventDetails) {
      assert.ok(!raw.includes('secret-r16') && !raw.includes('total_logs') && !raw.includes('detail_info'),
        `${item.id} 诊断落库不得泄露参数或脚本输出`);
    }
  }

  // T05 / T06 / T07 / T08 / T09 / T12 / T16：负向拦截（全部落 UNKNOWN）
  for (const item of [
    {id: 'r16-t05', cmd: 'python scripts/log_collector.py', out: '{"success":false}', reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {id: 'r16-t06', cmd: 'python scripts/log_collector.py', out: '{"total_logs":12}', exitCode: 1, reason: 'TOOL_FAILED'},
    {id: 'r16-t07', cmd: 'python scripts/log_collector.py', out: 'INFO connecting...', reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {id: 'r16-t08', cmd: 'python scripts/parse_input.py', out: '{"input_type":"traceId"}', reason: 'QUERY_SCRIPT_NOT_RECOGNIZED'},
    {id: 'r16-t09', cmd: 'python scripts/generate_report.py', out: '{"success":true}', reason: 'QUERY_SCRIPT_NOT_RECOGNIZED'},
    {id: 'r16-t16', cmd: 'python scripts/log_collector.py', out: '{"input_type":"traceId"}', reason: 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'},
  ]) {
    const res = await runFullScenario({
      name: item.id, env: CONFIGURED_ENV, answer: '已完成排查，查到 2 条报文。',
      parts: [{name: 'shell', id: item.id, input: {command: item.cmd}, text: item.out,
        ...(item.exitCode !== undefined ? {exitCode: item.exitCode} : {})}],
    });
    assert.equal(res.status, 'UNKNOWN', item.id);
    assert.equal(res.errorCode, 'INSTITUTION_RESULT_UNVERIFIED', item.id);
    assert.equal(res.diag?.evidenceCount, 0, item.id);
    assert.ok(res.diag?.ignoredTools.some(entry => entry.reason === item.reason), item.id);
  }

  // T12：未执行任何查询工具，模型直接生成完整报告 -> UNKNOWN
  const t12 = await runFullScenario({
    name: 'r16-t12', env: CONFIGURED_ENV, parts: [],
    answer: '已完成排查，报文返回错误码 E02，原因为机构证书过期，建议更新证书。',
  });
  assert.equal(t12.status, 'UNKNOWN');
  assert.equal(t12.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');

  // T10：多脚本正常执行（参数解析 + 查询 + 分析 + 报告生成）-> SUCCEEDED 且按调用明细清晰
  const t10 = await runFullScenario({
    name: 'r16-t10', env: CONFIGURED_ENV,
    answer: '已完成排查，查到 12 条日志并完成分析报告。',
    parts: [
      {name: 'read', id: 'm-1', input: {filePath: 'SKILL.md'}, text: 'guide'},
      {name: 'shell', id: 'm-2', input: {command: 'python scripts/parse_input.py'}, text: '{"input_type":"traceId"}'},
      {name: 'shell', id: 'm-3', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":12}'},
      {name: 'shell', id: 'm-4', input: {command: 'python scripts/generate_report.py'}, text: 'report written'},
    ],
  });
  assert.equal(t10.status, 'SUCCEEDED');
  assert.equal(t10.diag?.evidenceCount, 1);
  assert.equal(t10.diag?.callRecords?.length, 4);
  assert.equal(t10.diag?.callRecords?.[2]?.verdict, 'QUERY_RECOGNIZED');

  // T11：首次查询失败，后续查询重试成功 -> SUCCEEDED（单次 Prompt，不重投）
  const t11 = await runFullScenario({
    name: 'r16-t11', env: CONFIGURED_ENV,
    answer: '已完成排查，重试后查到 3 条日志。',
    parts: [
      {name: 'shell', id: 'r-1', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'timeout'},
      {name: 'shell', id: 'r-2', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":3}'},
    ],
  });
  assert.equal(t11.status, 'SUCCEEDED');
  assert.equal(t11.promptCount, 1);
  assert.equal(t11.diag?.evidenceCount, 1);
  assert.equal(t11.diag?.callRecords?.[0]?.status, 'FAILED');
  assert.equal(t11.diag?.callRecords?.[1]?.verdict, 'QUERY_RECOGNIZED');

  // T15：已验证归属的子 Agent 执行已配置查询脚本 -> SUCCEEDED 且来源 SUBAGENT
  const t15 = await runFullScenario({
    name: 'r16-t15', env: CONFIGURED_ENV,
    answer: '已完成排查，子 Agent 查到 6 条异常日志。',
    parts: [{name: 'task', id: 't15-task', input: {description: 'log query'}, text: 'delegated'}],
    children: [{
      id: 't15-child', parentID: 'p2-root-r16-t15', directory: '$SCENE_DIR',
      toolParts: [{name: 'shell', id: 't15-sub-sh',
        input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":6}'}],
    }],
  });
  assert.equal(t15.status, 'SUCCEEDED');
  assert.deepEqual(t15.diag?.evidenceSource, ['SUBAGENT']);
  assert.equal(t15.diag?.evidenceCount, 1);

  // T17：查询已成功，但后续必要步骤明确失败 -> 不得误判成功（FAILED / UNKNOWN）
  const t17 = await runFullScenario({
    name: 'r16-t17', env: CONFIGURED_ENV,
    answer: '已完成日志查询，但后续报告生成步骤执行失败，未能生成完整排查报告。',
    parts: [
      {name: 'shell', id: 't17-q', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":12}'},
      {name: 'shell', id: 't17-rep', input: {command: 'python scripts/generate_report.py'}, exitCode: 1, text: 'crash'},
    ],
  });
  assert.notEqual(t17.status, 'SUCCEEDED');

  // T18：OpenCode V2 原生事件与快照携带 executed:false 时，完整端到端正常 SUCCEEDED
  const state = new InstitutionExecutionState();
  state.beginRound({sessionID: 'root-t18', submittedAt: 10000,
    baselineMessageIds: new Set(), baselineEventIds: new Set()},
    {queryPolicy: buildQueryEvidencePolicy({env: CONFIGURED_ENV})});
  state.observeNativeEvent({id: 't18-1', type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-t18', toolCallId: 'c18', toolName: 'shell'});
  state.observeNativeEvent({id: 't18-2', type: 'session.tool.called', created: 10110,
    sessionID: 'root-t18', toolCallId: 'c18',
    toolInput: {command: 'python scripts/log_collector.py'}, executed: false} as never);
  state.observeNativeEvent({id: 't18-3', type: 'session.tool.success', created: 10120,
    sessionID: 'root-t18', toolCallId: 'c18',
    toolOutputText: '{"total_logs":12}', executed: false} as never);
  state.observeNativeEvent({id: 't18-4', type: 'session.execution.succeeded', created: 10200,
    sessionID: 'root-t18'});
  const t18Out = state.observeSnapshot({
    messages: [{id: 'm18', type: 'assistant', finish: 'stop', time: {created: 10150, completed: 10190},
      content: [{type: 'text', text: '已完成排查，找到 12 条日志。'}]}],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'ONLINE',
  });
  assert.equal(t18Out.verdict, 'SUCCEEDED');
  assert.equal(t18Out.evidence?.queryEvidence?.evidenceCount, 1);
});

// ---------------------------------------------------------------------------
// 5. 真实 Python 子进程验证（T01–T09、T16）
// ---------------------------------------------------------------------------

test('R16 真实 Python 子进程验证：已配置查询脚本、非查询脚本与失败脚本端到端', async t => {
  if (!PYTHON_BIN) {
    t.skip('本机缺少 Python 解释器');
    return;
  }
  const pythonBin = PYTHON_BIN;
  const dir = await realTempDir('inst-r16-py-');
  try {
    const files: Record<string, string> = {
      'log_collector.py':
        'import json, sys\nmode = sys.argv[1]\n' +
        'if mode == "ok12": print(json.dumps({"total_logs": 12}))\n' +
        'elif mode == "ok0": print(json.dumps({"total_logs": 0}))\n' +
        'elif mode == "fail_env": print(json.dumps({"success": False, "error": "backend down"}))\n' +
        'elif mode == "progress": print("INFO connecting...")\n' +
        'elif mode == "unrelated": print(json.dumps({"input_type": "traceId"}))\n' +
        'elif mode == "nonzero": print(json.dumps({"total_logs": 12})); sys.exit(2)\n',
      'parse_input.py': 'import json\nprint(json.dumps({"input_type": "traceId"}))\n',
      'generate_report.py': 'import json\nprint(json.dumps({"success": True}))\n',
    };
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(dir, name), content, 'utf8');
    }
    const runPy = (script: string, args: string[] = []) => {
      const proc = spawnSync(pythonBin, [join(dir, script), ...args], {encoding: 'utf8'});
      return {
        command: `${pythonBin} ${script}${args.length ? ' ' + args.join(' ') : ''}`,
        stdout: proc.stdout ?? '',
        exitCode: proc.status ?? -1,
      };
    };

    for (const mode of ['ok12', 'ok0'] as const) {
      const proc = runPy('log_collector.py', [mode]);
      assert.equal(proc.exitCode, 0);
      const res = await runFullScenario({
        name: 'r16-py-' + mode, env: CONFIGURED_ENV,
        answer: mode === 'ok0' ? '已完成排查，未查询到匹配报文。' : '已完成排查，查到 12 条日志。',
        parts: [{name: 'shell', id: 'py-' + mode, input: {command: proc.command}, text: proc.stdout}],
      });
      assert.equal(res.status, 'SUCCEEDED', mode);
    }

    for (const item of [
      {script: 'log_collector.py', args: ['fail_env'], expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
      {script: 'log_collector.py', args: ['progress'], expectedReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
      {script: 'log_collector.py', args: ['unrelated'], expectedReason: 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'},
      {script: 'log_collector.py', args: ['nonzero'], expectedReason: 'TOOL_FAILED'},
      {script: 'parse_input.py', args: [], expectedReason: 'QUERY_SCRIPT_NOT_RECOGNIZED'},
      {script: 'generate_report.py', args: [], expectedReason: 'QUERY_SCRIPT_NOT_RECOGNIZED'},
    ]) {
      const proc = runPy(item.script, item.args);
      const res = await runFullScenario({
        name: 'r16-py-neg-' + item.script + '-' + (item.args[0] ?? 'none'),
        env: CONFIGURED_ENV,
        answer: '已完成排查，查到 1 条记录。',
        parts: [{name: 'shell', id: 'py-neg', input: {command: proc.command},
          text: proc.stdout, ...(item.exitCode !== 0 ? {exitCode: item.exitCode} : {})}],
      });
      assert.equal(res.status, 'UNKNOWN', `${item.script} ${item.args.join(' ')}`);
      assert.ok(res.diag?.ignoredTools.some(entry => entry.reason === item.expectedReason),
        `${item.script} ${item.args.join(' ')} expected ${item.expectedReason}`);
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
