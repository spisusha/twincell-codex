const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {Engine}=require('../src/engine.cjs');
const {CodexRpc,codexCommand}=require('../src/rpc.cjs');
const {parseWhamUsage}=require('../src/usage.cjs');
const {CredentialStore,refreshOAuthToken}=require('../src/oauth.cjs');
const {updateConfigTomlText,ensureCodexAuthFile}=require('../src/codex-config.cjs');
const {createRouter}=require('../src/router.cjs');
const zlib=require('node:zlib');
const net=require('node:net');
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'limits-ui-'));
 const e=new Engine(root);
 t.after(async()=>{await e.close();await fs.rm(root,{recursive:true,force:true})});
 return e;
}
test('stored metadata contains no credentials and remove deletes encrypted credentials cleanly',async t=>{
 const e=await fixture(t),id=randomUUID();
 e.rows=[{id,name:'test@example.com',email:'test@example.com',enabled:true}];
 await e.store.set(id,{accessToken:'test-session',refreshToken:'test-refresh',accountId:'test-workspace',expiresAt:Date.now()+3600000});
 await e.save();
 const data=await fs.readFile(path.join(e.root,'state.json'),'utf8');
 assert(!data.includes('test-session')&&!data.includes('test-refresh')&&!data.includes('test-workspace'));
 assert.equal((await e.credentials(id)).accountId,'test-workspace');
 await e.remove(id);
 assert.equal(e.rows.length,0);
 assert.equal(e.store.get(id),null);
});
test('partial rate update does not clear unrelated periods, credits or fake a full refresh',async t=>{
 const e=await fixture(t);
 const id=randomUUID(),row={id,plan:'Plus',quota:{fiveHour:{used:1},weekly:{used:30}},checkedAt:1,resets:3};
 e.rows=[row];
 await e.event(id,'account/rateLimits/updated',{rateLimits:{primary:{usedPercent:6,resetsAt:Math.floor(Date.now()/1000)+3600}}});
 assert.equal(row.quota.fiveHour.used,6);
 assert.equal(row.quota.weekly.used,30);
 assert.equal(row.resets,3);
 assert.equal(row.checkedAt,1);
});
test('external renewal refuses a different workspace',async()=>{
 const rpc=new CodexRpc('unused',()=>{},async()=>({accessToken:'test-only',chatgptAccountId:'a'}));
 const messages=[];rpc.send=m=>messages.push(m);
 await rpc.request({id:1,method:'account/chatgptAuthTokens/refresh',params:{previousAccountId:'b'}});
 assert(messages[0].error);
 assert(!JSON.stringify(messages[0]).includes('test-only'));
});
test('browser login only accepts official HTTPS hosts, cleans up rejected or cancelled login',async t=>{
 const e=await fixture(t);
 let url='https://auth.openai.com.invalid/path';
 e.worker=async()=>({call:async()=>({authUrl:url,loginId:'fixture'})});
 await assert.rejects(e.beginLogin('chatgpt'));
 assert.equal(e.rows.length,0);
 url='https://auth.openai.com/path';
 await e.beginLogin();
 assert(e.pendingLogin);
 // Ghost placeholder row must stay hidden in UI snapshot while login is pending
 assert.equal(e.snapshot().accounts.length,0);
 assert(!JSON.stringify(e.snapshot()).includes('/path'));
 // Starting a fresh login while previous one was abandoned cancels old one cleanly without blocking
 const firstId=e.pendingLogin.id;
 await e.beginLogin();
 assert(e.pendingLogin&&e.pendingLogin.id!==firstId);
 assert.equal(e.rows.length,1);
 // Calling remove() on a pending login id cancels it cleanly instead of throwing
 await e.remove(e.pendingLogin.id);
 assert.equal(e.rows.length,0);
 assert.equal(e.pendingLogin,null);
 // Standard cancelLogin still works
 await e.beginLogin();
 await e.cancelLogin();
 assert.equal(e.rows.length,0);
 assert.equal(e.pendingLogin,null);
});
test('disabled accounts retain state on restart without polling or spawning workers',async t=>{
 const e=await fixture(t);
 e.rows=[{id:randomUUID(),enabled:false,name:'test@example.com',email:'test@example.com'}];
 await e.save();await e.start();
 assert.equal(e.snapshot().accounts[0].enabled,false);
 assert.equal(e.workers.size,0);
});
test('codexCommand prefers native codex binary on Windows to avoid visible console windows',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-cmd-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const pkg=path.join(dir,'npm','node_modules','@openai','codex');
 const js=path.join(pkg,'bin','codex.js');
 const nested=path.join(pkg,'node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe');
 await fs.mkdir(path.dirname(js),{recursive:true});
 await fs.writeFile(js,'');
 const fallback=codexCommand({platform:'win32',arch:'x64',appData:dir,execPath:'C:/electron.exe',baseDir:dir});
 assert.equal(fallback.exe,'C:/electron.exe');
 assert.deepEqual(fallback.args,[js]);
 await fs.mkdir(path.dirname(nested),{recursive:true});
 await fs.writeFile(nested,'');
 const native=codexCommand({platform:'win32',arch:'x64',appData:dir,execPath:'C:/electron.exe',baseDir:dir});
 assert.equal(native.exe,nested);
 assert.deepEqual(native.args,[]);
 assert.equal(native.env.CODEX_MANAGED_BY_NPM,'1');
 const hoistedDir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-hoist-'));
 t.after(()=>fs.rm(hoistedDir,{recursive:true,force:true}));
 const hoisted=path.join(hoistedDir,'npm','node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe');
 await fs.mkdir(path.dirname(hoisted),{recursive:true});
 await fs.writeFile(hoisted,'');
 const hoistedCmd=codexCommand({platform:'win32',arch:'x64',appData:hoistedDir,execPath:'C:/electron.exe',baseDir:hoistedDir});
 assert.equal(hoistedCmd.exe,hoisted);
 assert.deepEqual(hoistedCmd.args,[]);
});
test('parseWhamUsage extracts plan, windows, resets and allowed state without codex.exe',()=>{
 const now=Date.now();
 const parsed=parseWhamUsage({
  email:'user@example.org',
  account_id:'acc-1',
  plan_type:'plus',
  rate_limit:{
   allowed:false,limit_reached:true,
   primary_window:{used_percent:100,limit_window_seconds:18000,reset_at:Math.floor((now+3600000)/1000)},
   secondary_window:{used_percent:16,limit_window_seconds:604800,reset_at:Math.floor((now+86400000)/1000)},
  },
  rate_limit_reset_credits:{available_count:2},
 },now);
 assert.equal(parsed.plan,'Plus');
 assert.equal(parsed.email,'user@example.org');
 assert.equal(parsed.ordinaryUsageAllowed,false);
 assert.equal(parsed.quota.fiveHour.used,100);
 assert.equal(parsed.quota.weekly.used,16);
 assert.equal(parsed.resets,2);
});
test('CredentialStore encrypts with safeStorage bridge and reloads cleanly',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-cred-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const bridge={
  isAvailable:()=>true,
  encrypt:txt=>Buffer.from('ENC:'+txt,'utf8'),
  decrypt:buf=>{const s=buf.toString('utf8');assert(s.startsWith('ENC:'));return s.slice(4);},
 };
 const store=new CredentialStore(dir,bridge);
 await store.set('id1',{accessToken:'at-secret',refreshToken:'rt-secret',accountId:'acc1',expiresAt:9999999999999});
 const diskRaw=await fs.readFile(path.join(dir,'credentials.dat'),'utf8');
 assert(!diskRaw.includes('at-secret'));
 assert(!diskRaw.includes('rt-secret'));
 const store2=new CredentialStore(dir,bridge);
 await store2.load();
 assert.equal(store2.get('id1').refreshToken,'rt-secret');
 assert.equal(store2.get('id1').accountId,'acc1');
});
test('updateConfigTomlText replaces legacy headers with twincell-codex while preserving all user config',()=>{
 const sample='# codex-multi-auth native provider begin\nmodel_provider = "openai"\nopenai_base_url = "http://127.0.0.1:64912"\nexperimental_realtime_ws_base_url = "http://127.0.0.1:64912"\n# codex-multi-auth native provider end\nmodel = "gpt-6.3-astra"\n\n[mcp_servers.context7]\ncommand = "npx"\n';
 const updated=updateConfigTomlText(sample,64912);
 assert(updated.includes('# twincell-codex native provider begin'));
 assert(updated.includes('openai_base_url = "http://127.0.0.1:64912"'));
 assert(!updated.includes('codex-multi-auth'));
 assert(updated.includes('model = "gpt-6.3-astra"'));
 assert(updated.includes('[mcp_servers.context7]'));
 const updated2=updateConfigTomlText('# codex-limits native provider begin\nmodel_provider = "openai"\nopenai_base_url = "http://127.0.0.1:64912"\n# codex-limits native provider end\nmodel = "x"\n',64912);
 assert(updated2.includes('# twincell-codex native provider begin'));
 assert(!updated2.includes('codex-limits'));
});
test('ensureCodexAuthFile bootstraps clean ~/.codex/auth.json safely without overwriting user refresh tokens',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'twincell-auth-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const authPath=path.join(dir,'auth.json');
 const makeJwt=expSec=>'h.'+Buffer.from(JSON.stringify({exp:expSec})).toString('base64url')+'.s';
 const now=Date.now();
 const freshTok=makeJwt(Math.floor((now+86400000)/1000));
 // 1. Clean machine (no auth.json) -> writes managed auth.json with empty refresh_token
 const wrote1=await ensureCodexAuthFile({accessToken:freshTok,idToken:'id-1',accountId:'acc-1'},authPath,now);
 assert.equal(wrote1,true);
 const parsed1=JSON.parse(await fs.readFile(authPath,'utf8'));
 assert.equal(parsed1.auth_mode,'chatgpt');
 assert.equal(parsed1.tokens.access_token,freshTok);
 assert.equal(parsed1.tokens.refresh_token,'');
 assert.equal(parsed1.tokens.account_id,'acc-1');
 // 2. Managed auth.json updates when active token rotates
 const nextTok=makeJwt(Math.floor((now+172800000)/1000));
 const wrote2=await ensureCodexAuthFile({accessToken:nextTok,idToken:'id-2',accountId:'acc-2'},authPath,now);
 assert.equal(wrote2,true);
 assert.equal(JSON.parse(await fs.readFile(authPath,'utf8')).tokens.access_token,nextTok);
 // 3. User-owned valid auth.json (non-empty refresh_token) is NEVER overwritten
 const userTok=makeJwt(Math.floor((now+86400000)/1000));
 await fs.writeFile(authPath,JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:userTok,refresh_token:'user-rt',account_id:'user-acc'}}),'utf8');
 const wrote3=await ensureCodexAuthFile({accessToken:nextTok,idToken:'id-2',accountId:'acc-2'},authPath,now);
 assert.equal(wrote3,false);
 assert.equal(JSON.parse(await fs.readFile(authPath,'utf8')).tokens.refresh_token,'user-rt');
});
test('router supports /models, gzipped /responses, 401 refresh retry, and WebSocket 426 fallback',async t=>{
 const now=Date.now();
 const row={id:'a',enabled:true,checkedAt:now,quota:{fiveHour:{used:20,resetAt:now+3600000},weekly:{used:10,resetAt:now+86400000}}};
 let token='old-tok';
 const seen=[];
 const router=await createRouter({
  key:'k1',
  accounts:()=>[row],
  refresh:async()=>{},
  credentials:async()=>({accessToken:token,accountId:'acc-a'}),
  onAuthRejected:async()=>{token='fresh-tok';return {accessToken:token,accountId:'acc-a'};},
  onActive:()=>{},
  fetchImpl:async(url,init)=>{
   seen.push({url,auth:init.headers.authorization,method:init.method});
   if(url.includes('/models'))return new Response(JSON.stringify({models:['m1']}),{status:200,headers:{'content-type':'application/json'}});
   if(init.headers.authorization==='Bearer old-tok')return new Response('{}',{status:401});
   return new Response('data: ok\n\n',{status:200,headers:{'content-type':'text/event-stream'}});
  },
 });
 t.after(()=>router.close());
 const modelsRes=await fetch(router.url+'/models?client_version=0.172.0',{headers:{authorization:'Bearer k1'}});
 assert.equal(modelsRes.status,200);
 assert.deepEqual(await modelsRes.json(),{models:['m1']});
 assert(seen[0].url.endsWith('/codex/models?client_version=0.172.0'));
 // Gzipped POST /responses triggers 401 -> single refresh -> succeeds with fresh-tok!
 const gz=zlib.gzipSync(Buffer.from(JSON.stringify({model:'gpt-6.3-astra',input:'hi'})));
 const resp=await fetch(router.url+'/responses',{method:'POST',headers:{authorization:'Bearer k1','content-type':'application/json','content-encoding':'gzip'},body:gz});
 assert.equal(resp.status,200);
 assert((await resp.text()).includes('data: ok'));
 assert.equal(seen[1].auth,'Bearer old-tok');
 assert.equal(seen[2].auth,'Bearer fresh-tok');
 // Raw WebSocket upgrade returns HTTP 426 so Codex Desktop falls back cleanly to HTTP/SSE
 const wsKey=Buffer.from('test-ws-nonce-16').toString('base64');
 const rawReply=await new Promise((resolve,reject)=>{
  const sock=net.connect(router.port,'127.0.0.1',()=>{
   sock.write('GET /responses HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer k1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: '+wsKey+'\r\nSec-WebSocket-Version: 13\r\n\r\n');
  });
  let out='';
  sock.on('data',d=>{out+=d.toString('utf8');});
  sock.on('end',()=>resolve(out));
  sock.on('error',reject);
 });
 assert(rawReply.startsWith('HTTP/1.1 426'));
 assert(rawReply.includes('runtime_rotation_proxy_http_required'));
});
test('direct wham/usage polling works with zero codex.exe workers for any number of accounts',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-many-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const engine=new Engine(dir,{
  fetchImpl:async(url)=>{
   assert(String(url).includes('/wham/usage'));
   return new Response(JSON.stringify({
    email:'user@example.org',account_id:'ws-1',plan_type:'plus',
    rate_limit:{allowed:true,limit_reached:false,primary_window:{used_percent:22,limit_window_seconds:18000,reset_at:Math.floor((Date.now()+3600000)/1000)},secondary_window:{used_percent:5,limit_window_seconds:604800,reset_at:Math.floor((Date.now()+86400000)/1000)}},
    rate_limit_reset_credits:{available_count:0},
   }),{status:200,headers:{'content-type':'application/json'}});
  },
 });
 t.after(()=>engine.close());
 const id=randomUUID();
 engine.rows=[{id,name:'user@example.org',email:'user@example.org',enabled:true}];
 await engine.store.set(id,{accessToken:'at-1',refreshToken:'rt-1',accountId:'ws-1',expiresAt:Date.now()+3600000});
 await engine.refresh();
 assert.equal(engine.rows[0].quota.fiveHour.used,22);
 assert.equal(engine.workers.size,0);
});
test('readQuota retries a single transient network glitch silently without marking account errored',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'limits-retry-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 let calls=0;
 const engine=new Engine(dir,{
  retryDelayMs:0,
  fetchImpl:async()=>{
   calls++;
   if(calls===1)return new Response('bad gateway',{status:502});
   return new Response(JSON.stringify({
    email:'retry@example.org',account_id:'ws-r',plan_type:'plus',
    rate_limit:{allowed:true,limit_reached:false,primary_window:{used_percent:0,limit_window_seconds:18000,reset_at:Math.floor((Date.now()+18000000)/1000)},secondary_window:{used_percent:16,limit_window_seconds:604800,reset_at:Math.floor((Date.now()+86400000)/1000)}},
    rate_limit_reset_credits:{available_count:0},
   }),{status:200,headers:{'content-type':'application/json'}});
  },
 });
 t.after(()=>engine.close());
 const id=randomUUID();
 engine.rows=[{id,name:'retry@example.org',email:'retry@example.org',enabled:true}];
 await engine.store.set(id,{accessToken:'at-r',refreshToken:'rt-r',accountId:'ws-r',expiresAt:Date.now()+3600000});
 await engine.refresh();
 assert.equal(calls,2);
 assert.equal(engine.rows[0].error,null);
 assert.equal(engine.rows[0].quota.fiveHour.used,0);
});
