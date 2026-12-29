/**
 * OpenCode 只读快照统一读取：正常执行、启动恢复与停止复核对账共用。
 *
 * 一次并行读取会话活跃状态、收件箱、消息、权限、表单与已归属的子会话消息。
 * 表单接口在旧版 OpenCode 返回 404/405/501 时按兼容空列表处理；
 * 其他读取失败或返回格式异常必须标记 formCheckUnavailable，阻止误判成功。
 * 表单标题、字段与填写内容一律不落库，只读快照不触发 Prompt 重放。
 */
import {AuthProblem} from '../auth.ts';
import type {chatConnection} from '../modules/chat/connection.ts';
import type {PendingForm, PendingPermission} from './execution-state.ts';
import type {SnapshotMessage} from './result-evidence.ts';
import {readVerifiedChildMessages, type ChildSessionMessages} from './child-session-reader.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

export type SessionSnapshot = {
  active: Record<string, unknown>;
  inboxCount: number;
  messages: readonly SnapshotMessage[];
  /** R16-11：显式记录消息列表返回顺序（不改写全局 messages 顺序，供证据聚合器还原真实调用先后）。 */
  messageOrder?: 'desc' | 'asc';
  permissions: readonly PendingPermission[];
  forms: readonly PendingForm[];
  formCheckUnavailable: boolean;
  childSessions: readonly ChildSessionMessages[];
  childRejections: string[];
};

export type SnapshotOptions = {
  expectedDirectory: string;
  submittedAt?: number;
  onFormUnavailable?: () => void;
};

/** 读取当前会话未解决的表单；不可用时返回 unavailable=true，绝不猜测为空。 */
export async function readNativeForms(
  client: NativeClient,
  sessionID: string,
): Promise<{forms: PendingForm[]; unavailable: boolean}> {
  const formApi = client.session.form;
  if (!formApi || typeof formApi.list !== 'function') {
    return {forms: [], unavailable: false};
  }
  try {
    const native = await formApi.list({sessionID});
    if (!Array.isArray(native)) {
      return {forms: [], unavailable: true};
    }
    return {forms: native.filter(form => form.sessionID === sessionID), unavailable: false};
  } catch (error) {
    if (error instanceof AuthProblem &&
      ['OPENCODE_HTTP_404', 'OPENCODE_HTTP_405', 'OPENCODE_HTTP_501'].includes(error.code)) {
      return {forms: [], unavailable: false};
    }
    return {forms: [], unavailable: true};
  }
}

/** 一次只读快照；子会话读取器内部自行容错，旧版 OpenCode 无子会话时返回空列表。 */
export async function readSessionSnapshot(
  client: NativeClient,
  sessionID: string,
  options: SnapshotOptions,
): Promise<SessionSnapshot> {
  const childRejections: string[] = [];
  const [active, inbox, messages, permissions, formResult, childSessions] = await Promise.all([
    client.session.active(),
    client.session.inbox.list({sessionID}),
    client.message.list({sessionID, order: 'desc', limit: 100}),
    client.permission.list({sessionID}),
    readNativeForms(client, sessionID),
    readVerifiedChildMessages(client, sessionID, {
      expectedDirectory: options.expectedDirectory,
      ...(options.submittedAt !== undefined ? {submittedAt: options.submittedAt} : {}),
      onReject: reason => childRejections.push(reason),
    }),
  ]);
  if (formResult.unavailable) {
    options.onFormUnavailable?.();
  }
  return {
    active,
    inboxCount: inbox.length,
    messages: messages.data as unknown as readonly SnapshotMessage[],
    messageOrder: 'desc',
    permissions,
    forms: formResult.forms,
    formCheckUnavailable: formResult.unavailable,
    childSessions,
    childRejections,
  };
}
