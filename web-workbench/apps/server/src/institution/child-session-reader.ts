/**
 * Subagent 子会话归属读取（R14-2 / R14-7 统一正常执行与恢复/停止复核归属校验）。
 *
 * 业务背景：
 * - 主 Agent 可能通过 task/subagent 工具把业务查询委派给子会话执行；
 * - 子会话的查询证据只有在「父子关系链可核验、属于当前任务根会话、目录匹配、处于本轮时间窗」时才允许采纳。
 *
 * 安全边界（正常执行、重启恢复、停止复核三条路径统一遵守）：
 * - 只沿 parentID 链向下遍历（BFS，最多 2 层、最多 16 个子会话），绝不按标题或内容猜测归属；
 * - 每条子会话记录都复核其 parentID 等于上游会话 ID，防止客户端忽略过滤参数时串入其他 Session；
 * - expectedDirectory 为必传参数：未传入有效目录、子会话未提供 location.directory、
 *   或目录不在期望工作目录及其子路径内时，一律排除（fail-closed）；
 * - 传入 submittedAt 时，剔除创建时间早于本轮投递时间窗的子会话；
 * - 所有远端读取失败均降级为空列表，不阻断主会话自身的快照核验。
 */
import {isAbsolute, relative, resolve, sep} from 'node:path';
import type {SnapshotMessage} from './result-evidence.ts';

export type ChildSessionMessages = {
  sessionID: string;
  parentSessionID: string;
  createdAt?: number;
  directory?: string;
  messages: readonly SnapshotMessage[];
};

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

/** 严格目录归属校验：期望目录必填，子会话目录必须显式存在且位于期望目录内（Windows 忽略盘符/路径大小写）。 */
function withinDirectory(expected: string | undefined, actual: unknown): boolean {
  if (!expected || !expected.trim() || typeof actual !== 'string' || !actual.trim()) {
    return false;
  }
  let root = resolve(expected);
  let target = resolve(actual);
  if (process.platform === 'win32') {
    root = root.toLowerCase();
    target = target.toLowerCase();
  }
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/**
 * 读取根会话直接/间接子会话的消息快照，供统一查询证据聚合器按 SUBAGENT 来源核验。
 * 父子关系与目录归属在本模块统一把关；消息级时间过滤同时由聚合器基于 submittedAt 兜底。
 */
export async function readVerifiedChildMessages(
  client: unknown,
  rootSessionID: string,
  options: {
    /** 期望的场景工作目录（必传）：正常、恢复与停止复核路径统一传入。 */
    expectedDirectory: string;
    maxSessions?: number;
    /** 本轮 Prompt 投递时间戳（毫秒），可选用于在读阶段剔除历史旧子会话。 */
    submittedAt?: number;
    timeSkewMs?: number;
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
  const minChildCreatedAt = options.submittedAt !== undefined ? options.submittedAt - skewMs : undefined;
  const result: ChildSessionMessages[] = [];
  const visited = new Set<string>([rootSessionID]);
  // 队列记录当前父会话 ID 与层级，最多遍历 2 层子会话（子 Agent 再嵌套一层）。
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
      if (!child || typeof child.id !== 'string' || !child.id ||
        child.parentID !== current.id || visited.has(child.id)) {
        continue;
      }
      if (!withinDirectory(options.expectedDirectory, child.location?.directory)) {
        continue;
      }
      if (minChildCreatedAt !== undefined && typeof child.time?.created === 'number' &&
        child.time.created < minChildCreatedAt) {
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
          ...(typeof child.location?.directory === 'string'
            ? {directory: child.location.directory} : {}),
          messages,
        });
      } catch {
        // 单个子会话消息读取失败不影响其他子会话或主会话证据。
      }
    }
  }
  return result;
}
