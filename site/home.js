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
  const links = [...menu.querySelectorAll('a[href^="#"]')].filter((a) => a.getAttribute("href").length > 1);
  const sections = links.map((a) => document.querySelector(a.getAttribute("href"))).filter(Boolean);
  if ("IntersectionObserver" in window && sections.length) {
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          for (const a of links) a.toggleAttribute("aria-current", a.getAttribute("href") === `#${entry.target.id}`);
          for (const a of links) if (a.hasAttribute("aria-current")) a.setAttribute("aria-current", "true");
        }
      },
      { rootMargin: "-40% 0px -55% 0px" }
    );
    sections.forEach((s) => spy.observe(s));
  }

  // ----- Console: the same program writing the same story on two runtimes, replayed at each
  // one's measured speed. Rollup: `npm run llm:live -- --greedy` on our test machine, 251 tokens in
  // 0.68 s over 2 blocks. Solana: `run-chain.cjs --greedy` on solana-test-validator
  // (Agave 3.0.13), the first 123 tokens of the same story in 14.1 s over 31 blocks. The text
  // is the model's real output (`npm run llm -- pieces --prompt "Once upon a time" --steps 256`).
  const STORY = [",", " there", " was", " a", " little", " g", "ir", "l", " named", " Lily", ".", " She", " lo", "ved", " to", " play", " ", "out", "s", "id", "e", " in", " the", " p", "ar", "k", ".", " One", " day", ",", " she", " saw", " a", " big", ",", " r", "ed", " b", "all", ".", " She", " want", "ed", " to", " play", " with", " it", ",", " but", " it", " was", " to", "o", " h", "ig", "h", ".", "\n", "L", "ily", "'", "s", " mom", " said", ",", " \"", "L", "ily", ",", " l", "et", "'", "s", " g", "o", " to", " the", " p", "ar", "k", ".", "\"", " Lily", " was", " sa", "d", " and", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", " She", " said", ",", " \"", "I", " want", " to", " play", " with", " m", "y", " b", "all", ".", "\"", " H", "er", " mom", " said", ",", " \"", "I", " want", " to", " play", " with", " you", ",", " Lily", ".", " ", "W", "e", " c", "an", "'", "t", " f", "i", "nd", " it", ".", "\"", "\n", "L", "ily", " was", " sa", "d", " and", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", " She", " said", ",", " \"", "I", "'", "m", " s", "or", "r", "y", ",", " Lily", ".", " I", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", " I", "t", "'", "s", " n", "ot", " a", " b", "all", ".", "\"", " H", "er", " mom", " s", "m", "il", "ed", " and", " said", ",", " \"", "I", "'", "m", " s", "or", "r", "y", ",", " Lily", ".", " I", " d", "id", "n", "'", "t", " k", "n", "ow", " w", "h", "at", " to", " do", ".", "\"", "\n", "L", "ily", " was", " sa", "d", " and", " d", "id"];
  const RUNS = {
    rollup: { tokens: 251, ms: 680, blocks: 2, note: "Neuron rollup, recorded on our own test machine (the rollup isn't public yet): 251 tokens in 0.68 s across 2 blocks." },
    stock: { tokens: 123, ms: 14100, blocks: 31, note: "Solana, solana-test-validator (Agave 3.0.13): 123 tokens in 14.1 s across 31 blocks." },
  };
  const FULL_BLOCK = 125; // tokens a full rollup block holds: the bars share one scale
  const con = $("[data-console]");
  if (con) {
    const out = $("[data-out]", con);
    const box = $("[data-box]", con);
    const row = $("[data-blocks]", con);
    const note = $("[data-note]", con);
    const stat = (k) => $(`[data-stat="${k}"]`, con);
    const [tokensEl, blocksEl, timeEl, rateEl] = ["tokens", "blocks", "time", "rate"].map(stat);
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
      });
      const blocks = shown === 0 ? 0 : Math.min(run.blocks, Math.ceil(shown / perBlock));
      tokensEl.textContent = String(shown);
      blocksEl.textContent = String(blocks);
      timeEl.textContent = `${(t / 1000).toFixed(2)} s`;
      rateEl.textContent = t > 0 ? String(Math.round(shown / (t / 1000))) : "\u2013";
    };

    const play = () => {
      cancelAnimationFrame(frame);
      const run = RUNS[mode];
      con.dataset.mode = mode;
      note.textContent = run.note;
      out.textContent = "";
      shown = 0;
      box.scrollTop = 0;
      layout();
      if (reduce) {
        render(run.ms);
        return;
      }
      render(0);
      con.classList.add("is-running");
      const start = performance.now();
      const tick = (now) => {
        const t = Math.min(run.ms, now - start);
        render(t);
        if (t < run.ms) frame = requestAnimationFrame(tick);
        else con.classList.remove("is-running");
      };
      frame = requestAnimationFrame(tick);
    };

    for (const b of buttons) {
      b.addEventListener("click", () => {
        mode = b.dataset.run;
        for (const o of buttons) o.setAttribute("aria-pressed", String(o === b));
        play();
      });
    }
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
  const form = $("[data-waitlist]");
  const msg = $("[data-waitlist-msg]");

  const say = (text, kind, link) => {
    msg.textContent = text;
    if (link) {
      const a = document.createElement("a");
      a.href = link.href;
      a.textContent = link.text;
      msg.append(a, ".");
    }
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
    if (!endpoint) {
      // Not connected to a form service yet (see site/README.md). Never fake a sign-up, but
      // don't end the page on an error either: say so plainly and offer the live terminal.
      say("Sign-ups open soon. Until then, ", "info", { text: "watch the agents write live", href: "terminal/" });
      return;
    }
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

  // ----- Copy buttons on code blocks -----
  for (const button of document.querySelectorAll("[data-copy]")) {
    button.addEventListener("click", async () => {
      const code = button.closest("figure")?.querySelector("pre");
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.innerText);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Select to copy";
      }
      setTimeout(() => (button.textContent = "Copy"), 1500);
    });
  }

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
