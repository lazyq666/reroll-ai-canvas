// Actual server-rendered entry routes and executable design fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '..');
const output = process.env.COMPONENT_ENTRY_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'component-entry-browser-'));
fs.mkdirSync(output, {recursive:true});
const service = spawn(process.env.ASSET_TEST_PYTHON || path.join(root, '.venv/bin/python'), [path.join(__dirname,'component_entry_fixture.py')], {env:process.env,stdio:['ignore','pipe','pipe']});
let errors='';service.stderr.on('data',x=>errors+=x);
(async()=>{
 const origin=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(Error(errors||'Runtime fixture did not start')),15000);service.stdout.on('data',x=>{text+=x;const m=text.match(/http:\/\/127\.0\.0\.1:\d+/);if(m){clearTimeout(timer);resolve(m[0]);}});service.once('exit',()=>{clearTimeout(timer);reject(Error(errors||'Runtime fixture exited'));});});
 const browser=await chromium.launch({headless:true,executablePath:process.env.IC_BROWSER_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
 const result={browser:await browser.version(),entries:[],errors:[]};
 try{
  for(const theme of ['light','dark']) for(const name of ['recovery','workspace-move','startup','heading-case','generation-pending-halftone-reference','generation-pending-motion-reference']){
   const context=await browser.newContext({viewport:{width:1280,height:960},colorScheme:theme==='dark'?'light':'dark',reducedMotion:'reduce'});
   await context.addCookies([{name:'ic_session',value:'component-entry-fixture',url:origin}]);
   await context.addInitScript(theme=>{localStorage.setItem('studio_theme',theme);window.themeFrames=[];const frame=()=>{if(document.body?.getBoundingClientRect().height)themeFrames.push({theme:document.documentElement.dataset.uiTheme,scheme:getComputedStyle(document.documentElement).colorScheme});if(themeFrames.length<60)requestAnimationFrame(frame);};requestAnimationFrame(frame);},theme);
   await context.route('**/*',route=>new URL(route.request().url()).origin===origin||/^(data:|blob:)/.test(route.request().url())?route.continue():route.abort());
   if(name==='recovery')await context.route('**/theme.js*',async route=>{await new Promise(r=>setTimeout(r,650));await route.continue();});
   let restarted=false;await context.route('**/api/runtime/restart',route=>{restarted=route.request().postDataJSON()?.cancel_active===true;return route.fulfill({json:{stage:'restart_waiting'}});});
   const page=await context.newPage();page.on('pageerror',e=>result.errors.push({name,theme,message:e.message}));
   const route=name.includes('case')||name.includes('reference')?'/static/design-system/infinite-canvas-ui/'+name+'.html?theme='+theme:'/'+name;
   await page.goto(origin+route);
   const upgrade=()=>{const all=[...document.querySelectorAll('*')].filter(e=>e.localName.startsWith('ic-'));return all.every(e=>customElements.get(e.localName));};
   try{await page.waitForFunction(upgrade,null,{timeout:2500});if(name==='heading-case')await page.waitForFunction(()=>document.documentElement.dataset.headingCaseStatus==='ready',null,{timeout:2500});}catch{}
   await page.waitForTimeout(160);
   const state=await page.evaluate(()=>({url:location.pathname,theme:document.documentElement.dataset.uiTheme,frames:themeFrames,paint:performance.getEntriesByType('paint').map(x=>({name:x.name,startTime:x.startTime})),missing:[...new Set([...document.querySelectorAll('*')].filter(e=>e.localName.startsWith('ic-')&&!customElements.get(e.localName)).map(e=>e.localName))],heading:document.documentElement.dataset.headingCaseStatus,headings:document.querySelectorAll('ic-heading[data-ic-contract-status="ready"]').length,halftone:document.documentElement.dataset.pendingHalftoneReferenceStatus,motion:document.documentElement.dataset.pendingMotionReferenceStatus,card:!!document.querySelector('ic-card')?.shadowRoot}));
   await page.screenshot({path:path.join(output,name+'-'+theme+'.png')});
   state.name=name;state.requestedTheme=theme;
   if(!state.missing.length&&name!=='heading-case'){
    if(name==='recovery'){
     await page.locator('[data-intent="reconnect"]').click();await page.locator('#workspace-directory input').fill('/fixture/workspace');await page.locator('#check-directory').click();await page.waitForFunction(()=>document.querySelector('#recovery-summary').getAttribute('tone')==='success');assert.equal(await page.locator('#confirm-recovery').evaluate(e=>e.hidden),false);state.flow='inspected synthetic workspace; confirmation enabled without executing it';
    }else if(name==='workspace-move'){
     await page.waitForFunction(()=>document.querySelector('#move-progress').getAttribute('value')==='25');await page.locator('#cancel-generation').click();assert.equal(restarted,true);state.flow='rendered real fixture progress and dispatched intercepted cancellation';
    }else if(name.includes('reference')){
     await page.waitForFunction(()=>document.documentElement.dataset.pendingHalftoneReferenceStatus==='ready'||document.documentElement.dataset.pendingMotionReferenceStatus==='ready');
     await page.locator('ic-switch').click();assert.equal(await page.locator('ic-switch').evaluate(e=>e.checked),false);
     await page.locator('ic-select').click();await page.getByRole('option',{name:'6 个',exact:true}).click();
     await page.waitForFunction(()=>document.querySelectorAll('.pending-halftone-node,.pending-motion-node').length===6);
     const slider=page.locator('ic-slider').first();const before=await slider.evaluate(e=>Number(e.value));await slider.locator('[role=slider]').focus();await page.keyboard.press('ArrowRight');assert.notEqual(await slider.evaluate(e=>Number(e.value)),before);
     if(name.includes('motion')){const color=page.locator('ic-color-field').first();await color.locator('[part~=trigger]').click();await color.locator('input[type="text"]').fill('#123456');await color.locator('input[type="text"]').press('Tab');await page.waitForFunction(()=>document.querySelector('ic-color-field').value==='#123456');}
     await page.locator('[data-reset-settings]').click();state.flow='switch/select/slider'+(name.includes('motion')?'/color':'')+' changed and reset';
    }
   }
   await page.screenshot({path:path.join(output,name+'-'+theme+'-flow.png')});result.entries.push(state);await context.close();
  }
  const broken=result.entries.filter(x=>x.missing.length||(['recovery','workspace-move','startup'].includes(x.name)&&!x.card)||(x.name==='heading-case'&&x.headings!==6));
  result.broken=broken.map(x=>({name:x.name,theme:x.requestedTheme,missing:x.missing,heading:x.heading,card:x.card}));
  assert.equal(broken.length,0,JSON.stringify(result.broken));
  for(const entry of result.entries.filter(x=>['recovery','workspace-move','startup'].includes(x.name))){assert.equal(entry.theme,entry.requestedTheme);assert.ok(entry.frames.every(x=>x.theme===entry.requestedTheme));}
  assert.equal(result.errors.length,0,JSON.stringify(result.errors));
 }catch(error){result.failure=error.stack;process.exitCode=1;}finally{fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({entries:result.entries.length,broken:result.broken,errors:result.errors,failure:result.failure,output}));await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{service.kill('SIGTERM');const timer=setTimeout(()=>service.kill('SIGKILL'),2000);timer.unref();service.once('exit',()=>clearTimeout(timer));});
