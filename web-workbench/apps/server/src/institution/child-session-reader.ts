/**
 * Subagent 子会话归属读取（统一正常执行、重启恢复与停止复核归属规则）。
 *
 * 业务背景：
 * - 工作台启动根目录（如 D:\teamai）下可同时存在机构报文（D:\teamai\institution）、
 *   公管问题（D:\teamai\public）等多个业务场景目录；
 * - 子会话证据只允许来自当前任务「实际生效场景目录」（或其合法下级目录），
 *   绝不能因为同属一个启动根目录就跨场景采纳证据。
 *
 * 统一安全边界（本模块是唯一实现，三条路径与状态机共用同一组纯函数）：
 * 1. 父子链归属：parentID 必须等于当前核验的父会话 ID，杜绝客户端忽略过滤参数串入其他 Session；
 * 2. 目录归属：expectedDirectory 必传（实际场景目录，非启动根目录），子会话目录必须等于它或位于其下，
 *    且通过路径段逐级比对（不用字符串 startsWith），兼容盘符/大小写/斜杠/相对路径与 Junction 软链；
 * 3. 轮次归属：传入 submittedAt 时剔除早于本轮投递时间窗（扣时钟容差）的历史子会话；
 * 4. 拒绝可追踪：通过 onReject 回调上报具体原因码，不读取被拒绝子会话的消息内容。
 */
import {existsSync, realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {TOOL_IGNORE_REASON} from './query-evidence-diagnostics.ts';
import type {SnapshotMessage} from './result-evidence.ts';

export type ChildSessionMessages = {
  sessionID: string;
  parentSessionID: string;
  createdAt?: number;
  directory?: string;
  messages: readonly SnapshotMessage[];
  /** R16-11：记录子会话消息列表的原始排序（message.list 使用 order:'desc'）。 */
  messageOrder?: 'desc' | 'asc';
};

export type ChildRejectReason =
  | typeof TOOL_IGNORE_REASON.CHILD_SESSION_DIRECTORY_MISMATCH
  | typeof TOOL_IGNORE_REASON.CHILD_SESSION_OWNER_MISMATCH
  | typeof TOOL_IGNORE_REASON.CHILD_SESSION_ROUND_MISMATCH;

export type ChildVerificationRule = {
  expectedParentID: string;
  /** 实际生效的场景目录（例如 prepared.binding.directory 或已核验根 Session 的 location.directory）。 */
  expectedDirectory: string;
  /** 本轮最早允许的子会话创建时间（已扣时钟容差），可选。 */
  minCreatedAt?: number;
};

type CandidateCheck =
  | {ok: true}
  | {ok: false; reason: ChildRejectReason};

type SessionListItem = {
  id?: string;
  parentID?: string | null;
  time?: {created?: number};
  location?: {directory?: string};
};

type ChildReaderClient = {
  session?: {
    list?: (input: {parentID: string; order: 'desc'; limit: number}) => Promise<unknown>;
  };
  message?: {
    list?: (input: {sessionID: string; order: 'desc'; limit: number}) => Promise<{data?: unknown} | unknown>;
  };
};

function extractListData(value: unknown): SessionListItem[] {
  if (Array.isArray(value)) {
    return value as SessionListItem[];
  }
  if (value && typeof value === 'object' && Array.isArray((value as {data?: unknown}).data)) {
    return (value as {data: SessionListItem[]}).data;
  }
  return [];
}

/**
 * 路径分段规范化（兼容 Windows 盘符/目录大小写、正反斜杠、相对路径以及存在的 Junction/软链）：
 * - 真实存在且可访问的本地绝对路径先用 realpath 解开 Junction/软链，防止链接跨目录逃逸；
 * - 模拟测试或不可访问路径退回纯词法规范化（解析 . 与 ..），不抛异常；
 * - Windows 盘符路径统一忽略大小写比较（无论测试运行在 Windows 还是 macOS/Linux）。
 */
function normalizeDirectorySegments(dirPath: string | undefined): string[] | null {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    return null;
  }
  const trimmed = dirPath.trim();
  const driveStyle = /^[A-Za-z]:[\\/]/.test(trimmed);
  let resolvedPath = trimmed;
  try {
    if ((isAbsolute(trimmed) || (driveStyle && process.platform === 'win32')) && existsSync(trimmed)) {
      resolvedPath = realpathSync.native(trimmed);
    }
  } catch {
    // realpath 失败（如路径不可达）时退回词法规范化，目录边界仍然按段严格比对。
  }
  const unified = resolvedPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const isDrivePath = /^[A-Za-z]:\//.test(unified);
  const ignoreCase = process.platform === 'win32' || isDrivePath || driveStyle;
  const parts: string[] = [];
  for (const raw of unified.split('/')) {
    const part = raw.trim() === '.' ? '' : raw;
    if (!part) {
      continue;
    }
    if (part === '..') {
      // 到达盘符根或文件系统根后不再向上弹出，保证 `../` 不能逃出根边界。
      if (parts.length > 0 && parts[parts.length - 1] !== '..' &&
        !(parts.length === 1 && /^[A-Za-z]:$/.test(parts[0]))) {
        parts.pop();
      } else if (!isDrivePath && !unified.startsWith('/')) {
        parts.push('..');
      }
      continue;
    }
    parts.push(ignoreCase ? part.toLowerCase() : part);
  }
  return parts.length ? parts : null;
}

/** 判断 target 是否等于 expected 或位于 expected 下级目录（逐级路径段比较，不使用字符串 startsWith）。 */
export function isWithinSceneDirectory(
  expected: string | undefined,
  actual: string | undefined,
): boolean {
  const rootSegments = normalizeDirectorySegments(expected);
  const targetSegments = normalizeDirectorySegments(actual);
  if (!rootSegments || !targetSegments || targetSegments.length < rootSegments.length) {
    return false;
  }
  return rootSegments.every((segment, index) => segment === targetSegments[index]);
}

/** 判断两个目录是否指向同一场景目录（规范化后完全相同）。 */
export function isSameSceneDirectory(a: string | undefined, b: string | undefined): boolean {
  return isWithinSceneDirectory(a, b) && isWithinSceneDirectory(b, a);
}

/**
 * 子会话候选核验统一入口（读取器、状态机快照复核、原生事件归属共用同一规则）。
 * 返回具体拒绝原因码，便于在诊断 ignoredTools 中精确展示。
 */
export function verifyChildSessionCandidate(
  child: {id?: unknown; parentID?: unknown; createdAt?: number; directory?: unknown},
  rule: ChildVerificationRule,
): CandidateCheck {
  if (typeof child.id !== 'string' || !child.id || child.parentID !== rule.expectedParentID) {
    return {ok: false, reason: TOOL_IGNORE_REASON.CHILD_SESSION_OWNER_MISMATCH};
  }
  if (typeof child.directory !== 'string' ||
    !isWithinSceneDirectory(rule.expectedDirectory, child.directory)) {
    return {ok: false, reason: TOOL_IGNORE_REASON.CHILD_SESSION_DIRECTORY_MISMATCH};
  }
  if (rule.minCreatedAt !== undefined && typeof child.createdAt === 'number' &&
    child.createdAt < rule.minCreatedAt) {
    return {ok: false, reason: TOOL_IGNORE_REASON.CHILD_SESSION_ROUND_MISMATCH};
  }
  return {ok: true};
}

/**
 * 读取根会话直接/间接子会话的消息快照，供统一查询证据聚合器按 SUBAGENT 来源核验。
 * 被拒绝的子会话既不读取消息、也不继续向下扩展其子级，避免跨目录父会话成为桥接跳板。
 */
export async function readVerifiedChildMessages(
  client: unknown,
  rootSessionID: string,
  options: {
    /** 实际生效的场景工作目录（必传，禁止传工作台启动根目录代替场景目录）。 */
    expectedDirectory: string;
    maxSessions?: number;
    /** 本轮 Prompt 投递时间戳（毫秒），可选用于剔除历史旧子会话。 */
    submittedAt?: number;
    timeSkewMs?: number;
    /** 子会话被拒绝时的原因回调（只上报原因码，不含路径或业务内容）。 */
    onReject?: (reason: ChildRejectReason) => void;
  },
): Promise<ChildSessionMessages[]> {
  const typed = client as ChildReaderClient | undefined;
  if (!typed?.session || typeof typed.session.list !== 'function' ||
    !typed.message || typeof typed.message.list !== 'function' ||
    !options.expectedDirectory || !options.expectedDirectory.trim()) {
    return [];
  }
  const sessionList = typed.session.list;
  const messageList = typed.message.list;
  const maxSessions = Math.max(1, Math.min(options.maxSessions ?? 16, 32));
  const skewMs = options.timeSkewMs ?? 2000;
  const minCreatedAt = options.submittedAt !== undefined ? options.submittedAt - skewMs : undefined;
  const result: ChildSessionMessages[] = [];
  const visited = new Set<string>([rootSessionID]);
  const queue: Array<{id: string; depth: number}> = [{id: rootSessionID, depth: 0}];

  while (queue.length > 0 && result.length < maxSessions) {
    const current = queue.shift()!;
    if (current.depth >= 2) {
      continue;
    }
    let children: SessionListItem[];
    try {
      const page = await sessionList({parentID: current.id, order: 'desc', limit: 50});
      children = extractListData(page);
    } catch {
      continue;
    }
    for (const child of children) {
      if (result.length >= maxSessions) {
        break;
      }
      if (!child || typeof child.id !== 'string' || !child.id || visited.has(child.id)) {
        continue;
      }
      const check = verifyChildSessionCandidate({
        id: child.id,
        parentID: child.parentID,
        ...(typeof child.time?.created === 'number' ? {createdAt: child.time.created} : {}),
        ...(child.location?.directory !== undefined ? {directory: child.location.directory} : {}),
      }, {expectedParentID: current.id, expectedDirectory: options.expectedDirectory, minCreatedAt});
      if (!check.ok) {
        options.onReject?.(check.reason);
        continue;
      }
      visited.add(child.id);
      queue.push({id: child.id, depth: current.depth + 1});
      try {
        const page = await messageList({sessionID: child.id, order: 'desc', limit: 100});
        const messages = extractListData(page) as unknown as readonly SnapshotMessage[];
        result.push({
          sessionID: child.id,
          parentSessionID: current.id,
          ...(typeof child.time?.created === 'number' ? {createdAt: child.time.created} : {}),
          ...(typeof child.location?.directory === 'string' ? {directory: child.location.directory} : {}),
          messages,
          messageOrder: 'desc',
        });
      } catch {
        // 单个子会话消息读取失败不影响其他子会话或主会话证据。
      }
    }
  }
  return result;
}
