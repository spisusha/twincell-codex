const {test}=require('node:test');const assert=require('node:assert/strict');
const {windowView,normalizeQuota,pickAccount,selectWidgetAccounts}=require('../src/quota.cjs');
const {createRouter}=require('../src/router.cjs');
const now=Date.now();
const account=(id,five=20,weekly=30)=>({id,enabled:true,checkedAt:now,quota:{fiveHour:{used:five,resetAt:now+3600000,expired:false},weekly:{used:weekly,resetAt:now+86400000,expired:false}}});
test('97 percent blocks either window even with 25 percent left in the other',()=>{assert.equal(pickAccount([account('weekly',75,97)]),null);assert.equal(pickAccount([account('five',97,30)]),null);assert.equal(pickAccount([account('allowed',96.9,96.9)]).id,'allowed');});
test('unavailable login, pause, cooldown and stale readings are skipped',()=>{for(const patch of [{enabled:false},{loginRequired:true},{cooldownUntil:now+10000},{checkedAt:now-180000}])assert.equal(pickAccount([{...account('first'),...patch},account('backup')]).id,'backup');});
test('unknown and expired readings cannot authorize new work',()=>{assert.equal(windowView({usedPercent:200}).used,null);const expired=account('expired');expired.quota.weekly.expired=true;assert.equal(pickAccount([expired]),null);const unknown=account('unknown');unknown.quota.fiveHour.used=null;assert.equal(pickAccount([unknown]),null);});
test('reset updates make an account eligible again',()=>{const row=account('reset',75,97);assert.equal(pickAccount([row]),null);Object.assign(row,normalizeQuota({rateLimits:{planType:'plus',primary:{usedPercent:75,resetsAt:(now+3600000)/1000},secondary:{usedPercent:0,resetsAt:(now+86400000)/1000}},rateLimitResetCredits:{availableCount:1}},now));assert.equal(pickAccount([row]).id,'reset');});
test('selectWidgetAccounts filters by all, available, blocked, manual and pins active first',()=>{
 const rows=[
  {id:'a',active:false,blockedReason:'Достигнут порог 5 ч'},
  {id:'b',active:true,blockedReason:null},
  {id:'c',active:false,blockedReason:null},
  {id:'d',active:false,blockedReason:'Исчерпан лимит OpenAI'},
 ];
 assert.deepEqual(selectWidgetAccounts(rows,{widgetFilter:'all',widgetCount:3},'b').map(r=>r.id),['b','a','c']);
 // Even when preferredId points to a newly blocked account, active backup promotes to hero immediately
 assert.deepEqual(selectWidgetAccounts(rows,{widgetFilter:'all',widgetCount:3},'a').map(r=>r.id),['b','a','c']);
 assert.deepEqual(selectWidgetAccounts(rows,{widgetFilter:'available',widgetCount:5},'b').map(r=>r.id),['b','c']);
 assert.deepEqual(selectWidgetAccounts(rows,{widgetFilter:'blocked',widgetCount:5},'b').map(r=>r.id),['a','d']);
 assert.deepEqual(selectWidgetAccounts(rows,{widgetFilter:'manual',widgetCount:5,widgetSelectedIds:['c','d']},'b').map(r=>r.id),['c','d']);
});
test('idle UI snapshot keeps accounts available indefinitely unless real block occurs, while router stays strict at 2 min',()=>{
 const {ineligibleReason}=require('../src/quota.cjs');
 const longIdle={...account('idle',10,20),checkedAt:now-3*3600000};
 assert.equal(ineligibleReason(longIdle,undefined,now,{ui:true}),null);
 assert.notEqual(ineligibleReason(longIdle,undefined,now),null);
 // Free account whose 5h reset timer just elapsed stays green in UI while background refreshes
 const resettingFree={...account('free',12,20),quota:{fiveHour:{used:12,resetAt:now-5000,expired:true},weekly:{used:20,resetAt:now+86400000,expired:false}}};
 assert.equal(ineligibleReason(resettingFree,undefined,now,{ui:true}),null);
 assert.notEqual(ineligibleReason(resettingFree,undefined,now),null);
 // Real issues (loginRequired, threshold, pause, error) are still reported in UI
 assert.match(ineligibleReason({...longIdle,loginRequired:true},undefined,now,{ui:true}),/Нужен вход/);
 assert.match(ineligibleReason({...account('full',97,20)},undefined,now,{ui:true}),/Достигнут порог/);
});
async function fixture(t,rows,fetchImpl){let active=null;const sent=[];const router=await createRouter({key:'fixture-local-key',accounts:()=>rows,refresh:async()=>{},credentials:async id=>({accessToken:'fixture-token-'+id,accountId:id}),onActive:id=>active=id,fetchImpl:async(url,init)=>{sent.push({url,init});return fetchImpl?fetchImpl(url,init):new Response('data: {"type":"response.completed"}\n\n',{status:200,headers:{'content-type':'text/event-stream','content-encoding':'gzip'}});}});t.after(()=>router.close());return {...router,sent,active:()=>active,post:(headers={})=>fetch(router.url+'/responses',{method:'POST',headers:{authorization:'Bearer fixture-local-key','content-type':'application/json',...headers},body:JSON.stringify({model:'fixture-model',input:'fixture',stream:true})})};}
test('local router refuses missing credentials and browser-origin requests',async t=>{const f=await fixture(t,[account('a')]);const bad=await f.post({authorization:'Bearer wrong'});assert.equal(bad.status,401);await bad.text();const origin=await f.post({origin:'https://foreign.example'});assert.equal(origin.status,403);await origin.text();assert.equal(f.sent.length,0);});
test('routes solely to eligible backup, preserves streaming and strips decoded encoding',async t=>{const f=await fixture(t,[account('blocked',75,97),account('backup')]);const res=await f.post();assert.equal(res.status,200);assert((await res.text()).includes('response.completed'));assert.equal(res.headers.get('content-encoding'),null);assert.equal(f.sent.length,1);assert.equal(f.sent[0].init.headers['chatgpt-account-id'],'backup');assert.equal(f.active(),'backup');assert.equal(f.sent[0].url,'https://chatgpt.com/backend-api/codex/responses');});
test('exhausted pool makes no inference requests',async t=>{const f=await fixture(t,[account('a',97,30),account('b',75,97)]);const res=await f.post();assert.equal(res.status,429);await res.text();assert.equal(f.sent.length,0);});
test('upstream auth rejection tries another account before streaming begins',async t=>{const f=await fixture(t,[account('bad'),account('healthy')],async(_url,init)=>init.headers['chatgpt-account-id']==='bad'?new Response('{}',{status:401}):new Response('OK',{status:200}));const res=await f.post();assert.equal(await res.text(),'OK');assert.equal(f.sent.length,2);assert.equal(f.active(),'healthy');});
test('missing model and invalid JSON do not reach upstream',async t=>{const f=await fixture(t,[account('a')]);const res=await fetch(f.url+'/responses',{method:'POST',headers:{authorization:'Bearer fixture-local-key'},body:'{}'});assert.equal(res.status,400);await res.text();assert.equal(f.sent.length,0);});
