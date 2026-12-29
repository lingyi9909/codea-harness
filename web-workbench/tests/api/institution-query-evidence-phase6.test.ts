/**
 * R14 第六轮独立审核专项测试（E01–E10，基线 f9f17b95）。
 *
 * 覆盖：
 * 1. R14-6.1 统一四类命令来源判定（已识别查询脚本 / 中性包装 / 纯 stdin 过滤器 / 无法证明）；
 * 2. grep -e 显式表达式后的文件操作数、多级管道、单个 & 连接符、动态变量与命令替换回显；
 * 3. 同一请求 msgSn=000123 与历史数据 msgSn=OTHER 明确区分来源；
 * 4. 模型回答「未查询到匹配报文」与「找到 1 条异常报文」两种情况均不得凭回答产生成功证据；
 * 5. state.output 与 state.content[].text 双结构、真实状态机 + InstitutionTaskStore + SQLite 落库、
 *    七字段诊断、evidenceCount、错误码、忽略原因与 promptCount=1；
 * 6. 真实 Python / Bash 子进程与执行标记文件、stderr、stdout 与执行顺序核验。
 *
 * 环境边界：本机无 pwsh/cmd，PowerShell 与 CMD 文本仅做分类/集成验证，不伪称实机执行。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync, type SpawnSyncReturns} from 'node:child_process';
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
const AMBIGUOUS = 'QUERY_COMMAND_OUTPUT_AMBIGUOUS';
const FAIL_ANSWER = '已完成排查，未查询到匹配报文。';
const SUCCESS_ANSWER = '已完成排查，找到 1 条异常报文。';
const OTHER_RESULT = '{"success":true,"records":[{"msgSn":"OTHER"}]}';
const CURRENT_RESULT = '{"success":true,"records":[{"msgSn":"000123"}]}';

type ECase = {
  id: string;
  command: string;
  output: string;
  expectStatus: 'SUCCEEDED' | 'UNKNOWN';
  expectedReason?: string;
};

/** E01–E10：历史文件 msgSn=OTHER 与本次请求 msgSn=000123 严格区分。 */
const E_CASES: ECase[] = [
  {id: 'E01', command: 'python3 query_message.py | grep -e success previous.json',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'E02', command: 'python3 query_message.py | grep -e success previous.json | head -n 1',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'E03', command: 'python3 query_message.py & python3 cleanup.py',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'E04', command: 'python3 query_message.py; echo "$PREVIOUS"',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'E05', command: 'python3 query_message.py; echo "$(cat previous.json)"',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'E06', command: 'python3 query_message.py | grep -e success',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'E07', command: 'python3 query_message.py 2>&1',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'E08', command: '& python scripts\\query_message.py',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'E09', command: 'python3 query_message.py; echo done',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'E10', command: 'python3 query_message.py; python3 cleanup.py',
    output: '{"success":false}\n' + OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
];

function classifyBothStructures(command: string, text: string) {
  const base: ToolSpec = {name: 'bash', id: 'call-both', input: {command}, text};
  const byContent = classifyToolObservation(observationFromToolPart(toToolPart(base), 'SNAPSHOT'), POLICY);
  const byOutput = classifyToolObservation(
    observationFromToolPart(toToolPart({...base, useStateOutput: true}), 'SNAPSHOT'), POLICY);
  assert.deepEqual(byOutput, byContent, 'state.output 与 state.content[].text 分类必须一致');
  return byContent;
}

function assertScenarioOutcome(result: FullScenarioResult, item: ECase) {
  assert.equal(result.status, item.expectStatus,
    `${item.id} 终态不符，实际诊断 ${JSON.stringify(result.diag)}`);
  assert.equal(result.errorCode, item.expectStatus === 'UNKNOWN'
    ? 'INSTITUTION_RESULT_UNVERIFIED' : null, `${item.id} 错误码不符`);
  assert.equal(result.promptCount, 1, `${item.id} 证据不足或成功均不得重投 Prompt`);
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
    assert.equal(detail.includes(item.output), false, `${item.id} 不得落库完整 stdout`);
    assert.equal(detail.includes('query_message.py'), false, `${item.id} 不得落库命令参数`);
    assert.equal(detail.includes('000123'), false, `${item.id} 不得落库业务报文编号`);
  }
}

async function runCase(item: ECase, useStateOutput: boolean, answer: string,
  suffix = ''): Promise<FullScenarioResult> {
  return runFullScenario({
    name: 'r6-' + item.id + (useStateOutput ? '-out' : '-content') + suffix,
    answer,
    parts: [{name: 'bash', id: 'r6-' + item.id, input: {command: item.command},
      text: item.output, useStateOutput}],
  });
}

// ---------------------------------------------------------------------------
// A. 来源判定与过滤器参数语义单测
// ---------------------------------------------------------------------------

test('E01–E10 分类器：state.output 与 state.content[].text 判定一致', () => {
  for (const item of E_CASES) {
    const result = classifyBothStructures(item.command, item.output);
    assert.equal(result.isQuery, item.expectStatus === 'SUCCEEDED', `${item.id} 分类器判定不符`);
    if (item.expectedReason) {
      assert.equal(result.reason, item.expectedReason, `${item.id} 原因码不符`);
    }
  }
});

test('R14-6.1 过滤器参数语义：显式 -e 后禁止文件操作数，未知/文件选项与多级管道保守拒绝', () => {
  for (const command of [
    'python3 query_message.py | grep -e success previous.json',
    'python3 query_message.py | grep --regexp=success previous.json',
    'python3 query_message.py | grep -f patterns.txt',
    'python3 query_message.py | grep success previous.json',
    'python3 query_message.py | head -n 1 previous.json',
    'python3 query_message.py | Select-String -Path previous.json -Pattern success',
    'python3 query_message.py | grep -e success previous.json | head -n 1',
    'python3 query_message.py | cat previous.json | head -n 1',
  ]) {
    const cls = classifyBothStructures(command, OTHER_RESULT);
    assert.equal(cls.isQuery, false, command);
    assert.equal(cls.reason, AMBIGUOUS, command);
  }
  for (const command of [
    'python3 query_message.py | grep -e success',
    'python3 query_message.py | grep -e success | head -n 1',
    'python3 query_message.py | grep success',
    'python3 query_message.py | head -20',
    'python3 query_message.py 2>&1 | grep -e 000123',
    'python scripts\\query_message.py | Select-Object -First 20',
    'python scripts\\query_message.py | Select-String -Pattern 000123',
  ]) {
    assert.equal(classifyBothStructures(command, CURRENT_RESULT).isQuery, true, command);
  }
});

test('R14-6.1 单 & 与动态回显：区分调用运算符/重定向与 Bash/CMD/PowerShell 动态来源', () => {
  for (const command of [
    'python3 query_message.py & python3 cleanup.py',
    'cd scripts & python3 query_message.py',
    'python3 query_message.py &',
    'python3 query_message.py; echo "$PREVIOUS"',
    'python3 query_message.py; echo ${PREVIOUS}',
    'python3 query_message.py; echo "$(cat previous.json)"',
    'python3 query_message.py; echo `cat previous.json`',
    'python3 query_message.py; echo %PREVIOUS%',
    'python3 query_message.py; echo !PREVIOUS!',
    'python3 query_message.py; Write-Output $env:PREVIOUS',
    'python3 query_message.py; Write-Host "$PREVIOUS"',
    'python3 query_message.py; Write-Output ("未查询到匹配报文")',
  ]) {
    const cls = classifyBothStructures(command, OTHER_RESULT);
    assert.equal(cls.isQuery, false, command);
    assert.equal(cls.reason, AMBIGUOUS, command);
  }
  for (const command of [
    'python3 query_message.py 2>&1',
    'python3 query_message.py 1>&2 | grep -e 000123',
    '& python scripts\\query_message.py',
    'cd scripts; & python scripts\\query_message.py',
    'python3 query_message.py; echo done',
  ]) {
    assert.equal(classifyBothStructures(command, CURRENT_RESULT).isQuery, true, command);
  }
});

// ---------------------------------------------------------------------------
// B. 完整任务状态机 + SQLite 落库：两种模型回答 × 两种 OpenCode 输出结构
// ---------------------------------------------------------------------------

test('集成 E01–E10：双模型回答与双 OpenCode 结构均不得凭回答产生成功证据', async () => {
  for (const item of E_CASES) {
    for (const answer of [FAIL_ANSWER, SUCCESS_ANSWER]) {
      for (const useStateOutput of [false, true]) {
        const suffix = (answer === FAIL_ANSWER ? '-fail-ans' : '-ok-ans');
        assertScenarioOutcome(await runCase(item, useStateOutput, answer, suffix), item);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// C. 真实 Python 与 Bash 进程验证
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

test('真实 Python/Bash 子进程：E01–E07/E09/E10 来源区分与执行标记核验', async t => {
  if (!PYTHON_BIN || !BASH_BIN) {
    t.skip('本机缺少 Python 或 bash，真实 Bash 子进程验证未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r6-bash-'));
  try {
    const marker = (name: string, body: string) =>
      `open('markers.log','a').write('${name}\\n')\n${body}\n`;
    await writeFile(join(root, 'query_message.py'), marker('QUERY', 'pass'), 'utf8');
    await writeFile(join(root, 'query_fail.py'),
      marker('QUERY', 'import json\nprint(json.dumps({"success": False}))'), 'utf8');
    await writeFile(join(root, 'query_current.py'),
      marker('QUERY', `import json\nprint(json.dumps({"success": True, "records": [{"msgSn": "000123"}]}))`),
      'utf8');
    await writeFile(join(root, 'cleanup.py'),
      marker('CLEANUP', `import json\nprint(json.dumps({"success": True, "records": [{"msgSn": "OTHER"}]}))`),
      'utf8');
    await writeFile(join(root, 'previous.json'), OTHER_RESULT + '\n', 'utf8');

    const cases: Array<{id: string; cmd: string; expectStatus: 'SUCCEEDED' | 'UNKNOWN';
      reason?: string; expectedStdout: string; expectedMarkers: string[]; env?: NodeJS.ProcessEnv}> = [
      {id: 'E01', cmd: `${PYTHON_BIN} query_message.py | grep -e success previous.json`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS, expectedStdout: OTHER_RESULT,
        expectedMarkers: ['QUERY']},
      {id: 'E02', cmd: `${PYTHON_BIN} query_message.py | grep -e success previous.json | head -n 1`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS, expectedStdout: OTHER_RESULT,
        expectedMarkers: ['QUERY']},
      {id: 'E03', cmd: `${PYTHON_BIN} query_message.py & ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '{"success": true, "records": [{"msgSn": "OTHER"}]}',
        expectedMarkers: ['QUERY', 'CLEANUP']},
      {id: 'E04', cmd: `${PYTHON_BIN} query_message.py; echo "$PREVIOUS"`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS, expectedStdout: OTHER_RESULT,
        expectedMarkers: ['QUERY'], env: {PREVIOUS: OTHER_RESULT}},
      {id: 'E05', cmd: `${PYTHON_BIN} query_message.py; echo "$(cat previous.json)"`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS, expectedStdout: OTHER_RESULT,
        expectedMarkers: ['QUERY']},
      {id: 'E06', cmd: `${PYTHON_BIN} query_current.py | grep -e success`,
        expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "000123"}]}',
        expectedMarkers: ['QUERY']},
      {id: 'E07', cmd: `${PYTHON_BIN} query_current.py 2>&1`,
        expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "000123"}]}',
        expectedMarkers: ['QUERY']},
      {id: 'E09', cmd: `${PYTHON_BIN} query_current.py; echo done`,
        expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "000123"}]}\ndone',
        expectedMarkers: ['QUERY']},
      {id: 'E10', cmd: `${PYTHON_BIN} query_fail.py; ${PYTHON_BIN} cleanup.py`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: '{"success": false}\n{"success": true, "records": [{"msgSn": "OTHER"}]}',
        expectedMarkers: ['QUERY', 'CLEANUP']},
    ];
    for (const item of cases) {
      rmSync(join(root, 'markers.log'), {force: true});
      const proc: SpawnSyncReturns<string> = spawnSync(BASH_BIN!, ['-c', item.cmd], {
        encoding: 'utf8', cwd: root, env: {...process.env, ...(item.env ?? {})},
      });
      const stdout = (proc.stdout ?? '').replace(/\r\n/g, '\n').trim();
      assert.equal(proc.status, 0, `${item.id} 真实 Bash 进程退出码应为 0`);
      assert.equal(proc.stderr ?? '', '', `${item.id} 真实 Bash stderr 应为空`);
      assert.equal(stdout, item.expectedStdout, `${item.id} 实际 stdout 与预期不符`);
      const markers = (await readFile(join(root, 'markers.log'), 'utf8')).trim().split(/\r?\n/);
      // E03 使用 Bash 单 `&` 后台执行，两个脚本并发启动，只断言两者确实执行，不依赖到达顺序。
      if (item.id === 'E03') {
        assert.deepEqual([...markers].sort(), [...item.expectedMarkers].sort(),
          'E03 后台与前台脚本均应实际执行');
      } else {
        assert.deepEqual(markers, item.expectedMarkers, `${item.id} 目标脚本执行标记与顺序不符`);
      }

      const scenario: ECase = {
        id: 'realbash-' + item.id, command: item.cmd, output: stdout,
        expectStatus: item.expectStatus, expectedReason: item.reason,
      };
      for (const answer of [FAIL_ANSWER, SUCCESS_ANSWER]) {
        for (const useStateOutput of [false, true]) {
          const cls = classifyBothStructures(scenario.command, stdout);
          assert.equal(cls.isQuery, item.expectStatus === 'SUCCEEDED', `${item.id} 分类器不符`);
          assertScenarioOutcome(await runCase(scenario, useStateOutput, answer, '-real'), scenario);
        }
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
