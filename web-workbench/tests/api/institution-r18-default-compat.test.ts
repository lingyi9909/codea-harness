/**
 * R18 机构报文排查执行判定机制（零额外环境变量开箱即用）专项回归（R18-01 ～ R18-20）。
 *
 * 所有默认场景严格保证 env={}（不配置 HARNESS_INSTITUTION_QUERY_SCRIPTS / COMMANDS / MCP_TOOLS），
 * 使用真实 InstitutionIntegration + InstitutionTaskStore + SQLite 与真实 Python 子进程验证：
 * - R18-01 ～ R18-09：默认启动、自定义 JSON、普通中文文本、多行混合输出、不同字段名/值、
 *   不含 query/search/trace 的脚本名、前四次 Shell 失败第五次成功、无匹配数据、目标系统查询失败报告；
 * - R18-10 ～ R18-12：仅加载 Skill/读文件/列目录、查询全失败仅报告脚本成功、Agent 声明无法完成本次排查；
 * - R18-13 ～ R18-15：子 Agent 完成查询、服务重启恢复、原生执行失败/权限阻断；
 * - R18-16 ～ R18-20：无效重试不得清除脚本失败、Python 准备类命令拦截、不同目录同名脚本隔离、
 *   诊断与终态统一（无采纳/不采纳矛盾）、OMITTED 占位记录排除与真实调用校验。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync, type SpawnSyncReturns} from 'node:child_process';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {realTempDir} from '../support/temp-dir.ts';
import {
  DECISION_SOURCE,
  INSTITUTION_ERROR_CODE,
  workbenchBuildInfo,
} from '../../apps/server/src/institution/constants.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
} from '../../apps/server/src/institution/query-evidence.ts';
import {
  assertSevenDiagnosticFields,
  runFullScenario,
  type FullScenarioResult,
} from '../support/institution-evidence-fixture.ts';

const PYTHON_BIN = ['python3', 'python'].find(bin =>
  spawnSync(bin, ['--version'], {stdio: 'ignore'}).status === 0);

/** 显式清空全部查询脚本相关环境变量，保证真实零配置开箱即用验证。 */
const ZERO_CONFIG_ENV: Record<string, string> = {
  HARNESS_INSTITUTION_QUERY_SCRIPTS: '',
  HARNESS_INSTITUTION_QUERY_COMMANDS: '',
  HARNESS_INSTITUTION_QUERY_MCP_TOOLS: '',
  HARNESS_INSTITUTION_REQUIRED_SCRIPTS: '',
};

function parseDecisions(result: FullScenarioResult): Array<{
  decisionSource?: string;
  reason?: string;
  errorCode?: string;
}> {
  const list: Array<{decisionSource?: string; reason?: string; errorCode?: string}> = [];
  for (const raw of result.rawEventDetails) {
    if (!raw.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(raw) as {decisionSource?: string; reason?: string; errorCode?: string};
      if (parsed.decisionSource) list.push(parsed);
    } catch {
      // 忽略非 JSON 事件详情。
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// 1. R18-01 ～ R18-09：默认零配置正例矩阵（含正常执行 + 重启恢复）
// ---------------------------------------------------------------------------

test('R18-01～R18-09 默认零配置正例矩阵：无需环境变量、不限制脚本名与输出格式',
  {timeout: 180000}, async () => {
    const cases: Array<{
      id: string;
      command: string;
      output: string;
      answer: string;
      expectSource: 'INFERRED_SCRIPT' | 'SCRIPT_EXECUTION';
    }> = [
      {
        id: 'r18-01-default-normal',
        command: 'python scripts/query_logs.py --msgSn 000123 --token secret-r18-01',
        output: '{"total_logs":12,"gateway":"gw-01"}',
        answer: '已完成排查，共定位 12 条相关日志，原因为网关连接超时。',
        expectSource: 'INFERRED_SCRIPT',
      },
      {
        id: 'r18-02-custom-json',
        command: 'python scripts/query_packets.py --id 000123',
        output: '{"input_type":"traceId","custom_flag":"hit","node":"node-a"}',
        answer: '已完成排查，节点 node-a 命中报文记录。',
        expectSource: 'INFERRED_SCRIPT',
      },
      {
        id: 'r18-03-chinese-text',
        command: 'python scripts/query_gateway.py --sn 000123',
        output: '查询日期：2026-12-20，定位到网关流水 000123，状态为超时',
        answer: '已完成排查，网关流水 000123 状态为超时。',
        expectSource: 'INFERRED_SCRIPT',
      },
      {
        id: 'r18-04-multiline-mixed',
        command: 'python scripts/trace_flow.py',
        output: '步骤1：解析输入完成\n{"input_type":"msgSn"}\n共命中节点 2 个\n耗时 1850ms，返回码 E05',
        answer: '已完成排查，共命中 2 个节点，返回码 E05，耗时 1850ms。',
        expectSource: 'INFERRED_SCRIPT',
      },
      {
        id: 'r18-05-varying-fields',
        command: 'python scripts/query_msg.py',
        output: '{"logCount":"17","summary_text":"3 warnings","ext":{"biz":"ok"}}',
        answer: '已完成排查，查到 17 条日志含 3 条告警。',
        expectSource: 'INFERRED_SCRIPT',
      },
      {
        id: 'r18-06-no-keyword-script-name',
        command: 'python scripts/log_collector.py --sn 000123 --pwd secret-pwd-r18',
        output: '{"total_logs":9,"channel":"cips"}',
        answer: '已完成排查，渠道 cips 查到 9 条日志记录。',
        expectSource: 'SCRIPT_EXECUTION',
      },
      {
        id: 'r18-08-no-match-data',
        command: 'python scripts/packet_collector.py --sn 000999',
        output: '{"total_logs":0,"checked":true}',
        answer: '已完成排查，未查询到匹配报文。',
        expectSource: 'SCRIPT_EXECUTION',
      },
      {
        id: 'r18-09-downstream-failure-report',
        command: 'python scripts/gateway_check.py --sn 000123',
        output: '网关返回码: E01\n下游系统查询失败，连接池耗尽',
        answer: '排查已完成，共查到 17 条日志，报文返回错误码 E01，原因为下游系统查询失败。',
        expectSource: 'SCRIPT_EXECUTION',
      },
    ];

    for (const item of cases) {
      const res = await runFullScenario({
        name: item.id,
        env: ZERO_CONFIG_ENV,
        messageOrder: 'desc',
        answer: item.answer,
        parts: [{
          name: 'shell',
          id: `call-${item.id}`,
          input: {command: item.command},
          text: item.output,
        }],
      });
      assert.equal(res.status, 'SUCCEEDED', `${item.id} 零配置应 SUCCEEDED`);
      assert.equal(res.resultText, item.answer);
      assert.equal(res.promptCount, 1);
      assertSevenDiagnosticFields(res.diag);
      const record = res.diag?.callRecords?.[0];
      assert.equal(record?.status, 'SUCCEEDED', item.id);
      assert.equal(record?.recognitionSource, item.expectSource, item.id);
      assert.equal(record?.adopted, true, item.id);
      // R18-19：默认零配置业务脚本采纳时不得同时展示未采纳判定码，也不得在成功任务中把 QUERY_EVIDENCE_MISSING 记为失败原因。
      assert.equal(record?.verdict, 'BUSINESS_EXECUTION_ACCEPTED', item.id);
      assert.equal(res.diag?.rejectionReason, 'NONE', item.id);
      assert.ok(parseDecisions(res).some(d =>
        d.decisionSource === DECISION_SOURCE.TOOL_EXECUTION &&
        d.reason === 'BUSINESS_EXECUTION_COMPLETED'), `${item.id} 应记录任务最终判定原因`);
      for (const raw of res.rawEventDetails) {
        assert.ok(!raw.includes('secret-r18-01') && !raw.includes('secret-pwd-r18'), '不得落库敏感参数');
        assert.ok(!raw.includes('log_collector.py') && !raw.includes('packet_collector.py'), '不得落库脚本路径');
        assert.ok(!raw.includes('连接池耗尽') && !raw.includes('custom_flag'), '不得落库脚本原始输出');
      }
    }

    // R18-07：前四次 Shell 失败，第五次实际查询成功并完成排查 -> SUCCEEDED（覆盖同脚本重试与前置非脚本失败）
    const retrySameScript = await runFullScenario({
      name: 'r18-07-four-fails-then-ok',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，第五次调用成功并查到 6 条异常日志。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'f1', input: {command: 'where python3'}, exitCode: 1, text: 'not found'},
          {name: 'shell', id: 'f2', input: {command: 'python scripts/log_collector.py --bad'}, exitCode: 2, text: 'arg err'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'f3', input: {command: 'python scripts/log_collector.py --sn 1'}, exitCode: 1, text: 'timeout'},
          {name: 'shell', id: 'f4', input: {command: 'python scripts/log_collector.py --sn 1'},
            text: '{"success":false,"error":"temporary busy"}'},
        ]},
        {id: 'm3', createdOffsetMs: 25, parts: [
          {name: 'shell', id: 'ok5', input: {command: 'python scripts/log_collector.py --sn 1'},
            text: '{"total_logs":6,"status_note":"ok"}'},
        ]},
      ],
    });
    assert.equal(retrySameScript.status, 'SUCCEEDED', 'R18-07 前四次失败第五次重试成功应 SUCCEEDED');
    assert.equal(retrySameScript.promptCount, 1);
  });

// ---------------------------------------------------------------------------
// 2. R18-10 ～ R18-12：零配置核心异常保护（严禁放宽全部 Shell）
// ---------------------------------------------------------------------------

test('R18-10～R18-12 零配置异常保护：仅准备动作、查询全失败仅报告脚本成功、声明无法完成排查均不得成功',
  {timeout: 180000}, async () => {
    // R18-10：仅加载 Skill、读取文件、查看目录、脚本 --help -> 不得成功
    const prepOnly = await runFullScenario({
      name: 'r18-10-prep-and-dir-only',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，查到 3 条异常报文。',
      parts: [
        {name: 'skill', id: 'p1', input: {name: 'institution-log-query'}, text: 'loaded'},
        {name: 'read', id: 'p2', input: {filePath: 'SKILL.md'}, text: 'guide'},
        {name: 'shell', id: 'p3', input: {command: 'ls -la scripts'}, text: 'log_collector.py\ngenerate_report.py'},
        {name: 'shell', id: 'p4', input: {command: 'python scripts/log_collector.py --help'}, text: 'usage: ...'},
      ],
    });
    assert.equal(prepOnly.status, 'UNKNOWN');
    assert.equal(prepOnly.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
    // R18-20：排除因长度压缩插入的 OMITTED 占位记录，并确保至少存在一条真实调用记录。
    const realPrepCalls = (prepOnly.diag?.callRecords ?? []).filter(item => item.status !== 'OMITTED');
    assert.ok(realPrepCalls.length >= 1, 'R18-10 诊断明细应至少包含一条真实调用记录');
    assert.ok(realPrepCalls.every(item => item.adopted === false), 'R18-10 所有真实准备类调用均不得被采纳');

    // R18-11：查询全部失败，仅报告生成脚本成功（即使脚本名不含 query/search/trace）-> 不得成功
    for (const preDispatch of [false, true]) {
      const onlyReportOk = await runFullScenario({
        name: `r18-11-query-fail-report-only-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，报告已生成。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'q-fail-1', input: {command: 'python scripts/log_collector.py'}, exitCode: 1, text: 'db down'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'rep-ok-1', input: {command: 'python scripts/build_report.py'},
              text: '报告已保存至 output/report.md'},
          ]},
        ],
      });
      assert.equal(onlyReportOk.status, 'UNKNOWN', `R18-11 preDispatch=${preDispatch} 查询失败仅报告成功不得 SUCCEEDED`);
      assert.equal(onlyReportOk.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
      assert.ok(parseDecisions(onlyReportOk).some(d =>
        d.decisionSource === DECISION_SOURCE.TOOL_EXECUTION && d.reason === 'TOOL_EXECUTION_FAILED'));
    }

    // R18-12：Agent 明确表示无法完成本次排查 -> 不得成功
    const cannotFinish = await runFullScenario({
      name: 'r18-12-agent-cannot-finish',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已执行脚本，但下游日志缺失，无法完成本次排查。',
      parts: [{
        name: 'shell', id: 's-ok',
        input: {command: 'python scripts/log_collector.py'},
        text: '{"total_logs":2}',
      }],
    });
    assert.equal(cannotFinish.status, 'UNKNOWN');
    assert.equal(cannotFinish.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
    assert.ok(parseDecisions(cannotFinish).some(d =>
      d.decisionSource === DECISION_SOURCE.FINAL_ANSWER && d.reason === 'PARTIAL_EVIDENCE'));
  });

// ---------------------------------------------------------------------------
// 3. R18-13 ～ R18-15 + 真实 Python 子进程 + 诊断识别来源与版本信息
// ---------------------------------------------------------------------------

test('R18-13～R18-15 子 Agent、重启恢复、原生异常与真实 Python 子进程验证（零配置）',
  {timeout: 180000}, async t => {
    // R18-13：子 Agent 零配置完成业务查询 -> SUCCEEDED
    const sub = await runFullScenario({
      name: 'r18-13-subagent',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，子 Agent 查到目标报文返回 E02。',
      parts: [{name: 'task', id: 'wrap', input: {description: 'inspect'}, text: 'delegated'}],
      children: [{
        id: 'r18-child',
        parentID: 'p2-root-r18-13-subagent',
        directory: '$SCENE_DIR',
        toolParts: [{
          name: 'shell', id: 'sub-py',
          input: {command: 'python scripts/log_collector.py --sn 000123'},
          text: '网关查询完成\n返回码：E02',
        }],
      }],
    });
    assert.equal(sub.status, 'SUCCEEDED');
    assert.equal(sub.diag?.callRecords?.some(item =>
      item.recognitionSource === 'SCRIPT_EXECUTION' && item.adopted === true), true);

    // R18-14：服务重启后恢复已正常完成的任务 -> SUCCEEDED（且不重投 Prompt）
    const recovered = await runFullScenario({
      name: 'r18-14-restart-recovery',
      env: ZERO_CONFIG_ENV,
      preDispatch: true,
      messageOrder: 'desc',
      answer: '已完成排查，重启恢复读取到原会话完整结论。',
      parts: [{
        name: 'shell', id: 'rec-py',
        input: {command: 'python scripts/packet_collector.py --sn 000123'},
        text: '{"matched_entries":4,"gateway":"gw-02"}',
      }],
    });
    assert.equal(recovered.status, 'SUCCEEDED');
    assert.equal(recovered.promptCount, 0, '重启恢复绝不得重投 Prompt');

    // R18-15：原生执行失败与权限阻断 -> 正确返回对应 FAILED 错误码
    for (const item of [
      {id: 'native-fail', eventType: 'session.execution.failed', code: INSTITUTION_ERROR_CODE.NATIVE_EXECUTION_FAILED},
      {id: 'perm-block', eventType: 'permission.asked', code: INSTITUTION_ERROR_CODE.PERMISSION_REQUIRED},
    ]) {
      const res = await runFullScenario({
        name: `r18-15-${item.id}`,
        env: ZERO_CONFIG_ENV,
        answer: '已完成排查。',
        parts: [{name: 'shell', id: `q-${item.id}`, input: {command: 'python scripts/log_collector.py'}, text: 'ok'}],
        nativeEvents: [{
          id: `evt-r18-${item.id}`,
          type: item.eventType,
          data: {sessionID: `p2-root-r18-15-${item.id}`},
        }],
      });
      assert.equal(res.status, 'FAILED', item.id);
      assert.equal(res.errorCode, item.code, item.id);
    }

    // R18-5：识别来源枚举区分（显式配置 / 名称推测 / 命令前缀 / DBHub / 默认脚本执行 / 非查询工具）+ 版本信息
    assert.equal(classifyToolObservation({
      name: 'shell', status: 'completed', input: {command: 'python scripts/log_collector.py'},
      outputText: '{"x":1}', source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: {HARNESS_INSTITUTION_QUERY_SCRIPTS: 'log_collector.py'}})).recognitionSource,
    'CONFIGURED_SCRIPT');
    assert.equal(classifyToolObservation({
      name: 'shell', status: 'completed', input: {command: 'python scripts/query_logs.py'},
      outputText: '{"x":1}', source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: ZERO_CONFIG_ENV})).recognitionSource, 'INFERRED_SCRIPT');
    assert.equal(classifyToolObservation({
      name: 'shell', status: 'completed', input: {command: 'query-cli --id 1'},
      outputText: '{"records":[]}', source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: {HARNESS_INSTITUTION_QUERY_COMMANDS: 'query-cli'}})).recognitionSource,
    'COMMAND_PREFIX');
    assert.equal(classifyToolObservation({
      name: 'dbhub_execute_sql', status: 'completed', input: {sql: 'select 1'}, source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: ZERO_CONFIG_ENV})).recognitionSource, 'DBHUB_SQL');
    assert.equal(classifyToolObservation({
      name: 'read', status: 'completed', input: {filePath: 'a.md'}, source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: ZERO_CONFIG_ENV})).recognitionSource, 'NONE');
    const buildInfo = workbenchBuildInfo();
    assert.ok(buildInfo.version.length > 0);

    // 真实 Python 子进程零配置验证（显式 SpawnSyncReturns<string> + PYTHONIOENCODING=utf-8）
    if (!PYTHON_BIN) {
      t.skip('本机缺少 Python 解释器');
      return;
    }
    const dir = await realTempDir('inst-r18-py-');
    try {
      await writeFile(join(dir, 'biz_collector.py'),
        'import sys\n' +
        'mode = sys.argv[1]\n' +
        'if mode == "json": print(\'{"input_type":"traceId","total_logs":12}\')\n' +
        'elif mode == "cn": print("查询日期: 2026-12-20\\n结果: 下游系统查询失败(E01)")\n' +
        'elif mode == "fail": print("db error"); sys.exit(1)\n',
        'utf8');
      const pyEnv = {...process.env, PYTHONIOENCODING: 'utf-8'};
      for (const mode of ['json', 'cn'] as const) {
        const proc: SpawnSyncReturns<string> = spawnSync(
          PYTHON_BIN, [join(dir, 'biz_collector.py'), mode], {encoding: 'utf8', env: pyEnv});
        assert.equal(proc.status, 0,
          `mode=${mode} status=${String(proc.status)} error=${String(proc.error ?? '')} stderr=${proc.stderr ?? ''}`);
        const res = await runFullScenario({
          name: `r18-py-${mode}`,
          env: ZERO_CONFIG_ENV,
          answer: '排查已完成，共查到 12 条日志，原因为下游系统查询失败。',
          parts: [{
            name: 'shell', id: `py-${mode}`,
            input: {command: `${PYTHON_BIN} biz_collector.py ${mode}`},
            text: (proc.stdout ?? '').replace(/\r\n/g, '\n'),
          }],
        });
        assert.equal(res.status, 'SUCCEEDED', mode);
      }
      const failProc: SpawnSyncReturns<string> = spawnSync(
        PYTHON_BIN, [join(dir, 'biz_collector.py'), 'fail'], {encoding: 'utf8', env: pyEnv});
      assert.equal(failProc.status, 1);
      const failRes = await runFullScenario({
        name: 'r18-py-fail',
        env: ZERO_CONFIG_ENV,
        answer: '已完成排查。',
        parts: [{
          name: 'shell', id: 'py-fail',
          input: {command: `${PYTHON_BIN} biz_collector.py fail`},
          text: (failProc.stdout ?? '').replace(/\r\n/g, '\n'),
          exitCode: 1,
        }],
      });
      assert.equal(failRes.status, 'UNKNOWN');
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });

// ---------------------------------------------------------------------------
// 4. R18-16 ～ R18-19 独立审核反例专项回归（正常执行 + 重启恢复 + 子 Agent）
// ---------------------------------------------------------------------------

test('R18-16 无效重试不得清除历史脚本失败；同脚本真实重试成功才允许恢复（含重启恢复与子 Agent）',
  {timeout: 180000}, async () => {
    const invalidRetries: Array<{id: string; text: string}> = [
      {id: 'empty', text: ''},
      {id: 'not-executed', text: '{"queryExecuted":false}'},
      {id: 'progress-only', text: '{"status":"running"}'},
      {id: 'truncated', text: 'line 1\n[output truncated]'},
    ];

    for (const item of invalidRetries) {
      for (const preDispatch of [false, true]) {
        const res = await runFullScenario({
          name: `r18-16-${item.id}-${preDispatch ? 'rec' : 'run'}`,
          env: ZERO_CONFIG_ENV,
          preDispatch,
          messageOrder: 'desc',
          answer: '已完成排查，报告已生成。',
          toolMessages: [
            {id: 'm1', createdOffsetMs: 5, parts: [
              {name: 'shell', id: 'q-fail', input: {command: 'python scripts/query_logs.py'}, exitCode: 1, text: 'db err'},
            ]},
            {id: 'm2', createdOffsetMs: 15, parts: [
              {name: 'shell', id: 'q-retry-bad', input: {command: 'python scripts/query_logs.py'}, text: item.text},
            ]},
            {id: 'm3', createdOffsetMs: 25, parts: [
              {name: 'shell', id: 'rep-ok', input: {command: 'python scripts/build_report.py'}, text: '报告已生成'},
            ]},
          ],
        });
        assert.equal(res.status, 'UNKNOWN',
          `R18-16 ${item.id} preDispatch=${preDispatch} 无效重试不得清除失败并误判成功`);
        assert.equal(res.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
      }
    }

    // 明确未执行的查询（单次调用返回 queryExecuted:false）也不得由后续报告脚本替代
    const unexecutedThenReport = await runFullScenario({
      name: 'r18-16-unexecuted-then-report',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，报告已生成。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'q-noop', input: {command: 'python scripts/query_logs.py'}, text: '{"queryExecuted":false}'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'rep-ok', input: {command: 'python scripts/build_report.py'}, text: '报告已生成'},
        ]},
      ],
    });
    assert.equal(unexecutedThenReport.status, 'UNKNOWN', '明确未执行查询不得被报告脚本替代');

    // 子 Agent 路径：查询失败 -> 无效重试 -> 报告脚本成功 -> 仍必须 UNKNOWN
    const subInvalidRetry = await runFullScenario({
      name: 'r18-16-subagent-invalid-retry',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，报告已生成。',
      parts: [{name: 'task', id: 'wrap', input: {description: 'inspect'}, text: 'delegated'}],
      children: [{
        id: 'r18-16-child',
        parentID: 'p2-root-r18-16-subagent-invalid-retry',
        directory: '$SCENE_DIR',
        toolParts: [
          {name: 'shell', id: 'sub-fail', input: {command: 'python scripts/query_logs.py'}, exitCode: 1, text: 'err'},
          {name: 'shell', id: 'sub-bad', input: {command: 'python scripts/query_logs.py'}, text: '{"queryExecuted":false}'},
          {name: 'shell', id: 'sub-rep', input: {command: 'python scripts/build_report.py'}, text: '报告已生成'},
        ],
      }],
    });
    assert.equal(subInvalidRetry.status, 'UNKNOWN', '子 Agent 无效重试不得清除历史失败');

    // 正例对照：首次失败 -> 第二次无效进度 -> 第三次真实重试返回业务结果 -> 报告脚本成功 -> SUCCEEDED
    for (const preDispatch of [false, true]) {
      const realRecovery = await runFullScenario({
        name: `r18-16-real-retry-ok-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，查到 5 条异常日志并生成报告。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'q-fail', input: {command: 'python scripts/query_logs.py'}, exitCode: 1, text: 'timeout'},
            {name: 'shell', id: 'q-prog', input: {command: 'python scripts/query_logs.py'}, text: '{"status":"running"}'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'q-ok', input: {command: 'python scripts/query_logs.py'}, text: '{"total_logs":5,"node":"gw-1"}'},
            {name: 'shell', id: 'rep-ok', input: {command: 'python scripts/build_report.py'}, text: '报告已生成'},
          ]},
        ],
      });
      assert.equal(realRecovery.status, 'SUCCEEDED', `preDispatch=${preDispatch} 真实重试成功应正常恢复`);
    }
  });

test('R18-17 Python 版本/环境/依赖检查等准备操作不得认定为业务执行（含重启恢复）',
  {timeout: 180000}, async () => {
    const prepCommands: Array<{id: string; command: string; output: string}> = [
      {id: 'pip-version', command: 'python -m pip --version', output: 'pip 24.0 from /usr/lib/python3/pip (python 3.11)'},
      {id: 'py-version', command: 'python --version', output: 'Python 3.11.8'},
      {id: 'py-cap-v', command: 'python -V', output: 'Python 3.11.8'},
      {id: 'venv-check', command: 'python -m venv .venv', output: 'created virtual environment'},
      {id: 'site-check', command: 'python -m site', output: 'sys.path = ["/workspace"]'},
      {id: 'script-version', command: 'python scripts/log_collector.py --version', output: 'log_collector 1.2.0'},
    ];

    for (const item of prepCommands) {
      for (const preDispatch of [false, true]) {
        const res = await runFullScenario({
          name: `r18-17-${item.id}-${preDispatch ? 'rec' : 'run'}`,
          env: ZERO_CONFIG_ENV,
          preDispatch,
          messageOrder: 'desc',
          answer: '已完成排查，共查到 3 条网关异常记录。',
          parts: [{
            name: 'shell',
            id: `prep-${item.id}`,
            input: {command: item.command},
            text: item.output,
          }],
        });
        assert.equal(res.status, 'UNKNOWN', `R18-17 ${item.id} preDispatch=${preDispatch} 准备操作不得 SUCCEEDED`);
        assert.equal(res.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
        const realCalls = (res.diag?.callRecords ?? []).filter(row => row.status !== 'OMITTED');
        assert.ok(realCalls.length >= 1, `${item.id} 应保留至少一条真实调用诊断`);
        assert.ok(realCalls.every(row => row.adopted === false && row.recognitionSource === 'NONE'),
          `${item.id} 准备操作应标记为未采纳且识别来源为 NONE`);
      }
    }
  });

test('R18-18 不同目录同名脚本不得互相清除失败状态；等价路径兼容且脚本路径绝不落库',
  {timeout: 180000}, async () => {
    // 1. 直接路径：collector/run.py 失败，report/run.py 成功 -> 必须 UNKNOWN，且路径不得写入诊断
    for (const preDispatch of [false, true]) {
      const diffDir = await runFullScenario({
        name: `r18-18-diff-dir-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，报告已生成。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'c-fail', input: {command: 'python collector/run.py --sn 000123'}, exitCode: 1, text: 'db down'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'r-ok', input: {command: 'python report/run.py'}, text: '报告已生成'},
          ]},
        ],
      });
      assert.equal(diffDir.status, 'UNKNOWN', `R18-18 preDispatch=${preDispatch} 不同目录同名脚本不得互相清除失败`);
      for (const raw of diffDir.rawEventDetails) {
        assert.ok(!raw.includes('collector/run.py') && !raw.includes('report/run.py'),
          '脚本路径仅用于内存判定，绝不得落库');
      }
    }

    // 2. 通过 cd 切换不同目录执行同名脚本 -> 仍按规范化目录区分，不得互相清除失败
    const cdDiffDir = await runFullScenario({
      name: 'r18-18-cd-diff-dir',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，报告已生成。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'cd-c-fail', input: {command: 'cd collector && python run.py'}, exitCode: 1, text: 'db down'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'cd-r-ok', input: {command: 'cd report && python run.py'}, text: '报告已生成'},
        ]},
      ],
    });
    assert.equal(cdDiffDir.status, 'UNKNOWN', '不同 cd 目录下的同名脚本不得互相清除失败');

    // 3. 正例对照：Windows 分隔符、大小写与 ./ 等价路径属于同一脚本，真实重试成功应正常恢复
    const sameScriptEquiv = await runFullScenario({
      name: 'r18-18-win-path-equiv',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，共定位 4 条异常报文。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'w-fail', input: {command: 'python .\\Collector\\Run.py'}, exitCode: 1, text: 'timeout'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'w-ok', input: {command: 'python collector/run.py'}, text: '{"total_logs":4}'},
        ]},
      ],
    });
    assert.equal(sameScriptEquiv.status, 'SUCCEEDED', 'Windows 分隔符与大小写等价路径应识别为同一脚本并允许恢复');
  });

// ---------------------------------------------------------------------------
// 5. R18-21 ～ R18-22 独立审核第二轮反例专项回归（含真实 Python 子进程、子 Agent、重启恢复）
// ---------------------------------------------------------------------------

test('R18-21 统一 OpenCode input.workdir、Windows cd /d 与绝对/相对路径识别（含重启恢复与子 Agent）',
  {timeout: 180000}, async t => {
    // 1. OpenCode 原生 input.workdir：同命令不同 workdir 必须隔离，且路径不得落库
    for (const preDispatch of [false, true]) {
      const diffWorkdir = await runFullScenario({
        name: `r18-21-workdir-diff-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，报告已生成。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'wd-fail', input: {command: 'python run.py', workdir: 'D:\\collector'},
              exitCode: 1, text: 'db err'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'wd-ok', input: {command: 'python run.py', workdir: 'D:\\report'},
              text: '报告已生成'},
          ]},
        ],
      });
      assert.equal(diffWorkdir.status, 'UNKNOWN',
        `R18-21 preDispatch=${preDispatch} 不同 workdir 下同名脚本不得互相清除失败`);
      for (const raw of diffWorkdir.rawEventDetails) {
        assert.ok(!raw.toLowerCase().includes('collector') && !raw.toLowerCase().includes('report'),
          'workdir 规范化路径绝不得写入诊断日志');
      }

      // 2. 同一实际脚本：先 workdir+相对路径失败，再绝对路径成功 -> 应识别为同一脚本并允许恢复
      const workdirThenAbs = await runFullScenario({
        name: `r18-21-workdir-to-abs-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，定位到 6 条异常报文。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'wd-rel-fail', input: {command: 'python run.py', workdir: 'D:\\collector'},
              exitCode: 1, text: 'timeout'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'abs-ok', input: {command: 'python D:\\collector\\run.py'},
              text: '{"total_logs":6}'},
          ]},
        ],
      });
      assert.equal(workdirThenAbs.status, 'SUCCEEDED',
        `R18-21 preDispatch=${preDispatch} 同脚本 workdir+相对路径失败后改用绝对路径重试成功应恢复`);
    }

    // 3. Windows `cd /d`：正确解析盘符目录切换（不再错解为 /d/run.py）
    const cdSlashD = await runFullScenario({
      name: 'r18-21-cd-slash-d-diff',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，报告已生成。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'cdd-fail', input: {command: 'cd /d D:\\collector && python run.py'},
            exitCode: 1, text: 'db down'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'cdd-ok', input: {command: 'cd /d D:\\report && python run.py'},
            text: '报告已生成'},
        ]},
      ],
    });
    assert.equal(cdSlashD.status, 'UNKNOWN', 'Windows cd /d 不同目录同名脚本不得互相清除失败');

    const cdSlashDToWorkdir = await runFullScenario({
      name: 'r18-21-cd-slash-d-to-workdir',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，查到 3 条异常报文。',
      toolMessages: [
        {id: 'm1', createdOffsetMs: 5, parts: [
          {name: 'shell', id: 'cdd-fail-2', input: {command: 'cd /d D:\\collector && python run.py'},
            exitCode: 1, text: 'timeout'},
        ]},
        {id: 'm2', createdOffsetMs: 15, parts: [
          {name: 'shell', id: 'wd-retry-ok', input: {command: 'python run.py', workdir: 'D:\\collector'},
            text: '{"total_logs":3}'},
        ]},
      ],
    });
    assert.equal(cdSlashDToWorkdir.status, 'SUCCEEDED', 'cd /d 与 input.workdir 指向同一目录的同脚本应允许重试恢复');

    // 4. 子 Agent 路径：input.workdir 同样隔离不同目录同名脚本
    const subDiffWorkdir = await runFullScenario({
      name: 'r18-21-subagent-workdir-diff',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，报告已生成。',
      parts: [{name: 'task', id: 'wrap', input: {description: 'inspect'}, text: 'delegated'}],
      children: [{
        id: 'r18-21-child',
        parentID: 'p2-root-r18-21-subagent-workdir-diff',
        directory: '$SCENE_DIR',
        toolParts: [
          {name: 'shell', id: 'sub-wd-fail', input: {command: 'python run.py', workdir: 'D:\\collector'},
            exitCode: 1, text: 'err'},
          {name: 'shell', id: 'sub-wd-ok', input: {command: 'python run.py', workdir: 'D:\\report'},
            text: '报告已生成'},
        ],
      }],
    });
    assert.equal(subDiffWorkdir.status, 'UNKNOWN', '子 Agent 不同 workdir 同名脚本不得互相清除失败');

    // 5. 真实 Python 子进程验证（两目录同名 run.py 隔离 + workdir 失败后绝对路径重试成功）
    if (!PYTHON_BIN) {
      t.skip('本机缺少 Python 解释器');
      return;
    }
    const baseDir = await realTempDir('inst-r18-21-py-');
    const collectorDir = join(baseDir, 'collector');
    const reportDir = join(baseDir, 'report');
    try {
      await mkdir(collectorDir, {recursive: true});
      await mkdir(reportDir, {recursive: true});
      await writeFile(join(collectorDir, 'run.py'),
        'import sys\n' +
        'if len(sys.argv) > 1 and sys.argv[1] == "ok": print(\'{"total_logs":8}\')\n' +
        'else: print("collector db error"); sys.exit(1)\n',
        'utf8');
      await writeFile(join(reportDir, 'run.py'), 'print("report saved ok")\n', 'utf8');
      const pyEnv = {...process.env, PYTHONIOENCODING: 'utf-8'};
      const failProc: SpawnSyncReturns<string> = spawnSync(
        PYTHON_BIN, ['run.py'], {cwd: collectorDir, encoding: 'utf8', env: pyEnv});
      const repProc: SpawnSyncReturns<string> = spawnSync(
        PYTHON_BIN, ['run.py'], {cwd: reportDir, encoding: 'utf8', env: pyEnv});
      const retryProc: SpawnSyncReturns<string> = spawnSync(
        PYTHON_BIN, [join(collectorDir, 'run.py'), 'ok'], {cwd: baseDir, encoding: 'utf8', env: pyEnv});
      assert.equal(failProc.status, 1);
      assert.equal(repProc.status, 0);
      assert.equal(retryProc.status, 0);

      const isolated = await runFullScenario({
        name: 'r18-21-real-py-diff-workdir',
        env: ZERO_CONFIG_ENV,
        messageOrder: 'desc',
        answer: '已完成排查，报告已生成。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [{
            name: 'shell', id: 'py-c-fail',
            input: {command: `${PYTHON_BIN} run.py`, workdir: collectorDir},
            text: (failProc.stdout ?? '').replace(/\r\n/g, '\n'), exitCode: 1,
          }]},
          {id: 'm2', createdOffsetMs: 15, parts: [{
            name: 'shell', id: 'py-r-ok',
            input: {command: `${PYTHON_BIN} run.py`, workdir: reportDir},
            text: (repProc.stdout ?? '').replace(/\r\n/g, '\n'),
          }]},
        ],
      });
      assert.equal(isolated.status, 'UNKNOWN', '真实 Python 不同 workdir 同名 run.py 不得互相清除失败');

      const recoveredAbs = await runFullScenario({
        name: 'r18-21-real-py-workdir-to-abs',
        env: ZERO_CONFIG_ENV,
        messageOrder: 'desc',
        answer: '已完成排查，查到 8 条日志。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [{
            name: 'shell', id: 'py-c-fail2',
            input: {command: `${PYTHON_BIN} run.py`, workdir: collectorDir},
            text: (failProc.stdout ?? '').replace(/\r\n/g, '\n'), exitCode: 1,
          }]},
          {id: 'm2', createdOffsetMs: 15, parts: [{
            name: 'shell', id: 'py-c-abs-ok',
            input: {command: `${PYTHON_BIN} "${join(collectorDir, 'run.py')}" ok`, workdir: baseDir},
            text: (retryProc.stdout ?? '').replace(/\r\n/g, '\n'),
          }]},
        ],
      });
      assert.equal(recoveredAbs.status, 'SUCCEEDED', '真实 Python 同脚本 workdir+相对路径失败后改用绝对路径成功应恢复');
    } finally {
      await rm(baseDir, {recursive: true, force: true});
    }
  });

test('R18-22 三态区分：查询成功+无输出辅助脚本正常 SUCCEEDED；仅有无输出辅助脚本不得成功（含重启恢复与子 Agent）',
  {timeout: 180000}, async () => {
    // 1. 独立复现主场景：query_logs.py 返回 {"total_logs":12} + save_report.py 正常退出无 stdout -> SUCCEEDED
    for (const preDispatch of [false, true]) {
      const queryThenSilentHelper = await runFullScenario({
        name: `r18-22-query-plus-silent-helper-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，共查到 12 条异常日志，报告已写入本地文件。',
        toolMessages: [
          {id: 'm1', createdOffsetMs: 5, parts: [
            {name: 'shell', id: 'q-ok', input: {command: 'python scripts/query_logs.py'}, text: '{"total_logs":12}'},
          ]},
          {id: 'm2', createdOffsetMs: 15, parts: [
            {name: 'shell', id: 'save-silent', input: {command: 'python scripts/save_report.py'}, text: ''},
          ]},
        ],
      });
      assert.equal(queryThenSilentHelper.status, 'SUCCEEDED',
        `R18-22 preDispatch=${preDispatch} 查询成功 + 无输出辅助脚本必须 SUCCEEDED`);
      assert.equal(queryThenSilentHelper.diag?.rejectionReason, 'NONE');
    }

    // 2. 子 Agent 路径：查询成功 + 辅助脚本仅打印过程日志或无 stdout -> SUCCEEDED
    const subSilentHelper = await runFullScenario({
      name: 'r18-22-subagent-silent-helper',
      env: ZERO_CONFIG_ENV,
      messageOrder: 'desc',
      answer: '已完成排查，共查到 12 条异常日志并写入报告。',
      parts: [{name: 'task', id: 'wrap', input: {description: 'inspect'}, text: 'delegated'}],
      children: [{
        id: 'r18-22-child',
        parentID: 'p2-root-r18-22-subagent-silent-helper',
        directory: '$SCENE_DIR',
        toolParts: [
          {name: 'shell', id: 'sub-q-ok', input: {command: 'python scripts/query_logs.py'}, text: '{"total_logs":12}'},
          {name: 'shell', id: 'sub-save-silent', input: {command: 'python scripts/save_report.py'}, text: ''},
          {name: 'shell', id: 'sub-log-info', input: {command: 'python scripts/notify_helper.py'}, text: 'INFO connecting...'},
        ],
      }],
    });
    assert.equal(subSilentHelper.status, 'SUCCEEDED', '子 Agent 查询成功 + 正常无输出/进度日志辅助脚本应 SUCCEEDED');

    // 3. 反例：仅有无输出辅助脚本且没有有效业务执行 -> 不得成功（UNKNOWN）
    for (const preDispatch of [false, true]) {
      const onlySilent = await runFullScenario({
        name: `r18-22-only-silent-helper-${preDispatch ? 'rec' : 'run'}`,
        env: ZERO_CONFIG_ENV,
        preDispatch,
        messageOrder: 'desc',
        answer: '已完成排查，报告已保存。',
        parts: [{
          name: 'shell', id: 'only-silent',
          input: {command: 'python scripts/save_report.py'},
          text: '',
        }],
      });
      assert.equal(onlySilent.status, 'UNKNOWN',
        `R18-22 preDispatch=${preDispatch} 仅有无输出辅助脚本且无有效业务执行不得成功`);
      assert.equal(onlySilent.errorCode, INSTITUTION_ERROR_CODE.RESULT_UNVERIFIED);
    }
  });
