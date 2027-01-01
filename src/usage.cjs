const {planName,windowView,FIVE_HOUR_WINDOW_MS,WEEKLY_WINDOW_MS}=require('./quota.cjs');

const WHAM_USAGE_URL='https://chatgpt.com/backend-api/wham/usage';

function toWindow(raw,now){
  if(!raw||typeof raw!=='object')return null;
  const used=raw.used_percent;
  const resetAt=typeof raw.reset_at==='number'&&Number.isFinite(raw.reset_at)
    ?raw.reset_at*1000
    :typeof raw.reset_after_seconds==='number'&&Number.isFinite(raw.reset_after_seconds)
      ?now+Math.max(0,raw.reset_after_seconds)*1000
      :null;
  const windowMinutes=typeof raw.limit_window_seconds==='number'&&Number.isFinite(raw.limit_window_seconds)
    ?Math.round(raw.limit_window_seconds/60)
    :null;
  return {
    usedPercent:Number.isFinite(used)?used:null,
    resetAtMs:resetAt,
    windowMinutes,
  };
}

function parseWhamUsage(data,now=Date.now()){
  if(!data||typeof data!=='object'||!data.rate_limit||typeof data.rate_limit!=='object'){
    throw Error('Провайдер не вернул данные о лимитах');
  }
  const plan=planName(data.plan_type);
  const first=toWindow(data.rate_limit.primary_window,now);
  const second=toWindow(data.rate_limit.secondary_window,now);
  const pro=/^Pro( |$)/.test(plan);
  const weeklyFirst=first?.windowMinutes===10080||(pro&&first&&!second&&first.windowMinutes==null);
  const week=weeklyFirst?first:second;
  const short=weeklyFirst?second:first;
  const weeklyOnly=pro&&!short&&!!week&&(week.windowMinutes==null||week.windowMinutes===10080);
  const resetsRaw=data.rate_limit_reset_credits?.available_count;
  const resets=Number.isSafeInteger(resetsRaw)&&resetsRaw>=0?resetsRaw:null;
  const ordinaryUsageAllowed=data.rate_limit.allowed!==false&&data.rate_limit.limit_reached!==true;
  return {
    checkedAt:now,
    email:typeof data.email==='string'&&data.email.trim()?data.email.trim():undefined,
    accountId:typeof data.account_id==='string'&&data.account_id.trim()?data.account_id.trim():undefined,
    plan,
    ordinaryUsageAllowed,
    quota:{
      fiveHour:weeklyOnly?null:windowView(short,now,FIVE_HOUR_WINDOW_MS),
      weekly:windowView(week,now,WEEKLY_WINDOW_MS),
      weeklyOnly,
    },
    resets,
  };
}

async function fetchWhamUsage({accessToken,accountId},{fetchImpl=fetch,now=Date.now}={}){
  if(!accessToken||!accountId)throw Error('Нет токена доступа');
  const response=await fetchImpl(WHAM_USAGE_URL,{
    method:'GET',
    redirect:'error',
    signal:AbortSignal.timeout(10000),
    headers:{
      authorization:'Bearer '+accessToken,
      'chatgpt-account-id':accountId,
      accept:'application/json',
      'user-agent':'codex_cli_rs/0.172.0',
    },
  });
  if(response.status===401||response.status===403){
    const err=Error('Сеанс отклонён ('+response.status+')');
    err.status=response.status;
    err.authError=true;
    throw err;
  }
  if(!response.ok){
    const err=Error('Не удалось получить лимиты ('+response.status+')');
    err.status=response.status;
    throw err;
  }
  const data=await response.json();
  return parseWhamUsage(data,now());
}

module.exports={WHAM_USAGE_URL,parseWhamUsage,fetchWhamUsage};
