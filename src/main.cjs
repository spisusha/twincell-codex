const {app,BrowserWindow,ipcMain,dialog,shell,clipboard,Tray,Menu,nativeImage,screen,globalShortcut,safeStorage,powerMonitor}=require('electron');
const path=require('node:path');
const fsSync=require('node:fs');
const fs=require('node:fs/promises');
const {pathToFileURL}=require('node:url');
const {Engine}=require('./engine.cjs');
const {selectWidgetAccounts}=require('./quota.cjs');
const {DEFAULT_ROUTER_PORT,bindCodexConfig}=require('./codex-config.cjs');

app.setName('TwinCell Codex');
const capture=process.env.LIMITS_CAPTURE_PATH;
const backgroundStart=!capture&&(process.argv.includes('--background')||(process.platform==='darwin'&&Boolean(app.getLoginItemSettings?.().wasOpenedAsHidden)));
function resolveDataRoot(){
  if(capture)return path.join(path.dirname(capture),'test-profile');
  const base=app.getPath('appData');
  const modern=path.join(base,'TwinCell-Codex');
  const legacy=path.join(base,'Codex-Limits-Independent');
  if(!fsSync.existsSync(modern)&&fsSync.existsSync(legacy))return legacy;
  return modern;
}
const root=resolveDataRoot();
app.setPath('userData',root);

const VALID_FILTERS=new Set(['all','available','blocked','manual']);
const page=pathToFileURL(path.join(__dirname,'index.html')).href;
const prefs={theme:'glass',wall:0,widget:false,widgetCount:3,widgetFilter:'all',widgetSelectedIds:[],autostart:true};
let window=null,widget=null,engine=null,tray=null,quitting=false,shortcut=false,ready=false,resizingWidget=false,dragState=null;
let writes=Promise.resolve();

const save=()=>{
  const text=JSON.stringify(prefs);
  writes=writes.catch(()=>{}).then(async()=>{
    const file=path.join(root,'display.json');
    await fs.writeFile(file+'.tmp',text,{mode:0o600});
    await fs.rename(file+'.tmp',file);
  });
  return writes;
};

function screenScaleFor(area){
  const w=area?.width||1920,h=area?.height||1080;
  if(w>=1760&&h>=960&&w<=2160&&h<=1260)return 1;
  const ratio=Math.min(w/1920,h/1080);
  return Math.round(Math.min(1.06,Math.max(0.78,0.24+ratio*0.76))*100)/100;
}

function areaForPoint(bounds){
  if(Number.isInteger(bounds?.x)&&Number.isInteger(bounds?.y)){
    const cx=bounds.x+Math.round((bounds.width||300)/2);
    const cy=bounds.y+Math.round((bounds.height||200)/2);
    const d=screen.getDisplayNearestPoint({x:cx,y:cy});
    if(d?.workArea)return d.workArea;
  }
  return screen.getPrimaryDisplay().workArea;
}

function applyScale(win){
  if(!win||win.isDestroyed())return 1;
  const area=areaForPoint(win.getBounds());
  const scale=screenScaleFor(area);
  try{win.webContents.setZoomFactor(scale);}catch{}
  return scale;
}

function canRegisterAutostart(){
  return !capture&&!process.defaultApp&&(process.platform==='win32'||process.platform==='darwin');
}

function applyAutostart(enabled){
  if(!canRegisterAutostart())return;
  try{
    app.setLoginItemSettings({
      openAtLogin:Boolean(enabled),
      openAsHidden:true,
      path:process.execPath,
      args:['--background'],
    });
  }catch{}
}

function display(){
  return {
    theme:prefs.theme,
    wall:prefs.wall,
    widget:prefs.widget,
    widgetCount:prefs.widgetCount,
    widgetFilter:prefs.widgetFilter,
    widgetSelectedIds:prefs.widgetSelectedIds,
    autostart:prefs.autostart,
    shortcut,
    mac:process.platform==='darwin',
  };
}

function fullSnapshot(){
  return {...engine.snapshot(),display:display(),ready};
}

function broadcastDisplay(){
  const d=display();
  for(const win of [window,widget])if(win&&!win.isDestroyed())win.webContents.send('display',d);
}

let stateBroadcastTimer=null;
function broadcastState(){
  if(!ready||!engine)return;
  if(stateBroadcastTimer)return;
  stateBroadcastTimer=setTimeout(()=>{
    stateBroadcastTimer=null;
    if(!engine)return;
    resizeWidget();
    const snap=fullSnapshot();
    for(const win of [window,widget])if(win&&!win.isDestroyed())win.webContents.send('state',snap);
  },60);
}

function widgetVisibleCount(){
  const snap=engine?.snapshot();
  if(!snap)return 1;
  return selectWidgetAccounts(snap.accounts,prefs,snap.preferredId).length;
}

function widgetLogicalSize(visibleCount){
  if(visibleCount<=1)return {width:268,height:118};
  const rest=visibleCount-1;
  const chipRows=Math.ceil(rest/2);
  const rawHeight=152+chipRows*72+(chipRows-1)*5;
  return {width:292,height:Math.min(390,rawHeight)};
}

function widgetSize(visibleCount,area){
  const scale=screenScaleFor(area);
  const logical=widgetLogicalSize(visibleCount);
  const maxH=Math.max(160,area.height-40);
  return {
    width:Math.min(area.width-16,Math.round(logical.width*scale)),
    height:Math.min(maxH,Math.round(logical.height*scale)),
  };
}

function clampToWorkArea(old,size,min=null,margin=8){
  const area=areaForPoint(old?{...old,width:old.width||size.width,height:old.height||size.height}:null);
  const rawW=min&&Number.isInteger(old?.width)?Math.max(min.width,old.width):size.width;
  const rawH=min&&Number.isInteger(old?.height)?Math.max(min.height,old.height):size.height;
  const width=Math.min(rawW,area.width);
  const height=Math.min(rawH,area.height);
  const padX=width+margin*2<=area.width?margin:0;
  const padY=height+margin*2<=area.height?margin:0;
  const defX=area.x+Math.round((area.width-width)/2);
  const defY=area.y+Math.round((area.height-height)/2);
  const x=Number.isInteger(old?.x)?old.x:defX;
  const y=Number.isInteger(old?.y)?old.y:defY;
  return {
    width,height,
    x:Math.min(Math.max(area.x+padX,x),area.x+area.width-width-padX),
    y:Math.min(Math.max(area.y+padY,y),area.y+area.height-height-padY),
  };
}

function defaultWidgetPos(size){
  const area=screen.getPrimaryDisplay().workArea;
  return {x:area.x+area.width-size.width-18,y:area.y+24};
}

function secureWindow(options){
  const winIcon=path.join(__dirname,process.platform==='win32'?'icon.ico':'icon.png');
  const win=new BrowserWindow({...options,icon:winIcon,frame:false,transparent:true,backgroundColor:'#00000000',show:false,hasShadow:false,
    webPreferences:{additionalArguments:options.skipTaskbar?['--limits-widget']:[],preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,backgroundThrottling:!capture,devTools:!!capture}});
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',event=>event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_web,_permission,callback)=>callback(false));
  return win;
}

function mainMinSize(area){
  const s=screenScaleFor(area);
  return {width:Math.round(410*s),height:Math.round(330*s)};
}

function trackMain(win){
  let timeout;
  const persist=()=>{
    if(!ready||quitting||dragState?.target===win||win.isDestroyed())return;
    clearTimeout(timeout);
    timeout=setTimeout(()=>{
      if(win.isDestroyed()||dragState?.target===win)return;
      const b=win.getBounds();
      const area=areaForPoint(b);
      const min=mainMinSize(area);
      win.setMinimumSize(min.width,min.height);
      applyScale(win);
      prefs.full=b;
      save().catch(()=>{});
    },250);
  };
  win.on('moved',persist);
  win.on('resized',persist);
}

function trackWidget(win){
  let timeout;
  win.on('moved',()=>{
    if(!ready||quitting||resizingWidget||dragState?.target===win||win.isDestroyed())return;
    clearTimeout(timeout);
    timeout=setTimeout(()=>{
      if(win.isDestroyed()||resizingWidget||dragState?.target===win)return;
      const b=win.getBounds();
      const area=areaForPoint(b);
      applyScale(win);
      const size=widgetSize(widgetVisibleCount(),area);
      const clamped=clampToWorkArea({x:b.x,y:b.y},size,null,8);
      if(clamped.x!==b.x||clamped.y!==b.y||clamped.width!==b.width||clamped.height!==b.height){
        resizingWidget=true;
        try{win.setBounds(clamped);}finally{setTimeout(()=>{resizingWidget=false;},120);}
      }
      prefs.position={x:clamped.x,y:clamped.y};
      save().catch(()=>{});
    },220);
  });
}

async function ensureMainWindow(){
  if(window&&!window.isDestroyed())return window;
  const area=areaForPoint(prefs.full);
  const scale=screenScaleFor(area);
  const min=mainMinSize(area);
  const defaultSize={width:Math.round(560*scale),height:Math.min(Math.round(700*scale),area.height-18)};
  const bounds=clampToWorkArea(prefs.full,defaultSize,min,0);
  const win=secureWindow({...bounds,minWidth:min.width,minHeight:min.height,title:'TwinCell Codex',maximizable:false,resizable:true});
  window=win;
  trackMain(win);
  win.on('close',event=>{
    if(!quitting){
      event.preventDefault();
      hideMain();
    }
  });
  win.on('closed',()=>{if(window===win)window=null;});
  await win.loadFile(path.join(__dirname,'index.html'));
  applyScale(win);
  return win;
}

function hideMain(){
  if(!window||window.isDestroyed())return;
  if(capture){window.hide();return;}
  const win=window;
  window=null;
  win.destroy();
}

async function showMain(openAppearance=false){
  const win=await ensureMainWindow();
  if(win.isMinimized())win.restore();
  win.show();
  win.focus();
  applyScale(win);
  win.webContents.send('display',display());
  if(ready)win.webContents.send('state',fullSnapshot());
  if(openAppearance)win.webContents.send('open-appearance');
  if(widget&&!widget.isDestroyed()&&widget.isVisible()){
    widget.setAlwaysOnTop(true,process.platform==='darwin'?'floating':'pop-up-menu');
    widget.moveTop();
  }
}

async function ensureWidgetWindow(){
  if(widget&&!widget.isDestroyed())return widget;
  const area=areaForPoint(prefs.position);
  const size=widgetSize(widgetVisibleCount(),area);
  const bounds=clampToWorkArea(prefs.position??defaultWidgetPos(size),size,null,8);
  prefs.position={x:bounds.x,y:bounds.y};
  const win=secureWindow({...bounds,title:'Виджет TwinCell Codex',skipTaskbar:true,resizable:false,alwaysOnTop:true,focusable:true});
  win.setAlwaysOnTop(true,process.platform==='darwin'?'floating':'pop-up-menu');
  win.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:false});
  widget=win;
  trackWidget(win);
  win.on('close',event=>{
    if(!quitting){
      event.preventDefault();
      setWidget(false);
    }
  });
  win.on('closed',()=>{if(widget===win)widget=null;});
  await win.loadFile(path.join(__dirname,'index.html'));
  applyScale(win);
  return win;
}

function resizeWidget(forceClamp=false){
  if(!widget||widget.isDestroyed())return;
  const current=widget.getBounds();
  const area=areaForPoint(current);
  applyScale(widget);
  const size=widgetSize(widgetVisibleCount(),area);
  const next=clampToWorkArea(prefs.position??current,size,null,8);
  if(!forceClamp&&current.width===next.width&&current.height===next.height&&current.x===next.x&&current.y===next.y)return;
  resizingWidget=true;
  try{widget.setBounds(next);}finally{setTimeout(()=>{resizingWidget=false;},120);}
}

async function setWidget(enabled){
  if(typeof enabled!=='boolean')return;
  prefs.widget=enabled;
  if(enabled){
    const win=await ensureWidgetWindow();
    win.setAlwaysOnTop(true,process.platform==='darwin'?'floating':'pop-up-menu');
    resizeWidget(true);
    win.showInactive();
    win.moveTop();
    win.webContents.send('display',display());
    if(ready)win.webContents.send('state',fullSnapshot());
  }else if(widget&&!widget.isDestroyed()){
    if(capture){widget.hide();}
    else{
      const win=widget;
      widget=null;
      win.destroy();
    }
  }
  broadcastDisplay();
  save().catch(()=>{});
}

async function resetWidgetPosition(){
  const area=screen.getPrimaryDisplay().workArea;
  const size=widgetSize(widgetVisibleCount(),area);
  prefs.position=defaultWidgetPos(size);
  await save();
  await setWidget(true);
  resizeWidget(true);
  return true;
}

function toggleWidget(){setWidget(!prefs.widget).catch(()=>{});}

function handle(channel,fn,shared=false){
  ipcMain.handle('limits:'+channel,async(event,...args)=>{
    const target=event.sender===window?.webContents?window:shared&&event.sender===widget?.webContents?widget:null;
    if(!target||event.senderFrame!==target.webContents.mainFrame||event.senderFrame.url!==page)throw Error('Недопустимый источник');
    try{return {ok:true,value:await fn(...args)};}catch(error){return {ok:false,error:String(error.message).slice(0,200)};}
  });
}

function createCryptoBridge(){
  return {
    isAvailable:()=>Boolean(safeStorage?.isEncryptionAvailable?.()),
    encrypt:text=>safeStorage.encryptString(text),
    decrypt:buf=>safeStorage.decryptString(buf),
  };
}

async function start(){
  await fs.mkdir(root,{recursive:true,mode:0o700});
  try{
    const p=JSON.parse(await fs.readFile(path.join(root,'display.json'),'utf8'));
    if(['glass','solid'].includes(p.theme))prefs.theme=p.theme;
    if(Number.isInteger(p.wall)&&p.wall>=0&&p.wall<4)prefs.wall=p.wall;
    if(Number.isInteger(p.widgetCount)&&p.widgetCount>=1&&p.widgetCount<=10)prefs.widgetCount=p.widgetCount;
    if(VALID_FILTERS.has(p.widgetFilter))prefs.widgetFilter=p.widgetFilter;
    if(Array.isArray(p.widgetSelectedIds))prefs.widgetSelectedIds=p.widgetSelectedIds.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/.test(id));
    if(typeof p.autostart==='boolean')prefs.autostart=p.autostart;
    if(Number.isInteger(p.position?.x)&&Number.isInteger(p.position?.y))prefs.position={x:p.position.x,y:p.position.y};
    if(Number.isInteger(p.full?.x)&&Number.isInteger(p.full?.y)){
      prefs.full={x:p.full.x,y:p.full.y};
      if(Number.isInteger(p.full.width)&&p.full.width>=320)prefs.full.width=p.full.width;
      if(Number.isInteger(p.full.height)&&p.full.height>=280)prefs.full.height=p.full.height;
    }
    prefs.widget=p.widget===true;
  }catch{}
  if(capture){prefs.widget=false;prefs.widgetCount=1;prefs.widgetFilter='all';prefs.widgetSelectedIds=[];prefs.theme='glass';prefs.wall=0;prefs.autostart=false;delete prefs.full;delete prefs.position;}
  applyAutostart(prefs.autostart);

  const routerPort=capture||process.env.LIMITS_TEST_PORT==='0'?0:DEFAULT_ROUTER_PORT;
  engine=new Engine(root,{
    routerPort,
    nativeAuth:!capture,
    syncCodexAuth:!capture&&routerPort===DEFAULT_ROUTER_PORT,
    cryptoBridge:capture?null:createCryptoBridge(),
    onChange:()=>broadcastState(),
  });

  if(capture&&process.env.LIMITS_DEMO==='1'){
    engine.check=async()=>{};
    const now=Date.now();
    engine.rows=['roman','studio','work','backup','team'].map((name,i)=>({
      id:['11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222','33333333-3333-3333-3333-333333333333','44444444-4444-4444-4444-444444444444','55555555-5555-5555-5555-555555555555'][i],
      name:name+'@example.com',email:name+'@example.com',enabled:true,plan:'Plus',
      checkedAt:now-[8000,19000,24000,31000,45000][i],resets:i===1?1:0,
      ordinaryUsageAllowed:i!==2,
      quota:{fiveHour:{used:[64,91,100,22,97][i],resetAt:now+[8040,2760,9900,14400,5100][i]*1000},
        weekly:{used:[28,73,16,12,41][i],resetAt:now+[374400,129600,58800,490000,220000][i]*1000}},
    }));
    engine.preferredId=engine.rows[0].id;
    engine.activeId=engine.rows[0].id;
  }

  const started=engine.start().then(()=>true,error=>{
    if(capture)return false;
    console.error(error);
    return false;
  });

  handle('read',()=>{if(ready)resizeWidget();return fullSnapshot();},true);
  handle('hide',()=>hideMain());
  handle('minimize',()=>window?.minimize());
  handle('widget',value=>setWidget(value),true);
  handle('widget-count',async value=>{
    if(!Number.isInteger(value)||value<1||value>10)throw Error('Укажи число от 1 до 10');
    prefs.widgetCount=value;resizeWidget(true);broadcastDisplay();await save();return value;
  },true);
  handle('widget-filter',async(filter,selectedIds)=>{
    if(!VALID_FILTERS.has(filter))throw Error('Неизвестный фильтр');
    prefs.widgetFilter=filter;
    if(Array.isArray(selectedIds)){
      prefs.widgetSelectedIds=selectedIds.filter(id=>typeof id==='string'&&engine.rows.some(r=>r.id===id));
    }else if(filter==='manual'&&prefs.widgetSelectedIds.length===0){
      prefs.widgetSelectedIds=engine.rows.slice(0,prefs.widgetCount).map(r=>r.id);
    }
    resizeWidget(true);broadcastDisplay();broadcastState();await save();
    return {filter:prefs.widgetFilter,selectedIds:prefs.widgetSelectedIds};
  },true);
  handle('reset-widget-pos',()=>resetWidgetPosition(),true);
  handle('autostart',async value=>{
    if(typeof value!=='boolean')throw Error('Некорректное значение');
    prefs.autostart=value;applyAutostart(value);broadcastDisplay();await save();return value;
  });
  handle('show',()=>showMain(),true);
  handle('show-appearance',()=>showMain(true),true);
  handle('style',async(theme,wall)=>{
    if(!['glass','solid'].includes(theme)||!Number.isInteger(wall)||wall<0||wall>3)throw Error('Неверные настройки');
    prefs.theme=theme;prefs.wall=wall;broadcastDisplay();await save();
  });
  handle('select',async id=>{const snap=await engine.select(id);resizeWidget();broadcastState();return snap;},true);
  handle('refresh',async()=>{await engine.refresh();resizeWidget();broadcastState();return engine.snapshot();});
  handle('login',async type=>{const login=await engine.beginLogin(type);broadcastState();try{await shell.openExternal(login.url);}catch{await engine.cancelLogin();broadcastState();throw Error('Не удалось открыть браузер');}return true;});
  handle('reopen-login',async()=>{const url=engine.pendingLogin?.url;if(!url)throw Error('Активного входа нет');await shell.openExternal(url);return true;});
  handle('cancel-login',async()=>{await engine.cancelLogin();broadcastState();});
  handle('configure',async(id,values)=>{await engine.configure(id,values);broadcastState();return engine.snapshot();});
  handle('configure-warmup',async(id,values)=>{await engine.configureWarmup(id,values);broadcastState();return engine.snapshot();});
  handle('warmup-now',async id=>{const res=await engine.warmupAccount(id,{manual:true});broadcastState();return {...res,snapshot:engine.snapshot()};});
  handle('enabled',async(id,enabled)=>{await engine.setEnabled(id,enabled);broadcastState();});
  handle('remove',async id=>{
    if(!engine.rows.some(a=>a.id===id))throw Error('Аккаунт не найден');
    const answer=await dialog.showMessageBox(window,{type:'question',message:'Удалить аккаунт из приложения?',detail:'Токены этого аккаунта будут удалены с этого устройства.',buttons:['Отмена','Удалить'],defaultId:0,cancelId:0});
    if(answer.response===1){
      await engine.remove(id);
      prefs.widgetSelectedIds=prefs.widgetSelectedIds.filter(x=>x!==id);
      resizeWidget(true);broadcastDisplay();broadcastState();await save();
    }
  });
  handle('reset',async id=>{
    const prepared=await engine.prepareReset(id);
    const answer=await dialog.showMessageBox(window,{type:'question',message:'Использовать один сброс лимита?',detail:prepared.name+'\nДоступно: '+prepared.count,buttons:['Отмена','Использовать сброс'],defaultId:0,cancelId:0});
    if(answer.response===1)return engine.redeemReset(prepared.ticket);
    else engine.resetTickets.delete(prepared.ticket);
  });
  handle('copy-route',()=>{
    clipboard.writeText(JSON.stringify({base_url:engine.router.url+'/v1',api_key:engine.key},null,2));
    return 'Адрес ('+engine.router.url+') и ключ скопированы.';
  });

  const targetForDrag=event=>{
    for(const win of [window,widget]){
      if(win&&!win.isDestroyed()&&event.sender===win.webContents&&event.senderFrame===win.webContents.mainFrame&&event.senderFrame.url===page)return win;
    }
    return null;
  };
  ipcMain.on('limits:drag-start',event=>{
    const target=targetForDrag(event);
    if(!target)return;
    const pt=screen.getCursorScreenPoint();
    const b=target.getBounds();
    dragState={target,sx:pt.x,sy:pt.y,bx:b.x,by:b.y,w:b.width,h:b.height};
  });
  ipcMain.on('limits:drag-move',event=>{
    const target=targetForDrag(event);
    if(!dragState||dragState.target!==target)return;
    const pt=screen.getCursorScreenPoint();
    const nx=dragState.bx+(pt.x-dragState.sx);
    const ny=dragState.by+(pt.y-dragState.sy);
    if(process.platform==='darwin')target.setPosition(nx,ny,false);
    else target.setBounds({x:nx,y:ny,width:dragState.w,height:dragState.h});
  });
  ipcMain.on('limits:drag-end',event=>{
    const target=targetForDrag(event);
    if(!dragState||dragState.target!==target)return;
    dragState=null;
    if(target===widget&&!target.isDestroyed()){
      const b=target.getBounds();
      const area=areaForPoint(b);
      const size=widgetSize(widgetVisibleCount(),area);
      const clamped=clampToWorkArea({x:b.x,y:b.y},size,null,8);
      if(clamped.x!==b.x||clamped.y!==b.y){
        resizingWidget=true;
        try{target.setBounds(clamped);}finally{setTimeout(()=>{resizingWidget=false;},120);}
      }
      prefs.position={x:clamped.x,y:clamped.y};
      save().catch(()=>{});
    }
  });

  screen.on('display-metrics-changed',()=>{
    if(window&&!window.isDestroyed())applyScale(window);
    if(widget&&!widget.isDestroyed())resizeWidget(true);
  });

  const trayPath=path.join(__dirname,'tray-icon.png');
  const icon=nativeImage.createFromPath(trayPath).resize({width:18,height:18});
  tray=new Tray(icon);
  tray.setToolTip('TwinCell Codex');
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'Открыть TwinCell Codex',click:()=>{showMain().catch(()=>{});}},
    {label:'Настройки виджета',click:()=>{showMain(true).catch(()=>{});}},
    {label:'Показать или скрыть виджет',click:toggleWidget},
    {label:'Вернуть виджет на экран',click:()=>{resetWidgetPosition().catch(()=>{});}},
    {type:'separator'},
    {label:'Выйти',click:()=>app.quit()},
  ]));
  tray.on('click',()=>{showMain().catch(()=>{});});

  if(!capture)try{shortcut=globalShortcut.register('CommandOrControl+Shift+L',toggleWidget);}catch{shortcut=false;}

  if(capture){
    await ensureMainWindow();
  }else if(!backgroundStart){
    await showMain();
    if(prefs.widget)await setWidget(true);
  }

  if(!await started)throw Error('Не удалось запустить локальный роутер на порту '+routerPort);
  if(!capture&&routerPort===DEFAULT_ROUTER_PORT){
    await bindCodexConfig(DEFAULT_ROUTER_PORT).catch(()=>{});
  }
  powerMonitor.on('resume',()=>{engine?.refresh().catch(()=>{});});
  ready=true;
  resizeWidget(true);
  broadcastDisplay();
  broadcastState();

  if(capture)await smoke();
  else if(process.env.LIMITS_LAUNCH_CHECK==='1'){
    await new Promise(resolve=>setTimeout(resolve,1300));
    const snapshot=engine.snapshot();
    const local=window&&!window.isDestroyed()?await window.webContents.executeJavaScript('({cards:document.querySelectorAll(".card").length,errors:document.querySelectorAll(".error:not([hidden])").length,theme:document.body.dataset.mode,refraction:document.getElementById("frame").classList.contains("refracting"),resizable:true})'):{background:true};
    await fs.writeFile(path.join(root,'launch-check.json'),JSON.stringify({...local,routerPort:snapshot.routerPort,accounts:snapshot.accounts.length,healthy:snapshot.accounts.filter(a=>a.quota&&!a.error).length,widget:Boolean(widget&&!widget.isDestroyed()&&widget.isVisible()),shortcut}));
  }
}

async function smoke(){
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const js=(s,w=window)=>w.webContents.executeJavaScript(s);
  const click=id=>js('document.getElementById("'+id+'").click()');
  async function shot(tag,w=window){
    await wait(550);
    await fs.writeFile(capture.replace(/\.png$/,tag+'.png'),(await w.webContents.capturePage()).toPNG());
  }
  await wait(800);
  await shot('');
  const result=await js('({cards:document.querySelectorAll(".card").length,node:typeof require,refraction:document.querySelector("feImage")?.getAttribute("href")?.startsWith("data:image/"),hasCompact:!!document.getElementById("compact")})');
  result.resizable=window.isResizable();
  await click('looks');await shot('.appearance');await click('done');
  await click('widget');await wait(450);await shot('.widget1',widget);
  result.widget1Size=widget.getBounds();
  // Test Variant C with 3 accounts (hero + 2 chips)
  await click('looks');
  await js('document.getElementById("widgetCountUp").click();document.getElementById("widgetCountUp").click();');
  await click('done');
  await wait(450);
  await shot('.widget3',widget);
  result.widget3Size=widget.getBounds();
  result.widget3Chips=await js('document.querySelectorAll(".wchip").length',widget);
  // Test Variant C with 5 accounts (hero + 4 chips)
  await click('looks');
  await js('document.getElementById("widgetCountUp").click();document.getElementById("widgetCountUp").click();');
  await click('done');
  await wait(450);
  await shot('.widget5',widget);
  result.widget5Size=widget.getBounds();
  result.widget5Chips=await js('document.querySelectorAll(".wchip").length',widget);
  // Test manual filter mode in Appearance
  await click('looks');
  await js('document.querySelector("[data-wfilter=manual]").click()');
  await wait(300);
  await shot('.appearance-manual');
  await click('done');
  await js('document.getElementById("dismiss").click()',widget);
  await fs.writeFile(capture.replace(/\.png$/,'.checks.json'),JSON.stringify(result));
  app.quit();
}

if(!app.requestSingleInstanceLock()){app.quit();}else{
  app.on('second-instance',()=>{showMain().catch(()=>{});});
  app.whenReady().then(start).catch(async e=>{
    if(capture)await fs.writeFile(capture+'.error',String(e.stack).slice(0,600));
    else dialog.showErrorBox('TwinCell Codex','Не удалось запустить приложение: '+String(e.message).slice(0,180));
    app.quit();
  });
  app.on('before-quit',()=>{quitting=true;globalShortcut.unregisterAll();engine?.close().catch(()=>{});});
  app.on('window-all-closed',()=>{});
  app.on('activate',()=>{showMain().catch(()=>{});});
}
