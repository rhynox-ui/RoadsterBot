// Drawing helpers. Every sticker is a function of t (0..1, one loop) that returns SVG.
const TAU=Math.PI*2, S=x=>Math.sin(x*TAU), C=x=>Math.cos(x*TAU), cl=(x,a=0,b=1)=>Math.max(a,Math.min(b,x));
const ease=x=>{x=cl(x);return x*x*(3-2*x)}, mix=(a,b,x)=>a+(b-a)*x;
const seg=(t,a,b)=>ease((t-a)/(b-a)); const bump=(t,a,b)=>t<a||t>b?0:Math.sin(Math.PI*(t-a)/(b-a));
const hit=t=>Math.pow(Math.abs(Math.sin(t*Math.PI)),.6); const R=(i)=>{const x=Math.sin(i*127.1+3.7)*43758.5;return x-Math.floor(x)};
const RED='#E82127',DRED='#A9131A',LRED='#FF5A5F',INK='#15161C',WHITE='#fff',SK='#2B2D38',GREEN='#22C55E',GOLD='#FFC629',CY='#7DE8FF',PINK='#FF6FA5';
const g=(tr,...c)=>`<g transform="${tr}">${c.join('')}</g>`;
const at=(x,y,r=0,s=1,sy)=>`translate(${x} ${y}) rotate(${r}) scale(${s} ${sy??s})`;
const p=(d,f='none',st=INK,w=9,x='')=>`<path d="${d}" fill="${f}" stroke="${st}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round" ${x}/>`;
const c=(x,y,r,f,st=INK,w=9,ex='')=>`<circle cx="${x}" cy="${y}" r="${Math.max(0,r)}" fill="${f}" stroke="${st}" stroke-width="${w}" ${ex}/>`;
const el=(x,y,rx,ry,f,st=INK,w=9,ex='')=>`<ellipse cx="${x}" cy="${y}" rx="${Math.max(0,rx)}" ry="${Math.max(0,ry)}" fill="${f}" stroke="${st}" stroke-width="${w}" ${ex}/>`;
const r=(x,y,w,h,rx,f,st=INK,sw=9,ex='')=>`<rect x="${x}" y="${y}" width="${Math.max(0,w)}" height="${Math.max(0,h)}" rx="${rx}" fill="${f}" stroke="${st}" stroke-width="${sw}" stroke-linejoin="round" ${ex}/>`;
const txt=(s,x,y,size,f=WHITE,o={})=>`<text x="${x}" y="${y}" font-family="${o.font||'Lucky'}" font-size="${size}" text-anchor="middle" fill="${f}" stroke="${o.st||INK}" stroke-width="${o.w??size*.2}" stroke-linejoin="round" paint-order="stroke" ${o.sp?`letter-spacing="${o.sp}"`:''} ${o.x||''}>${s}</text>`;
const star=(x,y,R1,f=GOLD,rot=0,n=5,k=.45,w=6)=>{let d='';for(let i=0;i<n*2;i++){const a=i/(n*2)*TAU-TAU/4+rot,q=i%2?R1*k:R1;d+=(i?'L':'M')+(x+Math.cos(a)*q).toFixed(1)+' '+(y+Math.sin(a)*q).toFixed(1)}return p(d+'Z',f,INK,w)};
const heart=(x,y,s,f=RED,w=7,rot=0)=>g(at(x,y,rot,s),p('M0 34C-60 -6 -44 -50 -18 -46C-6 -44 0 -32 0 -26C0 -32 6 -44 18 -46C44 -50 60 -6 0 34Z',f,INK,w/s),p('M-26 -30Q-34 -24 -30 -10','none','#fff',7,'opacity=".75"'));
const flame=(x,y,s,rot,t,ph=0)=>{const k=1+.14*S(t*4+ph),j=5*S(t*3+ph);return g(at(x,y,rot,s,s*k),p(`M-32 0C-46 -40 -18 -52 ${-16+j} -92C6 -76 8 -62 10 -50C16 -60 18 -66 ${20+j} -74C42 -40 44 -20 32 0Z`,'#FF7A1A',INK,8/s),p(`M-16 0C-22 -26 -4 -34 ${j/2} -54C16 -34 20 -18 14 0Z`,GOLD,'none',0))};
const puff=(x,y,q,o=1,f='#EDEFF5')=>`<g opacity="${cl(o)}">${c(x,y,q,f,INK,6)}</g>`;
const note=(x,y,rot,s=1)=>g(at(x,y,rot,s),r(-46,-25,92,50,7,'#3CCB72',INK,7),c(0,0,14,'#C9F7D9',INK,4),`<text x="0" y="8" font-family="Lucky" font-size="22" text-anchor="middle" fill="#0b5c2c">R</text>`);
const coin=(x,y,q,t,rot=0)=>{const w=Math.max(.12,Math.abs(C(t)));return g(at(x,y,rot),el(5,0,q*w,q,'#C98A00',INK,8),el(0,0,q*w,q,GOLD,INK,8),el(0,0,q*w*.74,q*.74,'none','#C98A00',5),g(`scale(${w} 1)`,`<text x="0" y="${q*.36}" font-family="Lucky" font-size="${q}" text-anchor="middle" fill="#7a4c00">R</text>`))};
const flag=(x,y,s,rot,t,ph=0)=>{let o='';const W=6,H=4,q=21,wv=i=>8*S(t*2-i/6+ph)*(i/W);for(let i=0;i<W;i++)for(let j=0;j<H;j++){const a=wv(i),b=wv(i+1);o+=`<path d="M${i*q} ${j*q+a}L${(i+1)*q+.6} ${j*q+b}V${(j+1)*q+b+.6}L${i*q} ${(j+1)*q+a+.6}Z" fill="${(i+j)%2?'#fff':INK}"/>`}let d='M0 '+wv(0);for(let i=1;i<=W;i++)d+=`L${i*q} ${wv(i)}`;for(let i=W;i>=0;i--)d+=`L${i*q} ${H*q+wv(i)}`;return g(at(x,y,rot,s),p('M0 -8V190','none',INK,17),p('M0 -8V190','none','#C9CDD8',7),o,p(d+'Z','none',INK,7))};

// ---- the racer ----
const EYE={
 open:(x,b=1)=>r(x-13,-24*b,26,48*b,13,WHITE,'none',0),
 happy:x=>p(`M${x-20} 10Q${x} -26 ${x+20} 10`,'none',WHITE,13), closed:x=>p(`M${x-20} -4Q${x} 18 ${x+20} -4`,'none',WHITE,12),
 line:x=>p(`M${x-18} 2H${x+18}`,'none',WHITE,12), x:x=>p(`M${x-15} -15L${x+15} 15M${x+15} -15L${x-15} 15`,'none','#FF8A8E',12),
 heart:x=>g(at(x,3,0,.66),`<path d="M0 34C-60 -6 -44 -50 -18 -46C-6 -44 0 -32 0 -26C0 -32 6 -44 18 -46C44 -50 60 -6 0 34Z" fill="${PINK}"/>`),
 money:x=>txt('$',x,24,62,GREEN,{w:0}), star:x=>`<g>${star(x,0,30,GOLD,0,5,.45,0)}</g>`,
 wide:x=>c(x,0,25,'none',WHITE,10)+c(x,0,6,WHITE,'none',0),
 angryL:x=>p(`M${x-20} -20L${x+18} -2V18H${x-14}Z`,'#FF6A6E','#FF6A6E',5), angryR:x=>p(`M${x+20} -20L${x-18} -2V18H${x+14}Z`,'#FF6A6E','#FF6A6E',5),
 sadL:x=>p(`M${x-20} 8L${x+14} -14`,'none',WHITE,12), sadR:x=>p(`M${x+20} 8L${x-14} -14`,'none',WHITE,12)};
const face=(e,m,o={})=>{const lx=-42+(o.lx||0),rx=42+(o.lx||0),y=(o.ly||0);let E;
 const b=o.blink?Math.max(.12,1-o.blink):1;
 if(e==='open')E=EYE.open(lx,b)+EYE.open(rx,b);else if(e==='angry')E=EYE.angryL(lx)+EYE.angryR(rx);else if(e==='sad')E=EYE.sadL(lx)+EYE.sadR(rx);else if(e==='wink')E=EYE.open(lx)+EYE.happy(rx);else if(e==='brow')E=EYE.open(lx)+EYE.line(rx);else if(e==='shades')E='';else E=EYE[e](lx)+EYE[e](rx);
 const M={smile:p('M-16 34Q0 50 16 34','none',WHITE,8),grin:p('M-26 30H26Q20 58 0 58Q-20 58 -26 30Z',WHITE,'none',0),o:el(0,42,11,14,WHITE,'none',0),flat:p('M-14 40H14','none',WHITE,8),sad:p('M-16 46Q0 32 16 46','none',WHITE,8),wavy:p('M-24 42Q-16 32 -8 42T8 42T24 42','none',WHITE,7),smirk:p('M-10 42Q8 46 20 32','none',WHITE,8),none:''}[m||'smile'];
 return g(`translate(0 ${y})`,g('translate(0 -8)',E),g(`translate(${o.lx||0} 0)`,M))};
const head=(o={})=>g(at(o.x||0,o.y||0,o.r||0,o.s||1),
 p('M-122 10C-126 -78 -72 -122 0 -122C72 -122 126 -78 122 10C120 72 84 104 0 104C-84 104 -120 72 -122 10Z',RED,INK,11),
 p('M-30 -120C-34 -100 -34 -84 -32 -66H32C34 -84 34 -100 30 -120C10 -124 -10 -124 -30 -120Z',WHITE,'none',0),p('M-10 -121V-66H10V-121Z',INK,'none',0),
 p('M86 -72C108 -44 114 -8 110 30C106 62 84 84 46 95C92 78 98 20 86 -72Z',DRED,'none',0),p('M-96 -56C-86 -80 -70 -93 -50 -100','none',LRED,11),
 p('M-122 10C-126 -78 -72 -122 0 -122C72 -122 126 -78 122 10C120 72 84 104 0 104C-84 104 -120 72 -122 10Z','none',INK,11),
 r(-100,-62,200,134,62,SK,INK,10),r(-86,-50,172,110,50,'#1A1B23','none',0),p('M-66 -30Q-58 -42 -40 -43','none','#5b5f73',8),
 `<g transform="translate(0 4)">${face(o.e||'open',o.m,o)}</g>`,o.over||'');
// arm: shoulder, elbow, hand; hand shapes
const hand=(x,y,k='fist',rot=0,s=1)=>g(at(x,y,rot,s),k==='open'?p('M-20 14C-34 -4 -34 -14 -26 -16C-20 -17 -18 -8 -14 -6C-18 -28 -16 -40 -8 -40C-2 -40 -2 -30 0 -22C0 -36 4 -44 11 -42C18 -40 15 -26 14 -18C18 -28 25 -32 29 -26C33 -18 24 -2 20 14C12 26 -12 26 -20 14Z',WHITE,INK,8):k==='thumb'?p('M-22 -8C-14 -12 -8 -22 -8 -36C-8 -48 12 -48 11 -32L8 -14H22C34 -14 34 2 28 4C32 12 26 18 22 18C22 28 12 28 4 28H-12C-24 26 -30 0 -22 -8Z',WHITE,INK,8):k==='point'?p('M-22 -4C-22 -18 -10 -18 -8 -14V-46C-8 -58 12 -58 12 -46V-14C22 -20 30 -8 26 6C24 22 14 28 0 28C-16 28 -22 14 -22 -4Z',WHITE,INK,8):c(0,0,24,WHITE,INK,8)+p('M-6 -9H12M-6 3H12','none',INK,5));
const arm=(a,b,h,k,rot,s)=>{const d=`M${a[0]} ${a[1]}Q${b[0]} ${b[1]} ${h[0]} ${h[1]}`;return p(d,'none',INK,48)+p(d,'none',RED,30)+hand(h[0],h[1],k,rot,s)};
const torso=(o={})=>p('M-70 0C-78 40 -76 92 -70 120H70C76 92 78 40 70 0C48 -22 -48 -22 -70 0Z',RED,INK,10)+p('M44 -8C56 30 56 80 52 115H67C72 80 74 36 66 4Z',DRED,'none',0)+p('M-24 -14V115M24 -14V115','none',WHITE,9)+c(0,46,24,WHITE,INK,6)+`<text x="0" y="58" font-family="Lucky" font-size="34" text-anchor="middle" fill="${RED}">R</text>`;
const leg=(a,b,f,fl=1)=>{const d=`M${a[0]} ${a[1]}Q${b[0]} ${b[1]} ${f[0]} ${f[1]}`;return p(d,'none',INK,50)+p(d,'none',DRED,32)+g(at(f[0],f[1],0,fl,1),p('M-22 -8H12C32 -6 40 6 40 18H-22Z',WHITE,INK,8))};
// whole racer, bust by default. h: head options, L/R arms [elbow],[hand],shape,rot
const racer=(o)=>g(at(o.x??256,o.y??330,o.r||0,o.s||1,(o.s||1)*(o.sy||1)),o.behind||'',o.legs||'',o.back?arm(...o.back):'',torso(),head({y:-104,...o.h}),o.mid||'',o.L?arm([-64,22],...o.L):'',o.R?arm([64,22],...o.R):'',o.front||'');

// ---- the car, side view (nose to the right) ----
const wheel=(x,y,q,t)=>g(at(x,y,t*360),c(0,0,q,INK,INK,6),c(0,0,q*.66,'#D7DBE5',INK,4),...[0,1,2,3,4].map(i=>p(`M0 0L${Math.cos(i/5*TAU)*q*.58} ${Math.sin(i/5*TAU)*q*.58}`,'none',INK,6)),c(0,0,6,RED,INK,4));
const car=(o={})=>g(at(o.x??256,o.y??340,o.r||0,o.s||1,(o.s||1)*(o.sy||1)),o.behind||'',
 o.driver===false?'':g(at(-22,-92,0,.46),head(o.h||{e:'open',m:'smile',lx:14})),
 p('M-190 6C-196 -22 -186 -42 -160 -50C-118 -60 -92 -58 -70 -50L22 -48C40 -62 58 -84 74 -86C76 -72 84 -56 98 -48C142 -42 178 -30 194 -8C200 6 196 18 188 22H-180C-188 20 -190 14 -190 6Z',RED,INK,10),
 p('M30 -50C44 -62 58 -78 70 -82C72 -70 78 -58 88 -50Z',CY,INK,6),p('M-184 4C-90 14 90 14 192 2C196 14 192 18 186 20H-178C-186 18 -186 10 -184 4Z',DRED,'none',0),
 p('M-150 -38C-110 -46 -90 -44 -66 -38','none',LRED,8),p('M108 -34C138 -32 160 -26 174 -16','none',WHITE,10),p('M-184 -20H-164','none','#FFB3B5',10),p('M-30 -14H40L26 0H-16Z',INK,'none',0),
 c(-112,24,44,INK,INK,0),c(118,24,44,INK,INK,0),wheel(-112,28,36,o.w||0),wheel(118,28,36,o.w||0),o.front||'');
