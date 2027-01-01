const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID,randomBytes}=require('node:crypto');
const {CodexRpc}=require('./rpc.cjs');
const {CredentialStore,refreshOAuthToken,startBrowserOAuth,extractIdentity}=require('./oauth.cjs');
const {fetchWhamUsage}=require('./usage.cjs');
const {normalizeQuota,thresholds,thresholdKey,DEFAULTS,refreshDelay,eligible,ineligibleReason,nearLimit,parseResponseQuotaHeaders}=require('./quota.cjs');
const {WARMUP_DEFAULTS,WARMUP_COOLDOWN_MS,warmupConfig,needsWarmup,sendWarmupRequest}=require('./warmup.cjs');
const {createRouter}=require('./router.cjs');
const {ensureCodexAuthFile}=require('./codex-config.cjs');

const REFRESH_SKEW_MS=15*60*1000;

class Engine {
  constructor(root,options={}){
    this.root=root;
    this.options=options;
    this.routerPort=options.routerPort??0;
    this.nativeAuth=options.nativeAuth===true;
    this.syncCodexAuth=options.syncCodexAuth===true;
    this.retryDelayMs=Number.isFinite(options.retryDelayMs)?options.retryDelayMs:1200;
    this.fetchImpl=options.fetchImpl??fetch;
    this.onChange=options.onChange??(()=>{});
    this.store=new CredentialStore(root,options.cryptoBridge??null);
    this.rows=[];
    this.workers=new Map();
    this.pendingLogin=null;
    this.lastError=null;
    this.resetTickets=new Map();
    this.saveQueue=Promise.resolve();
    this.inFlight=new Map();
    this.refreshLocks=new Map();
    this.warmupInFlight=new Map();
    this.warmupModelCache=new Map();
    this.warmupCooldownMs=Number.isFinite(options.warmupCooldownMs)?options.warmupCooldownMs:WARMUP_COOLDOWN_MS;
    this.defaults=DEFAULTS;
    this.custom=new Map();
    this.warmupDefaults=WARMUP_DEFAULTS;
    this.warmupCustom=new Map();
    this.recent=0;
    this.preferredId=null;
    this.activeId=null;
  }

  emit(){try{this.onChange();}catch{}}

  async start(){
    await fs.mkdir(this.root,{recursive:true,mode:0o700});
    await this.store.load().catch(()=>{});
    try{
      const data=JSON.parse(await fs.readFile(path.join(this.root,'state.json'),'utf8'));
      this.defaults=thresholds(data.defaults??DEFAULTS);
      for(const [key,value] of Object.entries(data.custom??{})){
        if(/^(?:[0-9a-f-]{36}|mail-[0-9a-f]{64})$/.test(key))this.custom.set(key,thresholds(value));
      }
      if(data.warmupDefaults){
        try{this.warmupDefaults=warmupConfig(data.warmupDefaults);}catch{this.warmupDefaults=WARMUP_DEFAULTS;}
      }
      for(const [key,value] of Object.entries(data.warmupCustom??{})){
        if(/^(?:[0-9a-f-]{36}|mail-[0-9a-f]{64})$/.test(key)){
          try{this.warmupCustom.set(key,warmupConfig(value));}catch{}
        }
      }
      this.rows=(data.accounts??[])
        .filter(a=>/^[0-9a-f-]{36}$/.test(a.id)&&!(a.name==='Новый аккаунт'&&!this.store.get(a.id)))
        .map(a=>({
          id:a.id,
          name:String(a.name??'Codex').slice(0,240),
          email:typeof a.name==='string'&&a.name.includes('@')?a.name:undefined,
          enabled:a.enabled!==false,
        }));
      if(typeof data.preferredId==='string'&&this.rows.some(a=>a.id===data.preferredId))this.preferredId=data.preferredId;
    }catch(error){
      if(error.code!=='ENOENT')throw Error('Не удалось прочитать собственные настройки');
    }

    this.key=randomBytes(32).toString('hex');
    this.router=await createRouter({
      key:this.key,
      port:this.routerPort,
      nativeAuth:this.nativeAuth,
      managedTokens:()=>this.rows.filter(r=>r.enabled&&!r.loginRequired).map(r=>this.store.get(r.id)?.accessToken).filter(Boolean),
      accounts:()=>this.rows,
      limits:row=>this.limits(row),
      preferredId:()=>this.preferredId,
      refresh:()=>this.refreshOwn(false,true),
      onQuota:()=>{this.emit();},
      onAfterRequest:row=>{this.check(row).catch(()=>{});},
      onAuthRejected:id=>this.forceRefreshCredentials(id),
      credentials:id=>this.credentials(id),
      onActive:id=>{
        this.activeId=id;
        this.recent=Date.now();
        if(this.preferredId&&this.preferredId!==id){
          const pref=this.rows.find(r=>r.id===this.preferredId);
          if(!pref||ineligibleReason(pref,this.limits(pref),this.recent)){
            this.preferredId=id;
            this.save().catch(()=>{});
          }
        }
        this.emit();
      },
      fetchImpl:this.fetchImpl,
    });

    await this.refresh();
    this.syncNativeAuth().catch(()=>{});
    this.timer=setInterval(()=>{
      if(this.pendingLogin?.expiresAt<Date.now())this.cancelLogin().catch(()=>{});
      this.refreshOwn().catch(()=>{});
    },2000);
    return this;
  }

  home(id){
    if(!/^[0-9a-f-]{36}$/.test(id))throw Error('Некорректный аккаунт');
    return path.join(this.root,'profiles',id);
  }

  async save(){
    const data=JSON.stringify({
      defaults:this.defaults,
      preferredId:this.preferredId,
      custom:Object.fromEntries(this.custom),
      warmupDefaults:this.warmupDefaults,
      warmupCustom:Object.fromEntries(this.warmupCustom),
      accounts:this.rows.filter(r=>r.id!==this.pendingLogin?.id).map(({id,name,enabled})=>({id,name,enabled})),
    });
    this.saveQueue=this.saveQueue.catch(()=>{}).then(async()=>{
      const file=path.join(this.root,'state.json');
      const temp=file+'.'+randomUUID()+'.tmp';
      await fs.writeFile(temp,data,{mode:0o600});
      await fs.rename(temp,file);
    });
    return this.saveQueue;
  }

  worker(id){
    if(!this.workers.has(id)){
      const task=this.spawnWorker(id).catch(error=>{this.workers.delete(id);throw error;});
      this.workers.set(id,task);
    }
    return this.workers.get(id);
  }

  async spawnWorker(id){
    const home=this.home(id);
    const row=this.rows.find(r=>r.id===id);
    if(!row)throw Error('Профиль больше не подключён');
    await fs.mkdir(home,{recursive:true,mode:0o700});
    await fs.writeFile(path.join(home,'config.toml'),'cli_auth_credentials_store = "file"\nmodel_provider = "openai"\nopenai_base_url = "https://chatgpt.com/backend-api/codex"\n',{mode:0o600});
    const rpc=new CodexRpc(home,(method,params)=>this.event(id,method,params).catch(()=>{this.lastError='Не удалось завершить вход';}),null);
    try{
      await rpc.start();
      return rpc;
    }catch(error){rpc.stop();throw error;}
  }

  async stopWorker(id,removeHome=false){
    const rpc=await this.workers.get(id)?.catch(()=>null);
    rpc?.stop();
    this.workers.delete(id);
    if(removeHome){
      await fs.rm(this.home(id),{recursive:true,force:true,maxRetries:4,retryDelay:200}).catch(()=>{});
    }
  }

  async event(id,method,params){
    const row=this.rows.find(r=>r.id===id);
    if(!row)return;
    if(method==='account/rateLimits/updated'&&row.quota){
      const q=params.rateLimits;
      if(!q||q.limitId&&q.limitId!=='codex')return;
      if(q.primary||q.secondary){
        const update=normalizeQuota({rateLimits:{...q,planType:q.planType||row.plan}});
        for(const field of ['fiveHour','weekly']){
          const next=update.quota[field];
          if(next?.used!=null&&next.resetAt&&row.quota[field])row.quota[field]=next;
        }
        row.eventAt=Date.now();
        this.emit();
      }
    }
    if(method!=='account/login/completed'||this.pendingLogin?.id!==id)return;
    this.pendingLogin=null;
    if(!params.success){this.lastError='Вход не завершён';await this.discard(row);return;}
    try{
      const auth=JSON.parse(await fs.readFile(path.join(this.home(id),'auth.json'),'utf8'));
      if(auth.tokens?.access_token&&auth.tokens?.refresh_token){
        const ident=extractIdentity(auth.tokens.access_token,auth.tokens.id_token);
        await this.store.set(id,{
          accessToken:auth.tokens.access_token,
          refreshToken:auth.tokens.refresh_token,
          idToken:auth.tokens.id_token,
          accountId:auth.tokens.account_id||ident.accountId,
          email:ident.email||undefined,
          expiresAt:ident.exp??Date.now()+3600000,
        });
      }
    }catch{}
    await this.stopWorker(id,true);
    row.loginRequired=false;
    await this.check(row);
    await this.dedupeRow(row);
    await this.save();
    this.syncNativeAuth().catch(()=>{});
    this.emit();
  }

  async dedupeRow(row){
    if(!row.email||row.error)return;
    const duplicates=this.rows.filter(r=>r!==row&&r.email?.toLowerCase()===row.email.toLowerCase());
    if(duplicates.length===1){
      const previous=duplicates[0];
      row.enabled=previous.enabled;
      if(this.activeId===previous.id)this.activeId=row.id;
      if(this.preferredId===previous.id)this.preferredId=row.id;
      await this.discard(previous);
    }
  }

  async discard(row){
    this.rows=this.rows.filter(r=>r!==row);
    await this.stopWorker(row.id,true);
    await this.store.delete(row.id).catch(()=>{});
  }

  async beginLogin(type='chatgpt'){
    if(!['chatgpt','chatgptDeviceCode'].includes(type))throw Error('Неизвестный способ входа');
    if(this.pendingLogin)await this.cancelLogin();
    const row={id:randomUUID(),name:'Новый аккаунт',enabled:true,loginRequired:true};
    this.rows.push(row);
    this.pendingLogin={id:row.id,expiresAt:Date.now()+15*60000};

    if(type==='chatgpt'&&this.worker===Engine.prototype.worker&&!this.options.useRpcLogin){
      try{
        const flow=await startBrowserOAuth({
          fetchImpl:this.fetchImpl,
          onComplete:async(outcome)=>{
            if(this.pendingLogin?.id!==row.id)return;
            this.pendingLogin=null;
            if(!outcome.ok){
              this.lastError=outcome.error||'Вход не завершён';
              await this.discard(row);
              this.emit();
              return;
            }
            const t=outcome.tokens;
            await this.store.set(row.id,{
              accessToken:t.accessToken,
              refreshToken:t.refreshToken,
              idToken:t.idToken,
              accountId:t.accountId,
              email:t.email,
              expiresAt:t.expiresAt,
            });
            row.name=t.email||row.name;
            row.email=t.email||undefined;
            row.loginRequired=false;
            await this.check(row);
            await this.dedupeRow(row);
            if(!this.preferredId&&!ineligibleReason(row,this.limits(row)))this.preferredId=row.id;
            await this.save();
            this.syncNativeAuth().catch(()=>{});
            this.emit();
          },
        });
        this.pendingLogin={id:row.id,url:flow.url,code:'',cancel:flow.cancel,expiresAt:Date.now()+15*60000};
        this.emit();
        return this.pendingLogin;
      }catch{}
    }

    try{
      const rpc=await this.worker(row.id);
      const login=await rpc.call('account/login/start',{type});
      const url=new URL(login.authUrl??login.verificationUrl);
      if(url.protocol!=='https:'||!['auth.openai.com','chatgpt.com'].includes(url.hostname)||url.username||url.password||url.port)throw Error();
      this.pendingLogin={id:row.id,loginId:login.loginId,url:url.href,code:String(login.userCode??''),expiresAt:Date.now()+15*60000};
      this.emit();
      return this.pendingLogin;
    }catch{
      this.pendingLogin=null;
      await this.discard(row);
      throw Error('Не удалось начать вход. Попробуй вход по коду.');
    }
  }

  async cancelLogin(){
    const login=this.pendingLogin;
    if(!login)return;
    this.pendingLogin=null;
    if(typeof login.cancel==='function')await Promise.resolve(login.cancel()).catch(()=>{});
    const row=this.rows.find(a=>a.id===login.id);
    const rpc=await this.workers.get(login.id)?.catch(()=>null);
    if(login.loginId)await rpc?.call('account/login/cancel',{loginId:login.loginId}).catch(()=>{});
    if(row)await this.discard(row);
    await this.save();
    this.emit();
  }

  async ensureFreshStoredToken(id,force=false){
    const cred=this.store.get(id);
    if(!cred)return null;
    const now=Date.now();
    if(!force&&cred.accessToken&&cred.accountId&&Number.isFinite(cred.expiresAt)&&cred.expiresAt-now>REFRESH_SKEW_MS){
      return {accessToken:cred.accessToken,accountId:cred.accountId};
    }
    if(!cred.refreshToken){
      if(cred.accessToken&&cred.accountId&&(!cred.expiresAt||cred.expiresAt>now+30000)){
        return {accessToken:cred.accessToken,accountId:cred.accountId};
      }
      throw Error('Нужен повторный вход в аккаунт');
    }
    if(this.refreshLocks.has(id))return this.refreshLocks.get(id);
    const task=(async()=>{
      try{
        const renewed=await refreshOAuthToken(cred.refreshToken,this.fetchImpl);
        const updated={
          accessToken:renewed.accessToken,
          refreshToken:renewed.refreshToken,
          idToken:renewed.idToken??cred.idToken,
          expiresAt:renewed.expiresAt,
          accountId:renewed.accountId||cred.accountId,
          email:renewed.email||cred.email,
        };
        await this.store.set(id,updated);
        const row=this.rows.find(r=>r.id===id);
        if(row)row.loginRequired=false;
        this.syncNativeAuth().catch(()=>{});
        return {accessToken:updated.accessToken,accountId:updated.accountId};
      }catch(error){
        if(error.permanent){
          const row=this.rows.find(r=>r.id===id);
          if(row){row.loginRequired=true;row.error='Сеанс истёк - войди заново';}
          this.emit();
        }
        throw error;
      }
    })().finally(()=>this.refreshLocks.delete(id));
    this.refreshLocks.set(id,task);
    return task;
  }

  async forceRefreshCredentials(id){
    const row=this.rows.find(r=>r.id===id);
    if(!row||!this.store.get(id))return null;
    return this.ensureFreshStoredToken(id,true);
  }

  async syncNativeAuth(){
    if(!this.syncCodexAuth)return false;
    const target=this.rows.find(r=>r.id===this.activeId&&r.enabled&&!r.loginRequired)
      ||this.rows.find(r=>r.id===this.preferredId&&r.enabled&&!r.loginRequired)
      ||this.rows.find(r=>r.enabled&&!r.loginRequired);
    if(!target)return false;
    const cred=this.store.get(target.id);
    if(!cred?.accessToken||!cred?.accountId)return false;
    return ensureCodexAuthFile(cred).catch(()=>false);
  }

  async credentials(id){
    const row=this.rows.find(r=>r.id===id);
    if(!row)throw Error('Аккаунт не найден');
    if(this.store.get(id))return this.ensureFreshStoredToken(id,false);
    const auth=JSON.parse(await fs.readFile(path.join(this.home(id),'auth.json'),'utf8'));
    if(!auth.tokens?.access_token||!auth.tokens?.account_id)throw Error('Вход недоступен');
    return {accessToken:auth.tokens.access_token,accountId:auth.tokens.account_id};
  }

  async check(row){
    if(this.inFlight.has(row.id))return this.inFlight.get(row.id);
    const task=this.readQuota(row).finally(()=>this.inFlight.delete(row.id));
    this.inFlight.set(row.id,task);
    return task;
  }

  async readQuota(row){
    if(this.store.get(row.id)){
      const fetchOnce=async()=>{
        let auth=await this.credentials(row.id);
        try{
          return await fetchWhamUsage(auth,{fetchImpl:this.fetchImpl});
        }catch(error){
          if(error.authError){
            auth=await this.ensureFreshStoredToken(row.id,true);
            return await fetchWhamUsage(auth,{fetchImpl:this.fetchImpl});
          }
          throw error;
        }
      };
      try{
        let usage;
        try{
          usage=await fetchOnce();
        }catch(firstError){
          if(firstError.permanent)throw firstError;
          if(this.retryDelayMs>0)await new Promise(r=>setTimeout(r,this.retryDelayMs));
          usage=await fetchOnce();
        }
        if(usage.email){row.name=usage.email;row.email=usage.email;}
        Object.assign(row,{
          checkedAt:usage.checkedAt,
          plan:usage.plan,
          quota:usage.quota,
          resets:usage.resets,
          ordinaryUsageAllowed:usage.ordinaryUsageAllowed,
          loginRequired:false,
          error:null,
          failures:0,
        });
        this.applyRecentWarmupMask(row,usage.checkedAt);
        this.emit();
        this.maybeAutoWarmup(row).catch(()=>{});
        return;
      }catch(error){
        row.failures=(row.failures??0)+1;
        row.lastAttempt=Date.now();
        if(error.permanent){row.loginRequired=true;row.error='Сеанс истёк - войди заново';}
        else if(error.name==='TimeoutError'||error.name==='AbortError')row.error='OpenAI не ответил вовремя (таймаут)';
        else if(error.status)row.error='OpenAI временно вернул ошибку ('+error.status+')';
        else row.error='Нет соединения с OpenAI';
        this.emit();
        return;
      }
    }

    try{
      const rpc=await this.worker(row.id);
      const read=await rpc.call('account/read',{refreshToken:false});
      if(!read.account){row.loginRequired=true;row.resets=null;return;}
      row.name=String(read.account.email??row.name);
      row.email=String(read.account.email??'');
      const reply=await rpc.call('account/rateLimits/read',{excludeResetCreditDetails:true});
      Object.assign(row,normalizeQuota(reply),{loginRequired:false,error:null,failures:0});
      this.applyRecentWarmupMask(row,row.checkedAt);
      this.emit();
      this.maybeAutoWarmup(row).catch(()=>{});
    }catch{
      row.failures=(row.failures??0)+1;
      row.error='Не удалось обновить';
      row.lastAttempt=Date.now();
      if(row.failures>1)await this.stopWorker(row.id);
      this.emit();
    }
  }

  keyFor(row){
    if(!row.email)return row.id;
    const same=r=>r.email?.toLowerCase()===row.email.toLowerCase();
    if(this.rows.filter(same).length>1)return row.id;
    return thresholdKey(row);
  }

  limits(row){return this.custom.get(this.keyFor(row))??this.custom.get(row.id)??this.defaults;}

  warmup(row){return this.warmupCustom.get(this.keyFor(row))??this.warmupCustom.get(row.id)??this.warmupDefaults;}

  applyRecentWarmupMask(row,now=Date.now()){
    if(!row?.warmedAt||now-row.warmedAt>=90000||!row.quota)return;
    for(const key of ['fiveHour','weekly']){
      const w=row.quota[key];
      if(w&&w.idle&&w.resetAt)w.idle=false;
    }
  }

  async configureWarmup(id,input){
    const row=id===null?null:this.rows.find(a=>a.id===id);
    if(id!==null&&!row)throw Error('Аккаунт не найден');
    const next=input===null&&row?null:warmupConfig(input);
    const before=this.warmupDefaults,custom=new Map(this.warmupCustom);
    if(row){
      this.warmupCustom.delete(row.id);
      const key=this.keyFor(row);
      if(next)this.warmupCustom.set(key,next);else this.warmupCustom.delete(key);
    }else{
      this.warmupDefaults=next;
      this.warmupCustom.clear();
    }
    try{await this.save();this.emit();}catch{this.warmupDefaults=before;this.warmupCustom=custom;throw Error('Не удалось сохранить настройки автозапуска');}
    this.triggerAutoWarmups();
  }

  triggerAutoWarmups(){
    for(const row of this.rows){
      this.maybeAutoWarmup(row).catch(()=>{});
    }
  }

  async maybeAutoWarmup(row){
    if(!row||this.warmupInFlight.has(row.id))return false;
    const cfg=this.warmup(row);
    if(!needsWarmup(row,cfg))return false;
    const now=Date.now();
    if(row.lastWarmupAttemptAt&&now-row.lastWarmupAttemptAt<this.warmupCooldownMs)return false;
    try{
      await this.warmupAccount(row.id,{manual:false});
      return true;
    }catch{
      return false;
    }
  }

  async warmupAccount(id,{manual=true}={}){
    const row=this.rows.find(a=>a.id===id);
    if(!row)throw Error('Аккаунт не найден');
    if(!row.enabled)throw Error('Аккаунт на паузе');
    if(row.loginRequired)throw Error('Нужен вход в аккаунт');
    if(row.resetting)throw Error('Идёт применение сброса');
    if(this.warmupInFlight.has(row.id))return this.warmupInFlight.get(row.id);

    const task=(async()=>{
      row.lastWarmupAttemptAt=Date.now();
      row.warmupError=null;
      this.emit();
      let modelCache=this.warmupModelCache.get(row.id);
      if(!modelCache){modelCache={};this.warmupModelCache.set(row.id,modelCache);}
      const runOnce=async()=>{
        let auth=await this.credentials(row.id);
        try{
          return await sendWarmupRequest(auth,{fetchImpl:this.fetchImpl,modelCache});
        }catch(error){
          if(error.authError&&this.store.get(row.id)){
            auth=await this.ensureFreshStoredToken(row.id,true);
            return await sendWarmupRequest(auth,{fetchImpl:this.fetchImpl,modelCache});
          }
          throw error;
        }
      };
      try{
        const result=await runOnce();
        const now=Date.now();
        row.warmedAt=now;
        row.warmupError=null;
        const headerQuota=parseResponseQuotaHeaders(result.headers,row.quota,now);
        if(headerQuota){
          row.quota=headerQuota;
          row.checkedAt=now;
        }else if(row.quota){
          for(const key of ['fiveHour','weekly']){
            if(row.quota[key]?.idle)row.quota[key]={...row.quota[key],idle:false};
          }
        }
        this.emit();
        await this.check(row);
        return {model:result.model,effort:result.effort};
      }catch(error){
        row.warmupError=error.message||'Не удалось запустить таймер';
        this.emit();
        if(manual)throw error;
        return null;
      }
    })().finally(()=>{
      this.warmupInFlight.delete(row.id);
      this.emit();
    });
    this.warmupInFlight.set(row.id,task);
    return task;
  }

  async configure(id,input){
    const row=id===null?null:this.rows.find(a=>a.id===id);
    if(id!==null&&!row)throw Error('Аккаунт не найден');
    const next=input===null&&row?null:thresholds(input);
    const before=this.defaults,custom=new Map(this.custom);
    if(row){
      this.custom.delete(row.id);
      const key=this.keyFor(row);
      if(next)this.custom.set(key,next);else this.custom.delete(key);
    }else{
      this.defaults=next;
      this.custom.clear();
    }
    try{await this.save();this.emit();}catch{this.defaults=before;this.custom=custom;throw Error('Не удалось сохранить пороги');}
  }

  async refreshOwn(force=false,routing=false){
    const now=Date.now();
    await Promise.all(this.rows.filter(a=>a.enabled&&!a.loginRequired&&!a.resetting).map(a=>{
      const lim=this.limits(a);
      const active=(a.id===this.activeId||a.id===this.preferredId)&&now-this.recent<120000;
      const delay=refreshDelay(a,lim,active,now);
      const age=now-(a.checkedAt||0);
      if(routing&&!a.error){
        const isCurrent=a.id===this.activeId||a.id===this.preferredId;
        const maxAge=nearLimit(a,lim,5)?3000:isCurrent||!a.quota?30000:90000;
        if(age>=maxAge)return this.check(a);
      }
      if(force||this.inFlight.has(a.id)||now-Math.max(a.checkedAt??0,a.lastAttempt??0)>=delay)return this.check(a);
    }));
  }

  async refresh(){
    await this.refreshOwn(true);
  }

  snapshot(){
    const now=Date.now();
    const accounts=this.rows
      .filter(row=>row.id!==this.pendingLogin?.id)
      .map(row=>{
        const {id,name,email,enabled,plan,checkedAt,quota,resets,loginRequired,error}=row;
        const limits=this.limits(row);
        const warmup=this.warmup(row);
        const blockedReason=ineligibleReason(row,limits,now,{ui:true});
        return {id,name,email,enabled,plan,checkedAt,quota,resets,loginRequired,error,limits,
          custom:limits!==this.defaults,warmup,warmupCustom:warmup!==this.warmupDefaults,
          warming:this.warmupInFlight.has(id),lastWarmupAt:row.warmedAt||null,
          active:this.activeId===id,selected:this.preferredId===id,blockedReason};
      });
    return {
      accounts,
      defaults:this.defaults,
      customCount:this.custom.size,
      warmupDefaults:this.warmupDefaults,
      warmupCustomCount:this.warmupCustom.size,
      preferredId:this.preferredId,
      routerPort:this.router?.port??null,
      pendingLogin:this.pendingLogin?{code:this.pendingLogin.code,expiresAt:this.pendingLogin.expiresAt}:null,
    };
  }

  async select(id){
    const row=this.rows.find(a=>a.id===id);
    if(!row)throw Error('Аккаунт не найден');
    if(!row.enabled)throw Error('Аккаунт на паузе - сначала возобнови его в настройках');
    if(row.loginRequired)throw Error('Нужен вход в аккаунт');
    if(!row.quota||Date.now()-(row.checkedAt||0)>10000)await this.check(row);
    const now=Date.now();
    const reason=ineligibleReason(row,this.limits(row),now);
    if(reason){
      const anyAvailable=this.rows.some(a=>eligible(a,this.limits(a),now));
      if(!anyAvailable)throw Error('Сейчас выбрать нельзя: у всех аккаунтов достигнут лимит или нет доступа');
      throw Error('Сейчас выбрать нельзя: '+reason);
    }
    this.preferredId=row.id;
    this.activeId=row.id;
    await this.save();
    this.emit();
    return this.snapshot();
  }

  async setEnabled(id,enabled){
    const row=this.rows.find(a=>a.id===id);
    if(!row||typeof enabled!=='boolean')throw Error('Некорректный аккаунт');
    row.enabled=enabled;
    if(!enabled&&this.activeId===id)this.activeId=null;
    if(!enabled&&this.preferredId===id)this.preferredId=null;
    await this.save();
    this.emit();
  }

  async remove(id){
    if(this.pendingLogin?.id===id){await this.cancelLogin();return;}
    const row=this.rows.find(a=>a.id===id);
    if(!row)throw Error('Аккаунт не найден');
    if(row.resetting||this.inFlight.has(id))throw Error('Дождитесь обновления');
    await this.stopWorker(id,true);
    await this.store.delete(id).catch(()=>{});
    this.custom.delete(row.id);
    this.custom.delete(this.keyFor(row));
    this.warmupCustom.delete(row.id);
    this.warmupCustom.delete(this.keyFor(row));
    this.warmupModelCache.delete(row.id);
    this.rows=this.rows.filter(a=>a.id!==id);
    if(this.activeId===id)this.activeId=null;
    if(this.preferredId===id)this.preferredId=null;
    if(this.pendingLogin?.id===id)this.pendingLogin=null;
    await this.save();
    this.emit();
  }

  async prepareReset(id){
    const row=this.rows.find(a=>a.id===id);
    if(!row?.enabled||row.loginRequired||row.resetting)throw Error('Аккаунт недоступен');
    await this.check(row);
    if(row.error||row.loginRequired||!(row.resets>0)||Date.now()-row.checkedAt>15000)throw Error('Нет подтверждённых сбросов');
    for(const [key,item] of this.resetTickets)if(item.id===id||item.until<Date.now())this.resetTickets.delete(key);
    const ticket=randomUUID();
    this.resetTickets.set(ticket,{id,email:row.email,until:Date.now()+60000,idempotencyKey:randomUUID()});
    return {ticket,name:row.name,count:row.resets};
  }

  async redeemReset(ticket){
    const item=this.resetTickets.get(ticket);
    this.resetTickets.delete(ticket);
    const row=this.rows.find(a=>a.id===item?.id);
    if(!item||item.until<Date.now()||!row?.enabled||row.resetting||row.loginRequired||row.email!==item.email||row.error||!(row.resets>0))throw Error('Подтверждение устарело');
    row.resetting=true;
    let ephemeralRpc=null;
    try{
      if(this.inFlight.has(row.id))await this.inFlight.get(row.id);
      if(row.error||row.loginRequired||row.email!==item.email||!row.enabled||!(row.resets>0))throw Error('Данные изменились. Проверь аккаунт.');
      let rpc;
      if(this.store.get(row.id)&&this.worker===Engine.prototype.worker){
        const auth=await this.credentials(row.id);
        const home=this.home(row.id);
        await fs.mkdir(home,{recursive:true,mode:0o700});
        await fs.writeFile(path.join(home,'config.toml'),'cli_auth_credentials_store = "file"\nmodel_provider = "openai"\nopenai_base_url = "https://chatgpt.com/backend-api/codex"\n',{mode:0o600});
        rpc=new CodexRpc(home,()=>{},async()=>({accessToken:auth.accessToken,chatgptAccountId:auth.accountId}));
        ephemeralRpc=rpc;
        await rpc.start();
        await rpc.call('account/login/start',{type:'chatgptAuthTokens',accessToken:auth.accessToken,chatgptAccountId:auth.accountId});
      }else{
        rpc=await this.worker(item.id);
      }
      row.resets=null;
      const reply=await rpc.call('account/rateLimitResetCredit/consume',{idempotencyKey:item.idempotencyKey})
        .catch(()=>{throw Error('Результат сброса неизвестен. Обнови данные перед повтором.');});
      if(['reset','alreadyRedeemed'].includes(reply.outcome)){row.checkedAt=0;row.cooldownUntil=0;}
      return ({reset:'Сброс применён',alreadyRedeemed:'Этот сброс уже применён',nothingToReset:'Сейчас нет лимитов для сброса',noCredit:'Доступных сбросов нет'})[reply.outcome]??'Результат сброса неизвестен';
    }finally{
      if(ephemeralRpc){ephemeralRpc.stop();await fs.rm(this.home(row.id),{recursive:true,force:true}).catch(()=>{});}
      try{await this.check(row);}finally{row.resetting=false;}
    }
  }

  async close(){
    clearInterval(this.timer);
    if(typeof this.pendingLogin?.cancel==='function')this.pendingLogin.cancel();
    for(const worker of this.workers.values()){(await worker.catch(()=>null))?.stop();}
    await this.router?.close();
  }
}

module.exports={Engine};
