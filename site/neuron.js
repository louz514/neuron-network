// The neuron, live. Blender grows an anatomically credible neuron in the mark's layout and
// scatters about 73,000 points over it (docs/brand/art/neuron.py → brand/neuron-points.bin);
// this draws it in WebGL2 on the entry screen and in the hero.
//
//   Rendering: the points add up in a high-range buffer; a three-level bloom and filmic tone
//   mapping turn that into soft glow that rolls off instead of clipping. Each point is lit by
//   how side-on it is to you (outlines shine, the inside stays translucent) and by a key light
//   from the upper left (so the cell reads as a solid in space); colour follows the signal path;
//   depth of field softens the near and far sides. Without float render targets it falls back
//   to drawing straight to the canvas.
//   The network: neighbouring neurons (the same cell, turned and scaled) sit in the depth
//   around it, dimmer and out of focus, each firing on its own (data-neuron-network).
//   Callouts: three small labels tie the cell to what the model does (data-neuron-callouts).
//   Motion: drag to spin the whole network (it coasts and settles), it turns slowly on its own,
//   leans toward the pointer and breathes; click to fire. An action potential runs from the
//   branch tips through the cell body and down the axon (a bright front with an afterglow; the
//   boutons flash when it arrives) on each line of the live story ("neuron:fire" from home.js)
//   and every few seconds otherwise. Faint dust drifts around it. No WebGL2: the poster stays.
//
// File "NRN2": u32 count, then count × 12 bytes: i16 x, y, z (-1..1, y up, z toward the viewer),
// i8 normal ×3, i8 signal (-127 tips … 0 soma … 127 axon end), u8 random, u8 part
// (0 soma, 1 dendrite, 2 axon, 3 myelin, 4 nucleus, 5 spine, 6 bouton; 7 is the dust, made here).
(() => {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const html = document.documentElement;
  const DUST = 1600;
  let data = null;
  const load = () =>
    data ||
    (data = fetch(new URL("brand/neuron-points.bin", document.baseURI))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then((buf) => {
        const dv = new DataView(buf);
        if (dv.getUint32(0, false) !== 0x4e524e32) throw new Error("not a neuron file");
        const n = dv.getUint32(4, true);
        const out = new ArrayBuffer((n + DUST) * 12);
        new Uint8Array(out).set(new Uint8Array(buf, 8, n * 12));
        const v = new DataView(out);
        // anchors for the callouts: an upper-left dendrite tip, the soma, the boutons' centre
        let tip = null, tipScore = -9, bx = 0, by = 0, bz = 0, bn = 0;
        for (let i = 0; i < n; i++) {
          const o = i * 12, part = v.getUint8(o + 11), sig = v.getInt8(o + 9) / 127;
          const x = v.getInt16(o, true) / 32767, y = v.getInt16(o + 2, true) / 32767, z = v.getInt16(o + 4, true) / 32767;
          if (part === 1 && sig < -0.8) { const s = y - 0.45 * x; if (s > tipScore) { tipScore = s; tip = [x, y, z]; } }
          if (part === 6) { bx += x; by += y; bz += z; bn++; }
        }
        // the dust: a loose shell of points around the cell, appended in the same layout
        for (let i = 0; i < DUST; i++) {
          const o = (n + i) * 12;
          const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = 0.5 + Math.random() * 0.7;
          const s = Math.sqrt(1 - u * u);
          v.setInt16(o, Math.round(s * Math.cos(th) * r * 0.85 * 32767), true);
          v.setInt16(o + 2, Math.round(u * r * 0.7 * 32767), true);
          v.setInt16(o + 4, Math.round(s * Math.sin(th) * r * 0.85 * 32767), true);
          v.setUint8(o + 10, Math.floor(Math.random() * 256));
          v.setUint8(o + 11, 7);
        }
        const anchors = { in: tip || [-0.6, 0.6, 0], math: [0, 0, 0], out: bn ? [bx / bn, by / bn, bz / bn] : [0.6, -0.6, 0] };
        return { n, buf: out, anchors };
      }));

  // ---- shaders
  const VS = `#version 300 es
in vec3 aPos; in vec3 aNrm; in vec3 aAtt;
uniform mat3 uRot, uInst; uniform vec3 uOffset; uniform vec2 uView, uCenter;
uniform float uScale, uInstScale, uDpr, uTime, uPulse, uSize, uMotion, uGain, uHdr, uAssemble;
out vec3 vCol; out float vA; out float vSoft;
const vec3 VIOLET = vec3(0.60, 0.27, 1.00), PINK = vec3(0.91, 0.55, 0.80), BONE = vec3(0.98, 0.97, 0.95);
const vec3 KEY = vec3(-0.46, 0.58, 0.67);
void main() {
  float sig = (aAtt.x > 127.5 ? aAtt.x - 256.0 : aAtt.x) / 127.0;
  float rnd = aAtt.y / 255.0;
  int part = int(aAtt.z + 0.5);
  vec3 p = aPos / 32767.0;
  if (part == 7) {   // dust drifts on slow loops
    float t = uTime * 0.05 + rnd * 40.0;
    p += vec3(sin(t), cos(t * 1.3), sin(t * 0.7 + 1.0)) * 0.07 * uMotion;
  }
  // the opening: every point flies in from a loose cloud, the cell body first, then out to the
  // branch tips and down the axon (dust and sparks are always in place)
  float k = 1.0;
  if (part < 7 && uAssemble < 1.0) {
    float id = float(gl_VertexID);
    vec3 h = fract(sin(vec3(id * 12.9898, id * 78.233, id * 37.719)) * 43758.5453) - 0.5;
    vec3 scatter = normalize(h + 1e-3) * (1.4 + 1.6 * fract(h.x * 91.7));
    k = clamp(uAssemble * 1.8 - (abs(sig) * 0.55 + rnd * 0.25), 0.0, 1.0);
    k = 1.0 - pow(1.0 - k, 3.0);
    float sw = (1.0 - k) * 2.4;   // the cloud swirls in as it gathers
    scatter = vec3(scatter.x * cos(sw) - scatter.z * sin(sw), scatter.y, scatter.x * sin(sw) + scatter.z * cos(sw));
    p = mix(scatter, p, k);
  }
  vec3 n = normalize(uRot * (uInst * aNrm) + vec3(1e-4));
  p = uRot * (uInst * p * uInstScale + uOffset);
  p += n * 0.005 * sin(uTime * 1.1 + sig * 7.0) * uMotion * (part == 7 ? 0.0 : 1.0);   // breathing
  float persp = 1.0 / (2.8 - p.z);
  gl_Position = vec4(p.xy * persp * uScale / uView + uCenter, 0.0, 1.0);

  // light: side-on surfaces glow (the outline), the key light models the volume
  float rim = pow(1.0 - abs(n.z), 2.4);
  float key = max(dot(n, KEY), 0.0);
  float tw = mix(1.0, 0.8 + 0.2 * sin(uTime * (1.0 + rnd * 2.5) + rnd * 50.0), uMotion);

  // the action potential: a bright front with an afterglow behind it
  float d = uPulse - sig;
  float front = exp(-pow(d / 0.03, 2.0));
  float trail = d > 0.0 ? exp(-d / 0.16) * 0.45 : 0.0;
  float ap = (front + trail) * step(-8.0, uPulse);

  vec3 c; float a; float size = 1.0;
  if (part == 4) {                       // nucleus: a soft inner glow
    c = mix(PINK, BONE, 0.7); a = 0.10; size = 1.25;
  } else if (part == 7) {                // dust
    c = mix(VIOLET, PINK, rnd); a = 0.05 + 0.05 * rnd; size = 0.8;
  } else if (part == 8) {                // a spark crossing from one cell to the next
    float tail = rnd;   // 0 at the head, 1 at the end of the tail
    c = mix(BONE, PINK, tail); a = 0.32 * pow(1.0 - tail, 1.3); size = 2.6 * (1.0 - 0.6 * tail);
  } else {
    float toSoma = smoothstep(-1.0, 0.0, sig) * (1.0 - smoothstep(0.0, 1.0, sig) * 0.4);
    c = mix(VIOLET, PINK, toSoma);
    if (part == 0) c = mix(PINK, BONE, 0.25);
    if (part == 3) c = mix(PINK, VIOLET, 0.35);
    if (part == 5) { c = mix(PINK, BONE, 0.3); size = 0.75; }
    if (part == 6) { c = mix(PINK, BONE, 0.45); size = 0.9; }
    a = (0.04 + 0.15 * rim + 0.07 * key) * tw;
    if (part == 6) a = a * 0.6 + exp(-pow((uPulse - 1.0) / 0.06, 2.0)) * 0.55;   // boutons flash on arrival
  }
  c = mix(c, BONE, clamp(front, 0.0, 1.0) * 0.8);
  a += ap * 0.1 * (part == 7 || part == 4 || part == 8 ? 0.0 : 1.0);
  a *= mix(0.25, 1.0, k);

  // depth of field: the main cell's middle depth is in focus; nothing gets too close
  float coc = part == 8 ? 0.0 : clamp(abs(p.z) - 0.12, 0.0, 1.6);   // sparks stay sharp
  size *= 1.0 + coc * 2.0;
  a /= 1.0 + coc * 2.8;
  a *= smoothstep(1.95, 1.45, p.z);
  vSoft = part == 8 ? 1.0 : min(coc, 1.0);   // sparks: soft discs that blur into one streak
  vA = a * uGain * mix(1.0, 1.6, uHdr);   // the tone mapper compresses: give it more light
  vCol = c;
  gl_PointSize = uSize * persp * uDpr * size * (1.0 + front * 0.4);
}`;
  const FS = `#version 300 es
precision highp float;
in vec3 vCol; in float vA; in float vSoft; uniform float uHalo; out vec4 o;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0) discard;
  float core = mix(exp(-r * r * 9.0), 1.0 - smoothstep(0.55, 1.0, r), vSoft * 0.8);
  float a = (uHalo > 0.5 ? exp(-r * r * 2.4) * 0.07 : core) * vA;
  o = vec4(vCol * a, a);
}`;
  const VQ = `#version 300 es
out vec2 vUv;
void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
  const FBLUR = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uTex; uniform vec2 uDir; out vec4 o;
void main() {   // 9-tap gaussian with linear taps
  vec4 c = texture(uTex, vUv) * 0.2270270270;
  c += (texture(uTex, vUv + uDir * 1.3846153846) + texture(uTex, vUv - uDir * 1.3846153846)) * 0.3162162162;
  c += (texture(uTex, vUv + uDir * 3.2307692308) + texture(uTex, vUv - uDir * 3.2307692308)) * 0.0702702703;
  o = c;
}`;
  const FCOMP = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uScene, uB1, uB2, uB3; uniform float uExposure, uBloom; uniform vec2 uFade; out vec4 o;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec3 hdr = texture(uScene, vUv).rgb + (texture(uB1, vUv).rgb * 0.55 + texture(uB2, vUv).rgb * 0.75 + texture(uB3, vUv).rgb * 1.0) * uBloom;
  vec3 c = aces(hdr * uExposure);
  c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;   // no banding
  // soft edges, so nothing is ever cut by the canvas
  vec2 e = smoothstep(vec2(0.0), uFade, vUv) * smoothstep(vec2(0.0), uFade, 1.0 - vUv);
  float a = clamp(max(c.r, max(c.g, c.b)) * 1.2, 0.0, 1.0) * e.x * e.y;
  o = vec4(min(c * e.x * e.y, vec3(a)), a);
}`;

  // ---- the neighbours: the same cell, turned, scaled and placed in the depth around the main one
  const rotY = (a) => [Math.cos(a), 0, -Math.sin(a), 0, 1, 0, Math.sin(a), 0, Math.cos(a)];
  const mul3 = (A, B) => { const r = new Array(9).fill(0); for (let c = 0; c < 3; c++) for (let rr = 0; rr < 3; rr++) for (let k = 0; k < 3; k++) r[c * 3 + rr] += A[k * 3 + rr] * B[c * 3 + k]; return r; };
  const rotX = (a) => [1, 0, 0, 0, Math.cos(a), Math.sin(a), 0, -Math.sin(a), Math.cos(a)];
  const rotZ = (a) => [Math.cos(a), Math.sin(a), 0, -Math.sin(a), Math.cos(a), 0, 0, 0, 1];
  const ID = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const NEIGHBOURS = [
    { rot: mul3(rotY(2.1), rotZ(0.5)), off: [-2.3, 0.8, -1.8], s: 0.72, dim: 0.09, phase: 1.3 },
    { rot: mul3(rotY(-1.2), rotX(0.7)), off: [2.5, -1.7, -2.4], s: 0.66, dim: 0.07, phase: 3.1 },
    { rot: mul3(rotY(3.4), rotZ(-0.8)), off: [1.9, 1.6, -1.4], s: 0.5, dim: 0.07, phase: 4.6 },
    { rot: mul3(rotX(-1.1), rotZ(2.2)), off: [-2.0, -1.7, -1.0], s: 0.48, dim: 0.08, phase: 2.2 },
  ];

  function mount(canvas) {
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false });
    if (!gl) { canvas.parentElement.classList.add("no-gl"); return null; }
    const opts = {
      scale: Number(canvas.dataset.neuronScale || 2.75),
      cy: Number(canvas.dataset.neuronCenterY || 0),
      network: canvas.hasAttribute("data-neuron-network"),
      callouts: canvas.hasAttribute("data-neuron-callouts"),
    };
    const compile = (vs, fs) => {
      const sh = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
      };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      const nu = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < nu; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
      return { p, u };
    };
    const pts = compile(VS, FS);
    const hdr = !!gl.getExtension("EXT_color_buffer_float");
    const blur = hdr ? compile(VQ, FBLUR) : null;
    const comp = hdr ? compile(VQ, FCOMP) : null;

    // render targets (half-float, linear), rebuilt on resize
    let T = null;
    const target = (w, h) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      return { t, f, w, h };
    };
    const free = (x) => { gl.deleteTexture(x.t); gl.deleteFramebuffer(x.f); };
    const targets = (w, h) => {
      if (T && T.w === w && T.h === h) return T;
      if (T) for (const k of ["scene", "h1", "h2", "q1", "q2", "e1", "e2"]) free(T[k]);
      const h2 = (x) => Math.max(1, Math.round(x / 2)), q = (x) => Math.max(1, Math.round(x / 4)), e = (x) => Math.max(1, Math.round(x / 8));
      T = { w, h, scene: target(w, h), h1: target(h2(w), h2(h)), h2: target(h2(w), h2(h)), q1: target(q(w), q(h)), q2: target(q(w), q(h)), e1: target(e(w), e(h)), e2: target(e(w), e(h)) };
      return T;
    };
    const quad = (prog, dst, tex, setup) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.f : null);
      gl.viewport(0, 0, dst ? dst.w : canvas.width, dst ? dst.h : canvas.height);
      gl.useProgram(prog.p);
      tex.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
      setup(prog.u);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const blurInto = (src, a, b, step) => {   // src → a (horizontal) → b (vertical), at a's size
      quad(blur, a, [src.t], (u) => { gl.uniform1i(u.uTex, 0); gl.uniform2f(u.uDir, step / src.w, 0); });
      quad(blur, b, [a.t], (u) => { gl.uniform1i(u.uTex, 0); gl.uniform2f(u.uDir, 0, step / a.h); });
    };

    let cell = 0, draw = 0, gain = 1, ready = false, anchors = null, sparkVao = null, sparkBuf = null;
    const SPARKS = 170, sparkData = new DataView(new ArrayBuffer(SPARKS * 12));
    const vao = gl.createVertexArray();
    load().catch(() => { canvas.parentElement.classList.add("no-gl"); return new Promise(() => {}); }).then(({ n, buf, anchors: a }) => {
      // phones draw half the cell (the file is shuffled, so any prefix is even) at double gain
      const phone = matchMedia("(max-width: 720px)").matches;
      cell = phone ? Math.floor(n / 2) : n;
      gain = n / cell;
      if (phone) opts.callouts = false;
      anchors = a;
      gl.bindVertexArray(vao);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, buf, gl.STATIC_DRAW);
      const at = (name, size, type, norm, off) => {
        const l = gl.getAttribLocation(pts.p, name);
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, size, type, norm, 12, off);
      };
      at("aPos", 3, gl.SHORT, false, 0);
      at("aNrm", 3, gl.BYTE, true, 6);
      at("aAtt", 3, gl.UNSIGNED_BYTE, false, 9);
      draw = n;
      // a small dynamic buffer for the sparks that cross between cells
      sparkVao = gl.createVertexArray();
      gl.bindVertexArray(sparkVao);
      sparkBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, sparkBuf);
      gl.bufferData(gl.ARRAY_BUFFER, SPARKS * 12, gl.DYNAMIC_DRAW);
      at("aPos", 3, gl.SHORT, false, 0);
      at("aNrm", 3, gl.BYTE, true, 6);
      at("aAtt", 3, gl.UNSIGNED_BYTE, false, 9);
      ready = true;
      canvas.classList.add("is-ready");
      if (opts.callouts) buildCallouts();
      kick();
    });

    // ---- callouts: three labels that follow their anchors as the cell turns
    let labels = null;
    function buildCallouts() {
      const box = document.createElement("div");
      box.className = "neuron-callouts";
      box.setAttribute("aria-hidden", "true");
      box.innerHTML = `<svg class="neuron-callouts__lines"></svg>`;
      const svg = box.firstChild;
      const make = (key, text) => {
        const el = document.createElement("span");
        el.className = `neuron-callout neuron-callout--${key}`;
        el.textContent = text;
        box.append(el);
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("r", "2.5");
        svg.append(line, dot);
        return { key, el, line, dot };
      };
      labels = [make("in", "In · the story so far"), make("math", "The math · on chain"), make("out", "Out · the next word")];
      canvas.parentElement.append(box);
      calloutBox = box;   // shown once the cell has assembled
    }
    let calloutBox = null;
    const setOut = (w) => {
      const L = labels && labels.find((x) => x.key === "out");
      if (!L) return;
      L.el.textContent = w ? `Out · \u201c${w}\u201d` : "Out · the next word";
      L.el.classList.toggle("is-word", !!w);
    };
    let incoming = false, inFlash = false, inFlashUntil = 0;
    function placeCallouts(R) {
      if (!labels) return;
      const w = canvas.clientWidth, h = canvas.clientHeight, a = w / h;
      // A canvas with no size (the entry screen as it's taken away) has nowhere to put a label,
      // and the sums below would come out as "not a number".
      if (!w || !h) return;
      const vx = a > 1 ? a : 1, vy = a > 1 ? 1 : 1 / a;
      const proj = (q) => {
        const x = R[0] * q[0] + R[3] * q[1] + R[6] * q[2], y = R[1] * q[0] + R[4] * q[1] + R[7] * q[2], z = R[2] * q[0] + R[5] * q[1] + R[8] * q[2];
        const s = 1 / (2.8 - z);
        return [((x * s * opts.scale) / vx * 0.5 + 0.5) * w, (1 - ((y * s * opts.scale) / vy + opts.cy) * 0.5 - 0.5) * h, z];
      };
      const soma = proj(anchors.math);
      // each label pushes outward from the cell body along its anchor's direction (smoothed, so
      // it glides as the cell turns); the body's own label sits up and to the right
      for (const L of labels) {
        const p = proj(anchors[L.key]);
        let dx = 0.76, dy = -0.65, dist = 120;
        if (L.key !== "math") {
          dx = p[0] - soma[0]; dy = p[1] - soma[1];
          const n = Math.hypot(dx, dy) || 1;
          dx /= n; dy /= n; dist = 64;
        }
        L.dx = L.dx === undefined ? dx : L.dx + (dx - L.dx) * 0.12;
        L.dy = L.dy === undefined ? dy : L.dy + (dy - L.dy) * 0.12;
        const n2 = Math.hypot(L.dx, L.dy) || 1, ux = L.dx / n2, uy = L.dy / n2;
        const lx = p[0] + ux * dist, ly = p[1] + uy * dist;
        L.line.setAttribute("x1", p[0]); L.line.setAttribute("y1", p[1]);
        L.line.setAttribute("x2", lx); L.line.setAttribute("y2", ly);
        L.dot.setAttribute("cx", p[0]); L.dot.setAttribute("cy", p[1]);
        const left = ux < -0.15;
        L.el.style.transform = `translate(${lx + (left ? -8 : 8)}px, ${ly}px) translate(${left ? "-100%" : "0"}, -50%)`;
        let op = 0.35 + 0.65 * Math.min(1, Math.max(0, (p[2] + 0.6) / 0.9));   // dim when it turns away
        if (L.key === "in" && incoming) op *= 0.2;   // step aside while a signal arrives
        L.el.style.opacity = String(op);
        if (L.key === "in") L.el.classList.toggle("is-word", inFlash);
      }
    }

    // ---- view: yaw and pitch with velocity (the coast), plus a small lean toward the pointer
    let yaw = 0, pitch = 0, vYaw = reduce ? 0 : 0.1, vPitch = 0, leanX = 0, leanY = 0, tLeanX = 0, tLeanY = 0;
    let dragging = false, moved = 0, lastX = 0, lastY = 0, lastT = 0;
    let pulseStart = -1e9, lastFire = 0, active = true, raf = 0, prev = 0;
    const AUTO = reduce ? 0 : 0.1;

    canvas.addEventListener("pointerdown", (e) => {
      dragging = true; moved = 0;
      lastX = e.clientX; lastY = e.clientY; lastT = performance.now();
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add("is-dragging");
      kick();
    });
    canvas.addEventListener("pointermove", (e) => {
      const b = canvas.getBoundingClientRect();
      tLeanX = ((e.clientX - b.left) / b.width - 0.5) * 0.16;
      tLeanY = ((e.clientY - b.top) / b.height - 0.5) * 0.12;
      if (dragging) {
        const now = performance.now(), dt = Math.max(8, now - lastT) / 1000;
        const dx = e.clientX - lastX, dy = e.clientY - lastY;
        moved += Math.abs(dx) + Math.abs(dy);
        yaw += dx * 0.0085;
        pitch = Math.max(-0.9, Math.min(0.9, pitch + dy * 0.0065));
        vYaw = (dx * 0.0085) / dt;
        vPitch = (dy * 0.0065) / dt;
        lastX = e.clientX; lastY = e.clientY; lastT = now;
      }
      kick();
    });
    canvas.addEventListener("pointerleave", () => { tLeanX = tLeanY = 0; kick(); });
    const up = () => {
      if (!dragging) return;
      dragging = false;
      canvas.classList.remove("is-dragging");
      if (moved < 6) fire(true);
    };
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);

    // Firing. Alone, the cell fires at once. In the network, a neighbour fires first; when its
    // pulse reaches its terminals, sparks cross to this cell's branch tips, and then it fires.
    // The live story's word, if one came with the signal, shows at "Out" when the pulse arrives.
    let trans = null, mainAt = 0, word = null, wordUntil = 0, nbTurn = 0;
    function fire(force, w) {
      const now = performance.now();
      if (w) word = w;
      if (force) { pulseStart = now; lastFire = now; kick(); return; }
      if (trans || mainAt || now - pulseStart < 1600) return;
      lastFire = now;
      if (opts.network && anchors && !reduce) {
        const nb = NEIGHBOURS[nbTurn++ % NEIGHBOURS.length];
        nb.fireAt = now;
        trans = { nb, depart: now + 1950 };
        mainAt = now + 1950 + 950;
      } else {
        pulseStart = now;
      }
      kick();
    }
    const behindIntro = () => html.classList.contains("intro-on") && !canvas.closest(".intro");
    let assembleStart = 0;
    const mulv = (M, v) => [M[0] * v[0] + M[3] * v[1] + M[6] * v[2], M[1] * v[0] + M[4] * v[1] + M[7] * v[2], M[2] * v[0] + M[5] * v[1] + M[8] * v[2]];
    function sparks(now) {
      if (!trans || now < trans.depart) return 0;
      const nb = trans.nb;
      const from = mulv(nb.rot, anchors.out).map((x, i) => x * nb.s + nb.off[i]);
      const to = anchors.in;
      const ctrl = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2 + 0.45, (from[2] + to[2]) / 2 + 0.35];
      let k = 0;
      for (let i = 0; i < SPARKS; i++) {
        const t = (now - trans.depart - i * 2.1) / 900;
        if (t <= 0 || t >= 1) continue;
        const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        const spread = 0.012 * (1 - Math.abs(2 * e - 1)) * (i / SPARKS);
        const o = k * 12;
        for (let c = 0; c < 3; c++) {
          const v = (1 - e) * (1 - e) * from[c] + 2 * (1 - e) * e * ctrl[c] + e * e * to[c] + Math.sin(i * 12.7 + c * 4.1) * spread;
          sparkData.setInt16(o + c * 2, Math.round(Math.max(-1, Math.min(1, v / 3)) * 32767), true);
        }
        sparkData.setInt8(o + 6, 0); sparkData.setInt8(o + 7, 0); sparkData.setInt8(o + 8, 127);
        sparkData.setUint8(o + 9, 0); sparkData.setUint8(o + 10, Math.round((i / (SPARKS - 1)) * 255)); sparkData.setUint8(o + 11, 8);
        k++;
      }
      return k;
    }

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      return dpr;
    };
    if ("ResizeObserver" in window) new ResizeObserver(() => kick()).observe(canvas);

    const pulseAt = (now, start, period) => {
      const pt = (now - start) / 2200;
      return pt >= 0 && pt <= 1.15 ? -1.1 + 2.25 * pt : -9;
    };

    function frame(now) {
      raf = 0;
      if (!ready || !active || behindIntro()) return;
      if (!assembleStart) assembleStart = now;
      const asm = reduce ? 1 : Math.min(1, (now - assembleStart) / 2600);
      const dt = prev ? Math.min(now - prev, 50) / 1000 : 0;
      prev = now;
      if (!dragging) {
        vYaw += (AUTO - vYaw) * Math.min(1, dt * 1.4);
        vPitch *= Math.pow(0.04, dt);
        yaw += vYaw * dt;
        pitch += vPitch * dt;
        pitch += (0 - pitch) * Math.min(1, dt * 0.7);
        pitch = Math.max(-0.9, Math.min(0.9, pitch));
      }
      leanX += (tLeanX - leanX) * Math.min(1, dt * 3);
      leanY += (tLeanY - leanY) * Math.min(1, dt * 3);
      if (!reduce && asm >= 1 && now - lastFire > 6500) fire(false);
      if (mainAt && now >= mainAt) { pulseStart = mainAt; mainAt = 0; trans = null; inFlashUntil = now + 1400; }
      incoming = !!(trans && now >= trans.depart - 150);
      inFlash = now < inFlashUntil;
      const pulse = pulseAt(now, pulseStart);
      if (labels && word && pulse > 0.92) { setOut(word); word = null; wordUntil = now + 2800; }
      if (wordUntil && now > wordUntil) { setOut(null); wordUntil = 0; }
      if (calloutBox && asm >= 1) calloutBox.classList.add("is-on");

      const dpr = resize();
      const Y = yaw + leanX, X = pitch + leanY;
      const cy = Math.cos(Y), sy = Math.sin(Y), cp = Math.cos(X), sp = Math.sin(X);
      const R = [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy];   // pitch · yaw, column-major
      const a = canvas.width / canvas.height;
      const base = Math.min(canvas.clientWidth, canvas.clientHeight) / 420;

      // the points: into the high-range buffer (or straight to the canvas without float targets)
      const tg = hdr ? targets(canvas.width, canvas.height) : null;
      gl.bindFramebuffer(gl.FRAMEBUFFER, tg ? tg.scene.f : null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(pts.p);
      gl.bindVertexArray(vao);
      const u = pts.u;
      gl.uniformMatrix3fv(u.uRot, false, R);
      gl.uniform2f(u.uView, a > 1 ? a : 1, a > 1 ? 1 : 1 / a);
      gl.uniform2f(u.uCenter, 0, opts.cy);
      gl.uniform1f(u.uScale, opts.scale);
      gl.uniform1f(u.uDpr, dpr);
      gl.uniform1f(u.uTime, now / 1000);
      gl.uniform1f(u.uMotion, reduce ? 0 : 1);
      gl.uniform1f(u.uHdr, hdr ? 1 : 0);
      gl.uniform1f(u.uAssemble, asm);
      const passes = hdr ? [0] : [0, 1];   // the bloom replaces the halo pass
      for (const halo of passes) {
        gl.uniform1f(u.uHalo, halo);
        gl.uniform1f(u.uSize, (halo ? 12 : 4.6) * base);
        // neighbours first (far), each with its own pulse; then the main cell and the dust
        if (opts.network) {
          for (const nb of NEIGHBOURS) {
            gl.uniformMatrix3fv(u.uInst, false, nb.rot);
            gl.uniform3f(u.uOffset, nb.off[0], nb.off[1], nb.off[2]);
            gl.uniform1f(u.uInstScale, nb.s);
            gl.uniform1f(u.uGain, gain * nb.dim * 2.5 * asm * asm);
            gl.uniform1f(u.uAssemble, 1);
            gl.uniform1f(u.uPulse, reduce ? -9 : nb.fireAt && now - nb.fireAt < 2600 ? pulseAt(now, nb.fireAt) : pulseAt((now + nb.phase * 1000) % 9000, 0));
            gl.drawArrays(gl.POINTS, 0, Math.floor(cell * 0.4));
          }
        }
        gl.uniform1f(u.uAssemble, asm);
        gl.uniformMatrix3fv(u.uInst, false, ID);
        gl.uniform3f(u.uOffset, 0, 0, 0);
        gl.uniform1f(u.uInstScale, 1);
        gl.uniform1f(u.uGain, gain);
        gl.uniform1f(u.uPulse, pulse);
        gl.drawArrays(gl.POINTS, 0, cell);
        gl.drawArrays(gl.POINTS, draw, DUST);
        const ns = sparks(now);
        if (ns) {
          gl.bindVertexArray(sparkVao);
          gl.bindBuffer(gl.ARRAY_BUFFER, sparkBuf);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(sparkData.buffer, 0, ns * 12));
          gl.uniform1f(u.uInstScale, 3);
          gl.uniform1f(u.uPulse, -9);
          gl.drawArrays(gl.POINTS, 0, ns);
          gl.bindVertexArray(vao);
        }
      }
      gl.disable(gl.BLEND);

      if (tg) {
        // bloom: half, quarter and eighth resolution, each blurred twice as wide as the last
        blurInto(tg.scene, tg.h1, tg.h2, 1.0);
        blurInto(tg.h2, tg.q1, tg.q2, 1.0);
        blurInto(tg.q2, tg.e1, tg.e2, 1.5);
        quad(comp, null, [tg.scene.t, tg.h2.t, tg.q2.t, tg.e2.t], (cu) => {
          gl.uniform1i(cu.uScene, 0); gl.uniform1i(cu.uB1, 1); gl.uniform1i(cu.uB2, 2); gl.uniform1i(cu.uB3, 3);
          gl.uniform1f(cu.uExposure, 1.35);
          gl.uniform1f(cu.uBloom, 0.7);
          gl.uniform2f(cu.uFade, opts.network ? 0.1 : 0.04, opts.network ? 0.1 : 0.04);
        });
      }
      if (opts.callouts) placeCallouts(R);
      if (!reduce || asm < 1 || trans || mainAt || wordUntil || dragging || Math.abs(vYaw) > 0.002 || Math.abs(vPitch) > 0.002 || pulse > -9 || Math.abs(tLeanX - leanX) > 0.001) kick();
    }
    function kick() {
      if (!raf && active && !document.hidden) raf = requestAnimationFrame(frame);
    }
    document.addEventListener("visibilitychange", () => { prev = 0; kick(); });
    if ("IntersectionObserver" in window) new IntersectionObserver(([e]) => { prev = 0; active = e.isIntersecting; kick(); }).observe(canvas);
    document.addEventListener("neuron:fire", (e) => fire(false, e.detail && e.detail.word));
    document.addEventListener("intro:leave", () => { prev = 0; kick(); });
    return { fire };
  }

  window.NeuronViewer = { mount };
  for (const c of document.querySelectorAll("[data-neuron-canvas]")) {
    try { mount(c); } catch (e) { c.parentElement.classList.add("no-gl"); console.warn("neuron:", e); }
  }
})();
