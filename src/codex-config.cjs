const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createHash,randomUUID,timingSafeEqual}=require('node:crypto');
const {decodeJwtPayload}=require('./oauth.cjs');

const CODEX_DIR=path.join(os.homedir(),'.codex');
const AUTH_PATH=path.join(CODEX_DIR,'auth.json');
const CONFIG_PATH=path.join(CODEX_DIR,'config.toml');
const DEFAULT_ROUTER_PORT=64912;

let cachedAuth={at:0,token:null};

function hashEqual(a,b){
  if(!a||!b)return false;
  const ha=createHash('sha256').update(String(a)).digest();
  const hb=createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha,hb);
}

async function readLocalCodexToken(authPath=AUTH_PATH,now=Date.now()){
  if(authPath===AUTH_PATH&&now-cachedAuth.at<2000)return cachedAuth.token;
  let token=null;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const raw=await fs.readFile(authPath,'utf8');
      if(raw.length>1024*1024)break;
      const parsed=JSON.parse(raw);
      const t=parsed?.tokens?.access_token;
      if(typeof t==='string'&&t.length>0){
        const claims=decodeJwtPayload(t);
        if(!claims?.exp||claims.exp*1000>now)token=t;
      }
      break;
    }catch(error){
      if(attempt<2&&['EBUSY','EPERM','EACCES'].includes(error?.code))await new Promise(r=>setTimeout(r,40));
      else break;
    }
  }
  if(authPath===AUTH_PATH)cachedAuth={at:now,token};
  return token;
}

async function isNativeCodexBearer(bearer,authPath=AUTH_PATH,now=Date.now()){
  if(typeof bearer!=='string'||!bearer)return false;
  const localToken=await readLocalCodexToken(authPath,now);
  return localToken?hashEqual(bearer,localToken):false;
}

function updateConfigTomlText(text,port=DEFAULT_ROUTER_PORT){
  const url='http://127.0.0.1:'+port;
  const block=[
    '# twincell-codex native provider begin',
    'model_provider = "openai"',
    'openai_base_url = "'+url+'"',
    '# twincell-codex native provider end',
  ].join('\n');
  const norm=String(text||'').replace(/\r\n/g,'\n');
  const markerRe=/^# (?:codex-multi-auth|codex-limits|twincell-codex) native provider begin[\s\S]*?^# (?:codex-multi-auth|codex-limits|twincell-codex) native provider end\n?/m;
  if(markerRe.test(norm)){
    return norm.replace(markerRe,block+'\n');
  }
  const firstSection=norm.search(/^\[/m);
  const head=firstSection>=0?norm.slice(0,firstSection):norm;
  const tail=firstSection>=0?norm.slice(firstSection):'';
  const cleanedHead=head
    .split('\n')
    .filter(line=>!/^\s*(?:model_provider|openai_base_url|experimental_realtime_ws_base_url)\s*=/.test(line))
    .join('\n')
    .replace(/^\n+/,'');
  return block+'\n'+(cleanedHead?cleanedHead+(cleanedHead.endsWith('\n')?'':'\n'):'')+tail;
}

async function bindCodexConfig(port=DEFAULT_ROUTER_PORT,configPath=CONFIG_PATH){
  let existing='';
  try{existing=await fs.readFile(configPath,'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}
  const next=updateConfigTomlText(existing,port);
  if(next===existing.replace(/\r\n/g,'\n'))return false;
  await fs.mkdir(path.dirname(configPath),{recursive:true});
  const tmp=configPath+'.'+randomUUID()+'.tmp';
  await fs.writeFile(tmp,next,'utf8');
  await fs.rename(tmp,configPath);
  return true;
}

// Safely bootstrap/refresh ~/.codex/auth.json so Codex CLI, Codex Desktop, and any Codex harness
// work immediately after logging into TwinCell Codex (without ever exposing real refresh tokens).
async function ensureCodexAuthFile(cred,authPath=AUTH_PATH,now=Date.now()){
  if(!cred?.accessToken||!cred?.accountId)return false;
  let existing=null;
  try{
    const raw=await fs.readFile(authPath,'utf8');
    if(raw.length<=1024*1024)existing=JSON.parse(raw);
  }catch(error){
    if(error.code!=='ENOENT')return false;
  }
  if(existing?.tokens?.access_token){
    const claims=decodeJwtPayload(existing.tokens.access_token);
    const validFor=claims?.exp?claims.exp*1000-now:Infinity;
    const isManaged=existing.tokens.refresh_token==='';
    if(!isManaged&&validFor>2*3600*1000)return false;
    if(isManaged&&existing.tokens.access_token===cred.accessToken&&validFor>2*3600*1000)return false;
  }
  const payload=JSON.stringify({
    auth_mode:'chatgpt',
    OPENAI_API_KEY:null,
    tokens:{
      id_token:cred.idToken||'',
      access_token:cred.accessToken,
      refresh_token:'',
      account_id:cred.accountId,
    },
    last_refresh:new Date(now).toISOString(),
  },null,2);
  await fs.mkdir(path.dirname(authPath),{recursive:true,mode:0o700});
  const tmp=authPath+'.'+randomUUID()+'.tmp';
  await fs.writeFile(tmp,payload,{encoding:'utf8',mode:0o600});
  await fs.rename(tmp,authPath);
  if(authPath===AUTH_PATH)cachedAuth={at:0,token:null};
  return true;
}

module.exports={CODEX_DIR,AUTH_PATH,CONFIG_PATH,DEFAULT_ROUTER_PORT,hashEqual,isNativeCodexBearer,updateConfigTomlText,bindCodexConfig,ensureCodexAuthFile};
