const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {Engine}=require('../src/engine.cjs');
const {createRouter}=require('../src/router.cjs');
const {eligible,ineligibleReason,nearLimit,pickAccount,parseResponseQuotaHeaders,thresholds,refreshDelay,normalizeQuota,DEFAULTS,planName}=require('../src/quota.cjs');
const now=Date.now();
const account=(id,five=20,weekly=30)=>({id,enabled:true,checkedAt:now,quota:{fiveHour:{used:five,resetAt:now+60000},weekly:{used:weekly,resetAt:now+100000}}});
const different={fiveHour:98,weekly:92};

test('strict validation rejects out of range values, strings, fractions, and missing periods',()=>{
  for(const n of [null,undefined,NaN,'99',0,-1,96.9,101,Infinity]){
    for(const key of ['fiveHour','weekly'])assert.throws(()=>thresholds({...DEFAULTS,[key]:n}));
  }
  assert.deepEqual(thresholds({fiveHour:1,weekly:100}),{fiveHour:1,weekly:100});
});
test('each limit applies inclusively with independent per-account choices',()=>{
  assert(eligible(account('one',97,91),different));
  assert(!eligible(account('one',98,20),different));
  assert(!eligible(account('one',20,92),different));
  const result=pickAccount([account('one',20,92),account('two',20,92)],r=>r.id==='one'?different:DEFAULTS);
  assert.equal(result.id,'two');
});
test('expired timestamp stops routing even when the previous reading had not expired',()=>{
  const a=account('expired');
  assert(!eligible(a,DEFAULTS,now+60001));
  assert.equal(refreshDelay(a,DEFAULTS,false,now+60001),0);
});
test('adaptive polling tracks both custom thresholds and slows down after failures',()=>{
  assert.equal(refreshDelay(account('a'),different,false),300000);
  assert.equal(refreshDelay(account('a'),different,true),60000);
  assert.equal(refreshDelay(account('a',96),different,true),30000);
  assert.equal(refreshDelay(account('a',20,91),different,true),30000);
  assert.equal(refreshDelay(account('a',98),different,true),60000);
  assert.equal(refreshDelay({...account('a',96),error:true},different,true),60000);
});
test('detailed tier mapping and a weekly-only Pro window',()=>{
  for(const [code,label] of [['plus','Plus'],['prolite','Pro $100'],['pro','Pro $200'],['promax','Pro $500']])assert.equal(planName(code),label);
  assert.equal(planName(null,'Pro'),'Pro');
  const weekly=normalizeQuota({rateLimits:{planType:'prolite',primary:{windowDurationMins:10080,usedPercent:92}}});
  assert.equal(weekly.quota.fiveHour,null);
  assert.equal(weekly.quota.weekly.used,92);
  assert(!eligible({...account('a'),...weekly},different));
  assert(eligible({...account('a'),...weekly},DEFAULTS));
  const unknown=normalizeQuota({rateLimits:{planType:'plus',primary:{usedPercent:10}}});
  assert(!eligible({...account('a'),...unknown}));
});
test('custom per-account and global thresholds persist across restart without saving raw emails in keys',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-controls-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const engine=new Engine(dir);
  const a={...account('11111111-1111-1111-1111-111111111111'),email:'a@example.org',name:'a@example.org'};
  const b={...account('22222222-2222-2222-2222-222222222222'),email:'b@example.org',name:'b@example.org'};
  engine.rows=[a,b];
  await engine.configure(b.id,different);
  const stateJson=JSON.parse(await fs.readFile(path.join(dir,'state.json'),'utf8'));
  assert(Object.keys(stateJson.custom).every(k=>!k.includes('example.org')));
  const next=new Engine(dir);
  next.check=async()=>{};
  await next.start();
  t.after(()=>next.close());
  assert.deepEqual(next.limits(next.rows[0]),DEFAULTS);
  assert.deepEqual(next.limits(next.rows[1]),different);
  await next.configure(next.rows[1].id,null);
  assert.deepEqual(next.limits(next.rows[1]),DEFAULTS);
  await next.configure(next.rows[1].id,different);
  await next.configure(null,{fiveHour:91,weekly:95});
  assert.equal(next.custom.size,0);
  assert.deepEqual(next.limits(next.rows[1]),{fiveHour:91,weekly:95});
  await assert.rejects(next.configure(null,null));
  await assert.rejects(next.configure('unknown',different));
});
test('router rechecks changed thresholds after waiting for credentials',async t=>{
  const rows=[account('first',96),account('spare')];
  let changed=false,active;
  const router=await createRouter({key:'test',accounts:()=>rows,refresh:async()=>{},
    limits:row=>changed&&row.id==='first'?{fiveHour:96,weekly:97}:DEFAULTS,
    credentials:async id=>{changed=true;return {accountId:id,accessToken:'test'};},
    onActive:id=>active=id,fetchImpl:async(_url,init)=>new Response(init.headers['chatgpt-account-id'])});
  t.after(()=>router.close());
  const res=await fetch(router.url+'/responses',{method:'POST',headers:{authorization:'Bearer test'},body:JSON.stringify({model:'fixture'})});
  assert.equal(await res.text(),'spare');
  assert.equal(active,'spare');
});
function resetEngine(){
  const engine=new Engine('unused');
  const row=account('a');
  engine.rows=[row];
  const state={available:1,consumed:0,checked:0};
  engine.worker=async()=>({call:async(method,params)=>{
    if(method==='account/read')return {account:{email:'a@example.org'}};
    if(method==='account/rateLimits/read'){
      if(state.error)throw Error('offline');
      state.checked++;
      return {rateLimits:{planType:'plus',primary:{usedPercent:30},secondary:{usedPercent:55}},rateLimitResetCredits:{availableCount:state.available}};
    }
    assert.equal(method,'account/rateLimitResetCredit/consume');
    assert(params.idempotencyKey);
    state.consumed++;
    state.available--;
    return {outcome:'reset'};
  }});
  return {engine,state,row};
}
test('reset needs live confirmation and can only be used once',async()=>{
  const {engine,state,row}=resetEngine();
  const ticket=await engine.prepareReset(row.id);
  assert.equal(state.consumed,0);
  assert.equal(await engine.redeemReset(ticket.ticket),'Сброс применён');
  assert.equal(row.resets,0);
  await assert.rejects(engine.redeemReset(ticket.ticket));
  await assert.rejects(engine.prepareReset(row.id));
  assert.equal(state.consumed,1);
});
test('failed refresh, cancellation and paused account do not consume credits',async()=>{
  const {engine,state,row}=resetEngine();
  const a=await engine.prepareReset(row.id);
  engine.resetTickets.delete(a.ticket);
  await assert.rejects(engine.redeemReset(a.ticket));
  const b=await engine.prepareReset(row.id);
  row.enabled=false;
  await assert.rejects(engine.redeemReset(b.ticket));
  row.enabled=true;
  state.error=true;
  await assert.rejects(engine.prepareReset(row.id));
  assert.equal(state.consumed,0);
});
test('concurrent checks share one read',async()=>{
  const {engine,state,row}=resetEngine();
  await Promise.all([engine.check(row),engine.check(row),engine.check(row)]);
  assert.equal(state.checked,1);
});
test('manual selection prioritizes chosen account, rejects blocked ones, and reports exhausted pool',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-select-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const engine=new Engine(dir);
  engine.readExternal=async()=>{};
  const a={...account('11111111-1111-1111-1111-111111111111',40,20),email:'first@example.org',name:'first@example.org'};
  const b={...account('22222222-2222-2222-2222-222222222222',55,15),email:'second@example.org',name:'second@example.org'};
  const full={...account('33333333-3333-3333-3333-333333333333',97,15),email:'full@example.org',name:'full@example.org'};
  engine.rows=[a,b,full];
  engine.check=async()=>{};
  const snap=await engine.select(b.id);
  assert.equal(snap.preferredId,b.id);
  assert.equal(pickAccount(engine.rows,DEFAULTS,now,new Set(),engine.preferredId).id,b.id);
  await assert.rejects(()=>engine.select(full.id),/Достигнут порог 5 ч/);
  a.quota.fiveHour.used=98;
  b.quota.fiveHour.used=100;
  await assert.rejects(()=>engine.select(b.id),/у всех аккаунтов достигнут лимит/);
  // Auto failover when preferred hits threshold while another is free
  a.quota.fiveHour.used=25;
  assert.equal(pickAccount(engine.rows,DEFAULTS,now,new Set(),engine.preferredId).id,a.id);
});
test('router blocks parallel burst near threshold and ingests live quota headers immediately',async t=>{
  const near=account('near',95,20);
  const spare=account('spare',30,20);
  assert.equal(nearLimit(near,DEFAULTS),true);
  assert.equal(nearLimit(spare,DEFAULTS),false);
  let releaseFirst;
  const firstStarted=new Promise(resolve=>{releaseFirst=resolve;});
  let finishFirst;
  const holdFirst=new Promise(resolve=>{finishFirst=resolve;});
  const used=[];
  const router=await createRouter({
    key:'test',
    accounts:()=>[near,spare],
    preferredId:()=>'near',
    refresh:async()=>{},
    credentials:async id=>({accountId:id,accessToken:'tok'}),
    onActive:()=>{},
    fetchImpl:async(_url,init)=>{
      const id=init.headers['chatgpt-account-id'];
      used.push(id);
      if(id==='near'&&used.length===1){
        releaseFirst();
        await holdFirst;
        return new Response('ok1',{status:200,headers:{'x-codex-primary-used-percent':'97','x-codex-secondary-used-percent':'21'}});
      }
      return new Response('ok2',{status:200});
    },
  });
  t.after(()=>router.close());
  const req1=fetch(router.url+'/responses',{method:'POST',headers:{authorization:'Bearer test'},body:JSON.stringify({model:'m'})});
  await firstStarted;
  // While near (95%) has an in-flight request, concurrent burst must divert to spare!
  const res2=await fetch(router.url+'/responses',{method:'POST',headers:{authorization:'Bearer test'},body:JSON.stringify({model:'m'})});
  assert.equal(await res2.text(),'ok2');
  assert.deepEqual(used,['near','spare']);
  finishFirst();
  const res1=await req1;
  assert.equal(await res1.text(),'ok1');
  // Live response header updated near to 97%, so next request cannot pick near anymore!
  assert.equal(near.quota.fiveHour.used,97);
  assert.match(ineligibleReason(near,DEFAULTS),/Достигнут порог 5 ч/);
  const res3=await fetch(router.url+'/responses',{method:'POST',headers:{authorization:'Bearer test'},body:JSON.stringify({model:'m'})});
  assert.equal(await res3.text(),'ok2');
  assert.deepEqual(used,['near','spare','spare']);
});
test('parseResponseQuotaHeaders reads primary/secondary percents and reset windows',()=>{
  const headers=new Headers({'x-codex-primary-used-percent':'96','x-codex-secondary-used-percent':'18','x-codex-primary-reset-after-seconds':'120'});
  const parsed=parseResponseQuotaHeaders(headers,{fiveHour:{used:90,resetAt:now+60000},weekly:{used:10,resetAt:now+900000},weeklyOnly:false},now);
  assert.equal(parsed.fiveHour.used,96);
  assert.equal(parsed.weekly.used,18);
  assert.equal(parsed.fiveHour.resetAt,now+120000);
});
