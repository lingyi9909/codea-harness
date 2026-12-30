/**
 * R16-17 多行 JSON 输出的零条结果语义专项回归。
 *
 * 业务背景：已配置查询脚本字段契约及必要后置脚本时，同一次查询脚本调用可能依次输出
 *   {"input_type":"msgSn"} / {"total_logs":0} / {"success":true}
 * 末尾仅表示执行成功、不携带新业务结果的信封，不得覆盖此前已确认的结构化空结果，
 * 否则无数据场景会被误判为必要步骤缺失。
 *
 * 覆盖：纯分类器、正常执行路径与重启恢复路径（真实 InstitutionIntegration + SQLite），
 * 并同时覆盖 state.output 与 state.content 两种 OpenCode 输出结构。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  observationFromToolPart,
} from '../../apps/server/src/institution/query-evidence.ts';
import {runFullScenario, toToolPart} from '../support/institution-evidence-fixture.ts';

const CONFIGURED_ENV = {
  HARNESS_INSTITUTION_QUERY_SCRIPTS: 'log_collector.py=total_logs:nonneg-int',
};
const REQUIRED_ENV = {
  ...CONFIGURED_ENV,
  HARNESS_INSTITUTION_REQUIRED_SCRIPTS: 'generate_report.py',
};
const QUERY_COMMAND = 'python scripts/log_collector.py';
const NO_MATCH_ANSWER = '已完成排查，未查询到匹配报文。';
const FOUND_ANSWER = '已完成排查，共查到 12 条日志，排查报告已生成。';

const ZERO_THEN_SUCCESS = '{"input_type":"msgSn"}\n{"total_logs":0}\n{"success":true}';

type ScenarioCase = {
  id: string;
  env: Record<string, string>;
  output: string;
  answer: string;
  exitCode?: number;
  expectStatus: 'SUCCEEDED' | 'UNKNOWN';
  /** 期望的诊断 rejectionReason；SUCCEEDED 时为 NONE。 */
  expectRejection: string;
  expectEvidenceCount?: number;
};

const CASES: ScenarioCase[] = [
  // 零条业务结果 + 独立成功信封 + 明确无匹配结论 -> 允许无数据提前结束。
  {id: 'zero-then-success-no-match', env: REQUIRED_ENV, output: ZERO_THEN_SUCCESS,
    answer: NO_MATCH_ANSWER, expectStatus: 'SUCCEEDED', expectRejection: 'NONE'},
  // 零条业务结果 + 后续明确非空业务结果 -> 按最新有效结果判断，必要步骤缺失。
  {id: 'zero-then-nonzero', env: REQUIRED_ENV, output: '{"total_logs":0}\n{"total_logs":5}',
    answer: FOUND_ANSWER, expectStatus: 'UNKNOWN', expectRejection: 'REQUIRED_STEP_MISSING'},
  {id: 'zero-then-nonzero-then-success', env: REQUIRED_ENV,
    output: '{"total_logs":0}\n{"total_logs":5}\n{"success":true}',
    answer: FOUND_ANSWER, expectStatus: 'UNKNOWN', expectRejection: 'REQUIRED_STEP_MISSING'},
  // 非零条业务结果 + 独立成功信封 + 必要步骤缺失。
  {id: 'nonzero-then-success', env: REQUIRED_ENV, output: '{"total_logs":12}\n{"success":true}',
    answer: FOUND_ANSWER, expectStatus: 'UNKNOWN', expectRejection: 'REQUIRED_STEP_MISSING'},
  // 只有成功信封，未确认结构化空结果，即使回答声称无匹配也不得提前结束。
  {id: 'success-only', env: REQUIRED_ENV, output: '{"success":true}',
    answer: NO_MATCH_ANSWER, expectStatus: 'UNKNOWN', expectRejection: 'REQUIRED_STEP_MISSING'},
  // 明确失败或非零退出：不得采纳为成功查询证据。
  {id: 'zero-then-failure', env: REQUIRED_ENV, output: '{"total_logs":0}\n{"success":false}',
    answer: NO_MATCH_ANSWER, expectStatus: 'UNKNOWN', expectRejection: 'QUERY_EVIDENCE_MISSING',
    expectEvidenceCount: 0},
  {id: 'zero-then-success-nonzero-exit', env: REQUIRED_ENV, output: ZERO_THEN_SUCCESS,
    answer: NO_MATCH_ANSWER, exitCode: 1, expectStatus: 'UNKNOWN',
    expectRejection: 'QUERY_EVIDENCE_MISSING', expectEvidenceCount: 0},
  // 未配置必要步骤：保持现有兼容行为。
  {id: 'compat-zero-then-success', env: CONFIGURED_ENV, output: ZERO_THEN_SUCCESS,
    answer: NO_MATCH_ANSWER, expectStatus: 'SUCCEEDED', expectRejection: 'NONE'},
  {id: 'compat-nonzero-then-success', env: CONFIGURED_ENV, output: '{"total_logs":12}\n{"success":true}',
    answer: FOUND_ANSWER, expectStatus: 'SUCCEEDED', expectRejection: 'NONE'},
  {id: 'compat-success-only', env: CONFIGURED_ENV, output: '{"success":true}',
    answer: FOUND_ANSWER, expectStatus: 'SUCCEEDED', expectRejection: 'NONE'},
];

function classify(output: string, useStateOutput: boolean) {
  const part = toToolPart({
    name: 'shell', id: 'unit-call', input: {command: QUERY_COMMAND}, text: output, useStateOutput,
  });
  return classifyToolObservation(
    observationFromToolPart(part, 'SNAPSHOT'),
    buildQueryEvidencePolicy({env: REQUIRED_ENV}));
}

test('R16-17 分类器：成功信封保留此前已确认的结构化空结果，新业务数据按最新结果更新', () => {
  for (const useStateOutput of [false, true]) {
    const zero = classify(ZERO_THEN_SUCCESS, useStateOutput);
    assert.equal(zero.isQuery, true);
    assert.equal(zero.isEmptyQueryResult, true, '零条结果 + 成功信封应保持空结果语义');

    for (const output of [
      '{"total_logs":0}\n{"total_logs":5}',
      '{"total_logs":0}\n{"total_logs":5}\n{"success":true}',
      '{"total_logs":12}\n{"success":true}',
      '{"success":true}',
      // 信封自身携带业务结果时，以信封内结果为准，不继承此前的空结果。
      '{"total_logs":0}\n{"success":true,"total_logs":7}',
      '{"total_logs":0}\n{"success":true,"total_logs":7}\n{"success":true}',
      '{"total_logs":0}\n{"success":true,"data":{"msgSn":"001"}}\n{"success":true}',
      '{"total_logs":0}\n{"error":"transient"}\n{"success":true}',
    ]) {
      const cls = classify(output, useStateOutput);
      assert.equal(cls.isQuery, true, output);
      assert.notEqual(cls.isEmptyQueryResult, true, output);
    }

    // 显式空结果信封后追加纯成功信封，仍保留空结果语义。
    const emptyEnvThenOk = classify('{"success":true,"total_logs":0}\n{"success":true}', useStateOutput);
    assert.equal(emptyEnvThenOk.isQuery, true);
    assert.equal(emptyEnvThenOk.isEmptyQueryResult, true);

    for (const output of ['{"total_logs":0}\n{"success":false}', '{"total_logs":0}\n{"error":"denied"}']) {
      const cls = classify(output, useStateOutput);
      assert.equal(cls.isQuery, false, output);
      assert.equal(cls.reason, 'QUERY_SCRIPT_EXECUTION_FAILED', output);
    }
  }
});

async function runMatrix(preDispatch: boolean) {
  for (const item of CASES) {
    for (const useStateOutput of [false, true]) {
      const label = `${item.id} preDispatch=${preDispatch} stateOutput=${useStateOutput}`;
      const result = await runFullScenario({
        name: `r17-${item.id}-${preDispatch ? 'rec' : 'run'}-${useStateOutput ? 'out' : 'content'}`,
        env: item.env, preDispatch, answer: item.answer,
        parts: [{
          name: 'shell', id: 'r17-call', input: {command: QUERY_COMMAND}, text: item.output,
          useStateOutput, ...(item.exitCode !== undefined ? {exitCode: item.exitCode} : {}),
        }],
      });
      assert.equal(result.status, item.expectStatus, `${label} 终态不符，诊断 ${JSON.stringify(result.diag)}`);
      assert.equal(result.errorCode, item.expectStatus === 'UNKNOWN' ? 'INSTITUTION_RESULT_UNVERIFIED' : null, label);
      assert.equal(result.diag?.rejectionReason, item.expectRejection, label);
      if (item.expectEvidenceCount !== undefined) {
        assert.equal(result.diag?.evidenceCount, item.expectEvidenceCount, label);
      }
      assert.equal(result.promptCount, preDispatch ? 0 : 1, `${label} 不得重投 Prompt`);
    }
  }
}

test('R16-17 正常执行路径：零条结果语义与必要步骤判定（state.output / state.content）',
  {timeout: 300000}, async () => {
    await runMatrix(false);
  });

test('R16-17 重启恢复路径：零条结果语义与必要步骤判定（state.output / state.content）',
  {timeout: 300000}, async () => {
    await runMatrix(true);
  });
