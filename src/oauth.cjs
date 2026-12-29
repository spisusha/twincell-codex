const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash,randomBytes,randomUUID,timingSafeEqual}=require('node:crypto');
const {createServer}=require('node:http');

const CLIENT_ID='app_EMoamEEZ73f0CkXaXp7hrann';
const AUTHORIZE_URL='https://auth.openai.com/oauth/authorize';
const TOKEN_URL='https://auth.openai.com/oauth/token';
const REDIRECT_URI='http://localhost:1455/auth/callback';
const SCOPE='openid profile email offline_access';

function decodeJwtPayload(token){
  if(typeof token!=='string')return null;
  const parts=token.split('.');
  if(parts.length!==3)return null;
  try{
    const base=parts[1].replace(/-/g,'+').replace(/_/g,'/');
    const padded=base.padEnd(base.length+((4-(base.length%4))%4),'=');
    return JSON.parse(Buffer.from(padded,'base64').toString('utf8'));
  }catch{return null;}
}

function extractIdentity(accessToken,idToken){
  const accessClaims=decodeJwtPayload(accessToken);
  const idClaims=decodeJwtPayload(idToken);
  const authClaim=accessClaims?.['https://api.openai.com/auth']??idClaims?.['https://api.openai.com/auth']??{};
  const profileClaim=accessClaims?.['https://api.openai.com/profile']??idClaims?.['https://api.openai.com/profile']??{};
  const email=String(idClaims?.email??profileClaim?.email??accessClaims?.email??'').trim();
  const accountId=String(authClaim?.chatgpt_account_id??'').trim();
  const exp=typeof accessClaims?.exp==='number'&&Number.isFinite(accessClaims.exp)?accessClaims.exp*1000:null;
  return {email,accountId,exp};
}

function isPermanentRefreshFailure(status,bodyText){
  if(status!==400&&status!==401)return false;
  return /invalid_grant|refresh_token_reused|invalid_token|revoked|account_deactivated|token_expired/i.test(bodyText||'');
}

async function refreshOAuthToken(refreshToken,fetchImpl=fetch){
  if(typeof refreshToken!=='string'||!refreshToken.trim())throw Error('Нет refresh-токена для обновления');
  const response=await fetchImpl(TOKEN_URL,{
    method:'POST',
    redirect:'error',
    signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({
      grant_type:'refresh_token',
      refresh_token:refreshToken.trim(),
      client_id:CLIENT_ID,
    }),
  });
  if(!response.ok){
    const text=await response.text().catch(()=>'');
    const err=Error('Не удалось обновить токен ('+response.status+')');
    err.status=response.status;
    err.permanent=isPermanentRefreshFailure(response.status,text);
    throw err;
  }
  const json=await response.json();
  if(typeof json?.access_token!=='string'||!json.access_token)throw Error('Некорректный ответ токена');
  const nextRefresh=typeof json.refresh_token==='string'&&json.refresh_token.trim()?json.refresh_token.trim():refreshToken.trim();
  const expiresIn=Number.isFinite(Number(json.expires_in))&&Number(json.expires_in)>0?Number(json.expires_in)*1000:3600000;
  const identity=extractIdentity(json.access_token,json.id_token);
  return {
    accessToken:json.access_token,
    refreshToken:nextRefresh,
    idToken:typeof json.id_token==='string'?json.id_token:undefined,
    expiresAt:identity.exp??Date.now()+expiresIn,
    email:identity.email||undefined,
    accountId:identity.accountId||undefined,
  };
}

async function exchangeAuthCode(code,verifier,fetchImpl=fetch){
  const response=await fetchImpl(TOKEN_URL,{
    method:'POST',
    redirect:'error',
    signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({
      grant_type:'authorization_code',
      client_id:CLIENT_ID,
      code,
      code_verifier:verifier,
      redirect_uri:REDIRECT_URI,
    }),
  });
  if(!response.ok)throw Error('Не удалось завершить вход ('+response.status+')');
  const json=await response.json();
  if(typeof json?.access_token!=='string'||typeof json?.refresh_token!=='string')throw Error('Провайдер не вернул токены');
  const expiresIn=Number.isFinite(Number(json.expires_in))&&Number(json.expires_in)>0?Number(json.expires_in)*1000:3600000;
  const identity=extractIdentity(json.access_token,json.id_token);
  return {
    accessToken:json.access_token,
    refreshToken:json.refresh_token.trim(),
    idToken:typeof json.id_token==='string'?json.id_token:undefined,
    expiresAt:identity.exp??Date.now()+expiresIn,
    email:identity.email||undefined,
    accountId:identity.accountId||undefined,
  };
}

function safeEqual(a,b){
  const x=Buffer.from(String(a||''),'utf8');
  const y=Buffer.from(String(b||''),'utf8');
  if(x.length!==y.length||x.length===0)return false;
  return timingSafeEqual(x,y);
}

async function startBrowserOAuth({onComplete,fetchImpl=fetch}={}){
  const verifier=randomBytes(64).toString('base64url');
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const state=randomBytes(16).toString('hex');
  const url=new URL(AUTHORIZE_URL);
  url.searchParams.set('response_type','code');
  url.searchParams.set('client_id',CLIENT_ID);
  url.searchParams.set('redirect_uri',REDIRECT_URI);
  url.searchParams.set('scope',SCOPE);
  url.searchParams.set('code_challenge',challenge);
  url.searchParams.set('code_challenge_method','S256');
  url.searchParams.set('state',state);
  url.searchParams.set('id_token_add_organizations','true');
  url.searchParams.set('codex_cli_simplified_flow','true');
  url.searchParams.set('originator','codex_cli_rs');
  url.searchParams.set('prompt','login');

  let settled=false;
  const htmlPage=(title,text)=>'<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>'+title+'</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#141a33;color:#fff;font:15px "Segoe UI",system-ui,sans-serif}.box{padding:28px 34px;border-radius:20px;background:#1e2647;border:1px solid #ffffff22;text-align:center;max-width:420px}h1{margin:0 0 10px;font-size:20px}p{margin:0;color:#cad4eb;line-height:1.5}</style></head><body><div class="box"><h1>'+title+'</h1><p>'+text+'</p></div></body></html>';

  const server=createServer(async(req,res)=>{
    const incoming=new URL(req.url||'/','http://localhost:1455');
    if(incoming.pathname!=='/auth/callback'){
      res.writeHead(404,{'content-type':'text/plain'});res.end('Not found');return;
    }
    if(settled){
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
      res.end(htmlPage('Вход уже обработан','Можешь закрыть эту вкладку.'));
      return;
    }
    const errParam=incoming.searchParams.get('error');
    const code=incoming.searchParams.get('code');
    const gotState=incoming.searchParams.get('state');
    if(errParam||!code||!safeEqual(gotState,state)){
      settled=true;
      res.writeHead(400,{'content-type':'text/html; charset=utf-8'});
      res.end(htmlPage('Вход не завершён','Попробуй снова из приложения «TwinCell Codex».'));
      close();
      if(onComplete)onComplete({ok:false,error:errParam||'Некорректный ответ авторизации'});
      return;
    }
    settled=true;
    try{
      const tokens=await exchangeAuthCode(code,verifier,fetchImpl);
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
      res.end(htmlPage('Аккаунт подключён','Можешь закрыть эту вкладку и вернуться в «TwinCell Codex».'));
      close();
      if(onComplete)onComplete({ok:true,tokens});
    }catch(error){
      res.writeHead(500,{'content-type':'text/html; charset=utf-8'});
      res.end(htmlPage('Ошибка входа','Не удалось получить токен. Попробуй снова.'));
      close();
      if(onComplete)onComplete({ok:false,error:error.message});
    }
  });
  const close=()=>new Promise(resolve=>{
    try{
      if(!server.listening){resolve();return;}
      server.close(()=>resolve());
      server.closeAllConnections?.();
    }catch{resolve();}
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(1455,'127.0.0.1',resolve);
  });
  return {url:url.href,cancel:()=>{settled=true;return close();}};
}

class CredentialStore {
  constructor(root,cryptoBridge=null){
    this.root=root;
    this.crypto=cryptoBridge;
    this.data=new Map();
    this.queue=Promise.resolve();
  }
  get file(){return path.join(this.root,'credentials.dat');}
  async load(){
    this.data.clear();
    let raw;
    try{raw=await fs.readFile(this.file);}catch(error){if(error.code==='ENOENT')return;throw error;}
    let text;
    try{
      const envelope=JSON.parse(raw.toString('utf8'));
      if(envelope&&envelope.v===1&&envelope.enc==='safeStorage'&&typeof envelope.data==='string'){
        if(!this.crypto?.isAvailable?.())throw Error('Хранилище шифрования недоступно');
        text=this.crypto.decrypt(Buffer.from(envelope.data,'base64'));
      }else if(envelope&&envelope.v===1&&envelope.enc==='plain'&&envelope.accounts&&typeof envelope.accounts==='object'){
        for(const [id,cred] of Object.entries(envelope.accounts))this.data.set(id,cred);
        return;
      }else{
        throw Error('Неверный формат хранилища');
      }
    }catch(error){throw Error('Не удалось прочитать сохранённые входы: '+error.message);}
    const parsed=JSON.parse(text);
    for(const [id,cred] of Object.entries(parsed.accounts??{}))this.data.set(id,cred);
  }
  get(id){return this.data.get(id)??null;}
  set(id,cred){
    const existing=this.data.get(id)??{};
    this.data.set(id,{...existing,...cred});
    return this.save();
  }
  delete(id){
    if(!this.data.delete(id))return Promise.resolve();
    return this.save();
  }
  all(){return [...this.data.entries()].map(([id,cred])=>({id,...cred}));}
  save(){
    const payload=JSON.stringify({accounts:Object.fromEntries(this.data)});
    let serialized;
    if(this.crypto?.isAvailable?.()){
      const encrypted=this.crypto.encrypt(payload).toString('base64');
      serialized=JSON.stringify({v:1,enc:'safeStorage',data:encrypted});
    }else{
      serialized=JSON.stringify({v:1,enc:'plain',accounts:Object.fromEntries(this.data)});
    }
    this.queue=this.queue.catch(()=>{}).then(async()=>{
      await fs.mkdir(this.root,{recursive:true,mode:0o700});
      const temp=this.file+'.'+randomUUID()+'.tmp';
      await fs.writeFile(temp,serialized,{mode:0o600});
      await fs.rename(temp,this.file);
    });
    return this.queue;
  }
}

module.exports={
  CLIENT_ID,AUTHORIZE_URL,TOKEN_URL,REDIRECT_URI,
  decodeJwtPayload,extractIdentity,refreshOAuthToken,exchangeAuthCode,startBrowserOAuth,CredentialStore,
};
