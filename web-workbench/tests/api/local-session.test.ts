import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../apps/server/src/app.ts';
import { LocalAuth } from '../../apps/server/src/auth.ts';
import {profileKey} from '../../apps/server/src/local-profile.ts';

const port=4181,host='127.0.0.1:'+port,origin='http://'+host;
const profile={name:'ExampleUser',phone:'+12025550123'};
const bootstrap='/api/v1/bootstrap',open='/api/v1/auth/local-session';
it('packaged local sessions require a loopback Host and matching Origin, reuse their cookie and retain CSRF checks',async t=>{
  const workspace=await mkdtemp(join(tmpdir(),'local-profile-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const app=await createApp({auth:new LocalAuth('unused',port),localOnly:true,workspace});
  try{
    const first=await app.inject({url:bootstrap,headers:{host}});
    assert.equal(first.statusCode,401);
    assert.equal(first.json().error.code,'PROFILE_LOGIN_REQUIRED');
    const paired=await app.inject({method:'POST',url:'/api/v1/auth/session',headers:{host,origin},payload:{pairingCode:'unused'}});
    assert.equal(paired.statusCode,404);
    for(const url of ['/api/v1/chat/settings','/api/v1/tasks','/api/v1/repositories']){
      assert.equal((await app.inject({url,headers:{host}})).statusCode,401);
    }
    for(const payload of [{},{name:'   ',phone:profile.phone},{name:'test',phone:'   '},{name:'test',phone:12345678901}]){
      const denied=await app.inject({method:'POST',url:open,headers:{host,origin},payload});
      assert.equal(denied.statusCode,400);
      assert.ok(['PROFILE_INVALID','USERNAME_INVALID'].includes(denied.json().error.code));
      assert.equal(denied.headers['set-cookie'],undefined);
    }
    for(const headers of [{host},{host,origin:'http://localhost:'+port},{host:'example.com:'+port,origin:'http://example.com:'+port}]){
      const denied=await app.inject({method:'POST',url:open,headers});
      assert.equal(denied.statusCode,403);
      assert.equal(denied.headers['set-cookie'],undefined);
    }
    const opened=await app.inject({method:'POST',url:open,headers:{host,origin},payload:profile});
    assert.equal(opened.statusCode,200);
    assert.deepEqual(opened.json().data.owner,{id:'local:'+profileKey(profile),name:profile.name});
    assert.ok(!opened.body.includes(profile.phone));
    assert.deepEqual(JSON.parse(await readFile(join(workspace,'.workbench','user.json'),'utf8')),profile);
    const setCookie=String(opened.headers['set-cookie']);
    assert.match(setCookie,/HttpOnly; SameSite=Strict/);
    const cookie=setCookie.split(';')[0],csrf=opened.json().data.csrfToken;
    const reused=await app.inject({method:'POST',url:open,headers:{host,origin,cookie},payload:profile});
    assert.equal(reused.headers['set-cookie'],undefined);
    assert.equal(reused.json().data.csrfToken,csrf);
    const refreshed=await app.inject({url:bootstrap,headers:{host,cookie}});
    assert.equal(refreshed.json().data.csrfToken,csrf);
    assert.deepEqual(refreshed.json().data.owner,opened.json().data.owner);
    const different=await app.inject({method:'POST',url:open,headers:{host,origin},payload:{...profile,name:'AnotherUser'}});
    assert.equal(different.statusCode,200,'different visitors may enter the same workspace');
    assert.notEqual(different.json().data.owner.id,opened.json().data.owner.id);
    assert.equal((await app.inject({url:bootstrap,headers:{host,cookie}})).statusCode,200,
      'an additional visitor must not invalidate the original visitor');
    const loose=await app.inject({method:'POST',url:open,headers:{host,origin},
      payload:{name:'Visitor',phone:'employee-123'}});
    assert.equal(loose.statusCode,200,'self-reported phone labels do not require mobile regex');
    assert.equal(loose.json().data.owner.name,'Visitor');
    const logout='/api/v1/auth/session';
    for(const headers of [{host,origin,cookie},{host,origin:'http://example.com',cookie,'x-csrf-token':csrf}]){
      assert.equal((await app.inject({method:'DELETE',url:logout,headers})).statusCode,403);
    }
    assert.equal((await app.inject({method:'DELETE',url:logout,headers:{host,origin,cookie,'x-csrf-token':csrf}})).statusCode,204);
    assert.equal((await app.inject({url:bootstrap,headers:{host,cookie}})).statusCode,401);
  }finally{await app.close();}
});
it('allows parallel visitor profiles with isolated local sessions and account switching',async t=>{
  const workspace=await mkdtemp(join(tmpdir(),'local-profile-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const app=await createApp({auth:new LocalAuth('unused',port),localOnly:true,workspace});
  t.after(()=>app.close());
  const candidates=[profile,{name:'ExampleTwo',phone:'staff-id-2'}];
  const login=(payload:typeof profile,headers:Record<string,string>={host,origin})=>
    app.inject({method:'POST',url:open,headers,payload});
  const attempts=await Promise.all(candidates.map(c=>login(c)));
  assert.ok(attempts.every(a=>a.statusCode===200),attempts.map(a=>a.body).join('\n'));
  const sessions=attempts.map(a=>({
    headers:{host,origin,cookie:String(a.headers['set-cookie']).split(';')[0]},
    owner:a.json().data.owner.id,
  }));
  assert.notEqual(sessions[0].owner,sessions[1].owner);
  for(const current of sessions){
    const response=await app.inject({url:bootstrap,headers:current.headers});
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().data.owner.id,current.owner);
  }
  // The shared user.json is advisory, not a gate for all browser sessions.
  await writeFile(join(workspace,'.workbench','user.json'),JSON.stringify(candidates[0]));
  assert.equal((await app.inject({url:bootstrap,headers:sessions[1].headers})).statusCode,200);
  const switched=await login({name:'SwitchedUser',phone:'12345'},sessions[0].headers);
  assert.equal(switched.statusCode,200,switched.body);
  assert.notEqual(switched.json().data.owner.id,sessions[0].owner);
  assert.equal((await app.inject({url:bootstrap,headers:sessions[0].headers})).statusCode,401,
    'switching an account must revoke its old cookie');
  assert.equal((await app.inject({url:bootstrap,headers:sessions[1].headers})).statusCode,200,
    'switching one browser must not revoke peer sessions');
});

it('LAN self-reported visitor entry handles concurrent peers and alternate private addresses',async t=>{
  const workspace=await mkdtemp(join(tmpdir(),'lan-visitor-entry-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const auth=new LocalAuth('unused',port,undefined,undefined,{origin:'http://192.168.1.66:'+port});
  const app=await createApp({auth,localOnly:true,workspace});
  t.after(()=>app.close());
  const hostA='192.168.1.66:'+port,originA='http://'+hostA;
  const ids=new Set<string>();
  for(let i=0;i<32;i++){
    const login=await app.inject({method:'POST',url:open,remoteAddress:'192.168.1.51',
      headers:{host:hostA,origin:originA},payload:{name:'Peer'+i,phone:'staff-'+i}});
    assert.equal(login.statusCode,200,login.body);
    const id=login.json().data.owner.id;
    assert.ok(!ids.has(id),'each independently logged-in browser has its own owner');
    ids.add(id);
    if(i===0||i===31){
      const state=await app.inject({url:bootstrap,remoteAddress:'192.168.1.51',
        headers:{host:hostA,origin:originA,cookie:String(login.headers['set-cookie']).split(';')[0]}});
      assert.equal(state.statusCode,200,state.body);
      assert.equal(state.json().data.owner.id,id);
    }
  }
  const alternate='192.168.1.67:'+port;
  const allowed=await app.inject({method:'POST',url:open,remoteAddress:'192.168.1.52',
    headers:{host:alternate,origin:'http://'+alternate},
    payload:{name:'AlternateNic',phone:'extension-99'}});
  assert.equal(allowed.statusCode,200,allowed.body);
  const denied=await app.inject({method:'POST',url:open,remoteAddress:'192.168.1.53',
    headers:{host:alternate,origin:originA},payload:{name:'WrongOrigin',phone:'123'}});
  assert.equal(denied.statusCode,403,'cross-origin registration is still denied');
});

it('rejects redirected profile directories and files before opening a session',async t=>{
  const fixture=await mkdtemp(join(tmpdir(),'local-profile-'));
  t.after(()=>rm(fixture,{recursive:true,force:true}));
  const workspace=join(fixture,'workspace'),outside=join(fixture,'outside'),directory=join(workspace,'.workbench');
  await mkdir(workspace);
  await mkdir(outside);
  const app=await createApp({auth:new LocalAuth('unused',port),localOnly:true,workspace});
  t.after(()=>app.close());
  async function assertDenied(){
    const response=await app.inject({method:'POST',url:open,headers:{host,origin},payload:profile});
    assert.equal(response.statusCode,503);
    assert.equal(response.json().error.code,'PROFILE_WRITE_FAILED');
    assert.equal(response.headers['set-cookie'],undefined);
  }
  await rm(directory,{recursive:true,force:true}); // startup now creates the safe config folder
  await symlink(outside,directory,'junction');
  await assertDenied();
  await assert.rejects(readFile(join(outside,'user.json')),{code:'ENOENT'});
  await rm(directory);
  await mkdir(directory);
  // Junctions also exercise Windows reparse-point protection without elevated privileges.
  await symlink(outside,join(directory,'user.json'),'junction');
  await assertDenied();
});
it('the default server requires the pairing code and does not register automatic session creation',async()=>{
  const app=await createApp({auth:new LocalAuth('fixture',port)});
  try{
    assert.equal((await app.inject({method:'POST',url:open,headers:{host,origin}})).statusCode,404);
    assert.equal((await app.inject({url:bootstrap,headers:{host}})).json().error.code,'AUTH_REQUIRED');
    const paired=await app.inject({method:'POST',url:'/api/v1/auth/session',headers:{host,origin},payload:{pairingCode:'fixture'}});
    assert.equal(paired.statusCode,200);
  }finally{await app.close();}
});

it('binds packaged operations to the one existing project selected at startup',async t=>{
  const fixture=await realpath(await mkdtemp(join(tmpdir(),'local workspace ')));
  t.after(()=>rm(fixture,{recursive:true,force:true}));
  const project=join(fixture,'project A'),other=join(fixture,'project B'),child=join(project,'nested');
  await mkdir(child,{recursive:true});
  await mkdir(other);
  const previous=process.env.HARNESS_CHAT_ROOTS;
  process.env.HARNESS_CHAT_ROOTS=[other,project].join(delimiter);
  t.after(()=>{if(previous===undefined)delete process.env.HARNESS_CHAT_ROOTS;else process.env.HARNESS_CHAT_ROOTS=previous;});
  async function openWorkspace(workspace?:string){
    const app=await createApp({auth:new LocalAuth('unused',port),localOnly:true,workspace});
    t.after(()=>app.close());
    const opened=await app.inject({method:'POST',url:open,headers:{host,origin},payload:profile});
    const headers={host,origin,cookie:String(opened.headers['set-cookie']).split(';')[0],'x-csrf-token':opened.json().data.csrfToken};
    return {app,headers};
  }
  for(const [input,expected] of [[project,project],[undefined,other]] as const){
    const {app,headers}=await openWorkspace(input);
    const settings=await app.inject({url:'/api/v1/chat/settings',headers});
    assert.deepEqual(settings.json().data.directories,[expected]);
    const post=(path:string,payload:object)=>app.inject({method:'POST',url:'/api/v1/chat/'+path,headers,payload});
    assert.equal((await post('project',{directory:expected})).statusCode,404);
    for(const directory of [child,fixture]){
      assert.equal((await post('history',{scenario:'direct-chat',directory})).statusCode,403);
      assert.equal((await post('models',{directory})).statusCode,403);
      assert.equal((await post('sessions',{directory})).statusCode,403);
    }
  }
  const file=join(fixture,'plain file');
  await writeFile(file,'fixture');
  for(const path of [file,join(fixture,'missing')])
    await assert.rejects(()=>openWorkspace(path),/Workspace directory.*does not exist or is not a directory/);
});

it('R18-24 launcher entrypoint handles interactive prompt/retry/cancel (W05-W07) and non-interactive failure (W08)',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'launch-r18-24-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const validDir=join(root,'中文 工作目录');
  await mkdir(validDir,{recursive:true});

  // 校验 start-chat.cmd 先解析调用方相对路径再 pushd 到程序目录
  const cmdText=await readFile(new URL('../../start-chat.cmd',import.meta.url),'utf8');
  const setIdx=cmdText.indexOf('set "projectDir=%~f1"');
  const pushdIdx=cmdText.indexOf('pushd "%~dp0"');
  assert.ok(setIdx>=0&&pushdIdx>=0&&setIdx<pushdIdx,'start-chat.cmd 必须在 pushd 之前完成 %~f1 路径解析');

  // W08：非交互式无参数直接调用真实 scripts/launch-workbench.mjs -> 退出码 2 且明确提示未指定工作目录
  const launcherScript=fileURLToPath(new URL('../../scripts/launch-workbench.mjs',import.meta.url));
  const nonInteractive:SpawnSyncReturns<string>=spawnSync(
    process.execPath,['--experimental-strip-types',launcherScript],{
      cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000,
    });
  assert.equal(nonInteractive.status,2,nonInteractive.stderr+nonInteractive.stdout);
  assert.match(nonInteractive.stderr,/未指定工作目录/);

  // W05 / W06 / W07：通过真实 launch-workbench.mjs 导出校验交互提示、目录不存在重输与 q 取消
  const moduleUrl=new URL('../../scripts/launch-workbench.mjs',import.meta.url).href;
  const probeCode=
    `import assert from 'node:assert/strict';\n`+
    `import {resolveWorkspaceDirectory} from ${JSON.stringify(moduleUrl)};\n`+
    `const validDir=${JSON.stringify(validDir)};\n`+
    `const missingDir=${JSON.stringify(join(root,'does-not-exist'))};\n`+
    `let out=''; const sink={write(s){out+=String(s);}};\n`+
    `const got=await resolveWorkspaceDirectory(undefined,{output:sink,questions:[missingDir,validDir]});\n`+
    `assert.equal(got,validDir);\n`+
    `assert.match(out,/未传入工作目录参数/);\n`+
    `assert.match(out,/工作目录不存在或不是文件夹/);\n`+
    `await assert.rejects(resolveWorkspaceDirectory(undefined,{output:sink,questions:['q']}),/已取消启动/);\n`;
  const interactiveCheck:SpawnSyncReturns<string>=spawnSync(
    process.execPath,['--experimental-strip-types','--input-type=module','-e',probeCode],{
      cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000,
    });
  assert.equal(interactiveCheck.status,0,interactiveCheck.stderr+interactiveCheck.stdout);
});

it('R18-24 Windows CMD launcher covers W01-W05 & W08 (abs/rel/cross-dir/spaces+Chinese/no-arg)',{skip:process.platform!=='win32'},async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'workbench-launch-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bundle=join(dir,'bundle'),entry=join(bundle,'scripts'),callerDir=join(dir,'caller-cwd');
  const spaceDir=join(dir,'project with spaces');
  const cnSpaceDir=join(dir,'中文 项目 目录');
  const relTarget=join(dir,'relative-target');
  await mkdir(entry,{recursive:true});
  await mkdir(callerDir,{recursive:true});
  await mkdir(spaceDir,{recursive:true});
  await mkdir(cnSpaceDir,{recursive:true});
  await mkdir(relTarget,{recursive:true});
  await copyFile(new URL('../../start-chat.cmd',import.meta.url),join(bundle,'start-chat.cmd'));
  await copyFile(new URL('../../启动工作台.cmd',import.meta.url),join(bundle,'启动工作台.cmd'));
  await writeFile(join(entry,'launch-workbench.mjs'),
    "import {writeFileSync} from 'node:fs';writeFileSync('argv.json',JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)}))");

  const runCmd=(commandLine:string,cwd:string):SpawnSyncReturns<string>=>spawnSync(
    process.env.ComSpec??'cmd.exe',['/d','/s','/c',commandLine],{
      cwd,encoding:'utf8',windowsVerbatimArguments:true,stdio:['ignore','pipe','pipe'],timeout:15000,
    });
  const readCaptured=async()=>JSON.parse(await readFile(join(bundle,'argv.json'),'utf8')) as {cwd:string;args:string[]};

  // W01：绝对路径启动
  const w01=runCmd(`""${join(bundle,'start-chat.cmd')}" "${spaceDir}""`,dir);
  assert.equal(w01.status,0,w01.stderr+w01.stdout);
  const d01=await readCaptured();
  assert.equal(resolve(d01.cwd),bundle);
  assert.equal(d01.args.length,1);
  assert.equal(resolve(d01.args[0]),spaceDir);

  // W02：相对路径启动（必须基于调用方 cwd 而非 bundle 目录解析）
  const w02=runCmd('""bundle\\start-chat.cmd" "project with spaces""',dir);
  assert.equal(w02.status,0,w02.stderr+w02.stdout);
  const d02=await readCaptured();
  assert.equal(resolve(d02.cwd),bundle);
  assert.equal(resolve(d02.args[0]),spaceDir);

  // W03：从其他目录调用 启动工作台.cmd，使用 ..\relative-target
  const w03=runCmd(`""${join(bundle,'启动工作台.cmd')}" "..\\relative-target""`,callerDir);
  assert.equal(w03.status,0,w03.stderr+w03.stdout);
  const d03=await readCaptured();
  assert.equal(resolve(d03.cwd),bundle);
  assert.equal(resolve(d03.args[0]),relTarget);

  // W04：工作目录包含空格与中文（覆盖相对路径与绝对路径）
  for(const arg of ['中文 项目 目录',cnSpaceDir]){
    const w04=runCmd(`""${join(bundle,'启动工作台.cmd')}" "${arg}""`,dir);
    assert.equal(w04.status,0,w04.stderr+w04.stdout);
    const d04=await readCaptured();
    assert.equal(resolve(d04.cwd),bundle);
    assert.equal(resolve(d04.args[0]),cnSpaceDir);
  }

  // W05：无参数调用 start-chat.cmd 正确切换至 bundle 并委托 launch-workbench.mjs（0 个位置参数，进入交互式提示）
  const w05=runCmd(`""${join(bundle,'start-chat.cmd')}""`,callerDir);
  assert.equal(w05.status,0,w05.stderr+w05.stdout);
  const d05=await readCaptured();
  assert.equal(resolve(d05.cwd),bundle);
  assert.deepEqual(d05.args,[]);

  // 多余参数仍明确返回退出码 2
  const extra=runCmd(`""${join(bundle,'start-chat.cmd')}" "${spaceDir}" "extra""`,dir);
  assert.equal(extra.status,2,extra.stderr+extra.stdout);

  // W08：真实启动脚本（无桩）在非交互式无参数调用下必须明确报错退出（exit 2，绝不指定默认目录）
  const realLauncher=fileURLToPath(new URL('../../启动工作台.cmd',import.meta.url));
  const w08=runCmd(`""${realLauncher}""`,callerDir);
  assert.equal(w08.status,2,w08.stderr+w08.stdout);
  assert.match(w08.stderr+w08.stdout,/未指定工作目录/);
});
