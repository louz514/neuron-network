// Neuron Network landing page: mobile menu and the section in view, the entry screen, the live
// story panel and bands, the follow form. The neuron is neuron.js, How it works is zoom.js.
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

  // ----- Entry screen -----
  // The inline script in the head adds "intro-on" once per browser session. The page under the
  // entry screen is inert until Enter (the button, the Enter key, Escape, or scrolling down).
  // The neurons (neuron.js) draw only while on screen.
  const html = document.documentElement;
  const intro = $("[data-intro]");
  if (intro && html.classList.contains("intro-on")) {
    const rest = [$("main"), nav, $(".foot"), $(".skip")].filter(Boolean);
    rest.forEach((el) => (el.inert = true));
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
      document.dispatchEvent(new Event("intro:leave"));   // the hero's neuron starts (and assembles) now
      setTimeout(() => {
        html.classList.remove("intro-leaving");
        intro.remove();
        const h1 = $("#hero-title");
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
    // The bands are part of the scroll: a static band's position follows the page (eased, so it
    // glides), sweeping one way as you scroll down and back as you scroll up, plus a slow drift
    // of its own when the page is still. The live band moves on its own and speeds up gently
    // with the scroll.
    let sy = scrollY, lastY = scrollY, scrollV = 0, last = 0;
    const tick = (now) => {
      requestAnimationFrame(tick);
      const dt = last ? Math.min(now - last, 50) / 1000 : 0;
      last = now;
      if (!dt) return;
      sy += (scrollY - sy) * (1 - Math.exp(-dt * 9));
      const dy = scrollY - lastY;
      lastY = scrollY;
      scrollV += (dy / dt - scrollV) * (1 - Math.exp(-dt * 6));
      for (const m of bands) {
        if (!m.el._on || document.hidden) continue;
        if (m.live) {
          const target = 1 + Math.min(4, Math.abs(scrollV) / 320);
          m.mul = (m.mul ?? 1) + (target - (m.mul ?? 1)) * (1 - Math.exp(-dt * 2.4));
          m.x -= m.speed * m.mul * dt;
          const first = m.track.firstElementChild;
          if (first && -m.x >= first.offsetWidth) {
            m.x += first.offsetWidth;
            const next = m.queue.shift();
            first.remove();
            m.track.append(next || first);
          }
        } else {
          m.drift = (m.drift || 0) + m.dir * m.speed * 0.35 * dt;
          const v = m.drift + m.dir * sy * (m.k || 0.6);
          m.x = (((v % m.w) + m.w) % m.w) - m.w;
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
    // Whether the live story takes readers' characters (its hello says so). While it does, the
    // page invites readers to put one in; when it doesn't, or the story can't be reached, the
    // page's buttons lead to watching instead (data-when in home.css). What the story said is
    // remembered, so the next visit opens the right way round (the script in the head).
    const setCharacters = (open, remember = true) => {
      html.classList.toggle("no-characters", !open);
      if (!remember) return;
      try {
        if (open) localStorage.removeItem("nn-characters");
        else localStorage.setItem("nn-characters", "off");
      } catch (_) {}
    };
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
    // `name`: the speaker's own, on a reader's character's line (it isn't one of the cast).
    const line = (who, kind, name) => {
      const c = cast.get(who);
      const li = document.createElement("li");
      const story = kind === "narration" || who === "narrator";
      li.className = `ln ${story ? "is-story" : `c-${c?.color || "dim"}`}${settled && !reduce ? " is-new" : ""}`;
      const b = document.createElement("b");
      b.textContent = story ? "Narrator" : name || c?.name || who;
      const span = document.createElement("span");
      li.append(b, span);
      list.append(li);
      while (list.children.length > KEEP) list.firstElementChild.remove();
      return li;
    };

    // Connecting. While the terminal service restarts (a deploy), the site's proxy answers /feed
    // with an error, and a browser's EventSource then gives up for good; so when it's closed we
    // open a new one after a pause, passing the last event id (?last=), and the driver carries
    // on from there. A hello for the same run with resume: true means "carry on": keep the
    // panel. A new run, or a driver that can't resume, starts the panel fresh.
    const local = ["localhost", "127.0.0.1"].includes(location.hostname);
    const FEED = local ? "http://127.0.0.1:4174/feed" : "/feed";
    let es = null, run = null, lastId = "", started = false, retry = 0;
    const giveUp = setTimeout(() => {
      if (connected || !es) return;
      es.close();
      setCharacters(false, false);   // no live story to put a character in
    }, 10000);
    const onMessage = (m) => {
      if (m.lastEventId) lastId = m.lastEventId;
      const ev = JSON.parse(m.data);
      retry = 0;
      if (!connected) {
        connected = true;
        clearTimeout(giveUp);
        setTimeout(() => (settled = true), 1500);
      }
      if (ev.type === "hello") {
        setCharacters(Boolean(ev.guests));
        if (run !== null && ev.run === run && ev.resume) { for (const c of ev.cast || []) cast.set(c.id, c); return; }
        if (run !== null) { list.textContent = ""; turns.clear(); }   // a new story, or no resume: start fresh
        run = ev.run;
      }
      // The starting lines stay, labelled "Recent lines", until the story itself arrives: a
      // story that has just restarted may take a while to write its first line.
      if (!started && (ev.type === "turn" || ev.type === "end")) {
        started = true;
        list.textContent = "";
        pill.classList.add("is-live");
        label.textContent = "Live";
      }
      switch (ev.type) {
        case "hello":
          for (const c of ev.cast || []) cast.set(c.id, c);
          break;
        case "turn": {
          const li = line(ev.who, ev.kind, ev.name);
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
            addLine(ev.who, ev.who === "narrator" ? "Narrator" : ev.name || c?.name || ev.who, c?.color, t.kind === "speech" ? `"${ev.line}"` : ev.line, ev.who === "narrator" || t.kind === "narration");
          }
          turns.delete(ev.n);
          if (note && settled) note.textContent = `Line ${fmt(ev.n)}, written in blocks ${fmt(ev.slots[0])} to ${fmt(ev.slots[1])}.`;
          if (settled) {
            // the neuron fires for each line, carrying the line's last word to its output
            const words = ev.line.match(/[A-Za-z][A-Za-z'\u2019-]*/g);
            document.dispatchEvent(new CustomEvent("neuron:fire", { detail: { word: words ? words[words.length - 1].toLowerCase() : null } }));
          }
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
    const connect = () => {
      es = new EventSource(lastId ? `${FEED}?last=${encodeURIComponent(lastId)}` : FEED);
      es.onmessage = onMessage;
      es.onopen = () => { if (started) { pill.classList.add("is-live"); label.textContent = "Live"; } };
      es.onerror = () => {
        if (!connected) {   // never connected: the starting lines stay, and there's no story to join
          clearTimeout(giveUp);
          es.close();
          return setCharacters(false, false);
        }
        pill.classList.remove("is-live");
        label.textContent = "Reconnecting";
        if (es.readyState === EventSource.CLOSED) {   // the browser gave up: try again ourselves
          setTimeout(connect, Math.min(30000, 3000 * 2 ** retry++));
        }
      };
    };
    connect();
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
