/**
 * 停止不可确认任务的运行期低频复核与安全释放（R3）。
 *
 * 业务背景：
 * - 表单/权限阻断或超时请求 interrupt() 后，若无法确认原生 Session 已停止，
 *   不能写终态并立即释放并发名额，否则原生执行仍在后台运行且下次启动失去对账依据。
 * - 仅依赖服务重启恢复并发能力会导致长时间占用；本模块在运行期间低频复核，
 *   一旦确认停止即复用原 Session 只读对账规则安全落库并释放占位。
 *
 * 设计说明（Java 阅读提示）：
 * - 类似定时任务 + 状态机补偿器：保留占位（fail-closed）直到停止被证实；
 * - 复核仍调用与正常执行一致的 interruptAndVerifyStop，不在两条路径上分叉。
 */
import {
  DIAGNOSTIC_EVENT,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
} from './constants.ts';
import {reconcileDispatchedTask, type RecoveryContext} from './recovery.ts';
import {interruptAndVerifyStop} from './native-stop.ts';

export type UnconfirmedStopEntry = {
  taskId: string;
  sessionID: string;
  reason: string;
  attempts: number;
};

export type UnconfirmedStopMonitorHost = RecoveryContext & {
  /** 安全释放后补位消费队列。 */
  onRelease: (taskId: string) => void;
};

/** 登记停止不可确认的任务；同类重复登记只更新原因，不重置尝试次数。 */
export function registerUnconfirmedStop(
  entries: Map<string, UnconfirmedStopEntry>,
  taskId: string,
  sessionID: string,
  reason: string,
): void {
  const existing = entries.get(taskId);
  entries.set(taskId, {
    taskId,
    sessionID,
    reason,
    attempts: existing?.attempts ?? 0,
  });
}

/**
 * 低频复核所有停止不可确认任务。
 * 返回本次被安全释放的任务 ID 列表，供调度器补位消费队列。
 */
export async function recheckUnconfirmedStops(
  entries: Map<string, UnconfirmedStopEntry>,
  host: UnconfirmedStopMonitorHost,
): Promise<string[]> {
  const released: string[] = [];
  for (const entry of [...entries.values()]) {
    if (host.stopSignal.aborted) {
      break;
    }
    const row = host.tasks.byId(entry.taskId);
    if (!row || row.status !== 'RUNNING') {
      // 任务已被其他路径落终态或被清理，安全释放占位。
      entries.delete(entry.taskId);
      released.push(entry.taskId);
      continue;
    }
    let stopped = false;
    try {
      const client = await host.nativeConnection();
      stopped = await interruptAndVerifyStop(client, entry.sessionID);
    } catch {
      stopped = false;
    }
    entry.attempts++;
    if (!stopped) {
      // 仍无法确认停止：继续保留安全占位，达到上限仅写诊断，绝不盲目释放。
      if (entry.attempts === INSTITUTION_LIMITS.UNCONFIRMED_STOP_MAX_ATTEMPTS) {
        host.note(entry.taskId, DIAGNOSTIC_EVENT.INTERRUPT_UNVERIFIED, 'WARN',
          INSTITUTION_ERROR_CODE.INTERRUPT_UNVERIFIED);
      }
      continue;
    }
    // 已确认停止：复用启动恢复的原 Session 只读对账规则确定最终业务结论。
    host.note(entry.taskId, DIAGNOSTIC_EVENT.INTERRUPT_STOP_CONFIRMED);
    entries.delete(entry.taskId);
    const settled = await reconcileDispatchedTask({...row, session_id: entry.sessionID}, host);
    if (!settled) {
      // 对账过程中再次发现停止不可确认，重新登记占位。
      registerUnconfirmedStop(entries, entry.taskId, entry.sessionID, entry.reason);
      continue;
    }
    released.push(entry.taskId);
  }
  for (const taskId of released) {
    host.onRelease(taskId);
  }
  return released;
}
