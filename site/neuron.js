// The neuron, live: 70,000 points that Blender scattered over the neuron's surface
// (docs/brand/art/neuron.py, export mode → brand/neuron-points.bin), drawn in WebGL2.
// Drag to spin it any way; it coasts, settles and turns slowly on its own. A pulse runs through
// it, from the branch tips to the cell body and down the axon, each time the live story writes
// a line (home.js sends "neuron:fire") and every few seconds otherwise. No WebGL2, or reduced
// data: the poster image under the canvas stays.
//
// File: "NRN1", u32 count, count × (i16 x, y, z) in -1..1 (y up, z toward the viewer), then
// count × (i8 signal: -127 tips … 0 cell body … 127 axon end, u8 random).
(() => {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let data = null;
  const load = () =>
    data ||
    (data = fetch(new URL("brand/neuron-points.bin", document.baseURI))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then((buf) => {
        const dv = new DataView(buf);
        if (dv.getUint32(0, false) !== 0x4e524e31) throw new Error("not a neuron file");
        const n = dv.getUint32(4, true);
        return { n, pos: new Int16Array(buf, 8, n * 3), att: new Uint8Array(buf, 8 + n * 6, n * 2) };
      }));

  const VS = `#version 300 es
in vec3 aPos; in vec2 aAtt;
uniform mat3 uRot; uniform vec2 uView; uniform float uScale, uDpr, uTime, uPulse, uSize, uMotion, uGain;
out vec3 vCol; out float vA;
void main() {
  float sig = (aAtt.x > 127.5 ? aAtt.x - 256.0 : aAtt.x) / 127.0;
  float rnd = aAtt.y / 255.0;
  vec3 p = uRot * (aPos / 32767.0);
  p += normalize(aPos + 1e-3) * 0.004 * sin(uTime * 1.3 + rnd * 40.0) * uMotion;   // breathing
  float persp = 1.0 / (2.7 - p.z);
  gl_Position = vec4(p.xy * persp * uScale / uView, 0.0, 1.0);
  float pulse = exp(-pow((sig - uPulse) / 0.05, 2.0));
  float tw = mix(1.0, 0.7 + 0.3 * sin(uTime * (1.2 + rnd * 3.0) + rnd * 60.0), uMotion); // twinkle
  vec3 purple = vec3(0.60, 0.27, 1.00), pink = vec3(0.91, 0.55, 0.80), bone = vec3(0.98, 0.97, 0.95);
  vec3 c = rnd < 0.5 ? mix(purple, pink, rnd / 0.5) : mix(pink, bone, smoothstep(0.88, 1.0, rnd));
  vCol = mix(c, bone, clamp(pulse, 0.0, 1.0) * 0.7);
  float depth = 0.45 + 0.55 * smoothstep(-1.1, 0.9, p.z);   // the far side is dimmer
  vA = (0.10 * tw + pulse * 0.07) * depth * uGain;
  gl_PointSize = uSize * persp * uDpr * (1.0 + pulse * 0.5);
}`;
  const FS = `#version 300 es
precision mediump float;
in vec3 vCol; in float vA; uniform float uHalo; out vec4 o;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0) discard;
  float a = (exp(-r * r * 9.0) + uHalo * exp(-r * r * 2.2)) * vA;
  o = vec4(vCol * a, a);
}`;

  function mount(canvas) {
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false });
    if (!gl) return null;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    const U = {};
    for (const n of ["uRot", "uView", "uScale", "uDpr", "uTime", "uPulse", "uSize", "uMotion", "uHalo", "uGain"]) U[n] = gl.getUniformLocation(prog, n);

    let count = 0, total = 1, ready = false;
    const vao = gl.createVertexArray();
    const api = { fire, setActive, ready: null };
    api.ready = load().then(({ n, pos, att }) => {
      // Phones draw half the points (any prefix is an even sample: the file is shuffled).
      count = matchMedia("(max-width: 720px)").matches ? Math.floor(n / 2) : n;
      total = n;
      gl.bindVertexArray(vao);
      const b1 = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b1);
      gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
      const l1 = gl.getAttribLocation(prog, "aPos");
      gl.enableVertexAttribArray(l1);
      gl.vertexAttribPointer(l1, 3, gl.SHORT, false, 0, 0);
      const b2 = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b2);
      gl.bufferData(gl.ARRAY_BUFFER, att, gl.STATIC_DRAW);
      const l2 = gl.getAttribLocation(prog, "aAtt");
      gl.enableVertexAttribArray(l2);
      gl.vertexAttribPointer(l2, 2, gl.UNSIGNED_BYTE, false, 0, 0);
      ready = true;
      canvas.classList.add("is-ready");
      kick();
    });

    // ---- view state: yaw and pitch, with velocity for the coast
    let yaw = 0, pitch = 0, vYaw = reduce ? 0 : 0.12, vPitch = 0, dragging = false, lastX = 0, lastY = 0, lastT = 0;
    let pulse = -9, pulseStart = 0, lastFire = 0, active = true, raf = 0, prev = 0;
    const AUTO = reduce ? 0 : 0.12; // rad/s when nobody is touching it

    canvas.addEventListener("pointerdown", (e) => {
      dragging = true;
      lastX = e.clientX; lastY = e.clientY; lastT = performance.now();
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add("is-dragging");
      kick();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const now = performance.now(), dt = Math.max(8, now - lastT) / 1000;
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      yaw += dx * 0.0085;
      pitch = Math.max(-0.9, Math.min(0.9, pitch + dy * 0.0065));
      vYaw = (dx * 0.0085) / dt;
      vPitch = (dy * 0.0065) / dt;
      lastX = e.clientX; lastY = e.clientY; lastT = now;
      kick();
    });
    const up = () => {
      if (!dragging) return;
      dragging = false;
      canvas.classList.remove("is-dragging");
    };
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);

    function fire() {
      const now = performance.now();
      if (now - pulseStart < 700) return;
      pulseStart = now;
      lastFire = now;
      kick();
    }
    function setActive(on) {
      active = on;
      if (on) kick();
    }

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      return dpr;
    };
    if ("ResizeObserver" in window) new ResizeObserver(() => kick()).observe(canvas);

    function frame(now) {
      raf = 0;
      if (!ready || !active) return;
      const dt = prev ? Math.min(now - prev, 50) / 1000 : 0;
      prev = now;
      // coast toward the slow automatic turn; pitch eases back to level
      if (!dragging) {
        vYaw += (AUTO - vYaw) * Math.min(1, dt * 1.6);
        vPitch *= Math.pow(0.04, dt);
        yaw += vYaw * dt;
        pitch += vPitch * dt;
        pitch += (0 - pitch) * Math.min(1, dt * 0.8);
        pitch = Math.max(-0.9, Math.min(0.9, pitch));
      }
      // the pulse: tips → cell body → axon end in 1.4 s; on its own every 4.5 s
      if (!reduce && now - lastFire > 4500) { pulseStart = now; lastFire = now; }
      const pt = (now - pulseStart) / 1400;
      pulse = pt >= 0 && pt <= 1 ? -1.15 + 2.3 * pt : -9;

      const dpr = resize();
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
      // rotation = pitch (about x) · yaw (about y), column-major
      gl.uniformMatrix3fv(U.uRot, false, [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
      const a = canvas.width / canvas.height;
      gl.uniform2f(U.uView, a > 1 ? a : 1, a > 1 ? 1 : 1 / a);
      gl.uniform1f(U.uScale, 1.85);
      gl.uniform1f(U.uDpr, dpr);
      gl.uniform1f(U.uTime, now / 1000);
      gl.uniform1f(U.uPulse, pulse);
      gl.uniform1f(U.uMotion, reduce ? 0 : 1);
      gl.uniform1f(U.uGain, total / count);
      // two passes: crisp points, then a faint wide halo (the bloom)
      const base = Math.min(canvas.clientWidth, canvas.clientHeight) / 420;
      gl.uniform1f(U.uSize, 4.2 * base);
      gl.uniform1f(U.uHalo, 0.0);
      gl.drawArrays(gl.POINTS, 0, count);
      gl.uniform1f(U.uSize, 13 * base);
      gl.uniform1f(U.uHalo, 0.035);
      gl.drawArrays(gl.POINTS, 0, count);
      // keep animating unless it's all at rest (reduced motion, not dragging, no pulse)
      if (!reduce || dragging || Math.abs(vYaw) > 0.002 || Math.abs(vPitch) > 0.002 || pulse > -9) kick();
    }
    function kick() {
      if (!raf && active && !document.hidden) raf = requestAnimationFrame(frame);
    }
    document.addEventListener("visibilitychange", () => { prev = 0; kick(); });
    if ("IntersectionObserver" in window) new IntersectionObserver(([e]) => { prev = 0; setActive(e.isIntersecting); }).observe(canvas);
    document.addEventListener("neuron:fire", fire);
    return api;
  }

  window.NeuronViewer = { mount };
  for (const c of document.querySelectorAll("[data-neuron-canvas]")) {
    try { mount(c); } catch (_) { /* the poster stays */ }
  }
})();
