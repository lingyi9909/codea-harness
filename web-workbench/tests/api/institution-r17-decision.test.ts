/**
 * R17 机构报文排查接口执行判定机制专项回归（R17-1 ～ R17-5）。
 *
 * 覆盖：
 * - R17-1：仅配置脚本名（不声明严格字段契约）即可采纳自定义 JSON、字段变化、普通业务文本及多行输出；
 *   保留失败、非零退出、空输出、仅进度日志、未执行、命令短路、归属不明与截断保护；
 * - R17-2：取消自然语言关键词直接判 FAILED，包含“下游系统查询失败”“认证失败”“交易失败”的完整报告正常 SUCCEEDED；
 *   仍拦截明确排查未完成/部分取证/阶段性回复；
 * - R17-3：终态判定来源诊断六分类（NATIVE_EXECUTION / TOOL_EXECUTION / QUERY_EVIDENCE /
 *   REQUIRED_STEP / STRUCTURED_STATUS / FINAL_ANSWER），零敏感报文/命令参数/原始 stdout 泄露；
 * - 真实 InstitutionIntegration + SQLite：正常执行、重启恢复、子 Agent、原生事件+快照混合与真实 Python 子进程。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync, type SpawnSyncReturns} from 'node:child_process';
import {rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {realTempDir} from '../support/temp-dir.ts';
import {DECISION_SOURCE, INSTITUTION_ERROR_CODE} from '../../apps/server/src/institution/constants.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  observationFromNativeEvent,
} from '../../apps/server/src/institution/query-evidence.ts';
import {InstitutionExecutionState} from '../../apps/server/src/institution/execution-state.ts';
import {runFullScenario, type FullScenarioResult} from '../support/institution-evidence-fixture.ts';

const PYTHON_BIN = ['python3', 'python'].find(bin =>
  spawnSync(bin, ['--version'], {stdio: 'ignore'}).status === 0);

/** 仅配置脚本名，不声明字段契约（R17-1 核心用法）。 */
const SCRIPT_NAME_ONLY_ENV = {
  HARNESS_INSTITUTION_QUERY_SCRIPTS: 'log_collector.py',
};
const SCRIPT_WITH_REQUIRED_ENV = {
  HARNESS_INSTITUTION_QUERY_SCRIPTS: 'log_collector.py',
  HARNESS_INSTITUTION_REQUIRED_SCRIPTS: 'generate_report.py',
};

function parseDecisionDetails(result: FullScenarioResult): Array<{
  decisionSource?: string;
  reason?: string;
  errorCode?: string;
}> {
  const out: Array<{decisionSource?: string; reason?: string; errorCode?: string}> = [];
  for (const raw of result.rawEventDetails) {
    if (!raw.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(raw) as {decisionSource?: string; reason?: string; errorCode?: string};
      if (parsed.decisionSource) out.push(parsed);
    } catch {
      // 忽略非 JSON 事件详情。
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. R17-1 / R17-2 / R17-5 完整矩阵（正常执行 + 重启恢复）
// ---------------------------------------------------------------------------

test('R17-1/R17-2/R17-5 完整正例矩阵：仅配置脚本名兼容自定义 JSON、字段变化、普通文本与目标系统失败报告',
  {timeout: 180000}, async () => {
    const positiveCases = [
      {
        id: 'custom-json',
        output: '{"input_type":"msgSn","gateway":"gw-01","matched_count":17}',
        answer: '已完成排查，共查到 17 条日志。',
      },
      {
        id: 'plain-text-multiline',
        output: '查询日期: 2026-12-20\n网关流水: 000123\n状态: 超时，耗时 3200ms',
        answer: '已完成排查，网关流水 000123 耗时 3200ms 后超时。',
      },
      {
        id: 'changed-schema-no-contract',
        output: '{"logCount":"17","itemsSummary":"3 warnings"}',
        answer: '已完成排查，共查到 17 条日志记录。',
      },
      {
        id: 'zero-result',
        output: '{"total_logs":0}',
        answer: '已完成排查，未查询到匹配报文。',
      },
      {
        id: 'downstream-query-failed-report',
        output: '{"matched_logs":17,"error_code":"E01"}',
        answer: '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败。',
      },
      {
        id: 'target-auth-failed-report',
        output: 'E403 target auth failed token expired',
        answer: '已完成排查，报文返回错误码 E403，原因为目标系统认证失败、凭证已过期。',
      },
      {
        id: 'business-trade-failed-report',
        output: '{"trade_code":"TX_FAIL","reason":"数据源异常导致扣款未能完成"}',
        answer: '已完成排查，查明业务交易失败，原因为下游数据源异常导致扣款未能完成。',
      },
    ];

    for (const preDispatch of [false, true]) {
      for (const item of positiveCases) {
        const res = await runFullScenario({
          name: `r17-pos-${item.id}-${preDispatch ? 'rec' : 'run'}`,
          env: SCRIPT_NAME_ONLY_ENV,
          preDispatch,
          messageOrder: 'desc',
          answer: item.answer,
          parts: [{
            name: 'shell',
            id: `call-${item.id}`,
            input: {command: 'python scripts/log_collector.py --token top-secret-r17'},
            text: item.output,
          }],
        });
        assert.equal(res.status, 'SUCCEEDED', `${item.id} preDispatch=${preDispatch} 预期成功`);
        assert.equal(res.resultText, item.answer);
        assert.equal(res.diag?.evidenceCount, 1);
        assert.equal(res.promptCount, preDispatch ? 0 : 1);
        for (const detail of res.rawEventDetails) {
          assert.ok(!detail.includes('top-secret-r17'), '命令参数不得落库');
          assert.ok(!detail.includes('matched_count') && !detail.includes('3200ms'), '脚本原始输出不得落库');
        }
      }
    }
  });

test('R17-1/R17-2/R17-3/R17-5 负例、重试恢复与六类判定来源诊断（含重启恢复）',
  {timeout: 180000}, async () => {
    // 1. 查询执行失败，随后重新查询成功 -> SUCCEEDED
    const retryOk = await runFullScenario({
      name: 'r17-retry-ok',
      env: SCRIPT_NAME_ONLY_ENV,
      messageOrder: 'desc',
      answer: '排查已完成，重试后查到 4 条日志，原因为下游系统查询失败。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'q-fail', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'timeout'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'q-ok', input: {command: 'python scripts/log_collector.py'}, text: 'found 4 logs: E01'},
        ]},
      ],
    });
    assert.equal(retryOk.status, 'SUCCEEDED');
    assert.equal(retryOk.promptCount, 1);

    // 2. 查询执行失败，仅辅助脚本成功 -> 不得成功（TOOL_EXECUTION）
    const onlyHelperOk = await runFullScenario({
      name: 'r17-fail-then-helper-only',
      env: SCRIPT_NAME_ONLY_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，查到 2 条报文。',
      parts: [
        {name: 'shell', id: 'q-fail', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'err'},
        {name: 'shell', id: 'helper-ok', input: {command: 'python scripts/parse_input.py'}, text: '{"input_type":"msgSn"}'},
      ],
    });
    assert.equal(onlyHelperOk.status, 'UNKNOWN');
    assert.equal(onlyHelperOk.diag?.evidenceCount, 0);
    assert.ok(parseDecisionDetails(onlyHelperOk).some(d =>
      d.decisionSource === DECISION_SOURCE.TOOL_EXECUTION && d.reason === 'TOOL_EXECUTION_FAILED'));

    // 3. 仅加载 Skill、读取文件 -> 不得成功（QUERY_EVIDENCE）
    const prepOnly = await runFullScenario({
      name: 'r17-prep-only',
      env: SCRIPT_NAME_ONLY_ENV,
      answer: '已完成排查，查到 2 条报文。',
      parts: [
        {name: 'skill', id: 'p-skill', input: {name: 'institution-log-query'}, text: 'loaded'},
        {name: 'read', id: 'p-read', input: {filePath: 'README.md'}, text: 'doc content'},
      ],
    });
    assert.equal(prepOnly.status, 'UNKNOWN');
    assert.equal(prepOnly.diag?.evidenceCount, 0);
    assert.ok(parseDecisionDetails(prepOnly).some(d =>
      d.decisionSource === DECISION_SOURCE.QUERY_EVIDENCE && d.reason === 'QUERY_EVIDENCE_MISSING'));

    // 4. 查询脚本明确执行失败或非零退出 -> 不得采纳（TOOL_EXECUTION）
    for (const bad of [
      {id: 'explicit-fail', text: '{"success":false,"error":"db down"}', exitCode: 0},
      {id: 'nonzero-exit', text: 'matched 5 logs', exitCode: 2},
    ]) {
      const res = await runFullScenario({
        name: `r17-bad-${bad.id}`,
        env: SCRIPT_NAME_ONLY_ENV,
        answer: '已完成排查，查到 5 条日志。',
        parts: [{
          name: 'shell', id: `c-${bad.id}`, input: {command: 'python scripts/log_collector.py'},
          text: bad.text, ...(bad.exitCode ? {exitCode: bad.exitCode} : {}),
        }],
      });
      assert.equal(res.status, 'UNKNOWN', bad.id);
      assert.equal(res.diag?.evidenceCount, 0, bad.id);
      assert.ok(parseDecisionDetails(res).some(d => d.decisionSource === DECISION_SOURCE.TOOL_EXECUTION), bad.id);
    }

    // 5. 明确必要步骤失败且未恢复 -> FAILED（REQUIRED_STEP），正常执行与重启恢复一致，且不保存虚假最终结论
    for (const preDispatch of [false, true]) {
      const reqFail = await runFullScenario({
        name: `r17-req-fail-${preDispatch ? 'rec' : 'run'}`,
        env: SCRIPT_WITH_REQUIRED_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '排查已完成，已生成报告。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'q-ok', input: {command: 'python scripts/log_collector.py'}, text: 'log line 1\nlog line 2'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'rep-fail', input: {command: 'python scripts/generate_report.py'}, exitCode: 1, text: 'disk full'},
          ]},
        ],
      });
      assert.equal(reqFail.status, 'FAILED');
      assert.equal(reqFail.errorCode, INSTITUTION_ERROR_CODE.BUSINESS_FAILED);
      assert.equal(reqFail.resultText, '');
      assert.ok(parseDecisionDetails(reqFail).some(d =>
        d.decisionSource === DECISION_SOURCE.REQUIRED_STEP && d.reason === 'REQUIRED_STEP_FAILED'));
    }

    // 6. 结构化排查状态明确失败 -> FAILED（STRUCTURED_STATUS）
    const structFail = await runFullScenario({
      name: 'r17-structured-fail',
      env: SCRIPT_NAME_ONLY_ENV,
      answer: '{"status":"failed","summary":"敏感报文内容_SENSITIVE_MSG_001"}',
      parts: [{name: 'shell', id: 'q-ok', input: {command: 'python scripts/log_collector.py'}, text: 'query result ok'}],
    });
    assert.equal(structFail.status, 'FAILED');
    assert.equal(structFail.errorCode, INSTITUTION_ERROR_CODE.BUSINESS_FAILED);
    assert.ok(parseDecisionDetails(structFail).some(d =>
      d.decisionSource === DECISION_SOURCE.STRUCTURED_STATUS && d.reason === 'STRUCTURED_STATUS_FAILED'));
    for (const detail of structFail.rawEventDetails) {
      assert.ok(!detail.includes('SENSITIVE_MSG_001'), '诊断日志不得写入业务报文摘要');
    }

    // 7. 最终回答明确未完成（部分取证）-> UNKNOWN（FINAL_ANSWER），不误判 FAILED 也不误报 SUCCEEDED
    const partial = await runFullScenario({
      name: 'r17-final-answer-partial',
      env: SCRIPT_NAME_ONLY_ENV,
      answer: '仅查到部分记录，其余报文尚未核验，排查尚未完成。',
      parts: [{name: 'shell', id: 'q-ok', input: {command: 'python scripts/log_collector.py'}, text: 'partial log text'}],
    });
    assert.equal(partial.status, 'UNKNOWN');
    assert.ok(parseDecisionDetails(partial).some(d =>
      d.decisionSource === DECISION_SOURCE.FINAL_ANSWER && d.reason === 'PARTIAL_EVIDENCE'));

    // 8. Agent 原生执行失败与权限阻断 -> FAILED（NATIVE_EXECUTION）
    for (const nativeCase of [
      {
        id: 'native-fail',
        eventType: 'session.execution.failed',
        errorCode: INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED,
        reason: 'NATIVE_EXECUTION_FAILED',
      },
      {
        id: 'perm-block',
        eventType: 'permission.asked',
        errorCode: INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED,
        reason: 'PERMISSION_REQUIRED',
      },
    ]) {
      const res = await runFullScenario({
        name: `r17-${nativeCase.id}`,
        env: SCRIPT_NAME_ONLY_ENV,
        answer: '排查已完成，查到 1 条报文。',
        parts: [{name: 'shell', id: `q-${nativeCase.id}`, input: {command: 'python scripts/log_collector.py'}, text: 'ok output'}],
        nativeEvents: [{
          id: `evt-${nativeCase.id}`,
          type: nativeCase.eventType,
          data: {sessionID: `p2-root-r17-${nativeCase.id}`},
        }],
      });
      assert.equal(res.status, 'FAILED', nativeCase.id);
      assert.equal(res.errorCode, nativeCase.errorCode, nativeCase.id);
      assert.ok(parseDecisionDetails(res).some(d =>
        d.decisionSource === DECISION_SOURCE.NATIVE_EXECUTION && d.reason === nativeCase.reason), nativeCase.id);
    }
  });

// ---------------------------------------------------------------------------
// 2. 子 Agent + 事件/快照混合 + 真实 Python 子进程验证
// ---------------------------------------------------------------------------

test('R17-5 子 Agent、事件/快照混合与真实 Python 子进程兼容验证', async t => {
  // 子 Agent 执行仅配置脚本名的查询并返回普通业务文本 -> SUCCEEDED
  const subagent = await runFullScenario({
    name: 'r17-subagent-text',
    env: SCRIPT_NAME_ONLY_ENV,
    answer: '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败。',
    parts: [{name: 'task', id: 'sub-wrap', input: {description: 'inspect logs'}, text: 'delegated'}],
    children: [{
      id: 'r17-child',
      parentID: 'p2-root-r17-subagent-text',
      directory: '$SCENE_DIR',
      toolParts: [{
        name: 'shell', id: 'sub-q',
        input: {command: 'python scripts/log_collector.py --sn 000123'},
        text: '网关查询完成\n返回码: E01\n原因: 下游系统查询失败',
      }],
    }],
  });
  assert.equal(subagent.status, 'SUCCEEDED');
  assert.deepEqual(subagent.diag?.evidenceSource, ['SUBAGENT']);

  // 原生事件流提供普通业务文本、后续快照缺失输出 -> 不丢失有效证据且正常 SUCCEEDED
  const policy = buildQueryEvidencePolicy({env: SCRIPT_NAME_ONLY_ENV});
  const state = new InstitutionExecutionState();
  state.beginRound(
    {sessionID: 's-r17-hybrid', submittedAt: 10000, baselineMessageIds: new Set(), baselineEventIds: new Set()},
    {queryPolicy: policy},
  );
  state.observeNativeEvent({
    id: 'ev-1', type: 'session.tool.input.started', created: 10010,
    sessionID: 's-r17-hybrid', toolCallId: 'c-hyb', toolName: 'shell',
  });
  state.observeNativeEvent({
    id: 'ev-2', type: 'session.tool.success', created: 10020,
    sessionID: 's-r17-hybrid', toolCallId: 'c-hyb',
    toolInput: {command: 'python scripts/log_collector.py'},
    toolOutputText: 'gateway log line 1\nerror_code=E01 downstream query failed',
  });
  state.observeNativeEvent({
    id: 'ev-3', type: 'session.execution.succeeded', created: 10050, sessionID: 's-r17-hybrid',
  });
  const hybridOut = state.observeSnapshot({
    messages: [{
      id: 'm-hyb', type: 'assistant', finish: 'stop', time: {created: 10030, completed: 10040},
      content: [
        {type: 'tool', name: 'shell', id: 'c-hyb',
          state: {status: 'completed', input: {command: 'python scripts/log_collector.py'}, content: []}},
        {type: 'text', text: '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败。'},
      ],
    }],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'ONLINE',
  });
  assert.equal(hybridOut.verdict, 'SUCCEEDED');
  assert.equal(classifyToolObservation(observationFromNativeEvent({
    toolName: 'shell', toolCallId: 'c-prog', status: 'completed',
    toolInput: {command: 'python scripts/log_collector.py'},
    toolOutputText: 'INFO connecting...\nINFO preparing...',
  }), policy).isQuery, false, '仅进度日志仍不得采纳');

  if (!PYTHON_BIN) {
    t.skip('本机缺少 Python 解释器');
    return;
  }
  const dir = await realTempDir('inst-r17-py-');
  try {
    await writeFile(join(dir, 'log_collector.py'),
      'import sys\n' +
      'mode = sys.argv[1]\n' +
      'if mode == "text": print("流水号: 000123\\n返回码: E01\\n下游系统查询失败")\n' +
      'elif mode == "custom": print(\'{"custom_key":"v1","hits":17}\')\n' +
      'elif mode == "fail": print("fatal"); sys.exit(1)\n',
      'utf8');
    const pyEnv = {...process.env, PYTHONIOENCODING: 'utf-8'};
    for (const mode of ['text', 'custom'] as const) {
      const proc: SpawnSyncReturns<string> = spawnSync(PYTHON_BIN, [join(dir, 'log_collector.py'), mode],
        {encoding: 'utf8', env: pyEnv});
      assert.equal(
        proc.status,
        0,
        `mode=${mode} status=${String(proc.status)} error=${String(proc.error ?? '')} stderr=${proc.stderr ?? ''}`,
      );
      const res = await runFullScenario({
        name: `r17-py-${mode}`,
        env: SCRIPT_NAME_ONLY_ENV,
        answer: '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败。',
        parts: [{
          name: 'shell', id: `py-${mode}`,
          input: {command: `${PYTHON_BIN} log_collector.py ${mode}`},
          text: (proc.stdout ?? '').replace(/\r\n/g, '\n'),
        }],
      });
      assert.equal(res.status, 'SUCCEEDED', mode);
    }
    const failProc: SpawnSyncReturns<string> = spawnSync(PYTHON_BIN, [join(dir, 'log_collector.py'), 'fail'],
      {encoding: 'utf8', env: pyEnv});
    assert.equal(
      failProc.status,
      1,
      `mode=fail status=${String(failProc.status)} error=${String(failProc.error ?? '')} stderr=${failProc.stderr ?? ''}`,
    );
    const failRes = await runFullScenario({
      name: 'r17-py-fail',
      env: SCRIPT_NAME_ONLY_ENV,
      answer: '已完成排查。',
      parts: [{
        name: 'shell', id: 'py-fail',
        input: {command: `${PYTHON_BIN} log_collector.py fail`},
        text: (failProc.stdout ?? '').replace(/\r\n/g, '\n'),
        exitCode: 1,
      }],
    });
    assert.equal(failRes.status, 'UNKNOWN');
    assert.equal(failRes.diag?.evidenceCount, 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------------------
// 3. R17-7 / R17-8 独立审核反例回归（正常执行 + 重启恢复）
// ---------------------------------------------------------------------------

test('R17-7 仅显式配置查询脚本允许通用非空输出；名称推测脚本与命令前缀保留输出校验（含重启恢复）',
  {timeout: 180000}, async () => {
    // 1. 未配置查询脚本：query_logs.py 失败，generate_query_report.py 仅输出普通文本 -> 不得成功
    for (const preDispatch of [false, true]) {
      const reportSpoof = await runFullScenario({
        name: `r17-7-inferred-report-${preDispatch ? 'rec' : 'run'}`,
        env: {},
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，报告已生成。',
        parts: [
          {name: 'shell', id: 'q-fail', input: {command: 'python scripts/query_logs.py'}, exitCode: 1, text: 'db err'},
          {name: 'shell', id: 'rep-txt', input: {command: 'python scripts/generate_query_report.py'},
            text: '报告已保存到 report.txt'},
        ],
      });
      assert.equal(reportSpoof.status, 'UNKNOWN', `preDispatch=${preDispatch} 名称推测辅助脚本普通文本不得成功`);
      assert.equal(reportSpoof.diag?.evidenceCount, 0);
      assert.ok(reportSpoof.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'));
    }

    // 2. R18 默认零配置兼容 vs 显式白名单边界：
    //    - 零配置下，独立执行单一 Python 脚本输出自定义 JSON 且无未恢复失败时允许 SUCCEEDED（严格查询诊断仍诚实记录 QUERY_SCRIPT_OUTPUT_UNVERIFIED）；
    //    - 开启可选 HARNESS_INSTITUTION_QUERY_SCRIPTS 白名单时，未配置辅助脚本继续被拦截为 UNKNOWN。
    for (const preDispatch of [false, true]) {
      const parseDefault = await runFullScenario({
        name: `r17-7-inferred-parse-default-${preDispatch ? 'rec' : 'run'}`,
        env: {},
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到报文。',
        parts: [{
          name: 'shell', id: 'parse-json', input: {command: 'python scripts/parse_query_input.py'},
          text: '{"input_type":"msgSn"}',
        }],
      });
      assert.equal(parseDefault.status, 'SUCCEEDED', `preDispatch=${preDispatch} R18 零配置独立 Python 自定义 JSON 应成功`);
      assert.equal(parseDefault.diag?.evidenceCount, 0);
      assert.ok(parseDefault.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'));

      const parseStrict = await runFullScenario({
        name: `r17-7-inferred-parse-strict-${preDispatch ? 'rec' : 'run'}`,
        env: SCRIPT_NAME_ONLY_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到报文。',
        parts: [{
          name: 'shell', id: 'parse-json-strict', input: {command: 'python scripts/parse_query_input.py'},
          text: '{"input_type":"msgSn"}',
        }],
      });
      assert.equal(parseStrict.status, 'UNKNOWN', `preDispatch=${preDispatch} 显式配置脚本白名单后未配置脚本不得成功`);
      assert.equal(parseStrict.diag?.evidenceCount, 0);
    }

    // 3. HARNESS_INSTITUTION_QUERY_COMMANDS 仅输出 done -> 拒绝；输出有效业务 JSON -> 正常成功
    const prefixEnv = {HARNESS_INSTITUTION_QUERY_COMMANDS: 'query-cli --mode packet'};
    for (const preDispatch of [false, true]) {
      const prefixDone = await runFullScenario({
        name: `r17-7-prefix-done-${preDispatch ? 'rec' : 'run'}`,
        env: prefixEnv,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到报文。',
        parts: [{name: 'shell', id: 'cli-done', input: {command: 'query-cli --mode packet -id 1'}, text: 'done'}],
      });
      assert.equal(prefixDone.status, 'UNKNOWN', `preDispatch=${preDispatch} 命令前缀仅输出 done 不得成功`);
      assert.equal(prefixDone.diag?.evidenceCount, 0);
      assert.ok(prefixDone.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'));

      const prefixValid = await runFullScenario({
        name: `r17-7-prefix-valid-${preDispatch ? 'rec' : 'run'}`,
        env: prefixEnv,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到 1 条报文。',
        parts: [{
          name: 'shell', id: 'cli-ok', input: {command: 'query-cli --mode packet -id 1'},
          text: '{"records":[{"id":"R1"}]}',
        }],
      });
      assert.equal(prefixValid.status, 'SUCCEEDED', `preDispatch=${preDispatch} 命令前缀有效业务 JSON 应成功`);
    }
  });

test('R17-10 未配置查询脚本时，名称推测辅助脚本仅返回 success:true 不得冒充查询成功（主会话/子 Agent 含重启恢复）',
  {timeout: 180000}, async () => {
    // 1. 主会话：query_logs.py 失败，generate_query_report.py 仅返回 {"success":true} -> 正常执行与重启恢复均 UNKNOWN
    for (const preDispatch of [false, true]) {
      const mainSpoof = await runFullScenario({
        name: `r17-10-main-bare-ok-${preDispatch ? 'rec' : 'run'}`,
        env: {},
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，报告已生成。',
        parts: [
          {name: 'shell', id: 'q-fail', input: {command: 'python scripts/query_logs.py'}, exitCode: 1, text: 'db err'},
          {name: 'shell', id: 'rep-ok', input: {command: 'python scripts/generate_query_report.py'},
            text: '{"success":true}'},
        ],
      });
      assert.equal(mainSpoof.status, 'UNKNOWN', `preDispatch=${preDispatch} 主会话名称推测脚本裸 success:true 不得成功`);
      assert.equal(mainSpoof.diag?.evidenceCount, 0);
      assert.ok(mainSpoof.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'));

      // 2. 子 Agent：query_logs.py 失败，generate_query_report.py 仅返回 {"success":true} -> 正常执行与重启恢复均 UNKNOWN
      const subName = `r17-10-sub-bare-ok-${preDispatch ? 'rec' : 'run'}`;
      const subSpoof = await runFullScenario({
        name: subName,
        env: {},
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，子 Agent 已生成报告。',
        parts: [{name: 'task', id: 'sub-wrap', input: {description: 'query logs'}, text: 'delegated'}],
        children: [{
          id: `child-${subName}`,
          parentID: `p2-root-${subName}`,
          directory: '$SCENE_DIR',
          toolParts: [
            {name: 'shell', id: 'sub-q-fail', input: {command: 'python scripts/query_logs.py'}, exitCode: 1, text: 'err'},
            {name: 'shell', id: 'sub-rep-ok', input: {command: 'python scripts/generate_query_report.py'},
              text: '{"success":true}'},
          ],
        }],
      });
      assert.equal(subSpoof.status, 'UNKNOWN', `preDispatch=${preDispatch} 子 Agent 名称推测脚本裸 success:true 不得成功`);
      assert.equal(subSpoof.diag?.evidenceCount, 0);
      assert.ok(subSpoof.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'));

      // 3. 正例对照：显式配置脚本名返回 {"success":true}，或未配置推测脚本携带实际业务结果 -> 正常 SUCCEEDED
      const configuredBareOk = await runFullScenario({
        name: `r17-10-configured-bare-ok-${preDispatch ? 'rec' : 'run'}`,
        env: SCRIPT_NAME_ONLY_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到目标报文。',
        parts: [{name: 'shell', id: 'cfg-ok', input: {command: 'python scripts/log_collector.py'},
          text: '{"success":true}'}],
      });
      assert.equal(configuredBareOk.status, 'SUCCEEDED', `preDispatch=${preDispatch} 显式配置脚本应允许裸 success:true`);

      const inferredWithPayload = await runFullScenario({
        name: `r17-10-inferred-payload-${preDispatch ? 'rec' : 'run'}`,
        env: {},
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到 1 条报文。',
        parts: [{name: 'shell', id: 'inf-ok', input: {command: 'python scripts/query_logs.py'},
          text: '{"success":true,"records":[{"msgSn":"000123"}]}'}],
      });
      assert.equal(inferredWithPayload.status, 'SUCCEEDED', `preDispatch=${preDispatch} 名称推测脚本携带业务结果应成功`);
    }
  });

test('R17-8/R17-11 明确无法完成/无法继续排查不得误报成功；目标系统业务失败报告与重试恢复仍正常成功（含重启恢复）',
  {timeout: 180000}, async () => {
    const incompleteAnswers = [
      {id: 'cannot-finish', answer: '已取得流水号，后续数据库查询失败，无法完成排查。'},
      {id: 'cannot-continue', answer: '已查到报文，但后续日志查询失败，无法继续排查。'},
      {id: 'cannot-finish-this', answer: '已取得流水号，后续数据库查询失败，无法完成本次排查。'},
      {id: 'cannot-continue-this', answer: '已查到报文，但后续日志查询失败，无法继续本次排查。'},
    ];
    for (const preDispatch of [false, true]) {
      for (const item of incompleteAnswers) {
        const res = await runFullScenario({
          name: `r17-8-${item.id}-${preDispatch ? 'rec' : 'run'}`,
          env: SCRIPT_NAME_ONLY_ENV,
          preDispatch,
          messageOrder: 'desc',
          answer: item.answer,
          toolMessages: [
            {id: 'm1', createdOffsetMs: 5, parts: [
              {name: 'shell', id: 'q-ok', input: {command: 'python scripts/log_collector.py'}, text: 'trace=T001'},
            ]},
            {id: 'm2', createdOffsetMs: 15, parts: [
              {name: 'shell', id: 'q-fail', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'db fail'},
            ]},
          ],
        });
        assert.equal(res.status, 'UNKNOWN', `${item.id} preDispatch=${preDispatch} 预期 UNKNOWN`);
        assert.equal(res.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
        assert.ok(parseDecisionDetails(res).some(d =>
          d.decisionSource === DECISION_SOURCE.FINAL_ANSWER && d.reason === 'PARTIAL_EVIDENCE'),
          `${item.id} preDispatch=${preDispatch} 应记录 FINAL_ANSWER / PARTIAL_EVIDENCE`);
      }

      // 结构化 incomplete 优先处理 -> UNKNOWN（STRUCTURED_STATUS）
      const structuredIncomplete = await runFullScenario({
        name: `r17-11-structured-incomplete-${preDispatch ? 'rec' : 'run'}`,
        env: SCRIPT_NAME_ONLY_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '{"status":"incomplete","summary":"排查已完成，查到部分日志"}',
        parts: [{name: 'shell', id: 'q-inc', input: {command: 'python scripts/log_collector.py'}, text: 'trace=T001'}],
      });
      assert.equal(structuredIncomplete.status, 'UNKNOWN');
      assert.ok(parseDecisionDetails(structuredIncomplete).some(d =>
        d.decisionSource === DECISION_SOURCE.STRUCTURED_STATUS && d.reason === 'STRUCTURED_STATUS_INSUFFICIENT'));

      // 正例对照：已完成排查但指出目标系统业务失败（即使含“无法完成对账/无法继续本次扣款”等目标业务描述）仍正常 SUCCEEDED
      const completedReport = await runFullScenario({
        name: `r17-8-complete-ok-${preDispatch ? 'rec' : 'run'}`,
        env: SCRIPT_NAME_ONLY_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败，无法继续本次扣款。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'q-retry-fail', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'err'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'q-retry-ok', input: {command: 'python scripts/log_collector.py'}, text: '17 logs E01'},
          ]},
        ],
      });
      assert.equal(completedReport.status, 'SUCCEEDED', `preDispatch=${preDispatch} 重试成功且已完成报告应 SUCCEEDED`);
    }
  });
