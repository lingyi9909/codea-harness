/**
 * R16 业务查询证据校验机制简化及向前兼容专项回归（T01～T18 + R16-6～R16-13 独立审核反例）。
 *
 * 覆盖：
 * - R16-1 / R16-2：显式配置查询脚本（HARNESS_INSTITUTION_QUERY_SCRIPTS=脚本=字段:类型）向前兼容；
 * - R16-3 / R16-8 / R16-11 / R16-12：多脚本按 callId 独立判断、跨多条降序消息真实执行顺序还原、
 *   必要步骤失败/缺失/重试恢复与无数据提前结束区分；
 * - R16-4 / R16-9：state.content/state.output 合并读取、事件与快照交叉合并；
 * - R16-5 / R16-10：按调用脱敏明细、优先保留关键查询与失败调用并显式提示省略（960 字节预算内）；
 * - R16-6：顶层字符串/对象错误与有效结果字段并存时必须拒绝，不误伤业务数据明细中的交易失败；
 * - R16-7：显式配置查询脚本后严格限定范围，未配置辅助脚本不得凭文件名关键词冒充查询；
 * - 真实 InstitutionIntegration + SQLite 落库 + 模拟 OpenCode + 真实 Python 子进程验证。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {realTempDir} from '../support/temp-dir.ts';
import {
  InstitutionExecutionState,
  type NativeEventInput,
} from '../../apps/server/src/institution/execution-state.ts';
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
  type ToolPart,
} from '../support/institution-evidence-fixture.ts';

type NativeEventWithExecuted = NativeEventInput & {executed: boolean};

const PYTHON_BIN = ['python3', 'python'].find(bin =>
  spawnSync(bin, ['--version'], {stdio: 'ignore'}).status === 0);

const CONFIGURED_ENV = {
  HARNESS_INSTITUTION_QUERY_SCRIPTS:
    'log_collector.py=total_logs:nonneg-int,biz_detail.py=detail_info:object|matched_items:array',
};
const REQUIRED_ENV = {
  ...CONFIGURED_ENV,
  HARNESS_INSTITUTION_REQUIRED_SCRIPTS: 'generate_report.py',
};

// ---------------------------------------------------------------------------
// 1. R16-2 / R16-6 / R16-7 配置解析与分类器边界
// ---------------------------------------------------------------------------

test('R16-2/R16-6/R16-7 配置化查询脚本字段契约、顶层错误优先否决与严格识别范围', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});
  const defaultPolicy = buildQueryEvidencePolicy({env: {}});

  for (const [cmd, out] of [
    ['python scripts/log_collector.py --trace xxx', '{"total_logs":12}'],
    ['python scripts/log_collector.py --trace xxx', '{"total_logs":0}'],
    ['python scripts/log_collector.py --trace xxx', '{"error":null,"total_logs":0}'],
    ['python scripts/biz_detail.py --id xxx', '{"detail_info":{"code":"E02","gateway":"gw"}}'],
  ]) {
    const cls = classifyToolObservation({
      name: 'shell', status: 'completed', input: {command: cmd}, outputText: out, source: 'SNAPSHOT',
    }, policy);
    assert.equal(cls.isQuery, true, out);
    assert.equal(cls.queryRecognized, 'YES');
    assert.equal(cls.reason, 'QUERY_RECOGNIZED');
  }

  // R17-10：未配置脚本名的推测脚本不得仅凭裸 {"success":true} 冒充业务查询，须携带业务结果或显式配置脚本名。
  const bareInferred = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/query_packet.py'},
    outputText: '{"success":true}', source: 'SNAPSHOT',
  }, defaultPolicy);
  assert.equal(bareInferred.isQuery, false);
  assert.equal(bareInferred.reason, 'QUERY_SCRIPT_OUTPUT_UNVERIFIED');
  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/query_packet.py'},
    outputText: '{"success":true,"records":[]}', source: 'SNAPSHOT',
  }, defaultPolicy).isQuery, true);
  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"success":true}', source: 'SNAPSHOT',
  }, policy).isQuery, true);

  for (const errJson of [
    '{"error":"permission denied","total_logs":0}',
    '{"error":{"code":403,"message":"unauthorized"},"total_logs":0}',
    '{"error":"backend timeout","total_logs":12}',
    '{"success":false,"total_logs":12}',
    '{"error":{"code":"CONN_ERR","message":"timeout"}}',
  ]) {
    const cls = classifyToolObservation({
      name: 'shell', status: 'completed',
      input: {command: 'python scripts/log_collector.py'}, outputText: errJson, source: 'SNAPSHOT',
    }, policy);
    assert.equal(cls.isQuery, false, errJson);
    assert.equal(cls.reason, 'QUERY_SCRIPT_EXECUTION_FAILED', errJson);
  }

  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"success":true,"records":[{"tradeStatus":"FAILED","errorCode":"E02"}]}',
    source: 'SNAPSHOT',
  }, policy).isQuery, true);
  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"error":"transient","total_logs":0}\n{"total_logs":5}',
    source: 'SNAPSHOT',
  }, policy).isQuery, true);

  const t06 = classifyToolObservation({
    name: 'shell', status: 'completed', exitCode: 2,
    input: {command: 'python scripts/log_collector.py'}, outputText: '{"total_logs":12}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(t06.isQuery, false);
  assert.equal(t06.reason, 'TOOL_FAILED');
  assert.equal(t06.queryRecognized, 'YES');

  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: 'INFO connecting...\nINFO initializing...', source: 'SNAPSHOT',
  }, policy).reason, 'QUERY_SCRIPT_PROGRESS_ONLY');

  // R17-1：已配置查询脚本返回任意非空自定义 JSON（无失败/进度/截断信号）允许直接采纳为查询证据；
  // 未配置的辅助脚本（如 parse_input.py）仍在下方被严格拒绝。
  const customJson = classifyToolObservation({
    name: 'shell', status: 'completed',
    input: {command: 'python scripts/log_collector.py'},
    outputText: '{"input_type":"traceId"}', source: 'SNAPSHOT',
  }, policy);
  assert.equal(customJson.isQuery, true);
  assert.equal(customJson.reason, 'QUERY_RECOGNIZED');

  for (const helper of [
    'python scripts/parse_input.py --raw xxx',
    'python scripts/generate_report.py',
    'python scripts/generate_query_report.py',
    'python scripts/parse_trace_id.py',
    'python scripts/search_helper.py',
  ]) {
    const cls = classifyToolObservation({
      name: 'shell', status: 'completed', input: {command: helper},
      outputText: '{"success":true}', source: 'SNAPSHOT',
    }, policy);
    assert.equal(cls.isQuery, false, helper);
    assert.equal(cls.queryRecognized, 'NO', helper);
    assert.equal(cls.reason, 'QUERY_SCRIPT_NOT_RECOGNIZED', helper);
  }

  const hybridPolicy = buildQueryEvidencePolicy({
    env: {
      ...CONFIGURED_ENV,
      HARNESS_INSTITUTION_QUERY_MCP_TOOLS: 'inst_query_logs',
      HARNESS_INSTITUTION_QUERY_COMMANDS: 'bank-cli lookup',
    },
  });
  assert.equal(classifyToolObservation({
    name: 'dbhub_execute_sql', status: 'completed', input: {sql: 'select 1'}, source: 'SNAPSHOT',
  }, hybridPolicy).isQuery, true);
  assert.equal(classifyToolObservation({
    name: 'mcp__bank__inst_query_logs', status: 'completed', input: {}, source: 'SNAPSHOT',
  }, hybridPolicy).isQuery, true);
  assert.equal(classifyToolObservation({
    name: 'shell', status: 'completed', input: {command: 'bank-cli lookup --id 1'},
    outputText: '{"success":true}', source: 'SNAPSHOT',
  }, hybridPolicy).isQuery, true);
});

// ---------------------------------------------------------------------------
// 2. R16-4 / R16-9 双字段读取与事件/快照交叉合并
// ---------------------------------------------------------------------------

test('R16-4 state.content 与 state.output 合并读取：不丢有效结果、不掩盖失败', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});

  const fromOutput = observationFromToolPart({
    type: 'tool', name: 'shell', id: 'c-both-1',
    state: {
      status: 'completed', input: {command: 'python scripts/log_collector.py'},
      content: [{type: 'text', text: '   '}], output: '{"total_logs":12}',
    },
  }, 'SNAPSHOT');
  assert.equal(classifyToolObservation(fromOutput, policy).isQuery, true);

  const hiddenFailure = observationFromToolPart({
    type: 'tool', name: 'shell', id: 'c-both-2',
    state: {
      status: 'completed', input: {command: 'python scripts/log_collector.py'},
      content: [{type: 'text', text: '{"total_logs":12}'}],
      output: '{"error":"db disconnected","total_logs":0}',
    },
  }, 'SNAPSHOT');
  const failCls = classifyToolObservation(hiddenFailure, policy);
  assert.equal(failCls.isQuery, false);
  assert.equal(failCls.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');
});

test('R16-4/R16-9 同一 callId 交叉合并：单纯缺字段保证据；缺入参但含失败/截断/非零退出必须否决', () => {
  const policy = buildQueryEvidencePolicy({env: CONFIGURED_ENV});

  const incompleteParts: ToolPart[] = [
    {type: 'tool', name: 'shell', id: 'call-13',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'}, content: []}},
    {type: 'tool', name: 'shell', id: 'call-13',
      state: {status: 'completed', input: {}, content: [{type: 'text', text: '{"total_logs":12}'}]}},
    {type: 'tool', name: 'shell', id: 'call-13',
      state: {status: 'running', input: {command: 'python scripts/log_collector.py'}}},
  ];
  for (const incompletePart of incompleteParts) {
    const acc = new ToolEvidenceAccumulator(policy);
    acc.recordEvent(observationFromNativeEvent({
      toolName: 'shell', toolCallId: 'call-13', status: 'completed',
      toolInput: {command: 'python scripts/log_collector.py'}, toolOutputText: '{"total_logs":12}',
    }, 'EVENT'));
    acc.recordSnapshot([{
      id: 'm1', type: 'assistant', time: {created: 1000, completed: 1010}, content: [incompletePart],
    }], new Set());
    const summary = acc.summarize();
    assert.equal(summary.hasCompletedQueryTool, true);
    assert.equal(summary.diagnostics.evidenceCount, 1);
  }

  const vetoCases: Array<{part: ToolPart; reason: string}> = [
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {}, content: [{type: 'text', text: '{"success":false}'}]}},
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {}, content: [{type: 'text', text: '{"truncated":true}'}]}},
      reason: 'QUERY_OUTPUT_TRUNCATED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {}, metadata: {truncated: true}, content: []}},
      reason: 'QUERY_OUTPUT_TRUNCATED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'completed', input: {}, metadata: {exitCode: 1},
        content: [{type: 'text', text: '{"total_logs":12}'}]}},
      reason: 'TOOL_FAILED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'error', input: {}, error: {type: 'tool.execution', message: 'crashed'}}},
      reason: 'TOOL_FAILED'},
    {part: {type: 'tool', name: 'shell', id: 'call-14',
      state: {status: 'running', input: {}, metadata: {truncated: true}}},
      reason: 'TOOL_NOT_COMPLETED'},
  ];
  for (const vetoCase of vetoCases) {
    const acc = new ToolEvidenceAccumulator(policy);
    acc.recordEvent(observationFromNativeEvent({
      toolName: 'shell', toolCallId: 'call-14', status: 'completed',
      toolInput: {command: 'python scripts/log_collector.py'}, toolOutputText: '{"total_logs":12}',
    }, 'EVENT'));
    acc.recordSnapshot([{
      id: 'm1', type: 'assistant', time: {created: 1000, completed: 1010}, content: [vetoCase.part],
    }], new Set());
    const summary = acc.summarize();
    assert.equal(summary.hasCompletedQueryTool, false, vetoCase.reason);
    assert.equal(summary.diagnostics.evidenceCount, 0);
    assert.ok(summary.diagnostics.ignoredTools.some(item => item.reason === vetoCase.reason), vetoCase.reason);
  }
});

// ---------------------------------------------------------------------------
// 3. R16-5 / R16-10 / R16-13 按调用明细（完整类型声明，禁止 any / as never）
// ---------------------------------------------------------------------------

test('R16-5/R16-10/R16-13 13 次前置读取后仍保留关键查询与失败记录、显式提示省略且 <= 960 字节', () => {
  const policy = buildQueryEvidencePolicy({env: REQUIRED_ENV});
  const acc = new ToolEvidenceAccumulator(policy);
  const parts: ToolPart[] = Array.from({length: 13}, (_, idx): ToolPart => ({
    type: 'tool', name: 'read', id: `r-${idx + 1}`,
    state: {status: 'completed', input: {filePath: `doc-${idx + 1}.md`}, content: [{type: 'text', text: 'ok'}]},
  }));
  parts.push(
    {type: 'tool', name: 'shell', id: 'q-fail',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
        metadata: {exitCode: 1}, content: [{type: 'text', text: 'err'}]}},
    {type: 'tool', name: 'shell', id: 'q-ok',
      state: {status: 'completed', input: {command: 'python scripts/log_collector.py'},
        content: [{type: 'text', text: '{"total_logs":12}'}]}},
  );
  acc.recordSnapshot([{id: 'm1', type: 'assistant', time: {created: 1000, completed: 1100}, content: parts}], new Set());

  const {diagnostics} = acc.summarize();
  assert.equal(diagnostics.evidenceCount, 1);
  const serialized = serializeQueryEvidenceDiagnostics(diagnostics);
  assert.ok(serialized.length <= 960);
  const parsed = parseQueryEvidenceDiagnostics(serialized);
  assert.ok(parsed?.callRecords?.some(item => item.status === 'OMITTED' && item.verdict.startsWith('OMITTED_CALLS:')));
  assert.ok(parsed?.callRecords?.some(item => item.seq === 14 && item.status === 'FAILED'));
  assert.ok(parsed?.callRecords?.some(item => item.seq === 15 && item.verdict === 'QUERY_RECOGNIZED'));

  const legacy = parseQueryEvidenceDiagnostics(JSON.stringify({
    observedTools: ['shell'], successfulTools: ['shell'], recognizedQueryTools: ['shell'],
    ignoredTools: [], evidenceSource: ['SNAPSHOT'], evidenceCount: 1, rejectionReason: 'NONE',
  }));
  assert.equal(legacy?.evidenceCount, 1);
  assert.equal(legacy?.callRecords, undefined);
});

// ---------------------------------------------------------------------------
// 4. R16-11 跨多条降序消息顺序还原与事件/快照混合去重单测
// ---------------------------------------------------------------------------

test('R16-11 降序快照与事件/快照混合：按真实执行先后判定必要步骤且 callRecords 顺序一致', () => {
  const policy = buildQueryEvidencePolicy({env: REQUIRED_ENV});

  // 场景 1：同毫秒两条消息按 order:'desc' 返回（msg-2 较新成功、msg-1 较早失败）-> 最终成功
  const accDescOk = new ToolEvidenceAccumulator(policy);
  accDescOk.recordSnapshot([
    {id: 'm2', type: 'assistant', time: {created: 2000}, content: [
      {type: 'tool', name: 'shell', id: 'rep-2', state: {status: 'completed',
        input: {command: 'python scripts/generate_report.py'}, content: [{type: 'text', text: 'ok'}]}},
    ]},
    {id: 'm1', type: 'assistant', time: {created: 2000}, content: [
      {type: 'tool', name: 'shell', id: 'q-1', state: {status: 'completed',
        input: {command: 'python scripts/log_collector.py'}, content: [{type: 'text', text: '{"total_logs":5}'}]}},
      {type: 'tool', name: 'shell', id: 'rep-1', state: {status: 'completed',
        input: {command: 'python scripts/generate_report.py'}, metadata: {exitCode: 1}, content: [{type: 'text', text: 'fail'}]}},
    ]},
  ], new Set(), undefined, 2000, 'desc');
  const sumOk = accDescOk.summarize();
  assert.equal(sumOk.hasFailedRequiredStep, false);
  assert.deepEqual(sumOk.diagnostics.callRecords?.map(c => c.verdict), [
    'QUERY_RECOGNIZED', 'REQUIRED_STEP_FAILED', 'QUERY_SCRIPT_NOT_RECOGNIZED',
  ]);

  // 场景 2：事件先到达较晚的失败调用、快照包含较早的成功调用 -> 不得因来源优先级颠倒顺序
  const accHybrid = new ToolEvidenceAccumulator(policy);
  accHybrid.recordEvent(observationFromNativeEvent({
    toolName: 'shell', toolCallId: 'rep-late', status: 'failed', created: 3000,
    toolInput: {command: 'python scripts/generate_report.py'}, exitCode: 1,
  }, 'EVENT'));
  accHybrid.recordSnapshot([
    {id: 'm1', type: 'assistant', time: {created: 1000}, content: [
      {type: 'tool', name: 'shell', id: 'q-1', state: {status: 'completed',
        input: {command: 'python scripts/log_collector.py'}, content: [{type: 'text', text: '{"total_logs":5}'}]}},
      {type: 'tool', name: 'shell', id: 'rep-early', state: {status: 'completed',
        input: {command: 'python scripts/generate_report.py'}, content: [{type: 'text', text: 'ok'}]}},
    ]},
  ], new Set(), undefined, 2000, 'desc');
  const sumHybrid = accHybrid.summarize();
  assert.equal(sumHybrid.hasFailedRequiredStep, true, '较晚的失败不得被较早的成功快照覆盖');
  assert.equal(sumHybrid.diagnostics.callRecords?.[2]?.status, 'FAILED');
});

// ---------------------------------------------------------------------------
// 5. 完整端到端集成（真实 InstitutionIntegration + SQLite + 降序快照 + 重启恢复）
// ---------------------------------------------------------------------------

test('R16-11/R16-12 完整端到端：跨多条降序消息正反向重试与必要步骤缺失/无数据提前结束（含重启恢复）', async () => {
  // R16-11：先失败后成功（跨多条 assistant 消息 + order:'desc'），正常执行与重启恢复均 SUCCEEDED
  for (const preDispatch of [false, true]) {
    const res = await runFullScenario({
      name: preDispatch ? 'r16-11-rec-fail-then-ok' : 'r16-11-run-fail-then-ok',
      env: REQUIRED_ENV, preDispatch, messageOrder: 'desc',
      answer: '已完成排查，共定位 8 条日志并已生成报告。',
      toolMessages: [
        {id: 'msg-1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'q-1', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":8}'},
          {name: 'shell', id: 'rep-1', input: {command: 'python scripts/generate_report.py'}, exitCode: 1, text: 'io err'},
        ]},
        {id: 'msg-2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'rep-2', input: {command: 'python scripts/generate_report.py'}, text: 'report written'},
        ]},
      ],
    });
    assert.equal(res.status, 'SUCCEEDED', `preDispatch=${preDispatch} 先失败后成功应 SUCCEEDED`);
    assert.deepEqual(res.diag?.callRecords?.map(c => c.status), ['SUCCEEDED', 'FAILED', 'SUCCEEDED']);
  }

  // R16-11：先成功后失败（跨多条 assistant 消息 + order:'desc'），正常执行与重启恢复均 FAILED
  for (const preDispatch of [false, true]) {
    const res = await runFullScenario({
      name: preDispatch ? 'r16-11-rec-ok-then-fail' : 'r16-11-run-ok-then-fail',
      env: REQUIRED_ENV, preDispatch, messageOrder: 'desc',
      answer: '已完成排查，共定位 8 条日志，报告已生成。',
      toolMessages: [
        {id: 'msg-1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'q-1', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":8}'},
          {name: 'shell', id: 'rep-1', input: {command: 'python scripts/generate_report.py'}, text: 'report v1'},
        ]},
        {id: 'msg-2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'rep-2', input: {command: 'python scripts/generate_report.py'}, exitCode: 1, text: 'disk full'},
        ]},
      ],
    });
    assert.equal(res.status, 'FAILED', `preDispatch=${preDispatch} 先成功后失败应 FAILED`);
    assert.equal(res.diag?.rejectionReason, 'REQUIRED_STEP_FAILED');
    assert.deepEqual(res.diag?.callRecords?.map(c => c.status), ['SUCCEEDED', 'SUCCEEDED', 'FAILED']);
  }

  // R16-12：配置必要步骤，有数据查询成功但完全未调用必要脚本 -> 正常执行与重启恢复均不得 SUCCEEDED
  for (const preDispatch of [false, true]) {
    const missing = await runFullScenario({
      name: preDispatch ? 'r16-12-rec-missing' : 'r16-12-run-missing',
      env: REQUIRED_ENV, preDispatch, messageOrder: 'desc',
      answer: '已完成排查，共查到 12 条日志，排查报告已生成。',
      parts: [{name: 'shell', id: 'q-only', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":12}'}],
    });
    assert.equal(missing.status, 'UNKNOWN', `preDispatch=${preDispatch} 必要步骤缺失不得成功`);
    assert.equal(missing.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
    assert.equal(missing.diag?.rejectionReason, 'REQUIRED_STEP_MISSING');
  }

  // R16-12：无数据场景（结构化零条 + 结论确认无匹配数据）允许提前结束 -> SUCCEEDED
  const emptyEarlyExit = await runFullScenario({
    name: 'r16-12-empty-early-exit', env: REQUIRED_ENV, messageOrder: 'desc',
    answer: '已完成排查，未查询到匹配报文。',
    parts: [{name: 'shell', id: 'q-zero', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":0}'}],
  });
  assert.equal(emptyEarlyExit.status, 'SUCCEEDED');
  assert.equal(emptyEarlyExit.diag?.rejectionReason, 'NONE');

  // R16-12：零条结果但模型错误声称查到数据并已生成报告（未确认无匹配）-> 仍阻断为 UNKNOWN
  const zeroFalseClaim = await runFullScenario({
    name: 'r16-12-zero-false-claim', env: REQUIRED_ENV, messageOrder: 'desc',
    answer: '已完成排查，共查到 12 条日志，报告已生成。',
    parts: [{name: 'shell', id: 'q-zero-lie', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":0}'}],
  });
  assert.equal(zeroFalseClaim.status, 'UNKNOWN');
  assert.equal(zeroFalseClaim.diag?.rejectionReason, 'REQUIRED_STEP_MISSING');
});

test('R16 完整集成矩阵：T01–T18 + R16-6/R16-7/R16-8 端到端终态、SQLite 落库与脱敏', async () => {
  for (const item of [
    {id: 'r16-t01', env: CONFIGURED_ENV, cmd: 'python scripts/log_collector.py --token secret-r16',
      out: '{"total_logs":12}', answer: '已完成排查，共定位 12 条相关异常日志。'},
    {id: 'r16-t02', env: CONFIGURED_ENV, cmd: 'python scripts/log_collector.py --msgSn M000',
      out: '{"total_logs":0}', answer: '已完成排查，未查询到匹配报文。'},
    {id: 'r16-t03', env: CONFIGURED_ENV, cmd: 'python scripts/biz_detail.py --id M001',
      out: '{"detail_info":{"retCode":"E02"}}', answer: '已完成排查，报文返回错误码 E02，原因为交易未完成。'},
    // R17-10：历史仅返回裸 {"success":true} 的脚本需通过 HARNESS_INSTITUTION_QUERY_SCRIPTS 显式配置脚本名。
    {id: 'r16-t04', env: {HARNESS_INSTITUTION_QUERY_SCRIPTS: 'query_message.py'}, cmd: 'python scripts/query_message.py',
      out: '{"success":true}', answer: '已完成排查，查到目标报文。'},
  ]) {
    const res = await runFullScenario({
      name: item.id, env: item.env, answer: item.answer,
      parts: [{name: 'shell', id: item.id, input: {command: item.cmd}, text: item.out}],
    });
    assert.equal(res.status, 'SUCCEEDED', item.id);
    assert.equal(res.diag?.evidenceCount, 1, item.id);
    assertSevenDiagnosticFields(res.diag);
    for (const raw of res.rawEventDetails) {
      assert.ok(!raw.includes('secret-r16') && !raw.includes('total_logs') && !raw.includes('detail_info'));
    }
  }

  for (const item of [
    {id: 'r16-6-str', out: '{"error":"permission denied","total_logs":0}'},
    {id: 'r16-6-obj', out: '{"error":{"code":403,"message":"unauthorized"},"total_logs":0}'},
  ]) {
    const res = await runFullScenario({
      name: item.id, env: CONFIGURED_ENV, answer: '已完成排查，未查询到匹配报文。',
      parts: [{name: 'shell', id: item.id, input: {command: 'python scripts/log_collector.py'}, text: item.out}],
    });
    assert.equal(res.status, 'UNKNOWN', item.id);
    assert.equal(res.diag?.evidenceCount, 0, item.id);
    assert.ok(res.diag?.ignoredTools.some(e => e.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'), item.id);
  }

  const r167 = await runFullScenario({
    name: 'r16-7-helper-spoof', env: CONFIGURED_ENV,
    answer: '已完成排查，查到 2 条报文。',
    parts: [
      {name: 'shell', id: 's1', input: {command: 'python scripts/parse_input.py'}, text: '{"input_type":"traceId"}'},
      {name: 'shell', id: 's2', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'db err'},
      {name: 'shell', id: 's3', input: {command: 'python scripts/generate_query_report.py'}, text: '{"success":true}'},
      {name: 'shell', id: 's4', input: {command: 'python scripts/parse_trace_id.py'}, text: '{"success":true}'},
    ],
  });
  assert.equal(r167.status, 'UNKNOWN');
  assert.equal(r167.diag?.evidenceCount, 0);

  for (const item of [
    {id: 'r16-8-plain', answer: '已查到 8 条日志。报告生成失败，未生成报告。'},
    {id: 'r16-8-false-claim', answer: '已完成排查，共查到 8 条日志，排查报告已正常生成。'},
    {id: 'r16-8-alt-wording', answer: '共定位到 8 条异常日志，汇总文件未产出。'},
  ]) {
    const res = await runFullScenario({
      name: item.id, env: REQUIRED_ENV, answer: item.answer,
      parts: [
        {name: 'shell', id: 'q', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":8}'},
        {name: 'shell', id: 'rep', input: {command: 'python scripts/generate_report.py'}, exitCode: 1, text: 'io error'},
      ],
    });
    assert.equal(res.status, 'FAILED', item.id);
    assert.equal(res.diag?.rejectionReason, 'REQUIRED_STEP_FAILED', item.id);
  }

  const recovered = await runFullScenario({
    name: 'r16-8-retry-ok', env: REQUIRED_ENV,
    answer: '已完成排查，查到 8 条日志并已生成排查报告。',
    parts: [
      {name: 'shell', id: 'h-fail', input: {command: 'python scripts/parse_input.py'}, exitCode: 1, text: 'warn'},
      {name: 'shell', id: 'q-ok', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":8}'},
      {name: 'shell', id: 'rep-1', input: {command: 'python scripts/generate_report.py'}, exitCode: 1, text: 'retry'},
      {name: 'shell', id: 'rep-2', input: {command: 'python scripts/generate_report.py'}, text: 'report written'},
    ],
  });
  assert.equal(recovered.status, 'SUCCEEDED');
  assert.equal(recovered.promptCount, 1);

  const t09 = await runFullScenario({
    name: 'r16-t09-only-report', env: REQUIRED_ENV,
    answer: '已完成排查，生成了报告。',
    parts: [{name: 'shell', id: 'rep-only', input: {command: 'python scripts/generate_report.py'}, text: '{"success":true}'}],
  });
  assert.equal(t09.status, 'UNKNOWN');
  assert.equal(t09.diag?.evidenceCount, 0);

  const t12 = await runFullScenario({
    name: 'r16-t12', env: CONFIGURED_ENV, parts: [],
    answer: '已完成排查，报文返回错误码 E02，原因为机构证书过期，建议更新证书。',
  });
  assert.equal(t12.status, 'UNKNOWN');

  const t11 = await runFullScenario({
    name: 'r16-t11', env: CONFIGURED_ENV, answer: '已完成排查，重试后查到 3 条日志。',
    parts: [
      {name: 'shell', id: 'r-1', input: {command: 'python scripts/log_collector.py'},
        text: '{"error":"timeout","total_logs":0}'},
      {name: 'shell', id: 'r-2', input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":3}'},
    ],
  });
  assert.equal(t11.status, 'SUCCEEDED');
  assert.equal(t11.promptCount, 1);

  const t15 = await runFullScenario({
    name: 'r16-t15', env: CONFIGURED_ENV, answer: '已完成排查，子 Agent 查到 6 条异常日志。',
    parts: [{name: 'task', id: 't15-task', input: {description: 'log query'}, text: 'delegated'}],
    children: [{
      id: 't15-child', parentID: 'p2-root-r16-t15', directory: '$SCENE_DIR',
      toolParts: [{name: 'shell', id: 't15-sub-sh',
        input: {command: 'python scripts/log_collector.py'}, text: '{"total_logs":6}'}],
    }],
  });
  assert.equal(t15.status, 'SUCCEEDED');
  assert.deepEqual(t15.diag?.evidenceSource, ['SUBAGENT']);

  // T18：OpenCode V2 原生事件携带 executed:false 端到端通过（显式类型声明，无类型断言规避）
  const state = new InstitutionExecutionState();
  state.beginRound({sessionID: 'root-t18', submittedAt: 10000,
    baselineMessageIds: new Set(), baselineEventIds: new Set()},
    {queryPolicy: buildQueryEvidencePolicy({env: CONFIGURED_ENV})});
  state.observeNativeEvent({id: 't18-1', type: 'session.tool.input.started', created: 10100,
    sessionID: 'root-t18', toolCallId: 'c18', toolName: 'shell'});
  const calledEvent: NativeEventWithExecuted = {
    id: 't18-2', type: 'session.tool.called', created: 10110,
    sessionID: 'root-t18', toolCallId: 'c18',
    toolInput: {command: 'python scripts/log_collector.py'}, executed: false,
  };
  const successEvent: NativeEventWithExecuted = {
    id: 't18-3', type: 'session.tool.success', created: 10120,
    sessionID: 'root-t18', toolCallId: 'c18',
    toolOutputText: '{"total_logs":12}', executed: false,
  };
  state.observeNativeEvent(calledEvent);
  state.observeNativeEvent(successEvent);
  state.observeNativeEvent({id: 't18-4', type: 'session.execution.succeeded', created: 10200,
    sessionID: 'root-t18'});
  const t18Out = state.observeSnapshot({
    messages: [{id: 'm18', type: 'assistant', finish: 'stop', time: {created: 10150, completed: 10190},
      content: [{type: 'text', text: '已完成排查，找到 12 条日志。'}]}],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'ONLINE',
  });
  assert.equal(t18Out.verdict, 'SUCCEEDED');
});

// ---------------------------------------------------------------------------
// 6. 真实 Python 子进程验证
// ---------------------------------------------------------------------------

test('R16 真实 Python 子进程验证：正常零条/非零条、顶层错误、辅助脚本冒充与必要步骤失败', async t => {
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
        'elif mode == "err_str": print(json.dumps({"error": "permission denied", "total_logs": 0}))\n' +
        'elif mode == "err_obj": print(json.dumps({"error": {"code": 403, "message": "unauthorized"}, "total_logs": 0}))\n' +
        'elif mode == "progress": print("INFO connecting...")\n' +
        'elif mode == "unrelated": print(json.dumps({"input_type": "traceId"}))\n' +
        'elif mode == "nonzero": print(json.dumps({"total_logs": 12})); sys.exit(2)\n',
      'generate_query_report.py': 'import json\nprint(json.dumps({"success": True}))\n',
      'generate_report.py':
        'import sys\nif len(sys.argv) > 1 and sys.argv[1] == "fail": sys.exit(1)\nprint("report ready")\n',
    };
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(dir, name), content, 'utf8');
    }
    const runPy = (script: string, args: string[] = []) => {
      const proc = spawnSync(pythonBin, [join(dir, script), ...args], {encoding: 'utf8'});
      return {
        command: `${pythonBin} ${script}${args.length ? ' ' + args.join(' ') : ''}`,
        stdout: (proc.stdout ?? '').replace(/\r\n/g, '\n'),
        exitCode: proc.status ?? -1,
      };
    };

    for (const mode of ['ok12', 'ok0', 'unrelated'] as const) {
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
      {script: 'log_collector.py', args: ['err_str'], expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
      {script: 'log_collector.py', args: ['err_obj'], expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
      {script: 'log_collector.py', args: ['progress'], expectedReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
      {script: 'log_collector.py', args: ['nonzero'], expectedReason: 'TOOL_FAILED'},
      {script: 'generate_query_report.py', args: [], expectedReason: 'QUERY_SCRIPT_NOT_RECOGNIZED'},
    ]) {
      const proc = runPy(item.script, item.args);
      const res = await runFullScenario({
        name: 'r16-py-neg-' + item.script + '-' + (item.args[0] ?? 'none'),
        env: CONFIGURED_ENV, answer: '已完成排查，查到 1 条记录。',
        parts: [{name: 'shell', id: 'py-neg', input: {command: proc.command},
          text: proc.stdout, ...(proc.exitCode !== 0 ? {exitCode: proc.exitCode} : {})}],
      });
      assert.equal(res.status, 'UNKNOWN', `${item.script} ${item.args.join(' ')}`);
      assert.ok(res.diag?.ignoredTools.some(entry => entry.reason === item.expectedReason),
        `${item.script} ${item.args.join(' ')} expected ${item.expectedReason}`);
    }

    const okQ = runPy('log_collector.py', ['ok12']);
    const badRep = runPy('generate_report.py', ['fail']);
    assert.equal(badRep.exitCode, 1);
    const reqFail = await runFullScenario({
      name: 'r16-py-req-fail', env: REQUIRED_ENV,
      answer: '已查到 12 条日志。报告生成失败，未生成报告。',
      parts: [
        {name: 'shell', id: 'py-q', input: {command: okQ.command}, text: okQ.stdout},
        {name: 'shell', id: 'py-rep', input: {command: badRep.command}, text: badRep.stdout, exitCode: badRep.exitCode},
      ],
    });
    assert.equal(reqFail.status, 'FAILED');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
