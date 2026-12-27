import * as T from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {MeshoptDecoder} from 'three/examples/jsm/libs/meshopt_decoder.module.js';
const TAU=Math.PI*2, rnd=i=>{const x=Math.sin(i*127.1+3.7)*43758.5;return x-Math.floor(x)};
const rd=new T.WebGLRenderer({alpha:true,antialias:true,preserveDrawingBuffer:true});rd.setPixelRatio(1);rd.setSize(1024,1024,false);rd.toneMapping=T.ACESFilmicToneMapping;rd.toneMappingExposure=1.15;rd.setClearColor(0,0);
const scene=new T.Scene(),cam=new T.PerspectiveCamera(28,1,.1,200);
// studio: dark room with long light panels, so the paint gets clean reflections
{const s=new T.Scene();s.background=new T.Color(0x23262e);const pan=(w,h,x,y,z,i,c=0xffffff)=>{const m=new T.Mesh(new T.PlaneGeometry(w,h),new T.MeshBasicMaterial({color:new T.Color(c).multiplyScalar(i),side:2}));m.position.set(x,y,z);m.lookAt(0,0,0);s.add(m)};
pan(9,3,0,8,0,9);pan(14,1.4,-9,3.5,0,7);pan(14,1.4,9,3.5,0,7);pan(8,1.6,0,3,10,6);pan(8,1.6,0,3,-10,6);const fl=new T.Mesh(new T.PlaneGeometry(40,40),new T.MeshBasicMaterial({color:0x34363c}));fl.rotation.x=-Math.PI/2;fl.position.y=-2;s.add(fl);
const pm=new T.PMREMGenerator(rd);scene.environment=pm.fromScene(s,.02).texture}
const key=new T.DirectionalLight(0xffffff,2.2);key.position.set(5,8,6);scene.add(key);const rim=new T.PointLight(0xffffff,0,30,1.2);scene.add(rim);
const cvs=(f,q=128)=>{const c=document.createElement('canvas');c.width=c.height=q;f(c.getContext('2d'),q);const t=new T.CanvasTexture(c);t.colorSpace=T.SRGBColorSpace;return t};
const rad=(st)=>cvs((x,q)=>{const g=x.createRadialGradient(q/2,q/2,0,q/2,q/2,q/2);st.forEach(([a,c])=>g.addColorStop(a,c));x.fillStyle=g;x.fillRect(0,0,q,q)});
const TX={soft:rad([[0,'rgba(255,255,255,1)'],[.35,'rgba(255,255,255,.75)'],[1,'rgba(255,255,255,0)']]),glow:rad([[0,'rgba(255,255,255,1)'],[.12,'rgba(255,255,255,.95)'],[.3,'rgba(255,255,255,.35)'],[1,'rgba(255,255,255,0)']]),shadow:rad([[0,'rgba(0,0,0,.8)'],[.5,'rgba(0,0,0,.5)'],[1,'rgba(0,0,0,0)']]),
smoke:cvs((x,q)=>{for(let i=0;i<34;i++){const a=rnd(i)*TAU,d=rnd(i+50)*q*.24,R=q*(.12+rnd(i+90)*.14),px=q/2+Math.cos(a)*d,py=q/2+Math.sin(a)*d;const v=205+rnd(i+7)*50|0;const g=x.createRadialGradient(px,py,0,px,py,R);g.addColorStop(0,`rgba(${v},${v},${v},.34)`);g.addColorStop(1,`rgba(${v},${v},${v},0)`);x.fillStyle=g;x.fillRect(0,0,q,q)}},256)};
let src;const pool=[];const sprites=[];let nS=0;
const sprite=(tex,col,x,y,z,s,o,rot=0,sy)=>{let m=sprites[nS++];if(!m){m=new T.Sprite(new T.SpriteMaterial({transparent:true,depthWrite:false,toneMapped:false}));scene.add(m);sprites.push(m)}m.visible=o>.01;m.material.map=TX[tex];m.material.color.set(col);m.material.opacity=o;m.material.rotation=rot;m.position.set(x,y,z);m.scale.set(s,sy??s,1);m.material.needsUpdate=true;return m};
const PAINT={red:{c:0xd00d14,m:.35,r:.28},gold:{c:0xffc746,m:1,r:.2},chrome:{c:0xf4f7ff,m:1,r:.05},black:{c:0x08090c,m:.6,r:.2},white:{c:0xf2f4f8,m:.1,r:.3},ice:{c:0xa9e6ff,m:.85,r:.08},pink:{c:0xff4f9a,m:.35,r:.28},green:{c:0x0fc254,m:.45,r:.25},blue:{c:0x1450ff,m:.45,r:.25},burnt:{c:0x1b1815,m:0,r:1},purple:{c:0x7a22ff,m:.5,r:.22},orange:{c:0xff6a00,m:.4,r:.25}};
const make=()=>{const root=new T.Group(),m=src.clone(true);const mats={};m.traverse(o=>{if(!o.isMesh)return;const n=o.material.name;if(!mats[n]){let k=o.material.clone();if(n==='Glass'){k=new T.MeshPhysicalMaterial({name:n,color:0x05060a,metalness:.2,roughness:.05,transparent:true,opacity:.82,envMapIntensity:1.4})}k.name=n;k.userData={c:k.color.clone(),m:k.metalness,r:k.roughness};if('transmission' in k)k.transmission=0;mats[n]=k}o.material=mats[n]});
 root.add(m);const wheels=[];m.traverse(o=>{if(/^WheelFrontL$|^WheelFrontR$|^WheelRearL$|^WheelRearR$/.test(o.name))wheels.push(o)});const sh=new T.Mesh(new T.PlaneGeometry(1,1),new T.MeshBasicMaterial({map:TX.shadow,transparent:true,depthWrite:false,toneMapped:false}));sh.rotation.x=-Math.PI/2;scene.add(sh);
 const wire=new T.Group();root.add(wire);scene.add(root);return {root,m,mats,wheels,sh,wire,q0:wheels.map(w=>w.quaternion.clone())}};
const setCar=(k,o)=>{const {root,mats}=k;root.visible=true;root.position.set(o.x||0,o.y||0,o.z||0);root.rotation.set(o.rx||0,o.ry||0,o.rz||0,'YXZ');root.scale.setScalar(o.s||1);
 const P=typeof o.paint==='object'?o.paint:PAINT[o.paint||'red'];const holo=o.holo;
 for(const [n,mt] of Object.entries(mats)){const u=mt.userData;mt.wireframe=!!holo;mt.transparent=n==='Glass'||!!holo||o.op!==undefined;mt.opacity=holo?(o.hop??.16):(n==='Glass'?.82:1)*(o.op??1);mt.depthWrite=!holo;
  if(holo){mt.color.set(0);mt.emissive?.set(holo);mt.emissiveIntensity=1.3;mt.metalness=0;continue}
  mt.color.copy(u.c);mt.metalness=u.m;mt.roughness=u.r;mt.emissive?.set(0);
  if(/^Paint 1/.test(n)){mt.color.set(P.c);mt.metalness=P.m;mt.roughness=P.r;if(mt.iridescence!==undefined)mt.iridescence=o.paint==='ice'?1:0;if(mt.clearcoat!==undefined)mt.clearcoat=o.paint==='burnt'?0:1}
  if(o.dark){mt.color.multiplyScalar(.02);mt.envMapIntensity=.12}else mt.envMapIntensity=o.env??1.1;
  if(n==='Headlight'){mt.emissive.set(0xffffff);mt.emissiveIntensity=3*(o.head??.6)}if(n==='Brakelight'){mt.emissive.set(0xff1010);mt.emissiveIntensity=4*(o.brake??.5)}if(n==='Brake')mt.color.set(0xb00010)}
 k.wheels.forEach((w,i)=>{w.quaternion.copy(k.q0[i]);if(/Front/.test(w.name)&&o.steer)w.rotateY(o.steer);w.rotateX((o.spin||0)*TAU)});
 const s=k.sh;s.visible=(o.shadow??1)>0;s.position.set(o.x||0,.005,o.z||0);s.rotation.set(-Math.PI/2,0,o.ry||0);s.scale.set(3.1*(o.s||1),6*(o.s||1),1);s.material.opacity=(o.shadow??1)*Math.max(0,1-(o.y||0)*.5)};
// something in the car's own space -> world
const loc=(o,x,y,z)=>new T.Vector3(x,y,z).multiplyScalar(o.s||1).applyEuler(new T.Euler(o.rx||0,o.ry||0,o.rz||0,'YXZ')).add(new T.Vector3(o.x||0,o.y||0,o.z||0));
const FX={
 lights:(o,car,t)=>{for(const x of [-.72,.72]){const p=loc(car,x,.62,2.02);sprite('glow',o.c||'#fff6d8',p.x,p.y,p.z,(o.s||1.3),(o.o??1))}},
 tails:(o,car)=>{for(const x of [-.7,.7]){const p=loc(car,x,.78,-2.1);sprite('glow','#ff2a2a',p.x,p.y,p.z,o.s||1,o.o??1)}},
 under:(o,car)=>{const p=loc(car,0,.02,0);const m=sprite('soft',o.c,p.x,.02,p.z,6.2,o.o??.8,0,2.2);m.renderOrder=-1},
 smoke:(o,car,t)=>{const n=o.n||16;(o.from||[[-.85,.15,-1.45],[.85,.15,-1.45]]).forEach((f,j)=>{for(let i=0;i<n;i++){const q=((t*(o.cyc||1)+i/n+j*.03)%1),a=rnd(i+j*40);const d=o.dir||[0,.7,-3];const p=loc(car,f[0]+(d[0]+(a-.5)*(o.spread||1.6))*q,f[1]+(d[1]+rnd(i+9)*.6)*q,f[2]+(d[2]+(rnd(i+20)-.5)*1.2)*q);sprite('smoke',o.c||'#ffffff',p.x,Math.max(.1,p.y),p.z,(o.s||1)*(.4+q*2.1),Math.min(1,q*8)*(1-q)*(o.o||.95),a*6+q*1.5)}})},
 jet:(o,car,t)=>{const n=16,cs=o.blue?['#ffffff','#9be8ff','#2f9dff','#3b43ff']:['#fffbe0','#ffd23a','#ff8412','#f0310a'];(o.from||[[-.5,.42,-2.2],[.5,.42,-2.2]]).forEach((f,j)=>{for(let i=n-1;i>=0;i--){const q=((t*(o.cyc||4)+i/n)%1);const L=(o.len||1.9),w=(o.w||.55);const p=loc(car,f[0]+Math.sin(q*9+t*TAU*2+j)*.05*q,f[1]+q*(o.up||0),f[2]-q*L);sprite('soft',cs[Math.min(3,q*4|0)],p.x,p.y,p.z,w*(1.25-q*.9),.95*(1-q*.55))}})},
 fire:(o,car,t)=>{const n=o.n||46,cs=['#fff0a0','#ffc42a','#ff7a10','#e6260a'];for(let i=0;i<n;i++){const q=((t*(o.cyc||2)+rnd(i))%1),x=(rnd(i+11)-.5)*(o.w||2.1),z=(rnd(i+31)-.5)*(o.l||4.4);const p=loc(car,x+Math.sin(q*7+i)*.08,(o.y0||.1)+q*(o.h||1.7),z);sprite('soft',cs[Math.min(3,q*4|0)],p.x,p.y,p.z,(o.s||.75)*(1.1-q*.8),.9*(1-q*.6),0,(o.s||.75)*(1.7-q*.9))}},
 sparks:(o,car,t)=>{for(let i=0;i<(o.n||26);i++){const q=((t*2+rnd(i))%1),f=o.from||[0,.1,-1.6];const p=loc(car,f[0]+(rnd(i+3)-.5)*3*q,f[1]+(rnd(i+5)*2.4*q-2.2*q*q),f[2]-(1+rnd(i+8)*2.2)*q);sprite('glow',i%3?'#ffd25a':'#ffffff',p.x,Math.max(.03,p.y),p.z,.16,1-q)}},
};
let cars=[];
window.stage={async init(b64){const L=new GLTFLoader();L.setMeshoptDecoder(MeshoptDecoder);const bin=Uint8Array.from(atob(b64),c=>c.charCodeAt(0)).buffer;const g=await L.parseAsync(bin,'');const s=g.scene;
 let b=new T.Box3().setFromObject(s);const z=b.getSize(new T.Vector3());const k=4.4/Math.max(z.x,z.z);const w=new T.Group();w.add(s);s.scale.multiplyScalar(k);s.updateMatrixWorld(true);b=new T.Box3().setFromObject(w);const c=b.getCenter(new T.Vector3());s.position.sub(new T.Vector3(c.x,b.min.y,c.z));src=w;return [z.x,z.y,z.z]},
 draw(o,t){nS=0;sprites.forEach(s=>s.visible=false);cars.forEach(k=>{k.root.visible=false;k.sh.visible=false});const list=o.cars||(o.car?[o.car]:[]);while(cars.length<list.length)cars.push(make());list.forEach((q,i)=>setCar(cars[i],q));
 const v=o.cam||{};const az=(v.az??35)*Math.PI/180,e=(v.el??12)*Math.PI/180,d=v.d??10.5;cam.fov=v.fov??28;cam.aspect=1;cam.position.set(Math.sin(az)*Math.cos(e)*d+(v.x||0),Math.sin(e)*d+(v.y??.65),Math.cos(az)*Math.cos(e)*d+(v.z||0));cam.up.set(0,1,0);cam.lookAt(v.x||0,v.y??.65,v.z||0);if(v.roll)cam.rotateZ(v.roll*Math.PI/180);if(v.shift)cam.setViewOffset(1024,1024,-(v.shift[0]||0)*2,-(v.shift[1]||0)*2,1024,1024);else cam.clearViewOffset();cam.updateProjectionMatrix();
 key.intensity=o.key??2.2;rim.intensity=o.rim?o.rim.i:0;if(o.rim){rim.color.set(o.rim.c);rim.position.set(...(o.rim.p||[0,.4,0]))}
 for(const f of o.fx||[])FX[f.k](f,list[f.car||0],t);rd.toneMappingExposure=o.exp??1.15;rd.render(scene,cam)},canvas:rd.domElement};
