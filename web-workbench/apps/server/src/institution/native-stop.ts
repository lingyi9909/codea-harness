/**
 * 原生 Session 中断结果确认。
 *
 * 业务背景：
 * - 表单/权限阻断或执行超时时工作台会请求 OpenCode 中断 Session；
 * - 但 interrupt() 调用失败、或返回后 Session 仍处于 active，说明无法确认
 *   模型与下游工具已经停止。此时直接写 FAILED 并释放名额会导致实际执行继续占用资源，
 *   且下次启动失去对账依据。
 *
 * 设计原则：
 * - 只有“interrupt 调用成功 + 短暂复核后 active 不再包含该 Session”才认定已停止；
 * - 任何异常或仍活跃状态都返回 false，由上层保留 RUNNING/DISPATCHED 与并发占位，
 *   交由重启后的原 Session 只读对账继续确认真实结果。
 */
import {setTimeout as delay} from 'node:timers/promises';
import type {chatConnection} from '../modules/chat/connection.ts';
import {DIAGNOSTIC_EVENT, INSTITUTION_ERROR_CODE} from './constants.ts';

type NativeClient = Awaited<ReturnType<ReturnType<typeof chatConnection>>>;

const STOP_VERIFY_DELAYS_MS = [200, 400] as const;

/** 判断原生 active 快照中该 Session 是否仍在执行。 */
export async function isNativeSessionActive(client: NativeClient, sessionID: string): Promise<boolean> {
  const active = await client.session.active();
  return Boolean(active[sessionID]);
}

/**
 * 请求中断并确认原生会话确已停止。
 * 返回 true 表示可安全结束任务；false 表示停止状态不可确认。
 */
export async function interruptAndVerifyStop(
  client: NativeClient,
  sessionID: string,
): Promise<boolean> {
  try {
    await client.session.interrupt({sessionID});
  } catch {
    return false;
  }
  for (const waitMs of STOP_VERIFY_DELAYS_MS) {
    try {
      if (!(await isNativeSessionActive(client, sessionID))) {
        return true;
      }
    } catch {
      return false;
    }
    await delay(waitMs);
  }
  try {
    return !(await isNativeSessionActive(client, sessionID));
  } catch {
    return false;
  }
}

/**
 * 中断确认与「停止不可确认」诊断/占位登记的统一入口。
 * 正常执行与启动恢复对账共用，避免两条路径分叉或重复记录。
 */
export async function interruptWithUnconfirmedReport(
  client: NativeClient,
  sessionID: string,
  taskId: string,
  report: {
    note: (eventType: string, detail?: string) => void;
    onUnconfirmedStop?: (taskId: string, sessionID: string, reason: string) => void;
  },
  reason: string = INSTITUTION_ERROR_CODE.INTERRUPT_UNVERIFIED,
): Promise<boolean> {
  if (await interruptAndVerifyStop(client, sessionID)) {
    return true;
  }
  report.note(DIAGNOSTIC_EVENT.INTERRUPT_UNVERIFIED, reason);
  report.onUnconfirmedStop?.(taskId, sessionID, reason);
  return false;
}
