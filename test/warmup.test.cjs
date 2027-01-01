const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {Engine}=require('../src/engine.cjs');
const {parseWhamUsage}=require('../src/usage.cjs');
const {parseResponseQuotaHeaders,eligible}=require('../src/quota.cjs');
const {pickWarmupModel,needsWarmup,warmupConfig,WARMUP_DEFAULTS}=require('../src/warmup.cjs');

test('unstarted 5h and 7d windows (0% at full window duration) are marked idle, while started windows tick normally',()=>{
  const now=Date.now();
  const idleParsed=parseWhamUsage({
    email:'idle@example.org',
    account_id:'acc-idle',
    plan_type:'plus',
    rate_limit:{
      allowed:true,limit_reached:false,
      primary_window:{used_percent:0,limit_window_seconds:18000,reset_at:Math.floor((now+18000000)/1000)},
      secondary_window:{used_percent:0,limit_window_seconds:604800,reset_at:Math.floor((now+604800000)/1000)},
    },
  },now);
  assert.equal(idleParsed.quota.fiveHour.idle,true);
  assert.equal(idleParsed.quota.fiveHour.expired,false);
  assert.equal(idleParsed.quota.weekly.idle,true);
  assert.equal(idleParsed.quota.weekly.expired,false);
  assert.equal(eligible({id:'a',enabled:true,checkedAt:now,quota:idleParsed.quota}),true);

  // Active 5h window (0% rounded, but timer already ran 10 minutes) + active 7d window (5% used)
  const activeParsed=parseWhamUsage({
    email:'active@example.org',
    account_id:'acc-active',
    plan_type:'plus',
    rate_limit:{
      allowed:true,limit_reached:false,
      primary_window:{used_percent:0,limit_window_seconds:18000,reset_at:Math.floor((now+17400000)/1000)},
      secondary_window:{used_percent:5,limit_window_seconds:604800,reset_at:Math.floor((now+604799000)/1000)},
    },
  },now);
  assert.equal(activeParsed.quota.fiveHour.idle,false);
  assert.equal(activeParsed.quota.weekly.idle,false);

  // Live response headers immediately clear idle
  const fromHeaders=parseResponseQuotaHeaders(
    new Headers({'x-codex-primary-used-percent':'0','x-codex-primary-reset-after-seconds':'18000','x-codex-secondary-used-percent':'0','x-codex-secondary-reset-after-seconds':'604800'}),
    idleParsed.quota,
    now
  );
  assert.equal(fromHeaders.fiveHour.idle,false);
  assert.equal(fromHeaders.weekly.idle,false);
});

test('pickWarmupModel picks the lightest affordable model and lowest reasoning effort',()=>{
  const models=[
    {slug:'gpt-6.3-astra',priority:1,visibility:'list',description:'Our most capable model.',supported_reasoning_levels:[{effort:'low'},{effort:'high'}]},
    {slug:'gpt-6-luna',priority:9,visibility:'list',description:'Fast and affordable model.',supported_reasoning_levels:[{effort:'low'},{effort:'medium'}]},
    {slug:'codex-auto-review',priority:11,visibility:'hide',description:'Hidden model.',supported_reasoning_levels:[{effort:'low'}]},
  ];
  assert.deepEqual(pickWarmupModel(models),{slug:'gpt-6-luna',effort:'low'});
  assert.deepEqual(pickWarmupModel([{slug:'gpt-mini',priority:1,visibility:'list',supported_reasoning_levels:[{effort:'minimal'},{effort:'low'}]}]),{slug:'gpt-mini',effort:'minimal'});
  assert.equal(pickWarmupModel([]).slug,'gpt-6-luna');
});

test('warmup settings validate strictly and persist globally and per-account across restart',async t=>{
  assert.throws(()=>warmupConfig({fiveHour:'yes',weekly:false}));
  assert.deepEqual(warmupConfig({fiveHour:true,weekly:false}),{fiveHour:true,weekly:false});

  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'twincell-warmup-cfg-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const engine=new Engine(dir);
  const a={id:randomUUID(),name:'a@example.org',email:'a@example.org',enabled:true};
  const b={id:randomUUID(),name:'b@example.org',email:'b@example.org',enabled:true};
  engine.rows=[a,b];

  await engine.configureWarmup(b.id,{fiveHour:true,weekly:true});
  const saved=JSON.parse(await fs.readFile(path.join(dir,'state.json'),'utf8'));
  assert(Object.keys(saved.warmupCustom).every(k=>!k.includes('example.org')));

  const next=new Engine(dir);
  next.check=async()=>{};
  await next.start();
  t.after(()=>next.close());
  assert.deepEqual(next.warmup(next.rows[0]),WARMUP_DEFAULTS);
  assert.deepEqual(next.warmup(next.rows[1]),{fiveHour:true,weekly:true});

  // Reset per-account override
  await next.configureWarmup(next.rows[1].id,null);
  assert.deepEqual(next.warmup(next.rows[1]),WARMUP_DEFAULTS);

  // Set global warmup
  await next.configureWarmup(null,{fiveHour:true,weekly:false});
  assert.deepEqual(next.warmup(next.rows[0]),{fiveHour:true,weekly:false});
  assert.deepEqual(next.warmup(next.rows[1]),{fiveHour:true,weekly:false});
});

test('auto-warmup triggers one minimal request for idle 5h/7d windows, respects cooldown, and updates timer immediately',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'twincell-warmup-run-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let warmed=false;
  const calls=[];
  const engine=new Engine(dir,{
    warmupCooldownMs:600000,
    fetchImpl:async(url,init)=>{
      const u=String(url);
      calls.push({url:u,method:init?.method||'GET',body:init?.body});
      if(u.includes('/codex/models')){
        return new Response(JSON.stringify({models:[
          {slug:'gpt-6.3-astra',priority:1,visibility:'list',supported_reasoning_levels:[{effort:'low'}]},
          {slug:'gpt-6-luna',priority:5,visibility:'list',supported_reasoning_levels:[{effort:'low'}]},
        ]}),{status:200,headers:{'content-type':'application/json'}});
      }
      if(u.includes('/codex/responses')){
        warmed=true;
        return new Response('data: {"type":"response.completed"}\n\n',{
          status:200,
          headers:{
            'content-type':'text/event-stream',
            'x-codex-primary-used-percent':'0',
            'x-codex-primary-reset-after-seconds':'17999',
            'x-codex-secondary-used-percent':'0',
            'x-codex-secondary-reset-after-seconds':'604799',
          },
        });
      }
      const now=Date.now();
      return new Response(JSON.stringify({
        email:'warm@example.org',account_id:'ws-warm',plan_type:'plus',
        rate_limit:{
          allowed:true,limit_reached:false,
          primary_window:{used_percent:0,limit_window_seconds:18000,reset_at:Math.floor((now+(warmed?17950000:18000000))/1000)},
          secondary_window:{used_percent:0,limit_window_seconds:604800,reset_at:Math.floor((now+(warmed?604750000:604800000))/1000)},
        },
        rate_limit_reset_credits:{available_count:0},
      }),{status:200,headers:{'content-type':'application/json'}});
    },
  });
  t.after(()=>engine.close());

  const id=randomUUID();
  const row={id,name:'warm@example.org',email:'warm@example.org',enabled:true};
  engine.rows=[row];
  await engine.store.set(id,{accessToken:'at-w',refreshToken:'rt-w',accountId:'ws-warm',expiresAt:Date.now()+3600000});

  // With auto-warmup OFF, initial check sees idle windows and sends NO /responses request
  await engine.check(row);
  assert.equal(row.quota.fiveHour.idle,true);
  assert.equal(row.quota.weekly.idle,true);
  assert.equal(calls.filter(c=>c.url.includes('/codex/responses')).length,0);
  assert.equal(needsWarmup(row,{fiveHour:false,weekly:false}),false);
  assert.equal(needsWarmup(row,{fiveHour:true,weekly:false}),true);

  // Turning auto-warmup ON for 5h triggers one minimal request automatically
  await engine.configureWarmup(id,{fiveHour:true,weekly:false});
  const pending=engine.warmupInFlight.get(id);
  if(pending)await pending;
  const responseCalls=calls.filter(c=>c.url.includes('/codex/responses'));
  assert.equal(responseCalls.length,1);
  const sentBody=JSON.parse(responseCalls[0].body);
  assert.equal(sentBody.model,'gpt-6-luna');
  assert.equal(sentBody.reasoning.effort,'low');
  assert.equal(sentBody.store,false);
  assert.equal(sentBody.stream,true);
  assert.equal(row.quota.fiveHour.idle,false);
  assert.equal(row.quota.weekly.idle,false);

  // Subsequent check does not spam warmup again
  await engine.check(row);
  assert.equal(calls.filter(c=>c.url.includes('/codex/responses')).length,1);
});
