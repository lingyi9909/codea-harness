/**
 * R14 第四轮独立审核专项测试（A01–A10 / B01–B08，基线 6284c764）。
 *
 * 覆盖：
 * 1. R14-6.1：复合命令输出归属与查询脚本执行确定性解耦，覆盖条件链后续段与 echo/Write-Output/Write-Host；
 * 2. R14-4.2：截断判定独立于历史成功，区分 OpenCode 显式截断、文本截断标记与内部头尾有界读取；
 * 3. 两种 OpenCode 工具输出结构（state.output 与 state.content[].text）一致性；
 * 4. 真实 InstitutionIntegration + InstitutionTaskStore + SQLite 落库、七字段证据诊断、敏感信息零落库；
 * 5. 真实 Python 子进程与真实 Bash 复合命令执行。
 *
 * 环境边界：本机无 pwsh，PowerShell 命令仅做工具分类/集成验证，不伪称实机执行。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {
  assessOutputTruncation,
  isNeutralEchoText,
} from '../../apps/server/src/institution/query-script-output.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  observationFromToolPart,
} from '../../apps/server/src/institution/query-evidence.ts';
import {
  assertSevenDiagnosticFields,
  runFullScenario,
  toToolPart,
  type FullScenarioResult,
  type ToolSpec,
} from '../support/institution-evidence-fixture.ts';

const POLICY = buildQueryEvidencePolicy({env: {}});
const QUERY_CMD = 'python3 query_message.py';
const FAIL_ANSWER = '已完成排查，未查询到匹配报文。';
const SUCCESS_ANSWER = '已完成排查，找到 1 条异常报文。';

type ScenarioCase = {
  id: string;
  command: string;
  output: string;
  expectStatus: 'SUCCEEDED' | 'UNKNOWN';
  expectedReason?: string;
  outputTruncated?: boolean;
  exitCode?: number;
  useStateOutput?: boolean;
};

/** A01–A10：复合命令输出归属（A01–A06 必须 evidenceCount=0）。 */
const A_CASES: ScenarioCase[] = [
  {id: 'A01', command: 'python3 query_message.py && python3 cleanup.py',
    output: '{"success":false}\n{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
  {id: 'A02', command: 'python3 query_message.py && python3 cleanup.py',
    output: '{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
  {id: 'A03', command: 'python3 query_message.py && python3 cleanup.py',
    output: 'INFO connecting...\n{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
  {id: 'A04', command: 'python3 query_message.py; echo 未查询到匹配报文',
    output: 'INFO connecting...\n未查询到匹配报文', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
  {id: 'A05', command: 'python3 query_message.py; echo 共查询到3条',
    output: 'INFO connecting...\n共查询到3条', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
  {id: 'A06', command: 'python3 query_message.py; echo \'{"success":true}\'',
    output: '{"success":false}\n{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
  {id: 'A07', command: 'python3 query_message.py; echo done',
    output: '{"success":true,"records":[{"msgSn":"M1"}]}\ndone', expectStatus: 'SUCCEEDED'},
  {id: 'A08', command: 'cd scripts && python3 query_message.py',
    output: '{"success":true,"records":[{"msgSn":"M1"}]}', expectStatus: 'SUCCEEDED'},
  {id: 'A09', command: QUERY_CMD,
    output: '{"success":false}\n{"success":true,"records":[{"msgSn":"M1"}]}',
    expectStatus: 'SUCCEEDED'},
  {id: 'A10', command: 'python3 query_message.py; python3 cleanup.py',
    output: '{"success":false}\n{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS', exitCode: 0},
];

/** B01–B08：截断与历史成功优先级（B06 保留明确失败诊断）。 */
const B_CASES: ScenarioCase[] = [
  {id: 'B01', command: QUERY_CMD,
    output: '{"success":true}\nINFO retrying attempt 2', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true},
  {id: 'B02', command: QUERY_CMD,
    output: '{"success":true}\nINFO retrying attempt 2\n... (output truncated)',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
  {id: 'B03', command: QUERY_CMD, output: '[]', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true},
  {id: 'B04', command: QUERY_CMD, output: '[]', expectStatus: 'SUCCEEDED'},
  {id: 'B05', command: QUERY_CMD,
    output: '{"success":true}\n{"status":"failed","error":"connection',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
  {id: 'B06', command: QUERY_CMD,
    output: '{"success":false}\n... (output truncated)', expectStatus: 'UNKNOWN',
    expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
  // R17-10：未配置脚本名的推测脚本需携带实际业务结果（保留 4000 行前置日志的尾部读取验证）
  {id: 'B07', command: QUERY_CMD,
    output: 'INFO progress tick\n'.repeat(4000) + '{"success":true,"records":[{"msgSn":"R4-B07"}]}',
    expectStatus: 'SUCCEEDED'},
  {id: 'B08', command: QUERY_CMD,
    output: '{"success":false}\n{"success":true,"records":[{"msgSn":"M1"}]}',
    expectStatus: 'SUCCEEDED'},
];

function classifyBothStructures(command: string, text: string, opts: {
  outputTruncated?: boolean; exitCode?: number;
} = {}) {
  const base: ToolSpec = {
    name: 'bash', id: 'call-both', input: {command}, text,
    ...(opts.outputTruncated ? {outputTruncated: true} : {}),
    ...(opts.exitCode !== undefined ? {exitCode: opts.exitCode} : {}),
  };
  const byContent = classifyToolObservation(observationFromToolPart(toToolPart(base), 'SNAPSHOT'), POLICY);
  const byOutput = classifyToolObservation(
    observationFromToolPart(toToolPart({...base, useStateOutput: true}), 'SNAPSHOT'), POLICY);
  assert.deepEqual(byOutput, byContent, 'state.output 与 state.content[].text 分类必须一致');
  return byContent;
}

function assertScenarioOutcome(result: FullScenarioResult, item: ScenarioCase) {
  assert.equal(result.status, item.expectStatus,
    `${item.id} 终态不符，实际诊断 ${JSON.stringify(result.diag)}`);
  assert.equal(result.errorCode, item.expectStatus === 'UNKNOWN'
    ? 'INSTITUTION_RESULT_UNVERIFIED' : null, `${item.id} 错误码不符`);
  assert.equal(result.promptCount, 1, `${item.id} 不得重投 Prompt`);
  assertSevenDiagnosticFields(result.diag);
  if (item.expectStatus === 'UNKNOWN') {
    assert.equal(result.diag?.evidenceCount, 0, `${item.id} evidenceCount 必须为 0`);
    assert.equal(result.diag?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
    assert.ok(result.diag?.ignoredTools.some(entry => entry.reason === item.expectedReason),
      `${item.id} 应包含 ${item.expectedReason}，实际 ${JSON.stringify(result.diag?.ignoredTools)}`);
  } else {
    assert.ok((result.diag?.evidenceCount ?? 0) >= 1, `${item.id} 应取得有效查询证据`);
    assert.equal(result.diag?.rejectionReason, 'NONE');
  }
  // 诊断落库不得泄漏完整 stdout 或命令参数（过短通用文本如 [] 不作为泄漏判据）。
  for (const detail of result.rawEventDetails) {
    if (item.output.length >= 8 && item.output.length < 200) {
      assert.equal(detail.includes(item.output), false, `${item.id} 不得落库完整 stdout`);
    }
    assert.equal(detail.includes('query_message.py'), false, `${item.id} 不得落库命令参数`);
  }
}

async function runCase(item: ScenarioCase, useStateOutput: boolean): Promise<FullScenarioResult> {
  return runFullScenario({
    name: 'r4-' + item.id + (useStateOutput ? '-out' : '-content'),
    answer: item.expectStatus === 'SUCCEEDED' ? SUCCESS_ANSWER : FAIL_ANSWER,
    parts: [{name: 'bash', id: 'r4-' + item.id, input: {command: item.command},
      text: item.output,
      ...(item.outputTruncated ? {outputTruncated: true} : {}),
      ...(item.exitCode !== undefined ? {exitCode: item.exitCode} : {}),
      useStateOutput}],
  });
}

// ---------------------------------------------------------------------------
// A. 职责拆分单测：输出截断与中性回显语义
// ---------------------------------------------------------------------------

test('R14-4.2 截断职责：区分显式截断、文本标记与内部有界读取', () => {
  const region = {text: '{"success":true}\nINFO retrying', offset: 0};
  const explicit = assessOutputTruncation(region.text, {truncated: true}, region, 15, false);
  assert.equal(explicit.declaredTruncated, true);
  assert.equal(explicit.finalResultUnverifiable, true);
  assert.equal(explicit.internalBoundedRead, false);

  const markerText = '{"success":true}\nINFO retrying\n... (output truncated)';
  const marker = assessOutputTruncation(markerText, {}, {text: markerText, offset: 0}, 15, false);
  assert.equal(marker.markerTruncated, true);
  assert.equal(marker.finalResultUnverifiable, true);

  const bounded = assessOutputTruncation('{"success":true}', {}, {text: '{"success":true}', offset: 0},
    15, true);
  assert.equal(bounded.internalBoundedRead, true);
  assert.equal(bounded.finalResultUnverifiable, false);

  const markerBeforeFinal = 'INFO ... [truncated]\n{"success":true}';
  const after = assessOutputTruncation(markerBeforeFinal, {},
    {text: markerBeforeFinal, offset: 0}, markerBeforeFinal.length - 1, false);
  assert.equal(after.markerTruncated, true);
  assert.equal(after.finalResultUnverifiable, false, '截断标记位于完整尾部最终契约之前时应按最终契约判定');
});

test('R14-6.1 回显安全性：仅中性回显可忽略；JSON、中文结果、计数与无数据均视为输出污染', () => {
  for (const neutral of ['done', 'finished', 'OK', '步骤完成']) {
    assert.equal(isNeutralEchoText(neutral), true, neutral);
  }
  for (const polluted of [
    '{"success":true}', '[{"id":1}]', '共查询到3条', '未查询到匹配报文',
    '无匹配数据', '查询成功', '查询结果为空', 'found 3 records',
  ]) {
    assert.equal(isNeutralEchoText(polluted), false, polluted);
  }
  for (const cmd of [
    'python3 query_message.py; Write-Output \'{"success":true}\'',
    'python3 query_message.py; Write-Host 共查询到3条',
    'python3 query_message.py; Write-Output 未查询到匹配报文',
  ]) {
    assert.equal(classifyBothStructures(cmd, 'INFO connecting...\n共查询到3条').isQuery, false, cmd);
  }
});

// ---------------------------------------------------------------------------
// B. 分类器双结构核验（A01–A10 / B01–B08）
// ---------------------------------------------------------------------------

test('A01–A10 / B01–B08 分类器：state.output 与 state.content[].text 判定一致', () => {
  for (const item of [...A_CASES, ...B_CASES]) {
    const result = classifyBothStructures(item.command, item.output, {
      outputTruncated: item.outputTruncated, exitCode: item.exitCode,
    });
    assert.equal(result.isQuery, item.expectStatus === 'SUCCEEDED', `${item.id} 分类器判定不符`);
    if (item.expectedReason) {
      assert.equal(result.reason, item.expectedReason, `${item.id} 原因码不符`);
    }
  }
});

// ---------------------------------------------------------------------------
// C. 完整任务状态机 + SQLite 落库 + 七字段证据诊断（双 OpenCode 结构）
// ---------------------------------------------------------------------------

test('集成 A01–A10：真实状态机与 SQLite 落库，双 OpenCode 结构均符合预期', async () => {
  for (const item of A_CASES) {
    for (const useStateOutput of [false, true]) {
      assertScenarioOutcome(await runCase(item, useStateOutput), item);
    }
  }
});

test('集成 B01–B08：真实状态机与 SQLite 落库，双 OpenCode 结构均符合预期', async () => {
  for (const item of B_CASES) {
    for (const useStateOutput of [false, true]) {
      assertScenarioOutcome(await runCase(item, useStateOutput), item);
    }
  }
});

// ---------------------------------------------------------------------------
// D. 真实 Python 与 Bash 进程执行验证
// ---------------------------------------------------------------------------

const PYTHON_BIN = (() => {
  for (const candidate of [process.env.PYTHON, 'python3', 'python']) {
    if (!candidate) continue;
    if (spawnSync(candidate, ['--version'], {encoding: 'utf8'}).status === 0) return candidate;
  }
  return null;
})();
const BASH_BIN = ['/bin/bash', '/usr/bin/bash', 'bash']
  .find(bin => spawnSync(bin, ['--version']).status === 0);

test('真实 Python 进程输出：A09/B01–B08 输出契约驱动完整任务链路', async t => {
  if (!PYTHON_BIN) {
    t.skip('本机未找到 Python 解释器，真实 Python 子进程用例未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r4-py-'));
  try {
    const scripts: Record<string, string> = {
      'query_retry_ok.py': 'import json\nprint(json.dumps({"success": False}))\n' +
        'print(json.dumps({"success": True, "records": [{"msgSn": "R4-1"}]}))\n',
      'query_success_retrying.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("INFO retrying attempt 2")\n',
      'query_success_retrying_marker.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("INFO retrying attempt 2")\nprint("... (output truncated)")\n',
      'query_empty_array.py': 'print("[]")\n',
      'query_unclosed.py': 'import sys\nsys.stdout.write(\'{"success":true}\\n{"status":"failed","error":"connection\')\n' +
        'sys.stdout.flush()\n',
      'query_failed_marker.py': 'import json\nprint(json.dumps({"success": False}))\n' +
        'print("... (output truncated)")\n',
      'query_long_tail_ok.py': 'import json\nfor _ in range(4000): print("INFO progress tick")\n' +
        'print(json.dumps({"success": True, "records": [{"msgSn": "R4-B07"}]}))\n',
    };
    for (const [name, code] of Object.entries(scripts)) {
      await writeFile(join(root, name), code, 'utf8');
    }
    const run = (name: string) => {
      const proc = spawnSync(PYTHON_BIN!, [join(root, name)], {encoding: 'utf8'});
      return {stdout: proc.stdout ?? '', exitCode: proc.status ?? -1};
    };
    const cases: Array<{name: string; script: string; expectStatus: 'SUCCEEDED' | 'UNKNOWN';
      reason?: string; outputTruncated?: boolean}> = [
      {name: 'A09', script: 'query_retry_ok.py', expectStatus: 'SUCCEEDED'},
      {name: 'B01', script: 'query_success_retrying.py', expectStatus: 'UNKNOWN',
        reason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true},
      {name: 'B02', script: 'query_success_retrying_marker.py', expectStatus: 'UNKNOWN',
        reason: 'QUERY_OUTPUT_TRUNCATED'},
      {name: 'B03', script: 'query_empty_array.py', expectStatus: 'UNKNOWN',
        reason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true},
      {name: 'B04', script: 'query_empty_array.py', expectStatus: 'SUCCEEDED'},
      {name: 'B05', script: 'query_unclosed.py', expectStatus: 'UNKNOWN',
        reason: 'QUERY_OUTPUT_TRUNCATED'},
      {name: 'B06', script: 'query_failed_marker.py', expectStatus: 'UNKNOWN',
        reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
      {name: 'B07', script: 'query_long_tail_ok.py', expectStatus: 'SUCCEEDED'},
      {name: 'B08', script: 'query_retry_ok.py', expectStatus: 'SUCCEEDED'},
    ];
    for (const item of cases) {
      const proc = run(item.script);
      assert.equal(proc.exitCode, 0, `${item.name} 真实 Python 进程退出码应为 0`);
      for (const useStateOutput of [false, true]) {
        const scenario: ScenarioCase = {
          id: 'realpy-' + item.name, command: `${PYTHON_BIN} ${item.script}`, output: proc.stdout,
          expectStatus: item.expectStatus, expectedReason: item.reason,
          outputTruncated: item.outputTruncated, exitCode: proc.exitCode, useStateOutput,
        };
        const cls = classifyBothStructures(scenario.command, scenario.output, {
          outputTruncated: scenario.outputTruncated, exitCode: scenario.exitCode,
        });
        assert.equal(cls.isQuery, item.expectStatus === 'SUCCEEDED', `${item.name} 分类器不符`);
        assertScenarioOutcome(await runCase(scenario, useStateOutput), scenario);
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('真实 Bash 复合命令：A01–A10 查询脚本与 cleanup/echo 共存时按真实 stdout 落库', async t => {
  if (!PYTHON_BIN || !BASH_BIN) {
    t.skip('本机缺少 Python 或 bash，真实 Bash 复合命令子进程验证未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r4-bash-'));
  try {
    const queryFail = join(root, 'query_message.py');
    const querySilent = join(root, 'query_silent.py');
    const queryLogs = join(root, 'query_logs.py');
    const queryOk = join(root, 'query_ok.py');
    const cleanup = join(root, 'cleanup.py');
    await writeFile(queryFail, 'import json\nprint(json.dumps({"success": False}))\n', 'utf8');
    await writeFile(querySilent, 'pass\n', 'utf8');
    await writeFile(queryLogs, 'print("INFO connecting...")\n', 'utf8');
    await writeFile(queryOk, 'import json\nprint(json.dumps({"success": False}))\n' +
      'print(json.dumps({"success": True, "records": [{"msgSn": "R4-2"}]}))\n', 'utf8');
    await writeFile(cleanup, 'import json\nprint(json.dumps({"success": True}))\n', 'utf8');

    const exec = (cmd: string) => {
      const proc = spawnSync(BASH_BIN!, ['-c', cmd], {encoding: 'utf8', cwd: root});
      return {stdout: (proc.stdout ?? '').trim(), exitCode: proc.status ?? -1};
    };
    const cases: Array<{id: string; cmd: string; expectStatus: 'SUCCEEDED' | 'UNKNOWN';
      reason?: string}> = [
      {id: 'A01', cmd: `${PYTHON_BIN} query_message.py && ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {id: 'A02', cmd: `${PYTHON_BIN} query_silent.py && ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {id: 'A03', cmd: `${PYTHON_BIN} query_logs.py && ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {id: 'A04', cmd: `${PYTHON_BIN} query_logs.py; echo 未查询到匹配报文`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {id: 'A05', cmd: `${PYTHON_BIN} query_logs.py; echo 共查询到3条`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {id: 'A06', cmd: `${PYTHON_BIN} query_message.py; echo '{"success":true}'`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {id: 'A07', cmd: `${PYTHON_BIN} query_ok.py; echo done`, expectStatus: 'SUCCEEDED'},
      {id: 'A08', cmd: `cd "${root}" && ${PYTHON_BIN} query_ok.py`, expectStatus: 'SUCCEEDED'},
      {id: 'A09', cmd: `${PYTHON_BIN} query_ok.py`, expectStatus: 'SUCCEEDED'},
      {id: 'A10', cmd: `${PYTHON_BIN} query_message.py; ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    ];
    for (const item of cases) {
      const proc = exec(item.cmd);
      assert.equal(proc.exitCode, 0, `${item.id} 真实 Bash 进程退出码应为 0`);
      const scenario: ScenarioCase = {
        id: 'realbash-' + item.id, command: item.cmd, output: proc.stdout,
        expectStatus: item.expectStatus, expectedReason: item.reason, exitCode: proc.exitCode,
      };
      assertScenarioOutcome(await runCase(scenario, false), scenario);
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
