import {test} from 'node:test';
import {realTempDir} from '../support/temp-dir.ts';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {SceneAccessStore} from '../../apps/server/src/scene-access.ts';
import {ExecutionRegistry,singleServicePermissions} from '../../apps/server/src/execution-registry.ts';
import {LocalAuth} from '../../apps/server/src/auth.ts';
import {createApp} from '../../apps/server/src/app.ts';
import {
  InstitutionTaskStore,institutionDayRange,institutionIntegrationConfig,
} from '../../apps/server/src/institution-integration.ts';
import type {chatConnection} from '../../apps/server/src/modules/chat/connection.ts';

const prefix='/api/v1/integrations/institution/investigations';
type InjectResult={statusCode:number;body:string;json:()=>any};
test('institution API needs no application secret or IP allowlist, and validates day boundaries',()=>{
  const defaults=institutionIntegrationConfig({});
  assert.equal(defaults.clientId,'platform-b');
  assert.ok(defaults.databasePath.endsWith('institution-api.sqlite'));
  const obsolete=institutionIntegrationConfig({
    HARNESS_INSTITUTION_API_KEY:'ignored-legacy-key',
    HARNESS_INSTITUTION_API_ALLOWED_IPS:'0.0.0.0',
  });
  assert.deepEqual(obsolete,defaults,'obsolete key/allowlist settings must not gate API availability');
  assert.throws(()=>institutionIntegrationConfig({
    HARNESS_INSTITUTION_API_CLIENT_ID:' invalid identifier',
  }),/CLIENT_CONFIG/);
  assert.deepEqual(institutionDayRange('2026-11-22'),{
    from:Date.parse('2026-11-22T00:00:00+08:00'),
    to:Date.parse('2026-11-23T00:00:00+08:00'),
  });
  assert.throws(()=>institutionDayRange('2026-02-30'),/INVALID_INSTITUTION_DATE/);
});

test('persistent store deduplicates requests and never automatically retries after restart',async()=>{
  const root=await realTempDir('institution-store-');
  try{
    const db=join(root,'tasks.sqlite');
    const first=new InstitutionTaskStore(db);
    const a=first.create('b','user-hash','req-1','2026-11-22','000123','gateway-service','customer-001');
    const b=first.create('b','user-hash','req-1','2026-11-22','000123','gateway-service');
    assert.equal(a.created,true);
    assert.equal(a.row.external_user_id,'customer-001');
    assert.equal(b.created,false);
    assert.equal(b.row.id,a.row.id);
    assert.throws(()=>first.create('b','user-hash','req-1','2026-11-22','000124','gateway-service'),/REQUEST_ID_PAYLOAD_CONFLICT/);
    assert.equal(first.take()?.id,a.row.id);
    first.close();
    const restored=new InstitutionTaskStore(db);
    assert.equal(restored.get('b','user-hash',a.row.id)?.status,'UNKNOWN');
    assert.equal(restored.get('b','other',a.row.id),undefined);
    assert.equal(restored.take(),undefined,'a crashed task must not re-execute');
    assert.equal(restored.usageAdmin().users[0].externalUserId,'customer-001');
    restored.close();
  }finally{await rm(root,{recursive:true,force:true});}
});

test('gateway service survives storage reopen and participates in requestId deduplication',async()=>{
  const root=await realTempDir('institution-gateway-');
  const path=join(root,'tasks.sqlite');
  let store=new InstitutionTaskStore(path);
  try{
    const first=store.create('b','owner','req-1','2026-11-22','000123','gateway-a','customer-001');
    assert.equal(first.row.gateway_service_name,'gateway-a');
    assert.equal(first.row.external_user_id,'customer-001');
    assert.equal(store.create('b','owner','req-1','2026-11-22','000123','gateway-a','customer-001').created,false);
    assert.throws(()=>store.create('b','owner','req-1','2026-11-22','000123','gateway-b','customer-001'),/REQUEST_ID_PAYLOAD_CONFLICT/);
    store.close();store=new InstitutionTaskStore(path);
    assert.equal(store.detailAdmin(first.row.id).gatewayServiceName,'gateway-a');
    assert.equal(store.get('b','owner',first.row.id)?.status,'UNKNOWN','reopen must not rerun pending tasks');
    assert.equal(store.create('b','owner','req-1','2026-11-22','000123','gateway-a','customer-001').row.id,first.row.id);
  }finally{store.close();await rm(root,{recursive:true,force:true});}
});

test('upgrade of legacy institution API database preserves tasks and previous irrecoverable hashes',async()=>{
  const root=await realTempDir('institution-legacy-');
  try{
    const path=join(root,'old.sqlite');
    const legacy=new DatabaseSync(path);
    legacy.exec("CREATE TABLE institution_api_tasks ("+
      "id TEXT PRIMARY KEY,client_id TEXT NOT NULL,user_hash TEXT NOT NULL,"+
      "request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,day TEXT NOT NULL,msg_sn TEXT NOT NULL,"+
      "status TEXT NOT NULL,session_id TEXT,result_text TEXT,error_code TEXT,"+
      "created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,"+
      "UNIQUE(client_id,user_hash,request_id));");
    const oldHash=createHash('sha256').update(JSON.stringify(['2026-11-22','000111'])).digest('hex');
    const savedId=randomUUID(),now=Date.now();
    legacy.prepare("INSERT INTO institution_api_tasks VALUES(?,?,?,?,?,?,?,'SUCCEEDED',NULL,?,NULL,?,?)")
      .run(savedId,'b','legacy-hash','saved-request',oldHash,'2026-11-22','', '原有排查结论',now,now);
    legacy.close();
    const migrated=new InstitutionTaskStore(path);
    const old=migrated.get('b','legacy-hash',savedId);
    assert.equal(old?.result_text,'原有排查结论');
    assert.equal(old?.payload_hash,oldHash,'migration must preserve previous deduplication fingerprints');
    assert.equal(migrated.detailAdmin(savedId).gatewayServiceName,null,'old tasks have no recoverable gateway name');
    const recorded=migrated.create('b','legacy-hash','legacy-req','2026-11-22','000111','gateway-service');
    assert.equal(recorded.row.external_user_id,null,'old caller ID cannot be recovered');
    const newRecord=migrated.create('b','new-hash','new-req','2026-11-23','000222','gateway-service','customer-002');
    assert.equal(newRecord.row.external_user_id,'customer-002');
    assert.equal(migrated.usageAdmin().users.length,2);
    migrated.close();
  }finally{await rm(root,{recursive:true,force:true});}
});

test('B creates and reads only its own institution result; admin usage is separate from public API',async()=>{
  const root=await realTempDir('institution-b2b-');
  const db=join(tmpdir(),'institution-api-'+randomUUID()+'.sqlite');
  const envKeys=[
    'HARNESS_INSTITUTION_API_ALLOWED_IPS','HARNESS_INSTITUTION_API_CLIENT_ID',
    'HARNESS_INSTITUTION_API_DB_PATH',
    'HARNESS_INSTITUTION_API_MODEL_ID',
  ] as const;
  const old=Object.fromEntries(envKeys.map(key=>[key,process.env[key]]));
  let app:Awaited<ReturnType<typeof createApp>>|undefined;
  try{
    process.env.HARNESS_INSTITUTION_API_CLIENT_ID='platform-b';
    delete process.env.HARNESS_INSTITUTION_API_ALLOWED_IPS;
    process.env.HARNESS_INSTITUTION_API_DB_PATH=db;
    delete process.env.HARNESS_INSTITUTION_API_MODEL_ID;
    const settings=new SceneConfigStore(root);
    await settings.initialize();
    const current=settings.read();
    await settings.save({version:1,scenes:{...current.config.scenes,
      'institution-message':{directory:root,executor:{type:'skill',name:'institution-log-query'}}}},current.revision);
    const calls:{prompt?:Record<string,unknown>;created?:Record<string,unknown>;count:number}={count:0};
    const sessions=new Map<string,{id:string;location:{directory:string};permissions:unknown;metadata:unknown}>();
    const results=new Map<string,unknown[]>();
    const native={
      skill:{list:async()=>({location:{directory:root},data:[{name:'institution-log-query',id:'institution-skill'}]})},
      model:{list:async()=>({data:[{id:'kimi',providerID:'private',name:'Kimi',enabled:true}]})},
      session:{
        create:async(input:Record<string,unknown>)=>{
          calls.created=input;
          const session={id:'native-'+randomUUID(),location:input.location as {directory:string},
            permissions:input.permissions,metadata:input.metadata};
          sessions.set(session.id,session);
          return session;
        },
        prompt:async(input:{sessionID:string;text:string;skills:unknown;delivery:string})=>{
          calls.prompt=input;
          calls.count++;
          results.set(input.sessionID,[
            {id:'tool-call',type:'assistant',finish:'tool-calls',time:{completed:Date.now()},
              content:[{type:'tool',tool:'dbhub_execute_sql',callID:'call-1',state:{status:'success'}}]},
            {
              id:'assistant-answer',type:'assistant',finish:'stop',time:{completed:Date.now()},
              content:[{type:'text',text:'报文 0000123 的最终排查结论'}],
            },
          ]);
          return {id:'accepted'};
        },
        active:async()=>({}),inbox:{list:async()=>[]},
        remove:async()=>({}),
        interrupt:async()=>({interrupted:true}),
      },
      message:{list:async({sessionID}:{sessionID:string})=>({data:results.get(sessionID)??[]})},
      permission:{list:async()=>[]},
    };
    const connection=async()=>native as unknown as Awaited<ReturnType<ReturnType<typeof chatConnection>>>;
    const execution=new ExecutionRegistry([],async()=>connection(),{
      workspace:root,singleServiceIdentity:'single:'+'f'.repeat(64),
    });
    app=await createApp({
      localOnly:true,workspace:root,auth:new LocalAuth('pair',4176),
      nativeConnection:connection,execution,
    });
    const headers={
      host:'10.10.40.50:4176',
      'x-workbench-user-id':'customer-01',
    };
    const submit=(requestId:string,msgSn:string,extra:Record<string,string>={},gatewayServiceName='  网管-gateway-01  ')=>app!.inject({
      method:'POST',url:prefix,remoteAddress:'10.10.20.30',
      headers:{...headers,...extra},
      payload:{date:'2026-11-22',msgSn,requestId,gatewayServiceName},
    });
    // The API accepts direct requests regardless of originating client IP.
    // Source access must be controlled by network infrastructure, not this app.
    assert.equal(Object.hasOwn(headers,'authorization'),false);
    assert.equal(process.env.HARNESS_INSTITUTION_API_ALLOWED_IPS,undefined);
    const missing=await app.inject({method:'POST',url:prefix,headers,
      payload:{date:'2026-11-22',msgSn:'0000123',requestId:'missing-gateway'}});
    assert.equal(missing.statusCode,400,missing.body);
    for(const invalid of ['', '   ', 'x'.repeat(257), 'gateway\nother', 'gateway\u0085other']){
      const rejected=await submit('invalid-gateway','0000123',{},invalid);
      assert.equal(rejected.statusCode,400,rejected.body);
    }
    assert.equal(sessions.size,0,'invalid gateway names must not create native sessions');
    const created=await submit('r1','0000123');
    assert.equal(created.statusCode,202,created.body);
    const taskId=created.json().data.taskId as string;
    assert.match(taskId,/^[0-9a-f-]{36}$/);
    const anotherIp=await app.inject({url:prefix+'/'+taskId,remoteAddress:'10.10.20.31',headers});
    assert.equal(anotherIp.statusCode,200,anotherIp.body);
    const forwarded=await app.inject({url:prefix+'/'+taskId,remoteAddress:'10.10.20.31',
      headers:{...headers,'x-forwarded-for':'10.10.20.30'}});
    assert.equal(forwarded.statusCode,200,forwarded.body);
    const replay=await submit('r1','0000123');
    assert.equal(replay.statusCode,200,replay.body);
    assert.equal(replay.json().data.taskId,taskId);
    const normalizedReplay=await submit('r1','0000123',{},'网管-gateway-01');
    assert.equal(normalizedReplay.statusCode,200,normalizedReplay.body);
    assert.equal(normalizedReplay.json().data.taskId,taskId);
    const gatewayConflict=await submit('r1','0000123',{},'gateway-02');
    assert.equal(gatewayConflict.statusCode,409,gatewayConflict.body);
    const conflict=await submit('r1','0000124');
    assert.equal(conflict.statusCode,409,conflict.body);
    const anotherUser=await app.inject({url:prefix+'/'+taskId,remoteAddress:'10.10.20.30',
      headers:{...headers,'x-workbench-user-id':'customer-02'}});
    assert.equal(anotherUser.statusCode,404,anotherUser.body);
    let final:{status:string;result:{summary:string}|null}|undefined;
    for(let i=0;i<80;i++){
      const response:InjectResult=
        await app.inject({url:prefix+'/'+taskId,remoteAddress:'10.10.20.30',headers});
      assert.equal(response.statusCode,200,response.body);
      final=response.json().data;
      if(final?.status==='SUCCEEDED')break;
      await delay(20);
    }
    assert.equal(final?.status,'SUCCEEDED');
    assert.equal(final?.result?.summary,'报文 0000123 的最终排查结论');
    assert.equal(calls.count,1,'idempotent replay must not rerun native prompt');
    assert.deepEqual((calls.prompt as {skills:unknown}).skills,[{id:'institution-skill'}]);
    assert.match(String(calls.prompt?.text),/0000123/);
    const query=JSON.parse(String(calls.prompt?.text).split('\n').find(line=>line.startsWith('{'))!);
    assert.equal(query.gatewayServiceName,'网管-gateway-01');
    assert.equal(JSON.stringify(final).includes('native-'),false);
    assert.deepEqual(calls.created?.permissions,singleServicePermissions);
    assert.equal((calls.created?.metadata as Record<string,string>).harnessScenario,'institution-message-inspection');

    // Admin task monitoring is independent of the public keyless B API. A B
    // caller cannot self-assert admin via X-Workbench-User-Id.
    const noSession=await app.inject({url:'/api/v1/institution-tasks',remoteAddress:'127.0.0.1',
      headers:{host:'127.0.0.1:4176','x-workbench-user-id':'zhangzhanhui'}});
    assert.equal(noSession.statusCode,401,noSession.body);
    const noSessionUsage=await app.inject({url:'/api/v1/institution-access',remoteAddress:'127.0.0.1',
      headers:{host:'127.0.0.1:4176','x-workbench-user-id':'zhangzhanhui'}});
    assert.equal(noSessionUsage.statusCode,401,noSessionUsage.body);
    const adminLogin=await app.inject({method:'POST',url:'/api/v1/auth/local-session',
      remoteAddress:'127.0.0.1',
      headers:{host:'127.0.0.1:4176',origin:'http://127.0.0.1:4176'},
      payload:{name:'zhangzhanhui',phone:'13800000000'}});
    assert.equal(adminLogin.statusCode,200,adminLogin.body);
    const adminCookie=String(adminLogin.headers['set-cookie']).split(';')[0];
    const adminHeaders={host:'127.0.0.1:4176',cookie:adminCookie};
    const remoteAdmin=await app.inject({url:'/api/v1/institution-tasks',
      remoteAddress:'10.10.20.30',headers:{...adminHeaders,host:'10.10.20.30:4176'}});
    assert.equal(remoteAdmin.statusCode,403,remoteAdmin.body);
    const remoteUsage=await app.inject({url:'/api/v1/institution-access',
      remoteAddress:'10.10.20.30',headers:{host:'10.10.20.30:4176'}});
    assert.equal(remoteUsage.statusCode,403,remoteUsage.body);
    const remotePage=await app.inject({url:'/institution-tasks',remoteAddress:'10.10.20.30',
      headers:{host:'10.10.20.30:4176'}});
    assert.equal(remotePage.statusCode,403,remotePage.body);
    const adminList=await app.inject({url:'/api/v1/institution-tasks?status=SUCCEEDED&q=r1&offset=0',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(adminList.statusCode,200,adminList.body);
    assert.equal(adminList.json().data.total,1);
    const paged=await app.inject({url:'/api/v1/institution-tasks?limit=20&offset=0',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(paged.statusCode,200,paged.body);
    assert.equal(paged.json().data.limit,20);
    const groupPage=await app.inject({url:'/api/v1/institution-tasks/users?limit=100&offset=0',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(groupPage.statusCode,200,groupPage.body);
    assert.equal(groupPage.json().data.limit,100);
    const badPage=await app.inject({url:'/api/v1/institution-tasks?limit=1000',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(badPage.statusCode,400,badPage.body);
    const diagnosticPath='/api/v1/institution-tasks/'+taskId+'/logs';
    const logs=await app.inject({url:diagnosticPath+'?offset=0&limit=20',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(logs.statusCode,200,logs.body);
    assert.ok(logs.json().data.total>=5,'task milestones should be persisted');
    assert.equal(logs.json().data.limit,20);
    assert.equal(JSON.stringify(logs.json()).includes('0000123'),false,
      'diagnostic events must not return raw report or msgSn');
    const badLogPage=await app.inject({url:diagnosticPath+'?limit=1000',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(badLogPage.statusCode,400,badLogPage.body);
    const noLogAuth=await app.inject({url:diagnosticPath,
      remoteAddress:'127.0.0.1',headers:{host:'127.0.0.1:4176'}});
    assert.equal(noLogAuth.statusCode,401,noLogAuth.body);
    const remoteLogs=await app.inject({url:diagnosticPath,
      remoteAddress:'10.10.20.30',headers:{...adminHeaders,host:'10.10.20.30:4176'}});
    assert.equal(remoteLogs.statusCode,403,remoteLogs.body);
    const missingLogs=await app.inject({url:'/api/v1/institution-tasks/'+randomUUID()+'/logs',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(missingLogs.statusCode,404,missingLogs.body);

    assert.equal(adminList.json().data.items[0].taskId,taskId);
    assert.equal(adminList.json().data.items[0].status,'SUCCEEDED');
    assert.equal(adminList.json().data.items[0].externalUserId,'customer-01');
    const byUser=await app.inject({url:'/api/v1/institution-tasks?q=customer-01',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(byUser.statusCode,200,byUser.body);
    assert.equal(byUser.json().data.total,1);
    const usage=await app.inject({url:'/api/v1/institution-access',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(usage.statusCode,200,usage.body);
    assert.equal(usage.json().data.authMode,'NONE');
    assert.equal(usage.json().data.platformIdentityVerified,false);
    assert.equal(usage.json().data.platformAllowlistEnabled,false);
    assert.equal(usage.json().data.currentPlatformLabel,'platform-b');
    assert.equal(usage.json().data.users[0].externalUserId,'customer-01');
    assert.equal(usage.json().data.users[0].taskCount,1);
    assert.equal(adminList.json().data.items[0].hasResult,true);
    assert.equal(JSON.stringify(adminList.json()).includes('最终排查结论'),false,
      'listing must never expose full report content');
    const detail=await app.inject({url:'/api/v1/institution-tasks/'+taskId,
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(detail.statusCode,200,detail.body);
    assert.equal(detail.json().data.result.summary,'报文 0000123 的最终排查结论');
    assert.equal(detail.json().data.externalUserId,'customer-01');
    assert.equal(detail.json().data.gatewayServiceName,'网管-gateway-01');
    assert.equal(JSON.stringify(detail.json()).includes('native-'),false);
    const invalidFilter=await app.inject({url:'/api/v1/institution-tasks?status=ANYTHING',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(invalidFilter.statusCode,400,invalidFilter.body);
    const invalidDetail=await app.inject({url:'/api/v1/institution-tasks/not-a-task',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(invalidDetail.statusCode,404,invalidDetail.body);
    // Revoking the same configured editor permission takes effect at once.
    await writeFile(join(root,'.workbench','config-access.json'),
      JSON.stringify({version:1,editors:['another-admin']}));
    const revoked=await app.inject({url:'/api/v1/institution-tasks',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(revoked.statusCode,403,revoked.body);
    const revokedDetail=await app.inject({url:'/api/v1/institution-tasks/'+taskId,
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(revokedDetail.statusCode,403,revokedDetail.body);
    const revokedLogs=await app.inject({url:'/api/v1/institution-tasks/'+taskId+'/logs',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(revokedLogs.statusCode,403,revokedLogs.body);
    const revokedUsage=await app.inject({url:'/api/v1/institution-access',
      remoteAddress:'127.0.0.1',headers:adminHeaders});
    assert.equal(revokedUsage.statusCode,403,revokedUsage.body);
    for(const forbidden of ['/config','/analytics','/api/v1/scene-access']){
      const response:InjectResult=
        await app.inject({url:forbidden,remoteAddress:'10.10.20.30',headers});
      assert.equal(response.statusCode,403,forbidden+response.body);
    }
  }finally{
    if(app)await app.close();
    for(const key of envKeys){
      if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];
    }
    await rm(root,{recursive:true,force:true});
    await rm(db,{force:true});await rm(db+'-wal',{force:true});await rm(db+'-shm',{force:true});
  }
});
