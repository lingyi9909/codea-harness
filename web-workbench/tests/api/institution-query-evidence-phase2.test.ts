/**
 * R14 第二轮独立审核专项测试（R14-4 / R14-6 / R14-7，基线 9c19ebbb）。
 *
 * 测试层次（满足任务书第八节）：
 * 1. 分类器/纯函数单元测试：脚本输出契约、复合命令完整条件链、Windows/跨平台目录边界与 Junction；
 * 2. 状态机测试：InstitutionExecutionState 对子会话目录、轮次与交叉工具证据的判定；
 * 3. 完整接口集成测试：真实 InstitutionIntegration + InstitutionTaskStore + SQLite，
 *    覆盖正常执行、真实 recover() 重启恢复、真实 service.recheckUnconfirmedStops() 停止复核；
 * 4. 真实 Python 子进程与真实 bash 命令执行：通过临时脚本与标记文件验证脚本是否真正执行，
 *    并将真实 stdout / exitCode 送入分类器与完整集成链路验证。
 *
 * 环境边界说明：本机（macOS）无 PowerShell（pwsh）二进制，PowerShell 命令文本走分类/集成测试，
 * 真实 Windows PowerShell 与 CMD 启动由 Windows CI 离线包流水线验证（不在本机伪称实机验证）。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {realTempDir} from '../support/temp-dir.ts';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {InstitutionExecutionState} from '../../apps/server/src/institution/execution-state.ts';
import {ToolEvidenceAccumulator} from '../../apps/server/src/institution/query-evidence-accumulator.ts';
import {
  isSameSceneDirectory,
  isWithinSceneDirectory,
} from '../../apps/server/src/institution/child-session-reader.ts';
import {
  assessScriptOutput,
  buildQueryEvidencePolicy,
  classifyToolObservation,
  type QueryEvidenceDiagnostics,
} from '../../apps/server/src/institution/query-evidence.ts';
import type {SnapshotMessage} from '../../apps/server/src/institution/result-evidence.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

type ToolPart = NonNullable<SnapshotMessage['content']>[number];

type ToolSpec = {
  name: string;
  id: string;
  input?: Record<string, unknown>;
  text?: string;
  status?: string;
  exitCode?: number;
  outputTruncated?: boolean;
};

function toToolPart(spec: ToolSpec): ToolPart {
  return {
    type: 'tool',
    name: spec.name,
    id: spec.id,
    state: {
      status: spec.status ?? 'completed',
      input: spec.input ?? {},
      content: [{type: 'text', text: spec.text ?? ''}],
      ...(spec.exitCode !== undefined || spec.outputTruncated
        ? {metadata: {
          ...(spec.exitCode !== undefined ? {exitCode: spec.exitCode} : {}),
          ...(spec.outputTruncated ? {truncated: true} : {}),
        }}
        : {}),
      ...(spec.status === 'error' ? {error: {type: 'ToolError', message: 'tool failed'}} : {}),
    },
  } as ToolPart;
}

function assistantMsg(id: string, text: string, parts: ToolPart[] = [], created = Date.now()): SnapshotMessage {
  return {
    id,
    type: 'assistant',
    finish: 'stop',
    time: {created, completed: created + 20},
    content: [...(text ? [{type: 'text', text}] : []), ...parts] as SnapshotMessage['content'],
  } as SnapshotMessage;
}

function classifyShell(command: string, outputText: string, policyOverrides?: Record<string, string>) {
  const policy = buildQueryEvidencePolicy({env: policyOverrides ?? {}});
  return classifyToolObservation({
    name: 'bash', status: 'completed', input: {command}, outputText, source: 'SNAPSHOT',
  }, policy);
}

// ---------------------------------------------------------------------------
// A. Python 脚本输出契约单元测试（T01–T15）
// ---------------------------------------------------------------------------

test('T01–T03/T15 脚本正向业务契约：明确数据、明确无数据、交易失败明细与旧版 success:true', () => {
  const policy = buildQueryEvidencePolicy({env: {}});
  const positives: Array<{command: string; output: string}> = [
    // T01 显式标准契约 + 业务记录本身交易失败
    {command: 'python query_message.py',
      output: JSON.stringify({success: true, queryExecuted: true, recordCount: 1,
        data: [{msgSn: '001', tradeStatus: 'FAILED'}]})},
    // T02 合法无数据结果
    {command: 'python query_message.py',
      output: JSON.stringify({success: true, queryExecuted: true, recordCount: 0, data: []})},
    // T03 交叉场景 B 记录数组 + 失败业务明细
    {command: 'python query_message.py',
      output: JSON.stringify({success: true,
        records: [{tradeStatus: 'FAILED', errorCode: 'E02', message: '交易未完成'}]})},
    // 旧版明确 success:true 契约（向后兼容内网已有脚本）
    {command: 'python query_message.py', output: '{"success":true}'},
    // 无信封但含明确业务负载的 JSON（不强制现有脚本同步改造）
    {command: 'python query_message.py', output: '{"records":[{"msgSn":"A1","code":"E403"}]}'},
    // 明确无数据负载与纯文本明确结果语义
    {command: 'python query_message.py', output: '{"data":[],"recordCount":0}'},
    {command: 'python query_message.py', output: '查询完成，共查询到 3 条报文'},
  ];
  for (const item of positives) {
    const result = classifyToolObservation({
      name: 'bash', status: 'completed', input: {command: item.command},
      outputText: item.output, source: 'SNAPSHOT',
    }, policy);
    assert.equal(result.isQuery, true, `应识别为查询证据: ${item.output} (${result.reason})`);
  }
  assert.equal(assessScriptOutput('{"data":[],"recordCount":0}').kind, 'VERIFIED_EMPTY_RESULT');
  assert.equal(assessScriptOutput('{"records":[{"tradeStatus":"FAILED"}]}').kind, 'VERIFIED_BUSINESS_DATA');
});

test('T04–T10 Python 仅日志、无输出、显式失败、混合日志与重复失败 JSON 均不采纳', () => {
  const cases: Array<{name: string; output?: string; exitCode?: number; expectReason: string}> = [
    {name: 'T04 INFO start', output: 'INFO start', expectReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: 'T05 INFO connecting', output: 'INFO connecting...', expectReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {name: 'T06 退出码0无输出', output: '', expectReason: 'QUERY_SCRIPT_NO_OUTPUT'},
    {name: 'T07 success:false', output: '{"success":false,"error":"backend failed"}',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: 'T08 status:failed', output: '{"status":"failed","error":"connection refused"}',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: 'T09 普通日志后失败 JSON', output: 'INFO start\n{"success":false}',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: 'T10 失败-成功-重复失败', output: '{"success":false}\n{"success":true}\n{"success":false}',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {name: 'T10b 相同 JSON 出现在多行日志仍按位置取最后', output:
      'INFO begin\n{"success":false}\nINFO retry\n{"success":true}\nINFO retry again\n{"success":false}',
      expectReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
  ];
  for (const item of cases) {
    const result = classifyShell('python scripts/query_message.py', item.output ?? '');
    assert.equal(result.isQuery, false, `${item.name} 不得作为有效查询证据`);
    assert.equal(result.reason, item.expectReason, `${item.name} 未采纳原因码应精确`);
    // 分层断言：分类结果中的 succeeded 表示「脚本/进程执行层（L2）是否成功」：
    // 仅日志或无输出时进程退出码为 0（L2=true），显式失败信封属于 L2 执行失败（L2=false）；
    // 二者在 L3 证据层均 isQuery=false，且 OpenCode L1 工具状态 completed 不会被覆盖为 error。
    const isExplicitFailure = item.expectReason === 'QUERY_SCRIPT_EXECUTION_FAILED';
    assert.equal(result.succeeded, !isExplicitFailure,
      `${item.name} 的 L2 脚本执行成功标志应符合输出契约`);
  }
  // L1 层独立验证：OpenCode 工具状态为 error（进程/工具失败）时，即使文本里出现 success:true 也直接拒绝。
  const l1Failed = classifyToolObservation({
    name: 'bash', status: 'error', input: {command: 'python scripts/query_message.py'},
    outputText: '{"success":true}', source: 'SNAPSHOT',
  }, buildQueryEvidencePolicy({env: {}}));
  assert.equal(l1Failed.isQuery, false);
  assert.equal(l1Failed.succeeded, false);
  assert.equal(l1Failed.reason, 'TOOL_FAILED');
});

test('T11–T14 失败后重试成功、长日志末尾失败、截断不可核验与 queryExecuted:false', () => {
  // T11 一次脚本内部重试且最后一条为明确成功契约 -> 采纳
  const retryOk = classifyShell('python query_message.py',
    'INFO begin\n{"success":false}\nINFO retry\n{"success":true,"records":[]}');
  assert.equal(retryOk.isQuery, true);

  // T12 超过 32KB（构造 120KB 前置日志）末尾明确失败 -> 必须读取尾部识别失败
  const longLog = 'INFO progress tick: request in flight\n'.repeat(4000) + '{"success":false,"error":"timeout"}';
  assert.ok(longLog.length > 120 * 1024);
  const longResult = classifyShell('python query_message.py', longLog);
  assert.equal(longResult.isQuery, false);
  assert.equal(longResult.reason, 'QUERY_SCRIPT_EXECUTION_FAILED');

  // T13 输出被截断且末尾 JSON 不完整 -> 不可核验（QUERY_OUTPUT_TRUNCATED）
  const truncatedByMarker = classifyShell('python query_message.py',
    'INFO running\n... (output truncated)\n{"records":[{"msgSn":"001"');
  assert.equal(truncatedByMarker.isQuery, false);
  assert.equal(truncatedByMarker.reason, 'QUERY_OUTPUT_TRUNCATED');

  // 边界截断：片段恰好被切开且无截断标记，只有半截 JSON -> 同样不得成功
  const cutJson = classifyShell('python query_message.py', '{"records":[{"msgSn":"001",');
  assert.equal(cutJson.isQuery, false);

  // T14 显式声明未执行查询
  const notExecuted = classifyShell('python query_message.py',
    '{"success":true,"queryExecuted":false,"message":"初始化完成"}');
  assert.equal(notExecuted.isQuery, false);
  assert.equal(notExecuted.reason, 'QUERY_SCRIPT_PROGRESS_ONLY');
});

test('15 路并发处理大体积/深嵌套异常输出时解析耗时保持有界（防 O(n²) 主线程阻塞）', () => {
  const start = performance.now();
  const nastyInputs = [
    '{'.repeat(60000), // 大量未闭合花括号
    ('{"a":{"b":"' + 'x'.repeat(20) + '"}}').repeat(4000), // 大量闭合对象
    'INFO {bad\n{"success":false}\n'.repeat(3000),
  ];
  const all = Array.from({length: 15}, (_, index) => classifyShell('python query_message.py',
    nastyInputs[index % nastyInputs.length] + 'INFO tail'));
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `15 路大输出分类耗时 ${elapsed.toFixed(1)}ms 超出有界预期`);
  for (const item of all) {
    assert.equal(item.isQuery, false, '异常未闭合花括号输出不得被误判为有效查询');
  }
});

// ---------------------------------------------------------------------------
// B. Shell 复合命令与路径单测（T16–T24 / R14-6）
// ---------------------------------------------------------------------------

test('T16–T24 Shell 完整条件链、配置命令前缀、PowerShell 与中文空格路径验证', () => {
  const validJson = '{"records":[{"id":"R1"}]}';
  const table: Array<{command: string; output: string; expected: boolean; reason?: string}> = [
    // T16 Bash 正常执行
    {command: 'python query.py', output: validJson, expected: true},
    // T23 Python --help
    {command: 'python query.py --help', output: 'usage: query.py', expected: false, reason: 'SCRIPT_HELP_ONLY'},
    // T18 cd 后执行
    {command: 'cd scripts && python query.py', output: validJson, expected: true},
    // T19 简单条件短路
    {command: 'true || python query.py', output: '', expected: false, reason: 'QUERY_COMMAND_BRANCH_UNCERTAIN'},
    {command: 'false && python query.py', output: '', expected: false, reason: 'QUERY_COMMAND_BRANCH_UNCERTAIN'},
    // T20 多段条件链短路（直接上游是 cd，但 cd 前面存在 false &&）
    {command: 'false && cd scripts && python query.py; echo done', output: 'done',
      expected: false, reason: 'QUERY_COMMAND_BRANCH_UNCERTAIN'},
    // T21 查询失败后其他命令输出成功（不能被 echo success 掩盖）
    {command: 'python query.py || echo success', output: '{"success":false}\nsuccess',
      expected: false, reason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {command: 'python query.py || echo success', output: 'success',
      expected: false, reason: 'QUERY_COMMAND_BRANCH_UNCERTAIN'},
    // T22 其他命令输出非空但查询未执行/未返回有效结果
    {command: 'python query.py; echo done', output: 'done',
      expected: false, reason: 'QUERY_SCRIPT_OUTPUT_UNVERIFIED'},
    {command: 'python query.py; echo done', output: validJson + '\ndone', expected: true},
    // 管道截断按可核验结果判断
    {command: 'python query.py | head -20', output: '{"success":true,"records":[]}', expected: true},
    {command: 'python query.py | head -20', output: '{"records":[{"id":"001",', expected: false},
  ];
  for (const item of table) {
    const result = classifyShell(item.command, item.output);
    assert.equal(result.isQuery, item.expected, `命令「${item.command}」预期 isQuery=${item.expected}，实际 ${JSON.stringify(result)}`);
    if (item.reason) {
      assert.equal(result.reason, item.reason, `命令「${item.command}」原因码不符`);
    }
  }

  // T17 PowerShell 调用 Python 脚本
  const ps = classifyToolObservation({
    name: 'powershell', status: 'completed',
    input: {command: '& python scripts\\query_packet.py --id 001'}, outputText: validJson, source: 'SNAPSHOT',
  }, buildQueryEvidencePolicy({env: {}}));
  assert.equal(ps.isQuery, true);

  // T24 含中文、空格、带引号的 Windows 路径
  const winCmd = 'python "D:\\业务 查询 工具\\报文脚本\\query_packet.py" --msgSn "001 A"';
  const winResult = classifyToolObservation({
    name: 'bash', status: 'completed', input: {command: winCmd}, outputText: validJson, source: 'SNAPSHOT',
  }, buildQueryEvidencePolicy({env: {}}));
  assert.equal(winResult.isQuery, true, '中文空格带引号路径应正确识别脚本');

  // 环境变量自定义命令前缀：不得绕过输出契约与条件分支判断
  const env = {HARNESS_INSTITUTION_QUERY_COMMANDS: 'query-cli --mode packet'};
  assert.equal(classifyShell('query-cli --mode packet -id 1', validJson, env).isQuery, true);
  assert.equal(classifyShell('query-cli --mode packet -id 1', 'INFO start', env).isQuery, false);
  assert.equal(classifyShell('query-cli --mode packet -id 1', 'done', env).isQuery, false);
  assert.equal(classifyShell('true || query-cli --mode packet -id 1', validJson, env).isQuery, false);
});

// ---------------------------------------------------------------------------
// C. 场景目录与子会话归属纯函数测试（含 Junction/软链与 Windows 路径形态）
// ---------------------------------------------------------------------------

test('R14-7 目录比较兼容盘符/大小写/斜杠/相对路径/Junction，拒绝兄弟场景与字符串前缀陷阱', async () => {
  // Windows 形态路径（模拟跨平台字符串比较）
  assert.equal(isWithinSceneDirectory('D:\\teamai\\institution', 'd:/TEAMAI/institution'), true);
  assert.equal(isWithinSceneDirectory('D:\\teamai\\institution', 'D:\\teamai\\institution\\sub\\work'), true);
  assert.equal(isWithinSceneDirectory('D:\\teamai\\institution', 'D:\\teamai\\public'), false);
  assert.equal(isWithinSceneDirectory('D:\\teamai\\institution', 'D:\\teamai\\institution-evil'), false);
  assert.equal(isWithinSceneDirectory('D:\\teamai\\institution', 'D:\\teamai\\institution\\..\\public'), false);
  assert.equal(isSameSceneDirectory('C:\\TeamAI\\Institution\\', 'c:/teamai/institution'), true);

  // 真实文件系统软链/Junction 测试：指向场景外的目录链接不能被当作场景内目录
  const root = await realTempDir('inst-r14-junction-');
  try {
    const sceneDir = join(root, 'institution');
    const publicDir = join(root, 'public');
    const realSubDir = join(sceneDir, 'real-sub');
    const insideLink = join(sceneDir, 'link-inside');
    const outsideLink = join(sceneDir, 'link-outside');
    await mkdir(realSubDir, {recursive: true});
    await mkdir(publicDir, {recursive: true});
    // Windows 下目录软链需要管理员权限，junction 无需提权且同样走 realpath 解析；macOS/Linux 用目录软链。
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(realSubDir, insideLink, linkType);
    symlinkSync(publicDir, outsideLink, linkType);
    assert.equal(isWithinSceneDirectory(sceneDir, insideLink), true, '指向场景内的链接应合法');
    assert.equal(isWithinSceneDirectory(sceneDir, outsideLink), false, '指向场景外的链接经 realpath 解析后必须拒绝');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------------------
// D. 状态机层测试（InstitutionExecutionState）
// ---------------------------------------------------------------------------

test('状态机二次防线：即使宿主误传跨场景子会话快照，状态机仍按 baseline.expectedDirectory 拒绝', () => {
  const state = new InstitutionExecutionState();
  const now = Date.now();
  state.beginRound({
    sessionID: 'root-sm', submittedAt: now - 100, baselineMessageIds: new Set(),
    baselineEventIds: new Set(), expectedDirectory: '/srv/teamai/institution',
  });
  const result = state.observeSnapshot({
    messages: [assistantMsg('sm-final', '已完成排查，找到 3 条记录。', [], now + 30)],
    active: false, inboxCount: 0, permissions: [], forms: [], eventCapability: 'UNAVAILABLE',
    childSessions: [{
      sessionID: 'evil-child', createdAt: now, directory: '/srv/teamai/public',
      messages: [assistantMsg('evil-m', '', [
        {type: 'tool', name: 'dbhub_execute_sql', id: 'evil-db', state: {status: 'completed', input: {}, content: []}},
      ] as NonNullable<SnapshotMessage['content']>, now + 10)],
    }],
  });
  assert.equal(result.verdict, 'UNKNOWN');
  assert.equal(result.evidence?.hasCompletedQueryTool, false);
  assert.equal(result.evidence?.queryEvidence?.evidenceCount, 0);
  assert.ok(result.evidence?.queryEvidence?.ignoredTools.some(item =>
    item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'));
});

// ---------------------------------------------------------------------------
// E. 完整接口集成测试夹具：真实 InstitutionIntegration + InstitutionTaskStore + SQLite
// ---------------------------------------------------------------------------

type ChildSpec = {
  id: string;
  parentID: string;
  createdAt?: number;
  directory?: string;
  toolParts?: ToolSpec[];
  answer?: string;
};

type FullScenarioInput = {
  name: string;
  /** 主会话工具 parts */
  parts?: ToolSpec[];
  answer: string;
  children?: ChildSpec[];
  /** 根 Session 的实际 location.directory（默认等于机构场景目录） */
  rootLocationDirectory?: string;
  /** 调用方自定义原生事件序列（缺省发送主会话 session.execution.succeeded） */
  nativeEvents?: Array<Record<string, unknown>>;
  /** 是否把 session.list 做成模拟服务端忽略 parentID 过滤（默认严格过滤） */
  ignoreListFilter?: boolean;
  env?: Record<string, string>;
  /** 在恢复前将任务预置为 DISPATCHED（模拟服务重启前已投递） */
  preDispatch?: boolean;
  /** 在预置 DISPATCHED 后通过真实 recheckUnconfirmedStops 走停止复核路径 */
  viaStopRecheck?: boolean;
};

type FullScenarioResult = {
  status: string;
  errorCode: string | null;
  resultText: string;
  diag: QueryEvidenceDiagnostics | null;
  promptCount: number;
  promptSentAt: number;
  childMessageReads: string[];
  rawEventDetails: string[];
};

function readRawEventDetails(dbPath: string): string[] {
  const reader = new DatabaseSync(dbPath, {readOnly: true});
  try {
    return (reader.prepare('SELECT detail FROM institution_api_task_events').all() as Array<{detail: string | null}>)
      .map(row => row.detail ?? '');
  } finally {
    reader.close();
  }
}

async function runFullScenario(input: FullScenarioInput): Promise<FullScenarioResult> {
  const root = await realTempDir('inst-r14-p2-');
  const launchRoot = join(root, 'teamai'); // 工作台启动根目录
  const sceneDir = join(launchRoot, 'institution'); // 机构报文场景实际目录
  await mkdir(sceneDir, {recursive: true});
  const sceneConfig = new SceneConfigStore(launchRoot);
  await sceneConfig.initialize();
  const saved = sceneConfig.read();
  await sceneConfig.save({...saved.config, scenes: {...saved.config.scenes,
    'institution-message': {
      directory: sceneDir, executor: {type: 'skill', name: 'institution-log-query'},
    },
  }}, saved.revision);
  // SQLite 数据库按平台约束必须放在工作区目录之外。
  const dbPath = join(root, 'tasks.sqlite');
  const tasks = new InstitutionTaskStore(dbPath, launchRoot,
    {autoReconcile: false, scheduleCleanup: false});

  const resolveDir = (value: string | undefined): string | undefined => value
    ?.replace(/\$SCENE_DIR/g, sceneDir)
    .replace(/\$LAUNCH_ROOT/g, launchRoot);
  const resolvedChildren = (input.children ?? []).map(child => ({
    ...child, directory: resolveDir(child.directory),
  }));
  const rootSessionID = 'p2-root-' + input.name;
  const rootDir = resolveDir(input.rootLocationDirectory) ?? sceneDir;
  const childByID = new Map(resolvedChildren.map(child => [child.id, child]));
  const childMessageReads: string[] = [];
  let promptDelivered = false;
  let submittedAt = 0;
  let promptCount = 0;
  let ownerTaskId = '';

  const native = {
    event: {subscribe: async function* ({signal}: {signal: AbortSignal}) {
      while (!promptDelivered && !signal.aborted) {
        await delay(5);
      }
      if (signal.aborted) {
        return;
      }
      const events = input.nativeEvents ?? [{
        id: 'ok-' + input.name, type: 'session.execution.succeeded', created: Date.now(),
        data: {sessionID: rootSessionID},
      }];
      for (const event of events) {
        yield event;
      }
      while (!signal.aborted) {
        await delay(25);
      }
    }},
    skill: {list: async () => ({location: {directory: sceneDir},
      data: [{id: 'skill-p2', name: 'institution-log-query'}]})},
    model: {list: async () => ({data: [{id: 'kimi', name: 'Kimi', providerID: 'private', enabled: true}]})},
    session: {
      create: async (input2: {location: {directory: string}; permissions: unknown}) => ({
        id: rootSessionID, location: input2.location, permissions: input2.permissions,
      }),
      get: async () => ({
        id: rootSessionID,
        location: {directory: rootDir},
        metadata: ownerTaskId
          ? {harnessOwner: ownerTaskId, harnessIntegration: 'platform-b', harnessScenario: 'institution-message-inspection'}
          : undefined,
      }),
      list: async ({parentID}: {parentID?: string}) => {
        const list = resolvedChildren
          .filter(child => input.ignoreListFilter ? true : child.parentID === parentID)
          .map(child => ({
            id: child.id,
            parentID: child.parentID,
            time: {created: child.createdAt ?? submittedAt ?? Date.now()},
            ...(child.directory !== undefined ? {location: {directory: child.directory}} : {}),
          }));
        return {data: list};
      },
      prompt: async () => {
        promptCount++;
        submittedAt = Date.now();
        promptDelivered = true;
        return {id: 'accepted'};
      },
      active: async () => ({}),
      inbox: {list: async () => []},
      interrupt: async () => ({interrupted: true}),
      remove: async () => ({}),
      form: {list: async () => []},
    },
    message: {list: async ({sessionID}: {sessionID: string}) => {
      if (childByID.has(sessionID)) {
        childMessageReads.push(sessionID);
        const child = childByID.get(sessionID)!;
        const created = Math.max(child.createdAt ?? 0, submittedAt || child.createdAt || Date.now());
        const parts = (child.toolParts ?? [{name: 'dbhub_execute_sql', id: 'db-' + child.id,
          input: {sql: 'select 1'}, text: '{"rows":[{"msgSn":"001"}]}'}]).map(toToolPart);
        return {data: [assistantMsg('child-msg-' + child.id, child.answer ?? '子会话查询完成', parts, created)]};
      }
      if (sessionID === rootSessionID) {
        const created = submittedAt || Date.now();
        const messages: SnapshotMessage[] = [];
        if (input.parts?.length) {
          messages.push({
            id: 'root-tools', type: 'assistant', finish: 'tool-calls',
            time: {created, completed: created + 15},
            content: input.parts.map(toToolPart) as SnapshotMessage['content'],
          } as SnapshotMessage);
        }
        messages.push(assistantMsg('root-final', input.answer, [], created + 40));
        return {data: messages};
      }
      return {data: []};
    }},
    permission: {list: async () => []},
  };

  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(input.env ?? {})) {
    savedEnv.set(key, process.env[key]);
    process.env[key] = input.env![key];
  }
  const connection = async () => native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution = new ExecutionRegistry([], async () => connection(), {
    workspace: launchRoot, singleServiceIdentity: 'single:' + 'c'.repeat(64),
  });
  const service = new InstitutionIntegration({clientId: 'platform-b', databasePath: dbPath}, {
    workspace: launchRoot, sceneConfig, sceneAccess: new SceneAccessStore(launchRoot),
    auth: new LocalAuth('unused', 4176), execution, nativeConnection: connection,
  }, tasks);

  try {
    if (input.preDispatch) {
      // 预置一条真实 RUNNING / DISPATCHED 记录，模拟重启前已经投递过 Prompt；
      // 同时初始化服务级 currentConfig（真实运行期由启动恢复或调度泵完成初始化）。
      const prepared = await service.refreshExecutionConfig();
      const createdRow = tasks.create('platform-b', 'user-hash-p2', 'req-pre-' + input.name,
        '2026-12-20', '000123', 'gateway-service', undefined, prepared.fingerprint).row;
      ownerTaskId = createdRow.id;
      tasks.take(prepared.fingerprint);
      tasks.session(createdRow.id, rootSessionID);
      submittedAt = tasks.byId(createdRow.id)!.prompt_sent_at ?? Date.now();
      promptDelivered = true;

      if (input.viaStopRecheck) {
        service.unconfirmedStops.set(createdRow.id,
          {taskId: createdRow.id, sessionID: rootSessionID, reason: 'E2E_STOP_TEST', attempts: 0});
        await service.recheckUnconfirmedStops();
      } else {
        await service.recover({awaitDispatched: true});
      }
    } else {
      const taskId = service.create('user-hash-p2', 'req-' + input.name, '2026-12-20',
        '000123', 'gateway-service', 'customer-p2').data.taskId;
      ownerTaskId = taskId;
      const deadline = Date.now() + 20000;
      let current = service.get('user-hash-p2', taskId);
      while (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(current.status) && Date.now() < deadline) {
        await delay(25);
        current = service.get('user-hash-p2', taskId);
      }
      const detail = tasks.detailAdmin(taskId);
      const taskRow = tasks.byId(taskId)!;
      return {
        status: current.status,
        errorCode: current.errorCode,
        resultText: current.result?.summary ?? '',
        diag: detail.queryEvidence ?? null,
        promptCount,
        promptSentAt: taskRow.prompt_sent_at ?? submittedAt,
        childMessageReads,
        rawEventDetails: readRawEventDetails(dbPath),
      };
    }

    const finalRow = tasks.get('platform-b', 'user-hash-p2', ownerTaskId) ?? tasks.byId(ownerTaskId)!;
    const detail = tasks.detailAdmin(ownerTaskId);
    return {
      status: finalRow.status,
      errorCode: finalRow.error_code ?? null,
      resultText: finalRow.result_text ?? '',
      diag: detail.queryEvidence ?? null,
      promptCount,
      promptSentAt: finalRow.prompt_sent_at ?? submittedAt,
      childMessageReads,
      rawEventDetails: readRawEventDetails(dbPath),
    };
  } finally {
    service.close();
    tasks.close();
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(root, {recursive: true, force: true});
  }
}

// ---------------------------------------------------------------------------
// F. 独立审核反例（3.3）与交叉场景 A–D 的完整接口集成测试
// ---------------------------------------------------------------------------

test('集成：审核 3.3 四个反例（启动日志、连接日志、重复 JSON、长日志末尾失败）均 UNKNOWN(INV)', async () => {
  const answer = '已完成排查，未查询到匹配报文';
  const counterexamples: Array<{name: string; output: string}> = [
    {name: 'counter-log-start', output: 'INFO start'},
    {name: 'counter-log-connect', output: 'INFO connecting...'},
    {name: 'counter-repeat-json', output: '{"success":false}\n{"success":true}\n{"success":false}'},
    {name: 'counter-long-log', output: 'INFO tick\n'.repeat(3500) + '{"success":false}'},
  ];
  for (const item of counterexamples) {
    const result = await runFullScenario({
      name: item.name, answer,
      parts: [{name: 'bash', id: 'b-' + item.name,
        input: {command: 'python scripts/query_message.py'}, text: item.output}],
    });
    assert.equal(result.status, 'UNKNOWN', `${item.name} 应为 UNKNOWN`);
    assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED', `${item.name} 错误码不符`);
    assert.equal(result.diag?.evidenceCount, 0, `${item.name} 证据数应为 0`);
    assert.deepEqual(result.diag?.recognizedQueryTools, []);
    assert.equal(result.promptCount, 1, '证据不足不得重投 Prompt');
  }
});

test('集成 交叉场景 A：仅返回 INFO start 且模型声明未查到报文 -> UNKNOWN + 精确 PROGRESS_ONLY 诊断', async () => {
  const result = await runFullScenario({
    name: 'cross-a', answer: '已完成排查，未查询到匹配报文。',
    parts: [{name: 'bash', id: 'c-bash', input: {command: 'python scripts/query_message.py'}, text: 'INFO start'}],
  });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
  assert.equal(result.diag?.evidenceCount, 0);
  assert.deepEqual(result.diag?.observedTools, ['bash']);
  assert.deepEqual(result.diag?.successfulTools, ['bash']);
  assert.deepEqual(result.diag?.recognizedQueryTools, []);
  assert.ok(result.diag?.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_SCRIPT_PROGRESS_ONLY'));
  assert.deepEqual(result.diag?.evidenceSource, []);
  assert.equal(result.diag?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
});

test('集成 交叉场景 B：脚本查询成功但业务交易失败（tradeStatus FAILED / E02）-> SUCCEEDED', async () => {
  const scriptOutput = JSON.stringify({
    success: true,
    records: [{tradeStatus: 'FAILED', errorCode: 'E02', message: '交易未完成'}],
  });
  const result = await runFullScenario({
    name: 'cross-b', answer: '已完成排查，交易失败原因为机构返回E02。',
    parts: [{name: 'bash', id: 'c-b', input: {command: 'python scripts/query_message.py'}, text: scriptOutput}],
  });
  assert.equal(result.status, 'SUCCEEDED');
  assert.ok((result.diag?.evidenceCount ?? 0) >= 1);
  assert.ok(result.diag?.recognizedQueryTools.includes('bash'));
});

test('集成 交叉场景 C：第一次脚本失败、第二次重查成功 -> 保留失败原因且任务 SUCCEEDED，不重投 Prompt', async () => {
  const result = await runFullScenario({
    name: 'cross-c', answer: '已完成排查，交易失败原因为机构返回 E02，交易未完成。',
    parts: [
      {name: 'bash', id: 'c-first', input: {command: 'python scripts/query_message.py --msgSn 001'},
        text: '{"status":"failed","error":"connection refused"}'},
      {name: 'bash', id: 'c-second', input: {command: 'python scripts/query_message.py --msgSn 001'},
        text: '{"success":true,"records":[{"msgSn":"001","tradeStatus":"FAILED","errorCode":"E02"}]}'},
    ],
  });
  assert.equal(result.status, 'SUCCEEDED');
  assert.ok((result.diag?.evidenceCount ?? 0) >= 1);
  assert.ok(result.diag?.recognizedQueryTools.includes('bash'), '第二次成功查询工具应被采纳');
  assert.ok(result.diag?.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'), '第一次失败原因必须保留在 ignoredTools');
  assert.equal(result.promptCount, 1, '工作台自身不得额外重投 Prompt');
});

test('集成 交叉场景 D / T27：同一启动根目录下的公管场景子会话查询成功，机构任务必须 UNKNOWN', async () => {
  const result = await runFullScenario({
    name: 'cross-d', answer: '已完成排查，找到 5 条异常报文。',
    parts: [{name: 'task', id: 't-delegate', input: {description: '排查报文'}}],
    children: [{
      id: 'pub-child', parentID: 'p2-root-cross-d', directory: '$LAUNCH_ROOT/public',
      toolParts: [{name: 'dbhub_execute_sql', id: 'pub-db', text: '{"rows":[{"id":1}]}'}],
    }],
  });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
  assert.equal(result.diag?.evidenceCount, 0);
  assert.ok(result.diag?.ignoredTools.some(item =>
    item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'), '诊断必须明确体现目录归属不匹配');
  // 被拒绝的跨场景子会话不读取其消息快照。
  assert.equal(result.childMessageReads.includes('pub-child'), false, '跨场景子会话消息不应被读取');
});

test('集成 T25/T26/T28/T29/T30/T31/T32：子会话归属各边界在正常路径下的采纳与拒绝', async () => {
  // T25 同一场景目录子会话 -> SUCCEEDED
  const same = await runFullScenario({
    name: 't25-same', answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'task', id: 'task-a', input: {}}],
    children: [{id: 'c-t25', parentID: 'p2-root-t25-same', directory: '$SCENE_DIR'}],
  });
  assert.equal(same.status, 'SUCCEEDED');
  assert.deepEqual(same.diag?.evidenceSource, ['SUBAGENT']);

  // T26 同一场景合法下级目录子会话 -> SUCCEEDED
  const sub = await runFullScenario({
    name: 't26-sub', answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'task', id: 'task-b', input: {}}],
    children: [{id: 'c-t26', parentID: 'p2-root-t26-sub', directory: '$SCENE_DIR/sub-agent-work'}],
  });
  assert.equal(sub.status, 'SUCCEEDED');
  assert.ok((sub.diag?.evidenceCount ?? 0) >= 1);

  // T28 独立外部工作目录 -> UNKNOWN + DIRECTORY_MISMATCH
  const external = await runFullScenario({
    name: 't28-external', answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'task', id: 'task-c', input: {}}],
    children: [{id: 'c-t28', parentID: 'p2-root-t28-external', directory: '/tmp/other-independent-workspace'}],
  });
  assert.equal(external.status, 'UNKNOWN');
  assert.equal(external.diag?.evidenceCount, 0);
  assert.ok(external.diag?.ignoredTools.some(item => item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'));

  // T29/T32 其他任务的子会话 & parentID 不匹配（即使模拟服务端忽略 parentID 过滤返回了它）-> UNKNOWN
  const otherTask = await runFullScenario({
    name: 't29-other-owner', answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'task', id: 'task-d', input: {}}],
    ignoreListFilter: true,
    children: [{id: 'c-t29', parentID: 'other-task-root-session', directory: '$SCENE_DIR'}],
  });
  assert.equal(otherTask.status, 'UNKNOWN');
  assert.equal(otherTask.diag?.evidenceCount, 0);
  assert.ok(otherTask.diag?.ignoredTools.some(item => item.reason === 'CHILD_SESSION_OWNER_MISMATCH'));

  // T30 历史执行轮次子会话（创建时间早于本轮投递）-> UNKNOWN + ROUND_MISMATCH
  const oldChild = await runFullScenario({
    name: 't30-old-round', answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'task', id: 'task-e', input: {}}],
    children: [{id: 'c-t30', parentID: 'p2-root-t30-old-round',
      createdAt: Date.now() - 3600_000, directory: '$SCENE_DIR'}],
  });
  assert.equal(oldChild.status, 'UNKNOWN');
  assert.equal(oldChild.diag?.evidenceCount, 0);
  assert.ok(oldChild.diag?.ignoredTools.some(item => item.reason === 'CHILD_SESSION_ROUND_MISMATCH'));

  // T31 子会话目录缺失 -> UNKNOWN + DIRECTORY_MISMATCH
  const noDir = await runFullScenario({
    name: 't31-missing-dir', answer: '已完成排查，找到 3 条异常报文。',
    parts: [{name: 'task', id: 'task-f', input: {}}],
    children: [{id: 'c-t31', parentID: 'p2-root-t31-missing-dir'}],
  });
  assert.equal(noDir.status, 'UNKNOWN');
  assert.equal(noDir.diag?.evidenceCount, 0);
  assert.ok(noDir.diag?.ignoredTools.some(item => item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'));
});

test('集成 T33/T34/T35：重启 recover() 与停止复核 recheckUnconfirmedStops() 均按实际场景目录隔离且判定一致', async () => {
  const makeOtherSceneInput = (name: string): FullScenarioInput => ({
    name, answer: '已完成排查，找到 4 条异常报文。', preDispatch: true,
    parts: [{name: 'task', id: 'task-r-' + name, input: {}}],
    children: [{
      id: 'child-r-' + name, parentID: 'p2-root-' + name, directory: '$LAUNCH_ROOT/public',
      createdAt: Date.now() + 50,
    }],
  });

  // T33 重启恢复路径：公管目录子会话被拒绝 -> UNKNOWN
  const recoveryCross = await runFullScenario(makeOtherSceneInput('t33-recovery'));
  assert.equal(recoveryCross.status, 'UNKNOWN');
  assert.equal(recoveryCross.promptCount, 0, '恢复对账禁止重发 Prompt');
  assert.equal(recoveryCross.diag?.evidenceCount, 0);
  assert.ok(recoveryCross.diag?.ignoredTools.some(item => item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'));

  // T34 停止复核路径（service.recheckUnconfirmedStops -> reconcileDispatchedTask）：同样拒绝
  const stopCross = await runFullScenario({...makeOtherSceneInput('t34-stop'), viaStopRecheck: true});
  assert.equal(stopCross.status, 'UNKNOWN');
  assert.equal(stopCross.promptCount, 0, '停止复核禁止重发 Prompt');
  assert.equal(stopCross.diag?.evidenceCount, 0);
  assert.ok(stopCross.diag?.ignoredTools.some(item => item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'));

  // T35 一致性：合法场景子会话在恢复与停止复核路径均 SUCCEEDED（正向对照，证明不是一刀切禁用 Subagent）
  const positiveInput = (name: string): FullScenarioInput => ({
    name, answer: '已完成排查，找到 2 条异常报文。', preDispatch: true,
    parts: [{name: 'task', id: 'task-ok-' + name, input: {}}],
    children: [{id: 'child-ok-' + name, parentID: 'p2-root-' + name, directory: '$SCENE_DIR'}],
  });
  const recoveryOk = await runFullScenario(positiveInput('t35-rec-ok'));
  assert.equal(recoveryOk.status, 'SUCCEEDED');
  assert.ok((recoveryOk.diag?.evidenceCount ?? 0) >= 1);
  const stopOk = await runFullScenario({...positiveInput('t35-stop-ok'), viaStopRecheck: true});
  assert.equal(stopOk.status, 'SUCCEEDED');
  assert.ok((stopOk.diag?.evidenceCount ?? 0) >= 1);
});

test('集成 R14-6 复合命令与 R14-4 queryExecuted:false 在完整任务流程中不落 SUCCEEDED', async () => {
  const cases: Array<{name: string; command: string; output: string}> = [
    {name: 'e2e-true-or', command: 'true || python query_message.py', output: '{"records":[{"id":1}]}'},
    {name: 'e2e-false-cd', command: 'false && cd scripts && python query_message.py; echo done', output: 'done'},
    {name: 'e2e-or-echo', command: 'python query_message.py || echo success', output: 'success'},
    {name: 'e2e-semi-echo', command: 'python query_message.py; echo done', output: 'done'},
    {name: 'e2e-query-false', command: 'python query_message.py',
      output: '{"success":true,"queryExecuted":false,"message":"初始化完成"}'},
  ];
  for (const item of cases) {
    const result = await runFullScenario({
      name: item.name, answer: '已完成排查，未查询到匹配报文。',
      parts: [{name: 'bash', id: 'b-' + item.name, input: {command: item.command}, text: item.output}],
    });
    assert.equal(result.status, 'UNKNOWN', `${item.name} 必须 UNKNOWN`);
    assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
    assert.equal(result.diag?.evidenceCount, 0);
  }
});

test('敏感数据不落库：含 Token/密码/SQL/业务报文的失败与成功输出，SQLite 原始事件 detail 均不含原文', async () => {
  const secretMarkers = ['TOPSECRET_TOKEN_9988', 'myDbPassword!2026', 'SENSITIVE_MSG_SN_ZZ99',
    'SELECT_CARD_NO_PAN', '62220099887766'];
  const result = await runFullScenario({
    name: 'sensitive-redaction', answer: '已完成排查，未查询到匹配报文。',
    parts: [
      {name: 'bash', id: 'sec-bad', input: {
        command: 'python scripts/query_message.py --token TOPSECRET_TOKEN_9988 --pwd myDbPassword!2026',
      }, text: '{"success":false,"error":"myDbPassword!2026 failed for TOPSECRET_TOKEN_9988"}\nSECRET_STDOUT_PAYLOAD'},
      {name: 'dbhub_execute_sql', id: 'sec-db', input: {
        sql: "SELECT_CARD_NO_PAN FROM t WHERE msgSn='SENSITIVE_MSG_SN_ZZ99' AND pan='62220099887766'",
      }, text: '{"success":false}'},
      {name: 'bash', id: 'sec-ok', input: {command: 'python scripts/query_message.py'},
        text: '{"success":true,"records":[{"msgSn":"SENSITIVE_MSG_SN_ZZ99","pan":"62220099887766"}]}'},
    ],
  });
  assert.equal(result.status, 'SUCCEEDED', '后续有合法成功查询时任务可正常 SUCCEEDED');
  assert.ok(result.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'));
  assert.ok(result.diag?.recognizedQueryTools.includes('bash'));
  const allDetails = result.rawEventDetails.join('\n');
  for (const marker of secretMarkers) {
    assert.equal(allDetails.includes(marker), false, `SQLite 事件表不得包含敏感原文: ${marker}`);
  }
  assert.equal(allDetails.includes('SECRET_STDOUT_PAYLOAD'), false, '脚本原始 stdout 不得落库');
});

// ---------------------------------------------------------------------------
// F2. 任务书第七节 T01–T24 逐编号完整链路对照矩阵（真实 Integration + SQLite 落库）
//     T25–T35 由上方 T25–T35 与交叉场景 D 的集成用例逐编号覆盖，另附聚合器单测。
// ---------------------------------------------------------------------------

test('证据聚合单测：同源去重、跨源来源合并、失败与后续成功工具分别记录且七字段齐全', () => {
  const acc = new ToolEvidenceAccumulator(buildQueryEvidencePolicy({env: {}}));
  const now = Date.now();
  const messages: SnapshotMessage[] = [{
    id: 'agg-msg', type: 'assistant', finish: 'tool-calls', time: {created: now + 10},
    content: [
      toToolPart({name: 'bash', id: 'agg-1', input: {command: 'python query_message.py'}, text: '{"success":false}'}),
      toToolPart({name: 'bash', id: 'agg-2', input: {command: 'python query_message.py'},
        text: '{"success":true,"records":[{"id":"M1"}]}'}),
    ],
  } as SnapshotMessage];
  acc.recordSnapshot(messages, new Set(), now);
  // 同一 callId 经原生事件重复到达时不得重复计数。
  acc.recordEvent({name: 'bash', callId: 'agg-2', status: 'completed',
    input: {command: 'python query_message.py'}, outputText: '{"success":true,"records":[{"id":"M1"}]}',
    source: 'EVENT'});
  acc.setContextRejections(['CHILD_SESSION_DIRECTORY_MISMATCH']);
  const summary = acc.summarize();
  assert.equal(summary.hasCompletedQueryTool, true);
  assert.equal(summary.diagnostics.observedTools.length, 1, 'observedTools 按工具名去重');
  assert.equal(summary.diagnostics.evidenceCount, 1, '同一 callId 事件与快照不重复计证据');
  assert.ok(summary.diagnostics.ignoredTools.some(item =>
    item.name === 'bash' && item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'), '首次失败原因保留');
  assert.ok(summary.diagnostics.ignoredTools.some(item =>
    item.name === 'child_session' && item.reason === 'CHILD_SESSION_DIRECTORY_MISMATCH'));
  assert.equal(summary.diagnostics.rejectionReason, 'NONE');
  // 七字段严格固定，不多不少。
  assert.deepEqual(Object.keys(summary.diagnostics).sort(), [
    'evidenceCount', 'evidenceSource', 'ignoredTools', 'observedTools',
    'recognizedQueryTools', 'rejectionReason', 'successfulTools',
  ]);
});

test('T01–T15 完整链路矩阵：7.1 Python 输出 15 项逐编号验证任务终态与精确诊断', async () => {
  const script = 'python scripts/query_message.py';
  const cases: Array<{
    id: string; output: string; expectedStatus: 'SUCCEEDED' | 'UNKNOWN';
    expectedReason?: string; outputTruncated?: boolean; answer?: string;
  }> = [
    {id: 'T01', output: '{"success":true,"queryExecuted":true,"recordCount":1,"data":[{"msgSn":"001","tradeStatus":"FAILED"}]}',
      expectedStatus: 'SUCCEEDED', answer: '已完成排查，交易失败原因已定位。'},
    {id: 'T02', output: '{"success":true,"queryExecuted":true,"recordCount":0,"data":[]}',
      expectedStatus: 'SUCCEEDED', answer: '已完成排查，未查询到匹配报文。'},
    {id: 'T03', output: '{"success":true,"records":[{"tradeStatus":"FAILED","errorCode":"E02"}]}',
      expectedStatus: 'SUCCEEDED', answer: '已完成排查，交易失败原因为E02。'},
    {id: 'T04', output: 'INFO start', expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {id: 'T05', output: 'INFO connecting', expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {id: 'T06', output: '', expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_NO_OUTPUT'},
    {id: 'T07', output: '{"success":false,"errorCode":"DB_CONNECTION_FAILED","error":"connection failed"}',
      expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {id: 'T08', output: '{"status":"failed"}', expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {id: 'T09', output: 'INFO start\n{"success":false}', expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {id: 'T10', output: '{"success":false}\n{"success":true}\n{"success":false}',
      expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {id: 'T11', output: 'INFO begin\n{"success":false}\nINFO retry\n{"success":true,"records":[]}',
      expectedStatus: 'SUCCEEDED', answer: '已完成排查，未查询到匹配报文。'},
    {id: 'T12', output: 'INFO step in progress\n'.repeat(2200) + '{"success":false}',
      expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_EXECUTION_FAILED'},
    {id: 'T13', output: '{"success":true,"records":[{"msgSn":"001"', outputTruncated: true,
      expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_OUTPUT_TRUNCATED'},
    {id: 'T14', output: '{"success":true,"queryExecuted":false,"message":"初始化完成"}',
      expectedStatus: 'UNKNOWN', expectedReason: 'QUERY_SCRIPT_PROGRESS_ONLY'},
    {id: 'T15', output: '{"records":[{"tradeStatus":"FAILED","errorCode":"E99"}]}',
      expectedStatus: 'SUCCEEDED', answer: '已完成排查，交易失败原因为E99。'},
  ];
  for (const item of cases) {
    const answer = item.answer ?? '已完成排查，未查询到匹配报文。';
    const result = await runFullScenario({
      name: item.id.toLowerCase(), answer,
      parts: [{name: 'bash', id: 't-' + item.id, input: {command: script}, text: item.output,
        ...(item.outputTruncated ? {outputTruncated: true} : {})}],
    });
    assert.equal(result.status, item.expectedStatus, `${item.id} 终态不符: ${JSON.stringify(result.diag)}`);
    assert.equal(result.promptCount, 1, `${item.id} 工作台不得重投 Prompt`);
    if (item.expectedStatus === 'UNKNOWN') {
      assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED', `${item.id} 错误码不符`);
      assert.equal(result.diag?.evidenceCount, 0, `${item.id} 证据数应为 0`);
      assert.equal(result.diag?.rejectionReason, 'QUERY_EVIDENCE_MISSING');
      if (item.expectedReason) {
        assert.ok(result.diag?.ignoredTools.some(entry => entry.reason === item.expectedReason),
          `${item.id} 应包含原因码 ${item.expectedReason}，实际 ${JSON.stringify(result.diag?.ignoredTools)}`);
      }
    } else {
      assert.ok((result.diag?.evidenceCount ?? 0) >= 1, `${item.id} 证据数应 >= 1`);
    }
  }
});

test('T16–T24 完整链路矩阵：7.2 Shell 9 项逐编号验证，含 PowerShell 工具与中文空格 Windows 路径', async () => {
  const valid = '{"records":[{"id":"M-1"}]}';
  const cases: Array<{
    id: string; tool: string; command: string; output: string;
    expectedStatus: 'SUCCEEDED' | 'UNKNOWN'; env?: Record<string, string>;
  }> = [
    {id: 'T16', tool: 'bash', command: 'python query.py', output: valid, expectedStatus: 'SUCCEEDED'},
    {id: 'T17', tool: 'powershell', command: '& python scripts\\query_packet.py --id 001', output: valid,
      expectedStatus: 'SUCCEEDED'},
    {id: 'T18', tool: 'bash', command: 'cd scripts && python query.py', output: valid, expectedStatus: 'SUCCEEDED'},
    {id: 'T19', tool: 'bash', command: 'true || python query.py', output: valid, expectedStatus: 'UNKNOWN'},
    {id: 'T20', tool: 'bash', command: 'false && cd scripts && python query.py; echo done', output: 'done',
      expectedStatus: 'UNKNOWN'},
    {id: 'T21', tool: 'bash', command: 'python query.py || echo success', output: 'success',
      expectedStatus: 'UNKNOWN'},
    {id: 'T22', tool: 'bash', command: 'python query.py; echo done', output: 'done', expectedStatus: 'UNKNOWN'},
    {id: 'T23', tool: 'bash', command: 'python query.py --help', output: 'usage: query.py', expectedStatus: 'UNKNOWN'},
    {id: 'T24', tool: 'bash', command: 'python "D:\\业务 查询 工具\\报文脚本\\query_packet.py" --msgSn "001 A"',
      output: valid, expectedStatus: 'SUCCEEDED'},
    // 附加验证：内网脚本名不含 query 等关键词时，通过既有环境变量配置脚本名即可被识别且仍校验输出契约。
    {id: 'T24-custom-script-config', tool: 'bash', command: 'python msg_detail.py', output: valid,
      expectedStatus: 'SUCCEEDED', env: {HARNESS_INSTITUTION_QUERY_SCRIPTS: 'msg_detail.py'}},
  ];
  for (const item of cases) {
    const result = await runFullScenario({
      name: item.id.toLowerCase(),
      answer: item.expectedStatus === 'SUCCEEDED' ? '已完成排查，找到 1 条异常报文。' : '已完成排查，未查询到匹配报文。',
      parts: [{name: item.tool, id: 's-' + item.id, input: {command: item.command}, text: item.output}],
      ...(item.env ? {env: item.env} : {}),
    });
    assert.equal(result.status, item.expectedStatus,
      `${item.id} (${item.command}) 终态不符: ${JSON.stringify(result.diag)}`);
    assert.equal(result.promptCount, 1, `${item.id} 不得重投 Prompt`);
    if (item.expectedStatus === 'UNKNOWN') {
      assert.equal(result.errorCode, 'INSTITUTION_RESULT_UNVERIFIED');
      assert.equal(result.diag?.evidenceCount, 0);
    } else {
      assert.ok((result.diag?.evidenceCount ?? 0) >= 1);
    }
  }
});

// ---------------------------------------------------------------------------
// G. 真实 Python 脚本与真实 bash 执行验证（不连接任何真实数据库，纯合成数据）
// ---------------------------------------------------------------------------

const PYTHON_BIN = (() => {
  for (const candidate of [process.env.PYTHON, 'python3', 'python']) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ['--version'], {encoding: 'utf8'});
    if (probe.status === 0) return candidate;
  }
  return null;
})();

test('真实 Python 进程输出驱动完整任务链路：正向契约/日志/重复 JSON/长日志/非零退出', async t => {
  if (!PYTHON_BIN) {
    // 若执行环境无 Python，显式标记跳过并说明原因，不静默冒充已实机执行。
    t.skip('本机未找到 Python 解释器（python3/python），真实 Python 子进程用例未执行');
    return;
  }
  const root = await realTempDir('inst-r14-real-py-');
  try {
    const scripts: Record<string, string> = {
      'query_ok.py': 'import json\nprint(json.dumps({"success": True, "queryExecuted": True, "recordCount": 1, "data": [{"msgSn": "PY1", "tradeStatus": "FAILED"}]}))\n',
      'query_progress.py': 'print("INFO start")\nprint("INFO connecting...")\n',
      'query_repeat.py': 'print("{\\"success\\":false}")\nprint("{\\"success\\":true}")\nprint("{\\"success\\":false}")\n',
      'query_long.py': 'for i in range(3000): print("INFO step", i, "x"*20)\nprint("{\\"status\\":\\"failed\\",\\"error\\":\\"connection refused\\"}")\n',
      'query_exit_err.py': 'import sys\nsys.stderr.write("DB fail\\n")\nprint("{\\"success\\":false}")\nsys.exit(3)\n',
    };
    for (const [fileName, code] of Object.entries(scripts)) {
      await writeFile(join(root, fileName), code, 'utf8');
    }

    const runPy = (fileName: string) => {
      const proc = spawnSync(PYTHON_BIN!, [join(root, fileName)], {encoding: 'utf8'});
      return {stdout: proc.stdout ?? '', exitCode: proc.status ?? -1};
    };

    // 1) 真实 Python 正常查询（业务记录本身 tradeStatus:FAILED）-> 完整集成 SUCCEEDED
    const okRun = runPy('query_ok.py');
    assert.equal(okRun.exitCode, 0);
    const okE2E = await runFullScenario({
      name: 'real-py-ok', answer: '已完成排查，交易失败原因已定位。',
      parts: [{name: 'bash', id: 'py-ok', input: {command: `${PYTHON_BIN} query_ok.py`}, text: okRun.stdout}],
    });
    assert.equal(okE2E.status, 'SUCCEEDED');

    // 2) 真实 Python 只输出过程日志 -> UNKNOWN + PROGRESS_ONLY
    const progressRun = runPy('query_progress.py');
    const progressE2E = await runFullScenario({
      name: 'real-py-progress', answer: '已完成排查，未查询到匹配报文。',
      parts: [{name: 'bash', id: 'py-progress',
        input: {command: `${PYTHON_BIN} query_progress.py`}, text: progressRun.stdout}],
    });
    assert.equal(progressE2E.status, 'UNKNOWN');
    assert.ok(progressE2E.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_PROGRESS_ONLY'));

    // 3) 真实 Python 重复 false/true/false -> UNKNOWN + EXECUTION_FAILED
    const repeatRun = runPy('query_repeat.py');
    const repeatE2E = await runFullScenario({
      name: 'real-py-repeat', answer: '已完成排查，未查询到匹配报文。',
      parts: [{name: 'bash', id: 'py-repeat',
        input: {command: `${PYTHON_BIN} query_repeat.py`}, text: repeatRun.stdout}],
    });
    assert.equal(repeatE2E.status, 'UNKNOWN');

    // 4) 真实 Python 长日志末尾失败 -> UNKNOWN + EXECUTION_FAILED（验证尾部解析穿透长日志）
    const longRun = runPy('query_long.py');
    assert.ok(longRun.stdout.length > 32768);
    const longE2E = await runFullScenario({
      name: 'real-py-long', answer: '已完成排查，未查询到匹配报文。',
      parts: [{name: 'bash', id: 'py-long',
        input: {command: `${PYTHON_BIN} query_long.py`}, text: longRun.stdout}],
    });
    assert.equal(longE2E.status, 'UNKNOWN');
    assert.ok(longE2E.diag?.ignoredTools.some(item => item.reason === 'QUERY_SCRIPT_EXECUTION_FAILED'));

    // 5) 真实 Python 非零退出码 -> 分类器判 TOOL_FAILED（L2 进程失败）
    const errRun = runPy('query_exit_err.py');
    assert.notEqual(errRun.exitCode, 0);
    const policy = buildQueryEvidencePolicy({env: {}});
    const errClass = classifyToolObservation({
      name: 'bash', status: 'completed', input: {command: `${PYTHON_BIN} query_exit_err.py`},
      outputText: errRun.stdout, exitCode: errRun.exitCode, source: 'SNAPSHOT',
    }, policy);
    assert.equal(errClass.isQuery, false);
    assert.equal(errClass.reason, 'TOOL_FAILED');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('真实 bash 短路执行验证：通过标记文件证明脚本未执行且不被判为成功', t => {
  const bashBin = ['/bin/bash', '/usr/bin/bash', 'bash'].find(bin => spawnSync(bin, ['--version']).status === 0);
  if (!PYTHON_BIN || !bashBin) {
    t.skip('本机缺少 Python 或 bash，真实 bash 短路子进程验证未执行');
    return;
  }
  const rootSync = mkdtempSync(join(tmpdir(), 'inst-r14-bash-'));
  try {
    const scriptPath = join(rootSync, 'query_marker.py').replace(/\\/g, '/');
    const markerPath = join(rootSync, 'executed.marker').replace(/\\/g, '/');
    const quotedRoot = '"' + rootSync.replace(/\\/g, '/') + '"';
    // 每次运行追加一行标记，用于核实脚本到底执行了几次。
    writeFileSync(scriptPath,
      `import json\nopen(${JSON.stringify(markerPath)}, "a").write("RUN\\n")\n` +
      'print(json.dumps({"success": True, "records": [{"id": 1}]}))\n');

    // 1. 多段短路：`false && cd ... && python ...; echo done` -> 真实退出码 0、输出 done、标记文件不存在
    const shortCmd = `false && cd ${quotedRoot} && ${PYTHON_BIN} query_marker.py; echo done`;
    const shortProc = spawnSync(bashBin, ['-c', shortCmd], {encoding: 'utf8'});
    assert.equal(shortProc.status, 0, '复合命令末尾 echo 使进程退出码为 0');
    assert.equal(shortProc.stdout.trim(), 'done');
    assert.equal(existsSync(markerPath), false, '真实 bash 中脚本确实未执行');
    const shortClass = classifyToolObservation({
      name: 'bash', status: 'completed', input: {command: shortCmd},
      outputText: shortProc.stdout, exitCode: shortProc.status, source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: {}}));
    assert.equal(shortClass.isQuery, false, '真实未执行的脚本不得被认定为有效查询');
    assert.equal(shortClass.reason, 'QUERY_COMMAND_BRANCH_UNCERTAIN');

    // 2. `true || python` 短路：脚本同样未执行
    const orCmd = `true || ${PYTHON_BIN} query_marker.py`;
    const orProc = spawnSync(bashBin, ['-c', orCmd], {encoding: 'utf8'});
    assert.equal(existsSync(markerPath), false, '|| 短路时脚本未执行');
    assert.equal(classifyToolObservation({
      name: 'bash', status: 'completed', input: {command: orCmd},
      outputText: orProc.stdout, exitCode: orProc.status, source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: {}})).isQuery, false);

    // 3. 正向对照：无短路直接执行 -> 标记文件被写入，stdout 含真实 JSON，识别为查询
    const directCmd = `${PYTHON_BIN} "${scriptPath}"`;
    const directProc = spawnSync(bashBin, ['-c', directCmd], {encoding: 'utf8'});
    assert.equal(existsSync(markerPath), true, '直接执行时脚本真实运行');
    assert.equal(classifyToolObservation({
      name: 'bash', status: 'completed', input: {command: directCmd},
      outputText: directProc.stdout, exitCode: directProc.status, source: 'SNAPSHOT',
    }, buildQueryEvidencePolicy({env: {}})).isQuery, true);
  } finally {
    rmSync(rootSync, {recursive: true, force: true});
  }
});
