/**
 * 对话状态轮询调度
 *
 * 职责：SSE 主通道之外的低频状态校验与断线恢复。
 * 每轮通过 readState 读取实时引用，不把业务状态放进 Effect 依赖，
 * 避免闭包陈旧导致任务结束后仍按执行中频率持续轮询或重复创建定时器。
 */
export const CHAT_POLL_INTERVAL={active:2500,idleOnline:8000,idleOffline:5000} as const;

export const nextChatPollInterval=(active:boolean,connected:boolean):number=>
  active?CHAT_POLL_INTERVAL.active:connected?CHAT_POLL_INTERVAL.idleOnline:CHAT_POLL_INTERVAL.idleOffline;

export type ChatPollState={active:boolean;connected:boolean};
export type ChatPollOptions<T>={
  readState:()=>ChatPollState;
  request:()=>Promise<T>;
  onResult?:(value:T)=>void;
  onError?:(error:unknown)=>void;
  schedule?:(task:()=>void,delay:number)=>unknown;
  cancel?:(task:unknown)=>void;
};

export function startChatPoll<T>(options:ChatPollOptions<T>):()=>void{
  const schedule=options.schedule??((task,delay)=>setTimeout(task,delay));
  const cancel=options.cancel??(task=>clearTimeout(task as ReturnType<typeof setTimeout>));
  let live=true;
  let timer:unknown;
  const poll=async()=>{
    const initial=options.readState();
    let delay=nextChatPollInterval(initial.active,initial.connected);
    try{
      const value=await options.request();
      if(!live)return;
      options.onResult?.(value);
      const latest=options.readState();
      delay=nextChatPollInterval(latest.active,latest.connected);
    }catch(error){
      if(!live)return;
      options.onError?.(error);
      const latest=options.readState();
      delay=nextChatPollInterval(latest.active,latest.connected);
    }finally{
      if(live)timer=schedule(poll,delay);
    }
  };
  void poll();
  return()=>{live=false;if(timer!==undefined)cancel(timer);};
}
