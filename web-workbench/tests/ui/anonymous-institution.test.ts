import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir} from 'node:fs/promises';
import {chromium,expect} from '@playwright/test';
import {sqliteEmbedFixture} from '../support/sqlite-embed-fixture.ts';
import {SceneConfigStore} from '../../apps/server/src/scene-config.ts';
import {DatabaseSync} from 'node:sqlite';
test('anonymous institution: Kimi default, direct bound Skill without adapter, three iframe sessions, full-width responsive results and restart',{timeout:90000},async()=>{
  const origin='http://127.0.0.1:4186',parent='http://127.0.0.1:4187';
  const f=await sqliteEmbedFixture(origin,parent,false); // Deliberately no business query adapter.
  f.modelCatalog.splice(0,f.modelCatalog.length,{id:'other',providerID:'company',name:'Other',enabled:true},{id:'kimi-k2',providerID:'company',name:'Kimi K2',enabled:true});
  const config=new SceneConfigStore(f.workspace),current=config.read();
  await config.save({...current.config,scenes:{...current.config.scenes,'institution-message':{directory:f.workspace,executor:{type:'skill',name:'message-query'}}}},current.revision);
  const grants=()=>{const db=new DatabaseSync(f.path,{readOnly:true});try{return db.prepare('SELECT id FROM wh_embed_sessions ORDER BY id').all().map(r=>r.id);}finally{db.close();}};
  const host=createServer((_req,res)=>{res.setHeader('Content-Type','text/html');res.end(`<!doctype html><title>Host iframe only</title><style>body{margin:0}iframe{width:100%;height:100vh;border:0}</style><iframe title="机构报文排查" src="${origin}/embed/institution-message"></iframe>`);});
  let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  try{
    await f.app.listen({host:'127.0.0.1',port:4186});await new Promise<void>(resolve=>host.listen(4187,'127.0.0.1',resolve));
    browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{}),args:['--disable-third-party-cookies']});
    const context=await browser.newContext({viewport:{width:1440,height:1000},timezoneId:'Asia/Shanghai'});await context.addCookies([{name:'harness_session',value:'unrelated-login',url:origin}]);
    const requests:Promise<{url:string;cookie:string;body:string}>[]=[];
    context.on('request',request=>{if(request.url().startsWith(origin+'/api/'))requests.push(request.allHeaders().then(h=>({url:request.url(),cookie:h.cookie??'',body:request.postData()??''})));});
    const pages=await Promise.all([0,1,2].map(async()=>{const page=await context.newPage();await page.goto(parent);return page;})),frames=pages.map(p=>p.frameLocator('iframe'));
    for(const frame of frames){for(const label of ['账号','密码','验证码'])await expect(frame.getByLabel(label,{exact:true})).toHaveCount(0);await expect(frame.getByLabel('日期',{exact:true})).toBeVisible();await expect(frame.getByRole('button',{name:/选择模型/})).toContainText('kimi-k2');await expect(frame.getByRole('button',{name:'历史对话',exact:true})).toHaveCount(0);await expect(frame.locator('.sidebar')).toHaveCount(0);}
    assert.equal(grants().length,3,'StrictMode must not create duplicate grants');
    await mkdir('screenshots',{recursive:true});await pages[0].screenshot({path:'screenshots/anonymous-institution-fresh.png'});
    await Promise.all(frames.map(async(frame,i)=>{
      await frame.getByLabel('日期',{exact:true}).fill('2026-11-19');await frame.getByLabel('msgSn',{exact:true}).fill('000'+i);
      const start=frame.getByRole('button',{name:'开始排查',exact:true});
      await expect(start).toBeDisabled();
      const gateway=frame.getByLabel('网管服务名',{exact:true});
      await expect(gateway).toHaveAttribute('required','');
      await gateway.fill('   ');await expect(start).toBeDisabled();
      await gateway.fill('gateway\u0085service');await expect(start).toBeDisabled();
      await gateway.fill('  gateway-service-'+i+'  ');
      await expect(frame.getByRole('button',{name:'开始排查',exact:true})).toBeEnabled();
      await frame.getByRole('button',{name:'开始排查',exact:true}).click();await expect(frame.getByText(/仅本会话结果：/)).toBeVisible({timeout:20000});
    }));
    assert.equal(f.calls.length,3);assert.equal(f.prompts.length,3);
    for(const input of f.prompts){
      const conditions=JSON.parse(input.text.split('\n').find((line:string)=>line.startsWith('{'))!);
      assert.equal(conditions.gatewayServiceName,'gateway-service-'+Number(conditions.msgSn));
      assert.ok(input.text.includes('网管服务名：'+conditions.gatewayServiceName));
    }
    const sessionFor=(index:number)=>{
      const expected='000'+index;
      const input=f.prompts.find(prompt=>{
        const line=prompt.text.split('\n').find((part:string)=>part.startsWith('{'));
        if(!line)return false;
        try{return JSON.parse(line).msgSn===expected;}catch{return false;}
      });
      assert.ok(input,'native call for frame '+index+' must be recorded');
      return input.sessionID as string;
    };
    // Two peers have received native turn-idle completion; page 0 intentionally
    // remains between stage 1 and the next phase for the regression below.
    for(const index of [1,2]){
      const nativeId=sessionFor(index);
      f.messages.get(nativeId)!.push({id:'idle-initial-'+nativeId,type:'idle',outcome:'succeeded',time:{created:Date.now()}});
    }
    // Scoped native permissions now permit configured Skill and DBHub query tools,
    // while the previous blanket-deny warning must no longer appear.
    await expect(frames[0].getByRole('alert').filter({hasText:'拒绝全部工具调用'})).toHaveCount(0);
    // Closed process details must not leak raw tool input/output into the page.
    const toolDetails=await frames[0].locator('body').evaluate(body=>{
      const details=document.createElement('details');details.className='turn-process';
      details.innerHTML='<summary>执行过程</summary><div class="process-list">原生工具输入输出</div>';
      body.appendChild(details);const content=details.querySelector('.process-list')!;
      const closed=getComputedStyle(content).display;
      details.open=true;const opened=getComputedStyle(content).display;details.remove();
      return {closed,opened};
    });
    assert.deepEqual(toolDetails,{closed:'none',opened:'grid'});
    // Native active status must surface both a progress cue and an interrupt action.
    const firstSession=sessionFor(0);
    assert.ok(f.nativeSessions.has(firstSession));
    const firstAssistant=f.messages.get(firstSession)!.find(m=>m.type==='assistant')!;
    f.emitNativeEvent({id:'event-phase-one',type:'session.step.started',created:Date.now(),
      data:{sessionID:firstSession,assistantMessageID:firstAssistant.id}});
    await expect(frames[0].locator('.turn-process summary')).toContainText('执行过程',{timeout:10000});
    // A progress event for frame 0 must never reach the other anonymous session.
    await expect(frames[1].locator('.turn-process')).toHaveCount(0);
    f.active[firstSession]=true;
    await expect(frames[0].getByRole('button',{name:'正在执行 · 中断执行'})).toBeVisible({timeout:10000});
    await expect(frames[0].getByText('OpenCode 正在执行，后续阶段和工具进度会继续展示。')).toBeVisible();
    // Stage 1 is a completed ASSISTANT message, not a completed user TURN.
    // session.active() may be empty before later tool/agent stages arrive.
    f.active[firstSession]=false;
    await expect(frames[0].getByRole('button',{name:'已提交 · 中断执行'})).toBeVisible({timeout:10000});
    await expect(frames[0].getByText('任务已提交，等待 OpenCode 下一阶段或明确的完成事件。')).toBeVisible();
    const staged=f.messages.get(firstSession)!;
    const now=Date.now();
    staged.push({id:'stage-2-'+firstSession,type:'assistant',content:[{type:'text',text:'阶段 2：核查链路'}],
      finish:'stop',time:{created:now,completed:now+1}});
    await expect(frames[0].getByText('阶段 2：核查链路')).toBeVisible({timeout:10000});
    await expect(frames[0].getByRole('button',{name:'已提交 · 中断执行'})).toBeVisible();
    staged.push({id:'finished-'+firstSession,type:'idle',outcome:'succeeded',time:{created:now+2}});
    await expect(frames[0].getByRole('button',{name:'已提交 · 中断执行'})).toHaveCount(0,{timeout:10000});
    // A later native run still has a working interrupt action.
    f.active[firstSession]=true;
    await expect(frames[0].getByRole('button',{name:'正在执行 · 中断执行'})).toBeVisible({timeout:10000});
    const otherSession=sessionFor(1);
    f.active[otherSession]=true;
    await frames[0].getByRole('button',{name:'正在执行 · 中断执行'}).click();
    await expect.poll(()=>f.active[firstSession]).toBe(false);
    assert.equal(f.active[otherSession],true,'interrupt must not affect another iframe');
    f.active[otherSession]=false;
    // Main-workbench parity: real native reasoning and tool steps appear in the
    // same transcript, while tool payloads remain collapsed until requested.
    const answer=f.messages.get(firstSession)!.find(m=>m.type==='assistant')!;
    answer.content=[
      {type:'reasoning',text:'先核对报文关联信息。',time:{created:1000,completed:2000}},
      {type:'tool',name:'dbhub',state:{status:'completed',input:{query:'select verification'},content:[{type:'text',text:'已返回关联记录'}]}},
      {type:'text',text:'仅本会话结果：'+firstSession}
    ];
    await expect(frames[0].locator('.turn-reasoning summary')).toBeVisible({timeout:10000});
    const processDetails=frames[0].locator('.turn-process');
    await expect(processDetails.locator('.process-list')).toBeHidden();
    await processDetails.locator('summary').first().click();
    await expect(processDetails.getByText('dbhub')).toBeVisible();
    await expect(processDetails.getByText('调用参数')).toBeVisible();
    await expect(processDetails.getByText('select verification')).toBeHidden();
    await processDetails.getByText('调用参数').click();
    await expect(processDetails.getByText('select verification')).toBeVisible();

    for(const input of f.prompts){assert.deepEqual(input.skills,[{id:'message-skill'}]);const conditions=JSON.parse(input.text.split('\n').find((line:string)=>line.startsWith('{'))!);assert.equal(conditions.day,'2026-11-19');assert.match(conditions.msgSn,/^000[0-2]$/);assert.equal(conditions.from,Date.UTC(2026,10,18,16));assert.equal(conditions.to,Date.UTC(2026,10,19,16));assert.equal(input.text.includes('已查询证据'),false);}
    assert.ok([...f.nativeSessions.values()].every(s=>s.model.id==='kimi-k2'&&s.location.directory===f.workspace));assert.ok([...f.nativeSessions.values()].every(s=>s.permissions?.some((r:{action:string;effect:string})=>r.action==='*'&&r.effect==='deny')));
    for(const width of [1920,1440,768,390]){
      await pages[1].setViewportSize({width,height:1000});
      await expect.poll(async()=>{
        const frame=pages[1].frames().find(v=>v.url().startsWith(origin))!;
        return frame.evaluate(()=>{const panel=document.querySelector('.institution-result-panel')!.getBoundingClientRect(),content=document.querySelector('.institution-message')!.getBoundingClientRect();return Math.abs(content.width-innerWidth)<2&&panel.width>innerWidth*.85&&innerWidth-panel.right<34&&document.documentElement.scrollWidth<=innerWidth+1;});
      }).toBe(true);
    }
    await pages[1].setViewportSize({width:1920,height:1000});await pages[1].screenshot({path:'screenshots/anonymous-institution-result.png'});
    const originalGrants=grants();await f.restart();await new Promise(resolve=>setTimeout(resolve,3300));await f.app.listen({host:'127.0.0.1',port:4186});
    for(const frame of frames){await expect(frame.getByText(/仅本会话结果：/)).toBeVisible();await expect(frame.getByText('服务暂时不可用，正在重新连接当前会话，请勿重复提交。')).toHaveCount(0,{timeout:15000});}
    assert.deepEqual(grants(),originalGrants);assert.equal(f.calls.length,3);
    // Model selection must apply to native follow-up, not only change the label.
    await frames[1].getByRole('button',{name:'选择模型'}).click();
    await frames[1].getByRole('dialog',{name:'选择模型'}).getByRole('option').filter({hasText:'Other'}).click();
    await expect(frames[1].getByRole('button',{name:'选择模型'})).toContainText('Other');
    await frames[1].getByLabel('对话内容').fill('继续解释原因');await frames[1].getByRole('button',{name:'发送 ↑',exact:true}).click();await expect.poll(()=>f.calls.length).toBe(4);assert.equal(f.prompts.at(-1).text,'继续解释原因');assert.equal(f.nativeSessions.get(otherSession).model.id,'other');
    // Safe native interaction forms remain available without any login fields.
    const secondSession=sessionFor(1);
    f.forms.set(secondSession,[{id:'safe-form',sessionID:secondSession,title:'确认排查方向',
      fields:[{key:'branch',title:'业务分支',type:'string',required:true,hidden:false,custom:true}]}]);
    const form=frames[1].getByRole('form',{name:'确认排查方向'});
    await expect(form).toBeVisible({timeout:10000});
    await form.getByRole('textbox',{name:'业务分支 *'}).fill('报文发送');
    await form.getByRole('button',{name:'提交回答'}).click();
    await expect.poll(()=>f.formReplies.length).toBe(1);
    assert.equal(f.formReplies[0].sessionID,secondSession);
    assert.deepEqual(f.formReplies[0].answer,{branch:'报文发送'});
    await expect(form).toHaveCount(0);
    // Native execution completion, not an assistant step, ends the visible run.
    f.emitNativeEvent({id:'event-finished-second',type:'session.execution.succeeded',created:Date.now(),
      data:{sessionID:secondSession}});
    await expect(frames[1].getByText('OpenCode 已确认本轮执行结束。')).toBeVisible({timeout:10000});
    await expect(frames[0].getByText('OpenCode 已确认本轮执行结束。')).toHaveCount(0);
    // Cancel restores all applied conditions; an empty gateway cannot start a new run.
    const thirdSession=sessionFor(2);
    await frames[2].getByRole('button',{name:'调整排查条件'}).click();
    const drawer=frames[2].getByRole('dialog',{name:'调整排查条件'});
    await expect(drawer.getByLabel('调整网管服务名')).toHaveValue('gateway-service-2');
    await drawer.getByLabel('调整网管服务名').fill('discarded-service');
    await drawer.getByRole('button',{name:'取消调整',exact:true}).click();
    assert.equal(f.calls.length,4,'cancelling must not submit a new investigation');
    await frames[2].getByRole('button',{name:'调整排查条件'}).click();
    await expect(drawer.getByLabel('调整网管服务名')).toHaveValue('gateway-service-2');
    await drawer.getByLabel('调整日期').fill('2026-11-18');
    await drawer.getByLabel('调整 msgSn').fill('000099');
    await drawer.getByLabel('调整网管服务名').fill('   ');
    await expect(drawer.getByRole('button',{name:'应用并重新排查'})).toBeDisabled();
    await drawer.getByLabel('调整网管服务名').fill('  网管-service-new  ');
    await drawer.getByRole('button',{name:'应用并重新排查'}).click();
    await expect.poll(()=>f.calls.length).toBe(5);
    assert.equal(f.calls.at(-1),thirdSession);
    assert.equal(JSON.parse(f.prompts.at(-1).text.split('\n').find((line:string)=>line.startsWith('{'))!).msgSn,'000099');
    assert.equal(JSON.parse(f.prompts.at(-1).text.split('\n').find((line:string)=>line.startsWith('{'))!).gatewayServiceName,'网管-service-new');
    await expect(drawer).toHaveCount(0);
    for(const page of pages){const frame=page.frames().find(v=>v.url().startsWith(origin))!;assert.deepEqual(await frame.evaluate(()=>({local:Object.keys(localStorage),session:Object.keys(sessionStorage)})),{local:[],session:[]});}
    const captured=await Promise.all(requests);assert.ok(captured.every(r=>r.cookie===''));assert.ok(captured.every(r=>!r.url.includes('token=')&&!r.url.includes('ticket=')));assert.equal(captured.filter(r=>r.url.endsWith('/institution-query')).length,0);
    await frames[0].getByRole('button',{name:'结束会话',exact:true}).click();await expect(frames[0].getByRole('status').filter({hasText:'本次会话已结束'})).toBeVisible();assert.equal(f.nativeSessions.size,2);
    await pages[0].reload();await expect(frames[0].getByLabel('msgSn',{exact:true})).toHaveValue('');await expect(frames[0].getByText(/仅本会话结果：/)).toHaveCount(0);assert.equal(f.calls.length,5);await expect(frames[1].getByText(/仅本会话结果：/)).toBeVisible();await context.close();
  }finally{await browser?.close();host.closeAllConnections();await new Promise<void>(resolve=>host.close(()=>resolve()));await f.close();}
});
