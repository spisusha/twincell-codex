const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const fs=require('node:fs');
const path=require('node:path');
const TARGETS={
  'win32:x64':{pkg:'@openai/codex-win32-x64',triple:'x86_64-pc-windows-msvc',bin:'codex.exe'},
  'win32:arm64':{pkg:'@openai/codex-win32-arm64',triple:'aarch64-pc-windows-msvc',bin:'codex.exe'},
  'darwin:x64':{pkg:'@openai/codex-darwin-x64',triple:'x86_64-apple-darwin',bin:'codex'},
  'darwin:arm64':{pkg:'@openai/codex-darwin-arm64',triple:'aarch64-apple-darwin',bin:'codex'},
  'linux:x64':{pkg:'@openai/codex-linux-x64',triple:'x86_64-unknown-linux-musl',bin:'codex'},
  'linux:arm64':{pkg:'@openai/codex-linux-arm64',triple:'aarch64-unknown-linux-musl',bin:'codex'},
};
function nativeBinary(pkgRoot,platform=process.platform,arch=process.arch){
  const target=TARGETS[platform+':'+arch];
  if(!target)return null;
  let realRoot=pkgRoot;
  try{realRoot=fs.realpathSync(pkgRoot);}catch{}
  const bases=[];
  for(const root of new Set([pkgRoot,realRoot])){
    bases.push(
      path.join(root,'node_modules',target.pkg,'vendor'),
      path.join(root,'..','..',target.pkg,'vendor'),
      path.join(root,'vendor'),
    );
  }
  for(const vendor of bases){
    const candidate=path.join(vendor,target.triple,'bin',target.bin);
    if(fs.existsSync(candidate))return {exe:candidate,root:realRoot};
  }
  return null;
}
function codexCommand({platform=process.platform,arch=process.arch,appData=process.env.APPDATA,localAppData=process.env.LOCALAPPDATA,execPath=process.execPath,baseDir=__dirname}={}){
  if(platform==='darwin'||platform==='win32'){
    const bundled=path.join(baseDir,'..','tools',platform==='win32'?'codex.exe':'codex');
    if(fs.existsSync(bundled))return {exe:bundled,args:[],env:{}};
  }
  if(platform==='darwin'){
    for(const appBin of ['/Applications/Codex.app/Contents/Resources/codex',path.join(process.env.HOME||'','Applications','Codex.app','Contents','Resources','codex'),path.join(process.env.HOME||'','.local','bin','codex')]){
      if(fs.existsSync(appBin))return {exe:appBin,args:[],env:{}};
    }
  }
  if(platform==='win32'&&localAppData){
    const appBin=path.join(localAppData,'Programs','Codex','resources','codex.exe');
    if(fs.existsSync(appBin))return {exe:appBin,args:[],env:{}};
  }
  const roots=[];
  if(platform==='win32'&&appData)roots.push(path.join(appData,'npm','node_modules','@openai','codex'));
  if(platform!=='win32')roots.push('/usr/local/lib/node_modules/@openai/codex','/opt/homebrew/lib/node_modules/@openai/codex');
  for(const root of roots){
    const native=nativeBinary(root,platform,arch);
    if(native)return {exe:native.exe,args:[],env:{CODEX_MANAGED_PACKAGE_ROOT:native.root,CODEX_MANAGED_BY_NPM:'1'}};
  }
  for(const root of roots){
    const script=path.join(root,'bin','codex.js');
    if(fs.existsSync(script))return {exe:execPath,args:[script],env:{ELECTRON_RUN_AS_NODE:'1'}};
  }
  return {exe:'codex',args:[],env:{}};
}
class CodexRpc {
  constructor(home,onEvent=()=>{},renew=null){this.renew=renew;this.home=home;this.onEvent=onEvent;this.pending=new Map();this.seq=0;this.closed=false;}
  async start(){
    const command=codexCommand();
    if(this.renew&&command.exe==='codex')throw Error('Для связанных профилей требуется установленный Codex CLI');
    const env={...process.env,...command.env,CODEX_HOME:this.home};
    for(const key of ['OPENAI_BASE_URL','OPENAI_API_KEY','CODEX_API_KEY','NODE_OPTIONS'])delete env[key];
    this.child=spawn(command.exe,[...command.args,'app-server'],{cwd:this.home,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
    this.child.stderr.resume();
    this.child.on('error',()=>this.fail('Не удалось запустить официальный Codex CLI'));
    this.child.on('exit',()=>this.fail('Процесс Codex остановлен'));
    this.child.stdin.on('error',()=>this.fail('Соединение с Codex закрыто'));
    let bytes=0;
    const lines=createInterface({input:this.child.stdout,maxLineLength:2*1024*1024});
    lines.on('line',line=>{
      bytes=line.length;if(bytes>2*1024*1024){this.stop();return;}
      let msg;try{msg=JSON.parse(line);}catch{return;}
      if(msg.id!=null&&msg.method){
        this.request(msg).catch(()=>{});
      }else if(msg.id!==undefined&&this.pending.has(msg.id)){
        const request=this.pending.get(msg.id);this.pending.delete(msg.id);clearTimeout(request.timer);
        if(msg.error)request.reject(Error('Codex отклонил операцию ('+String(msg.error.code??'unknown')+')'));else request.resolve(msg.result);
      }else if(msg.method)this.onEvent(msg.method,msg.params??{});
    });
    await this.call('initialize',{clientInfo:{name:'twincell-codex',version:'0.1.0'},capabilities:{experimentalApi:true}});
    this.send({method:'initialized',params:{}});return this;
  }
  async request({id,method,params}){
    if(method==='account/chatgptAuthTokens/refresh'&&this.renew){
      try{
        const result=await this.renew();
        if(params?.previousAccountId&&params.previousAccountId!==result.chatgptAccountId)throw Error();
        this.send({id,result});
        return;
      }catch{}
    }
    this.send({id,error:{code:-32601,message:'No matching active session'}});
  }
  send(msg){if(this.closed||!this.child?.stdin.writable)throw Error('Соединение с Codex недоступно');this.child.stdin.write(JSON.stringify(msg)+'\n');}
  call(method,params={}){
    const id=++this.seq;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Codex не ответил вовремя'));},20000);
      this.pending.set(id,{resolve,reject,timer});
      try{this.send({id,method,params});}catch(error){this.pending.delete(id);clearTimeout(timer);reject(error);}
    });
  }
  fail(message){this.closed=true;for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Error(message));}this.pending.clear();}
  stop(){this.fail('Соединение закрыто');this.child?.kill();}
}
module.exports={CodexRpc,codexCommand};
