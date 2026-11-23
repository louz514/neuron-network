// The neuron, live. Blender grows an anatomically credible neuron in the mark's layout and
// scatters about 73,000 points over it (docs/brand/art/neuron.py → brand/neuron-points.bin);
// this draws them in WebGL2 on the entry screen and in the hero.
//
//   Light: each point glows by how side-on its surface is to you, so outlines shine and the
//   inside stays translucent; colour follows the signal path (violet branch tips, pink cell
//   body, a bright nucleus); depth of field softens what's in front of and behind the cell.
//   Motion: drag to spin it any way (it coasts and settles), it turns slowly on its own, leans
//   a little toward the pointer, and breathes. An action potential runs from the branch tips
//   through the cell body and down the axon (a bright front with an afterglow; the terminal
//   boutons flash when it arrives) each time the live story writes a line ("neuron:fire" from
//   home.js), on a click, and every few seconds otherwise. Faint dust drifts around it.
//   No WebGL2: the poster image under the canvas stays.
//
// File "NRN2": u32 count, then count × 12 bytes: i16 x, y, z (-1..1, y up, z toward the viewer),
// i8 normal ×3, i8 signal (-127 tips … 0 soma … 127 axon end), u8 random, u8 part
// (0 soma, 1 dendrite, 2 axon, 3 myelin, 4 nucleus, 5 spine, 6 bouton; 7 is the dust, made here).
(() => {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const DUST = 1400;
  let data = null;
  const load = () =>
    data ||
    (data = fetch(new URL("brand/neuron-points.bin", document.baseURI))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then((buf) => {
        const dv = new DataView(buf);
        if (dv.getUint32(0, false) !== 0x4e524e32) throw new Error("not a neuron file");
        const n = dv.getUint32(4, true);
        // the dust: a loose shell of points around the cell, appended in the same layout
        const out = new ArrayBuffer((n + DUST) * 12);
        new Uint8Array(out).set(new Uint8Array(buf, 8, n * 12));
        const v = new DataView(out);
        for (let i = 0; i < DUST; i++) {
          const o = (n + i) * 12;
          const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = 0.55 + Math.random() * 0.45;
          const s = Math.sqrt(1 - u * u);
          v.setInt16(o, Math.round(s * Math.cos(th) * r * 32767), true);
          v.setInt16(o + 2, Math.round(u * r * 0.8 * 32767), true);
          v.setInt16(o + 4, Math.round(s * Math.sin(th) * r * 32767), true);
          v.setUint8(o + 10, Math.floor(Math.random() * 256));
          v.setUint8(o + 11, 7);
        }
        return { n, buf: out };
      }));

  const VS = `#version 300 es
in vec3 aPos; in vec3 aNrm; in vec3 aAtt;
uniform mat3 uRot; uniform vec2 uView;
uniform float uScale, uDpr, uTime, uPulse, uSize, uMotion, uGain;
out vec3 vCol; out float vA; out float vSoft;
const vec3 VIOLET = vec3(0.60, 0.27, 1.00), PINK = vec3(0.91, 0.55, 0.80), BONE = vec3(0.98, 0.97, 0.95);
void main() {
  float sig = (aAtt.x > 127.5 ? aAtt.x - 256.0 : aAtt.x) / 127.0;
  float rnd = aAtt.y / 255.0;
  int part = int(aAtt.z + 0.5);
  vec3 p = aPos / 32767.0;
  if (part == 7) {   // dust drifts on slow loops
    float t = uTime * 0.05 + rnd * 40.0;
    p += vec3(sin(t), cos(t * 1.3), sin(t * 0.7 + 1.0)) * 0.06 * uMotion;
  }
  vec3 n = normalize(uRot * aNrm + vec3(1e-4));
  p = uRot * p;
  p += n * 0.005 * sin(uTime * 1.1 + sig * 7.0) * uMotion * (part == 7 ? 0.0 : 1.0);   // breathing
  float persp = 1.0 / (2.8 - p.z);
  gl_Position = vec4(p.xy * persp * uScale / uView, 0.0, 1.0);

  // light: side-on surfaces glow (the outline), facing surfaces stay faint (translucent)
  float facing = abs(n.z);
  float rim = pow(1.0 - facing, 2.4);
  float tw = mix(1.0, 0.8 + 0.2 * sin(uTime * (1.0 + rnd * 2.5) + rnd * 50.0), uMotion);

  // the action potential: a bright front with an afterglow behind it
  float d = uPulse - sig;
  float front = exp(-pow(d / 0.03, 2.0));
  float trail = d > 0.0 ? exp(-d / 0.16) * 0.45 : 0.0;
  float ap = (front + trail) * step(-8.0, uPulse);

  vec3 c; float a; float size = 1.0;
  if (part == 4) {                       // nucleus: a soft inner glow
    c = mix(PINK, BONE, 0.7); a = 0.09; size = 1.25;
  } else if (part == 7) {                // dust
    c = mix(VIOLET, PINK, rnd); a = 0.05 + 0.05 * rnd; size = 0.8;
  } else {
    float toSoma = smoothstep(-1.0, 0.0, sig) * (1.0 - smoothstep(0.0, 1.0, sig) * 0.4);
    c = mix(VIOLET, PINK, toSoma);
    if (part == 0) c = mix(PINK, BONE, 0.25);
    if (part == 3) c = mix(PINK, VIOLET, 0.35);
    if (part == 5) { c = mix(PINK, BONE, 0.3); size = 0.75; }
    if (part == 6) { c = mix(PINK, BONE, 0.45); size = 0.9; }
    a = (0.06 + 0.16 * rim) * tw;
    if (part == 6) a = a * 0.6 + exp(-pow((uPulse - 1.0) / 0.06, 2.0)) * 0.5;   // boutons flash on arrival
  }
  c = mix(c, BONE, clamp(front, 0.0, 1.0) * 0.8);
  a += ap * 0.09 * (part == 7 || part == 4 ? 0.0 : 1.0);

  // depth of field: the cell's middle depth is in focus
  float coc = clamp(abs(p.z) - 0.12, 0.0, 1.0);
  size *= 1.0 + coc * 2.2;
  a /= 1.0 + coc * 2.6;
  vSoft = coc;
  vA = a * uGain;
  vCol = c;
  gl_PointSize = uSize * persp * uDpr * size * (1.0 + front * 0.4);
}`;
  const FS = `#version 300 es
precision mediump float;
in vec3 vCol; in float vA; in float vSoft; uniform float uHaloPass; out vec4 o;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0) discard;
  // sharp core in focus, a soft disc out of focus; the halo pass is a wide faint glow
  float core = mix(exp(-r * r * 9.0), 1.0 - smoothstep(0.55, 1.0, r), vSoft * 0.8);
  float a = (uHaloPass > 0.5 ? exp(-r * r * 2.4) * 0.07 : core) * vA;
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
    for (const k of ["uRot", "uView", "uScale", "uDpr", "uTime", "uPulse", "uSize", "uMotion", "uGain", "uHaloPass"]) U[k] = gl.getUniformLocation(prog, k);

    let cell = 0, draw = 0, gain = 1, ready = false;
    const vao = gl.createVertexArray();
    load().then(({ n, buf }) => {
      // phones draw half the cell (the file is shuffled, so any prefix is even) at double gain
      cell = matchMedia("(max-width: 720px)").matches ? Math.floor(n / 2) : n;
      gain = n / cell;
      gl.bindVertexArray(vao);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, buf, gl.STATIC_DRAW);
      const at = (name, size, type, norm, off) => {
        const l = gl.getAttribLocation(prog, name);
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, size, type, norm, 12, off);
      };
      at("aPos", 3, gl.SHORT, false, 0);
      at("aNrm", 3, gl.BYTE, true, 6);
      at("aAtt", 3, gl.UNSIGNED_BYTE, false, 9);
      draw = n; // the dust sits after the cell
      ready = true;
      canvas.classList.add("is-ready");
      kick();
    });

    // ---- view: yaw and pitch with velocity (the coast), plus a small lean toward the pointer
    let yaw = 0, pitch = 0, vYaw = reduce ? 0 : 0.1, vPitch = 0, leanX = 0, leanY = 0, tLeanX = 0, tLeanY = 0;
    let dragging = false, moved = 0, lastX = 0, lastY = 0, lastT = 0;
    let pulseStart = -1e9, lastFire = 0, active = true, raf = 0, prev = 0;
    const AUTO = reduce ? 0 : 0.1; // rad/s when nobody is touching it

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
      if (moved < 6) fire(true); // a click fires it
    };
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);

    function fire(force) {
      const now = performance.now();
      if (!force && now - pulseStart < 1600) return;
      pulseStart = now;
      lastFire = now;
      kick();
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
      // the action potential: tips → soma → axon end in 2.2 s; on its own every 6 s
      if (!reduce && now - lastFire > 6000) { pulseStart = now; lastFire = now; }
      const pt = (now - pulseStart) / 2200;
      const pulse = pt >= 0 && pt <= 1.15 ? -1.1 + 2.25 * pt : -9;

      const dpr = resize();
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      const Y = yaw + leanX, X = pitch + leanY;
      const cy = Math.cos(Y), sy = Math.sin(Y), cp = Math.cos(X), sp = Math.sin(X);
      // rotation = pitch (about x) · yaw (about y), column-major
      gl.uniformMatrix3fv(U.uRot, false, [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
      const a = canvas.width / canvas.height;
      gl.uniform2f(U.uView, a > 1 ? a : 1, a > 1 ? 1 : 1 / a);
      gl.uniform1f(U.uScale, 2.75);
      gl.uniform1f(U.uDpr, dpr);
      gl.uniform1f(U.uTime, now / 1000);
      gl.uniform1f(U.uPulse, pulse);
      gl.uniform1f(U.uMotion, reduce ? 0 : 1);
      gl.uniform1f(U.uGain, gain);
      const base = Math.min(canvas.clientWidth, canvas.clientHeight) / 420;
      for (const halo of [0, 1]) {
        gl.uniform1f(U.uHaloPass, halo);
        gl.uniform1f(U.uSize, (halo ? 12 : 4.6) * base);
        gl.drawArrays(gl.POINTS, 0, cell);
        gl.drawArrays(gl.POINTS, draw, DUST);
      }
      if (!reduce || dragging || Math.abs(vYaw) > 0.002 || Math.abs(vPitch) > 0.002 || pulse > -9 || Math.abs(tLeanX - leanX) > 0.001) kick();
    }
    function kick() {
      if (!raf && active && !document.hidden) raf = requestAnimationFrame(frame);
    }
    document.addEventListener("visibilitychange", () => { prev = 0; kick(); });
    if ("IntersectionObserver" in window) new IntersectionObserver(([e]) => { prev = 0; active = e.isIntersecting; kick(); }).observe(canvas);
    document.addEventListener("neuron:fire", () => fire(false));
    return { fire };
  }

  window.NeuronViewer = { mount };
  for (const c of document.querySelectorAll("[data-neuron-canvas]")) {
    try { mount(c); } catch (_) { /* the poster stays */ }
  }
})();
