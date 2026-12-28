/**
 * 接口任务详情刷新控制
 *
 * 职责：决定何时需要重读已选中任务的详情与日志。
 * 刷新计数只由「首次选中、运行中自动刷新、手动刷新」递增；
 * 详情返回终态时仅记录状态，不再改变计数，避免状态切换引发额外一轮请求。
 */
export type DetailRefreshStatus='QUEUED'|'RUNNING'|'SUCCEEDED'|'FAILED'|'UNKNOWN';
const activeStatus=(status:DetailRefreshStatus|null)=>status===null||status==='QUEUED'||status==='RUNNING';

export function createDetailRefreshControl(){
  let status:DetailRefreshStatus|null=null;
  let version=0;
  return {
    get version(){return version;},
    select(){status=null;version++;return version;},
    observe(next:DetailRefreshStatus){status=next;},
    autoTick(){if(activeStatus(status))version++;return version;},
    manual(){version++;return version;},
  };
}
