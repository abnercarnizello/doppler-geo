/* Doppler Geo engine: espectrograma, deteccao de curvas de Doppler, leitura ADS-B e
   busca de localizacao. Extraido do artifact Doppler Geo; metodo do Argelius Doppler Lab (MIT).
   Requer globais setStatus(texto) e tick() definidas pela pagina. */
"use strict";
const CAP=2.0;            // resíduo máximo, em % da frequência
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

async function spectrogram(x,fs,maxHz){
  const N=8192,dur=x.length/fs,hop=Math.round((dur>900?0.5:0.25)*fs);
  const frames=Math.floor((x.length-N)/hop)+1; if(frames<40)throw new Error("Gravação curta demais: são necessários ao menos ~15 s.");
  const binHz=fs/N,nb=Math.min(N/2,Math.floor(maxHz/binHz)+16),S=new Float32Array(frames*nb);
  const fft=makeFFT(N),re=new Float64Array(N),im=new Float64Array(N),w=new Float64Array(N);
  for(let i=0;i<N;i++)w[i]=0.5-0.5*Math.cos(2*Math.PI*i/N);
  for(let f=0;f<frames;f++){const o=f*hop;for(let i=0;i<N;i++){re[i]=x[o+i]*w[i];im[i]=0;}
    fft(re,im);const b=f*nb;for(let k=0;k<nb;k++)S[b+k]=10*Math.log10(re[k]*re[k]+im[k]*im[k]+1e-12);
    if(f%150===0){setStatus(`Espectrograma: ${Math.round(100*f/frames)}%`);await tick();}}
  const col=new Float32Array(frames);
  for(let k=0;k<nb;k++){for(let f=0;f<frames;f++)col[f]=S[f*nb+k];col.sort();const med=col[frames>>1];for(let f=0;f<frames;f++)S[f*nb+k]-=med;}
  return{S,frames,nb,binHz,hopS:hop/fs,t0:N/2/fs,dur,fs};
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
function detect(sp,thr,maxHz,c){
  // Programação dinâmica local em frequência logarítmica: acha os trechos de tom mais fortes e
  // contínuos (inclinação limitada), mesmo com falhas curtas, em qualquer faixa de 30 Hz a maxHz.
  const{S,frames,nb,binHz,hopS,t0}=sp,DL=0.0015,f0=30,f1=Math.min(maxHz,(nb-20)*binHz);
  const K=Math.floor(Math.log(f1/f0)/DL),W=5,bias=thr+2,pen=0.2;
  const C=new Float32Array(frames*K),kf=new Float32Array(K);
  for(let j=0;j<K;j++)kf[j]=f0*Math.exp(j*DL)/binHz;
  for(let f=0;f<frames;f++){const b=f*nb;for(let j=0;j<K;j++){const k=kf[j],k0=Math.floor(k),w=k-k0,v=S[b+k0]*(1-w)+S[b+k0+1]*w;
      const fk=Math.max(6/binHz,0.012*k);let fa=0;for(const m of[-1.15,-1,-0.85,0.85,1,1.15]){const kk=k+m*fk,q=Math.floor(kk);fa+=(q>0&&q<nb-1)?S[b+q]:0;}
      C[f*K+j]=Math.min(25,v-fa/6);}}
  const ridges=[],V=new Float32Array(K),Vn=new Float32Array(K),BP=new Int8Array(frames*K),ST=new Int32Array(K),STn=new Int32Array(K);
  for(let it=0;it<8;it++){
    V.fill(0);ST.fill(0);let best=0,bf=-1,bj=-1,bs=0;
    for(let f=0;f<frames;f++){
      for(let j=0;j<K;j++){let m=0,md=0;
        for(let d=-W;d<=W;d++){const q=j+d;if(q<0||q>=K)continue;const v=V[q]-pen*Math.abs(d);if(v>m){m=v;md=d;}}
        const v=m+C[f*K+j]-bias;
        if(v>0){Vn[j]=v;BP[f*K+j]=md;STn[j]=m>0?ST[j+md]:f;}else{Vn[j]=0;BP[f*K+j]=0;STn[j]=f;}
        if(Vn[j]>best){best=Vn[j];bf=f;bj=j;bs=STn[j];}}
      V.set(Vn);ST.set(STn);}
    if(bf<0)break;
    const path=[];for(let f=bf,j=bj;f>=bs&&j>=0&&j<K;f--){path.push([f,j]);j+=BP[f*K+j];}
    path.reverse();
    const span=(path[path.length-1][0]-path[0][0])*hopS;
    // mascara o trecho para a próxima iteração
    for(const[pf,pj]of path)for(let q=Math.max(0,pj-12);q<Math.min(K,pj+13);q++)C[pf*K+q]=-10;
    if(span<10||best<span/hopS*2)continue;
    const t=path.map(p=>t0+p[0]*hopS),fr=path.map(p=>f0*Math.exp(p[1]*DL));
    const n=fr.length,q3=Math.max(3,Math.floor(n/5)),med=a=>{const z=a.slice().sort((x,y)=>x-y);return z[z.length>>1];};
    const fa=med(fr.slice(0,q3)),fb=med(fr.slice(n-q3)),fm=(fa+fb)/2,r={t,f:fr,q:best,flyby:false,fmean:fm};
    if(fa-fb>=Math.max(2,0.03*fm)){const fit=fitFlyby(t,fr,c);if(fit.rmse<=0.01*fm+1&&fit.v>=15){r.flyby=true;r.fit=fit;}}
    ridges.push(r);
  }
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
function addPt(raw,id,t,lat,lon,alt,geom){if(!isFinite(t)||!isFinite(lat)||!isFinite(lon)||!isFinite(alt)||Math.abs(lat)>90||Math.abs(lon)>180)return;
  id=String(id||"?").trim().toLowerCase();let a=raw.m.get(id);if(!a){a=[];raw.m.set(id,a);}a.push([t,lat,lon,alt]);raw.n++;geom?raw.geom++:raw.baro++;}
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

/* ---------- trilhas no referencial local ---------- */
function buildTracks(raw,P){
  const enu=makeEnu(P.lat0,P.lon0,P.alt+1.5),out=[],tA=P.T0-P.U-240,tB=P.T0+P.dur+P.U+240,lim=P.R+P.rng+15000;
  for(const[id,arr]of raw.m){
    const pts=arr.filter(p=>p[0]>=tA&&p[0]<=tB).sort((a,b)=>a[0]-b[0]);if(pts.length<4)continue;
    const seg=[];let cur=[];
    const close=()=>{if(cur.length>=4&&cur[cur.length-1][0]-cur[0][0]>=10)seg.push(cur);cur=[];};
    for(const p of pts){if(cur.length){const d=p[0]-cur[cur.length-1][0];if(d<=0)continue;if(d>P.gap)close();}cur.push(p);}close();
    seg.forEach((s,si)=>{
      const E=s.map(p=>enu(p[1],p[2],p[3]));if(!E.some(e=>Math.hypot(e[0],e[1])<lim))return;
      const t0=s[0][0],n=Math.floor((s[s.length-1][0]-t0)/0.5)+1;if(n<20)return;
      const X=[new Float64Array(n),new Float64Array(n),new Float64Array(n)],t=new Float64Array(n);let j=0;
      for(let i=0;i<n;i++){const tt=t0+i*0.5;while(j<s.length-2&&s[j+1][0]<tt)j++;const a=(tt-s[j][0])/(s[j+1][0]-s[j][0]);
        for(let k=0;k<3;k++)X[k][i]=E[j][k]+a*(E[j+1][k]-E[j][k]);t[i]=tt-P.T0;}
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
  const c=P.c,RE=6371000;
  function prep(T,x,y,z){
    if(Math.hypot(T.cx-x,T.cy-y)-T.br>P.rng)return false;
    let mr=1e30,jm=0;const{n,e,nn,u,ve,vn,vu,t,ta,lr}=T;
    for(let j=0;j<n;j++){const rx=e[j]-x,ry=nn[j]-y,rz=u[j]-z,R=Math.sqrt(rx*rx+ry*ry+rz*rz)+1e-6,rr=(rx*ve[j]+ry*vn[j]+rz*vu[j])/R;
      ta[j]=t[j]+R/c;lr[j]=-Math.log(1+rr/c);if(R<mr){mr=R;jm=j;}}
    if(mr>P.rng)return false;T.taCpa=ta[jm];T.minR=mr;return true;
  }
  function evalRidge(T,r,tau){
    const ta=T.ta,lr=T.lr,n=T.n,u=r.u,y=r.y,L=u.length,a0=ta[0],a1=ta[n-1];
    if(u[L-1]+tau<a0||u[0]+tau>a1)return null;
    let lo=0,hi=n-1;const x0=Math.max(a0,u[0]+tau);while(hi-lo>1){const m=(lo+hi)>>1;if(ta[m]<=x0)lo=m;else hi=m;}
    let j=lo,s=0,s2=0,m=0;
    for(let i=0;i<L;i++){const x=u[i]+tau;if(x<a0||x>a1)continue;while(j<n-2&&ta[j+1]<x)j++;
      const v=lr[j]+(lr[j+1]-lr[j])*(x-ta[j])/(ta[j+1]-ta[j]),d=y[i]-v;s+=d;s2+=d*d;m++;}
    if(m<Math.max(8,0.7*L))return null;const mu=s/m;return{rms:Math.sqrt(Math.max(0,s2/m-mu*mu))*100,f0:Math.exp(mu),m};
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
  const sigma=Math.max(0.4,rb);let tot=0;
  for(const p of patches){p.L=p.cells.map(c=>Math.exp(-(c.chi-g.chi)/(2*sigma*sigma)));p.mass=p.L.reduce((a,b)=>a+b,0);tot+=p.mass;}
  let cands=patches.filter(p=>p.best.as.length).map(p=>{const srt=p.L.slice().sort((a,b)=>b-a);let acc=0,k=0;while(k<srt.length&&acc<0.9*p.mass)acc+=srt[k++];
    const ll=enuToLL(p.best.x,p.best.y,P.lat0,P.lon0);
    return{x:p.best.x,y:p.best.y,lat:ll[0],lon:ll[1],share:p.mass/tot,r90:Math.max(s2,Math.sqrt(k*s2*s2/Math.PI)),as:p.best.as,tau:p.best.tau,
      rms:Math.sqrt(p.best.as.reduce((s,a)=>s+a.rms*a.rms,0)/p.best.as.length),chi:p.best.chi};}).sort((a,b)=>b.share-a.share);
  cands=cands.filter((c,i)=>i===0||c.share>=0.005).slice(0,5);
  return{pts,cands,sol,s0,sigma,chiMin:g.chi};
}

