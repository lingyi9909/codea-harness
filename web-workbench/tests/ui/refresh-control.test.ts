import {test} from 'node:test';
import assert from 'node:assert/strict';
import {nextChatPollInterval,startChatPoll,type ChatPollState} from '../../apps/web/src/chatPolling.ts';
import {createDetailRefreshControl} from '../../apps/web/src/institutionDetailRefresh.ts';

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));

function fakeClock(){
  let now=0,seq=0;
  const tasks=new Map<number,{at:number;task:()=>void}>();
  return {
    get now(){return now;},
    get pending(){return tasks.size;},
    schedule:(task:()=>void,delay:number)=>{
      const id=++seq;tasks.set(id,{at:now+delay,task});return id;
    },
    cancel:(id:unknown)=>{tasks.delete(id as number);},
    advance:async(ms:number)=>{
      const target=now+ms;
      while(true){
        const next=[...tasks.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
        if(!next||next[1].at>target)break;
        const [id,entry]=next;
        tasks.delete(id);
        now=entry.at;
        await entry.task();
        await flush();
      }
      now=target;
    },
  };
}

test('chat polling keeps exact active/online/offline intervals',()=>{
  assert.equal(nextChatPollInterval(true,true),2500);
  assert.equal(nextChatPollInterval(true,false),2500);
  assert.equal(nextChatPollInterval(false,true),8000);
  assert.equal(nextChatPollInterval(false,false),5000);
});

test('chat polling recovers idle interval after idle snapshot without any SSE event',async()=>{
  const clock=fakeClock();
  const state:ChatPollState={active:true,connected:true};
  const times:number[]=[];
  const stop=startChatPoll({
    readState:()=>({...state}),
    request:async()=>{
      times.push(clock.now);
      // 前两次请求仍在执行中，第三次返回原生 idle 快照。
      return {active:times.length<3};
    },
    onResult:value=>{state.active=value.active;},
    schedule:clock.schedule,
    cancel:clock.cancel,
  });
  await flush();
  await clock.advance(2500);
  await clock.advance(2500);
  await clock.advance(8000+8000+8000);
  state.connected=false;
  await clock.advance(8000+5000);
  assert.deepEqual(times,[0,2500,5000,13000,21000,29000,37000,42000]);
  stop();
  assert.equal(clock.pending,0);
  await clock.advance(20000);
  assert.equal(times.length,8,'stopped poller must not schedule further requests');
});

test('chat polling reads live state reference without restarting the timer',async()=>{
  const clock=fakeClock();
  const state:ChatPollState={active:false,connected:true};
  const times:number[]=[];
  const stop=startChatPoll({
    readState:()=>({...state}),
    request:async()=>{
      times.push(clock.now);
      return {active:false};
    },
    onResult:()=>{},
    schedule:clock.schedule,
    cancel:clock.cancel,
  });
  await flush();
  await clock.advance(8000);
  state.active=true;
  await clock.advance(8000);
  await clock.advance(2500+2500);
  state.active=false;
  state.connected=false;
  await clock.advance(2500+5000+5000);
  assert.deepEqual(times,[0,8000,16000,18500,21000,23500,28500,33500]);
  stop();
});

test('detail refresh loads once on open, refreshes while active, stops on terminal, and honors manual refresh',()=>{
  const control=createDetailRefreshControl();
  let lastVersion=-1,requests=0;
  const sync=()=>{
    if(control.version===lastVersion)return;
    lastVersion=control.version;requests++;
  };

  // 首次打开已结束任务：正常加载一次，详情返回终态不应引发第二轮请求。
  control.select();sync();
  control.observe('SUCCEEDED');sync();
  assert.equal(requests,1);
  control.autoTick();sync();
  control.autoTick();sync();
  assert.equal(requests,1,'terminal task must stop auto refresh');
  control.manual();sync();
  control.observe('FAILED');sync();
  assert.equal(requests,2,'manual refresh always works');

  // 运行中任务随自动刷新更新，转入终态后立即停止。
  control.select();sync();
  control.observe('RUNNING');sync();
  assert.equal(requests,3);
  control.autoTick();sync();
  control.autoTick();sync();
  assert.equal(requests,5,'running task refreshes on auto tick');
  control.observe('SUCCEEDED');sync();
  control.autoTick();sync();
  assert.equal(requests,5,'status transition to terminal must not trigger an extra request');
  control.manual();sync();
  assert.equal(requests,6);
});
