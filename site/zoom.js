// How it works, as one continuous zoom (scroll drives it):
//   0 The landing: the claim beside the model drawn as one cell (drag to spin it; it assembles
//     after Enter and fires on each line of the live story); scrolling flies the camera into
//     its cell body, and the 140 blocks stream out of the nucleus in chain order to form
//   1 The chain: the 140 real blocks that hold the first story on Solana's test network,
//     stacked as a cube, confirming one after another.
//   2 A block: fly into one; inside, the model's two transactions glow among everyone else's.
//   3 A step: fly into one transaction; its face is the model itself, every number a cell
//     (brand/model-260k.png), with light running through the layers.
//   4 The math: zoom until the cells are numbers (the real values, as stored) and watch the
//     word "Once" from the word table multiplied by a column of them and added up, whole
//     numbers only.
// Each level ends with its target filling the stage exactly as the next level begins, so the
// hand-off is seamless. Data: brand/zoom-data.json (blocks from Solana, numbers from the model).
// WebGL2 with the neuron's film-style glow; without it, or with reduced motion, the section is
// a still page (the cube, then the math written out).
(() => {
  const section = document.querySelector("[data-zoom]");
  if (!section) return;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const $ = (s) => section.querySelector(s);
  const stage = $("[data-zoom-stage]");
  const canvas = $("[data-zoom-canvas]");
  const mathEl = $("[data-zoom-math]");
  const hud = $("[data-zoom-hud]");
  const levels = [...section.querySelectorAll("[data-level]")];
  const ticks = [...section.querySelectorAll("[data-zoom-tick]")];
  const fmt = (n) => Number(n).toLocaleString("en-US");
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const FOV = (40 * Math.PI) / 180, TAN = Math.tan(FOV / 2);

  // ---- small matrix kit (column-major)
  const persp = (aspect, near, far) => { const f = 1 / TAN, nf = 1 / (near - far); return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]; };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const look = (e, t, up) => { const z = norm(sub(e, t)), x = norm(cross(up, z)), y = cross(z, x); return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1]; };
  const mul = (a, b) => { const r = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let rr = 0; rr < 4; rr++) for (let k = 0; k < 4; k++) r[c * 4 + rr] += a[k * 4 + rr] * b[c * 4 + k]; return r; };
  const lerp = (a, b, t) => a + (b - a) * t;
  const lerp3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

  // ---- data
  let data = null;
  fetch(new URL("brand/zoom-data.json", document.baseURI)).then((r) => r.json()).then((d) => { data = d; buildMath(); start(); }).catch(() => section.classList.add("is-still"));

  // The math level, in the DOM so it's crisp: the 12 x 8 patch of real weights, one column
  // lit, and the sum written out under it.
  function buildMath() {
    const m = data.math;
    const grid = document.createElement("div");
    grid.className = "zm-grid";
    m.patch.forEach((row, r) => row.forEach((v, c) => {
      const cell = document.createElement("span");
      cell.textContent = v;
      if (c === m.col_index) cell.className = "is-col";
      cell.style.setProperty("--d", `${(r * 12 + c) * 6}ms`);
      grid.append(cell);
    }));
    const terms = m.x.slice(0, 8).map((x, i) => `${x < 0 ? `(${x})` : x}×${m.col[i] < 0 ? `(${m.col[i]})` : m.col[i]}`);
    const eq = document.createElement("p");
    eq.className = "zm-eq";
    eq.innerHTML = `<span class="zm-eq__label">“${m.word}” × the lit column</span><span class="zm-eq__terms">${terms.join(" + ")} + … 56 more</span><span class="zm-eq__sum">= ${fmt(m.sum)}</span>`;
    mathEl.append(grid, eq);
    // the still version (reduced motion / no WebGL) shows the math under the text
    const still = section.querySelector("[data-zoom-still]");
    if (still) still.append(eq.cloneNode(true));
  }

  // ---- GL
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: true });
  if (!gl || reduce) { section.classList.add("is-still"); return; }
  const hdr = !!gl.getExtension("EXT_color_buffer_float");
  const compile = (vs, fs) => {
    const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const nm = gl.getActiveUniform(p, i).name; u[nm] = gl.getUniformLocation(p, nm); }
    return { p, u };
  };
  // boxes: instanced unit cubes, drawn as edges (lines) and faint faces
  const BOX_VS2 = `#version 300 es
in vec3 aPos; in vec4 iBox; in vec4 iCol; in vec3 iScale;
uniform mat4 uVP;
out vec4 vCol;
void main() { gl_Position = uVP * vec4(iBox.xyz + aPos * iScale * iBox.w, 1.0); vCol = iCol; }`;
  const BOX_FS = `#version 300 es
precision highp float;
in vec4 vCol; uniform float uFace; out vec4 o;
void main() { float a = vCol.a * uFace; o = vec4(vCol.rgb * a, a); }`;
  // the model plate: the weights texture, coloured, with a light running through it and the
  // cells' edges showing once they're big enough to see
  const PLATE_VS = `#version 300 es
in vec2 aUv; uniform mat4 uVP; uniform vec2 uSize; uniform float uZ, uFlip; out vec2 vUv;
void main() {
  gl_Position = uVP * vec4((aUv.x - 0.5) * uSize.x, (0.5 - aUv.y) * uSize.y, uZ, 1.0);
  vUv = uFlip > 0.5 ? vec2(1.0 - aUv.x, aUv.y) : aUv;   // the far face reads the right way round
}`;
  const PLATE_FS = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uTex; uniform vec2 uTexSize, uClip; uniform float uSweep, uSweepAmp, uAlpha; out vec4 o;
void main() {
  float v = texture(uTex, vUv).r;
  vec3 deep = vec3(0.043, 0.039, 0.059), violet = vec3(0.32, 0.16, 0.62), pink = vec3(0.91, 0.55, 0.80), bone = vec3(0.98, 0.97, 0.95);
  vec3 c = v < 0.4 ? mix(deep, violet, v / 0.4) : v < 0.75 ? mix(violet, pink, (v - 0.4) / 0.35) : mix(pink, bone, (v - 0.75) / 0.25);
  if (v < 0.004) c = deep * 0.6;
  float band = exp(-pow((vUv.x - uSweep) / 0.035, 2.0)) * uSweepAmp;
  c *= 0.6 + 1.15 * band;
  // cell edges: a thin dark line between cells once a cell spans several pixels
  vec2 cell = vUv * uTexSize, f = fract(cell), w = fwidth(cell);
  float px = 1.0 / max(w.x, 1e-5);
  float edge = (px > 6.0) ? max(1.0 - smoothstep(0.0, w.x * 1.5, f.x), 1.0 - smoothstep(0.0, w.y * 1.5, f.y)) : 0.0;
  c *= 1.0 - edge * 0.85;
  float clip = smoothstep(uClip.x, uClip.y, gl_FragCoord.x);   // the cells stay clear of the words
  o = vec4(c * uAlpha * clip, uAlpha * clip);
}`;
  // points: the neuron (brand/neuron-points.bin) and the blocks made of the same points
  // (brand/blocks-points.bin, from docs/brand/art/blocks.py)
  const PTS_VS = `#version 300 es
in vec3 aPos; in vec3 aNrm; in vec3 aAtt; in vec3 aSrc;
uniform mat4 uVP; uniform vec3 uEye;
uniform float uK, uPx, uSize, uAlpha, uTime, uKind, uExpand, uWave, uTarget, uIso, uNear, uMaxPx, uAsm, uPulse;
uniform vec3 uNucOff;
out vec3 vCol; out float vA;
const vec3 VIOLET = vec3(0.60, 0.27, 1.00), PINK = vec3(0.91, 0.55, 0.80), BONE = vec3(0.98, 0.97, 0.95);
void main() {
  vec3 p = aPos / 32767.0 * uK;
  vec3 n = normalize(aNrm + vec3(1e-4));
  float rnd = aAtt.y / 255.0;
  int part = int(aAtt.z + 0.5);
  if (uKind < 0.5) p -= uNucOff;   // the neuron sits with its nucleus on the centre of the chain
  // the gather: each particle of the nucleus streams into the spark at the centre on its own
  // timing, speeding up as it goes, and fades as it arrives (so the centre never piles up)
  float sz = 1.0, gat = 0.0, sIn = 1.0;
  if (uKind < 0.5 && part == 4) {
    gat = smoothstep(0.0, 0.25, uExpand);
    float f = clamp(gat * 1.5 - rnd * 0.5, 0.0, 1.0);
    sIn = 1.0 - f * f;
    p *= sIn;
    sz = mix(0.55, 1.0, sIn);
  }
  vec3 c; float a;
  if (uKind < 0.5) {
    float sig = (aAtt.x > 127.5 ? aAtt.x - 256.0 : aAtt.x) / 127.0;
    c = mix(VIOLET, PINK, smoothstep(-1.0, 0.0, sig) * (1.0 - smoothstep(0.0, 1.0, sig) * 0.4));
    if (part == 0) c = mix(PINK, BONE, 0.25);
    if (part == 4) c = mix(PINK, BONE, 0.75);
    // the opening: every point flies in from a swirling cloud, the cell body first
    float k = 1.0;
    if (uAsm < 1.0) {
      float id = float(gl_VertexID);
      vec3 h = fract(sin(vec3(id * 12.9898, id * 78.233, id * 37.719)) * 43758.5453) - 0.5;
      vec3 sc = normalize(h + 1e-3) * (1.4 + 1.6 * fract(h.x * 91.7)) * uK;
      k = clamp(uAsm * 1.8 - (abs(sig) * 0.55 + rnd * 0.25), 0.0, 1.0);
      k = 1.0 - pow(1.0 - k, 3.0);
      float sw = (1.0 - k) * 2.4;
      sc = vec3(sc.x * cos(sw) - sc.z * sin(sw), sc.y, sc.x * sin(sw) + sc.z * cos(sw));
      p = mix(sc, p, k);
    }
    float rim = pow(1.0 - abs(dot(n, normalize(uEye - p))), 2.4);
    a = (0.05 + 0.16 * rim) * (0.85 + 0.15 * sin(uTime * (1.0 + rnd * 2.5) + rnd * 50.0));
    // the action potential: a bright front with an afterglow, tips -> cell body -> axon end
    float d = uPulse - sig;
    float front = exp(-pow(d / 0.03, 2.0)) * step(-8.0, uPulse);
    float trail = d > 0.0 ? exp(-d / 0.16) * 0.45 * step(-8.0, uPulse) : 0.0;
    c = mix(c, BONE, clamp(front, 0.0, 1.0) * 0.8);
    a += (front + trail) * 0.1;
    if (part == 6) a += exp(-pow((uPulse - 1.0) / 0.06, 2.0)) * 0.5;
    // the spark: the nucleus flares at the centre, then dims as the cell condenses
    if (part == 4) {
      // streaming in it brightens a little, then fades into the spark as it arrives
      a = 0.25 * (1.0 + 0.5 * (1.0 - sIn) * step(0.001, gat)) * smoothstep(0.03, 0.4, sIn);
    }
    // the cell body fades around the cube as it forms
    if (part == 0) a *= 1.0 - smoothstep(0.2, 0.6, uExpand);
    a *= mix(0.25, 1.0, k);
  } else {
    float b = aAtt.x;
    bool tgt = abs(b - uTarget) < 0.5;
    // each point is a particle of the nucleus, gathered into the spark at the centre (aSrc, on
    // the same side as its place in the cube); it bursts straight out, the inner blocks first,
    // fast at first and settling into place
    float reach = length(p) / 4.6;
    float k = clamp((uExpand - 0.25) * 2.6 - reach * 0.6 - rnd * 0.15, 0.0, 1.0);   // inner blocks first
    float landed = step(0.999, k);
    float kt = k;
    k = 1.0 - (1.0 - k) * (1.0 - k);   // leaves the spark fast, settles into its place
    p = mix(aSrc, p, k);
    float age = uWave - b;
    float fresh = age >= 0.0 && age < 3.0 ? 1.0 - age / 3.0 : 0.0;
    c = tgt ? PINK : mix(VIOLET, PINK, 0.25);
    c = mix(c, BONE, fresh * 0.6);
    c = mix(mix(BONE, VIOLET, 0.3), c, smoothstep(0.6, 1.0, k));   // pale in flight, violet as it lands
    a = (part == 9 ? 0.21 : 0.045) * (1.0 + fresh * 2.2 + (tgt ? 0.8 : 0.0));
    a *= tgt ? 1.0 : uIso;
    // edges seen end-on (corners pointing at you) stack up behind each other into a hot line
    // when you look along a diagonal: dim them
    a *= 1.0 - 0.65 * pow(abs(dot(n, normalize(uEye - p))), 6.0);
    // in flight it's brighter (spread out on its way, it would read dim), settling as it lands;
    // it shows from a little way out of the spark
    a *= mix(2.0, 1.0, smoothstep(0.55, 1.0, kt)) * smoothstep(0.08, 0.22, kt);
    // depth: the near side of the cube brighter, the far side softer (and columns seen face-on
    // don't stack into stripes)
    a *= mix(0.35, 1.0, clamp(dot(p, normalize(uEye)) / 4.6 * 0.5 + 0.5, 0.0, 1.0));
  }
  gl_Position = uVP * vec4(p, 1.0);
  float w = gl_Position.w;
  float px = uSize * uPx / max(w, 1e-4) * sz;
  a *= smoothstep(uNear, uNear * 3.0, w);   // nothing glares as the camera passes it
  a *= min(1.0, px / 1.2);
  a *= min(1.0, uMaxPx / max(px, 1.0));   // a point bigger than the cap spreads its light thinner
  gl_PointSize = clamp(px, 1.2, uMaxPx);
  vA = a * uAlpha;
  if (vA < 0.0008) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);   // invisible: skip it (no fill cost)
  vCol = c;
}`;
  const PTS_FS = `#version 300 es
precision highp float;
in vec3 vCol; in float vA; out vec4 o;
void main() { float r = length(gl_PointCoord - 0.5) * 2.0; if (r > 1.0) discard; float a = exp(-r * r * 7.0) * vA; o = vec4(vCol * a, a); }`;
  // the spark, drawn exactly per pixel at the nucleus's place on screen: a small round point of light
  const FLARE_VS = `#version 300 es
uniform vec2 uC, uH;   // centre and half size, in clip space
out vec2 vP;
void main() {
  vec2 q = vec2(gl_VertexID == 1 || gl_VertexID == 2 || gl_VertexID == 4 ? 1.0 : -1.0, gl_VertexID >= 2 && gl_VertexID != 3 ? 1.0 : -1.0);
  if (gl_VertexID == 3) q = vec2(-1.0, -1.0);
  if (gl_VertexID == 5) q = vec2(-1.0, 1.0);
  vP = q;
  gl_Position = vec4(uC + q * uH, 0.0, 1.0);
}`;
  const FLARE_FS = `#version 300 es
precision highp float;
in vec2 vP; uniform vec2 uPx; uniform float uI, uB; out vec4 o;
void main() {
  float r = length(vP * uPx);                      // pixels from the centre
  float rc = 2.0 + uPx.y * 0.012;                  // the core: a small, round, sharp-edged point
  float core = 1.0 - smoothstep(rc - 0.8, rc + 0.8, r);
  float glow = exp(-r / (rc * 2.2)) * 0.5;         // a tight glow, no rays
  vec3 c = vec3(1.0, 0.96, 0.99) * core * 2.2 * uI + vec3(0.9, 0.82, 0.92) * glow * uI * 0.45;
  o = vec4(c, 0.0);
}`;
  const VQ = `#version 300 es
out vec2 vUv; void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
  const FBLUR = `#version 300 es
precision highp float; in vec2 vUv; uniform sampler2D uTex; uniform vec2 uDir; out vec4 o;
void main() { vec4 c = texture(uTex, vUv) * 0.2270270270;
  c += (texture(uTex, vUv + uDir * 1.3846153846) + texture(uTex, vUv - uDir * 1.3846153846)) * 0.3162162162;
  c += (texture(uTex, vUv + uDir * 3.2307692308) + texture(uTex, vUv - uDir * 3.2307692308)) * 0.0702702703; o = c; }`;
  const FCOMP = `#version 300 es
precision highp float; in vec2 vUv; uniform sampler2D uScene, uB1, uB2, uB3; uniform float uExposure, uBloom; out vec4 o;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec3 h = texture(uScene, vUv).rgb + (texture(uB1, vUv).rgb * 0.5 + texture(uB2, vUv).rgb * 0.7 + texture(uB3, vUv).rgb * 0.9) * uBloom;
  vec3 c = aces(h * uExposure);
  c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  float a = clamp(max(c.r, max(c.g, c.b)) * 1.2, 0.0, 1.0);
  o = vec4(min(c, vec3(a)), a);
}`;
  let boxP, plateP, blurP, compP, ptsP, flareP;
  const flareVao = null;
  try {
    boxP = compile(BOX_VS2, BOX_FS); plateP = compile(PLATE_VS, PLATE_FS); ptsP = compile(PTS_VS, PTS_FS); flareP = compile(FLARE_VS, FLARE_FS);
    if (hdr) { blurP = compile(VQ, FBLUR); compP = compile(VQ, FCOMP); }
  } catch (e) { section.classList.add("is-still"); console.warn("zoom:", e); return; }

  // unit cube: 12 edges (lines) and 12 triangles (faces)
  const V = [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5], [-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]];
  const E = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7];
  const F = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 3, 2, 6, 3, 6, 7, 1, 5, 6, 1, 6, 2, 0, 3, 7, 0, 7, 4];
  const MAXI = 400;
  const inst = new Float32Array(MAXI * 11);   // center xyz, size, rgba, scale xyz
  const mkBoxVao = (idx) => {
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(idx.flatMap((i) => V[i])), gl.STATIC_DRAW);
    const la = gl.getAttribLocation(boxP.p, "aPos"); gl.enableVertexAttribArray(la); gl.vertexAttribPointer(la, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    const at = (n, size, off) => { const l = gl.getAttribLocation(boxP.p, n); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, 44, off); gl.vertexAttribDivisor(l, 1); };
    at("iBox", 4, 0); at("iCol", 4, 16); at("iScale", 3, 32);
    return { vao, n: idx.length };
  };
  const instBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, instBuf); gl.bufferData(gl.ARRAY_BUFFER, inst.byteLength, gl.DYNAMIC_DRAW);
  const edges = mkBoxVao(E), faces = mkBoxVao(F);
  // the plate
  const plateVao = gl.createVertexArray(); gl.bindVertexArray(plateVao);
  const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]), gl.STATIC_DRAW);
  const lp = gl.getAttribLocation(plateP.p, "aUv"); gl.enableVertexAttribArray(lp); gl.vertexAttribPointer(lp, 2, gl.FLOAT, false, 0, 0);
  const tex = gl.createTexture();
  const TW = 1218, TH = 272;
  const img = new Image(); img.src = "brand/model-260k.png";
  img.onload = () => {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  };

  // the point clouds
  const clouds = {};
  let nucleusC = [0, 0, 0];
  const loadCloud = (name, url) => fetch(new URL(url, document.baseURI)).then((r) => r.arrayBuffer()).then((buf) => {
    const n = new DataView(buf).getUint32(4, true);
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(buf, 8, n * 12), gl.STATIC_DRAW);
    const at = (nm, size, type, norm, off) => { const l = gl.getAttribLocation(ptsP.p, nm); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, type, norm, 12, off); };
    at("aPos", 3, gl.SHORT, false, 0); at("aNrm", 3, gl.BYTE, true, 6); at("aAtt", 3, gl.UNSIGNED_BYTE, false, 9);
    const phone = matchMedia("(max-width: 720px)").matches;
    clouds[name] = { vao, n: name === "neuron" && phone ? Math.floor(n / 2) : n, gain: name === "neuron" && phone ? 2 : 1, dv: new DataView(buf, 8), count: n };
    if (clouds.neuron && clouds.blocks) pairSources();
  });
  // Each point of the cube starts as a particle of the nucleus (part 4), gathered into the spark
  // at the centre, on the same side as its place in the cube, so the burst flies straight out:
  // bucket the nucleus's particles by direction, and give each cube point one from its bucket.
  function pairSources() {
    const N = clouds.neuron, B = clouds.blocks;
    const TH = 12, PH = 24, buckets = Array.from({ length: TH * PH }, () => []);
    const dirKey = (x, y, z) => { const r = Math.hypot(x, y, z) || 1, th = Math.acos(Math.max(-1, Math.min(1, y / r))), ph = Math.atan2(z, x) + Math.PI;
      return Math.min(TH - 1, Math.floor((th / Math.PI) * TH)) * PH + Math.min(PH - 1, Math.floor((ph / (2 * Math.PI)) * PH)); };
    // the nucleus's centre (the neuron is drawn with it on the origin, where the spark is)
    const nuc = []; let ncx = 0, ncy = 0, ncz = 0;
    for (let i = 0; i < N.count; i++) {
      if (N.dv.getUint8(i * 12 + 11) !== 4) continue;
      const x = N.dv.getInt16(i * 12, true) / 32767 * NK, y = N.dv.getInt16(i * 12 + 2, true) / 32767 * NK, z = N.dv.getInt16(i * 12 + 4, true) / 32767 * NK;
      nuc.push([x, y, z]); ncx += x; ncy += y; ncz += z;
    }
    nucleusC = [ncx / nuc.length, ncy / nuc.length, ncz / nuc.length];
    // each cube particle leaves from a point at the spark, on the side it's heading for
    const src = [];
    for (const [x, y, z] of nuc) {
      const q = [(x - nucleusC[0]) * 0.02, (y - nucleusC[1]) * 0.02, (z - nucleusC[2]) * 0.02];
      buckets[dirKey(q[0], q[1], q[2])].push(src.length); src.push(q);
    }
    const out = new Float32Array(B.count * 3);
    for (let i = 0; i < B.count; i++) {
      const x = B.dv.getInt16(i * 12, true), y = B.dv.getInt16(i * 12 + 2, true), z = B.dv.getInt16(i * 12 + 4, true);
      let key = dirKey(x, y, z), list = buckets[key];
      for (let ring = 1; !list.length && ring < PH; ring++) list = buckets[(Math.floor(key / PH) * PH) + ((key % PH) + ring) % PH];
      const s = list.length ? src[list[(i * 7919) % list.length]] : src[i % src.length];
      out[i * 3] = s[0]; out[i * 3 + 1] = s[1]; out[i * 3 + 2] = s[2];
    }
    gl.bindVertexArray(B.vao);
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, out, gl.STATIC_DRAW);
    const l = gl.getAttribLocation(ptsP.p, "aSrc"); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, 0, 0);
  }
  loadCloud("neuron", "brand/neuron-points.bin");
  loadCloud("blocks", "brand/blocks-points.bin");
  function drawCloud(name, vp, eye, o) {
    const c = clouds[name];
    if (!c) return;
    gl.useProgram(ptsP.p);
    const u = ptsP.u;
    gl.uniformMatrix4fv(u.uVP, false, vp);
    gl.uniform3f(u.uEye, eye[0], eye[1], eye[2]);
    gl.uniform1f(u.uK, o.k); gl.uniform1f(u.uPx, canvas.height / (2 * TAN)); gl.uniform1f(u.uSize, o.size);
    gl.uniform1f(u.uAlpha, o.alpha * c.gain * (hdr ? 1.5 : 1)); gl.uniform1f(u.uTime, o.t);
    gl.uniform1f(u.uKind, name === "neuron" ? 0 : 1); gl.uniform1f(u.uExpand, o.expand ?? 1);
    gl.uniform1f(u.uWave, o.wave ?? 999); gl.uniform1f(u.uTarget, o.target ?? TARGET); gl.uniform3f(u.uNucOff, nucleusC[0], nucleusC[1], nucleusC[2]); gl.uniform1f(u.uIso, o.iso ?? 1); gl.uniform1f(u.uNear, o.near); gl.uniform1f(u.uAsm, o.asm ?? 1); gl.uniform1f(u.uPulse, o.pulse ?? -9); gl.uniform1f(u.uMaxPx, 9 * Math.min(devicePixelRatio || 1, 2));
    gl.bindVertexArray(c.vao); gl.drawArrays(gl.POINTS, 0, c.n);
  }

  // HDR targets
  let T = null;
  const target = (w, h) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return { t, f, w, h }; };
  const targets = (w, h) => {
    if (T && T.w === w && T.h === h) return T;
    if (T) for (const k of ["scene", "h1", "h2", "q1", "q2", "e1", "e2"]) { gl.deleteTexture(T[k].t); gl.deleteFramebuffer(T[k].f); }
    const d = (x, n) => Math.max(1, Math.round(x / n));
    T = { w, h, scene: target(w, h), h1: target(d(w, 2), d(h, 2)), h2: target(d(w, 2), d(h, 2)), q1: target(d(w, 4), d(h, 4)), q2: target(d(w, 4), d(h, 4)), e1: target(d(w, 8), d(h, 8)), e2: target(d(w, 8), d(h, 8)) };
    return T;
  };
  const quad = (prog, dst, texs, setup) => { gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.f : null); gl.viewport(0, 0, dst ? dst.w : canvas.width, dst ? dst.h : canvas.height); gl.useProgram(prog.p);
    texs.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); }); setup(prog.u); gl.drawArrays(gl.TRIANGLES, 0, 3); };
  const blurInto = (src, a, b) => { quad(blurP, a, [src.t], (u) => { gl.uniform1i(u.uTex, 0); gl.uniform2f(u.uDir, 1 / src.w, 0); }); quad(blurP, b, [a.t], (u) => { gl.uniform1i(u.uTex, 0); gl.uniform2f(u.uDir, 0, 1 / a.h); }); };

  // ---- the scenes
  const PINK = [0.91, 0.55, 0.8], VIOLET = [0.6, 0.27, 1.0], BONE = [0.98, 0.97, 0.95], GREEN = [0.08, 0.95, 0.58];
  // 1: the chain. 140 blocks in a 5 x 6 x 5 stack, filled bottom to top as they confirm.
  const NX = 5, NY = 6, NZ = 5, PITCH = 1.0, BS = 0.78;
  const cellPos = (i) => { const x = i % NX, z = Math.floor(i / NX) % NZ, y = Math.floor(i / (NX * NZ)); return [(x - (NX - 1) / 2) * PITCH, (y - (NY - 1) / 2) * PITCH, (z - (NZ - 1) / 2) * PITCH]; };
  const TARGET = 3 + 4 * NX + 3 * NX * NZ;   // a block on the front face, a little right of centre
  // 2: inside a block. A plane of transaction slabs, each with the plate's proportions; the
  // model's two glow, the rest are other people's.
  const SW = 0.15, SH = SW * (TH / TW), GX = 5, GY = 9, OURS = [22, 23];
  const slabPos = (i) => { const x = i % GX, y = Math.floor(i / GX); return [(x - (GX - 1) / 2) * 0.185, ((GY - 1) / 2 - y) * 0.095, 0]; };
  // 3: the plate. The patch the last level zooms to: layer 1's query weights, inputs 0-7 x
  // outputs 0-11 (atlas pixels x 142-153, y 0-7).
  const PW = 1, PH = PW * (TH / TW);
  const SLAB = 0.08;   // the slab's depth at the plate's scale (a transaction is 0.012 deep and 0.15 wide)
  const patch = { x0: 142, y0: 0, w: 12, h: 8 };

  let L = 0, Lv = 0, prev = 0, raf = 0, visible = false, plateDim = 1, stepVis = [1, 0, 0, 0, 0], spinYaw = 0, lineIn = [0, 1, 1, 0, 0];
  let asmStart = 0, pulseStart = -1e9, lastFire = 0, dragging = false, lx = 0, ly = 0, lt = 0;
  const html = document.documentElement;
  const heroText = section.querySelector("[data-journey-hero]"), stepsText = section.querySelector("[data-journey-steps]"), hint = section.querySelector("[data-zoom-hint]");
  document.addEventListener("neuron:fire", () => { const n = performance.now(); if (n - pulseStart > 1600) { pulseStart = n; lastFire = n; } });
  // drag to spin (the whole journey shares the orbit, so a turned neuron stays turned)
  canvas.addEventListener("pointerdown", (e) => { dragging = true; lx = e.clientX; ly = e.clientY; lt = performance.now(); canvas.setPointerCapture(e.pointerId); canvas.classList.add("is-dragging"); });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const n = performance.now(), dt = Math.max(8, n - lt) / 1000, dx = e.clientX - lx, dy = e.clientY - ly;
    yawOff -= dx * 0.008; pitchOff = clamp(pitchOff + dy * 0.004, -0.5, 0.6);
    yawVel = (-dx * 0.008) / dt; pitchVel = (dy * 0.004) / dt;
    lx = e.clientX; ly = e.clientY; lt = n;
  });
  const up = () => { dragging = false; canvas.classList.remove("is-dragging"); };
  canvas.addEventListener("pointerup", up); canvas.addEventListener("pointercancel", up);
  document.addEventListener("intro:leave", () => { asmStart = 0; if (visible && !raf) { prev = 0; raf = requestAnimationFrame(render); } });
  // On wide screens the stage is full-bleed behind the text: the subject sits in the right part
  // of it (a fraction f of the width, its centre shifted by sx in clip space).
  const VIEW = { f: 1, sx: 0 };
  const fillDist = (halfW, halfH, aspect) => Math.max(halfH / TAN, halfW / (TAN * aspect * VIEW.f));
  const proj = (aspect, near, far) => mul([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, VIEW.sx, 0, 0, 1], persp(aspect, near, far));
  let yawOff = 0, yawVel = 0, pitchOff = 0, pitchVel = 0;
  // the camera sways gently around a three-quarter view (never face-on to the cube, where its
  // columns of edges would line up into stripes); a drag turns it further
  const orbitDir = (t, u) => { const o = (0.22 * Math.sin(t * 0.1) - 0.18 + yawOff + spinYaw) * (1 - u); const el = 0.32 + pitchOff * (1 - u); return [Math.sin(o + 0.6) * Math.cos(el), Math.sin(el), Math.cos(o + 0.6) * Math.cos(el)]; };
  const NK = 165;
  // monotone cubic through (X, Y): smooth speed, never overshoots, zero speed at both ends
  const pchip = (X, Y, x) => {
    const n = X.length, h = [], d = [], m = new Array(n).fill(0);
    for (let i = 0; i < n - 1; i++) { h.push(X[i + 1] - X[i]); d.push((Y[i + 1] - Y[i]) / h[i]); }
    for (let i = 1; i < n - 1; i++) if (d[i - 1] * d[i] > 0) { const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1]; m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]); }
    if (x <= X[0]) return Y[0];
    if (x >= X[n - 1]) return Y[n - 1];
    let i = 0; while (x > X[i + 1]) i++;
    const t = (x - X[i]) / h[i], t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * Y[i] + (t3 - 2 * t2 + t) * h[i] * m[i] + (-2 * t3 + 3 * t2) * Y[i + 1] + (t3 - t2) * h[i] * m[i + 1];
  };   // the neuron's size in block units: its cell body is big enough to hold the chain

  function scene(now, L, aspect, calm = 0) {   // calm: 0..1 holds back the highlights (for the hand-over)
    // returns { vp, boxes:[{c,s,col,scale,face}], plate:{vp, alpha, sweep} }
    const out = { boxes: [], plate: null, vp: null };
    const t = now / 1000;
    const lvl = Math.min(2, Math.floor(L)), u = ease(clamp(L - lvl));
    if (lvl === 0) {
      // the chain: orbiting the stack, then flying to the target block's front face
      // every block is confirmed (the chain poured out of the neuron); a confirmation wave runs
      // through them in chain order, and the readout follows it
      const wave = Math.floor((t * 6) % 160);
      const confirmed = 140;
      const far = 15, near = fillDist(BS / 2 * 1.02, BS / 2 * 1.02, aspect) + BS / 2;
      const tp = cellPos(TARGET);
      const dir0 = orbitDir(t, u);
      const dir = norm(lerp3(dir0, [0, 0, 1], u));
      const dist = far * Math.pow(near / far, u);
      const look0 = lerp3([0, 0, 0], tp, u);
      const eye = [look0[0] + dir[0] * dist, look0[1] + dir[1] * dist, look0[2] + dir[2] * dist];
      out.vp = mul(proj(aspect, Math.max(0.01, dist * 0.05), dist + 30), look(eye, look0, [0, 1, 0]));
      for (let i = 0; i < NX * NY * NZ; i++) {
        if (i >= 140) continue;
        const on = i < confirmed || u > 0.05;
        const age = wave - i;
        const fresh = on && age >= 0 && age < 3 ? 1 - age / 3 : 0;
        const tgt = i === TARGET;
        const col = tgt && calm < 0.5 ? PINK : VIOLET;
        // as the camera closes in, every block but the target fades, so it stands alone
        const iso = tgt ? 1 : 1 - clamp((u - 0.45) / 0.4);
        const g = (!on ? 0.06 : 0.16 + (fresh * 1.1 + (tgt ? 0.6 + 0.3 * Math.sin(t * 3) : 0)) * (1 - calm)) * iso;
        if (iso <= 0.001) continue;
        const clear = tgt ? 1 - 0.85 * clamp((u - 0.7) / 0.3) : 1;   // its walls clear as we arrive
        out.boxes.push({ c: cellPos(i), s: BS, col: [col[0] * g, col[1] * g, col[2] * g], scale: [1, 1, 1], a: clear });
      }
      out.blockInfo = data.blocks[TARGET % data.blocks.length];
      out.confirmed = Math.min(140, wave + 1);
      out.eye = eye; out.wave = wave; out.iso = 1 - clamp((u - 0.45) / 0.4); out.dist = dist; out.u = u;
    } else if (lvl === 1) {
      // inside the block (unit cube): through its face to the plane of transactions, then to one of ours
      const start = fillDist(0.51, 0.51, aspect) + 0.5;
      const tp = slabPos(OURS[0]);
      const end = fillDist(SW / 2 * 1.04, SH / 2 * 1.04, aspect);
      const dist = start * Math.pow(end / start, u);
      const look0 = lerp3([0, 0, 0], tp, u);
      const eye = [look0[0], look0[1], look0[2] + dist];
      out.vp = mul(proj(aspect, Math.max(0.0005, dist * 0.05), dist + 5), look(eye, look0, [0, 1, 0]));
      const fade = 1 - clamp(u * 5);   // the block's own walls fade as we pass through
      out.boxes.push({ c: [0, 0, 0], s: 1, col: PINK.map((x) => x * 0.22 * fade), scale: [1, 1, 1], a: fade * 0.5 });
      for (let i = 0; i < GX * GY; i++) {
        const ours = OURS.includes(i);
        const g = ours ? (1.1 + 0.4 * Math.sin(t * 3 + i)) * (1 - 0.8 * ease(clamp((u - 0.25) / 0.6))) : 0.13;
        const col = ours ? PINK : VIOLET;
        out.boxes.push({ c: slabPos(i), s: 1, col: col.map((x) => x * g), scale: [SW, SH, 0.012], a: 1 });
      }
    } else {
      // The transaction's face: the model's numbers. The camera holds on it while step 4 reads,
      // swings half way round the slab (rising a little and easing back so the whole of it stays
      // in view), and dives into the patch of numbers from the far side. The far side shows the
      // numbers the right way round, so the patch lands under the grid of values exactly as it
      // would from the front.
      const f = clamp(L - lvl), sm = (a, b, x) => { const q = clamp((x - a) / (b - a)); return q * q * (3 - 2 * q); };
      const start = fillDist(PW / 2 * 1.04, PH / 2 * 1.04, aspect);
      const px = (patch.x0 + patch.w / 2) / TW, py = (patch.y0 + patch.h / 2) / TH;
      const tpBack = [-(px - 0.5) * PW, (0.5 - py) * PH, -SLAB];   // the patch, on the far face
      const end = fillDist((patch.w / TW) * PW / 2 / 0.58, (patch.h / TH) * PH / 2 / 0.58, aspect);
      const k = ease(clamp((f - 0.15) / 0.47));   // the half turn
      const z = ease(clamp((f - 0.58) / 0.42));   // the dive
      const yaw = Math.PI * k, el = 0.22 * Math.sin(Math.PI * k);
      const base = start * (1 - 0.05 * sm(0, 0.15, f));   // a slight push in while step 4 reads
      const dist = base * (1 + 0.2 * Math.sin(Math.PI * k)) * Math.pow(end / base, z);
      const look0 = lerp3([0, 0, -SLAB * k], tpBack, z);
      const dir = [Math.sin(yaw) * Math.cos(el), Math.sin(el), Math.cos(yaw) * Math.cos(el)];
      const eye = [look0[0] + dir[0] * dist, look0[1] + dir[1] * dist, look0[2] + dir[2] * dist];
      out.vp = mul(proj(aspect, dist * 0.01, dist * 10), look(eye, look0, [0, 1, 0]));
      out.look = look0;
      // the slab's body shows only while it turns (face on, it is just the face, as before)
      const body = Math.sin(Math.PI * Math.min(1, k * 1.15)) * (1 - z);
      if (body > 0.002) out.slab = { c: [0, 0, -SLAB / 2], s: 1, col: PINK.map((x) => x * 0.3), scale: [PW, PH, SLAB], a: body };
      // the face toward the camera (only one: the light adds up, so both would show through);
      // the light sweep reads across the whole plate, but fades before the dive, where it would
      // cover the screen and strobe
      const back = eye[2] < -SLAB / 2;
      out.plate = { alpha: plateDim, sweep: ((t * 0.18) % 1.3) - 0.15, sweepAmp: 1 - sm(0.5, 0.66, f), flip: back ? 1 : 0, z: back ? -SLAB : 0 };
    }
    return out;
  }

  function drawBoxes(vp, boxes, faceA) {
    let n = 0;
    for (const b of boxes) {
      if (n >= MAXI) break;
      const o = n * 11;
      inst.set([b.c[0], b.c[1], b.c[2], b.s, b.col[0], b.col[1], b.col[2], b.a, b.scale[0], b.scale[1], b.scale[2]], o);
      n++;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, inst, 0, n * 11);
    gl.useProgram(boxP.p);
    gl.uniformMatrix4fv(boxP.u.uVP, false, vp);
    gl.uniform1f(boxP.u.uFace, faceA);
    gl.bindVertexArray(faces.vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, faces.n, n);
    gl.uniform1f(boxP.u.uFace, 2.2);
    gl.bindVertexArray(edges.vao); gl.drawArraysInstanced(gl.LINES, 0, edges.n, n);
  }

  function render(now) {
    raf = 0;
    if (!visible || !data || html.classList.contains("intro-on")) return;
    if (!dragging) {
      const k = Math.exp(-((now - (prev || now)) / 1000) * 2.2);
      yawOff += yawVel * ((now - (prev || now)) / 1000); yawVel *= k;
      pitchOff = clamp(pitchOff + pitchVel * ((now - (prev || now)) / 1000), -0.5, 0.6); pitchVel *= k;
      pitchOff *= Math.exp(-((now - (prev || now)) / 1000) * 0.5);
    }
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const aspect = w / h;
    // scroll: progress through the pinned section -> zoom level with holds at each level
    const r = section.getBoundingClientRect();
    const run = section.offsetHeight - stage.parentElement.offsetHeight;
    const p = clamp((64 - r.top) / Math.max(1, run));
    // scroll -> zoom level, paced so a steady scroll gives steady motion: each stretch gets scroll
    // in proportion to how much the picture changes over it (measured frame by frame), with a
    // hold only on the landing and for reading the math at the end. The last level (the model's
    // numbers: a hold, a half turn round the slab, a dive) runs evenly; its own easing paces it.
    const KEY = [[0.0,  0],  [0.0435,  0],  [0.1259,  0.1148],  [0.188,  0.2295],  [0.2096,  0.3],  [0.21401,  0.3188],  [0.21842,  0.3404],  [0.22283,  0.3626],  [0.22723,  0.3835],  [0.23164,  0.4012],  [0.23605,  0.4159],  [0.24046,  0.4291],  [0.24486,  0.4411],  [0.24927,  0.4526],  [0.25368,  0.4638],  [0.25808,  0.4754],  [0.26249,  0.4876],  [0.2669,  0.5011],  [0.27131,  0.5157],  [0.27571,  0.5313],  [0.28012,  0.5475],  [0.28453,  0.5643],  [0.28894,  0.5813],  [0.29334,  0.5984],  [0.29775,  0.6153],  [0.30216,  0.632],  [0.30657,  0.6481],  [0.31097,  0.6635],  [0.31538,  0.6778],  [0.31979,  0.6911],  [0.3242,  0.704],  [0.3286,  0.7166],  [0.33301,  0.7293],  [0.33742,  0.7426],  [0.34183,  0.7567],  [0.34623,  0.7719],  [0.35064,  0.7887],  [0.35505,  0.8073],  [0.35946,  0.8265],  [0.36386,  0.8468],  [0.36827,  0.8693],  [0.37268,  0.8949],  [0.37709,  0.9246],  [0.38149,  0.9593],  [0.3859,  1.0],  [0.393,  1.1191],  [0.4044,  1.245],  [0.4088,  1.2799],  [0.4423,  1.4076],  [0.5019,  1.5802],  [0.5108,  1.6031],  [0.5241,  1.6488],  [0.5342,  1.6945],  [0.5406,  1.7174],  [0.5456,  1.7402],  [0.5588,  1.833],  [0.5625,  1.8793],  [0.5641,  1.9135],  [0.5717,  1.9916],  [0.5758,  2.0833],  [0.5781,  2.1204],  [0.6041,  2.3495],  [0.6586,  2.7491],  [0.6689,  2.8501],  [0.672,  2.8915],  [0.6735,  2.9482],  [0.6761,  2.9911],  [0.6772,  3.0],  [0.8758,  4.0],  [1,  4]];
    let target = 4;
    for (let i = 1; i < KEY.length; i++) if (p <= KEY[i][0]) { const [p0, l0] = KEY[i - 1], [p1, l1] = KEY[i]; target = lerp(l0, l1, (p - p0) / Math.max(1e-6, p1 - p0)); break; }
    // a critically damped spring: the zoom accelerates and settles softly, however the page scrolls
    {
      const dt = Math.min(0.05, (now - (prev || now)) / 1000), w = 7.5;
      Lv += (w * w * (target - L) - 2 * w * Lv) * dt;
      L += Lv * dt;
      if (Math.abs(target - L) < 1e-4 && Math.abs(Lv) < 1e-4) { L = target; Lv = 0; }
    }
    prev = now;
    const Lc = Math.min(L, 3.9999);
    const t = now / 1000;
    const wide = matchMedia("(min-width: 1000px) and (min-height: 700px)").matches;
    VIEW.f = wide ? 0.6 : 1; VIEW.sx = wide ? 1 - VIEW.f : 0;

    const tg = hdr ? targets(w, h) : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, tg ? tg.scene.f : null);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    let S = {};
    if (Lc < 1) {
      // 0: the neuron. Same camera as the chain (it orbits with it), flying from the whole cell
      // into its cell body; the chain pours out of the nucleus as we arrive, and the cell itself
      // fades as we pass inside it.
      const u = ease(Lc);
      if (!asmStart) asmStart = now;
      const asm = reduce ? 1 : clamp((now - asmStart) / 2600);
      if (asm >= 1 && now - lastFire > 6500) { pulseStart = now; lastFire = now; }
      const pt = (now - pulseStart) / 2200;
      const pulse = pt >= 0 && pt <= 1.15 ? -1.1 + 2.25 * pt : -9;
      // as you scroll in, the neuron turns once, a full 360 degrees, finishing as the nucleus
      // starts to gather, so the burst and the cube keep their angle
      spinYaw = -2 * Math.PI * ease(clamp(Lc / 0.36));
      const dir = orbitDir(t, 0);
      spinYaw = 0;
      // one continuous path, no stops: quick toward the cell body, slowing to a drift while the
      // nucleus gathers into the spark, then gathering speed as the burst blooms toward you.
      // g is the share of the (log) distance covered; its two parts overlap so its speed never
      // reaches zero.
      const D0 = fillDist(NK * 1.04, NK * 1.04, aspect), D1 = 15;
      const Dm = Math.max(fillDist(25, 25, aspect), 30);
      const gm = Math.log(D0 / Dm) / Math.log(D0 / D1);   // the share that brings the cell body into full view
      const outC = (x) => 1 - Math.pow(1 - clamp(x), 3);
      let dist;
      if (Lc <= 0.4) dist = D0 * Math.pow(D1 / D0, gm * outC(Lc / 0.4));   // the approach (as before)
      else {
        // in log distance, a monotone curve through: the cell body (Lc 0.4), drifting in through
        // the gather to the spark (0.5), moving in with the burst (0.62), settling on the chain (1)
        const X = [0.4, 0.5, 0.62, 1.0], Y = [Math.log(Dm), Math.log(Dm * 0.68), Math.log(Math.min(Dm * 0.5, D1 * 1.65)), Math.log(D1)];
        dist = Math.exp(pchip(X, Y, Lc));
      }
      const eye = [dir[0] * dist, dir[1] * dist, dir[2] * dist];
      const vp = mul(proj(aspect, Math.max(0.05, dist * 0.01), dist + NK * 3), look(eye, [0, 0, 0], [0, 1, 0]));
      const pour = clamp((Lc - 0.4) / 0.4);   // 0 -> 0.25 the gather (spark at 0.25), then the burst
      drawCloud("neuron", vp, eye, { k: NK, size: NK * 0.012, alpha: 1 - ease(clamp((Lc - 0.5) / 0.3)), t, near: dist * 0.12, expand: pour, asm, pulse });
      const hl = ease(clamp((Lc - 0.93) / 0.07));   // the highlights: last, as you arrive at the chain
      if (pour > 0) drawCloud("blocks", vp, eye, { k: 3.5, size: 0.034, alpha: 1, t, near: 0.3, expand: pour, wave: hl > 0 ? Math.floor((t * 6) % 160) : -100, target: hl > 0.5 ? TARGET : -1 });
      {   // the spark: rises as the nucleus tightens, peaks, and gives way to the burst
        const sm = (a, b, x) => { const q = clamp((x - a) / (b - a)); return q * q * (3 - 2 * q); };
        const gat = sm(0, 0.25, pour), fl = gat * (1 - sm(0.25, 0.42, pour));
        if (fl > 0.002) {
          const c = [0, 0, 0];   // the spark is at the centre, where the nucleus now sits
          const cw = vp[3] * c[0] + vp[7] * c[1] + vp[11] * c[2] + vp[15];
          const cx = (vp[0] * c[0] + vp[4] * c[1] + vp[8] * c[2] + vp[12]) / cw, cy = (vp[1] * c[0] + vp[5] * c[1] + vp[9] * c[2] + vp[13]) / cw;
          const R = Math.min(w, h) * 0.2;   // half size of the spark's square, in pixels (room for the ring)
          gl.useProgram(flareP.p);
          gl.uniform2f(flareP.u.uC, cx, cy);
          gl.uniform2f(flareP.u.uH, (2 * R) / w, (2 * R) / h);
          gl.uniform2f(flareP.u.uPx, R, R);
          gl.uniform1f(flareP.u.uI, fl);
          gl.bindVertexArray(null);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        }
      }
      if (pour > 0.5) {
        // Each block's outline comes in as its own particles land (the same timing as the shader:
        // inner blocks first), drawn with this camera so it sits exactly on them.
        const N = scene(now, 0.0001, aspect, 1 - hl);
        const sm = (a, b, x) => { const q = clamp((x - a) / (b - a)); return q * q * (3 - 2 * q); };
        let kSum = 0;
        const boxes = N.boxes.map((b) => {
          const uLand = 0.25 + (1 + (Math.hypot(b.c[0], b.c[1], b.c[2]) / 4.6) * 0.6 + 0.075) / 2.6;
          const kb = sm(uLand - 0.04, uLand + 0.08, pour);
          kSum += kb;
          return { ...b, col: b.col.map((x) => x * kb) };
        });
        drawBoxes(vp, boxes, 0.05 * (kSum / Math.max(1, boxes.length)));
      }
      S = { neuron: true, vp, eye };
    } else {
      const Lb = Lc - 1;
      const lvl = Math.min(2, Math.floor(Lb)), frac = Lb - lvl;
      S = scene(now, Lb, aspect);
      // The hand-over to the next level. The close-up of the numbers fades in as the transaction
      // it replaces fades out by the same amount, so the light stays level (no flash, no pop).
      const x0 = lvl === 0 ? 0.48 : 0.72;   // the block's transactions show as soon as its walls clear
      const kx = frac > x0 && lvl < 2 ? ease((frac - x0) / (1 - x0)) : 0;
      const keep = lvl === 1 ? 1 - kx : 1;
      if (S.slab) drawBoxes(S.vp, [S.slab], 0.12);   // the slab's body, while it turns
      if (S.plate) drawPlate(S.vp, S.plate);
      else drawBoxes(S.vp, keep < 1 ? S.boxes.map((b) => ({ ...b, col: b.col.map((x) => x * keep) })) : S.boxes, (lvl === 0 ? 0.05 : 0.12) * keep);
      if (lvl === 0) drawCloud("blocks", S.vp, S.eye, { k: 3.5, size: 0.034, alpha: 1 - clamp((S.u - 0.5) / 0.3), t, near: S.dist * 0.05, expand: 1, wave: S.wave, iso: S.iso });
      if (lvl === 1) {   // the model's numbers on the faces of the model's two transactions
        const fa = ease(clamp((frac - 0.25) / 0.6)) * plateDim * (1 - ease(clamp((frac - 0.72) / 0.28)));   // hands over to the close-up
        if (fa > 0.001) for (const i of OURS) {
          const c = slabPos(i), sc = SW / PW;
          drawPlate(mul(S.vp, [sc, 0, 0, 0, 0, sc, 0, 0, 0, 0, sc, 0, c[0], c[1], c[2] + 0.0062, 1]), { alpha: fa, sweep: ((t * 0.18) % 1.3) - 0.15 });
        }
      }
      if (frac > x0 && lvl < 2) {
        const N = scene(now, lvl + 1 + 0.0001, aspect), k = kx;
        S.next = N; S.nextK = k;
        if (N.plate) drawPlate(N.vp, { ...N.plate, alpha: k * plateDim });
        else drawBoxes(N.vp, N.boxes.map((b) => ({ ...b, col: b.col.map((x) => x * k) })), 0.12 * k);
      }
    }
    gl.disable(gl.BLEND);
    if (tg) {
      blurInto(tg.scene, tg.h1, tg.h2); blurInto(tg.h2, tg.q1, tg.q2); blurInto(tg.q2, tg.e1, tg.e2);
      quad(compP, null, [tg.scene.t, tg.h2.t, tg.q2.t, tg.e2.t], (u) => { gl.uniform1i(u.uScene, 0); gl.uniform1i(u.uB1, 1); gl.uniform1i(u.uB2, 2); gl.uniform1i(u.uB3, 3); gl.uniform1f(u.uExposure, 1.25); gl.uniform1f(u.uBloom, 0.85); });
    }

    // the words and the readout follow the level
    // The steps follow the scroll, timed to the scene: each hand-over is centred on the moment the
    // picture changes (the burst; the target block standing alone; the numbers on the
    // transaction's face; the numbers themselves). The outgoing step leaves in the first half of
    // the window, the next arrives in the second, so they never overlap; scrolling back reverses it.
    const WIN = [[0.6, 0.1], [1.62, 0.1], [2.66, 0.1], [3.9, 0.06]];
    const sm = (a, b, x) => { const q = clamp((x - a) / (b - a)); return q * q * (3 - 2 * q); };
    const shown = WIN.filter((w) => L >= w[0]).length;
    const mathOn = shown === 4;
    stepVis = levels.map((el, i) => {
      const inn = i === 0 ? 1 : sm(WIN[i - 1][0], WIN[i - 1][0] + WIN[i - 1][1], L);
      const out = i === levels.length - 1 ? 0 : sm(WIN[i][0] - WIN[i][1], WIN[i][0], L);
      const v = Math.min(inn, 1 - out);
      el.style.opacity = v.toFixed(3);
      el.style.transform = `translateY(${(out > 0 ? -14 * out : 14 * (1 - inn)).toFixed(1)}px)`;
      el.style.visibility = v < 0.005 ? "hidden" : "visible";
      el.classList.toggle("is-on", i === shown);
      return v;
    });
    ticks.forEach((el, i) => el.classList.toggle("is-on", i <= shown));
    const b = data.blocks[TARGET % data.blocks.length];
    const newest = data.blocks[Math.max(0, Math.min(139, (S.confirmed || 140) - 1))];
    const hudText = shown === 0 ? "The model on Solana · fingerprint 9a1efbc0…e439c"
      : shown === 1 ? `Block ${fmt(newest[0])} confirmed · ${S.confirmed || 140} of 140`
      : shown === 2 ? `Block ${fmt(b[0])} · ${b[1]} of the model's transactions`
      : shown === 3 ? "One step · the model's numbers, as stored on Solana"
      : `Layer 1 · ${data.math.patch.length * data.math.patch[0].length} of about 260,000 numbers`;
    if (hudText !== hud.dataset.next) {   // fade out, swap, fade in
      hud.dataset.next = hudText;
      clearTimeout(hud._t);
      if (shown !== hud._shown) { hud.classList.add("is-swapping"); hud._t = setTimeout(() => { hud.textContent = hud.dataset.next; hud.classList.remove("is-swapping"); }, 180); }
      else hud.textContent = hudText;
      hud._shown = shown;
    }
    // Steps 1, 4 and 5 draw their lines with the scroll itself rather than the zoom: step 1's words
    // come in before the zoom starts (over 0.032–0.060, below), step 4's where the zoom races
    // through the transaction's face, and step 5's as it ends, where the scene holds for the math.
    lineIn[0] = clamp((p * 0.80535 - 0.05) / 0.022);
    lineIn[3] = clamp((p - 0.648) / 0.028);
    lineIn[4] = clamp((p - 0.858) / 0.025);
    pointer(now, S, shown, Lc);
    mathEl.classList.toggle("is-on", mathOn);
    plateDim += ((mathOn ? 0.25 : 1) - plateDim) * 0.08;   // the cells step back for the numbers
    if (mathOn) {
      const cw = canvas.clientWidth * VIEW.f, ch = canvas.clientHeight, ar = cw / ch;
      const gw = ar < 1.5 ? 0.58 * cw : 0.58 * ch * 1.5, gh = gw / 1.5;
      mathEl.style.setProperty("--gw", `${gw}px`); mathEl.style.setProperty("--gh", `${gh}px`);
    }
    mathEl.style.left = `${(1 - VIEW.f) * 100}%`; mathEl.style.width = `${VIEW.f * 100}%`;
    // the landing's words give way to the steps as the camera starts to move
    const sw = clamp((p * 0.80535 - 0.006) / 0.024);   // (scroll measured as before the journey was shortened)
    if (heroText) { heroText.style.opacity = String(1 - sw); heroText.style.transform = `translateY(${(-24 * sw).toFixed(1)}px)`; heroText.style.visibility = sw >= 1 ? "hidden" : ""; }
    if (stepsText) { const k = clamp((p * 0.80535 - 0.032) / 0.028); stepsText.style.opacity = String(k); stepsText.style.transform = `translateY(${(20 * (1 - k)).toFixed(1)}px)`; stepsText.style.visibility = k <= 0 ? "hidden" : "visible"; }
    if (hint) hint.textContent = L < 0.3 && wide ? "Drag to spin · scroll to fly inside" : "Scroll to zoom in";
    section.classList.toggle("is-wide", wide);
    raf = requestAnimationFrame(render);
  }
  // ---- the pointer: from the active step's label to the thing it describes in the scene
  const pin = stage.parentElement;
  const NS = "http://www.w3.org/2000/svg";
  const ptr = document.createElementNS(NS, "svg");
  ptr.setAttribute("class", "zoom__pointer");
  ptr.setAttribute("aria-hidden", "true");
  ptr.innerHTML = `<path class="zp-halo" pathLength="1"/><path class="zp-line" pathLength="1"/><circle class="zp-start" r="2.5"/><g class="zp-marker"><circle class="zp-pulse" r="9"/><circle class="zp-ring" r="9"/><circle class="zp-dot" r="2.5"/><g class="zp-badge" transform="translate(17 -17)"><circle r="10"/><text>1</text></g></g>`;
  pin.append(ptr);
  const ptrPaths = [...ptr.querySelectorAll("path")], ptrStart = ptr.querySelector(".zp-start"), ptrMark = ptr.querySelector(".zp-marker"), ptrNum = ptr.querySelector("text");
  let ptrShown = -1, mx = null, my = null, ptrPrev = 0, offX = 0, offY = 0, lastTx = null, lastTy = null, lineEased = [0, 1, 1, 0, 0], lineStep = -1, lineAmt = 0, ptrInside = false;
  const sm01 = (q) => q * q * (3 - 2 * q);
  const project = (vp, q) => {
    const x = vp[0] * q[0] + vp[4] * q[1] + vp[8] * q[2] + vp[12], y = vp[1] * q[0] + vp[5] * q[1] + vp[9] * q[2] + vp[13];
    const w4 = vp[3] * q[0] + vp[7] * q[1] + vp[11] * q[2] + vp[15];
    if (w4 <= 1e-4) return null;
    return [(x / w4 * 0.5 + 0.5) * canvas.clientWidth, (1 - (y / w4 * 0.5 + 0.5)) * canvas.clientHeight];
  };
  function anchorFor(S, shown, Lc) {
    // in canvas pixels; null if there's nothing to point at
    if (shown === 4) return "math";
    const lvl = Lc < 1 ? -1 : Math.min(2, Math.floor(Lc - 1));
    if (shown === 0) return project(S.vp, [0, 0, 0]);                    // the nucleus (on the origin)
    if (shown === 1 && lvl <= 0) return project(S.vp, cellPos(TARGET));    // the lit block, the one the camera flies to next
    // Steps 3 and 4: the left one of the model's two transactions, the one the camera flies into.
    // It holds still on screen from the moment it fades in until step 4 hands over to the numbers,
    // so the line draws to it and pulls back from it without chasing a moving point.
    const ours = slabPos(OURS[0]), oursFace = [ours[0], ours[1], 0.006];
    if (shown === 2 && lvl === 0) return (S.next && project(S.next.vp, oursFace)) || project(S.vp, cellPos(TARGET));   // as the next view draws it
    if ((shown === 2 || shown === 3) && lvl === 1) return project(S.vp, oursFace);
    if (shown === 3 && lvl === 2) return S.look ? project(S.vp, S.look) : null;   // the model's numbers, where the camera is looking
    return null;
  }
  function pointer(now, S, shown, Lc) {
    const pr = pin.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
    const vis = stepsText ? parseFloat(stepsText.style.opacity || "0") : 1;
    const dt = ptrPrev ? Math.min(0.05, (now - ptrPrev) / 1000) : 1;
    ptrPrev = now;
    // One step's line is on screen at a time. When the page moves on faster than the line can
    // pull back, the next step's line waits until it has, and meanwhile the marker stays put.
    const hold = lineStep >= 0 && lineStep !== shown && lineAmt > 0.01;
    if (!hold) lineStep = shown;
    const st = lineStep, li = levels[st];
    if (!hold) {
      let a = S.vp || st === 4 ? anchorFor(S, st, Lc) : null, tx, ty;
      if (a === "math") {   // the lit column (or, where the grid is hidden, the equation)
        const cells = mathEl.querySelectorAll(".zm-grid .is-col");
        let r = cells.length ? cells[Math.floor(cells.length / 2)].getBoundingClientRect() : null;
        let side = false;
        if (!r || !r.width) { const e = mathEl.querySelector(".zm-eq"); r = e && e.getBoundingClientRect(); side = true; }
        // on the lit column; or, where the grid is hidden, just above the equation's box
        if (r && r.width) { tx = r.left + r.width / 2 - pr.left; ty = side ? r.top - 22 - pr.top : r.top + r.height / 2 - pr.top; } else a = null;
      } else if (a) { tx = a[0] + cr.left - pr.left; ty = a[1] + cr.top - pr.top; }
      ptrInside = !!a && tx > cr.left - pr.left + 8 && tx < cr.right - pr.left - 8 && ty > cr.top - pr.top + 8 && ty < cr.bottom - pr.top - 8;
      // The marker sits exactly on its target, so it moves with the image. Only when the target
      // itself changes (a new step, or the view handing over) does it glide there from where it was,
      // settling in about half a second.
      if (ptrInside) {
        if (mx === null) { mx = tx; my = ty; }
        if (st !== ptrShown) { offX = 0; offY = 0; }   // a new step: it starts on its target (its line has pulled back)
        else if (lastTx !== null && Math.hypot(tx - lastTx, ty - lastTy) > 40) { offX = mx - tx; offY = my - ty; }   // the view handed over: glide
        const k = Math.exp(-dt * 7.5);
        offX *= k; offY *= k;
        mx = tx + offX; my = ty + offY;
        lastTx = tx; lastTy = ty;
      } else lastTx = null;
    }
    if (st !== ptrShown) { ptrShown = st; ptrNum.textContent = String(st + 1); }
    const sv = stepVis[st] || 0;
    // Every line draws out of its step's words and pulls back into them, never popping in or out,
    // each over about the same stretch of scrolling (roughly a second at a steady pace). Steps 2
    // and 3 draw with the zoom, over a little more of it than their words take to arrive; steps
    // 1, 4 and 5 draw with the scroll (lineIn), eased after it so a jump of the page still draws them.
    lineEased[st] += (lineIn[st] - lineEased[st]) * (1 - Math.exp(-dt * 7.5));
    const DRAW = [null, [0.6, 0.13], [1.62, 0.16], null, null];
    const dw = DRAW[st];
    const lin = Math.min(sv, lineEased[st], dw ? sm01(clamp((Lc - dw[0]) / dw[1])) : 1);
    // a step's line pulls back along its arc into the words as the scene moves on (the nucleus
    // gathering and bursting; the camera leaving the chain for the lit block; the numbers filling
    // the transaction as the camera closes in; the camera starting its half turn round the
    // numbers), and its marker fades, so what happens next plays clear of it; scrolling back
    // draws it out again
    const RETRACT = [[0.44, 0.12], [1.44, 0.14], [2.38, 0.2], [3.12, 0.1]];
    const rw = RETRACT[st];
    const retract = rw ? sm01(clamp((Lc - rw[0]) / rw[1])) : 0;
    const want = hold ? 0 : sm01(clamp((lin - 0.15) / 0.85)) * (1 - retract);
    // the line follows the scroll, but never draws or pulls back faster than a whole line in
    // about half a second, so even a flick of the page shows it flowing
    const most = 2.2 * Math.min(dt, 0.05);
    lineAmt += clamp(want - lineAmt, -most, most);
    for (const pp of ptrPaths) pp.style.strokeDashoffset = String(1 - lineAmt);
    ptrMark.style.opacity = String(sm01(clamp((lineAmt - 0.46) / 0.54)));   // the marker shows once the line is about halfway there
    ptrStart.style.opacity = String(hold ? sm01(clamp(lineAmt / 0.1)) : sm01(clamp(lin / 0.4)));
    ptr.style.opacity = String(ptrInside && vis > 0.05 ? vis : 0);
    if (mx === null) return;
    ptrMark.setAttribute("transform", `translate(${mx.toFixed(1)} ${my.toFixed(1)})`);
    // the line: starts where the label's words end and arcs out to the marker
    const words = li && li.querySelector(".zoom__n span:last-child");
    if (words && section.classList.contains("is-wide")) {
      const wr = words.getBoundingClientRect();
      const sx = wr.right - pr.left + 10, sy = wr.top + wr.height / 2 - pr.top;
      // it leaves level with the label, runs clear of the words (past the column's edge), and
      // curves down or up into the marker
      const colR = (stepsText ? stepsText.getBoundingClientRect().right : wr.right) - pr.left;
      const dx = mx - sx, dy = my - sy;
      const c1x = Math.max(colR + 48, sx + 0.45 * dx), c1y = sy;
      const c2x = sx + 0.8 * dx, c2y = sy + 0.3 * dy - 0.14 * Math.abs(dx);   // a gentle lift, so it always arcs
      const vx = mx - c2x, vy = my - c2y, vl = Math.hypot(vx, vy) || 1;
      const ex = mx - (vx / vl) * 13, ey = my - (vy / vl) * 13;   // stop at the marker's ring
      const d = `M${sx.toFixed(1)} ${sy.toFixed(1)} C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
      for (const pp of ptrPaths) pp.setAttribute("d", d);
      ptrStart.setAttribute("cx", sx.toFixed(1)); ptrStart.setAttribute("cy", sy.toFixed(1)); ptrStart.style.display = "";
    } else { for (const pp of ptrPaths) pp.setAttribute("d", ""); ptrStart.style.display = "none"; }
  }
  section.classList.contains("is-still") && ptr.remove();

  function drawPlate(vp, pl) {
    gl.useProgram(plateP.p);
    gl.uniformMatrix4fv(plateP.u.uVP, false, vp);
    gl.uniform2f(plateP.u.uSize, PW, PH);
    gl.uniform2f(plateP.u.uTexSize, TW, TH);
    gl.uniform1f(plateP.u.uSweep, pl.sweep);
    gl.uniform1f(plateP.u.uSweepAmp, pl.sweepAmp ?? 1);
    gl.uniform1f(plateP.u.uAlpha, pl.alpha);
    gl.uniform1f(plateP.u.uZ, pl.z ?? 0);
    gl.uniform1f(plateP.u.uFlip, pl.flip ?? 0);
    const cx = (1 - VIEW.f) * canvas.width;   // where the subject's side of the screen starts
    gl.uniform2f(plateP.u.uClip, VIEW.f < 1 ? cx * 1.06 : -2, VIEW.f < 1 ? cx * 1.24 : -1);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(plateP.u.uTex, 0);
    gl.bindVertexArray(plateVao); gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
  function start() {
    new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible && !raf) { prev = 0; raf = requestAnimationFrame(render); } }, { rootMargin: "200px 0px" }).observe(section);
  }
})();
