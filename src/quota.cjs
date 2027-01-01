const {createHash}=require('node:crypto');
const DEFAULTS=Object.freeze({fiveHour:97,weekly:97});
const NEAR_MARGIN=4;
const FIVE_HOUR_WINDOW_MS=5*60*60*1000;
const WEEKLY_WINDOW_MS=7*24*60*60*1000;
function thresholds(input) {
  const valid=n=>Number.isInteger(n)&&n>=1&&n<=100;
  if (!valid(input?.fiveHour)||!valid(input?.weekly)) throw Error('Укажи целые проценты от 1 до 100 для обоих периодов');
  return {fiveHour:input.fiveHour,weekly:input.weekly};
}
function thresholdKey(row){
  // Keep the setting when a unique displayed email is later connected locally.
  if(!row.email) return row.id;
  return 'mail-'+createHash('sha256').update(row.email.trim().toLowerCase()).digest('hex');
}
function windowView(window,now=Date.now(),defaultWindowMs=0){
  const usedRaw=window?.usedPercent;
  const used=Number.isFinite(usedRaw)&&usedRaw>=0&&usedRaw<=100?usedRaw:null;
  const reset=typeof window?.resetsAt==='number'?window.resetsAt*1000:window?.resetAtMs;
  const resetAt=Number.isFinite(reset)?reset:null;
  const rawMins=window?.windowDurationMins??window?.windowMinutes;
  const windowMs=Number.isFinite(rawMins)&&rawMins>0?rawMins*60000:defaultWindowMs;
  const toleranceMs=windowMs>0?Math.min(60000,Math.max(15000,Math.round(windowMs*0.001))):0;
  const idle=used===0&&(resetAt===null||(windowMs>0&&resetAt-now>=windowMs-toleranceMs));
  return {used,resetAt,expired:!idle&&Number.isFinite(resetAt)&&resetAt<=now,idle};
}
function planName(type,label=''){
  const raw=String(type||label||'').trim();
  const code=raw.toLowerCase().replace(/[\s_$-]/g,'');
  const tiers={prolite:100,pro100:100,pro200:200,promax:500,pro500:500};
  const explicit=/^pro\s*\$?\s*(100|200|500)\b/i.exec(label);
  if(explicit&&code.startsWith('pro'))return 'Pro $'+explicit[1];
  if(Object.hasOwn(tiers,code))return 'Pro $'+tiers[code];
  // The detailed Codex enum distinguishes Pro from ProLite and ProMax.
  if(type==='pro')return 'Pro $200';
  return String(label||raw.replaceAll('_',' ').replace(/^./,s=>s.toUpperCase())).slice(0,60);
}
function windows(q,plan,now){
  const first=q?.primary,second=q?.secondary;
  const mins=w=>w?.windowDurationMins??w?.windowMinutes;
  const pro=/^Pro( |$)/.test(plan);
  const weeklyFirst=mins(first)===10080||(pro&&first&&!second&&mins(first)==null);
  const week=weeklyFirst?first:second;
  const short=weeklyFirst?second:first;
  const weeklyOnly=pro&&!short&&!!week&&(mins(week)==null||mins(week)===10080);
  return {fiveHour:weeklyOnly?null:windowView(short,now,FIVE_HOUR_WINDOW_MS),weekly:windowView(week,now,WEEKLY_WINDOW_MS),weeklyOnly};
}
function periods(q){return q?.weeklyOnly?['weekly']:['fiveHour','weekly'];}
function thresholdFor(limits,key){return typeof limits==='number'?limits:limits[key];}
function nearLimit(account,limits=DEFAULTS,margin=NEAR_MARGIN){
  if(!account?.quota)return false;
  return periods(account.quota).some(key=>{
    const w=account.quota[key];
    return Number.isFinite(w?.used)&&w.used>=thresholdFor(limits,key)-margin;
  });
}
function ineligibleReason(account,limits=DEFAULTS,now=Date.now(),options={}){
  const ui=Boolean(options&&typeof options==='object'&&options.ui);
  const maxAge=typeof options==='number'?options:Number.isFinite(options?.maxAge)?options.maxAge:120000;
  if(!account)return 'Аккаунт не найден';
  if(!account.enabled)return 'Аккаунт на паузе';
  if(account.loginRequired)return 'Нужен вход в аккаунт';
  if(account.resetting)return 'Идёт применение сброса';
  if(account.error)return 'Не удалось проверить лимиты';
  if(account.cooldownUntil>now)return 'Временная пауза после ограничения сервиса';
  if(account.ordinaryUsageAllowed===false)return 'Исчерпан лимит OpenAI';
  if(!account.quota)return 'Нет свежих данных о лимитах';
  if(!ui&&(!Number.isFinite(account.checkedAt)||now-account.checkedAt>maxAge))return 'Нет свежих данных о лимитах';
  for(const key of periods(account.quota)){
    const w=account.quota[key];
    const limit=thresholdFor(limits,key);
    if(!Number.isFinite(w?.used))return 'Лимит ещё не определён';
    if(w.used>=limit)return 'Достигнут порог '+(key==='fiveHour'?'5 ч':'7 д')+' ('+Math.round(w.used)+'% из '+limit+'%)';
    if(!ui&&(w.expired||(Number.isFinite(w.resetAt)&&w.resetAt<=now)))return 'Окно сброса обновляется';
  }
  if((account.inFlight||0)>0&&nearLimit(account,limits))return 'У порога уже выполняется запрос';
  return null;
}
function eligible(account,limits=DEFAULTS,now=Date.now()){
  return ineligibleReason(account,limits,now)===null;
}
function pickAccount(accounts,limits=DEFAULTS,now=Date.now(),excluded=new Set(),preferredId=null){
  const limitFor=a=>typeof limits==='function'?limits(a):limits;
  if(preferredId&&!excluded.has(preferredId)){
    const preferred=accounts.find(a=>a.id===preferredId);
    if(preferred&&eligible(preferred,limitFor(preferred),now))return preferred;
  }
  return accounts.find(a=>!excluded.has(a.id)&&eligible(a,limitFor(a),now))??null;
}
function parseResponseQuotaHeaders(headers,currentQuota,now=Date.now()){
  if(!headers||typeof headers.get!=='function')return null;
  const readNum=name=>{const v=headers.get(name);if(v==null||v==='')return null;const n=Number(v);return Number.isFinite(n)?n:null;};
  const pUsed=readNum('x-codex-primary-used-percent');
  const sUsed=readNum('x-codex-secondary-used-percent');
  if(pUsed===null&&sUsed===null)return null;
  const resetFrom=(atKey,afterKey,fallback)=>{
    const at=readNum(atKey);
    if(at!==null)return at>1e12?at:at*1000;
    const after=readNum(afterKey);
    if(after!==null)return now+Math.max(0,after)*1000;
    return fallback??null;
  };
  const pMins=readNum('x-codex-primary-window-minutes');
  const weeklyFirst=pMins===10080||Boolean(currentQuota?.weeklyOnly);
  const next={
    fiveHour:currentQuota?.fiveHour?{...currentQuota.fiveHour}:null,
    weekly:currentQuota?.weekly?{...currentQuota.weekly}:null,
    weeklyOnly:Boolean(currentQuota?.weeklyOnly),
  };
  if(pUsed!==null&&pUsed>=0&&pUsed<=100){
    const slot=weeklyFirst?'weekly':'fiveHour';
    const resetAt=resetFrom('x-codex-primary-reset-at','x-codex-primary-reset-after-seconds',next[slot]?.resetAt);
    next[slot]={used:pUsed,resetAt,expired:Number.isFinite(resetAt)&&resetAt<=now,idle:false};
  }
  if(sUsed!==null&&sUsed>=0&&sUsed<=100&&!weeklyFirst){
    const resetAt=resetFrom('x-codex-secondary-reset-at','x-codex-secondary-reset-after-seconds',next.weekly?.resetAt);
    next.weekly={used:sUsed,resetAt,expired:Number.isFinite(resetAt)&&resetAt<=now,idle:false};
  }
  return next;
}
function refreshDelay(row,limits,active,now=Date.now()){
  if(row.error)return Math.min(900000,60000*2**Math.min(4,(row.failures||1)-1));
  if(!row.quota)return 0;
  let near=false,blocked=false;
  for(const key of periods(row.quota)){
    const w=row.quota[key];
    if(!w||w.used===null||w.expired)return 60000;
    if(w.resetAt&&w.resetAt<=now)return 0;
    if(w.used>=limits[key])blocked=true;
    else if(limits[key]-w.used<=2)near=true;
  }
  return !blocked&&active&&near?30000:active?60000:300000;
}
function count(n){return Number.isSafeInteger(n)&&n>=0?n:null;}
function normalizeQuota(reply,now=Date.now()){
  const q=reply.rateLimits;
  if(!q||typeof q!=='object')throw Error('Провайдер не вернул квоты');
  const plan=planName(q.planType);
  return {checkedAt:now,plan,quota:windows(q,plan,now),resets:count(reply.rateLimitResetCredits?.availableCount)};
}
function selectWidgetAccounts(accounts,prefs={},preferredId=null){
  const list=[...accounts];
  let idx=list.findIndex(a=>a.active&&!a.blockedReason);
  if(idx<0&&preferredId)idx=list.findIndex(a=>a.id===preferredId&&!a.blockedReason);
  if(idx<0)idx=list.findIndex(a=>!a.blockedReason);
  if(idx>0){const [first]=list.splice(idx,1);list.unshift(first);}
  const filter=prefs.widgetFilter||'all';
  let filtered=list;
  if(filter==='available')filtered=list.filter(a=>!a.blockedReason);
  else if(filter==='blocked')filtered=list.filter(a=>Boolean(a.blockedReason));
  else if(filter==='manual'){
    const chosen=new Set(Array.isArray(prefs.widgetSelectedIds)?prefs.widgetSelectedIds:[]);
    filtered=list.filter(a=>chosen.has(a.id));
  }
  const limit=Number.isInteger(prefs.widgetCount)?Math.min(10,Math.max(1,prefs.widgetCount)):3;
  return filtered.slice(0,limit);
}
module.exports={windowView,eligible,ineligibleReason,nearLimit,pickAccount,parseResponseQuotaHeaders,normalizeQuota,thresholds,thresholdKey,DEFAULTS,NEAR_MARGIN,FIVE_HOUR_WINDOW_MS,WEEKLY_WINDOW_MS,refreshDelay,planName,selectWidgetAccounts};
