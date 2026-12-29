/**
 * 机构查询证据专项共享集成夹具（供 phase2 / phase3 测试文件复用，本身不注册测试用例）。
 * 使用真实 InstitutionIntegration + InstitutionTaskStore + SQLite，模拟 OpenCode 客户端。
 */
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdir, rm} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {realTempDir} from './temp-dir.ts';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  type QueryEvidenceDiagnostics,
} from '../../apps/server/src/institution/query-evidence.ts';
import type {SnapshotMessage} from '../../apps/server/src/institution/result-evidence.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';
import {join} from 'node:path';

export type ToolPart = NonNullable<SnapshotMessage['content']>[number];

export type ToolSpec = {
  name: string;
  id: string;
  input?: Record<string, unknown>;
  text?: string;
  status?: string;
  exitCode?: number;
  outputTruncated?: boolean;
  /** 使用 OpenCode 的 state.output 结构（默认使用 state.content[].text）。 */
  useStateOutput?: boolean;
};

export function toToolPart(spec: ToolSpec): ToolPart {
  return {
    type: 'tool',
    name: spec.name,
    id: spec.id,
    state: {
      status: spec.status ?? 'completed',
      input: spec.input ?? {},
      ...(spec.useStateOutput
        ? {output: spec.text ?? ''}
        : {content: [{type: 'text', text: spec.text ?? ''}]}),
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

export function assistantMsg(id: string, text: string, parts: ToolPart[] = [], created = Date.now()): SnapshotMessage {
  return {
    id,
    type: 'assistant',
    finish: 'stop',
    time: {created, completed: created + 20},
    content: [...(text ? [{type: 'text', text}] : []), ...parts] as SnapshotMessage['content'],
  } as SnapshotMessage;
}

export function classifyShell(command: string, outputText: string, policyOverrides?: Record<string, string>) {
  const policy = buildQueryEvidencePolicy({env: policyOverrides ?? {}});
  return classifyToolObservation({
    name: 'bash', status: 'completed', input: {command}, outputText, source: 'SNAPSHOT',
  }, policy);
}

export type ChildSpec = {
  id: string;
  parentID: string;
  createdAt?: number;
  directory?: string;
  toolParts?: ToolSpec[];
  answer?: string;
};

export type FullScenarioInput = {
  name: string;
  /** 主会话工具 parts（单条 assistant 工具消息） */
  parts?: ToolSpec[];
  /** R16-11：多条 assistant 工具消息（支持按真实 order:'desc' 降序返回模拟 OpenCode 跨消息重试） */
  toolMessages?: Array<{id: string; createdOffsetMs: number; parts: ToolSpec[]}>;
  /** 控制模拟 message.list 返回的消息顺序（默认与旧用例兼容；传 'desc' 模拟真实 OpenCode 降序快照） */
  messageOrder?: 'desc' | 'asc';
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

export type FullScenarioResult = {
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

export async function runFullScenario(input: FullScenarioInput): Promise<FullScenarioResult> {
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
        if (input.toolMessages?.length) {
          for (const msg of input.toolMessages) {
            messages.push({
              id: msg.id, type: 'assistant', finish: 'tool-calls',
              time: {created: created + msg.createdOffsetMs, completed: created + msg.createdOffsetMs + 5},
              content: msg.parts.map(toToolPart) as SnapshotMessage['content'],
            } as SnapshotMessage);
          }
        } else if (input.parts?.length) {
          messages.push({
            id: 'root-tools', type: 'assistant', finish: 'tool-calls',
            time: {created, completed: created + 15},
            content: input.parts.map(toToolPart) as SnapshotMessage['content'],
          } as SnapshotMessage);
        }
        const finalOffset = input.toolMessages?.length
          ? Math.max(...input.toolMessages.map(m => m.createdOffsetMs)) + 20 : 40;
        messages.push(assistantMsg('root-final', input.answer, [], created + finalOffset));
        return {data: input.messageOrder === 'desc' ? [...messages].reverse() : messages};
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

/** 供调用方做基础断言（兼容 R16-5 可选 callRecords 按调用明细，禁止出现其他未知字段）。 */
export function assertSevenDiagnosticFields(value: unknown): void {
  const keys = Object.keys(value as object).filter(key => key !== 'callRecords').sort();
  assert.deepEqual(keys, [
    'evidenceCount', 'evidenceSource', 'ignoredTools', 'observedTools',
    'recognizedQueryTools', 'rejectionReason', 'successfulTools',
  ]);
}
