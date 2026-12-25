/**
 * Subagent 子会话归属读取（R14-2）。
 *
 * 业务背景：
 * - 主 Agent 可能通过 task/subagent 工具把业务查询委派给子会话执行；
 * - 子会话的查询证据只有在「父子关系链可核验、属于当前任务根会话、目录匹配」时才允许采纳。
 *
 * 安全边界：
 * - 只沿 parentID 链向下遍历（BFS，最多 2 层、最多 16 个子会话），绝不按标题或内容猜测归属；
 * - 每条子会话记录都复核其 parentID 等于上游会话 ID，防止客户端忽略过滤参数时串入其他 Session；
 * - 目录信息存在时必须与当前任务工作目录一致或位于其子路径内；
 * - 所有远端读取失败均降级为空列表，不阻断主会话自身的快照核验。
 */
import {isAbsolute, relative, resolve} from 'node:path';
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

function withinDirectory(expected: string | undefined, actual: unknown): boolean {
  if (!expected || typeof actual !== 'string' || !actual) {
    return true;
  }
  const root = resolve(expected);
  const target = resolve(actual);
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 读取根会话直接/间接子会话的消息快照，供统一查询证据聚合器按 SUBAGENT 来源核验。
 * 轮次时间过滤由聚合器基于 baseline.submittedAt 执行，这里只负责父子与目录归属。
 */
export async function readVerifiedChildMessages(
  client: unknown,
  rootSessionID: string,
  options: {maxSessions?: number; expectedDirectory?: string} = {},
): Promise<ChildSessionMessages[]> {
  const typed = client as ChildReaderClient | undefined;
  if (!typed?.session || typeof typed.session.list !== 'function' ||
    !typed.message || typeof typed.message.list !== 'function') {
    return [];
  }
  const sessionList = typed.session.list;
  const messageList = typed.message.list;
  const maxSessions = Math.max(1, Math.min(options.maxSessions ?? 16, 32));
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
