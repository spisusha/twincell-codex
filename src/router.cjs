const {createServer}=require('node:http');
const {timingSafeEqual}=require('node:crypto');
const zlib=require('node:zlib');
const {promisify}=require('node:util');
const {pickAccount,DEFAULTS,eligible,nearLimit,parseResponseQuotaHeaders}=require('./quota.cjs');
const {isNativeCodexBearer}=require('./codex-config.cjs');

const gunzip=promisify(zlib.gunzip);
const inflate=promisify(zlib.inflate);
const brotliDecompress=promisify(zlib.brotliDecompress);
const zstdDecompress=typeof zlib.zstdDecompress==='function'?promisify(zlib.zstdDecompress):null;

const MAX_BODY_BYTES=32*1024*1024;
const HOP_BY_HOP=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','host','cookie','x-api-key','x-openai-actor-authorization','content-length']);
const RESPONSES_PATHS=new Set(['/responses','/v1/responses','/codex/responses','/v1/codex/responses']);
const MODELS_PATHS=new Set(['/models','/v1/models']);
const IMAGE_PATHS=new Set(['/images/generations','/images/edits','/v1/images/generations','/v1/images/edits']);
const TRANSCRIBE_PATHS=new Set(['/transcribe','/v1/transcribe']);
const SEARCH_PATHS=new Set(['/alpha/search','/codex/alpha/search']);
const THREAD_GOAL_PATHS=new Set(['/thread/goal/get','/thread/goal/set','/codex/thread/goal/get','/codex/thread/goal/set']);

function equal(a,b){
  const x=Buffer.from(String(a||''),'utf8');
  const y=Buffer.from(String(b||''),'utf8');
  return x.length>0&&x.length===y.length&&timingSafeEqual(x,y);
}

function extractBearer(headers){
  const raw=String(headers.authorization||'');
  const match=raw.match(/^Bearer\s+(.+)$/i);
  return match?match[1].trim():'';
}

async function decodeBody(buf,encoding){
  const enc=String(encoding||'').trim().toLowerCase();
  if(!enc||enc==='identity')return buf;
  if(enc==='gzip')return gunzip(buf);
  if(enc==='deflate')return inflate(buf);
  if(enc==='br')return brotliDecompress(buf);
  if(enc==='zstd'&&zstdDecompress)return zstdDecompress(buf);
  return buf;
}

function resolveRoute(method,pathname,search){
  if(method==='POST'&&RESPONSES_PATHS.has(pathname)){
    return {kind:'responses',url:'https://chatgpt.com/backend-api/codex/responses'+search,stream:true,requireModel:true};
  }
  if(method==='GET'&&MODELS_PATHS.has(pathname)){
    return {kind:'models',url:'https://chatgpt.com/backend-api/codex/models'+search,stream:false,allowFallbackAnyEnabled:true};
  }
  if(method==='POST'&&IMAGE_PATHS.has(pathname)){
    return {kind:'passthrough',url:'https://chatgpt.com/backend-api/codex'+pathname.replace(/^\/v1/,'')+search,stream:false};
  }
  if(method==='POST'&&TRANSCRIBE_PATHS.has(pathname)){
    return {kind:'passthrough',url:'https://chatgpt.com/backend-api/transcribe'+search,stream:false};
  }
  if(method==='POST'&&SEARCH_PATHS.has(pathname)){
    return {kind:'passthrough',url:'https://chatgpt.com/backend-api/codex/alpha/search'+search,stream:false};
  }
  if((method==='GET'||method==='POST')&&THREAD_GOAL_PATHS.has(pathname)){
    const tail=pathname.startsWith('/codex/')?pathname:'/codex'+pathname;
    return {kind:'passthrough',url:'https://chatgpt.com/backend-api'+tail+search,stream:false};
  }
  return null;
}

function buildOutboundHeaders(incoming,auth,isResponses){
  const out={};
  for(const [k,v] of Object.entries(incoming||{})){
    const lower=k.toLowerCase();
    if(HOP_BY_HOP.has(lower)||v===undefined)continue;
    if(isResponses&&lower==='content-encoding')continue;
    out[lower]=Array.isArray(v)?v.join(', '):String(v);
  }
  out.authorization='Bearer '+auth.accessToken;
  out['chatgpt-account-id']=auth.accountId;
  if(!out.originator)out.originator='codex_cli_rs';
  if(isResponses){
    out['content-type']='application/json';
    const beta=String(out['openai-beta']||'').split(',').map(s=>s.trim()).filter(Boolean);
    if(!beta.includes('responses=experimental'))beta.push('responses=experimental');
    out['openai-beta']=beta.join(', ');
  }
  return out;
}

async function createRouter({
  key,
  port=0,
  nativeAuth=false,
  managedTokens=()=>[],
  accounts,
  limits=()=>DEFAULTS,
  preferredId=()=>null,
  refresh,
  onQuota,
  onAfterRequest,
  onAuthRejected,
  credentials,
  onActive,
  fetchImpl=fetch,
}){
  const isAuthorized=async(headers)=>{
    const bearer=extractBearer(headers);
    const apiKey=typeof headers['x-api-key']==='string'?headers['x-api-key'].trim():'';
    if(equal(bearer,key)||equal(apiKey,key))return true;
    if(!nativeAuth||!bearer)return false;
    for(const token of managedTokens()){
      if(token&&equal(bearer,token))return true;
    }
    return isNativeCodexBearer(bearer);
  };

  const server=createServer(async(req,res)=>{
    const json=(status,error,code)=>{
      if(!res.headersSent)res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
      res.end(JSON.stringify({error:{message:error,...(code?{code}:{})}}));
    };
    if(req.headers.origin)return json(403,'Browser origins are not accepted');
    if(!await isAuthorized(req.headers))return json(401,'Unauthorized');
    const parsedUrl=new URL(req.url||'/','http://127.0.0.1');
    if(req.method==='GET'&&RESPONSES_PATHS.has(parsedUrl.pathname)&&String(req.headers.upgrade||'').toLowerCase()==='websocket'){
      res.setHeader('connection','close');
      return json(426,'Use HTTP streaming for Responses API requests.','runtime_rotation_proxy_http_required');
    }
    const route=resolveRoute(req.method,parsedUrl.pathname,parsedUrl.search);
    if(!route)return json(404,'Unknown route');

    let bodyBuf=Buffer.alloc(0);
    if(req.method!=='GET'&&req.method!=='HEAD'){
      let total=0;
      const chunks=[];
      try{
        for await(const chunk of req){
          total+=chunk.length;
          if(total>MAX_BODY_BYTES)return json(413,'Request too large');
          chunks.push(chunk);
        }
        bodyBuf=Buffer.concat(chunks);
      }catch{return json(400,'Failed to read request body');}
    }

    let sendBody=bodyBuf.length?bodyBuf:undefined;
    if(route.requireModel){
      try{
        const decoded=await decodeBody(bodyBuf,req.headers['content-encoding']);
        const parsed=JSON.parse(decoded.toString('utf8'));
        if(!parsed||typeof parsed.model!=='string'||!parsed.model.trim())return json(400,'Model is required');
        sendBody=JSON.stringify({...parsed,store:false,stream:true});
      }catch{return json(400,'Invalid JSON request body');}
    }

    try{
      if(route.kind==='responses')await refresh();
      const excluded=new Set();
      const maxAttempts=Math.max(3,accounts().length+1);
      for(let attempt=0;attempt<maxAttempts;attempt++){
        let account=pickAccount(accounts(),limits,Date.now(),excluded,preferredId());
        if(!account&&route.allowFallbackAnyEnabled){
          account=accounts().find(a=>!excluded.has(a.id)&&a.enabled&&!a.loginRequired)??null;
        }
        if(!account)return json(429,'No account is available within its configured limits');
        excluded.add(account.id);

        let auth;
        try{auth=await credentials(account.id);}catch{account.cooldownUntil=Date.now()+30000;continue;}
        const lim=limits(account);
        if(!route.allowFallbackAnyEnabled&&(!accounts().includes(account)||!eligible(account,lim)))continue;

        account.inFlight=(account.inFlight||0)+1;
        const controller=new AbortController();
        let stalled=setTimeout(()=>controller.abort(),90000);
        const onClose=()=>controller.abort();
        res.once('close',onClose);
        let shouldRecheck=route.kind==='responses'&&nearLimit(account,lim);
        let triedRefresh=false;
        try{
          while(true){
            const headers=buildOutboundHeaders(req.headers,auth,route.kind==='responses');
            const upstream=await fetchImpl(route.url,{
              method:req.method,
              redirect:'error',
              signal:controller.signal,
              headers,
              ...(sendBody!==undefined?{body:sendBody}:{}),
            });
            const headerQuota=parseResponseQuotaHeaders(upstream.headers,account.quota);
            if(headerQuota){
              account.quota=headerQuota;
              account.checkedAt=Date.now();
              if(onQuota)onQuota(account,headerQuota);
              if(nearLimit(account,lim))shouldRecheck=true;
            }
            if(upstream.status===401&&!triedRefresh&&onAuthRejected){
              triedRefresh=true;
              await upstream.body?.cancel().catch(()=>{});
              const renewed=await onAuthRejected(account.id).catch(()=>null);
              if(renewed?.accessToken){auth=renewed;continue;}
            }
            if([401,403,429].includes(upstream.status)){
              account.cooldownUntil=Date.now()+60000;
              shouldRecheck=true;
              await upstream.body?.cancel().catch(()=>{});
              break;
            }
            const outHeaders={'content-type':upstream.headers.get('content-type')??(route.stream?'text/event-stream':'application/json'),'cache-control':'no-store'};
            const etag=upstream.headers.get('etag');
            if(etag)outHeaders.etag=etag;
            res.writeHead(upstream.status,outHeaders);
            if(upstream.ok&&route.kind==='responses')onActive(account.id);
            if(upstream.body){
              for await(const chunk of upstream.body){
                clearTimeout(stalled);
                stalled=setTimeout(()=>controller.abort(),90000);
                if(res.destroyed)break;
                if(!res.write(Buffer.from(chunk)))await new Promise(resolve=>res.once('drain',resolve));
              }
            }
            res.end();
            return;
          }
        }finally{
          res.off('close',onClose);
          clearTimeout(stalled);
          account.inFlight=Math.max(0,(account.inFlight||1)-1);
          if(shouldRecheck&&onAfterRequest)onAfterRequest(account);
        }
      }
      json(503,'All selected accounts rejected the request');
    }catch{
      if(res.headersSent)res.destroy();
      else json(503,'Request could not be completed');
    }
  });

  // Handle native Codex Desktop WebSocket upgrade on /responses by returning HTTP 426
  // so Codex Desktop immediately falls back to HTTP/SSE streaming cleanly.
  server.on('upgrade',async(req,socket)=>{
    const reply=(status,title,body)=>{
      const payload=JSON.stringify(body);
      try{
        socket.write(
          'HTTP/1.1 '+status+' '+title+'\r\n'+
          'Content-Type: application/json; charset=utf-8\r\n'+
          'Content-Length: '+Buffer.byteLength(payload)+'\r\n'+
          'Connection: close\r\n\r\n'+payload
        );
      }catch{}
      socket.destroy();
    };
    if(req.headers.origin)return reply(403,'Forbidden',{error:{message:'Browser origins are not accepted'}});
    if(!await isAuthorized(req.headers))return reply(401,'Unauthorized',{error:{message:'Unauthorized'}});
    return reply(426,'Upgrade Required',{error:{message:'Use HTTP streaming for Responses API requests.',code:'runtime_rotation_proxy_http_required'}});
  });

  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  const boundPort=server.address().port;
  return {port:boundPort,url:'http://127.0.0.1:'+boundPort,close:()=>new Promise(resolve=>server.close(resolve))};
}

module.exports={createRouter,resolveRoute};
