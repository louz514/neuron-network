// Page background: the brand board's Graphic System behind the whole site, drawn by a WebGL2
// fragment shader. In the hero, slow silk folds (Solana Purple in the shadows, Neuron Pink on
// the crests, over Deep Black); once the hero is scrolled past, the silk dims and the board's
// second motif, thin flowing contour lines, carries the texture behind the reading sections.
// Domain-warped noise makes the folds; a thin sheen catches the light along them; a little
// film grain keeps flat areas from banding. The copy side stays dark so text keeps its
// contrast. It renders at full device resolution and 60 fps (stepping resolution down if a
// device can't keep up), pauses while the tab is hidden, draws a single still frame under prefers-reduced-motion, and leaves
// the hero plain black where WebGL2 isn't available.
(() => {
  const canvas = document.querySelector("[data-shader]");
  if (!canvas) return;
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "low-power", preserveDrawingBuffer: false });
  if (!gl) {
    canvas.remove();
    return;
  }

  const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

  const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uWide;   // 1 when the copy sits beside the console, 0 when stacked
uniform float uScale;  // rendered pixels per CSS pixel, so texture detail is density-independent
uniform float uHero;   // 1 while the hero fills the screen, easing to 0 once it's scrolled past
out vec4 frag;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 6; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
  return v;
}
// Three octaves only: smooth enough that its contour lines flow instead of wobbling.
float fbmLo(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 3; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
  return v;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  float t = uTime * 0.035;

  // Domain warping: noise displaced by noise, twice, gives long silky folds.
  vec2 q = vec2(fbm(p * 1.3 + vec2(0.0, t)), fbm(p * 1.3 + vec2(5.2, 1.3) - t));
  vec2 r = vec2(fbm(p * 1.3 + 3.0 * q + vec2(1.7, 9.2) + 0.6 * t),
                fbm(p * 1.3 + 3.0 * q + vec2(8.3, 2.8) - 0.4 * t));
  float f = fbm(p * 1.3 + 3.2 * r);

  vec3 ground = vec3(0.043, 0.039, 0.059);  // Deep Black #0B0A0F
  vec3 purple = vec3(0.600, 0.271, 1.000);  // Solana Purple #9945FF
  vec3 pink = vec3(0.910, 0.549, 0.796);    // Neuron Pink #E88CCB
  float body = smoothstep(0.22, 0.88, f);
  // Light catching the crest of each fold: thin bands along the warped field.
  // Narrow, bright highlights read as satin; a soft glow alone reads as smoke. A faint,
  // fine fiber texture rides on the folds so they stay crisp up close.
  float sheen = pow(abs(sin((f + r.x) * 9.0)), 48.0) * smoothstep(0.28, 0.80, f);
  float glint = pow(abs(sin((f - r.y) * 13.0)), 90.0) * smoothstep(0.45, 0.90, f);
  float fiber = 0.82 + 0.18 * noise(gl_FragCoord.xy * vec2(0.9, 0.06) / uScale + r * 40.0);
  // Purple in the shadow of each fold, pink filling the bodies, pink highlights on the crests.
  vec3 silk = mix(vec3(0.0), purple * 0.36, body);
  silk = mix(silk, pink * 0.78, body * body * 0.42);
  silk = mix(silk, pink, clamp((sheen * 1.0 + glint * 0.7) * fiber, 0.0, 0.94));

  // In the hero: keep the headline side dark (the left third on wide screens, everything a
  // little on phones) and fade toward the bottom, where the proof strip's labels sit.
  float heroSide = mix(0.5, 0.14 + 0.86 * smoothstep(0.08, 0.62, uv.x), uWide);
  float heroVign = smoothstep(1.65, 0.20, length(uv - vec2(mix(0.5, 0.70, uWide), 0.50)));
  float hero = heroSide * heroVign * smoothstep(0.02, 0.34, uv.y);
  // Below the hero, text sits right on the background: the silk dims to an even, low level,
  // a touch brighter toward the edges, outside the reading column.
  float edge = smoothstep(0.30, 0.75, abs(uv.x - 0.5) * 2.0);
  float calm = mix(0.16, 0.34, edge);
  vec3 col = ground + silk * mix(calm, hero, uHero);

  // Contour lines (the board's second graphic): level sets of a smooth, slowly drifting
  // field, about one CSS pixel wide at any density, faint in the reading column.
  vec2 cq = vec2(fbmLo(p * 0.7 + vec2(0.0, 0.6 * t)), fbmLo(p * 0.7 + vec2(7.3, 2.1) - 0.6 * t));
  float k = fbmLo(p * 0.9 + 1.6 * cq) * 22.0;
  float d = abs(fract(k + 0.5) - 0.5);
  float line = 1.0 - smoothstep(0.35, 1.0, d / max(fwidth(k), 1e-4) / uScale);
  float lines = line * mix(0.10, 0.24, edge) * (1.0 - uHero);
  col = mix(col, pink, lines);

  // Film grain, one value per device pixel.
  col += (hash(gl_FragCoord.xy + fract(uTime * 0.37) * 211.0) - 0.5) * 0.022;
  frag = vec4(max(col, 0.0), 1.0);
}`;

  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader compile failed");
    return s;
  };
  let prog;
  try {
    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || "link failed");
  } catch (_) {
    canvas.remove();
    return;
  }
  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "aPos");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const uRes = gl.getUniformLocation(prog, "uRes");
  const uTime = gl.getUniformLocation(prog, "uTime");
  const uWide = gl.getUniformLocation(prog, "uWide");
  const uScale = gl.getUniformLocation(prog, "uScale");
  const uHero = gl.getUniformLocation(prog, "uHero");
  const heroEl = document.querySelector(".hero");
  // 1 while the hero fills the viewport, 0 once its bottom edge is in the top 40% of the screen.
  const heroAmount = () => {
    if (!heroEl) return 0;
    const bottom = heroEl.getBoundingClientRect().bottom;
    const h = window.innerHeight || 1;
    return Math.max(0, Math.min(1, (bottom - 0.4 * h) / (0.6 * h)));
  };

  // Full quality: one shader pixel per device pixel (up to 2x density, 4K wide). If a device
  // can't hold the frame rate, `quality` steps down (see the loop) instead of stuttering.
  let quality = 1;
  let scale = 1;
  const resize = () => {
    scale = Math.min(window.devicePixelRatio || 1, 2) * quality;
    const w = Math.max(1, Math.min(3840, Math.round(canvas.clientWidth * scale)));
    const h = Math.max(1, Math.round((canvas.clientHeight / Math.max(1, canvas.clientWidth)) * w));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
  };
  const wide = window.matchMedia("(min-width: 1000px)");
  const draw = (seconds) => {
    resize();
    gl.uniform2f(uRes, canvas.width, canvas.height);
    gl.uniform1f(uTime, seconds);
    gl.uniform1f(uWide, wide.matches ? 1 : 0);
    gl.uniform1f(uScale, Math.max(0.25, canvas.width / Math.max(1, canvas.clientWidth)));
    gl.uniform1f(uHero, heroAmount());
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  // A pleasing starting composition, so the first frame is already the design.
  const START = 14;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    draw(START);
    let queued = false;
    const redraw = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        draw(START);
      });
    };
    window.addEventListener("resize", redraw);
    window.addEventListener("scroll", redraw, { passive: true });
    canvas.classList.add("is-ready");
    return;
  }

  let frame = 0;
  let last = 0;
  let visible = true;
  let slow = 0;
  const t0 = performance.now();
  const loop = (now) => {
    frame = requestAnimationFrame(loop);
    // Frames arriving much slower than 60 fps mean the GPU is struggling: after a sustained
    // stretch, drop to 75% resolution (down to 40%), keeping the motion smooth.
    if (last && now - last > 28) slow += 1;
    else slow = Math.max(0, slow - 1);
    if (slow > 45 && quality > 0.4) {
      quality = Math.max(0.4, quality * 0.75);
      slow = 0;
    }
    last = now;
    draw(START + (now - t0) / 1000);
  };
  const run = () => {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(loop);
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
  };
  draw(START);
  canvas.classList.add("is-ready");
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : run()));
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    stop();
    canvas.remove();
  });
  run();
})();
