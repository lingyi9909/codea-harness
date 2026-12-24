import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {AuthProblem,LocalAuth} from '../../apps/server/src/auth.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry} from '../../apps/server/src/execution-registry.ts';
import {InstitutionTaskStore} from '../../apps/server/src/institution-task-store.ts';
import {InstitutionIntegration} from '../../apps/server/src/institution-integration.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

const skillName='institution-log-query';
type Skill={id:string;name:string;path:string;content:string};
type Catalog={location:{directory:string};data:Skill[]};
type ReadCatalog=(attempt:number,directory:string)=>Catalog|Promise<Catalog>;
const skill=(directory:string,id='current-skill'):Skill=>({
  id,name:skillName,path:join(directory,'.opencode','skills',id,'SKILL.md'),content:'PRIVATE_SKILL_CONTENT',
});

// Exercise the real queue/config/SQLite lifecycle; only the external native service is replaced.
async function execute(readCatalog:ReadCatalog,count=1){
  const root=await realTempDir('institution-skill-');
  const workspace=join(root,'project');await mkdir(workspace);
  const sceneConfig=new SceneConfigStore(workspace);await sceneConfig.initialize();
  const current=sceneConfig.read();
  await sceneConfig.save({...current.config,scenes:{...current.config.scenes,
    'institution-message':{directory:workspace,executor:{type:'skill',name:skillName}}}},current.revision);
  const db=join(root,'tasks.sqlite'),tasks=new InstitutionTaskStore(db,workspace);
  let reads=0,creates=0;
  const prompts:Array<{sessionID:string;skills:{id:string}[]}>=[];
  const native={
    skill:{list:async(input:{location:{directory:string}})=>{
      assert.equal(input.location.directory,workspace);
      return readCatalog(++reads,workspace);
    }},
    model:{list:async()=>({data:[{id:'kimi',name:'Kimi',providerID:'private',enabled:true}]})},
    session:{
      create:async(input:{location:unknown;permissions:unknown})=>{
        creates++;return {id:'native-'+randomUUID(),location:input.location,permissions:input.permissions};
      },
      prompt:async(input:{sessionID:string;skills:{id:string}[]})=>{prompts.push(input);return {id:'accepted'};},
      active:async()=>({}),inbox:{list:async()=>[]},remove:async()=>({}),interrupt:async()=>({interrupted:true}),
    },
    message:{list:async()=>({data:[
      {id:'tool-call',type:'assistant',finish:'tool-calls',time:{completed:Date.now()},
        content:[{type:'tool',tool:'dbhub_execute_sql',callID:'call-1',state:{status:'success'}}]},
      {id:'answer',type:'assistant',finish:'stop',
        time:{completed:Date.now()},content:[{type:'text',text:'实际排查结果'}]},
    ]})},
    permission:{list:async()=>[]},
  };
  const connection=async()=>native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
  const execution=new ExecutionRegistry([],connection,{
    workspace,singleServiceIdentity:'single:'+'f'.repeat(64),
  });
  const service=new InstitutionIntegration({clientId:'platform-b',databasePath:db},{
    workspace,sceneConfig,sceneAccess:new SceneAccessStore(workspace),
    auth:new LocalAuth('unused',4176),execution,nativeConnection:connection,
  },tasks);
  try{
    const ids=Array.from({length:count},(_,i)=>service.create('user-hash','req-'+i,
      '2026-12-14','PRIVATE_MSG_SN','gateway-service','customer-001').data.taskId);
    const end=Date.now()+6000;
    while(Date.now()<end){
      const states=ids.map(id=>tasks.get('platform-b','user-hash',id)!);
      if(states.every(row=>['SUCCEEDED','FAILED','UNKNOWN'].includes(row.status))){
        return {states,reads,creates,prompts,workspace,
          events:ids.flatMap(id=>tasks.eventsAdmin(id,0,100).items)};
      }
      await delay(10);
    }
    assert.fail('tasks should finish within the bounded Skill lookup window');
  }finally{service.close();await rm(root,{recursive:true,force:true});}
}

test('a temporarily missing configured Skill recovers before creating one session and sending one prompt',async()=>{
  const value=await execute((attempt,directory)=>({location:{directory},
    data:attempt===1?[]:[skill(directory)]}));
  assert.equal(value.states[0].status,'SUCCEEDED');
  assert.equal(value.creates,1);
  assert.equal(value.prompts.length,1);
  assert.deepEqual(value.prompts[0].skills,[{id:'current-skill'}]);
  assert.ok(value.events.some(event=>event.eventType==='SKILL_LOOKUP_RETRY'));
  assert.ok(value.events.some(event=>event.eventType==='SKILL_LOOKUP_RECOVERED'));
  const diagnostics=JSON.stringify(value.events);
  assert.ok(!diagnostics.includes(value.workspace),'diagnostics use a directory fingerprint');
  assert.ok(!diagnostics.includes('PRIVATE_SKILL_CONTENT'));
  assert.ok(!diagnostics.includes('PRIVATE_MSG_SN'));
});

test('two different Skills sharing a name are reported as ambiguous before model execution',async()=>{
  const value=await execute((_,directory)=>({location:{directory},
    data:[skill(directory,'global-skill'),skill(directory,'project-skill')]}));
  assert.equal(value.states[0].error_code,'INSTITUTION_SKILL_AMBIGUOUS');
  assert.equal(value.states[0].status,'FAILED');
  assert.equal(value.creates,0);
  assert.equal(value.prompts.length,0);
  assert.equal(value.reads,1,'do not retry or choose an arbitrary same-name Skill');
});

test('a consistently missing Skill fails after bounded read retries without creating a session',async()=>{
  const value=await execute((_,directory)=>({location:{directory},data:[]}));
  assert.equal(value.states[0].error_code,'INSTITUTION_SKILL_NOT_FOUND');
  assert.equal(value.states[0].status,'FAILED');
  assert.ok(value.reads>1&&value.reads<=4);
  assert.equal(value.creates,0);
  assert.equal(value.prompts.length,0);
  const event=value.events.find(event=>event.eventType==='SKILL_LOOKUP_RESULT');
  assert.ok(event?.detail,'missing/ambiguous counts must be available in task diagnostics');
  const diagnostic=JSON.parse(event.detail);
  assert.equal(diagnostic.skill,skillName);
  assert.equal(diagnostic.nameMatches,0);
});

for(const [label,error,retry] of [
  ['temporary native HTTP 503',new AuthProblem(502,'OPENCODE_HTTP_503'),true],
  ['network disconnection',new Error('fetch failed: ECONNRESET'),true],
  ['native HTTP 400',new AuthProblem(502,'OPENCODE_HTTP_400'),false],
  ['native HTTP 401',new AuthProblem(502,'OPENCODE_HTTP_401'),false],
] as const){
  test(label+' during Skill discovery '+(retry?'recovers without duplicate execution':'fails without retry'),async()=>{
    const value=await execute((attempt,directory)=>{
      if(attempt===1)throw error;
      return {location:{directory},data:[skill(directory)]};
    });
    assert.equal(value.states[0].status,retry?'SUCCEEDED':'FAILED');
    assert.equal(value.reads,retry?2:1);
    assert.equal(value.creates,retry?1:0);
    assert.equal(value.prompts.length,retry?1:0);
    if(!retry)assert.equal(value.states[0].error_code,(error as AuthProblem).code);
  });
}

test('a catalog from another directory is unavailable and never retried as missing',async()=>{
  const value=await execute((_,directory)=>({location:{directory:join(directory,'other')},data:[skill(directory)]}));
  assert.equal(value.states[0].error_code,'INSTITUTION_SKILL_DIRECTORY_MISMATCH');
  assert.equal(value.reads,1);
  assert.equal(value.prompts.length,0);
});

test('a matching entry without a usable ID is a malformed catalog, not a missing Skill',async()=>{
  const value=await execute((_,directory)=>({location:{directory},data:[skill(directory,'')]}));
  assert.equal(value.states[0].error_code,'INSTITUTION_SKILL_ID_INVALID');
  assert.equal(value.creates,0);
});

test('concurrent tasks recover their own Skill lookups with one distinct session each',async()=>{
  const value=await execute((attempt,directory)=>({location:{directory},data:attempt<=3?[]:[skill(directory)]}),3);
  assert.ok(value.states.every(row=>row.status==='SUCCEEDED'));
  assert.equal(value.creates,3);
  assert.equal(value.prompts.length,3);
  assert.equal(new Set(value.prompts.map(prompt=>prompt.sessionID)).size,3);
});

test('a prior successful task never supplies a stale Skill ID to another task whose catalog stays empty',async()=>{
  const value=await execute((attempt,directory)=>({location:{directory},data:attempt===1?[skill(directory)]:[]}),2);
  assert.equal(value.states[0].status,'SUCCEEDED');
  assert.equal(value.states[1].error_code,'INSTITUTION_SKILL_NOT_FOUND');
  assert.equal(value.creates,1);
  assert.equal(value.prompts.length,1);
});

test('persistent native catalog HTTP 503 stops retrying and preserves the upstream failure code',async()=>{
  const value=await execute(()=>{throw new AuthProblem(502,'OPENCODE_HTTP_503');});
  assert.equal(value.states[0].status,'FAILED');
  assert.equal(value.states[0].error_code,'OPENCODE_HTTP_503');
  assert.ok(value.reads>1&&value.reads<=4);
  assert.equal(value.creates,0);
  assert.equal(value.prompts.length,0);
});

test('a malformed catalog is not treated as a temporarily missing Skill',async()=>{
  const value=await execute((_,directory)=>({location:{directory},data:null} as unknown as Catalog));
  assert.equal(value.states[0].error_code,'INSTITUTION_SKILL_CATALOG_UNAVAILABLE');
  assert.equal(value.reads,1);
  assert.equal(value.creates,0);
});
