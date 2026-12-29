import {createRefractionMap} from './vendor/refractionMap.js';
const $=s=>document.querySelector(s);

function drawScene(){
  const canvas=$('#scene');
  if(!canvas||canvas.dataset.drawn==='1')return;
  const W=750,H=525;
  canvas.width=W;
  canvas.height=H;
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  let seed=21;
  const rand=()=>{seed=seed*16807%2147483647;return seed/2147483647;};

  // Sky gradient
  const sky=ctx.createLinearGradient(0,0,0,H);
  sky.addColorStop(0,'#213571');
  sky.addColorStop(.23,'#656ec2');
  sky.addColorStop(.455,'#df97bf');
  sky.addColorStop(.6,'#ffc0a1');
  sky.addColorStop(.68,'#b58db8');
  sky.addColorStop(1,'#343768');
  ctx.fillStyle=sky;
  ctx.fillRect(0,0,W,H);

  // Dawn radial glow
  ctx.save();
  ctx.translate(W*1040/1500,H*621/1050);
  ctx.scale(1,423/850);
  const dawn=ctx.createRadialGradient(0,0,0,0,0,W*850/1500);
  dawn.addColorStop(0,'#ffecb3');
  dawn.addColorStop(.38,'rgba(255,178,138,.87)');
  dawn.addColorStop(1,'rgba(255,153,117,0)');
  ctx.fillStyle=dawn;
  ctx.beginPath();
  ctx.arc(0,0,W*850/1500,0,Math.PI*2);
  ctx.fill();
  ctx.restore();

  // Stars
  ctx.fillStyle='#fff';
  for(let i=0;i<220;i++){
    ctx.globalAlpha=.25+rand()*.65;
    ctx.beginPath();
    ctx.arc(rand()*W,rand()*H*0.34,.22+rand()*.65,0,Math.PI*2);
    ctx.fill();
  }

  // Soft horizon clouds
  ctx.save();
  ctx.globalAlpha=.28;
  ctx.filter='blur(7px)';
  ctx.fillStyle='#ffd7cc';
  ctx.beginPath();
  ctx.moveTo(0,110);ctx.quadraticCurveTo(170,178,350,185);ctx.quadraticCurveTo(135,177,0,132);ctx.closePath();ctx.fill();
  ctx.beginPath();
  ctx.moveTo(W,182);ctx.quadraticCurveTo(610,226,340,224);ctx.lineTo(W,201);ctx.closePath();ctx.fill();
  ctx.restore();

  // Moon
  ctx.globalAlpha=1;
  ctx.fillStyle='#fff5dc';
  ctx.beginPath();
  ctx.arc(W*1186/1500,H*157/1050,16,0,Math.PI*2);
  ctx.fill();

  const ridge=(color,points,amp,pines=0)=>{
    const wave=Array.from({length:6},(_,n)=>[rand()*7,Math.pow(1.86,n)/34,Math.pow(.63,n)]);
    ctx.fillStyle=color;
    ctx.beginPath();
    ctx.moveTo(0,H);
    const ys=[];
    for(let x=0;x<=W;x+=2){
      const u=x*(points.length-1)/W,n=Math.min(points.length-2,Math.floor(u));
      let y=(points[n]+(points[n+1]-points[n])*(u-n))*0.5;
      for(const [a,b,c] of wave)y+=Math.sin(a+b*x)*amp*0.5*c;
      ys.push([x,y]);
      ctx.lineTo(x,y);
    }
    ctx.lineTo(W,H);
    ctx.closePath();
    ctx.fill();
    if(pines){
      ctx.beginPath();
      for(const [x,y] of ys){
        if(rand()>.48){
          const h=pines*0.5*(.12+rand()*.86),w=h*.15;
          ctx.moveTo(x-w,y+3);ctx.lineTo(x,y+3-h);ctx.lineTo(x+w,y+3);ctx.closePath();
        }
      }
      ctx.fill();
    }
  };

  ridge('#af7eab',[500,480,521,572,493,563,628,556,577,550,504,445,433],16);
  ridge('#75649d',[443,504,479,565,533,590,641,605,663,616,552,503,547],19);
  ridge('#514e89',[497,537,552,587,631,672,660,698,624,591,617,560,491],13);
  ridge('#373d73',[456,568,608,630,659,698,730,741,690,659,669,573,555],14,11);
  ridge('#282f60',[551,606,663,698,724,753,772,756,737,704,663,656,606],6,22);

  // Lake
  const lake=ctx.createLinearGradient(0,H*0.685,0,H);
  lake.addColorStop(0,'#f6b6b4');
  lake.addColorStop(.19,'#bc94bb');
  lake.addColorStop(.59,'#6365a8');
  lake.addColorStop(1,'#1f2958');
  ctx.fillStyle=lake;
  ctx.fillRect(0,H*0.685,W,H*0.315);

  // Ripples (baked once onto canvas instead of 1700 live SVG nodes!)
  for(let i=0;i<700;i++){
    ctx.fillStyle=rand()>.4?'#ffe9dc':'#232858';
    ctx.globalAlpha=.02+rand()*.22;
    ctx.fillRect(rand()*W,H*0.685+rand()*H*0.315,1+rand()*38,.5+rand()*1.1);
  }
  ctx.globalAlpha=1;

  ridge('#202751',[626,687,745,814,858,942,986,954,875,827,746,701,611],10,40);
  ridge('#171f43',[695,795,825,887,955,991,1050,1036,1011,989,901,789,705],12,60);
  ridge('#101633',[841,936,1001,1024,1100,1150,1170,1120,1130,1100,1045,954,832],9,109);

  canvas.dataset.drawn='1';
}

let resizeTimer;
const cache=new Map();
function material(){
  const panel=$('#frame');
  if(document.body.dataset.mode==='solid'||matchMedia('(prefers-reduced-transparency:reduce)').matches){
    panel.classList.remove('refracting');
    return;
  }
  drawScene();
  const w=panel.clientWidth,h=panel.clientHeight;
  if(!w||!h)return;
  const scaleRatio=Math.min(1,360/Math.max(w,h));
  const mw=Math.max(1,Math.round(w*scaleRatio));
  const mh=Math.max(1,Math.round(h*scaleRatio));
  const key=mw+'-'+mh+'-'+w+'-'+h;
  if(!cache.has(key)){
    if(cache.size>=6)cache.clear();
    const strength=window.limits.isWidget?.06:.036;
    const radius=parseFloat(getComputedStyle(panel).borderRadius)*scaleRatio;
    cache.set(key,createRefractionMap('rounded',mw,mh,radius,strength,{width:w,height:h}));
  }
  const map=cache.get(key);
  if(!map)return;
  $('#map').setAttribute('href',map.href);
  $('#bend').setAttribute('scale',map.scale);
  panel.classList.add('refracting');
}
new ResizeObserver(()=>{
  clearTimeout(resizeTimer);
  resizeTimer=setTimeout(material,90);
}).observe($('#frame'));
window.addEventListener('material',material);
matchMedia('(prefers-reduced-transparency:reduce)').addEventListener('change',material);
material();
