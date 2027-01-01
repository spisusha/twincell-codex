let busy=false,last,editing,noticeTimer,sequence=0;
const $=id=>document.getElementById(id);
const floating=window.limits.isWidget;
let prefs={theme:'glass',wall:0,widget:false,widgetCount:3,widgetFilter:'all',widgetSelectedIds:[],autostart:true};
document.body.classList.toggle('floating',floating);
$('pill').hidden=!floating;

const shapes={
 refresh:'M21 5v6h-6M3 19v-6h6M20 10a8.3 8.3 0 0 0-14-4l-2 2M4 14a8.3 8.3 0 0 0 14 4l2-2',
 plus:'M12 5v14M5 12h14',rules:'M4 7h3m4 0h9M4 17h9m4 0h3M7 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
 more:'M5 12h.2M12 12h.2M19 12h.2',clock:'M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0M12 7v5l3 2',
 expand:'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7',
 reset:'M4 5v6h6M4 10a8 8 0 1 1 1 7',
 looks:'M12 3a9 9 0 0 0 0 18h1a2.5 2.5 0 0 0 2-4c-1-2 0-3 2-3h1a4 4 0 0 0 4-4c0-4-5-7-10-7ZM7 11h.5M11 7h.5M16 8h.5',
 widget:'M3 5h8v8H3ZM15 5h6v5h-6ZM3 17h8v2H3ZM15 14h6v5h-6Z',
 minus:'M5 12h14',close:'M6 6l12 12M6 18 18 6',
 bolt:'M13 2 4 14h7l-1 8 9-12h-7l1-8Z'
};
function icon(k){
 const ns='http://www.w3.org/2000/svg';
 const svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 svg.setAttribute('class','symbol');
 svg.setAttribute('viewBox','0 0 24 24');
 svg.setAttribute('aria-hidden','true');
 path.setAttribute('stroke-width',k==='more'?'3.6':'1.75');
 path.setAttribute('d',shapes[k]||'');
 svg.append(path);
 return svg;
}
document.querySelectorAll('[data-symbol]').forEach(el=>el.prepend(icon(el.dataset.symbol)));

function setLook(d){
  const before=prefs.theme;
  prefs={...prefs,...d};
  document.body.dataset.mode=prefs.theme;
  document.body.style.setProperty('--wall',[0,-64,40,120][prefs.wall]+'deg');
  $('widget').setAttribute('aria-pressed',String(prefs.widget));
  $('float').textContent=prefs.widget?'Скрыть виджет':'Показать виджет';
  if($('widgetCount'))$('widgetCount').value=String(prefs.widgetCount||3);
  if($('autostartBtn')){
    $('autostartBtn').textContent=prefs.autostart?'Автозапуск в фоне: Вкл':'Автозапуск в фоне: Выкл';
    $('autostartBtn').setAttribute('aria-pressed',String(!!prefs.autostart));
  }
  document.querySelectorAll('[data-wfilter]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.wfilter===prefs.widgetFilter)));
  $('key').textContent=prefs.shortcut?'Показать или скрыть виджет - '+(prefs.mac?'⌘ ⇧ L':'Ctrl + Shift + L'):'Виджет можно вернуть через меню значка приложения.';
  $('effect').textContent=prefs.theme==='solid'?'Эффекты преломления и размытия выключены.':'Стекло преломляет обои по краям окна.';
  for(const id of ['glass','solid'])$(id).setAttribute('aria-pressed',String(prefs.theme===id));
  $('wall').disabled=prefs.theme==='solid';
  renderManualPicks();
  if(before!==prefs.theme)window.dispatchEvent(new Event('material'));
}

window.limits.onDisplay(d=>{setLook(d);load(true);});
window.limits.onState(s=>{draw(s);});
window.limits.onOpenAppearance(()=>{
  if(floating)return;
  renderManualPicks();
  if(!$('appearance').open)$('appearance').showModal();
});

function syncDisplay(d){
 if(!d)return;
 if(JSON.stringify(d)!==JSON.stringify(prefs))setLook(d);
}

$('widgetSettings').onclick=()=>window.limits.showAppearance();
$('open').onclick=()=>window.limits.show();
$('dismiss').onclick=()=>window.limits.widget(false);
$('hide').onclick=()=>window.limits.hide();
$('minimize').onclick=()=>window.limits.minimize();
$('widget').onclick=$('float').onclick=()=>window.limits.widget(!prefs.widget);
$('looks').onclick=()=>{renderManualPicks();$('appearance').showModal();};
$('done').onclick=()=>$('appearance').close();
$('wall').onclick=()=>window.limits.style(prefs.theme,(prefs.wall+1)%4);
for(const id of ['solid','glass'])$(id).onclick=()=>window.limits.style(id,prefs.wall);

async function applyWidgetCount(raw){
  const n=Math.min(10,Math.max(1,Math.round(Number(raw)||1)));
  $('widgetCount').value=String(n);
  if(n===prefs.widgetCount)return;
  prefs.widgetCount=n;
  const result=await window.limits.widgetCount(n);
  if(!result.ok){notice(result.error);await load(true);return;}
  prefs.widgetCount=result.value;
  await load(true);
}
$('widgetCountDown').onclick=()=>applyWidgetCount(($('widgetCount').valueAsNumber||prefs.widgetCount||1)-1);
$('widgetCountUp').onclick=()=>applyWidgetCount(($('widgetCount').valueAsNumber||prefs.widgetCount||1)+1);
$('widgetCount').onchange=()=>applyWidgetCount($('widgetCount').valueAsNumber);

async function applyWidgetFilter(filter,selectedIds){
  const result=await window.limits.widgetFilter(filter,selectedIds);
  if(!result.ok){notice(result.error);return;}
  prefs.widgetFilter=result.value.filter;
  prefs.widgetSelectedIds=result.value.selectedIds;
  document.querySelectorAll('[data-wfilter]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.wfilter===prefs.widgetFilter)));
  renderManualPicks();
  await load(true);
}
document.querySelectorAll('[data-wfilter]').forEach(b=>b.onclick=()=>applyWidgetFilter(b.dataset.wfilter));

function renderManualPicks(){
  const box=$('manualPicks');
  if(!box)return;
  const show=prefs.widgetFilter==='manual';
  box.hidden=!show;
  if(!show||!last)return;
  const selected=new Set(prefs.widgetSelectedIds||[]);
  box.replaceChildren();
  if(!last.accounts.length){
    const empty=document.createElement('div');
    empty.className='wempty';
    empty.textContent='Сначала добавь аккаунты';
    box.append(empty);
    return;
  }
  for(const row of last.accounts){
    const item=document.createElement('label');
    item.className='manual-pick';
    const cb=document.createElement('input');
    cb.type='checkbox';
    cb.checked=selected.has(row.id);
    cb.onchange=()=>{
      const next=new Set(prefs.widgetSelectedIds||[]);
      if(cb.checked)next.add(row.id);else next.delete(row.id);
      applyWidgetFilter('manual',[...next]);
    };
    const name=document.createElement('span');
    name.textContent=row.email||row.name;
    const pct=document.createElement('small');
    const h5=row.quota?.fiveHour?.used;
    const d7=row.quota?.weekly?.used;
    pct.textContent=h5!=null?Math.round(h5)+'% / '+Math.round(d7??0)+'%':'—';
    item.append(cb,name,pct);
    box.append(item);
  }
}

$('resetWidget').onclick=async()=>{
  $('appearance').close();
  await operation(()=>window.limits.resetWidgetPos());
  notice('Виджет возвращён в видимую область экрана');
};
$('autostartBtn').onclick=async()=>{
  const next=!prefs.autostart;
  const saved=await operation(()=>window.limits.autostart(next));
  if(saved!==undefined)notice(saved?'Автозапуск в фоне включён':'Автозапуск отключён');
};

document.querySelectorAll('[data-change]').forEach(b=>b.onclick=()=>{
 const el=b.closest('.stepper').querySelector('input');
 if(el.disabled)return;
 const number=Number.isFinite(el.valueAsNumber)?el.valueAsNumber:97;
 el.value=Math.min(100,Math.max(1,Math.round(number)+Number(b.dataset.change)));
});
document.querySelectorAll('.stepper-value').forEach(box=>box.onclick=e=>{
 const el=box.querySelector('input');
 if(e.target!==el&&!el.disabled)el.focus();
});

function notice(message){
  clearTimeout(noticeTimer);
  const el=$('settings').open?$('settingsError'):$('notice');
  el.textContent=message;
  el.hidden=false;
  noticeTimer=setTimeout(()=>{el.hidden=true;},6500);
}
async function operation(task){
  if(busy)return;
  busy=true;
  try{
    const result=await task();
    if(!result.ok)throw Error(result.error);
    return result.value;
  }catch(error){notice(error.message);}
  finally{busy=false;}
}

function resetTime(timestamp,compact=false){
  if(!timestamp)return compact?'—':'Время сброса неизвестно';
  const seconds=Math.ceil((timestamp-Date.now())/1000);
  if(seconds<=0)return compact?'обновл.':'Ждём свежих данных';
  const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds/60)%60,secs=seconds%60;
  if(compact){
    return hours>=24?Math.floor(hours/24)+' д '+hours%24+' ч':
      hours?hours+' ч '+minutes+' мин':minutes+' мин '+secs+' с';
  }
  return hours>=24?Math.floor(hours/24)+' д '+hours%24+' ч '+minutes+' мин':
    (hours?hours+' ч ':'')+minutes+' мин '+secs+' с';
}

function chipResetTime(timestamp){
  if(!timestamp)return '';
  const seconds=Math.ceil((timestamp-Date.now())/1000);
  if(seconds<=0)return 'сброс…';
  const days=Math.floor(seconds/86400);
  const hours=Math.floor(seconds/3600)%24;
  const minutes=Math.floor(seconds/60)%60;
  const secs=seconds%60;
  if(days>0)return days+'д '+hours+'ч';
  if(hours>0)return hours+'ч '+minutes+'м';
  if(minutes>0)return minutes+'м '+secs+'с';
  return secs+'с';
}

function tick(){
  for(const el of document.querySelectorAll('.checked')){
    const checked=Number(el.dataset.checked);
    const age=Math.max(0,Math.floor((Date.now()-checked)/1000));
    el.textContent=!checked?'Ещё не проверено':age<1?'Проверено сейчас':'Проверено '+
      (age<60?age+' с':age<3600?Math.floor(age/60)+' мин':Math.floor(age/3600)+' ч')+' назад';
  }
  for(const el of document.querySelectorAll('.reset'))el.textContent=el.dataset.idle==='1'?'Не запущен':resetTime(Number(el.dataset.at),false);
  for(const el of document.querySelectorAll('.hero-time'))el.textContent=el.dataset.idle==='1'?'Не запущен':resetTime(Number(el.dataset.at),true);
  for(const el of document.querySelectorAll('.wchip-time'))el.textContent=el.dataset.idle==='1'?'ждёт':chipResetTime(Number(el.dataset.at));
}

function quota(label,w,threshold){
  const el=document.createElement('div');
  el.className='quota'+(w?.used>=threshold?' red':w?.used>=Math.min(70,threshold-2)?' yellow':'');
  const top=document.createElement('div');
  top.className='top';
  const period=document.createElement('span');
  period.className='period';
  period.textContent=label;
  const percent=document.createElement('span');
  percent.className='percent';
  percent.textContent=w?.used==null?'—':Number(w.used.toFixed(1)).toLocaleString('ru');
  if(w?.used!=null){
    const unit=document.createElement('small');
    unit.textContent='%';
    percent.append(unit);
  }
  top.append(period,percent);
  const track=document.createElement('div');
  track.className='track';
  const fill=document.createElement('div');
  fill.className='fill';
  fill.style.width=(w?.used??0)+'%';
  track.append(fill);
  const reset=document.createElement('div');
  reset.className='reset'+(w?.idle?' is-idle':'');
  reset.dataset.at=w?.resetAt||'';
  reset.dataset.idle=w?.idle?'1':'';
  if(w?.idle)reset.title='Окно сброса ещё не запущено — стартует после первого запроса';
  else if(w?.resetAt)reset.title=new Date(w.resetAt).toLocaleString('ru');
  el.append(top,track,reset);
  return el;
}

function heroMeter(label,w,threshold){
  const el=document.createElement('div');
  el.className='hero-meter'+(w?.used>=threshold?' red':w?.used>=Math.min(70,threshold-2)?' yellow':'');
  const top=document.createElement('div');
  top.className='hero-meter-top';
  const period=document.createElement('span');
  period.textContent=label;
  const val=document.createElement('strong');
  val.textContent=w?.used==null?'—':Number(w.used.toFixed(1)).toLocaleString('ru');
  if(w?.used!=null){const unit=document.createElement('small');unit.textContent='%';val.append(unit);}
  top.append(period,val);
  const track=document.createElement('div');
  track.className='track';
  const fill=document.createElement('div');
  fill.className='fill';
  fill.style.width=(w?.used??0)+'%';
  track.append(fill);
  const time=document.createElement('div');
  time.className='hero-time'+(w?.idle?' is-idle':'');
  time.dataset.at=w?.resetAt||'';
  time.dataset.idle=w?.idle?'1':'';
  if(w?.idle)time.title='Окно сброса ещё не запущено — стартует после первого запроса';
  else if(w?.resetAt)time.title='Сброс: '+new Date(w.resetAt).toLocaleString('ru');
  el.append(top,track,time);
  return el;
}

function shortBlockLabel(row){
  if(!row.enabled)return 'Пауза';
  if(row.loginRequired)return 'Нужен вход';
  if(row.error)return 'Ошибка связи';
  const h5=row.quota?.fiveHour?.used,d7=row.quota?.weekly?.used;
  if(h5>=100||d7>=100)return 'Лимит 100%';
  if(h5>=row.limits.fiveHour)return 'Порог '+row.limits.fiveHour+'%';
  if(d7>=row.limits.weekly)return 'Порог '+row.limits.weekly+'%';
  return 'Недоступен';
}

async function selectAccount(row){
  const result=await operation(()=>window.limits.select(row.id));
  if(result){
    sequence++;
    draw(result,true);
    const short=(row.email||row.name).split('@')[0];
    notice('Выбран аккаунт '+short);
  }
}

function primaryAccountId(rows,preferredId){
  const activeRow=rows.find(a=>a.active&&!a.blockedReason);
  if(activeRow)return activeRow.id;
  if(preferredId){
    const prefRow=rows.find(a=>a.id===preferredId&&!a.blockedReason);
    if(prefRow)return prefRow.id;
  }
  return rows.find(a=>!a.blockedReason)?.id??null;
}

function renderWidgetHero(row,single,heroActiveId){
  const box=document.createElement('div');
  const activeNow=row.id===heroActiveId&&!row.blockedReason;
  const blocked=Boolean(row.blockedReason);
  box.className=single?'hero-single':'hero-card'+(blocked?' is-blocked':'');
  if(!single){
    const head=document.createElement('div');
    head.className='hero-head';
    const nameBox=document.createElement('div');
    nameBox.className='hero-name';
    const dot=document.createElement('i');
    dot.className='wdot'+(activeNow?' on':blocked?' red':'');
    const nm=document.createElement('span');
    const full=row.email||row.name;
    nm.textContent=full.split('@')[0];
    nm.title=full;
    nameBox.append(dot,nm);
    const tag=document.createElement('span');
    tag.className='hero-tag'+(blocked?' blocked':'');
    tag.textContent=activeNow?'Активен':blocked?shortBlockLabel(row):'Готов';
    head.append(nameBox,tag);
    box.append(head);
  }
  const meters=document.createElement('div');
  meters.className='hero-meters';
  if(!row.quota?.weeklyOnly)meters.append(heroMeter('5 часов',row.quota?.fiveHour,row.limits.fiveHour));
  meters.append(heroMeter('7 дней',row.quota?.weekly,row.limits.weekly));
  box.append(meters);
  return box;
}

function chipBar(label,w,threshold){
  const wrap=document.createElement('div');
  wrap.className='wchip-bar';
  const used=w?.used;
  const nums=document.createElement('div');
  nums.className='wchip-nums';
  const lbl=document.createElement('span');
  lbl.textContent=label;
  const time=document.createElement('span');
  time.className='wchip-time'+(w?.idle?' is-idle':'');
  time.dataset.at=w?.resetAt||'';
  time.dataset.idle=w?.idle?'1':'';
  if(w?.idle)time.title='Окно сброса ещё не запущено';
  else if(w?.resetAt)time.title='Сброс: '+new Date(w.resetAt).toLocaleString('ru');
  const val=document.createElement('strong');
  val.textContent=used!=null?Math.round(used)+'%':'—';
  nums.append(lbl,time,val);
  const track=document.createElement('div');
  track.className='track'+(used!=null&&used>=threshold?' red':used!=null&&used>=Math.min(70,threshold-2)?' yellow':'');
  const fill=document.createElement('div');
  fill.className='fill';
  fill.style.width=(used!=null?Math.min(100,used):0)+'%';
  track.append(fill);
  wrap.append(nums,track);
  return wrap;
}

function renderWidgetChip(row){
  const btn=document.createElement('button');
  btn.type='button';
  const blocked=Boolean(row.blockedReason);
  btn.className='wchip'+(blocked?' is-blocked':'');
  btn.title=blocked?row.blockedReason:'Нажми, чтобы переключиться на '+(row.email||row.name);
  btn.onclick=()=>selectAccount(row);

  const top=document.createElement('div');
  top.className='wchip-top';
  const name=document.createElement('span');
  name.textContent=(row.email||row.name).split('@')[0];
  const dot=document.createElement('i');
  dot.className='wdot'+(blocked?' red':'');
  top.append(name,dot);

  const bars=document.createElement('div');
  bars.className='wchip-bars';
  if(!row.quota?.weeklyOnly)bars.append(chipBar('5ч',row.quota?.fiveHour,row.limits.fiveHour));
  bars.append(chipBar('7д',row.quota?.weekly,row.limits.weekly));

  btn.append(top,bars);
  return btn;
}

function selectWidgetAccountsLocal(rows,preferredId){
  const list=[...rows];
  const heroId=primaryAccountId(list,preferredId);
  const idx=heroId?list.findIndex(a=>a.id===heroId):-1;
  if(idx>0){const [first]=list.splice(idx,1);list.unshift(first);}
  const filter=prefs.widgetFilter||'all';
  let filtered=list;
  if(filter==='available')filtered=list.filter(a=>!a.blockedReason);
  else if(filter==='blocked')filtered=list.filter(a=>Boolean(a.blockedReason));
  else if(filter==='manual'){
    const chosen=new Set(Array.isArray(prefs.widgetSelectedIds)?prefs.widgetSelectedIds:[]);
    filtered=list.filter(a=>chosen.has(a.id));
  }
  const limit=Math.min(10,Math.max(1,prefs.widgetCount||3));
  return filtered.slice(0,limit);
}

function describe(limits){
  return limits.fiveHour===limits.weekly?limits.weekly+'%':'5 ч: '+limits.fiveHour+'%, 7 д: '+limits.weekly+'%';
}
function describeWarmup(w,weeklyOnly=false){
  if(!w)return '';
  const five=!weeklyOnly&&Boolean(w.fiveHour);
  const week=Boolean(w.weekly);
  if(five&&week)return 'Автостарт 5ч+7д';
  if(five)return 'Автостарт 5ч';
  if(week)return 'Автостарт 7д';
  return '';
}

function card(row,heroActiveId){
  const el=$('card').content.firstElementChild.cloneNode(true);
  const find=s=>el.querySelector(s);
  const name=row.email||row.name;
  find('h3').textContent=name;
  find('h3').title=name;
  find('.avatar').textContent=name.charAt(0).toUpperCase();
  const warmTag=describeWarmup(row.warmup,row.quota?.weeklyOnly);
  find('.plan').textContent=[row.plan||'Тариф неизвестен',row.enabled?'':'Пауза',
    row.custom?'Пороги '+describe(row.limits):'',warmTag].filter(Boolean).join(', ');
  const activeNow=row.id===heroActiveId&&!row.blockedReason;
  const badge=find('.active');
  badge.hidden=!activeNow;
  badge.textContent=row.selected?'Выбран':'Активен';
  badge.title=row.selected?'Выбран вручную':'Текущий рабочий аккаунт';
  const selectBtn=find('.select-btn');
  if(!activeNow){
    selectBtn.hidden=false;
    const blocked=Boolean(row.blockedReason);
    selectBtn.classList.toggle('blocked',blocked);
    selectBtn.textContent=blocked?shortBlockLabel(row):'Выбрать';
    selectBtn.title=row.loginRequired?'Открыть вход для повторной авторизации':blocked?row.blockedReason:'Переключиться на этот аккаунт';
    selectBtn.onclick=()=>row.loginRequired?addAccount():selectAccount(row);
  }else{
    selectBtn.hidden=true;
  }
  find('.dots').onclick=()=>settings(row);
  const quotas=find('.quotas');
  if(!row.quota?.weeklyOnly)quotas.append(quota('5 часов',row.quota?.fiveHour,row.limits.fiveHour));
  quotas.append(quota('7 дней',row.quota?.weekly,row.limits.weekly));
  const checked=find('.checked');
  checked.dataset.checked=row.checkedAt||'';
  checked.title=row.checkedAt?'Последняя проверка лимитов: '+new Date(row.checkedAt).toLocaleString('ru'):'';
  find('.credits').textContent='Сбросов: '+(row.resets??'—');
  const hasIdle=(!row.quota?.weeklyOnly&&row.quota?.fiveHour?.idle===true)||row.quota?.weekly?.idle===true;
  const warmBtn=find('.warmup-btn');
  warmBtn.prepend(icon('bolt'));
  const canWarm=hasIdle&&row.enabled&&!row.loginRequired&&!row.error;
  warmBtn.hidden=!canWarm&&!row.warming;
  warmBtn.disabled=Boolean(row.warming)||!canWarm;
  if(row.warming)warmBtn.lastChild.textContent='Запуск…';
  warmBtn.title='Отправить один минимальный запрос, чтобы таймер сброса запустился сейчас';
  warmBtn.onclick=async()=>{
    warmBtn.disabled=true;
    const res=await operation(()=>window.limits.warmupNow(row.id));
    if(res){
      if(res.snapshot){sequence++;draw(res.snapshot,true);}
      else await load(true);
      notice('Таймер запущен ('+res.model+')');
    }else{
      await load(true);
    }
  };
  const button=find('.redeem');button.prepend(icon('reset'));
  button.disabled=!(row.resets>0)||!row.enabled||!!row.loginRequired||!!row.error;
  button.title=row.resets>0?'После подтверждения спишется один сброс':row.resets===0?'Нет доступных сбросов':'Данных о сбросах пока нет';
  button.onclick=async()=>{
    const message=await operation(()=>window.limits.reset(row.id));
    if(message)notice(message);
    await load(true);
  };
  const problem=row.loginRequired?'Нужен вход в аккаунт':row.error;
  if(problem){find('.error').hidden=false;find('.error').textContent=problem;}
  return el;
}

function draw(snapshot,force=false){
  syncDisplay(snapshot.display);
  if(!force&&JSON.stringify(snapshot)===JSON.stringify(last))return;
  last=snapshot;
  if(snapshot.ready!==undefined)for(const id of ['add','refresh','global'])$(id).disabled=!snapshot.ready;
  const rows=snapshot.accounts;
  const heroActiveId=primaryAccountId(rows,snapshot.preferredId);

  if(floating){
    const visible=selectWidgetAccountsLocal(rows,snapshot.preferredId);
    const heroHost=$('whero');
    const chipsHost=$('pill').querySelector('.wchips');
    heroHost.replaceChildren();
    chipsHost.replaceChildren();
    if(!visible.length){
      chipsHost.hidden=true;
      $('nickname').textContent='TwinCell Codex';
      const empty=document.createElement('div');
      empty.className='wempty';
      empty.textContent=!snapshot.ready?'Получаю данные…'
        :prefs.widgetFilter==='available'?'Свободных аккаунтов нет'
        :prefs.widgetFilter==='blocked'?'Аккаунтов на лимите нет'
        :prefs.widgetFilter==='manual'?'Выбери аккаунты в «Оформлении»'
        :'Добавь аккаунт в окне приложения';
      heroHost.append(empty);
      tick();return;
    }
    const [hero,...rest]=visible;
    const single=rest.length===0;
    $('nickname').textContent=single?(hero.email||hero.name).split('@')[0]:'TwinCell ('+visible.length+')';
    heroHost.append(renderWidgetHero(hero,single,heroActiveId));
    chipsHost.hidden=single;
    if(!single){
      chipsHost.replaceChildren(...rest.map(renderWidgetChip));
    }
    tick();return;
  }

  const list=$('accounts');
  list.replaceChildren(...rows.map(r=>card(r,heroActiveId)));
  if(!rows.length){
    const empty=document.createElement('div');
    empty.className='empty';
    empty.textContent=!snapshot.ready?'Получаю лимиты…':'Подключи аккаунт через «+ Аккаунт»';
    list.append(empty);
  }
  $('login').hidden=!snapshot.pendingLogin;
  $('code').textContent=snapshot.pendingLogin?.code||'';
  $('prompt').textContent=snapshot.pendingLogin?.code?'Введи в браузере код устройства':'Заверши вход в открывшемся браузере или нажми «Открыть браузер снова»';
  const globalWarm=describeWarmup(snapshot.warmupDefaults);
  $('rule').textContent='Автопереход: '+describe(snapshot.defaults)+(globalWarm?' · '+globalWarm:'');
  $('linked').textContent='Основной переключатель активен (127.0.0.1:'+(snapshot.routerPort||'64912')+'). Аккаунтов: '+rows.length+'. Токены зашифрованы локально и обновляются автоматически.';
  $('mode').textContent=snapshot.ready===false?'Загрузка…':rows.some(a=>a.error||a.loginRequired)?'Проверь подключения':rows.length?'Автообновление':'Нет аккаунтов';
  $('mode').title='TwinCell Codex управляет переключением аккаунтов напрямую.';
  renderManualPicks();
  tick();
}

async function load(force=false){
  const current=++sequence;
  const result=await window.limits.read();
  if(current!==sequence)return;
  if(result.ok)draw(result.value,force);else notice(result.error);
}

function settings(row){
  if(!last||last.ready===false||busy)return;
  editing=row;
  const limits=row?.limits??last.defaults;
  const warmup=row?.warmup??last.warmupDefaults??{fiveHour:false,weekly:false};
  $('heading').textContent=row?'Настройки аккаунта':'Автопереход для всех';
  $('who').textContent=row?(row.email||row.name):'Общие пороги и автозапуск';
  $('fiveHour').value=limits.fiveHour;
  $('weekly').value=limits.weekly;
  $('fiveHour').disabled=!!row?.quota?.weeklyOnly;
  $('fiveHour').closest('.stepper').querySelectorAll('button').forEach(b=>b.disabled=$('fiveHour').disabled);
  $('warmupFiveHour').checked=!row?.quota?.weeklyOnly&&Boolean(warmup.fiveHour);
  $('warmupFiveHour').disabled=!!row?.quota?.weeklyOnly;
  $('warmupWeekly').checked=Boolean(warmup.weekly);
  const globalWarm=describeWarmup(last.warmupDefaults);
  const hasAnyCustom=Boolean(last.customCount||last.warmupCustomCount);
  $('scope').textContent=row?(row.quota?.weeklyOnly?'У этого аккаунта только недельный лимит. ':'')+
    'Общие настройки: '+describe(last.defaults)+(globalWarm?', '+globalWarm:'')+'. Изменения коснутся только этого аккаунта.':
    'Применить ко всем текущим и будущим аккаунтам.'+(hasAnyCustom?' Индивидуальные настройки будут заменены.':'');
  $('preview').hidden=true;
  $('settingsError').hidden=true;
  $('manage').hidden=!row;
  $('inherit').hidden=!(row?.custom||row?.warmupCustom);
  $('toggle').textContent=row?.enabled?'Приостановить':'Возобновить';
  $('toggle').title=row?.enabled?'Временно исключить аккаунт из переключения без удаления входа':'Вернуть аккаунт в работу';
  $('remove').title='Убрать аккаунт из приложения и стереть его токены на этом ПК';
  $('save').textContent=row?'Сохранить':'Применить ко всем';
  $('settings').showModal();
}

async function configure(limitsInput,warmupInput){
  const targetId=editing?.id??null;
  const r1=await operation(()=>window.limits.configure(targetId,limitsInput));
  if(!r1)return;
  const r2=await operation(()=>window.limits.configureWarmup(targetId,warmupInput));
  const finalSnap=r2||r1;
  $('settings').close();sequence++;draw(finalSnap,true);notice('Настройки сохранены');
}
$('preferences').onsubmit=event=>{
  event.preventDefault();
  configure(
    {fiveHour:$('fiveHour').valueAsNumber,weekly:$('weekly').valueAsNumber},
    {fiveHour:$('warmupFiveHour').disabled?false:$('warmupFiveHour').checked,weekly:$('warmupWeekly').checked}
  );
};
$('inherit').onclick=()=>configure(null,null);
$('global').onclick=()=>settings(null);
$('cancel').onclick=()=>$('settings').close();
$('toggle').onclick=async()=>{
  if(!editing||busy)return;
  $('settings').close();
  await operation(()=>window.limits.enabled(editing.id,!editing.enabled));
  await load(true);
};
$('remove').onclick=async()=>{
  if(!editing||busy)return;
  $('settings').close();
  await operation(()=>window.limits.remove(editing.id));
  await load(true);
};
$('refresh').onclick=async()=>{
  if(busy)return;
  $('refresh').disabled=true;
  $('refresh').style.opacity='.4';
  const value=await operation(()=>window.limits.refresh());
  $('refresh').disabled=false;
  $('refresh').style.opacity='';
  if(value){
    sequence++;draw(value,true);
    notice(value.accounts.some(a=>a.error)?'Не все данные удалось обновить':'Проверка завершена');
  }
};
function addAccount(){$('connect').showModal();}
$('stopConnect').onclick=()=>$('connect').close();
for(const [id,type] of [['browser','chatgpt'],['device','chatgptDeviceCode']])$(id).onclick=async()=>{
 $('connect').close();
 await operation(()=>window.limits.login(type));await load(true);
};
$('add').onclick=addAccount;
$('reopenLogin').onclick=async()=>{await operation(()=>window.limits.reopenLogin());};
$('cancelLogin').onclick=async()=>{await operation(()=>window.limits.cancelLogin());await load(true);};
$('advanced').onclick=()=>{$('appearance').close();$('integration').showModal();};
$('closeIntegration').onclick=()=>$('integration').close();
$('route').onclick=async()=>{
  $('integration').close();
  const value=await operation(()=>window.limits.copyRoute());
  if(value)notice(value);
};
load();
{
  let pendingDrag=null,dragging=false,dragPointer=null,suppressClickUntil=0;
  const endDrag=()=>{
    if(dragPointer!=null){try{document.documentElement.releasePointerCapture(dragPointer);}catch{}}
    if(dragging){
      window.limits.dragEnd();
      suppressClickUntil=Date.now()+200;
    }
    pendingDrag=null;dragging=false;dragPointer=null;
  };
  document.addEventListener('click',e=>{
    if(Date.now()<suppressClickUntil){e.preventDefault();e.stopPropagation();}
  },true);
  document.addEventListener('pointerdown',e=>{
    if(e.button!==0)return;
    if(!floating&&(e.clientX<=8||e.clientX>=window.innerWidth-8||e.clientY<=8||e.clientY>=window.innerHeight-8))return;
    if(floating){
      if(e.target.closest('.pilltop button,input,a'))return;
    }else{
      if(e.target.closest('button,input,a,label,.stepper,#code'))return;
    }
    const scroller=e.target.closest('dialog,.manual-picks,.wchips,main')||(floating?null:document.querySelector('main'));
    if(scroller&&scroller.scrollHeight>scroller.clientHeight){
      const rect=scroller.getBoundingClientRect();
      if(e.clientX>=rect.right-14&&e.clientX<=rect.right)return;
    }
    pendingDrag={x:e.screenX,y:e.screenY,id:e.pointerId};
  });
  window.addEventListener('pointermove',e=>{
    if(!pendingDrag||e.pointerId!==pendingDrag.id)return;
    if(!dragging){
      if(Math.hypot(e.screenX-pendingDrag.x,e.screenY-pendingDrag.y)<4)return;
      dragging=true;
      dragPointer=e.pointerId;
      try{document.documentElement.setPointerCapture(dragPointer);}catch{}
      window.limits.dragStart();
    }
    window.limits.dragMove();
  });
  window.addEventListener('pointerup',endDrag);
  window.addEventListener('pointercancel',endDrag);
  window.addEventListener('blur',endDrag);
}
setInterval(()=>{if(!document.hidden)tick();},1000);
setInterval(()=>{if(!document.hidden&&!busy)load();},10000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){tick();load();}});
