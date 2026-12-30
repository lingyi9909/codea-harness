/**
 * R14 第三轮独立审核专项测试（R14-4.1 / R14-4.2 / R14-6.1，基线 cd6e9aeb）。
 *
 * 覆盖：
 * 1. JSON 候选来源与业务语义校验（standalone/source）：拒绝普通日志中的 [1]/[]/[1,2,3] 片段；
 * 2. 截断优先于历史成功：末尾未完整契约或 OpenCode 显式截断不得回退采纳历史成功；
 * 3. 复合命令输出归属：多独立脚本/echo 成功输出不得覆盖查询脚本失败；
 * 4. OpenCode state.output 与 state.content[].text 两种结果结构的一致性；
 * 5. 真实任务状态机 + InstitutionTaskStore + SQLite 落库 + 七字段诊断；
 * 6. 真实 Python 子进程、真实 Bash 复合命令执行。
 *
 * 环境边界：本机无 pwsh，PowerShell 类命令仅做工具分类/集成验证，不伪称实机执行。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {realTempDir} from '../support/temp-dir.ts';
import {
  assessScriptOutput,
  extractJsonCandidates,
} from '../../apps/server/src/institution/query-script-output.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  observationFromToolPart,
} from '../../apps/server/src/institution/query-evidence.ts';
import {
  runFullScenario,
  toToolPart,
  type FullScenarioResult,
  type ToolSpec,
} from '../support/institution-evidence-fixture.ts';

const POLICY = buildQueryEvidencePolicy({env: {}});
const CMD = 'python3 query_message.py';
const FAIL_ANSWER = '已完成排查，未查询到匹配报文。';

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

function assertUnknown(result: FullScenarioResult, expectedReason?: string) {
  assert.equal(result.status, 'UNKNOWN', `应 UNKNOWN，实际诊断 ${JSON.stringify(result.diag)}`);
  assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
  assert.equal(result.promptCount, 1, '证据不足不得重投 Prompt');
  assert.equal(result.diag?.evidenceCount, 0);
  assert.equal(result.diag?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
  assert.deepEqual(Object.keys(result.diag ?? {}).filter(key => key !== 'callRecords').sort(), [
    'evidenceCount', 'evidenceSource', 'ignoredTools', 'observedTools',
    'recognizedQueryTools', 'rejectionReason', 'successfulTools',
  ]);
  if (expectedReason) {
    assert.ok(result.diag?.ignoredTools.some(item => item.reason === expectedReason),
      `应包含 ${expectedReason}，实际 ${JSON.stringify(result.diag?.ignoredTools)}`);
  }
}

function assertSucceeded(result: FullScenarioResult) {
  assert.equal(result.status, 'SUCCEEDED', `应 SUCCEEDED，实际诊断 ${JSON.stringify(result.diag)}`);
  assert.equal(result.promptCount, 1);
  assert.ok((result.diag?.evidenceCount ?? 0) >= 1);
  assert.equal(result.diag?.rejectionReason, 'NONE');
}

// ---------------------------------------------------------------------------
// A. R14-4.1：JSON 候选来源校验与业务语义（不针对具体日志文本做黑名单）
// ---------------------------------------------------------------------------

test('R14-4.1 候选来源：日志内嵌数组标记为 EMBEDDED_FRAGMENT，独占整行标记为 STANDALONE_JSON', () => {
  const text = 'INFO connecting... retry [1]\nINFO parameters: []\n{"success":false}\n[{"msgSn":"001"}]';
  const candidates = extractJsonCandidates(text);
  assert.equal(candidates.length, 4);
  assert.equal(candidates[0].source, 'EMBEDDED_FRAGMENT');
  assert.equal(candidates[0].standalone, false);
  assert.equal(candidates[1].source, 'EMBEDDED_FRAGMENT');
  assert.equal(candidates[1].standalone, false);
  assert.equal(candidates[2].source, 'STANDALONE_JSON');
  assert.equal(candidates[2].standalone, true);
  assert.equal(candidates[3].source, 'STANDALONE_JSON');
  assert.equal(candidates[3].standalone, true);
  assert.deepEqual(candidates.map(item => item.start),
    [...candidates.map(item => item.start)].sort((a, b) => a - b));
});

test('R14-4.1 日志数组反例：retry/page/parameters 中的 [1]、[]、[1,2,3] 一律不采纳', () => {
  const rejectCases: Array<{name: string; output: string; expectReason: string}> = [
    {name: '反例A', output: 'INFO connecting... retry [1]', expectReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '反例B', output: 'INFO query parameters: []\nINFO connecting...',
      expectReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '反例C', output: '{"success":false}\nINFO retry [2]',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: '分页日志', output: 'INFO page [1]', expectReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '参数日志', output: 'INFO parameters: [1,2,3]', expectReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '多行日志中空数组不覆盖失败', output: '{"success":false}\nINFO parameters: []\nINFO done',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
  ];
  for (const item of rejectCases) {
    const result = classifyBothStructures(CMD, item.output);
    assert.equal(result.isQuery, false, `${item.name} 不得采纳`);
    assert.equal(result.reason, item.expectReason, `${item.name} 原因码不符`);
  }
});

test('R14-4.1 正向兼容：独立业务记录数组、空结果契约、成功信封含失败业务明细均正常采纳', () => {
  const positive: Array<{name: string; output: string; kind: string}> = [
    {name: '独立业务记录数组', output: '[{"msgSn":"001","tradeStatus":"FAILED"}]',
      kind: 'VERIFIED_BUSINESS_DATA'},
    {name: '标准空结果契约', output: '{"success":true,"records":[]}', kind: 'EXPLICIT_SUCCESS'},
    {name: '成功信封含失败业务明细',
      output: '{"success":true,"records":[{"tradeStatus":"FAILED","errorCode":"E02"}]}',
      kind: 'EXPLICIT_SUCCESS'},
    {name: '完整输出为空数组', output: '[]', kind: 'VERIFIED_EMPTY_RESULT'},
    {name: '无信封业务数组负载', output: '{"data":[{"msgSn":"M1"}]}', kind: 'VERIFIED_BUSINESS_DATA'},
  ];
  for (const item of positive) {
    assert.equal(assessScriptOutput(item.output).kind, item.kind, item.name);
    assert.equal(classifyBothStructures(CMD, item.output).isQuery, true, item.name);
  }
  // 与日志混排的独立空数组不得误认明确无数据；非记录数组即便独占一行也不是业务集合。
  assert.equal(assessScriptOutput('INFO connecting...\n[]').kind, 'UNVERIFIED_OUTPUT');
  assert.equal(assessScriptOutput('[1]').kind, 'UNVERIFIED_OUTPUT');
});

// ---------------------------------------------------------------------------
// B. R14-4.2：截断优先于历史成功 + 有界窗口不拼接
// ---------------------------------------------------------------------------

test('R14-4.2 截断反例：前一条成功 + 后一条未完整契约不得采纳历史成功', () => {
  const cases: Array<{name: string; output: string; truncated?: boolean}> = [
    {name: '前成功+失败JSON被截断', output: '{"success":true}\n{"status":"failed","error":"connection',
      truncated: true},
    {name: '前成功+未知JSON未闭合', output: '{"success":true}\n{"foo":"bar'},
    {name: '仅有截断阶段性日志', output: 'INFO connecting...\n... (output truncated)'},
    {name: '显式 truncated 标志但末尾无契约', output: 'INFO connecting...\nINFO waiting', truncated: true},
  ];
  for (const item of cases) {
    assert.equal(assessScriptOutput(item.output, {truncated: item.truncated}).kind,
      'TRUNCATED_UNVERIFIED', item.name);
    const result = classifyBothStructures(CMD, item.output, {outputTruncated: item.truncated});
    assert.equal(result.isQuery, false, item.name);
    assert.equal(result.reason, 'QUERY_OUTPUT_TRUNCATED', item.name);
  }
  // 完整明确的失败结果必须保留失败诊断，不被后续日志/截断标记冲淡。
  const failed = classifyBothStructures(CMD, '{"success":true}\n{"status":"failed","error":"closed"}');
  assert.equal(failed.isQuery, false);
  assert.equal(failed.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');
});

test('R14-4.2 有界窗口：超长前置日志不影响尾部完整契约，头尾边界位于 JSON 内部不拼接', () => {
  const longPrefix = 'INFO progress tick: request in flight\n'.repeat(4000);
  assert.ok(longPrefix.length + 40 > 64 * 1024);
  const ok = classifyBothStructures(CMD, longPrefix + '{"success":true,"records":[{"id":"TAIL"}]}');
  assert.equal(ok.isQuery, true, '内部头尾有界读取仍保留完整尾部成功契约时应采纳');
  const bad = classifyBothStructures(CMD, longPrefix + '{"status":"failed","error":"timeout"}');
  assert.equal(bad.isQuery, false);
  assert.equal(bad.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');

  // 构造头尾窗口切点（16KB）恰好落在一个大 JSON 对象内部的输出。
  const padLen = 16 * 1024 - 20;
  const boundaryText = 'INFO begin\n' + 'x'.repeat(padLen) + '\n{"records":[{"id":"' +
    'A'.repeat(80 * 1024) + '"}]}';
  const boundary = assessScriptOutput(boundaryText);
  assert.notEqual(boundary.kind, 'EXPLICIT_SUCCESS');
  assert.notEqual(boundary.kind, 'VERIFIED_BUSINESS_DATA');
  assert.equal(extractJsonCandidates(boundaryText).some(item =>
    item.source === 'STANDALONE_JSON' && item.start < 16 * 1024 && item.end > boundaryText.length - 48 * 1024),
  false, '头尾窗口不得跨过被省略区间拼出不存在的完整 JSON');
});

// ---------------------------------------------------------------------------
// C. R14-6.1：复合命令输出归属
// ---------------------------------------------------------------------------

test('R14-6.1 输出归属：其他独立脚本或 echo 的成功输出不得覆盖查询脚本失败', () => {
  const cases: Array<{name: string; command: string; output: string;
    expected: boolean; reason?: string}> = [
    {name: '查询失败+清理成功', command: 'python3 query_message.py; python3 cleanup.py',
      output: '{"success":false}\n{"success":true}', expected: false,
      reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    {name: '查询无输出+辅助成功', command: 'python3 query_message.py; python3 cleanup.py',
      output: '{"success":true}', expected: false, reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    {name: '查询失败+echo成功文本', command: 'python3 query_message.py; echo done',
      output: '{"success":false}\ndone', expected: false,
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: '查询失败+echo成功JSON', command: 'python3 query_message.py; echo \'{"success":true}\'',
      output: '{"success":false}\n{"success":true}', expected: false,
      reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    {name: '两个查询脚本输出不可区分', command: 'python3 query_a.py; python3 query_b.py',
      output: '{"success":true}', expected: false, reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    {name: '单一查询脚本内部重试成功', command: 'python3 query_message.py',
      output: '{"success":false}\n{"success":true,"records":[]}', expected: true},
    {name: '单一查询脚本正常业务数据', command: 'python3 query_message.py',
      output: '{"success":true,"records":[{"id":"M1"}]}', expected: true},
    {name: 'cd 后单一查询脚本', command: 'cd scripts && python3 query_message.py',
      output: '{"records":[{"id":"M1"}]}', expected: true},
    {name: '单一查询脚本+纯文本 echo', command: 'python3 query_message.py; echo done',
      output: '{"records":[{"id":"M1"}]}\ndone', expected: true},
  ];
  for (const item of cases) {
    const result = classifyBothStructures(item.command, item.output);
    assert.equal(result.isQuery, item.expected, `${item.name} 判定不符: ${JSON.stringify(result)}`);
    if (item.reason) {
      assert.equal(result.reason, item.reason, `${item.name} 原因码不符`);
    }
  }
});

// ---------------------------------------------------------------------------
// D. 完整任务链路 + SQLite 落库 + 两种 OpenCode 输出结构 + 七字段诊断
// ---------------------------------------------------------------------------

test('集成 R14-4.1/4.2/6.1：全部反例在 state.output 与 state.content[].text 下均 UNKNOWN(INV)', async () => {
  const cases: Array<{
    name: string; command: string; output: string; reason: string;
    outputTruncated?: boolean; useStateOutput?: boolean;
  }> = [
    {name: '41-a-content', command: CMD, output: 'INFO connecting... retry [1]',
      reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '41-a-output', command: CMD, output: 'INFO connecting... retry [1]',
      reason: 'QUERY_SCRIPT_PROGRESS_ONLY', useStateOutput: true},
    {name: '41-b-content', command: CMD, output: 'INFO query parameters: []\nINFO connecting...',
      reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '41-b-output', command: CMD, output: 'INFO query parameters: []\nINFO connecting...',
      reason: 'QUERY_SCRIPT_PROGRESS_ONLY', useStateOutput: true},
    {name: '41-c-content', command: CMD, output: '{"success":false}\nINFO retry [2]',
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: '41-c-output', command: CMD, output: '{"success":false}\nINFO retry [2]',
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED', useStateOutput: true},
    {name: '41-page', command: CMD, output: 'INFO page [1]', reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '41-params', command: CMD, output: 'INFO parameters: [1,2,3]',
      reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: '42-truncated-content', command: CMD,
      output: '{"success":true}\n{"status":"failed","error":"connection',
      reason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true},
    {name: '42-truncated-output', command: CMD,
      output: '{"success":true}\n{"status":"failed","error":"connection',
      reason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true, useStateOutput: true},
    {name: '42-unclosed', command: CMD, output: '{"success":true}\n{"foo":"bar',
      reason: 'QUERY_OUTPUT_TRUNCATED'},
    {name: '42-only-truncated-logs', command: CMD, output: 'INFO connecting...\n... (output truncated)',
      reason: 'QUERY_OUTPUT_TRUNCATED'},
    {name: '42-explicit-failure', command: CMD, output: '{"success":false}',
      reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: '61-query-fail-cleanup-ok', command: 'python3 query_message.py; python3 cleanup.py',
      output: '{"success":false}\n{"success":true}', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    {name: '61-query-empty-cleanup-ok', command: 'python3 query_message.py; python3 cleanup.py',
      output: '{"success":true}', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
    {name: '61-query-fail-echo-text', command: 'python3 query_message.py; echo done',
      output: '{"success":false}\ndone', reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: '61-query-fail-echo-json', command: 'python3 query_message.py; echo \'{"success":true}\'',
      output: '{"success":false}\n{"success":true}', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
  ];
  for (const item of cases) {
    const result = await runFullScenario({
      name: 'r3-' + item.name, answer: FAIL_ANSWER,
      parts: [{name: 'bash', id: 'r3-' + item.name, input: {command: item.command},
        text: item.output,
        ...(item.outputTruncated ? {outputTruncated: true} : {}),
        ...(item.useStateOutput ? {useStateOutput: true} : {})}],
    });
    assertUnknown(result, item.reason);
    // 诊断 SQLite 原始事件不得泄漏完整 stdout 或命令参数。
    for (const detail of result.rawEventDetails) {
      assert.equal(detail.includes(item.output), false, `${item.name} 不得落库完整 stdout`);
      assert.equal(detail.includes('query_message.py'), false, `${item.name} 不得落库命令参数`);
    }
  }
});

test('集成 R14-4.1/4.2/6.1 正向回归与多次独立工具调用按 callId 分别判断', async () => {
  const positives: Array<{name: string; command: string; output: string; useStateOutput?: boolean}> = [
    {name: '41-standalone-array', command: CMD, output: '[{"msgSn":"001","tradeStatus":"FAILED"}]'},
    {name: '41-empty-records', command: CMD, output: '{"success":true,"records":[]}'},
    {name: '41-trade-failed-detail', command: CMD,
      output: '{"success":true,"records":[{"tradeStatus":"FAILED","errorCode":"E02"}]}'},
    // R17-10：未配置脚本名的推测脚本需携带实际业务结果（保留 120KB 尾部读取与单调用失败后重试验证）
    {name: '42-long-tail-ok', command: CMD,
      output: 'INFO progress tick\n'.repeat(4000) + '{"success":true,"records":[{"msgSn":"M1"}]}', useStateOutput: true},
    {name: '61-single-retry-ok', command: CMD, output: '{"success":false}\n{"success":true,"records":[]}'},
    {name: '61-single-data-ok', command: CMD, output: '{"records":[{"id":"M1"}]}'},
    {name: '61-cd-single-ok', command: 'cd scripts && python3 query_message.py',
      output: '{"success":true,"records":[{"id":"M1"}]}'},
  ];
  for (const item of positives) {
    const result = await runFullScenario({
      name: 'r3-pos-' + item.name, answer: '已完成排查，找到 1 条异常报文。',
      parts: [{name: 'bash', id: 'r3-pos-' + item.name, input: {command: item.command},
        text: item.output, ...(item.useStateOutput ? {useStateOutput: true} : {})}],
    });
    assertSucceeded(result);
  }

  // 两次独立工具调用：首次失败、第二次独立成功，按工具调用 ID 分别判断并保留首次失败诊断。
  const multi = await runFullScenario({
    name: 'r3-two-calls', answer: '已完成排查，重新查询成功。',
    parts: [
      {name: 'bash', id: 'call-fail', input: {command: CMD}, text: '{"success":false}'},
      {name: 'bash', id: 'call-ok', input: {command: CMD}, text: '{"success":true,"records":[{"id":"M2"}]}'},
    ],
  });
  assertSucceeded(multi);
  assert.ok(multi.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'),
    '首次失败工具诊断应保留');
});

// ---------------------------------------------------------------------------
// E. 真实 Python 子进程与真实 Bash 复合命令执行验证
// ---------------------------------------------------------------------------

const PYTHON_BIN = (() => {
  for (const candidate of [process.env.PYTHON, 'python3', 'python']) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ['--version'], {encoding: 'utf8'});
    if (probe.status === 0) return candidate;
  }
  return null;
})();

const BASH_BIN = ['/bin/bash', '/usr/bin/bash', 'bash']
  .find(bin => spawnSync(bin, ['--version']).status === 0);

test('真实 Python 进程：R14-4.1/4.2 反例与正向契约在两种 OpenCode 结构下判断一致', async t => {
  if (!PYTHON_BIN) {
    t.skip('本机未找到 Python 解释器，真实 Python 子进程用例未执行');
    return;
  }
  const root = await realTempDir('inst-r14-r3-py-');
  try {
    const scripts: Record<string, string> = {
      'query_log_bracket.py': 'print("INFO connecting... retry [1]")\n',
      'query_log_params.py': 'import sys\nsys.stdout.write("INFO query parameters: []\\nINFO connecting...\\n")\n',
      'query_fail_retry_log.py': 'print("{\\"success\\":false}")\nprint("INFO retry [2]")\n',
      'query_truncated_tail.py':
        'import json,sys\nsys.stdout.write(json.dumps({"success":True}) + "\\n")\n' +
        'sys.stdout.write("{\\"status\\":\\"failed\\",\\"error\\":\\"connection")\nsys.stdout.flush()\n',
      'query_retry_ok.py': 'print("{\\"success\\":false}")\nprint("{\\"success\\":true,\\"records\\":[]}")\n',
      'query_ok.py': 'import json\nprint(json.dumps({"success":True,"records":[{"msgSn":"R3-1"}]}))\n',
    };
    for (const [name, code] of Object.entries(scripts)) {
      await writeFile(join(root, name), code, 'utf8');
    }
    const run = (name: string) => {
      const proc = spawnSync(PYTHON_BIN!, [join(root, name)], {encoding: 'utf8'});
      return {stdout: proc.stdout ?? '', exitCode: proc.status ?? -1};
    };

    const negative: Array<{name: string; reason: string; truncated?: boolean}> = [
      {name: 'query_log_bracket.py', reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
      {name: 'query_log_params.py', reason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
      {name: 'query_fail_retry_log.py', reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
      {name: 'query_truncated_tail.py', reason: 'QUERY_OUTPUT_TRUNCATED', truncated: true},
    ];
    for (const item of negative) {
      const proc = run(item.name);
      assert.equal(proc.exitCode, 0);
      const cls = classifyBothStructures(`${PYTHON_BIN} ${item.name}`, proc.stdout,
        {outputTruncated: item.truncated});
      assert.equal(cls.isQuery, false, `真实 Python 输出 ${item.name} 不得采纳`);
      assert.equal(cls.reason, item.reason, `真实 Python 输出 ${item.name} 原因码不符`);
      for (const useStateOutput of [false, true]) {
        const result = await runFullScenario({
          name: 'r3-realpy-' + item.name + (useStateOutput ? '-out' : '-content'),
          answer: FAIL_ANSWER,
          parts: [{name: 'bash', id: 'realpy-' + item.name,
            input: {command: `${PYTHON_BIN} ${item.name}`}, text: proc.stdout,
            ...(item.truncated ? {outputTruncated: true} : {}),
            ...(useStateOutput ? {useStateOutput: true} : {})}],
        });
        assertUnknown(result, item.reason);
      }
    }

    for (const name of ['query_retry_ok.py', 'query_ok.py']) {
      const proc = run(name);
      assert.equal(classifyBothStructures(`${PYTHON_BIN} ${name}`, proc.stdout).isQuery, true);
      assertSucceeded(await runFullScenario({
        name: 'r3-realpy-' + name, answer: '已完成排查，未查询到匹配报文。',
        parts: [{name: 'bash', id: 'realpy-' + name,
          input: {command: `${PYTHON_BIN} ${name}`}, text: proc.stdout}],
      }));
    }
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('真实 Bash 复合命令：查询脚本失败/无输出时清理脚本与 echo 成功均不得翻转任务', async t => {
  if (!PYTHON_BIN || !BASH_BIN) {
    t.skip('本机缺少 Python 或 bash，真实 Bash 复合命令子进程验证未执行');
    return;
  }
  const rootSync = mkdtempSync(join(tmpdir(), 'inst-r14-r3-bash-'));
  try {
    const queryFail = join(rootSync, 'query_message.py');
    const querySilent = join(rootSync, 'query_silent.py');
    const queryOk = join(rootSync, 'query_data.py');
    const cleanup = join(rootSync, 'cleanup.py');
    await writeFile(queryFail, 'import json\nprint(json.dumps({"success": False}))\n', 'utf8');
    await writeFile(querySilent, 'pass\n', 'utf8');
    await writeFile(queryOk,
      'import json\nprint(json.dumps({"success": False}))\nprint(json.dumps({"success": True, "records": [{"id": 1}]}))\n',
      'utf8');
    const queryNormal = join(rootSync, 'query_normal.py');
    await writeFile(queryNormal,
      'import json\nprint(json.dumps({"records": [{"id": "M9"}]}))\n', 'utf8');
    await writeFile(cleanup, 'import json\nprint(json.dumps({"success": True}))\n', 'utf8');

    const exec = (cmd: string) => {
      const proc = spawnSync(BASH_BIN!, ['-c', cmd], {encoding: 'utf8', cwd: rootSync});
      return {stdout: (proc.stdout ?? '').trim(), exitCode: proc.status ?? -1};
    };
    const cases: Array<{name: string; cmd: string; expectStatus: 'UNKNOWN' | 'SUCCEEDED';
      reason?: string}> = [
      {name: 'query-fail-cleanup-ok',
        cmd: `${PYTHON_BIN} query_message.py; ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {name: 'query-silent-cleanup-ok',
        cmd: `${PYTHON_BIN} query_silent.py; ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {name: 'query-fail-echo-text',
        cmd: `${PYTHON_BIN} query_message.py; echo done`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
      {name: 'query-fail-echo-json',
        cmd: `${PYTHON_BIN} query_message.py; echo '{"success":true}'`,
        expectStatus: 'UNKNOWN', reason: 'QUERY_COMMAND_OUTPUT_AMBIGUOUS'},
      {name: 'single-internal-retry', cmd: `${PYTHON_BIN} query_data.py`,
        expectStatus: 'SUCCEEDED'},
      {name: 'single-normal-data', cmd: `${PYTHON_BIN} query_normal.py`,
        expectStatus: 'SUCCEEDED'},
      {name: 'cd-single', cmd: `cd "${rootSync}" && ${PYTHON_BIN} query_data.py`,
        expectStatus: 'SUCCEEDED'},
    ];
    for (const item of cases) {
      const proc = exec(item.cmd);
      assert.equal(proc.exitCode, 0, `${item.name} 复合命令进程退出码应为 0`);
      const result = await runFullScenario({
        name: 'r3-bash-' + item.name,
        answer: item.expectStatus === 'SUCCEEDED' ? '已完成排查，找到 1 条异常报文。' : FAIL_ANSWER,
        parts: [{name: 'bash', id: 'r3-bash-' + item.name,
          input: {command: item.cmd}, text: proc.stdout, exitCode: proc.exitCode}],
      });
      if (item.expectStatus === 'UNKNOWN') {
        assertUnknown(result, item.reason);
      } else {
        assertSucceeded(result);
      }
    }
  } finally {
    rmSync(rootSync, {recursive: true, force: true});
  }
});
