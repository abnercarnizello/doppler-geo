/* Doppler Geo engine: espectrograma, deteccao de curvas de Doppler, leitura ADS-B e
   busca de localizacao. Extraido do artifact Doppler Geo; metodo do Argelius Doppler Lab (MIT).
   Requer globais setStatus(texto) e tick() definidas pela pagina. */
"use strict";
const CAP=3.0,FREF=400;
/* Piso do erro de modelo, relativo à frequência: tom do motor que deriva, vento e trilha interpolada. Calibrado em campo (jato decolando, 0,45%). */
const SYS=0.0045;
/* ---------- geodésia ---------- */
const WA=6378137,WE2=6.6943799901413165e-3,D2R=Math.PI/180;
function ecef(lat,lon,h){const p=lat*D2R,l=lon*D2R,s=Math.sin(p),n=WA/Math.sqrt(1-WE2*s*s);
  return[(n+h)*Math.cos(p)*Math.cos(l),(n+h)*Math.cos(p)*Math.sin(l),(n*(1-WE2)+h)*s];}
function makeEnu(lat0,lon0,h0){const o=ecef(lat0,lon0,h0),p=lat0*D2R,l=lon0*D2R,sp=Math.sin(p),cp=Math.cos(p),sl=Math.sin(l),cl=Math.cos(l);
  return(lat,lon,h)=>{const q=ecef(lat,lon,h),x=q[0]-o[0],y=q[1]-o[1],z=q[2]-o[2];
    return[-sl*x+cl*y,-sp*cl*x-sp*sl*y+cp*z,cp*cl*x+cp*sl*y+sp*z];};}
function enuToLL(x,y,lat0,lon0){const s=Math.sin(lat0*D2R),w=1-WE2*s*s,M=WA*(1-WE2)/Math.pow(w,1.5),N=WA/Math.sqrt(w);
  const lat=lat0+y/M/D2R;return[lat,lon0+x/(N*Math.cos((lat0+lat)/2*D2R))/D2R];}
function haversine(a,b){const R=6371008.8,dp=(b[0]-a[0])*D2R,dl=(b[1]-a[1])*D2R;
  const h=Math.sin(dp/2)**2+Math.cos(a[0]*D2R)*Math.cos(b[0]*D2R)*Math.sin(dl/2)**2;return 2*R*Math.asin(Math.sqrt(h));}

/* ---------- áudio ---------- */
function decimate(x,sr){
  const D=sr<12000?1:Math.round(sr/8000); if(D===1)return{y:x,fs:sr};
  const M=8*D,L=2*M+1,fc=0.45/D,h=new Float32Array(L);let s=0;
  for(let n=0;n<L;n++){const k=n-M,v=k===0?2*fc:Math.sin(2*Math.PI*fc*k)/(Math.PI*k);h[n]=v*(0.42-0.5*Math.cos(2*Math.PI*n/(L-1))+0.08*Math.cos(4*Math.PI*n/(L-1)));s+=h[n];}
  for(let n=0;n<L;n++)h[n]/=s;
  const no=Math.floor((x.length-L)/D); if(no<1)return{y:new Float32Array(0),fs:sr/D};
  const y=new Float32Array(no);
  for(let m=0;m<no;m++){let a=0;const b=m*D;for(let n=0;n<L;n++)a+=h[n]*x[b+n];y[m]=a;}
  return{y,fs:sr/D};
}
function makeFFT(N){const lg=Math.log2(N),rev=new Uint32Array(N),co=new Float64Array(N/2),si=new Float64Array(N/2);
  for(let i=0;i<N;i++){let r=0;for(let b=0;b<lg;b++)r|=((i>>b)&1)<<(lg-1-b);rev[i]=r;}
  for(let i=0;i<N/2;i++){co[i]=Math.cos(2*Math.PI*i/N);si[i]=-Math.sin(2*Math.PI*i/N);}
  return(re,im)=>{for(let i=0;i<N;i++){const r=rev[i];if(r>i){let t=re[i];re[i]=re[r];re[r]=t;t=im[i];im[i]=im[r];im[r]=t;}}
    for(let sz=2;sz<=N;sz<<=1){const hf=sz>>1,st=N/sz;for(let i=0;i<N;i+=sz)for(let j=0,k=0;j<hf;j++,k+=st){
      const a=i+j,b=a+hf,tr=re[b]*co[k]-im[b]*si[k],ti=re[b]*si[k]+im[b]*co[k];re[b]=re[a]-tr;im[b]=im[a]-ti;re[a]+=tr;im[a]+=ti;}}};}

/* Duas faixas: tons de hélice/rotor (janela longa) e tons de turbina (janela curta, porque varrem dezenas de Hz/s). */
/* dthr: limiar extra de contraste (janela curta tem muito mais picos de ruído); cont: folga do limiar para continuar uma crista já aberta; gap: segundos que uma crista pode sumir. */
const BANDS=[{lo:30,hi:600,win:2.0,hop:0.25,dthr:0,cont:0,gap:2},{lo:600,hi:3200,win:0.5,hop:0.125,dthr:3,cont:3,gap:1}];
async function spectrogram(x,fs,band){
  const N=2**Math.round(Math.log2(band.win*fs)),dur=x.length/fs,hop=Math.round((dur>900?2:1)*band.hop*fs),maxHz=Math.min(band.hi,0.45*fs);
  const frames=Math.floor((x.length-N)/hop)+1; if(frames<40)throw new Error("Gravação curta demais: são necessários ao menos ~15 s.");
  const binHz=fs/N,sc=Math.max(1,binHz/0.49),nb=Math.min(N/2,Math.floor(maxHz/binHz)+Math.round(6*sc/binHz)+8),S=new Float32Array(frames*nb);
  const fft=makeFFT(N),re=new Float64Array(N),im=new Float64Array(N),w=new Float64Array(N);
  for(let i=0;i<N;i++)w[i]=0.5-0.5*Math.cos(2*Math.PI*i/N);
  for(let f=0;f<frames;f++){const o=f*hop;for(let i=0;i<N;i++){re[i]=x[o+i]*w[i];im[i]=0;}
    fft(re,im);const b=f*nb;for(let k=0;k<nb;k++)S[b+k]=10*Math.log10(re[k]*re[k]+im[k]*im[k]+1e-12);
    if(f%150===0){setStatus(`Espectrograma: ${Math.round(100*f/frames)}%`);await tick();}}
  const col=new Float32Array(frames);
  for(let k=0;k<nb;k++){for(let f=0;f<frames;f++)col[f]=S[f*nb+k];col.sort();const med=col[frames>>1];for(let f=0;f<frames;f++)S[f*nb+k]-=med;}
  return{S,frames,nb,binHz,hopS:hop/fs,t0:N/2/fs,dur,fs,lo:band.lo,hi:maxHz,sc,dthr:band.dthr,cont:band.cont,gap:band.gap};
}

/* ---------- detecção de cristas ---------- */
function flyby(t,v,d,tc,f0,c){const u=t-tc,den=c*c-v*v,tau=(c*c*u-Math.sqrt(c*c*v*v*u*u+den*d*d))/den,R=Math.sqrt(v*v*tau*tau+d*d);return f0/(1+v*v*tau/(R*c));}
function nelderMead(f,x0,step,iters){const n=x0.length;let sx=[x0.slice()];for(let i=0;i<n;i++){const p=x0.slice();p[i]+=step[i];sx.push(p);}
  let fx=sx.map(f);
  for(let it=0;it<iters;it++){const idx=fx.map((_,i)=>i).sort((a,b)=>fx[a]-fx[b]);sx=idx.map(i=>sx[i]);fx=idx.map(i=>fx[i]);
    if(Math.abs(fx[n]-fx[0])<1e-9*(1+Math.abs(fx[0])))break;
    const c=new Array(n).fill(0);for(let i=0;i<n;i++)for(let j=0;j<n;j++)c[j]+=sx[i][j]/n;
    const at=k=>c.map((v,j)=>v+k*(sx[n][j]-v));
    const r=at(-1),fr=f(r);
    if(fr<fx[0]){const e=at(-2),fe=f(e);if(fe<fr){sx[n]=e;fx[n]=fe;}else{sx[n]=r;fx[n]=fr;}}
    else if(fr<fx[n-1]){sx[n]=r;fx[n]=fr;}
    else{const k=at(fr<fx[n]?-0.5:0.5),fk=f(k);
      if(fk<Math.min(fr,fx[n])){sx[n]=k;fx[n]=fk;}
      else for(let i=1;i<=n;i++){sx[i]=sx[i].map((v,j)=>sx[0][j]+0.5*(v-sx[0][j]));fx[i]=f(sx[i]);}}}
  let b=0;for(let i=1;i<=n;i++)if(fx[i]<fx[b])b=i;return{x:sx[b],f:fx[b]};}
function fitFlyby(t,f,c){
  const n=t.length,st=Math.max(1,Math.floor(n/80)),tt=[],ff=[];for(let i=0;i<n;i+=st){tt.push(t[i]);ff.push(f[i]);}
  const fs=ff.slice().sort((a,b)=>a-b),fmed=fs[fs.length>>1],tmed=tt[tt.length>>1];
  const lo=[10,50,tt[0]-120,fs[0]*0.6],hi=[Math.min(250,0.89*c),15000,tt[tt.length-1]+30,fs[fs.length-1]*1.4];
  const cost=p=>{let pen=0;const q=p.map((v,i)=>{if(v<lo[i]){pen+=(lo[i]-v)/(hi[i]-lo[i]);return lo[i];}if(v>hi[i]){pen+=(v-hi[i])/(hi[i]-lo[i]);return hi[i];}return v;});
    let s=0;for(let i=0;i<tt.length;i++){const r=flyby(tt[i],q[0],q[1],q[2],q[3],c)-ff[i];s+=2*(Math.sqrt(1+r*r)-1);}return s*(1+pen)+pen*1e3;};
  let best=null;
  for(const v of[50,100,170])for(const d of[800,3000,7000]){const r=nelderMead(cost,[v,d,tmed-d/c,fmed],[20,500,5,2],400);if(!best||r.f<best.f)best=r;}
  const p=best.x.map((v,i)=>Math.min(hi[i],Math.max(lo[i],v)));let s2=0;
  for(let i=0;i<n;i++){const r=flyby(t[i],p[0],p[1],p[2],p[3],c)-f[i];s2+=r*r;}
  return{v:p[0],d:p[1],tc:p[2],f0:p[3],rmse:Math.sqrt(s2/n),uCpa:p[2]+p[1]/c};
}
/* Faixa alta: a crista de um jato some atrás de fala e estalos e o rastreador a devolve em pedaços.
   Cada pedaço vira semente de um ajuste do modelo de sobrevoo direto no mapa de contraste; a curva
   ajustada recolhe os picos ao longo de toda a gravação. */
function modelRidges(sp,thrC,c,seeds,have){
  const{S,frames,nb,binHz,hopS,t0,sc}=sp,fl=Math.round(6*sc/binHz),k0=fl+3,k1=nb-fl-3,C=new Float32Array(frames*nb);
  for(let f=0;f<frames;f++){const b=f*nb;for(let k=k0;k<k1;k++){let fa=0;for(let j=-2;j<=2;j++)fa+=S[b+k-fl+j]+S[b+k+fl+j];C[b+k]=Math.max(0,Math.min(15,S[b+k]-fa/10));}}
  const tf=f=>t0+f*hopS,fmin=sp.lo,fmax=sp.hi,winS=2*t0;
  const score=(p,w)=>{let s=0;for(let f=0;f<frames;f++){const fm=flyby(tf(f),p[0],p[1],p[2],p[3],c);if(!(fm>fmin&&fm<fmax))continue;const k=Math.round(fm/binHz);if(k<k0+w||k>=k1-w)continue;
      let m=0;for(let j=-w;j<=w;j++)if(C[f*nb+k+j]>m)m=C[f*nb+k+j];s+=m;}return s;};
  const lo=[20,80,-200,fmin*0.7],hi=[Math.min(250,0.89*c),8000,sp.dur+200,fmax*1.3];
  const cost=w=>p=>{let pen=0;const q=p.map((v,i)=>{if(v<lo[i]){pen+=(lo[i]-v)/(hi[i]-lo[i]);return lo[i];}if(v>hi[i]){pen+=(v-hi[i])/(hi[i]-lo[i]);return hi[i];}return v;});return-score(q,w)*(1-Math.min(0.9,pen))+pen*1e3;};
  const out=[],B=Math.round(3/hopS),nbk=Math.ceil(frames/B);
  seeds=seeds.slice().sort((a,b)=>b.pts.length-a.pts.length).slice(0,8);
  for(const tr of seeds){const n=tr.pts.length,fs0=tr.pts[0].f,fs1=tr.pts[n-1].f,fm=(fs0+fs1)/2,tm=tf(tr.pts[n>>1].i);
    if(fs1>fs0+3*binHz)continue;
    let best=null;
    for(const fr of[0.87,1,1.15])for(const dt of[-15,0,15])for(const v of[60,110])for(const d of[400,1500]){
      const r=nelderMead(cost(4),[v,d,tm+dt-d/c,fm*fr],[15,300,4,0.02*fm],150);if(!best||r.f<best.f)best=r;}
    best=nelderMead(cost(1),best.x,[5,80,1,0.004*fm],300);
    let p=best.x.map((v,i)=>Math.min(hi[i],Math.max(lo[i],v))),pts=null;
    // cresce a partir da semente, um bloco de 3 s para cada lado por vez, reajustando o modelo a cada passo
    let ia=tr.pts[0].i,ib=tr.pts[n-1].i;const mid=Math.floor(tr.pts[n>>1].i/B);
    for(let it=0;it<24;it++){const hit=[];
      for(let f=Math.max(0,ia-B);f<Math.min(frames,ib+B+1);f++){const fmo=flyby(tf(f),p[0],p[1],p[2],p[3],c),k=Math.round(fmo/binHz);
        // onde a curva varre rápido, o pico se espalha pela janela: a tolerância acompanha
        const w=2+Math.ceil(0.35*Math.abs(flyby(tf(f)+0.5,p[0],p[1],p[2],p[3],c)-flyby(tf(f)-0.5,p[0],p[1],p[2],p[3],c))*winS/binHz);
        if(!(k>=k0+w&&k<k1-w))continue;
        let bk=-1,bv=thrC;for(let j=-w;j<=w;j++){const kk=k+j,v=C[f*nb+kk];if(v>=bv&&S[f*nb+kk]>S[f*nb+kk-1]&&S[f*nb+kk]>=S[f*nb+kk+1]){bv=v;bk=kk;}}
        if(bk<0)continue;const a=S[f*nb+bk-1],v=S[f*nb+bk],cc=S[f*nb+bk+1],dn=a-2*v+cc;hit.push({i:f,f:(bk+(dn<0?0.5*(a-cc)/dn:0))*binHz,c:bv});}
      // maior trecho contínuo em que blocos de 3 s têm ao menos 40% de quadros com pico
      const cnt=new Array(nbk).fill(0);hit.forEach(h=>cnt[Math.floor(h.i/B)]++);
      const on=i=>i>=0&&i<nbk&&cnt[i]>=0.4*B;let ba=mid,bb=mid;if(!on(mid))break;while(on(ba-1))ba--;while(on(bb+1))bb++;bb++;
      const sel=ba<0?[]:hit.filter(h=>h.i>=ba*B&&h.i<bb*B);
      if(sel.length<20||(pts&&sel.length<=pts.length))break;
      pts=sel;ia=pts[0].i;ib=pts[pts.length-1].i;const ft=fitFlyby(pts.map(h=>tf(h.i)),pts.map(h=>h.f),c);p=[ft.v,ft.d,ft.tc,ft.f0];}
    if(!pts||(pts[pts.length-1].i-pts[0].i)*hopS<12)continue;
    const t=pts.map(h=>tf(h.i)),f=pts.map(h=>h.f),fa=f[0],fb=f[f.length-1],fmn=(fa+fb)/2;
    if(fa-fb<0.03*fmn)continue;
    const fit=fitFlyby(t,f,c);if(!(fit.rmse<=Math.max(1.5,0.003*fmn)&&fit.v>=25&&fit.v<240))continue;
    const r={t,f,q:pts.reduce((s,h)=>s+h.c,0),flyby:true,fmean:fmn,fit};
    const at=(o,x)=>{let i=0;while(i<o.t.length-1&&o.t[i]<x)i++;return o.f[i];};
    const same=o=>{const a=Math.max(o.t[0],r.t[0]),b=Math.min(o.t[o.t.length-1],r.t[r.t.length-1]);return b-a>3&&Math.abs(at(o,(a+b)/2)/at(r,(a+b)/2)-1)<0.01;};
    const i=out.findIndex(same);if(i>=0){if(out[i].q<r.q)out[i]=r;continue;}
    for(let j=have.length-1;j>=0;j--)if(same(have[j])){if(have[j].q<r.q)have.splice(j,1);}
    if(!have.some(same))out.push(r);}
  return out;
}
function ridgesOf(sp,thr,c){
  const{S,frames,nb,binHz,hopS,t0,sc}=sp,fl=Math.round(6*sc/binHz),kmin=Math.max(fl+3,Math.ceil(sp.lo/binHz)),kmax=Math.min(nb-fl-3,Math.floor(sp.hi/binHz));
  const hr=hopS/0.25,gapMax=Math.round(sp.gap/hopS),active=[],done=[];thr+=sp.dthr;const thrC=thr-sp.cont,cap=sp.cont?90:30;
  const frags=[];
  const finish=tr=>{const span=(tr.pts[tr.pts.length-1].i-tr.pts[0].i)*hopS,dense=tr.pts.length>=0.5*span/hopS;if(span>=10&&dense)done.push(tr);else if(sp.cont&&span>=4&&dense)frags.push(tr);};
  for(let f=0;f<frames;f++){
    const b=f*nb,pk=[];
    for(let k=kmin;k<kmax;k++){const v=S[b+k];if(v<3||v<=S[b+k-1]||v<S[b+k+1])continue;
      let fa=0;for(let j=-2;j<=2;j++)fa+=S[b+k-fl+j]+S[b+k+fl+j];const ct=v-fa/10;if(ct<thrC)continue;
      const a=S[b+k-1],cc=S[b+k+1],dn=a-2*v+cc,off=dn<0?0.5*(a-cc)/dn:0;pk.push({f:(k+off)*binHz,c:ct,u:false});}
    pk.sort((p,q)=>q.c-p.c);if(pk.length>cap)pk.length=cap;
    active.sort((p,q)=>q.pts.length-p.pts.length);
    for(const tr of active){const gap=f-tr.last,pred=tr.f+tr.sl*gap,tol=sc*(1.2+0.35*gap*hr);let bi=-1,bd=tol;
      for(let i=0;i<pk.length;i++){if(pk[i].u)continue;const d=Math.abs(pk[i].f-pred);if(d<bd){bd=d;bi=i;}}
      if(bi>=0){const p=pk[bi];p.u=true;const s=(p.f-tr.f)/gap;tr.sl=Math.max(-2.5*sc*hr,Math.min(2.5*sc*hr,0.6*tr.sl+0.4*s));tr.f=p.f;tr.last=f;tr.pts.push({i:f,f:p.f,c:p.c});}}
    for(let i=active.length-1;i>=0;i--)if(f-active[i].last>gapMax){finish(active[i]);active.splice(i,1);}
    for(const p of pk)if(!p.u&&p.c>=thr+2)active.push({f:p.f,sl:0,last:f,pts:[{i:f,f:p.f,c:p.c}]});
  }
  active.forEach(finish);
  const ridges=[];
  for(const tr of done){const n=tr.pts.length,q=Math.max(3,Math.floor(n/5));
    const med=a=>{const s=a.map(p=>p.f).sort((x,y)=>x-y);return s[s.length>>1];};
    const fa=med(tr.pts.slice(0,q)),fb=med(tr.pts.slice(n-q)),fm=(fa+fb)/2;
    const t=tr.pts.map(p=>t0+p.i*hopS),f=tr.pts.map(p=>p.f),q0=tr.pts.reduce((s,p)=>s+p.c,0);
    const r={t,f,q:q0,flyby:false,fmean:fm};
    if(fa-fb>=Math.max(2,0.03*fm)){const fit=fitFlyby(t,f,c);if(fit.rmse<=Math.max(1.5,0.003*fm)&&fit.v>=25&&fit.v<240){r.flyby=true;r.fit=fit;}}
    ridges.push(r);}
  if(sp.cont)for(const r of modelRidges(sp,thrC,c,done.concat(frags),ridges))ridges.push(r);
  return ridges;
}
function detect(sps,thr,c){
  const ridges=[];for(const sp of sps)for(const r of ridgesOf(sp,thr,c))ridges.push(r);
  // agrupa harmônicos do mesmo sobrevoo
  const fly=ridges.filter(r=>r.flyby).sort((a,b)=>b.q-a.q),events=[];
  for(const r of fly){let hit=null;
    for(const e of events){const p=e.ridges[0],ov=Math.min(p.t[p.t.length-1],r.t[r.t.length-1])-Math.max(p.t[0],r.t[0]);
      const sh=Math.min(p.t[p.t.length-1]-p.t[0],r.t[r.t.length-1]-r.t[0]);
      if(ov>=0.5*sh&&Math.abs(p.fit.uCpa-r.fit.uCpa)<=8){hit=e;break;}}
    if(hit){hit.ridges.push(r);hit.q+=r.q;}else events.push({ridges:[r],q:r.q});}
  events.sort((a,b)=>b.q-a.q);const used=events.slice(0,4).sort((a,b)=>a.ridges[0].fit.uCpa-b.ridges[0].fit.uCpa);
  used.forEach((e,i)=>{e.idx=i;e.uCpa=e.ridges[0].fit.uCpa;
    e.fitR=e.ridges.slice(0,2).map(r=>{const st=Math.max(1,Math.ceil(r.t.length/40)),u=[],y=[];let fm=0;
      for(let k=0;k<r.t.length;k+=st){u.push(r.t[k]);y.push(Math.log(r.f[k]));fm+=r.f[k];}return{u,y,fmean:fm/u.length};});
    const p=e.ridges[0];e.w=Math.max(4,Math.min(e.fitR[0].u.length,(p.t[p.t.length-1]-p.t[0])/2));
    e.ridges.forEach(r=>r.ev=i);});
  return{ridges,events:used};
}

/* ---------- ADS-B: leitura ---------- */
function newRaw(){return{m:new Map(),baro:0,geom:0,n:0};}
function addPt(raw,id,t,lat,lon,alt,geom,gs){if(!isFinite(t)||!isFinite(lat)||!isFinite(lon)||!isFinite(alt)||Math.abs(lat)>90||Math.abs(lon)>180)return;
  id=String(id||"?").trim().toLowerCase();let a=raw.m.get(id);if(!a){a=[];raw.m.set(id,a);}a.push(gs===undefined?[t,lat,lon,alt]:[t,lat,lon,alt,gs]);raw.n++;geom?raw.geom++:raw.baro++;}
function parseTime(v){if(typeof v==="number")return v>1e11?v/1000:v;const s=String(v).trim();if(s==="")return NaN;
  if(/^-?\d+(\.\d+)?$/.test(s)){const n=+s;return n>1e11?n/1000:n;}
  const d=Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s)?s:s.replace(" ","T")+"Z");return d/1000;}
const FT=0.3048;
function ingestJSON(o,raw){
  if(Array.isArray(o)){o.forEach(x=>ingestJSON(x,raw));return;}
  if(!o||typeof o!=="object")return;
  if(typeof o.body_utf8==="string"){try{ingestJSON(JSON.parse(o.body_utf8),raw);}catch(e){}return;}
  if(Array.isArray(o.trace)&&isFinite(o.timestamp)){for(const p of o.trace){if(!Array.isArray(p)||p.length<7||(p[6]&1)||p[3]==="ground")continue;
      let g=p.length>10&&typeof p[10]==="number"?p[10]:null,geom=true;if(g===null){g=p[3];geom=!!(p[6]&8);}
      if(typeof g==="number")addPt(raw,o.icao,o.timestamp+p[0],p[1],p[2],g*FT,geom);}return;}
  if(Array.isArray(o.path)&&o.icao24){for(const p of o.path)if(!p[5]&&p[3]!=null)addPt(raw,o.icao24,p[0],p[1],p[2],p[3],false);return;}
  if(Array.isArray(o.states)){for(const s of o.states){if(!Array.isArray(s)||s[8]||s[5]==null||s[6]==null)continue;const g=s[13]!=null?s[13]:s[7];
      if(g!=null)addPt(raw,s[0],s[3]!=null?s[3]:o.time,s[6],s[5],g,s[13]!=null);}return;}
  const ac=o.ac||o.aircraft;
  if(Array.isArray(ac)&&isFinite(o.now)){const now=o.now>1e11?o.now/1000:o.now;
    for(const a of ac){if(typeof a.lat!=="number"||a.alt_baro==="ground")continue;const g=typeof a.alt_geom==="number"?a.alt_geom:a.alt_baro;
      if(typeof g==="number"&&(a.seen_pos==null||a.seen_pos<=5))addPt(raw,a.hex,now-(a.seen_pos||0),a.lat,a.lon,g*FT,typeof a.alt_geom==="number");}}
}
function ingestCSV(txt,raw){
  const lines=txt.split(/\r?\n/).filter(l=>l.trim()!=="");if(lines.length<2)return;
  const sep=lines[0].includes(";")&&!lines[0].includes(",")?";":",";
  const cells=l=>l.split(sep).map(s=>s.trim().replace(/^"|"$/g,""));
  const hd=cells(lines[0]).map(s=>s.toLowerCase().replace(/^﻿/,""));
  const find=names=>{for(const n of names){const i=hd.indexOf(n);if(i>=0)return i;}return-1;};
  const ci=find(["track_id","icao24","icao","hex","callsign","id"]),ti=find(["timestamp_utc","time","timestamp","lastposupdate","time_position","utc"]);
  const la=find(["latitude_deg","lat","latitude"]),lo=find(["longitude_deg","lon","lng","longitude"]);
  const gm=find(["height_ellipsoid_m","geoaltitude","geo_altitude","alt_geom_m","altitude_m"]),gf=find(["alt_geom","alt_geom_ft","geoaltitude_ft"]);
  const bm=find(["baroaltitude","baro_altitude","alt_baro_m","altitude"]),bf=find(["alt_baro","altitude_ft","alt_ft"]),og=find(["onground","on_ground"]);
  if(ti<0||la<0||lo<0)throw new Error("CSV sem colunas de tempo/latitude/longitude reconhecidas.");
  for(let i=1;i<lines.length;i++){const c=cells(lines[i]);if(og>=0&&/^(true|1)$/i.test(c[og]))continue;
    let alt=NaN,geom=false;const num=j=>j>=0&&c[j]!==""&&c[j]!=null?+c[j]:NaN;
    if(isFinite(num(gm))){alt=num(gm);geom=true;}else if(isFinite(num(gf))){alt=num(gf)*FT;geom=true;}else if(isFinite(num(bm)))alt=num(bm);else if(isFinite(num(bf)))alt=num(bf)*FT;
    addPt(raw,ci>=0?c[ci]:"trk",parseTime(c[ti]),+c[la],+c[lo],alt,geom);}
}
async function readAdsbFiles(files){
  const raw=newRaw();
  for(const f of files){let buf=new Uint8Array(await f.arrayBuffer());
    if(buf[0]===0x1f&&buf[1]===0x8b){if(typeof DecompressionStream==="undefined")throw new Error("Este navegador não descompacta gzip; descompacte "+f.name+" antes.");
      buf=new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());}
    const txt=new TextDecoder().decode(buf),h=txt.trimStart()[0];
    if(h==="{"||h==="["){let o;try{o=JSON.parse(txt);ingestJSON(o,raw);}catch(e){for(const l of txt.split(/\r?\n/)){if(!l.trim())continue;try{ingestJSON(JSON.parse(l),raw);}catch(e2){}}}}
    else ingestCSV(txt,raw);}
  return raw;
}

/* ---------- ADS-B: histórico (heatmap do readsb/tar1090) ----------
   Arquivo de meia hora com o mundo inteiro: blocos de 4 int32. Um bloco com o número mágico abre cada
   fatia de 30 s e traz o horário; os seguintes são hex, lat*1e6, lon*1e6 e (altitude baro/25 ft | gs*10 kt<<16). */
const HEAT_MAGIC=0x0e7f7c9d;
function ingestHeat(buf,box,raw){
  const n=(buf.byteLength>>4)<<2,p=new Int32Array(buf,0,n),u=new Uint32Array(buf,0,n);let t=NaN;
  for(let i=0;i<n;i+=4){
    if(p[i]===HEAT_MAGIC){t=(u[i+1]*4294967296+u[i+2])/1000;continue;}
    const la=p[i+1];if(la>=1073741824||!isFinite(t))continue;
    const lat=la/1e6,lon=p[i+2]/1e6;if(lat<box[0]||lat>box[2]||lon<box[1]||lon>box[3])continue;
    let alt=p[i+3]&65535;if(alt&32768)alt-=65536;if(alt===-123)continue;
    const gs=p[i+3]>>16;
    addPt(raw,(p[i]&0x1000000?"~":"")+(p[i]&0xffffff).toString(16).padStart(6,"0"),t,lat,lon,alt*25*FT,false,gs<0?NaN:gs*0.0514444);}
  raw.heat=true;
}
function heatSlots(tA,tB){const out=[];for(let s=Math.floor(tA/1800);s<=Math.floor(tB/1800);s++){const d=new Date(s*1800e3),z=v=>String(v).padStart(2,"0");
    out.push({path:`${d.getUTCFullYear()}/${z(d.getUTCMonth()+1)}/${z(d.getUTCDate())}/heatmap/${z(d.getUTCHours()*2+(d.getUTCMinutes()>=30?1:0))}.bin.ttf`,t0:s*1800,t1:(s+1)*1800});}return out;}
/* geom = a*baro + b (metros), ajustado em aeronaves que informam as duas altitudes. */
function baroFit(o){const ac=o&&(o.ac||o.aircraft),x=[],y=[];if(!Array.isArray(ac))return null;
  for(const a of ac)if(typeof a.alt_baro==="number"&&typeof a.alt_geom==="number"&&a.alt_baro>500){x.push(a.alt_baro*FT);y.push(a.alt_geom*FT);}
  if(x.length<6)return null;const n=x.length,mx=x.reduce((s,v)=>s+v,0)/n,my=y.reduce((s,v)=>s+v,0)/n;let sxx=0,sxy=0;
  for(let i=0;i<n;i++){sxx+=(x[i]-mx)**2;sxy+=(x[i]-mx)*(y[i]-my);}
  const a=sxx>1e5?Math.max(0.9,Math.min(1.15,sxy/sxx)):1;return{a,b:my-a*mx,n};}
/* No heatmap a posição de cada fatia é a do primeiro ponto do rastro depois do horário da fatia: fica
   de 0 a ~15 s adiantada. A velocidade de solo informada dá o tempo real entre pontos; o deslocamento
   absoluto vem do ponto menos adiantado da vizinhança. */
function prepRaw(raw,P){
  if(!raw.heat)return;const fit=P.baro||{a:1,b:0};
  for(const[id,arr]of raw.m){arr.sort((a,b)=>a[0]-b[0]);const n=arr.length,T=new Float64Array(n);
    for(const p of arr)p[3]=fit.a*p[3]+fit.b;
    for(let i=1;i<n;i++){const a=arr[i-1],b=arr[i],dt=b[0]-a[0],g=(a[4]+b[4])/2;let d=dt;
      if(dt<=45&&g>20){const e=haversine([a[1],a[2]],[b[1],b[2]])/g;if(Math.abs(e-dt)<=20)d=e;}
      T[i]=T[i-1]+d;}
    const o=new Float64Array(n);for(let i=0;i<n;i++){let m=-1e30;for(let j=Math.max(0,i-3);j<=Math.min(n-1,i+3);j++)if(Math.abs(arr[j][0]-arr[i][0])<=100)m=Math.max(m,arr[j][0]-T[j]);o[i]=m;}
    const nt=new Float64Array(n);for(let i=0;i<n;i++){let s=0,c=0;for(let j=Math.max(0,i-2);j<=Math.min(n-1,i+2);j++)if(Math.abs(arr[j][0]-arr[i][0])<=70){s+=o[j];c++;}nt[i]=T[i]+s/c;}
    for(let i=0;i<n;i++)arr[i][0]=nt[i];}
  raw.heat=false;raw.sparse=true;
}

/* ---------- horário da gravação a partir do arquivo ----------
   meta: {name, date (metadado, UTC), durationMs, modifiedMs}; local(y,m,d,H,M,S) converte hora local em epoch (s).
   Nome com data e hora (gravadores Android: início, ao segundo) vale mais que o metadado, que o Android
   escreve ao fechar o arquivo (fim da gravação + alguns segundos). Devolve {t, U, src} ou null. */
function guessStart(meta,local){
  const dur=(meta.durationMs||0)/1000;let md=NaN;
  const x=/^(\d{4})-?(\d\d)-?(\d\d)[T ]?(\d\d):?(\d\d):?(\d\d)/.exec(meta.date||"");
  if(x&&+x[1]>=2005)md=Date.UTC(+x[1],+x[2]-1,+x[3],+x[4],+x[5],+x[6])/1000;
  const nm=String(meta.name||""),ok=(mo,d,H,M,S)=>mo>=1&&mo<=12&&d>=1&&d<=31&&H<24&&M<60&&S<60;
  let c=/(?:^|\D)(20\d\d)[-_. ]?(\d\d)[-_. ]?(\d\d)[-_ T.]{0,3}(\d\d)[-_.:h]?(\d\d)[-_.:m]?(\d\d)(?!\d)/.exec(nm);
  if(!c){c=/(?:^|\D)(\d\d)(\d\d)(\d\d)[-_ ](\d\d)(\d\d)(\d\d)(?!\d)/.exec(nm);if(c)c[1]="20"+c[1];}
  if(c&&ok(+c[2],+c[3],+c[4],+c[5],+c[6])){let t=local(+c[1],+c[2],+c[3],+c[4],+c[5],+c[6]);
    if(!isFinite(md))return{t,U:8,src:"nome do arquivo"};
    // o metadado está em UTC: corrige o fuso do nome e confere se os dois contam a mesma história
    t+=Math.round((md-dur-t)/900)*900;if(Math.abs(md-dur-t)<=300)return{t,U:8,src:"nome do arquivo"};}
  if(isFinite(md))return{t:md-dur-6,U:25,src:"metadados do arquivo"};
  if(meta.modifiedMs>0)return{t:meta.modifiedMs/1000-dur-6,U:30,src:"data de modificação do arquivo"};
  return null;
}

/* ---------- trilhas no referencial local ---------- */
function buildTracks(raw,P){
  const enu=makeEnu(P.lat0,P.lon0,P.alt+1.5),out=[],tA=P.T0-P.U-240,tB=P.T0+P.dur+P.U+240,lim=P.R+P.rng+15000,gap=raw.sparse?Math.max(P.gap,75):P.gap;
  for(const[id,arr]of raw.m){
    const pts=arr.filter(p=>p[0]>=tA&&p[0]<=tB).sort((a,b)=>a[0]-b[0]);if(pts.length<4)continue;
    const seg=[];let cur=[];
    const close=()=>{if(cur.length>=4&&cur[cur.length-1][0]-cur[0][0]>=10)seg.push(cur);cur=[];};
    for(const p of pts){if(cur.length){const d=p[0]-cur[cur.length-1][0];if(d<=0)continue;if(d>gap)close();}cur.push(p);}close();
    seg.forEach((s,si)=>{
      const E=s.map(p=>enu(p[1],p[2],p[3]));if(!E.some(e=>Math.hypot(e[0],e[1])<lim))return;
      const t0=s[0][0],n=Math.floor((s[s.length-1][0]-t0)/0.5)+1;if(n<20)return;
      const X=[new Float64Array(n),new Float64Array(n),new Float64Array(n)],t=new Float64Array(n);let j=0;
      // amostragem esparsa (histórico de 30 s): Hermite cúbico com a velocidade de solo informada nas tangentes
      const sparse=(s[s.length-1][0]-t0)/(s.length-1)>12,M=sparse?s.map((p,i)=>{const a=Math.max(0,i-1),b=Math.min(s.length-1,i+1),dt=s[b][0]-s[a][0];
        const m=[(E[b][0]-E[a][0])/dt,(E[b][1]-E[a][1])/dt,(E[b][2]-E[a][2])/dt],h=Math.hypot(m[0],m[1]);
        if(p[4]>20&&h>1){m[0]*=p[4]/h;m[1]*=p[4]/h;}return m;}):null;
      for(let i=0;i<n;i++){const tt=t0+i*0.5;while(j<s.length-2&&s[j+1][0]<tt)j++;const h=s[j+1][0]-s[j][0],a=(tt-s[j][0])/h;
        if(sparse){const a2=a*a,a3=a2*a,h00=2*a3-3*a2+1,h10=a3-2*a2+a,h01=-2*a3+3*a2,h11=a3-a2;
          for(let k=0;k<3;k++)X[k][i]=h00*E[j][k]+h10*h*M[j][k]+h01*E[j+1][k]+h11*h*M[j+1][k];}
        else for(let k=0;k<3;k++)X[k][i]=E[j][k]+a*(E[j+1][k]-E[j][k]);t[i]=tt-P.T0;}
      const sm=x=>{const y=new Float64Array(n);for(let i=0;i<n;i++){const w=Math.min(4,i,n-1-i);let a=0;for(let q=i-w;q<=i+w;q++)a+=x[q];y[i]=a/(2*w+1);}return y;};
      const Pp=X.map(x=>sm(sm(x))),V=Pp.map(x=>{const v=new Float64Array(n);for(let i=0;i<n;i++){const a=Math.max(0,i-4),b=Math.min(n-1,i+4);v[i]=(x[b]-x[a])/((b-a)*0.5);}return v;});
      let vmax=0,x0=1e30,x1=-1e30,y0=1e30,y1=-1e30;
      for(let i=0;i<n;i++){vmax=Math.max(vmax,Math.hypot(V[0][i],V[1][i],V[2][i]));x0=Math.min(x0,Pp[0][i]);x1=Math.max(x1,Pp[0][i]);y0=Math.min(y0,Pp[1][i]);y1=Math.max(y1,Pp[1][i]);}
      if(vmax>=0.9*P.c)return;
      out.push({id:seg.length>1?id+"·"+(si+1):id,n,t,e:Pp[0],nn:Pp[1],u:Pp[2],ve:V[0],vn:V[1],vu:V[2],cx:(x0+x1)/2,cy:(y0+y1)/2,br:Math.hypot(x1-x0,y1-y0)/2,
        ta:new Float64Array(n),lr:new Float64Array(n),taCpa:0});
    });
  }
  return out;
}

/* ---------- casamento ---------- */
function makeSolver(tracks,events,P){
  const c=P.c,RE=6371000,LAPSE=P.lapse===undefined?0.0065:P.lapse,TK=273.15*(c/331.3)**2;
  function prep(T,x,y,z){
    if(Math.hypot(T.cx-x,T.cy-y)-T.br>P.rng)return false;
    let mr=1e30,jm=0;const{n,e,nn,u,ve,vn,vu,t,ta,lr}=T;
    for(let j=0;j<n;j++){const rx=e[j]-x,ry=nn[j]-y,rz=u[j]-z,R=Math.sqrt(rx*rx+ry*ry+rz*rz)+1e-6,rr=(rx*ve[j]+ry*vn[j]+rz*vu[j])/R;
      // o Doppler se define onde o som é emitido: usa a velocidade do som na altitude do avião (gradiente padrão)
      const cs=LAPSE?c*Math.sqrt(Math.max(0.7,1-LAPSE*Math.max(0,u[j]-z)/TK)):c;
      ta[j]=t[j]+2*R/(c+cs);lr[j]=-Math.log(1+rr/cs);if(R<mr){mr=R;jm=j;}}
    if(mr>P.rng)return false;T.taCpa=ta[jm];T.minR=mr;return true;
  }
  function evalRidge(T,r,tau){
    const ta=T.ta,lr=T.lr,n=T.n,u=r.u,y=r.y,L=u.length,a0=ta[0],a1=ta[n-1];
    if(u[L-1]+tau<a0||u[0]+tau>a1)return null;
    let lo=0,hi=n-1;const x0=Math.max(a0,u[0]+tau);while(hi-lo>1){const m=(lo+hi)>>1;if(ta[m]<=x0)lo=m;else hi=m;}
    let j=lo,s=0,s2=0,m=0;
    for(let i=0;i<L;i++){const x=u[i]+tau;if(x<a0||x>a1)continue;while(j<n-2&&ta[j+1]<x)j++;
      const v=lr[j]+(lr[j+1]-lr[j])*(x-ta[j])/(ta[j+1]-ta[j]),d=y[i]-v;s+=d;s2+=d*d;m++;}
    if(m<Math.max(8,0.7*L))return null;const mu=s/m;return{rms:Math.sqrt(Math.max(0,s2/m-mu*mu))*Math.min(r.fmean,FREF),f0:Math.exp(mu),m};
  }
  function evalEvent(T,ev,tau){const a=evalRidge(T,ev.fitR[0],tau);if(!a)return Infinity;let s=a.rms*a.rms*a.m,m=a.m;
    if(ev.fitR[1]){const b=evalRidge(T,ev.fitR[1],tau);if(b){s+=b.rms*b.rms*b.m;m+=b.m;}}return Math.sqrt(s/m);}
  function bestTau(T,ev){const t0=T.taCpa-ev.uCpa,lo=Math.max(-P.U,t0-10),hi=Math.min(P.U,t0+10);if(lo>hi)return null;
    let bt=lo,br=Infinity;for(let t=lo;t<=hi+1e-9;t+=0.5){const r=evalEvent(T,ev,t);if(r<br){br=r;bt=t;}}
    if(!isFinite(br))return null;
    for(const st of[0.2,0.08,0.03])for(const sg of[-1,1])for(let k=1;k<=2;k++){const t=Math.max(-P.U,Math.min(P.U,bt+sg*st));const r=evalEvent(T,ev,t);if(r<br){br=r;bt=t;}else break;}
    return{rms:br,tau:bt};}
  const nullChi=events.reduce((s,e)=>s+e.w*CAP*CAP,0);
  function evalPoint(x,y,tol,strict){
    const z=-(x*x+y*y)/(2*RE),opts=events.map(()=>[]);
    for(let k=0;k<tracks.length;k++){const T=tracks[k];if(!prep(T,x,y,z))continue;
      for(let e=0;e<events.length;e++){const b=bestTau(T,events[e]);if(b&&b.rms<CAP)opts[e].push({k,tau:b.tau,rms:b.rms});}}
    let best={chi:nullChi,as:[],tau:0};
    for(const o of opts){o.sort((a,b)=>a.rms-b.rms);if(o.length>3)o.length=3;}
    const E=events.length,pick=new Array(E).fill(-1);
    const rec=e=>{
      if(e===E){const as=[];let tmin=1e9,tmax=-1e9;for(let i=0;i<E;i++)if(pick[i]>=0){const o=opts[i][pick[i]];as.push({e:i,k:o.k,tau:o.tau,rms:o.rms});tmin=Math.min(tmin,o.tau);tmax=Math.max(tmax,o.tau);}
        if(!as.length||tmax-tmin>tol)return;let tc=as.reduce((s,a)=>s+a.tau,0)/as.length,rs=as.map(a=>a.rms);
        if(strict&&as.length>1){let bs=Infinity,bt=tc,br=rs;for(const d of[-0.4,-0.2,-0.1,0,0.1,0.2,0.4]){const r=as.map(a=>evalEvent(tracks[a.k],events[a.e],tc+d));
            const s=r.reduce((q,v,i)=>q+events[as[i].e].w*v*v,0);if(s<bs){bs=s;bt=tc+d;br=r;}}
          if(!isFinite(bs))return;tc=bt;rs=br;}
        let chi=nullChi;as.forEach((a,i)=>{const r=Math.min(rs[i],CAP);chi-=events[a.e].w*(CAP*CAP-r*r);a.rms=rs[i];});
        if(chi<best.chi)best={chi,as:as.map(a=>({...a})),tau:tc};return;}
      pick[e]=-1;rec(e+1);for(let i=0;i<opts[e].length;i++){pick[e]=i;rec(e+1);}pick[e]=-1;};
    rec(0);return best;
  }
  function curves(x,y,as,tau){const z=-(x*x+y*y)/(2*RE),out=[];
    for(const a of as){const T=tracks[a.k],ev=events[a.e];if(!prep(T,x,y,z))continue;
      ev.ridges.forEach((r,ri)=>{const fr={u:[],y:[],fmean:r.fmean};const st=Math.max(1,Math.ceil(r.t.length/60));for(let i=0;i<r.t.length;i+=st){fr.u.push(r.t[i]);fr.y.push(Math.log(r.f[i]));}
        const res=evalRidge(T,fr,tau);if(!res)return;const pts=[];
        for(let u=r.t[0]-12;u<=r.t[r.t.length-1]+12;u+=0.5){const xx=u+tau;if(xx<T.ta[0]||xx>T.ta[T.n-1])continue;let lo=0,hi=T.n-1;while(hi-lo>1){const m=(lo+hi)>>1;if(T.ta[m]<=xx)lo=m;else hi=m;}
          const v=T.lr[lo]+(T.lr[lo+1]-T.lr[lo])*(xx-T.ta[lo])/(T.ta[lo+1]-T.ta[lo]);pts.push([u,res.f0*Math.exp(v)]);}
        out.push({ev:a.e,pts});});}
    return out;}
  return{evalPoint,curves,nullChi};
}

async function locate(tracks,events,P){
  const sol=makeSolver(tracks,events,P),s0=Math.max(P.R/50,250),pts=[],cs=P.c;
  const nG=Math.ceil(P.R/s0);let cnt=0;const total=(2*nG+1)**2;
  for(let iy=-nG;iy<=nG;iy++){for(let ix=-nG;ix<=nG;ix++){const x=ix*s0,y=iy*s0;if(x*x+y*y>P.R*P.R)continue;
      const r=sol.evalPoint(x,y,2+1.5*s0/cs,false);pts.push({x,y,s:s0,chi:r.chi,n:r.as.length});}
    cnt+=2*nG+1;if(iy%4===0){setStatus(`Busca na grade: ${Math.round(100*cnt/total)}%`);await tick();}}
  const hits=pts.filter(p=>p.chi<sol.nullChi-1e-9).sort((a,b)=>a.chi-b.chi);
  if(!hits.length)return{pts,cands:[],sol,s0,sigma:1};
  // nível 1
  const s1=s0/5,seen=new Set(),l1=[];let i1=0;
  for(const h of hits.slice(0,30)){for(let iy=-5;iy<=5;iy++)for(let ix=-5;ix<=5;ix++){const x=h.x+ix*s1,y=h.y+iy*s1,key=Math.round(x/s1)+","+Math.round(y/s1);
      if(seen.has(key)||x*x+y*y>P.R*P.R*1.05)continue;seen.add(key);const r=sol.evalPoint(x,y,1+1.5*s1/cs,false);const p={x,y,s:s1,chi:r.chi,n:r.as.length};l1.push(p);pts.push(p);}
    setStatus(`Refinamento: ${Math.round(100*(++i1)/Math.min(30,hits.length))}%`);await tick();}
  l1.sort((a,b)=>a.chi-b.chi);const centers=[];
  for(const p of l1){if(p.chi>=sol.nullChi)break;if(centers.every(q=>Math.hypot(q.x-p.x,q.y-p.y)>=0.8*s0))centers.push(p);if(centers.length>=8)break;}
  // nível 2 (relógio comum estrito)
  const s2=s0/25,patches=[];
  for(const ce of centers){const cells=[];let best=null;
    for(let iy=-10;iy<=10;iy++)for(let ix=-10;ix<=10;ix++){const x=ce.x+ix*s2,y=ce.y+iy*s2,r=sol.evalPoint(x,y,1.0,true);const p={x,y,s:s2,chi:r.chi,n:r.as.length};cells.push(p);pts.push(p);
      if(!best||r.chi<best.chi)best={x,y,chi:r.chi,as:r.as,tau:r.tau};}
    patches.push({cells,best});setStatus("Refinamento fino…");await tick();}
  const g=patches.reduce((a,b)=>a.best.chi<b.best.chi?a:b).best;
  const wsum=g.as.reduce((s,a)=>s+events[a.e].w,0),rb=Math.sqrt(g.as.reduce((s,a)=>s+events[a.e].w*a.rms*a.rms,0)/Math.max(1e-9,wsum));
  const fm=Math.max(...g.as.map(a=>events[a.e].fitR[0].fmean)),sigma=Math.max(0.7,rb,SYS*Math.min(fm,FREF));let tot=0;
  // raio que contém 90% da verossimilhança na grade grossa inteira: inclui o ponto espelhado e outros aviões plausíveis
  const l0=pts.filter(p=>p.s===s0),m0=Math.min(...l0.map(p=>p.chi)),d0=l0.map(p=>[Math.hypot(p.x-g.x,p.y-g.y),Math.exp(-(p.chi-m0)/(2*sigma*sigma))]).sort((a,b)=>a[0]-b[0]);
  const w0=d0.reduce((s,d)=>s+d[1],0);let acc0=0,r90=s0/2;for(const d of d0){acc0+=d[1];r90=Math.max(r90,d[0]);if(acc0>=0.9*w0)break;}
  for(const p of patches){p.L=p.cells.map(c=>Math.exp(-(c.chi-g.chi)/(2*sigma*sigma)));p.mass=p.L.reduce((a,b)=>a+b,0);tot+=p.mass;}
  let cands=patches.filter(p=>p.best.as.length).map(p=>{const srt=p.L.slice().sort((a,b)=>b-a);let acc=0,k=0;while(k<srt.length&&acc<0.9*p.mass)acc+=srt[k++];
    const ll=enuToLL(p.best.x,p.best.y,P.lat0,P.lon0);
    return{x:p.best.x,y:p.best.y,lat:ll[0],lon:ll[1],share:p.mass/tot,r90:Math.max(s2,Math.sqrt(k*s2*s2/Math.PI)),as:p.best.as,tau:p.best.tau,
      rms:Math.sqrt(p.best.as.reduce((s,a)=>s+a.rms*a.rms,0)/p.best.as.length),chi:p.best.chi};}).sort((a,b)=>b.share-a.share);
  cands=cands.filter((c,i)=>i===0||c.share>=0.005).slice(0,5);
  return{pts,cands,sol,s0,sigma,chiMin:g.chi,r90};
}

