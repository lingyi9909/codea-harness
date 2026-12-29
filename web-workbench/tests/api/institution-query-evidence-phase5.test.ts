/**
 * R14 第五轮独立审核专项测试（C01–C10 / D01–D08，基线 1da4ac18）。
 *
 * 覆盖：
 * 1. R14-6.1：引号外 LF/CRLF 独立命令切分、续行/引号内换行区分、复杂语法保守处理；
 * 2. R14-6.1：统一管道输出来源规则，仅上游为查询脚本且下游为纯 stdin 过滤器时归属明确；
 * 3. R14-4.2：截断判定只依据最后一个有效执行契约/业务结果位置，忽略普通日志 JSON 与步骤 JSON；
 * 4. 两种 OpenCode 工具输出结构（state.output 与 state.content[].text）一致性；
 * 5. 真实 InstitutionIntegration + InstitutionTaskStore + SQLite 落库 + 七字段证据诊断 +
 *    禁止重投 Prompt + 原始事件零 stdout/命令参数泄漏；
 * 6. 真实 Python 子进程与真实 Bash 复合命令执行（含 LF 换行与 CRLF 平台语义区分）。
 *
 * 环境边界：本机无 pwsh/cmd，PowerShell/CMD 命令仅做工具分类/集成验证，不伪称实机执行；
 * CRLF 作为 Windows 换行语义由解析器专项与 Windows CI 的 pwsh/cmd 步骤分别实测。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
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
const AMBIGUOUS = 'QUERY_COMMAND_OUTPUT_AMBIGUOUS';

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

/** C01–C10：复合命令换行分隔与管道输出来源归属。 */
const C_CASES: ScenarioCase[] = [
  {id: 'C01', command: 'python3 query_message.py\npython3 cleanup.py',
    output: '{"success":false}\n{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C02', command: 'python3 query_message.py\r\npython3 cleanup.py',
    output: '{"success":false}\n{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C03', command: 'python3 query_silent.py\npython3 cleanup.py',
    output: '{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C04', command: 'python3 query_silent.py | cat previous.json',
    output: '{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C05', command: 'python3 query_silent.py | head -n 1 previous.json',
    output: '{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C06', command: 'python3 query_silent.py | echo 未查询到匹配报文',
    output: 'INFO connecting...\n未查询到匹配报文', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C07', command: 'python3 query_message.py | head -20',
    output: '{"success":true,"records":[{"msgSn":"M7"}]}', expectStatus: 'SUCCEEDED', exitCode: 0},
  {id: 'C08', command: 'python scripts\\query_silent.py | Get-Content -Path previous.json',
    output: '{"success":true}', expectStatus: 'UNKNOWN',
    expectedReason: AMBIGUOUS, exitCode: 0},
  {id: 'C09', command: 'python scripts\\query_message.py | Select-Object -First 20',
    output: '{"success":true,"records":[{"msgSn":"M9"}]}', expectStatus: 'SUCCEEDED', exitCode: 0},
  {id: 'C10', command: QUERY_CMD,
    output: '{"success":true,"records":[{"msgSn":"M10"}]}', expectStatus: 'SUCCEEDED', exitCode: 0},
];

/** D01–D08：截断结果与有效业务结果位置关系。 */
const D_CASES: ScenarioCase[] = [
  {id: 'D01', command: QUERY_CMD,
    output: '{"success":true}\n... (output truncated)\nINFO retry [2]',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
  {id: 'D02', command: QUERY_CMD,
    output: '{"success":true}\n... (output truncated)\n{"step":2,"op":"retry"}',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
  {id: 'D03', command: QUERY_CMD,
    output: '{"success":true}\n... (output truncated)\nINFO parameters: []',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
  {id: 'D04', command: QUERY_CMD,
    output: '{"success":true}\n... (output truncated)\nINFO retrying\n... (output truncated)\nINFO retry [3]',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
  {id: 'D05', command: QUERY_CMD,
    output: '{"success":true}\n... (output truncated)\n{"success":true,"records":[{"msgSn":"M5"}]}',
    expectStatus: 'SUCCEEDED'},
  {id: 'D06', command: QUERY_CMD,
    output: '{"success":true}\n... (output truncated)\n{"success":false}',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
  {id: 'D07', command: QUERY_CMD,
    output: '{"success":true}\nINFO retrying attempt 2',
    expectStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED', outputTruncated: true},
  {id: 'D08', command: QUERY_CMD,
    output: '{"success":true,"records":[{"msgSn":"M8"}]}', expectStatus: 'SUCCEEDED'},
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
  for (const detail of result.rawEventDetails) {
    if (item.output.length >= 8 && item.output.length < 200) {
      assert.equal(detail.includes(item.output), false, `${item.id} 不得落库完整 stdout`);
    }
    assert.equal(detail.includes('query_message.py'), false, `${item.id} 不得落库命令参数`);
  }
}

async function runCase(item: ScenarioCase, useStateOutput: boolean): Promise<FullScenarioResult> {
  return runFullScenario({
    name: 'r5-' + item.id + (useStateOutput ? '-out' : '-content'),
    answer: item.expectStatus === 'SUCCEEDED' ? SUCCESS_ANSWER : FAIL_ANSWER,
    parts: [{name: 'bash', id: 'r5-' + item.id, input: {command: item.command},
      text: item.output,
      ...(item.outputTruncated ? {outputTruncated: true} : {}),
      ...(item.exitCode !== undefined ? {exitCode: item.exitCode} : {}),
      useStateOutput}],
  });
}

// ---------------------------------------------------------------------------
// A. 解析器与过滤器语义单测
// ---------------------------------------------------------------------------

test('R14-6.1 换行解析：引号内换行与合法续行不切分，引号外 LF/CRLF 切分为独立命令', () => {
  const okOutput = '{"success":true,"records":[{"msgSn":"M1"}]}';
  // 引号内多行参数不产生额外命令
  assert.equal(classifyBothStructures(
    'python3 query_message.py --note "line1\nline2\nline3"', okOutput).isQuery, true);
  assert.equal(classifyBothStructures(
    "python3 query_message.py --note 'line1\r\nline2'", okOutput).isQuery, true);
  // Bash/PowerShell/CMD 合法续行不切分
  assert.equal(classifyBothStructures('python3 \\\nquery_message.py', okOutput).isQuery, true);
  assert.equal(classifyBothStructures('python3 `\r\nquery_message.py', okOutput).isQuery, true);
  assert.equal(classifyBothStructures('python3 ^\r\nquery_message.py', okOutput).isQuery, true);
  // 条件符/管道后的换行属于续行而非独立命令
  assert.equal(classifyBothStructures('cd scripts && \npython3 query_message.py', okOutput).isQuery, true);
  // 引号外独立命令无论 LF/CRLF 均纳入输出归属门
  for (const sep of ['\n', '\r\n']) {
    const cls = classifyBothStructures(`python3 query_message.py${sep}python3 cleanup.py`,
      '{"success":false}\n{"success":true}');
    assert.equal(cls.isQuery, false);
    assert.equal(cls.reason, AMBIGUOUS);
  }
});

test('R14-6.1 复杂语法保守处理：here-doc、控制流块与未闭合引号不得采纳', () => {
  const okOutput = '{"success":true,"records":[{"msgSn":"M1"}]}';
  for (const cmd of [
    "python3 query_message.py <<'EOF'\n{\"success\":true}\nEOF",
    'if true; then python3 query_message.py; fi',
    'python3 query_message.py --note "unclosed\n',
  ]) {
    const cls = classifyBothStructures(cmd, okOutput);
    assert.equal(cls.isQuery, false, cmd);
    assert.equal(cls.reason, AMBIGUOUS, cmd);
  }
});

test('R14-6.1 统一管道来源规则：仅纯 stdin 过滤器中性，独立文件与回显一律拒绝', () => {
  const okOutput = '{"success":true,"records":[{"msgSn":"M1"}]}';
  for (const cmd of [
    'python3 query_message.py | head -20',
    'python3 query_message.py | head -n 20',
    'python3 query_message.py | cat',
    'python3 query_message.py | grep msgSn',
    'python scripts\\query_message.py | Select-Object -First 20',
    'python scripts\\query_message.py | Select-String -Pattern msgSn',
  ]) {
    assert.equal(classifyBothStructures(cmd, okOutput).isQuery, true, cmd);
  }
  for (const cmd of [
    'python3 query_silent.py | cat previous.json',
    'python3 query_silent.py | head -n 1 previous.json',
    'python3 query_silent.py | echo 未查询到匹配报文',
    'python3 query_silent.py | Write-Output \'{"success":true}\'',
    'python3 query_silent.py | Get-Content previous.json',
    'python scripts\\query_silent.py | Get-Content -Path previous.json',
    'python3 query_silent.py | cat previous.json | head -20',
  ]) {
    const cls = classifyBothStructures(cmd, 'INFO connecting...\n{"success":true}');
    assert.equal(cls.isQuery, false, cmd);
    assert.equal(cls.reason, AMBIGUOUS, cmd);
  }
});

test('R14-4.2 有效结果边界：普通日志 JSON/步骤 JSON 不更新边界，最后一次截断优先', () => {
  assert.equal(classifyBothStructures(QUERY_CMD,
    '{"success":true}\n... (output truncated)\n{"step":2,"status":"pending"}').isQuery, false);
  const multiMarker = '{"success":true}\n... (output truncated)\n{"success":true,"records":[{"msgSn":"M1"}]}\n' +
    '... (output truncated)\nINFO parameters: []';
  const cls = classifyBothStructures(QUERY_CMD, multiMarker);
  assert.equal(cls.isQuery, false);
  assert.equal(cls.reason, 'QUERY_OUTPUT_TRUNCATED');
});

// ---------------------------------------------------------------------------
// B. 分类器双结构核验（C01–C10 / D01–D08）
// ---------------------------------------------------------------------------

test('C01–C10 / D01–D08 分类器：state.output 与 state.content[].text 判定一致', () => {
  for (const item of [...C_CASES, ...D_CASES]) {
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

test('集成 C01–C10：真实状态机与 SQLite 落库，双 OpenCode 结构均符合预期', async () => {
  for (const item of C_CASES) {
    for (const useStateOutput of [false, true]) {
      assertScenarioOutcome(await runCase(item, useStateOutput), item);
    }
  }
});

test('集成 D01–D08：真实状态机与 SQLite 落库，双 OpenCode 结构均符合预期', async () => {
  for (const item of D_CASES) {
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

test('真实 Python 进程输出：D01–D08 输出契约驱动完整任务链路', async t => {
  if (!PYTHON_BIN) {
    t.skip('本机未找到 Python 解释器，真实 Python 子进程用例未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r5-py-'));
  try {
    const scripts: Record<string, string> = {
      'query_d01.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("... (output truncated)")\nprint("INFO retry [2]")\n',
      'query_d02.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("... (output truncated)")\nprint(json.dumps({"step": 2, "op": "retry"}))\n',
      'query_d03.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("... (output truncated)")\nprint("INFO parameters: []")\n',
      'query_d04.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("... (output truncated)")\nprint("INFO retrying")\n' +
        'print("... (output truncated)")\nprint("INFO retry [3]")\n',
      'query_d05.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("... (output truncated)")\n' +
        'print(json.dumps({"success": True, "records": [{"msgSn": "M5"}]}))\n',
      'query_d06.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("... (output truncated)")\nprint(json.dumps({"success": False}))\n',
      'query_d07.py': 'import json\nprint(json.dumps({"success": True}))\n' +
        'print("INFO retrying attempt 2")\n',
      'query_d08.py': 'import json\nprint(json.dumps({"success": True, "records": [{"msgSn": "M8"}]}))\n',
    };
    for (const [name, code] of Object.entries(scripts)) {
      await writeFile(join(root, name), code, 'utf8');
    }
    const run = (name: string) => {
      const proc = spawnSync(PYTHON_BIN!, [join(root, name)], {encoding: 'utf8'});
      return {stdout: proc.stdout ?? '', exitCode: proc.status ?? -1};
    };
    for (const item of D_CASES) {
      const script = `query_${item.id.toLowerCase()}.py`;
      const proc = run(script);
      assert.equal(proc.exitCode, 0, `${item.id} 真实 Python 进程退出码应为 0`);
      for (const useStateOutput of [false, true]) {
        const scenario: ScenarioCase = {
          ...item, command: `${PYTHON_BIN} ${script}`, output: proc.stdout,
          outputTruncated: item.outputTruncated, exitCode: proc.exitCode, useStateOutput,
        };
        assert.equal(classifyBothStructures(scenario.command, scenario.output, {
          outputTruncated: scenario.outputTruncated, exitCode: scenario.exitCode,
        }).isQuery, item.expectStatus === 'SUCCEEDED', `${item.id} 分类器不符`);
        assertScenarioOutcome(await runCase(scenario, useStateOutput), scenario);
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('真实 Bash 复合命令：C01/C03–C07/C10 换行命令与管道输出归属驱动完整任务链路', async t => {
  if (!PYTHON_BIN || !BASH_BIN) {
    t.skip('本机缺少 Python 或 bash，真实 Bash 复合命令子进程验证未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r5-bash-'));
  try {
    // 每个脚本写入独立执行标记，确保复合命令中的目标脚本确实按预期执行（不依赖退出码 0 假象）。
    const markerScript = (name: string, stdout: string) =>
      `import json\nopen('markers.log','a').write('${name}\\n')\nprint(${stdout})\n`;
    await writeFile(join(root, 'query_message.py'),
      markerScript('QUERY', 'json.dumps({"success": False})'), 'utf8');
    await writeFile(join(root, 'query_success.py'),
      markerScript('QUERY', 'json.dumps({"success": True, "records": [{"msgSn": "M7"}]})'), 'utf8');
    await writeFile(join(root, 'query_silent.py'),
      "open('markers.log','a').write('QUERY\\n')\n", 'utf8');
    await writeFile(join(root, 'cleanup.py'),
      markerScript('CLEANUP', 'json.dumps({"success": True})'), 'utf8');
    await writeFile(join(root, 'previous.json'), '{"success":true,"records":[{"msgSn":"OLD"}]}\n', 'utf8');

    const exec = (cmd: string) => {
      const proc = spawnSync(BASH_BIN!, ['-c', cmd], {encoding: 'utf8', cwd: root});
      return {
        // Windows Python 默认输出 CRLF；普通 stdout 文本比较统一规范化换行符，不掩盖真实执行内容。
        stdout: (proc.stdout ?? '').replace(/\r\n/g, '\n').trim(),
        stderr: proc.stderr ?? '',
        exitCode: proc.status ?? -1,
      };
    };
    const cases: Array<{id: string; cmd: string; expectStatus: 'SUCCEEDED' | 'UNKNOWN';
      reason?: string; expectedStdout: string; expectedMarkers: string[]}> = [
      {id: 'C01', cmd: `${PYTHON_BIN} query_message.py\n${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '{"success": false}\n{"success": true}', expectedMarkers: ['QUERY', 'CLEANUP']},
      {id: 'C03', cmd: `${PYTHON_BIN} query_silent.py\n${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '{"success": true}', expectedMarkers: ['QUERY', 'CLEANUP']},
      {id: 'C04', cmd: `${PYTHON_BIN} query_silent.py | cat previous.json`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '{"success":true,"records":[{"msgSn":"OLD"}]}', expectedMarkers: ['QUERY']},
      {id: 'C05', cmd: `${PYTHON_BIN} query_silent.py | head -n 1 previous.json`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '{"success":true,"records":[{"msgSn":"OLD"}]}', expectedMarkers: ['QUERY']},
      {id: 'C06', cmd: `${PYTHON_BIN} query_silent.py | echo 未查询到匹配报文`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '未查询到匹配报文', expectedMarkers: ['QUERY']},
      {id: 'C07', cmd: `${PYTHON_BIN} query_success.py | head -20`, expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "M7"}]}', expectedMarkers: ['QUERY']},
      {id: 'C10', cmd: `${PYTHON_BIN} query_success.py`, expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "M7"}]}', expectedMarkers: ['QUERY']},
    ];
    for (const item of cases) {
      rmSync(join(root, 'markers.log'), {force: true});
      const proc = exec(item.cmd);
      assert.equal(proc.exitCode, 0, `${item.id} 真实 Bash 进程退出码应为 0`);
      assert.equal(proc.stderr, '', `${item.id} 真实 Bash stderr 应为空，实际 ${proc.stderr}`);
      assert.equal(proc.stdout, item.expectedStdout, `${item.id} 实际 stdout 与预期不符`);
      const markers = (await readFile(join(root, 'markers.log'), 'utf8')).trim().split(/\r?\n/);
      assert.deepEqual(markers, item.expectedMarkers, `${item.id} 目标脚本执行顺序不符`);
      for (const useStateOutput of [false, true]) {
        const scenario: ScenarioCase = {
          id: 'realbash-' + item.id + (useStateOutput ? '-out' : '-content'),
          command: item.cmd, output: proc.stdout,
          expectStatus: item.expectStatus, expectedReason: item.reason,
          exitCode: proc.exitCode, useStateOutput,
        };
        assertScenarioOutcome(await runCase(scenario, useStateOutput), scenario);
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('真实 Bash 原始 CRLF 语义核验：与 Windows PowerShell/CMD 换行语义分别对待', async t => {
  if (!PYTHON_BIN || !BASH_BIN) {
    t.skip('本机缺少 Python 或 bash，真实 Bash CRLF 语义验证未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r5-bash-crlf-'));
  try {
    await writeFile(join(root, 'query_message.py'),
      "open('markers.log','a').write('QUERY\\n')\nimport json\nprint(json.dumps({'success': False}))\n", 'utf8');
    await writeFile(join(root, 'cleanup.py'),
      "open('markers.log','a').write('CLEANUP\\n')\nimport json\nprint(json.dumps({'success': True}))\n", 'utf8');
    const cmd = `${PYTHON_BIN} query_message.py\r\n${PYTHON_BIN} cleanup.py`;
    const proc = spawnSync(BASH_BIN!, ['-c', cmd], {encoding: 'utf8', cwd: root});
    const stdout = (proc.stdout ?? '').replace(/\r\n/g, '\n').trim();
    const stderr = proc.stderr ?? '';
    const markers = (await readFile(join(root, 'markers.log'), 'utf8')).trim().split(/\r?\n/);
    assert.equal(proc.status, 0);
    if (process.platform === 'win32') {
      // Windows Git Bash / MSYS2 会把原始 CRLF 视作行分隔，两个脚本均实际执行并合并输出。
      assert.deepEqual(markers, ['QUERY', 'CLEANUP'], 'Windows Git Bash 原始 CRLF 下两个脚本均应执行');
      assert.equal(stderr, '', 'Windows Git Bash 原始 CRLF 不应产生 stderr 报错');
      assert.equal(stdout, '{"success": false}\n{"success": true}');
    } else {
      // POSIX Bash -c 原始字符串中的 \r 属于文件名而非命令分隔符：第一个脚本未执行，退出码仍可能为 0。
      // 因此不得将 C02 的 POSIX Bash 原始 CRLF 结果描述成 PowerShell/CMD 的真实执行结果。
      assert.deepEqual(markers, ['CLEANUP'], 'POSIX Bash 原始 CRLF 下第一个脚本并未执行');
      assert.notEqual(stderr, '', 'POSIX Bash 原始 CRLF 应产生 stderr 错误提示');
      assert.equal(stdout, '{"success": true}');
    }
    assert.equal(classifyBothStructures(cmd, stdout).reason, AMBIGUOUS,
      '解析器按 CRLF 独立命令保守拒绝归属，不采纳仅来自 cleanup 的成功输出');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
