/**
 * R14 第七轮定向整改专项测试（F01–F10，审核基线 3b7cf9e6）。
 *
 * 新旧版本对照（本轮修复的两处代码回归）：
 * - 旧版 findPythonScriptArgument() 遍历全部 token 搜索 Python 解释器，
 *   导致 `cat previous.json # python3 query_message.py` 与
 *   `echo python3 query_message.py 未查询到匹配报文` 被误判为查询脚本执行；
 *   新版 resolveCommandEntry() 仅从实际命令入口（允许前导环境变量赋值与 PowerShell 调用运算符）
 *   解析解释器与脚本参数，且在 parseShellCommand() 中正确处理词首 `#` 注释，
 *   同类回归在 F01–F03、E01–E10、C01–C10 中均无复现。
 * - 旧版将 grep --color/--colour 列为必填值选项，误把后续文件操作数当筛选表达式；
 *   新版显式区分无值开关、必填值选项、可选值选项与筛选表达式，非必需可选值选项直接移出白名单，
 *   F04–F05 与 E01–E02、C04–C05 均保守拒绝。
 *
 * 覆盖：
 * 1. 实际命令入口识别（注释、回显、普通参数、配置前缀均不得绕过入口判断）；
 * 2. 过滤器可选参数不消费下一个 token，其他过滤器同语义审计；
 * 3. F01–F10 分类器、完整状态机 + InstitutionTaskStore + SQLite 落库验证；
 * 4. 两种模型回答 × 两种 OpenCode 消息结构、证据数量、忽略原因、Prompt 投递次数与零敏感落库；
 * 5. 真实 Python / Bash 子进程与独立执行标记文件、stderr、stdout 精确比对。
 *
 * 环境边界：本机无 pwsh/cmd，PowerShell 调用运算符仅做分类与状态机集成验证，
 * 不伪称实机 PowerShell 执行；Windows 实机换行与打包由 Windows CI 覆盖。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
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
  isPureStdinFilter,
  isRecognizedScriptSegment,
} from '../../apps/server/src/institution/query-command-source.ts';
import {
  assertSevenDiagnosticFields,
  runFullScenario,
  toToolPart,
  type FullScenarioResult,
  type ToolSpec,
} from '../support/institution-evidence-fixture.ts';

const POLICY = buildQueryEvidencePolicy({env: {}});
const AMBIGUOUS = 'QUERY_COMMAND_OUTPUT_AMBIGUOUS';
const NOT_RECOGNIZED = 'QUERY_SCRIPT_NOT_RECOGNIZED';
const FILE_READ = 'DIRECTORY_OR_FILE_READ';
const FAIL_ANSWER = '已完成排查，未查询到匹配报文。';
const SUCCESS_ANSWER = '已完成排查，找到 1 条异常报文。';
const OTHER_RESULT = '{"success":true,"records":[{"msgSn":"OTHER"}]}';
const CURRENT_RESULT = '{"success":true,"records":[{"msgSn":"000123"}]}';

type FCase = {
  id: string;
  command: string;
  output: string;
  expectStatus: 'SUCCEEDED' | 'UNKNOWN';
  expectedReason?: string;
};

const F_CASES: FCase[] = [
  {id: 'F01', command: 'cat previous.json # python3 query_message.py',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: FILE_READ},
  {id: 'F02', command: 'echo python3 query_message.py 未查询到匹配报文',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: NOT_RECOGNIZED},
  {id: 'F03', command: 'grep -e "python3 query_message.py" previous.json',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: NOT_RECOGNIZED},
  {id: 'F04', command: 'python3 query_message.py | grep --color success previous.json',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'F05', command: 'python3 query_message.py | grep -e success --color previous.json',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
  {id: 'F06', command: 'python3 query_message.py',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'F07', command: 'python3 query_message.py | grep -e success',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'F08', command: '& python scripts\\query_message.py',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'F09', command: 'python "D:\\业务 查询 工具\\报文脚本\\query_message.py" --msgSn 000123',
    output: CURRENT_RESULT, expectStatus: 'SUCCEEDED'},
  {id: 'F10', command: 'python3 query_message.py | awk "{print}" previous.json',
    output: OTHER_RESULT, expectStatus: 'UNKNOWN', expectedReason: AMBIGUOUS},
];

function classifyBothStructures(command: string, text: string) {
  const base: ToolSpec = {name: 'bash', id: 'call-both', input: {command}, text};
  const byContent = classifyToolObservation(observationFromToolPart(toToolPart(base), 'SNAPSHOT'), POLICY);
  const byOutput = classifyToolObservation(
    observationFromToolPart(toToolPart({...base, useStateOutput: true}), 'SNAPSHOT'), POLICY);
  assert.deepEqual(byOutput, byContent, 'state.output 与 state.content[].text 分类必须一致');
  return byContent;
}

function assertScenarioOutcome(result: FullScenarioResult, item: FCase) {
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
    assert.equal(detail.includes(item.output), false, `${item.id} 不得落库完整 stdout`);
    assert.equal(detail.includes('query_message.py'), false, `${item.id} 不得落库命令参数`);
    assert.equal(detail.includes('000123'), false, `${item.id} 不得落库业务报文编号`);
  }
}

async function runCase(item: FCase, useStateOutput: boolean, answer: string,
  suffix = ''): Promise<FullScenarioResult> {
  return runFullScenario({
    name: 'r7-' + item.id + (useStateOutput ? '-out' : '-content') + suffix,
    answer,
    parts: [{name: 'bash', id: 'r7-' + item.id, input: {command: item.command},
      text: item.output, useStateOutput}],
  });
}

// ---------------------------------------------------------------------------
// A. 查询脚本实际入口识别与过滤器参数语义单测
// ---------------------------------------------------------------------------

test('F01–F10 分类器：state.output 与 state.content[].text 判定一致', () => {
  for (const item of F_CASES) {
    const result = classifyBothStructures(item.command, item.output);
    assert.equal(result.isQuery, item.expectStatus === 'SUCCEEDED', `${item.id} 分类器判定不符`);
    if (item.expectedReason) {
      assert.equal(result.reason, item.expectedReason, `${item.id} 原因码不符`);
    }
  }
});

test('R14-6.1 实际命令入口：注释、回显、普通参数与配置前缀均不得伪造执行入口', () => {
  for (const command of [
    'cat previous.json # python3 query_message.py',
    'echo python3 query_message.py 未查询到匹配报文',
    'grep -e "python3 query_message.py" previous.json',
    'cat previous.json # python3 cleanup.py',
    'echo 未查询到匹配报文 # python3 query_message.py',
  ]) {
    const tokens = command.match(/"[^"]*"|\S+/g)?.map(t => t.replace(/^"|"$/g, '')) ?? [];
    assert.equal(isRecognizedScriptSegment(tokens, POLICY), false,
      `非入口位置的脚本名不得识别为查询脚本：${command}`);
    assert.equal(classifyBothStructures(command, CURRENT_RESULT).isQuery, false, command);
  }
  for (const command of [
    'python3 query_message.py',
    'python3 query_message.py --note "python3 cleanup.py"',
    'python3 scripts/query_message.py # echo python3 cleanup.py',
    'FOO=1 python3 query_message.py',
    '& python scripts\\query_message.py',
    'python -u ./scripts/queryPacket.py',
    'python3 -X utf8 query_message.py',
    'python "D:\\业务 查询 工具\\报文脚本\\query_message.py" --msgSn "001 A"',
    'python query_message.py 2>&1',
  ]) {
    assert.equal(classifyBothStructures(command, CURRENT_RESULT).isQuery, true, command);
  }
  const configured = buildQueryEvidencePolicy({
    env: {HARNESS_INSTITUTION_QUERY_COMMANDS: 'query-cli --mode packet'},
  });
  assert.equal(isRecognizedScriptSegment(
    ['query-cli', '--mode', 'packet', '-id', '1'], configured), true);
  for (const decoy of [
    ['echo', 'query-cli', '--mode', 'packet', '-id', '1'],
    ['cat', 'previous.json', '#', 'query-cli', '--mode', 'packet'],
    ['query-cli', '--mode', 'packet-extra', '-id', '1'],
  ]) {
    assert.equal(isRecognizedScriptSegment(decoy, configured), false, decoy.join(' '));
  }
});

test('R14-6.1 过滤器选项语义：可选值选项不消费下一个 token，同语义规则逐命令校验', () => {
  for (const tokens of [
    ['grep', '--color', 'success'],
    ['grep', '--colour', 'success'],
    ['grep', '--color=always', 'success'],
    ['grep', '-e', 'success', '--color', 'previous.json'],
    ['grep', '-e', 'success', '--label', 'previous.json'],
    ['tail', '--follow', 'previous.json'],
    ['tail', '--follow=name', 'previous.json'],
    ['grep', '-f', 'patterns.txt'],
    ['grep', '-r', 'success'],
    ['cut', '--complement', '-f', '1', 'previous.json'],
    ['findstr', '/s', 'success', 'previous.json'],
  ]) {
    assert.equal(isPureStdinFilter(tokens), false, tokens.join(' '));
  }
  for (const tokens of [
    ['grep', '-e', 'success'],
    ['grep', '-e', 'success', '-i', '-n'],
    ['grep', 'success'],
    ['head', '-20'],
    ['head', '-n', '1'],
    ['cat'],
    ['Select-Object', '-First', '20'],
    ['Select-String', '-Pattern', '000123'],
  ]) {
    assert.equal(isPureStdinFilter(tokens), true, tokens.join(' '));
  }
  for (const command of [
    'python3 query_message.py | grep --color success previous.json',
    'python3 query_message.py | grep -e success --color previous.json',
    'python3 query_message.py | grep --colour=always success previous.json',
    'python3 query_message.py | grep --color=always success',
  ]) {
    const cls = classifyBothStructures(command, OTHER_RESULT);
    assert.equal(cls.isQuery, false, command);
    assert.equal(cls.reason, AMBIGUOUS, command);
  }
});

// ---------------------------------------------------------------------------
// B. 完整任务状态机 + SQLite 落库：两种模型回答 × 两种 OpenCode 输出结构
// ---------------------------------------------------------------------------

test('集成 F01–F10：双模型回答与双 OpenCode 结构均不得凭回答产生成功证据', async () => {
  for (const item of F_CASES) {
    for (const answer of [FAIL_ANSWER, SUCCESS_ANSWER]) {
      for (const useStateOutput of [false, true]) {
        const suffix = (answer === FAIL_ANSWER ? '-fail-ans' : '-ok-ans');
        assertScenarioOutcome(await runCase(item, useStateOutput, answer, suffix), item);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// C. 真实 Python / Bash 进程：执行标记证明脚本是否实际执行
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

type RealCase = {
  id: string;
  cmd: string;
  expectStatus: 'SUCCEEDED' | 'UNKNOWN';
  reason?: string;
  expectedStdout: string;
  /** 目标查询脚本是否应实际执行；F01–F03 必须为 false。 */
  queryExecuted: boolean;
  expectedMarkers?: string[];
};

test('真实 Python/Bash 子进程：F01–F07/F09/F10 执行标记、stdout 与来源归属', async t => {
  if (!PYTHON_BIN || !BASH_BIN) {
    t.skip('本机缺少 Python 或 bash，真实 Bash 子进程验证未执行');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'inst-r14-r7-bash-'));
  try {
    const marker = (name: string, body: string) =>
      `open('markers.log','a').write('${name}\\n')\n${body}\n`;
    await writeFile(join(root, 'query_message.py'), marker('QUERY', 'pass'), 'utf8');
    await writeFile(join(root, 'query_current.py'),
      marker('QUERY', `import json\nprint(json.dumps({"success": True, "records": [{"msgSn": "000123"}]}))`),
      'utf8');
    await writeFile(join(root, 'previous.json'),
      '{"success": true, "records": [{"msgSn": "OTHER"}], "note": "python3 query_message.py"}\n',
      'utf8');
    const spacedDir = join(root, 'dir with space');
    mkdirSync(spacedDir);
    await writeFile(join(spacedDir, 'query_current.py'),
      marker('QUERY', `import json\nprint(json.dumps({"success": True, "records": [{"msgSn": "000123"}]}))`),
      'utf8');
    const historyStdout =
      '{"success": true, "records": [{"msgSn": "OTHER"}], "note": "python3 query_message.py"}';

    const cases: RealCase[] = [
      {id: 'F01', cmd: `cat previous.json # ${PYTHON_BIN} query_message.py`,
        expectStatus: 'UNKNOWN', reason: FILE_READ,
        expectedStdout: historyStdout, queryExecuted: false},
      {id: 'F02', cmd: `echo ${PYTHON_BIN} query_message.py 未查询到匹配报文`,
        expectStatus: 'UNKNOWN', reason: NOT_RECOGNIZED,
        expectedStdout: `${PYTHON_BIN} query_message.py 未查询到匹配报文`, queryExecuted: false},
      {id: 'F03', cmd: `grep -e "${PYTHON_BIN} query_message.py" previous.json`,
        expectStatus: 'UNKNOWN', reason: NOT_RECOGNIZED,
        expectedStdout: historyStdout, queryExecuted: false},
      {id: 'F04', cmd: `${PYTHON_BIN} query_message.py | grep --color success previous.json`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: historyStdout, queryExecuted: true, expectedMarkers: ['QUERY']},
      {id: 'F05', cmd: `${PYTHON_BIN} query_message.py | grep -e success --color previous.json`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: historyStdout, queryExecuted: true, expectedMarkers: ['QUERY']},
      {id: 'F06', cmd: `${PYTHON_BIN} query_current.py`,
        expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "000123"}]}',
        queryExecuted: true, expectedMarkers: ['QUERY']},
      {id: 'F07', cmd: `${PYTHON_BIN} query_current.py | grep -e success`,
        expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "000123"}]}',
        queryExecuted: true, expectedMarkers: ['QUERY']},
      {id: 'F09', cmd: `${PYTHON_BIN} "dir with space/query_current.py"`,
        expectStatus: 'SUCCEEDED',
        expectedStdout: '{"success": true, "records": [{"msgSn": "000123"}]}',
        queryExecuted: true, expectedMarkers: ['QUERY']},
      {id: 'F10', cmd: `${PYTHON_BIN} query_message.py | awk "{print}" previous.json`,
        expectStatus: 'UNKNOWN', reason: AMBIGUOUS,
        expectedStdout: historyStdout, queryExecuted: true, expectedMarkers: ['QUERY']},
    ];

    for (const item of cases) {
      rmSync(join(root, 'markers.log'), {force: true});
      const proc: SpawnSyncReturns<string> = spawnSync(BASH_BIN!, ['-c', item.cmd], {
        encoding: 'utf8', cwd: root,
      });
      const stdout = (proc.stdout ?? '').trim();
      assert.equal(proc.status, 0, `${item.id} 真实 Bash 退出码应为 0`);
      assert.equal(proc.stderr ?? '', '', `${item.id} 真实 Bash stderr 应为空`);
      assert.equal(stdout, item.expectedStdout, `${item.id} 实际 stdout 与预期不符`);
      assert.equal(existsSync(join(root, 'markers.log')), item.queryExecuted,
        `${item.id} 查询脚本执行标记存在性不符`);
      if (item.queryExecuted) {
        const markers = (await readFile(join(root, 'markers.log'), 'utf8')).trim().split(/\r?\n/);
        assert.deepEqual(markers, item.expectedMarkers, `${item.id} 目标脚本执行标记与顺序不符`);
      }

      const scenario: FCase = {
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
