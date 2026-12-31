import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  privateLanInterfaces,
  launchEnvironment,
  menuChoice,
  chooseEnvironment,
  parsePort,
  normalizeWorkspaceInput,
  resolveWorkspaceDirectory,
} from '../../scripts/launch-workbench.mjs';

const interfaces={
  'Wi-Fi':[{family:'IPv4',internal:false,address:'192.168.1.66'}],
  'Ethernet':[{family:'IPv4',internal:false,address:'10.12.1.7'}],
  'vEthernet (WSL)':[{family:'IPv4',internal:false,address:'172.20.0.1'}],
  'Public':[{family:'IPv4',internal:false,address:'8.8.8.8'}],
  'Loopback':[{family:'IPv4',internal:true,address:'127.0.0.1'}],
};

test('only real private IPv4 adapters are selectable, virtual adapters are last',()=>{
  assert.deepEqual(privateLanInterfaces(interfaces),[
    {address:'10.12.1.7',adapter:'Ethernet'},
    {address:'192.168.1.66',adapter:'Wi-Fi'},
    {address:'172.20.0.1',adapter:'vEthernet (WSL)'},
  ]);
});

test('startup selection accepts numeric menu choices with a safe default',()=>{
  assert.equal(menuChoice('',2),1);
  assert.equal(menuChoice(' 2 ',2),2);
  for(const bad of ['0','3','-1','abc','1; whoami'])assert.equal(menuChoice(bad,2),null);
});

test('local-only choice clears old LAN and Shell environment values',()=>{
  const env=launchEnvironment({
    HARNESS_ENABLE_LAN:'1',HARNESS_HTTP_BIND:'0.0.0.0',
    HARNESS_PUBLIC_ORIGIN:'http://192.168.1.66:4176',
    HARNESS_EMBED_PARENTS:'http://192.168.1.66:4176',
    HARNESS_INSTITUTION_ALLOW_SHELL:'1',HARNESS_HTTP_PORT:'4176',
  },{scope:'local',allowShell:false});
  assert.equal(env.HARNESS_ENABLE_LAN,'0');
  assert.equal(env.HARNESS_HTTP_BIND,'127.0.0.1');
  assert.equal(env.HARNESS_PUBLIC_ORIGIN,'http://127.0.0.1:4176');
  assert.equal(env.HARNESS_EMBED_PARENTS,'http://127.0.0.1:4176');
  assert.equal(env.HARNESS_INSTITUTION_ALLOW_SHELL,'0');
});

test('LAN + unrestricted Shell needs an extra explicit confirmation',async()=>{
  const env={HARNESS_HTTP_PORT:'5188'};
  const run=questions=>chooseEnvironment(env,{interfaces,questions});
  const allowed=await run(['2','2','1','2','2']);
  assert.equal(allowed.HARNESS_HTTP_BIND,'0.0.0.0');
  assert.equal(allowed.HARNESS_ENABLE_LAN,'1');
  assert.equal(allowed.HARNESS_PUBLIC_ORIGIN,'http://192.168.1.66:5188');
  assert.equal(allowed.HARNESS_EMBED_PARENTS,'http://192.168.1.66:5188');
  assert.equal(allowed.HARNESS_INSTITUTION_ALLOW_SHELL,'1');
  const restricted=await run(['2','1','1','2','1']);
  assert.equal(restricted.HARNESS_PUBLIC_ORIGIN,'http://10.12.1.7:5188');
  assert.equal(restricted.HARNESS_INSTITUTION_ALLOW_SHELL,'0');
  const localElevated=await run(['1','1','2']);
  assert.equal(localElevated.HARNESS_HTTP_BIND,'127.0.0.1');
  assert.equal(localElevated.HARNESS_INSTITUTION_ALLOW_SHELL,'1');
});


test('startup port accepts safe range and presets without breaking LAN origin mapping',async()=>{
  for(const input of ['0','22','80','1023','65536','invalid','1;whoami','4176.0','-4176'])
    assert.equal(parsePort(input),null,input);
  assert.equal(parsePort('4176'),4176);
  assert.equal(parsePort('65535'),65535);
  const original={HARNESS_HTTP_PORT:'5188'};
  const run=questions=>chooseEnvironment(original,{interfaces,questions});
  const defaults=await run(['1','1','1']);
  assert.equal(defaults.HARNESS_HTTP_PORT,'5188');
  assert.equal(defaults.HARNESS_PUBLIC_ORIGIN,'http://127.0.0.1:5188');
  const common=await run(['2','1','2','1']);
  assert.equal(common.HARNESS_HTTP_PORT,'4177');
  assert.equal(common.HARNESS_PUBLIC_ORIGIN,'http://10.12.1.7:4177');
  assert.equal(common.HARNESS_EMBED_PARENTS,'http://10.12.1.7:4177');
  const other=await run(['1','3','1']);
  assert.equal(other.HARNESS_HTTP_PORT,'8080');
  const custom=await run(['2','2','4','80','bad','5601','1']);
  assert.equal(custom.HARNESS_HTTP_PORT,'5601');
  assert.equal(custom.HARNESS_HTTP_BIND,'0.0.0.0');
  assert.equal(custom.HARNESS_PUBLIC_ORIGIN,'http://192.168.1.66:5601');
  assert.equal(custom.HARNESS_EMBED_PARENTS,'http://192.168.1.66:5601');
  const advanced=await run(['3','1']);
  assert.equal(advanced.HARNESS_HTTP_PORT,'5188');
  assert.equal(advanced.HARNESS_INSTITUTION_ALLOW_SHELL,'0');
  const direct=launchEnvironment({}, {scope:'local',port:6000});
  assert.equal(direct.HARNESS_HTTP_PORT,'6000');
  assert.equal(direct.HARNESS_PUBLIC_ORIGIN,'http://127.0.0.1:6000');
  assert.throws(()=>launchEnvironment({}, {scope:'local',port:65536}),/无效端口/);
});

test('noninteractive ZIP smoke launch retains preexisting configuration and never prompts',async()=>{
  const original={HARNESS_HTTP_PORT:'4788',HARNESS_PUBLIC_ORIGIN:'http://127.0.0.1:4788',HARNESS_INSTITUTION_ALLOW_SHELL:'1'};
  assert.deepEqual(await chooseEnvironment(original,{input:{isTTY:false},interfaces,questions:undefined}),original);
});

test('LAN selection fails closed without a private IP',async()=>{
  await assert.rejects(chooseEnvironment({},{interfaces:{},questions:['2']}),/找不到可用的私有 IPv4/);
  assert.throws(()=>launchEnvironment({},{scope:'lan',address:'8.8.8.8'}),/私有 IPv4/);
});

test('R18-23/R18-24 workspace resolution preserves arg launch, prompts interactively when omitted, and never picks a default directory',async()=>{
  const root=await mkdtemp(join(tmpdir(),'launch-ws-'));
  const filePath=join(root,'not-a-dir.txt');
  let outputText='';
  const sink={write(chunk){outputText+=String(chunk);}};
  try{
    await writeFile(filePath,'demo','utf8');
    assert.equal(normalizeWorkspaceInput(`  "${root}"  `),root);
    assert.equal(await resolveWorkspaceDirectory(root,{input:{isTTY:false},output:sink}),resolve(root));
    await assert.rejects(
      resolveWorkspaceDirectory(join(root,'missing'),{input:{isTTY:false},output:sink}),
      /工作目录不存在/);
    await assert.rejects(
      resolveWorkspaceDirectory(undefined,{input:{isTTY:false},output:sink}),
      /未指定工作目录/);
    // W05/W06 交互式无参数启动：提示输入工作目录，依次拒绝空输入、不存在目录、普通文件，最终接受带引号的真实目录
    outputText='';
    const chosen=await resolveWorkspaceDirectory(undefined,{
      output:sink,
      questions:['',join(root,'missing'),filePath,`"${root}"`],
    });
    assert.equal(chosen,resolve(root));
    assert.match(outputText,/未传入工作目录参数/);
    assert.match(outputText,/工作目录不存在或不是文件夹/);
    // 支持 browse 调用系统目录选择框（取消后回退继续输入，选中有效目录后通过）
    let calls=0;
    const browsed=await resolveWorkspaceDirectory(undefined,{
      output:sink,
      questions:['browse','browse'],
      browseDirectory:()=>++calls===1?'':root,
    });
    assert.equal(browsed,resolve(root));
    // W07 输入 q 取消启动，绝不回退默认目录
    await assert.rejects(
      resolveWorkspaceDirectory(undefined,{output:sink,questions:['q']}),
      /已取消启动/);
    // R18-24 检查 start-chat.cmd 在 pushd 之前解析调用方相对路径，且无参数时进入交互式启动
    const cmdPath=fileURLToPath(new URL('../../start-chat.cmd',import.meta.url));
    const cmdText=await readFile(cmdPath,'utf8');
    const setIdx=cmdText.indexOf('set "projectDir=%~f1"');
    const pushdIdx=cmdText.indexOf('pushd "%~dp0"');
    assert.ok(setIdx>=0&&pushdIdx>=0&&setIdx<pushdIdx,'set "projectDir=%~f1" 必须在 pushd "%~dp0" 之前执行');
    assert.match(cmdText,/if "%~1"=="" goto :prompt_workspace/i);
    assert.match(cmdText,/node --experimental-strip-types scripts\/launch-workbench\.mjs "%projectDir%\\\."/i);
    assert.match(cmdText,/:prompt_workspace[\r\n]+pushd "%~dp0" \|\| exit \/b 1[\r\n]+node --experimental-strip-types scripts\/launch-workbench\.mjs/i);
  }finally{
    await rm(root,{recursive:true,force:true});
  }
});
