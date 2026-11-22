// Neuron Network landing page: mobile menu, active section, the two-runtime console, the
// follow form. No dependencies.
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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
  // menu doesn't list (so "How it works" doesn't stay lit through the rest of the page).
  const links = [...menu.querySelectorAll('a[href^="#"]:not(.btn)')].filter((a) => a.getAttribute("href").length > 1);
  const sections = [...document.querySelectorAll("main > section[id]")];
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
    sections.forEach((s) => spy.observe(s));
  }

  // ----- Console: the same program writing the same story on two runtimes, replayed at each
  // one's measured speed. It counts words (read from the text on screen), not tokens: on this
  // page a newcomer reads "token" as a coin. Rollup: `npm run llm:live -- --greedy` on our test machine, 251 tokens in
  // 0.68 s over 2 blocks. Solana: `run-chain.cjs --greedy` on solana-test-validator
  // (Agave 3.0.13), the first 123 tokens of the same story in 14.1 s over 31 blocks. The text
  // is the model's real output (`npm run llm -- pieces --prompt "Once upon a time" --steps 256`).
  const STORY = [",", " there", " was", " a", " little", " g", "ir", "l", " named", " Lily", ".", " She", " lo", "ved", " to", " play", " ", "out", "s", "id", "e", " in", " the", " p", "ar", "k", ".", " One", " day", ",", " she", " saw", " a", " big", ",", " r", "ed", " b", "all", ".", " She", " want", "ed", " to", " play", " with", " it", ",", " but", " it", " was", " to", "o", " h", "ig", "h", ".", "\n", "L", "ily", "'", "s", " mom", " said", ",", " \"", "L", "ily", ",", " l", "et", "'", "s", " g", "o", " to", " the", " p", "ar", "k", ".", "\"", " Lily", " was", " sa", "d", " and", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", " She", " said", ",", " \"", "I", " want", " to", " play", " with", " m", "y", " b", "all", ".", "\"", " H", "er", " mom", " said", ",", " \"", "I", " want", " to", " play", " with", " you", ",", " Lily", ".", " ", "W", "e", " c", "an", "'", "t", " f", "i", "nd", " it", ".", "\"", "\n", "L", "ily", " was", " sa", "d", " and", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", " She", " said", ",", " \"", "I", "'", "m", " s", "or", "r", "y", ",", " Lily", ".", " I", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", " I", "t", "'", "s", " n", "ot", " a", " b", "all", ".", "\"", " H", "er", " mom", " s", "m", "il", "ed", " and", " said", ",", " \"", "I", "'", "m", " s", "or", "r", "y", ",", " Lily", ".", " I", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", "\"", "\n", "L", "ily", " was", " sa", "d", " and", " d", "id"];
  const RUNS = {
    rollup: {
      tokens: 251, ms: 680, blocks: 2, other: "stock",
      note: "Neuron Network, recorded on our test machine. It isn't public yet.",
      done: "118 words in 0.68 seconds on Neuron, on our test machine.",
      key: "Each bar is 0.4 seconds of the chain's work. A full bar is about 60 words.",
    },
    stock: {
      tokens: 123, ms: 14100, blocks: 31, other: "rollup",
      note: "Solana, recorded on Solana's own validator software.",
      done: "65 words in 14.1 seconds on Solana.",
      key: "Each bar is 0.4 seconds of the chain's work. Solana fits about 2 words in each, so its bars stay low.",
    },
  };
  const LABEL = { rollup: "Neuron", stock: "Solana" };
  const FULL_BLOCK = 125; // tokens a full rollup block holds: the bars share one scale
  const con = $("[data-console]");
  if (con) {
    const out = $("[data-out]", con);
    const box = $("[data-box]", con);
    const row = $("[data-blocks]", con);
    const note = $("[data-note]", con);
    const key = $("[data-key]", con);
    const stat = (k) => $(`[data-stat="${k}"]`, con);
    const [wordsEl, timeEl, rateEl] = ["words", "time", "rate"].map(stat);
    const countWords = (text) => (text.match(/[A-Za-z0-9]+(?:'[A-Za-z]+)?/g) || []).length;
    const buttons = [...con.querySelectorAll("[data-run]")];
    let mode = "rollup";
    let frame = 0;
    let shown = 0;
    let cells = [];

    const layout = () => {
      const run = RUNS[mode];
      row.textContent = "";
      cells = Array.from({ length: run.blocks }, () => {
        const c = document.createElement("span");
        c.className = "blocks__cell";
        c.append(document.createElement("i"));
        row.append(c);
        return c.firstChild;
      });
    };

    const render = (t) => {
      const run = RUNS[mode];
      const n = Math.min(run.tokens, Math.floor((t / run.ms) * run.tokens));
      if (n > shown) {
        out.textContent += STORY.slice(shown, n).join("");
        shown = n;
        box.scrollTop = box.scrollHeight;
      }
      const perBlock = run.tokens / run.blocks;
      cells.forEach((c, i) => {
        const inBlock = Math.max(0, Math.min(perBlock, shown - i * perBlock));
        c.style.height = `${(inBlock / FULL_BLOCK) * 100}%`;
        c.classList.toggle("is-some", inBlock > 0);
      });
      const words = countWords(out.textContent);
      wordsEl.textContent = String(words);
      timeEl.textContent = (t / 1000).toFixed(2);
      rateEl.textContent = t > 0 ? String(Math.round(words / (t / 1000))) : "\u2013";
    };

    // A run ends where the measured run stopped, often mid-sentence, so the text trails off
    // and the caption says it's finished and offers the other runtime (peak-end).
    const finish = () => {
      const run = RUNS[mode];
      con.classList.remove("is-running");
      if (!/[.!?"]$/.test(out.textContent)) {
        const more = document.createElement("span");
        more.className = "console__more";
        more.textContent = " \u2026";
        out.append(more);
      }
      note.textContent = `${run.done} `;
      note.classList.add("is-done");
      const sw = document.createElement("button");
      sw.type = "button";
      sw.className = "console__switch";
      sw.textContent = `Switch to ${LABEL[run.other]}`;
      sw.addEventListener("click", () => choose(run.other));
      note.append(sw, " to compare.");
    };

    const play = () => {
      cancelAnimationFrame(frame);
      const run = RUNS[mode];
      con.dataset.mode = mode;
      note.textContent = run.note;
      note.classList.remove("is-done");
      key.textContent = run.key;
      out.textContent = "";
      shown = 0;
      box.scrollTop = 0;
      layout();
      if (reduce) {
        render(run.ms);
        finish();
        return;
      }
      render(0);
      con.classList.add("is-running");
      const start = performance.now();
      const tick = (now) => {
        const t = Math.min(run.ms, now - start);
        render(t);
        if (t < run.ms) frame = requestAnimationFrame(tick);
        else finish();
      };
      frame = requestAnimationFrame(tick);
    };

    const choose = (next) => {
      mode = next;
      for (const o of buttons) o.setAttribute("aria-pressed", String(o.dataset.run === next));
      play();
    };
    for (const b of buttons) b.addEventListener("click", () => choose(b.dataset.run));
    $("[data-replay]", con).addEventListener("click", play);
    // "Watch it write" always starts a fresh run: it scrolls the console into view when it
    // isn't, and on wide screens, where it already is, it responds by replaying right away.
    $("[data-watch]")?.addEventListener("click", (e) => {
      e.preventDefault();
      const r = con.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight) con.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
      play();
    });

    // Play once when the console first comes into view; after that, on request.
    layout();
    render(0);
    if ("IntersectionObserver" in window) {
      const once = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) {
          once.disconnect();
          play();
        }
      }, { threshold: 0.35 });
      once.observe(con);
    } else {
      play();
    }
  }

  // ----- Follow form -----
  // Shown only once a form service is connected; until then the card's notice and its link to
  // the live terminal stand in for it (no email is ever typed in and thrown away).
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
    if (!endpoint) return; // the form is hidden until an endpoint is set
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

  // ----- Live story ticker under the hero -----
  // Lines scroll right to left. When the first line has left the view it moves to the end,
  // and a new line from the feed, if one is waiting, takes its place instead, so the band
  // never jumps. With reduced motion it stays still and new lines replace the first ones.
  const ticker = (() => {
    const track = $("[data-ticker-track]");
    if (!track) return null;
    const view = track.parentElement;
    const SPEED = 36; // px per second
    const queue = [];
    let x = 0;
    let last = 0;
    let raf = 0;
    let hover = false;
    let onScreen = true;
    const make = (who, text, story) => {
      const item = document.createElement("span");
      item.className = "ticker__item is-new" + (story ? " is-story" : "");
      const b = document.createElement("b");
      b.textContent = who;
      item.append(b, document.createTextNode(text));
      return item;
    };
    // Enough copies of the seed lines to cover the view twice, so recycling is never seen.
    const fill = () => {
      const seeds = [...track.children];
      for (let i = 0; track.scrollWidth < view.clientWidth * 2 && i < 48; i++) track.append(seeds[i % seeds.length].cloneNode(true));
    };
    const frame = (t) => {
      raf = 0;
      const dt = last ? Math.min(t - last, 100) : 0;
      last = t;
      x -= (SPEED * dt) / 1000;
      const first = track.firstElementChild;
      if (first && -x >= first.offsetWidth) {
        x += first.offsetWidth;
        const next = queue.shift();
        if (next) {
          first.remove();
          track.append(next);
        } else track.append(first);
      }
      track.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`;
      run();
    };
    const run = () => {
      if (reduce || hover || !onScreen || raf) return;
      raf = requestAnimationFrame(frame);
    };
    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
    };
    fill();
    const ticker = view.closest("[data-ticker]");
    ticker.addEventListener("pointerenter", () => { hover = true; stop(); });
    ticker.addEventListener("pointerleave", () => { hover = false; run(); });
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(([e]) => {
        onScreen = e.isIntersecting;
        onScreen ? run() : stop();
      }).observe(view);
    }
    document.addEventListener("visibilitychange", () => (document.hidden ? stop() : run()));
    let resize = 0;
    window.addEventListener("resize", () => {
      clearTimeout(resize);
      resize = setTimeout(fill, 200);
    });
    run();
    return {
      add(who, text, story) {
        const item = make(who, text, story);
        if (reduce) {
          track.prepend(item);
          track.lastElementChild.remove();
          return;
        }
        queue.push(item);
        if (queue.length > 12) queue.shift();
      },
    };
  })();

  // ----- Terminal preview: the latest lines from the live feed -----
  // The same feed the terminal page reads (proxied at /feed; `npm run terminal` locally).
  // The lines in the markup stay if the feed is down.
  const ttyLog = $("[data-tty-log]");
  const ttyState = $("[data-tty-state]");
  if (ttyLog && typeof EventSource !== "undefined") {
    const local = ["localhost", "127.0.0.1"].includes(location.hostname);
    const es = new EventSource(local ? "http://127.0.0.1:4174/feed" : "/feed");
    const names = new Map();
    const recent = [];
    let live = false;
    const render = () => {
      ttyLog.textContent = "";
      recent.forEach((l, i) => {
        const p = document.createElement("p");
        if (l.story) p.className = "tty__story";
        if (i === recent.length - 1) p.classList.add("is-new");
        const who = document.createElement("span");
        who.className = "tty__who";
        who.textContent = l.who;
        const text = document.createElement("span");
        text.textContent = l.text;
        p.append(who, text);
        ttyLog.append(p);
      });
    };
    es.onmessage = (m) => {
      const ev = JSON.parse(m.data);
      if (ev.type === "hello") for (const c of ev.cast) names.set(c.id, c.id === "narrator" ? "story" : c.handle);
      if (ev.type !== "end" || !ev.line) return;
      const story = ev.who === "narrator";
      recent.push({ who: names.get(ev.who) || ev.who, text: story ? ev.line : `"${ev.line}"`, story });
      if (recent.length > 4) recent.shift();
      const l = recent[recent.length - 1];
      ticker?.add(l.who, l.text, l.story);
      if (!live) {
        live = true;
        ttyLog.closest(".tty")?.setAttribute("aria-label", "Latest lines from the live terminal");
        if (ttyState) ttyState.textContent = "live";
      }
      render();
    };
    es.onerror = () => {
      if (!live) es.close();
    };
  }

  const year = $("[data-year]");
  if (year) year.textContent = String(new Date().getFullYear());
})();
