const WARMUP_DEFAULTS=Object.freeze({fiveHour:false,weekly:false});
const WARMUP_COOLDOWN_MS=10*60*1000;
const MODEL_CACHE_TTL_MS=6*60*60*1000;
const CODEX_MODELS_URL='https://chatgpt.com/backend-api/codex/models?client_version=0.172.0';
const CODEX_RESPONSES_URL='https://chatgpt.com/backend-api/codex/responses';
const FALLBACK_WARMUP_MODEL={slug:'gpt-6-luna',effort:'low'};

function warmupConfig(input){
  if(!input||typeof input!=='object')throw Error('Некорректные настройки автозапуска');
  if(typeof input.fiveHour!=='boolean'||typeof input.weekly!=='boolean'){
    throw Error('Укажи логические значения для автозапуска обоих периодов');
  }
  return {fiveHour:input.fiveHour,weekly:input.weekly};
}

function lowestEffort(model){
  const levels=Array.isArray(model?.supported_reasoning_levels)
    ?model.supported_reasoning_levels.map(x=>typeof x==='string'?x:x?.effort).filter(Boolean)
    :[];
  for(const candidate of ['none','minimal','low','medium']){
    if(levels.includes(candidate))return candidate;
  }
  return levels[0]||model?.default_reasoning_level||'low';
}

function pickWarmupModel(models){
  if(!Array.isArray(models)||models.length===0)return {...FALLBACK_WARMUP_MODEL};
  const valid=models.filter(m=>m&&typeof m.slug==='string'&&m.slug.trim());
  if(!valid.length)return {...FALLBACK_WARMUP_MODEL};
  const listed=valid.filter(m=>m.visibility==='list');
  const pool=listed.length?listed:valid;

  const isLight=m=>{
    const text=(m.slug+' '+(m.display_name||'')+' '+(m.description||'')).toLowerCase();
    return /\b(mini|nano|spark|luna|lite|micro|haiku)\b/.test(text)||/affordable|simpler|easier/.test(text);
  };
  const sorted=[...pool].sort((a,b)=>(a.priority??999)-(b.priority??999));
  const preferred=sorted.find(m=>/\b(mini|nano|spark|luna)\b/i.test(m.slug))
    ||sorted.find(isLight)
    ||sorted[sorted.length-1];
  return {slug:preferred.slug.trim(),effort:lowestEffort(preferred)};
}

function needsWarmup(row,cfg=WARMUP_DEFAULTS){
  if(!row||!row.enabled||row.loginRequired||row.resetting||row.error)return false;
  if(row.ordinaryUsageAllowed===false||!row.quota)return false;
  const wantFive=Boolean(cfg?.fiveHour)&&!row.quota.weeklyOnly&&row.quota.fiveHour?.idle===true;
  const wantWeekly=Boolean(cfg?.weekly)&&row.quota.weekly?.idle===true;
  return wantFive||wantWeekly;
}

function hasIdleWindow(row){
  if(!row?.quota)return false;
  const fiveIdle=!row.quota.weeklyOnly&&row.quota.fiveHour?.idle===true;
  const weekIdle=row.quota.weekly?.idle===true;
  return fiveIdle||weekIdle;
}

async function resolveWarmupModel({accessToken,accountId},{fetchImpl=fetch,cache=null,now=Date.now}={}){
  const ts=now();
  if(cache&&cache.slug&&ts-cache.at<MODEL_CACHE_TTL_MS){
    return {slug:cache.slug,effort:cache.effort||'low'};
  }
  try{
    const res=await fetchImpl(CODEX_MODELS_URL,{
      method:'GET',
      redirect:'error',
      signal:AbortSignal.timeout(10000),
      headers:{
        authorization:'Bearer '+accessToken,
        'chatgpt-account-id':accountId,
        accept:'application/json',
        originator:'codex_cli_rs',
        'user-agent':'codex_cli_rs/0.172.0',
      },
    });
    if(res.ok){
      const data=await res.json().catch(()=>null);
      const picked=pickWarmupModel(data?.models);
      if(cache){cache.slug=picked.slug;cache.effort=picked.effort;cache.at=ts;}
      return picked;
    }
  }catch{}
  return {...FALLBACK_WARMUP_MODEL};
}

async function sendWarmupRequest({accessToken,accountId},{fetchImpl=fetch,modelCache=null,now=Date.now}={}){
  if(!accessToken||!accountId)throw Error('Нет токена доступа');
  const model=await resolveWarmupModel({accessToken,accountId},{fetchImpl,cache:modelCache,now});
  const body=JSON.stringify({
    model:model.slug,
    instructions:'Reply with a single dot.',
    input:[{type:'message',role:'user',content:[{type:'input_text',text:'.'}]}],
    reasoning:{effort:model.effort},
    store:false,
    stream:true,
  });
  const response=await fetchImpl(CODEX_RESPONSES_URL,{
    method:'POST',
    redirect:'error',
    signal:AbortSignal.timeout(25000),
    headers:{
      authorization:'Bearer '+accessToken,
      'chatgpt-account-id':accountId,
      originator:'codex_cli_rs',
      'user-agent':'codex_cli_rs/0.172.0',
      'content-type':'application/json',
      'openai-beta':'responses=experimental',
      accept:'text/event-stream',
    },
    body,
  });
  if(response.status===401||response.status===403){
    await response.body?.cancel().catch(()=>{});
    const err=Error('Сеанс отклонён ('+response.status+')');
    err.status=response.status;
    err.authError=true;
    throw err;
  }
  if(!response.ok){
    await response.body?.cancel().catch(()=>{});
    const err=Error('Не удалось запустить таймер ('+response.status+')');
    err.status=response.status;
    throw err;
  }
  if(response.body){
    try{
      for await(const _chunk of response.body){}
    }catch{}
  }
  return {ok:true,headers:response.headers,model:model.slug,effort:model.effort};
}

module.exports={
  WARMUP_DEFAULTS,
  WARMUP_COOLDOWN_MS,
  CODEX_MODELS_URL,
  CODEX_RESPONSES_URL,
  warmupConfig,
  pickWarmupModel,
  needsWarmup,
  hasIdleWindow,
  resolveWarmupModel,
  sendWarmupRequest,
};
