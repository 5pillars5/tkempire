'use strict';
// Homepage preview (/home/studio.html): tap-to-play sample tiles, and the crest lit in real time with WebGL.
// Without WebGL or with an error, the plain crest image and a still grid stay in place.
(() => {
  for (const tile of document.querySelectorAll('[data-tile]')) tile.addEventListener('click', () => {
    const on = tile.getAttribute('aria-pressed') !== 'true';
    tile.setAttribute('aria-pressed', String(on));
    for (const el of tile.querySelectorAll('[data-on]')) el.textContent = on ? el.dataset.on : el.dataset.off;
  });

  async function light() {
    const cv = document.getElementById('lightCanvas'), hero = document.getElementById('hero'), box = document.getElementById('crest');
    const gl = cv && cv.getContext('webgl', { alpha: false, antialias: false });
    if (!gl) return;
    const blob = await (await fetch('/assets/img/tk-empire-crest-cutout.webp')).blob();
    const img = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply' });
    let dead = false;
    const FS = `precision highp float;
uniform vec2 R,C,L,O;uniform float H,D,T,F,S;uniform sampler2D X;
float h1(float n){return fract(sin(n*91.345)*47453.5);}
float n1(float x){float i=floor(x),f=fract(x);return mix(h1(i),h1(i+1.),f)*2.-1.;}
float jag(float x,float s){return n1(x*7.+s)*.55+n1(x*17.+s*3.)*.28+n1(x*41.+s*7.)*.12;}
float lum(vec2 u){vec4 c=texture2D(X,u);return dot(c.rgb,vec3(.4,.45,.15));}
float strike(vec2 p,vec2 a,vec2 b,float s,float w){vec2 d=b-a;float l=length(d);d/=l;vec2 q=p-a;float x=dot(q,d),y=dot(q,vec2(-d.y,d.x));float k=clamp(x/l,0.,1.);float e=y-jag(k,s)*l*.22*min(1.,k*5.);float o=max(max(-x,x-l),0.);float r=length(vec2(e,o));return w*(1.1/(1.+r*r*1.6)+.16*exp(-r/9.));}
void main(){
vec2 p=vec2(gl_FragCoord.x,R.y*D-gl_FragCoord.y)/D;
vec2 u=(p-C)/(2.*H)+.5;float dc=length(p-C)/H;
vec3 col=vec3(.022,.045,.108);
col+=vec3(.05,.17,.42)*exp(-dc*dc*1.5)*(.8+F*.9);
vec2 g=(p-vec2(C.x+20.,0.))/40.;vec2 gi=floor(g+.5);vec2 gd=abs(g-gi)*40.;
float fade=.28+.9*exp(-dc*dc*.5);
float ln=max(1.-smoothstep(.3,1.1,gd.x),1.-smoothstep(.3,1.1,gd.y));
col+=vec3(.07,.17,.34)*ln*fade*(.85+F*.8);
float hv=h1(gi.x+3.),py=fract(T*(.05+.05*hv)+hv*9.)*(R.y+400.)-100.;
float tv=step(.62,hv)*step(p.y,py)*exp((p.y-py)/70.);
float hh=h1(gi.y+77.),px=fract(T*(.04+.05*hh)+hh*5.)*(R.x+400.)-100.;
float th=step(.72,hh)*step(p.x,px)*exp((p.x-px)/70.);
col+=vec3(.25,.75,1.)*(tv*(exp(-gd.x*gd.x*1.3)+.18*exp(-gd.x/4.))+th*(exp(-gd.y*gd.y*1.3)+.18*exp(-gd.y/4.)))*.75;
vec2 tip=C+(vec2(.722,.268)-.5)*2.*H;
if(u.x>0.&&u.x<1.&&u.y>0.&&u.y<1.){
vec4 t=texture2D(X,u);float a=t.a;
float sh=texture2D(X,u-vec2(.012,.03)).a;col*=1.-.55*sh*(1.-a);
if(a>.004){
float e=1.4/900.;
float l0=lum(u);vec2 gr=vec2(lum(u+vec2(e,0.))-lum(u-vec2(e,0.)),lum(u+vec2(0.,e))-lum(u-vec2(0.,e)));
vec3 n=normalize(vec3(-gr*3.2,1.));
vec3 ld=normalize(vec3(L-u,.42));float fall=exp(-dot(L-u,L-u)*5.);
float sp=pow(max(dot(n,normalize(ld+vec3(0.,0.,1.))),0.),18.);
float df=dot(n,ld);
vec3 c=t.rgb;float mt=smoothstep(.10,.55,l0);
vec3 lit=c*(.86+.62*fall*max(df,0.));
lit+=c*sp*mt*fall*1.15+vec3(1.,.86,.55)*pow(mt,3.)*sp*fall*.28;
float band=exp(-pow((u.x+u.y*.45-S)*9.,2.));lit+=c*band*mt*1.1;
vec3 fd=normalize(vec3(vec2(.86,.1)-u,.3));float ff=exp(-dot(vec2(.8,.2)-u,vec2(.8,.2)-u)*3.5);
lit+=(c*1.7+vec3(.05,.09,.16)*a)*vec3(.55,.85,1.35)*max(dot(n,fd),0.)*ff*F;
float rim=a*(1.-texture2D(X,u+vec2(.006,-.006)).a);lit+=vec3(.25,.6,1.)*rim*(.35+F);
col=col*(1.-a)+lit;
}}
float td=length(p-tip);col+=vec3(.4,.75,1.)*(.10+.7*F)*exp(-td/(9.+16.*F));
if(F>.01){vec2 e1=tip+vec2(H*.95,-H*1.0);float w=strike(p,tip,e1,O.x,1.);
vec2 m=mix(tip,e1,.45);vec2 dn=normalize(e1-tip);m+=vec2(-dn.y,dn.x)*jag(.45,O.x)*length(e1-tip)*.22;
w+=strike(p,m,m+vec2(H*.7,-H*.12),O.x+5.,.55);
col+=mix(vec3(.3,.65,1.),vec3(1.),clamp(w,0.,1.))*w*F*1.5;}
col=mix(col,vec3(.027,.051,.122),smoothstep(R.y-90.,R.y,p.y));
col+=(h1(dot(gl_FragCoord.xy,vec2(.129,.782)))-.5)/255.;
gl_FragColor=vec4(col,1.);}`;
    const sh = (k, src) => { const o = gl.createShader(k); gl.shaderSource(o, src); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr); gl.useProgram(pr);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.bindAttribLocation(pr, 0, 'a'); gl.linkProgram(pr); gl.useProgram(pr);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const U = {}; for (const k of 'RCLOHDTFS') U[k] = gl.getUniformLocation(pr, k);
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    let q = Math.min(window.devicePixelRatio || 1, 2), last = 0, slow = 0, vis = true, raf = 0, aim = null, aimAt = -9, lx = .3, ly = .2;
    const t0 = performance.now() - 1200;
    const draw = (now) => {
      const w = hero.offsetWidth, h = hero.offsetHeight;
      const W = Math.round(w * q), Hh = Math.round(h * q);
      if (cv.width !== W || cv.height !== Hh) { cv.width = W; cv.height = Hh; gl.viewport(0, 0, W, Hh); }
      let x = 0, y = 0, e = box; while (e && e !== hero) { x += e.offsetLeft; y += e.offsetTop; e = e.offsetParent; }
      const half = box.offsetWidth / 2, still = mq.matches, t = still ? 1.2 : (now - t0) / 1000;
      const free = t - aimAt > 3 || !aim;
      const gx = free ? .5 + .42 * Math.sin(t * .7) : aim[0], gy = free ? .36 + .24 * Math.cos(t * .5) : aim[1];
      lx += (gx - lx) * .09; ly += (gy - ly) * .09;
      const c = t % 5.5, k = c - 1; let f = 0;
      if (!still && k > 0 && k < 1) f = Math.exp(-k * 7) + (k > .34 ? .55 * Math.exp(-(k - .34) * 8) : 0);
      gl.uniform2f(U.R, w, h); gl.uniform2f(U.C, x + half, y + half); gl.uniform2f(U.L, lx, ly);
      gl.uniform2f(U.O, Math.floor(t / 5.5) * 13.7 + 2.3, 0); gl.uniform1f(U.H, half); gl.uniform1f(U.D, q);
      gl.uniform1f(U.T, t); gl.uniform1f(U.F, Math.min(f, 1)); gl.uniform1f(U.S, still ? -1 : -.4 + ((t % 5.5) - 2.6) * 1.1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const loop = (now) => {
      raf = 0; if (dead) return;
      const dt = now - last;
      if (dt > 15) { if (dt < 200) { slow = slow * .95 + dt * .05; if (slow > 30 && q > 1) { q = Math.max(1, q - .25); slow = 16; } } last = now; draw(now); }
      go();
    };
    const go = () => { if (!raf && vis && !mq.matches && !dead) raf = requestAnimationFrame(loop); };
    const move = (e) => { const b = box.getBoundingClientRect(); aim = [(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height]; aimAt = (performance.now() - t0) / 1000; };
    const still = () => { if (mq.matches) draw(performance.now()); else go(); };
    const io = new IntersectionObserver((x) => { vis = x[0].isIntersecting; go(); });
    io.observe(hero);
    const ro = new ResizeObserver(() => draw(performance.now())); ro.observe(hero);
    hero.addEventListener('pointermove', move, { passive: true });
    hero.addEventListener('pointerdown', move, { passive: true });
    mq.addEventListener('change', still);
    draw(performance.now());
    if (gl.getError()) return;
    const img2d = box.querySelector('img');
    img2d.style.opacity = 0;
    // If the phone drops the graphics context, fall back to the plain crest image.
    cv.addEventListener('webglcontextlost', () => { dead = true; img2d.style.opacity = 1; cv.style.display = 'none'; });
    go();
  }

  light().catch(() => {});
})();
