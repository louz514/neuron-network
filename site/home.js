// Neuron Network landing page: mobile menu and the section in view, the live story panel, the
// model figure, the follow form. No dependencies.
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fmt = (n) => Number(n).toLocaleString("en-US");

  // ----- Navigation: mobile menu and the section in view -----
  const nav = $("[data-nav]");
  const toggle = $("[data-nav-toggle]");
  const menu = $("[data-nav-menu]");
  const setOpen = (open) => {
    nav.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => setOpen(!nav.classList.contains("is-open")));
  menu.addEventListener("click", (e) => {
    if (e.target.closest("a")) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && nav.classList.contains("is-open")) {
      setOpen(false);
      toggle.focus();
    }
  });
  // The menu marks the section in view, and nothing while the reader is in a section the
  // menu doesn't list.
  const links = [...menu.querySelectorAll('a[href^="#"]:not(.btn)')].filter((a) => a.getAttribute("href").length > 1);
  if ("IntersectionObserver" in window && links.length) {
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          for (const a of links) {
            if (a.getAttribute("href") === `#${entry.target.id}`) a.setAttribute("aria-current", "true");
            else a.removeAttribute("aria-current");
          }
        }
      },
      { rootMargin: "-40% 0px -55% 0px" }
    );
    document.querySelectorAll("main > section[id]").forEach((s) => spy.observe(s));
  }

  // ----- Entry screen and the hero's neuron -----
  // The inline script in the head adds "intro-on" once per browser session. The page under the
  // entry screen is inert until Enter (the button, the Enter key, Escape, or scrolling down).
  // The hero's neuron plays only once the page is showing and on screen; with reduced motion
  // both neurons stay on their poster frame.
  const html = document.documentElement;
  const intro = $("[data-intro]");
  const introNeuron = $("[data-intro-neuron]");
  const neuron = $("[data-neuron]");
  const showing = () => !html.classList.contains("intro-on");
  if (neuron && !reduce && "IntersectionObserver" in window) {
    new IntersectionObserver(([e]) => (e.isIntersecting && showing() ? neuron.play().catch(() => {}) : neuron.pause())).observe(neuron);
  }
  if (intro && html.classList.contains("intro-on")) {
    const rest = [$("main"), nav, $(".foot"), $(".skip")].filter(Boolean);
    rest.forEach((el) => (el.inert = true));
    if (reduce && introNeuron) { introNeuron.removeAttribute("autoplay"); introNeuron.pause(); }
    const btn = $("[data-intro-enter]", intro);
    let gone = false;
    const enter = () => {
      if (gone) return;
      gone = true;
      try { sessionStorage.setItem("nn-entered", "1"); } catch (_) {}
      window.scrollTo(0, 0);
      rest.forEach((el) => (el.inert = false));
      html.classList.add("intro-leaving");
      html.classList.remove("intro-on");
      if (neuron && !reduce) neuron.play().catch(() => {});
      setTimeout(() => {
        html.classList.remove("intro-leaving");
        introNeuron?.pause();
        intro.remove();
        const h1 = $(".hero h1");
        if (h1) { h1.tabIndex = -1; h1.focus({ preventScroll: true }); }
      }, reduce ? 600 : 1000);
    };
    btn.addEventListener("click", enter);
    document.addEventListener("keydown", (e) => { if (!gone && ["Enter", "Escape", "ArrowDown", "PageDown", " "].includes(e.key) && e.target !== btn) { e.preventDefault(); enter(); } });
    window.addEventListener("wheel", (e) => { if (e.deltaY > 6) enter(); }, { passive: true });
    let y0 = null;
    window.addEventListener("touchstart", (e) => (y0 = e.touches[0].clientY), { passive: true });
    window.addEventListener("touchmove", (e) => { if (y0 !== null && y0 - e.touches[0].clientY > 40) enter(); }, { passive: true });
  } else {
    intro?.remove();
  }
  $("[data-replay-intro]")?.addEventListener("click", () => { try { sessionStorage.removeItem("nn-entered"); } catch (_) {} });

  // ----- Scroll progress and reveals -----
  // A thin line under the header shows how far down the page you are. Sections below the
  // chapter rise in as they come into view (only with JavaScript and without reduced motion,
  // so nothing is ever hidden for good).
  let ticking = false;
  const progress = () => {
    ticking = false;
    const max = document.documentElement.scrollHeight - innerHeight;
    html.style.setProperty("--scroll", max > 0 ? (scrollY / max).toFixed(4) : "0");
  };
  addEventListener("scroll", () => { if (!ticking) { ticking = true; requestAnimationFrame(progress); } }, { passive: true });
  progress();
  if (!reduce && "IntersectionObserver" in window) {
    const els = document.querySelectorAll("[data-reveal]");
    html.classList.add("js-reveal");
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { e.target.classList.add("is-in"); io.unobserve(e.target); }
    }, { rootMargin: "0px 0px -12% 0px" });
    els.forEach((el) => io.observe(el));
  }

  // ----- Marquees -----
  // Static bands: the group is repeated until it covers the band twice, then the track slides
  // by one group's width and wraps, so it never ends. The live band keeps its own lines: when
  // the first one has slid out, a new line from the feed (or the same one) joins at the end.
  // Scrolling speeds every band up; scrolling back up turns the static ones around.
  const liveBand = (() => {
    const track = $("[data-marquee-live-track]");
    if (!track) return null;
    const queue = [];
    const view = track.parentElement;
    const seeds = [...track.children];
    for (let i = 0; track.scrollWidth < innerWidth * 2.2 && i < 40; i++) track.append(seeds[i % seeds.length].cloneNode(true));
    return { el: view, track, x: 0, speed: Number(view.dataset.speed || 50), queue, live: true };
  })();
  const bands = [...document.querySelectorAll("[data-marquee]")].map((el) => {
    const track = $(".marquee__track", el);
    const group = $(".marquee__group", track);
    for (let i = 0; track.scrollWidth < innerWidth * 2.2 + group.offsetWidth && i < 12; i++) track.append(group.cloneNode(true));
    return { el, track, group, w: group.offsetWidth, x: 0, dir: Number(el.dataset.dir || -1), speed: Number(el.dataset.speed || 50) };
  });
  if (liveBand) bands.push(liveBand);
  const addLine = (who, name, color, text, story) => {
    if (!liveBand) return;
    const sp = document.createElement("span");
    sp.className = `mq-line ${story ? "is-story" : `c-${color || "dim"}`} is-new`;
    const b = document.createElement("b");
    b.textContent = name;
    sp.append(b, text);
    liveBand.queue.push(sp);
    if (liveBand.queue.length > 16) liveBand.queue.shift();
  };
  if (!reduce && bands.length && "IntersectionObserver" in window) {
    const seen = new IntersectionObserver((entries) => { for (const e of entries) e.target._on = e.isIntersecting; });
    bands.forEach((m) => seen.observe(m.el));
    addEventListener("resize", () => bands.forEach((m) => { if (m.group) m.w = m.group.offsetWidth; }));
    let lastY = scrollY, vel = 0, way = 1, last = 0;
    const tick = (now) => {
      requestAnimationFrame(tick);
      const dt = last ? Math.min(now - last, 64) / 1000 : 0;
      last = now;
      const dy = scrollY - lastY;
      lastY = scrollY;
      if (dy) way = dy > 0 ? 1 : -1;
      vel += (Math.abs(dy) / Math.max(dt, 0.008) - vel) * 0.12; // px per second, smoothed
      const boost = 1 + Math.min(7, vel / 220);
      for (const m of bands) {
        if (!m.el._on || document.hidden) continue;
        if (m.live) {
          m.x -= m.speed * boost * dt;
          const first = m.track.firstElementChild;
          if (first && -m.x >= first.offsetWidth) {
            m.x += first.offsetWidth;
            const next = m.queue.shift();
            first.remove();
            m.track.append(next || first);
          }
        } else {
          m.x += m.dir * way * m.speed * boost * dt;
          if (m.x <= -m.w) m.x += m.w;
          if (m.x > 0) m.x -= m.w;
        }
        m.track.style.transform = `translate3d(${m.x.toFixed(2)}px, 0, 0)`;
      }
    };
    requestAnimationFrame(tick);
  }

  // ----- The live story -----
  // The same feed the terminal reads (proxied at /feed; `npm run terminal` locally). On
  // connect it sends the recent story, then each line as it's written: "turn" starts a line,
  // "text" adds to it, "end" finishes it. The panel keeps the last few lines; the one being
  // written types out with a caret. If the feed doesn't answer, the lines in the markup stay
  // and the pill keeps saying "Recent lines", never "Live".
  const live = $("[data-live]");
  if (live && typeof EventSource !== "undefined") {
    const list = $("[data-live-lines]", live);
    const pill = $("[data-live-state]", live);
    const label = $("[data-live-label]", live);
    const note = $("[data-live-note]", live);
    const KEEP = 8; // more than fit, so the fade at the top always has something to fade
    const cast = new Map();
    const turns = new Map();
    let connected = false;
    let settled = false; // the recent story arrives in one burst: no animation for that

    // The same cuts the driver applies, so a line in progress reads cleanly.
    const cut = (raw, kind) => {
      const t = raw.replace(/^\s+/, "");
      if (kind === "speech") return t.split('"')[0].split("\n")[0];
      const m = t.match(/^[^\n]*?[.!?](?=\s|"|$)/);
      return m ? m[0] : t.split("\n")[0];
    };
    const line = (who, kind) => {
      const c = cast.get(who);
      const li = document.createElement("li");
      const story = kind === "narration" || who === "narrator";
      li.className = `ln ${story ? "is-story" : `c-${c?.color || "dim"}`}${settled && !reduce ? " is-new" : ""}`;
      const b = document.createElement("b");
      b.textContent = story ? "Narrator" : c?.name || who;
      const span = document.createElement("span");
      li.append(b, span);
      list.append(li);
      while (list.children.length > KEEP) list.firstElementChild.remove();
      return li;
    };

    const local = ["localhost", "127.0.0.1"].includes(location.hostname);
    const es = new EventSource(local ? "http://127.0.0.1:4174/feed" : "/feed");
    const giveUp = setTimeout(() => { if (!connected) es.close(); }, 10000);
    es.onmessage = (m) => {
      const ev = JSON.parse(m.data);
      if (!connected) {
        connected = true;
        clearTimeout(giveUp);
        list.textContent = "";
        pill.classList.add("is-live");
        label.textContent = "Live";
        setTimeout(() => (settled = true), 1500);
      }
      switch (ev.type) {
        case "hello":
          for (const c of ev.cast || []) cast.set(c.id, c);
          break;
        case "turn": {
          const li = line(ev.who, ev.kind);
          li.classList.add("is-writing");
          turns.set(ev.n, { li, raw: "", kind: ev.kind });
          break;
        }
        case "text": {
          const t = turns.get(ev.n);
          if (!t) break;
          t.raw += ev.text;
          t.li.lastElementChild.textContent = cut(t.raw, t.kind);
          break;
        }
        case "retry": {
          const t = turns.get(ev.n);
          if (t) { t.raw = ""; t.li.lastElementChild.textContent = ""; }
          break;
        }
        case "end": {
          const t = turns.get(ev.n);
          if (!t) break;
          t.li.classList.remove("is-writing");
          t.li.lastElementChild.textContent = t.kind === "speech" ? `"${ev.line}"` : ev.line;
          {
            // The band keeps the newest lines; they replace the starting lines as those slide out.
            const c = cast.get(ev.who);
            addLine(ev.who, ev.who === "narrator" ? "Narrator" : c?.name || ev.who, c?.color, t.kind === "speech" ? `"${ev.line}"` : ev.line, ev.who === "narrator" || t.kind === "narration");
          }
          turns.delete(ev.n);
          if (note && settled) note.textContent = `Line ${fmt(ev.n)}, written in blocks ${fmt(ev.slots[0])} to ${fmt(ev.slots[1])}.`;
          const introLine = $("[data-intro-line]");
          if (introLine) introLine.textContent = `The story · line ${fmt(ev.n)}, written live`;
          break;
        }
        case "pass":
        case "skip": {
          // A turn that came to nothing: drop it rather than show an empty line.
          const t = turns.get(ev.n);
          if (t) { t.li.remove(); turns.delete(ev.n); }
          break;
        }
      }
    };
    es.onerror = () => {
      if (!connected) { clearTimeout(giveUp); es.close(); }
      else { pill.classList.remove("is-live"); label.textContent = "Reconnecting"; }
    };
    es.onopen = () => { if (connected) { pill.classList.add("is-live"); label.textContent = "Live"; } };
  }

  // ----- How it works: the scroll chapter around FIG. 01 -----
  // brand/model-260k.png holds the model's int8 numbers as brightness (|w|·2), one pixel each:
  // the word table and five layers (docs/brand/art/model-atlas.py, from stories260K.nllm).
  // BLOCKS is where each block sits in it. Progress through the chapter (scroll when it's
  // pinned, otherwise time while it's on screen) plays three steps on the figure:
  //   Store: the blocks arrive one by one and the byte count runs to the file's real size;
  //   Write: the light runs through the blocks in the order the program does the math (word
  //          table; per layer q, k, v, output, then w1 and w3, then w2; word table again), and
  //          the first story writes itself;
  //   Check: an ordinary computer writes the same story under it, word for word.
  const chapter = $("[data-chapter]");
  if (chapter) {
    const BLOCKS = { emb:[0,0,128,268],l0_wq:[142,0,64,64],l0_wk:[210,0,32,64],l0_wv:[246,0,32,64],l0_wo:[282,0,64,64],l0_w1:[142,72,176,64],l0_w3:[142,140,176,64],l0_w2:[142,208,176,64],l1_wq:[360,0,64,64],l1_wk:[428,0,32,64],l1_wv:[464,0,32,64],l1_wo:[500,0,64,64],l1_w1:[360,72,176,64],l1_w3:[360,140,176,64],l1_w2:[360,208,176,64],l2_wq:[578,0,64,64],l2_wk:[646,0,32,64],l2_wv:[682,0,32,64],l2_wo:[718,0,64,64],l2_w1:[578,72,176,64],l2_w3:[578,140,176,64],l2_w2:[578,208,176,64],l3_wq:[796,0,64,64],l3_wk:[864,0,32,64],l3_wv:[900,0,32,64],l3_wo:[936,0,64,64],l3_w1:[796,72,176,64],l3_w3:[796,140,176,64],l3_w2:[796,208,176,64],l4_wq:[1014,0,64,64],l4_wk:[1082,0,32,64],l4_wv:[1118,0,32,64],l4_wo:[1154,0,64,64],l4_w1:[1014,72,176,64],l4_w3:[1014,140,176,64],l4_w2:[1014,208,176,64] };
    const ORDER = ["emb", "l0_wq", "l0_wk", "l0_wv", "l0_wo", "l0_w1", "l0_w3", "l0_w2", "l1_wq", "l1_wk", "l1_wv", "l1_wo", "l1_w1", "l1_w3", "l1_w2", "l2_wq", "l2_wk", "l2_wv", "l2_wo", "l2_w1", "l2_w3", "l2_w2", "l3_wq", "l3_wk", "l3_wv", "l3_wo", "l3_w1", "l3_w3", "l3_w2", "l4_wq", "l4_wk", "l4_wv", "l4_wo", "l4_w1", "l4_w3", "l4_w2"];
    const L = (i, names) => names.map((n) => `l${i}_${n}`);
    const SWEEP = [["emb"]];
    for (let i = 0; i < 5; i++) SWEEP.push(L(i, ["wq", "wk", "wv"]), L(i, ["wo"]), L(i, ["w1", "w3"]), L(i, ["w2"]));
    SWEEP.push(["emb"]);
    const BYTES = 313751; // stories260K.nllm, the account's contents on Solana
    const FIRST = 'Once upon a time, there was a little girl named Lily. She loved to play outside in the park. One day, she saw a big, red ball. She wanted to play with it, but it was too high. Lily\'s mom said, "Lily, let\'s go to the park." Lily was sad and didn\'t know what to do. She said, "I want to play with my ball." Her mom said, "I';
    const PROMPT = 4;
    const W = 1218, H = 272, K = 2;
    const canvas = $("[data-model-canvas]", chapter);
    const ctx = canvas.getContext("2d");
    const readout = $("[data-model-readout]", chapter);
    const bar = $("[data-chapter-bar]", chapter);
    const pin = $(".chapter__pin", chapter);
    const steps = [...chapter.querySelectorAll("[data-step]")];
    const pcRun = $('[data-run="pc"]', chapter);
    const ok = $("[data-run-ok]", chapter);
    const texts = [...chapter.querySelectorAll("[data-run-text]")].map((el) => {
      const words = [];
      FIRST.split(" ").forEach((w, i) => {
        const sp = document.createElement("span");
        sp.className = "w" + (i < PROMPT ? " p on" : "");
        sp.textContent = w;
        el.append(sp, " ");
        words.push(sp);
      });
      return words;
    });
    const TOTAL = texts[0].length - PROMPT; // 65 words written by the model
    const reveal = (words, n) => words.forEach((w, i) => {
      w.classList.toggle("on", i < PROMPT + n);
      w.classList.toggle("cur", i === PROMPT + n - 1 && n > 0 && n < TOTAL);
    });

    const lut = (v) => {
      const stops = [[0, [0, 0, 0]], [0.12, [11, 10, 15]], [0.4, [86, 44, 160]], [0.7, [232, 140, 203]], [1, [250, 247, 242]]];
      const t = Math.min(1, v / 255);
      for (let i = 0; i < stops.length - 1; i++) {
        const [a, ca] = stops[i], [b, cb] = stops[i + 1];
        if (t <= b) { const u = (t - a) / (b - a); return ca.map((c, j) => c + (cb[j] - c) * u); }
      }
      return stops.at(-1)[1];
    };
    let dim = null, lit = null;
    const img = new Image();
    img.decoding = "async";
    img.src = "brand/model-260k.png";
    img.onload = () => {
      const src = document.createElement("canvas");
      src.width = W; src.height = H;
      const sx = src.getContext("2d");
      sx.drawImage(img, 0, 0);
      const data = sx.getImageData(0, 0, W, H).data;
      const make = (f) => {
        const out = sx.createImageData(W, H);
        for (let i = 0; i < W * H; i++) {
          const v = data[i * 4];
          const [r, g, b] = v ? lut(f(v)) : [11, 10, 15];
          out.data[i * 4] = r; out.data[i * 4 + 1] = g; out.data[i * 4 + 2] = b; out.data[i * 4 + 3] = 255;
        }
        const t = document.createElement("canvas");
        t.width = W; t.height = H;
        t.getContext("2d").putImageData(out, 0, 0);
        const c = document.createElement("canvas");
        c.width = W * K; c.height = H * K;
        const cx = c.getContext("2d");
        cx.imageSmoothingEnabled = false;
        cx.drawImage(t, 0, 0, W * K, H * K);
        return c;
      };
      dim = make((v) => 30 + v * 0.62);
      lit = make((v) => Math.min(255, 60 + v * 1.25));
      render(lastP, performance.now());
    };

    const block = (src, n, a) => {
      const [x, y, w, h] = BLOCKS[n];
      ctx.globalAlpha = a;
      ctx.drawImage(src, x * K, y * K, w * K, h * K, x * K, y * K, w * K, h * K);
    };
    const sweep = (now) => {
      const STEP = 55, WORD = SWEEP.length * STEP + 300, TRAIL = 340, t = now % WORD;
      SWEEP.forEach((names, i) => {
        const age = t - i * STEP;
        if (age < 0 || age > TRAIL + STEP) return;
        const a = age < STEP ? 1 : 1 - (age - STEP) / TRAIL;
        for (const n of names) block(lit, n, Math.max(0, a));
      });
    };
    let lastP = 0;
    const render = (p, now) => {
      lastP = p;
      const phase = p < 1 / 3 ? 0 : p < 2 / 3 ? 1 : 2;
      const local = Math.min(1, (p - phase / 3) * 3);
      steps.forEach((el, i) => el.classList.toggle("is-on", reduce || i === phase));
      bar.style.width = `${(p * 100).toFixed(1)}%`;
      // the stories
      reveal(texts[0], phase === 0 ? 0 : phase === 1 ? Math.round(local * TOTAL) : TOTAL);
      reveal(texts[1], phase < 2 ? 0 : Math.round(Math.min(1, local * 1.1) * TOTAL));
      pcRun.classList.toggle("is-on", phase === 2);
      const done = phase === 2 && local * 1.1 >= 1;
      ok.classList.toggle("is-on", done);
      // the readout
      if (phase === 0) {
        const f = Math.min(1, local * 1.12);
        readout.textContent = f < 1 ? `${fmt(Math.round(BYTES * f))} bytes stored on Solana` : `${fmt(BYTES)} bytes on Solana · locked`;
      } else if (phase === 1) {
        readout.textContent = `Word ${Math.round(local * TOTAL)} of ${TOTAL} · written on Solana`;
      } else {
        readout.textContent = done ? "Same story, word for word" : "Running it again";
      }
      // the figure
      if (!dim) return;
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#0b0a0f";
      ctx.fillRect(0, 0, W * K, H * K);
      if (phase === 0) {
        const n = ORDER.length, f = local * 1.12 * n;
        ORDER.forEach((name, i) => {
          const a = Math.max(0, Math.min(1, f - i));
          block(dim, name, 0.14 + 0.86 * a); // a faint ghost until the block arrives
          if (a > 0 && a < 1) block(lit, name, 1 - a);
        });
      } else {
        for (const name of ORDER) block(dim, name, 1);
        if (phase === 1 && local > 0 && local < 1) sweep(now);
        if (phase === 2 && !done) sweep(now);
      }
      ctx.globalAlpha = 1;
    };

    // Pinned and driven by scroll on tall, wide screens; otherwise by time while on screen.
    const pinned = () => getComputedStyle(pin).position === "sticky";
    const scrollP = () => {
      const r = chapter.getBoundingClientRect();
      const run = chapter.offsetHeight - pin.offsetHeight;
      return Math.max(0, Math.min(1, (64 - r.top) / Math.max(1, run)));
    };
    if (reduce) {
      render(1, 0);
    } else {
      let raf = 0, visible = false, t0 = 0;
      const CYCLE = 21000;
      const frame = (now) => {
        raf = requestAnimationFrame(frame);
        if (pinned()) render(scrollP(), now);
        else { if (!t0) t0 = now; render(((now - t0) % (CYCLE + 3000)) / CYCLE > 1 ? 1 : ((now - t0) % (CYCLE + 3000)) / CYCLE, now); }
      };
      new IntersectionObserver(([e]) => {
        visible = e.isIntersecting;
        if (visible && !raf) raf = requestAnimationFrame(frame);
        if (!visible && raf) { cancelAnimationFrame(raf); raf = 0; t0 = 0; }
      }).observe(chapter);
      document.addEventListener("visibilitychange", () => {
        if (document.hidden && raf) { cancelAnimationFrame(raf); raf = 0; }
        else if (!document.hidden && visible && !raf) raf = requestAnimationFrame(frame);
      });
      render(0, 0);
    }
  }

  // ----- Follow form -----
  // Shown only once a form service is connected; until then the X link and the live terminal
  // stand in for it (no email is ever typed in and thrown away).
  const form = $("[data-waitlist]");
  const msg = $("[data-waitlist-msg]");
  if (form?.dataset.endpoint) {
    for (const el of document.querySelectorAll("[data-follow]")) el.hidden = el.dataset.follow !== "open";
  }
  const say = (text, kind) => {
    msg.textContent = text;
    msg.className = `form__msg ${kind ? `is-${kind}` : ""}`;
  };
  const field = (name) => form.elements.namedItem(name);
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = field("email").value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      say("Please enter a valid email address.", "error");
      field("email").focus();
      return;
    }
    const endpoint = form.dataset.endpoint;
    if (!endpoint) return;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    say("Joining…");
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ email, role: field("role").value, source: "landing" }),
      });
      if (!res.ok) throw new Error(String(res.status));
      form.reset();
      say("You're on the list. We'll be in touch.", "ok");
    } catch {
      say("Something went wrong. Please try again.", "error");
    } finally {
      button.disabled = false;
    }
  });

  const year = $("[data-year]");
  if (year) year.textContent = String(new Date().getFullYear());
})();
