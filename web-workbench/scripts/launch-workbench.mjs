import {spawn,spawnSync} from 'node:child_process';
import {stat} from 'node:fs/promises';
import {createServer} from 'node:net';
import {networkInterfaces} from 'node:os';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {fileURLToPath} from 'node:url';
import {isPrivateLanIPv4} from '../apps/server/src/lan-access.ts';

// Kept outside the TypeScript runtime: this menu runs in Windows offline ZIPs,
// where Node is available but no npm build/install step is required.
export function privateLanInterfaces(interfaces=networkInterfaces()){
  const found=new Map();
  for(const [name,items] of Object.entries(interfaces)){
    for(const item of items??[]){
      if(item.family!=='IPv4'||item.internal||!isPrivateLanIPv4(item.address))continue;
      if(!found.has(item.address))found.set(item.address,{address:item.address,adapter:name});
    }
  }
  const virtual=/virtual|vEthernet|vmware|virtualbox|docker|wsl|hyper-v|loopback|tunnel|tap|bridge/i;
  const priority=name=>virtual.test(name)?1:0;
  return [...found.values()].sort((a,b)=>priority(a.adapter)-priority(b.adapter)||a.adapter.localeCompare(b.adapter));
}

export function parsePort(value){
  const portText=String(value).trim();
  if(!/^\d{4,5}$/.test(portText))return null;
  const port=Number(portText);
  return port>=1024&&port<=65535?port:null;
}

/** R18-23：规范化用户手动输入或拖入窗口的目录文本（去除外层成对引号，不擅自回退默认目录）。 */
export function normalizeWorkspaceInput(value){
  const trimmed=String(value??'').trim();
  if((trimmed.startsWith('"')&&trimmed.endsWith('"'))||(trimmed.startsWith('\'')&&trimmed.endsWith('\''))){
    return trimmed.slice(1,-1).trim();
  }
  return trimmed;
}

function pickDirectoryWindows(){
  const script=[
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = "请选择智能工作台业务工作目录"',
    '$dialog.ShowNewFolderButton = $false',
    'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }',
  ].join('; ');
  const proc=spawnSync('powershell.exe',['-NoProfile','-STA','-Command',script],{
    encoding:'utf8',windowsHide:false,
  });
  if(proc.status!==0)return '';
  return String(proc.stdout??'').trim();
}

/**
 * R18-23：解析并校验启动工作目录。
 * - 带参数启动：直接校验传入目录存在后返回，完全兼容原有命令行与 CI 冒烟流程；
 * - 无参数双击启动（TTY）：提示用户输入/拖入目录路径或输入 browse 调用系统目录选择框，
 *   校验目录存在后再继续原有启动流程，绝不擅自指定默认目录，也不引入额外配置文件。
 */
export async function resolveWorkspaceDirectory(argvWorkspace,{
  input=process.stdin,
  output=process.stdout,
  questions,
  browseDirectory,
  platform=process.platform,
}={}){
  const direct=normalizeWorkspaceInput(argvWorkspace);
  if(direct){
    const workspace=resolve(direct);
    if(!(await stat(workspace).catch(()=>null))?.isDirectory()){
      throw new Error('工作目录不存在：'+workspace);
    }
    return workspace;
  }
  if(!input.isTTY&&!questions){
    throw new Error('未指定工作目录，请按以下方式启动：启动工作台.cmd "D:\\teamai"');
  }
  const rl=questions
    ?{question:async()=>questions.length?questions.shift():undefined,close(){}}
    :createInterface({input,output});
  const picker=browseDirectory??(platform==='win32'?pickDirectoryWindows:undefined);
  try{
    output.write('\n========== 智能工作台 ==========\n');
    output.write('未传入工作目录参数，请指定已存在的业务工作目录（不会自动使用默认目录）。\n');
    output.write('提示：可直接输入目录路径、将文件夹拖入窗口后回车'
      +(picker?'；输入 browse 打开文件夹选择框':'')
      +'；输入 q 取消启动。\n');
    while(true){
      const raw=await rl.question('请输入工作目录路径：');
      if(raw===undefined)throw new Error('未提供有效工作目录，已取消启动');
      let candidate=normalizeWorkspaceInput(raw);
      if(!candidate){
        output.write('工作目录不能为空，请输入已存在的文件夹路径（或输入 q 取消启动）。\n');
        continue;
      }
      if(/^(?:q|quit|exit)$/i.test(candidate))throw new Error('已取消启动');
      if(/^browse$/i.test(candidate)){
        if(!picker){
          output.write('当前环境不支持图形目录选择框，请手动输入或拖入文件夹路径。\n');
          continue;
        }
        candidate=normalizeWorkspaceInput(await picker());
        if(!candidate){
          output.write('未选择目录，请重新输入或拖入文件夹路径。\n');
          continue;
        }
      }
      const workspace=resolve(candidate);
      if((await stat(workspace).catch(()=>null))?.isDirectory())return workspace;
      output.write('工作目录不存在或不是文件夹：'+workspace+'，请重新输入。\n');
    }
  }finally{rl.close();}
}

export function launchEnvironment(env,{scope='local',address,allowShell=false,port}={}){
  const result={...env};
  if(scope==='local'||scope==='lan'){
    const selectedPort=parsePort(port??env.HARNESS_HTTP_PORT??4176);
    if(selectedPort===null)throw Error('无效端口 HARNESS_HTTP_PORT，允许范围：1024–65535');
    const origin=scope==='local'?'http://127.0.0.1:'+selectedPort:'http://'+address+':'+selectedPort;
    if(scope==='lan'&&!isPrivateLanIPv4(address??''))throw Error('局域网 IP 必须是实际的私有 IPv4 地址');
    result.HARNESS_HTTP_PORT=String(selectedPort);
    result.HARNESS_ENABLE_LAN=scope==='lan'?'1':'0';
    result.HARNESS_HTTP_BIND=scope==='lan'?'0.0.0.0':'127.0.0.1';
    result.HARNESS_PUBLIC_ORIGIN=origin;
    result.HARNESS_EMBED_PARENTS=origin;
  }
  // A new session must be created after each permission mode change.
  result.HARNESS_INSTITUTION_ALLOW_SHELL=allowShell?'1':'0';
  return result;
}

export function menuChoice(value,size,defaultChoice=1){
  const text=String(value).trim();
  if(!text)return defaultChoice;
  if(!/^\d+$/.test(text))return null;
  const number=Number(text);
  return number>=1&&number<=size?number:null;
}

async function select(rl,heading,items,defaultChoice=1){
  process.stdout.write('\n'+heading+'\n');
  for(const [index,item] of items.entries())process.stdout.write('  ['+(index+1)+'] '+item+'\n');
  while(true){
    const value=await rl.question('请选择（默认 '+defaultChoice+'）：');
    const chosen=menuChoice(value,items.length,defaultChoice);
    if(chosen!==null)return chosen;
    process.stdout.write('请输入菜单中的数字。\n');
  }
}

export async function chooseEnvironment(env,{input=process.stdin,output=process.stdout,interfaces=networkInterfaces(),questions}={}){
  if(!input.isTTY&&!questions)return {...env}; // CI and scripted startup preserve caller-supplied values.
  const rl=questions?{question:async()=>questions.shift()??'',close(){}}:createInterface({input,output});
  try{
    const scopeChoice=await select(rl,'一、访问方式',[
      '只允许本机访问（默认）',
      '允许局域网同事访问业务页面（首页、代码审查、问题排查、数据分析）',
      '沿用已有环境配置（高级用户）',
    ]);
    const scope=scopeChoice===1?'local':scopeChoice===2?'lan':'existing';
    let address;
    if(scope==='lan'){
      const interfacesFound=privateLanInterfaces(interfaces);
      if(!interfacesFound.length)throw Error('找不到可用的私有 IPv4 地址；请检查网卡连接或使用高级环境配置。');
      const ipChoice=await select(rl,'二、选择你电脑的局域网 IP',interfacesFound.map(i=>i.address+'  ('+i.adapter+')'));
      address=interfacesFound[ipChoice-1].address;
    }
    let selectedPort;
    if(scope!=='existing'){
      const currentPort=parsePort(env.HARNESS_HTTP_PORT??4176);
      if(currentPort===null)throw Error('当前 HARNESS_HTTP_PORT 无效，允许范围：1024–65535');
      const portChoice=await select(rl,'选择服务监听端口',[
        '使用默认/当前端口 '+currentPort+'（推荐）',
        '使用端口 4177',
        '使用端口 8080',
        '输入自定义端口',
      ]);
      if(portChoice===4){
        while(true){
          const value=await rl.question('请输入端口（1024–65535）：');
          const port=parsePort(value);
          if(port!==null){selectedPort=port;break;}
          process.stdout.write('端口无效，请输入 1024–65535 范围内的整数。\n');
        }
      }else selectedPort=[currentPort,4177,8080][portChoice-1];
    }
    let allowShell=(await select(rl,'机构报文排查执行权限',[
      '受限 Shell（默认，保留原来的安全白名单）',
      '开放 Shell 和常用文件读写工具（运行脚本、写数据）',
    ]))===2;
    if(scope==='lan'&&allowShell){
      const confirmation=await select(rl,'风险确认：局域网访问者可能通过机构页面执行本机命令。',[
        '取消高权限，使用受限 Shell（默认）',
        '已了解风险，仍然开放 Shell 和文件读写',
      ]);
      if(confirmation!==2)allowShell=false;
    }
    return launchEnvironment(env,{scope,address,allowShell,port:selectedPort});
  }finally{rl.close();}
}

async function ensurePortAvailable(port,host){
  await new Promise((resolveCheck,reject)=>{
    const server=createServer();
    server.once('error',error=>reject(new Error('端口 '+port+' 不可用：'+error.message)));
    server.listen({host,port},()=>server.close(error=>error?reject(error):resolveCheck()));
  });
}

function openBrowserOnMac(port){
  if(process.platform!=='darwin'||!process.stdin.isTTY||process.env.HARNESS_SKIP_BROWSER==='1')return ()=>{};
  const url='http://127.0.0.1:'+port+'/';
  let busy=false,attempt=0;
  const timer=setInterval(async()=>{
    if(busy)return;
    if(++attempt>50){clearInterval(timer);return;}
    busy=true;
    try{
      const response=await fetch(url,{signal:AbortSignal.timeout(700)});
      if(response.ok){
        clearInterval(timer);
        const opener=spawn('open',[url],{stdio:'ignore'});
        opener.on('error',()=>{});
      }
    }catch{}finally{busy=false;}
  },200);
  return ()=>clearInterval(timer);
}

async function main(){
  if(process.argv.length>3)throw Error('用法：启动工作台.cmd "D:\\teamai"');
  const workspace=await resolveWorkspaceDirectory(process.argv[2]);
  process.stdout.write('\n========== 智能工作台 =========='+'\n工作目录：'+workspace+'\n');
  const env=await chooseEnvironment(process.env);
  const port=parsePort(env.HARNESS_HTTP_PORT??4176);
  if(port===null)throw Error('无效端口 HARNESS_HTTP_PORT');
  await ensurePortAvailable(port,env.HARNESS_HTTP_BIND??'127.0.0.1');
  const origin=env.HARNESS_PUBLIC_ORIGIN??'http://127.0.0.1:'+port;
  process.stdout.write('\n启动配置：端口 '+port+'；'+(env.HARNESS_HTTP_BIND==='0.0.0.0'?'局域网访问':'本机访问')+
    '；机构 Shell：'+(env.HARNESS_INSTITUTION_ALLOW_SHELL==='1'?'开放':'受限')+'\n');
  // OM02：不新增必答项；仅展示当前机构接口访问边界，配置通过环境变量选择。
  const institutionMode=env.HARNESS_INSTITUTION_API_PORT_MODE??'compatibility';
  if(institutionMode==='restricted'){
    const apiPort=parsePort(env.HARNESS_INSTITUTION_API_PORT);
    if(apiPort===null)throw Error('无效机构 API 端口 HARNESS_INSTITUTION_API_PORT');
    if(apiPort===port)throw Error('机构 API 受限端口不能与网页端口相同');
    if(!(env.HARNESS_INSTITUTION_API_ALLOWED_IPS||env.HARNESS_INSTITUTION_API_AUTH_MODE==='service-token'))
      throw Error('机构 API 受限模式缺少来源策略，请配置 HARNESS_INSTITUTION_API_ALLOWED_IPS 或 HARNESS_INSTITUTION_API_AUTH_MODE=service-token');
    await ensurePortAvailable(apiPort,env.HARNESS_INSTITUTION_API_BIND??'0.0.0.0');
    process.stdout.write('机构 B 平台独立受限端口：'+apiPort+
      '（请用 Windows 防火墙仅放行授权 B 来源）\n');
    if(env.HARNESS_INSTITUTION_API_AUTH_MODE==='service-token'||env.HARNESS_INSTITUTION_API_REQUIRE_HTTPS==='1')
      process.stdout.write('HTTPS 保护已启用：服务凭证仅在受信任 TLS 代理转发下生效，请配置 HARNESS_INSTITUTION_API_TLS_PROXY_IPS\n');
  }
  else if(institutionMode==='compatibility')
    process.stdout.write('机构 B 平台接口：兼容模式共用网页端口 '+port+'（共享端口尚未隔离，请限定防火墙来源）\n');
  else if(institutionMode==='disabled')
    process.stdout.write('机构 B 平台接口：已暂停（旧任务与数据保留）\n');
  process.stdout.write('本机访问：http://127.0.0.1:'+port+'/\n');
  if(env.HARNESS_HTTP_BIND==='0.0.0.0'){
    process.stdout.write('局域网工作台：'+origin+'/\n');
    process.stdout.write('机构报文排查：'+origin+'/embed/institution-message\n');
    process.stdout.write('提示：Windows 防火墙需仅允许授权同事的 IP 访问服务端口。\n');
  }
  const root=fileURLToPath(new URL('../',import.meta.url));
  const stopBrowser=openBrowserOnMac(port);
  const child=spawn(process.execPath,['--experimental-strip-types','apps/server/src/start.ts','--local-only','--workspace',workspace],{
    cwd:root,stdio:'inherit',env,windowsHide:false,
  });
  try{
    await new Promise((done,reject)=>{
      child.once('error',reject);
      child.once('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);done();});
    });
  }finally{stopBrowser();}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(error=>{process.stderr.write('启动失败：'+(error instanceof Error?error.message:String(error))+'\n');process.exitCode=2;});
