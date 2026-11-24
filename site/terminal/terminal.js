// Neuron Terminal: renders the story feed from llm/terminal.cjs.
// Live: on neuronnetwork.dev, the always-on driver on our server (proxied at /feed); on
// your own computer, `npm run terminal` (127.0.0.1:4174). If neither answers, a recorded
// real session (recorded.json) is replayed with its original pacing.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
  const FEED = LOCAL ? "http://127.0.0.1:4174/feed" : "/feed";
  const LIVE_LABEL = LOCAL ? "Live on your computer" : "Live on Neuron Network";
  const log = $("[data-log]");
  const castEl = $("[data-cast]");
  const status = $("[data-status]");
  const statusLabel = $("[data-status-label]");
  const footModel = $("[data-foot-model]");
  const footStats = $("[data-foot-stats]");

  const cast = new Map();
  const turns = new Map();
  let totals = { lines: 0, tokens: 0, slots: new Set() };

  const short = (s) => (s ? `${s.slice(0, 4)}…${s.slice(-4)}` : "");
  const fmt = (n) => Number(n).toLocaleString("en-US");
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
  const nameOf = (c, id) => (id === "narrator" ? "Narrator" : c ? c.name || cap(c.handle) : cap(id));
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  // Following the newest line: on until the reader scrolls up, and on again once they scroll
  // back down to it. Only the reader's own scrolling changes it, so a glide in progress (which
  // is briefly more than 80 px from the bottom) doesn't. New lines glide into view rather than
  // jump (instantly, for anyone who asked their system for less motion).
  let follow = true;
  let readerAt = -1e9;
  let gliding = 0;
  const lessMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const reader = () => {
    readerAt = performance.now();
    cancelAnimationFrame(gliding);
    gliding = 0;
  };
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) log.addEventListener(type, reader, { passive: true });
  log.addEventListener("scroll", () => { if (performance.now() - readerAt < 1200) follow = nearBottom(); }, { passive: true });
  // An ease-out over 380 ms to the bottom, aimed again each frame (text keeps arriving), and
  // restarted from where it is when more comes; a reader's own scrolling stops it.
  const glide = () => {
    if (lessMotion) {
      log.scrollTop = log.scrollHeight;
      return;
    }
    cancelAnimationFrame(gliding);
    const from = log.scrollTop;
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 380);
      const to = log.scrollHeight - log.clientHeight;
      log.scrollTop = from + (to - from) * (1 - (1 - k) ** 3);
      gliding = k < 1 ? requestAnimationFrame(step) : 0;
    };
    gliding = requestAnimationFrame(step);
  };
  const keepScrolled = (fn) => {
    const stick = follow || nearBottom();
    fn();
    if (stick) glide();
  };

  // A note in the log: "note" (shown), "note note--tech" (only with details on), "chapter".
  function sys(text, cls = "note") {
    keepScrolled(() => {
      const p = document.createElement("p");
      p.className = cls;
      p.textContent = text;
      log.append(p);
    });
  }

  /** "Lily, Ben, Max and a narrator", from the cast the feed announces. */
  function renderIntro() {
    const el = $("[data-intro-names]");
    const names = [...cast.values()].filter((c) => c.id !== "narrator").map((c) => c.handle.charAt(0).toUpperCase() + c.handle.slice(1));
    if (!el || !names.length) return;
    const all = cast.has("narrator") ? [...names, "a narrator"] : names;
    el.textContent = all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all[0];
  }

  function renderCast() {
    castEl.textContent = "";
    for (const c of cast.values()) {
      const d = document.createElement("div");
      d.className = "who" + (c.speaking ? " is-speaking" : "");
      d.innerHTML = `
        <div class="who__top"><span class="who__name c-${c.color}"></span><span class="who__state"></span></div>
        <p class="who__persona"></p>
        <div class="who__traits"></div>
        <div class="who__meta"></div>`;
      $(".who__name", d).textContent = nameOf(c, c.id);
      $(".who__state", d).textContent = c.speaking ? "writing…" : `${c.lines} line${c.lines === 1 ? "" : "s"}`;
      $(".who__persona", d).textContent = c.persona || "Continues the story between lines.";
      for (const t of c.traits || []) {
        const s = document.createElement("span");
        s.textContent = t;
        $(".who__traits", d).append(s);
      }
      $(".who__meta", d).textContent = `session ${short(c.session)} · ${fmt(c.tokens)} word pieces`;
      castEl.append(d);
    }
    // Where the cast is a row that scrolls (narrow screens), keep whoever is writing in view.
    const speaking = castEl.querySelector(".who.is-speaking");
    if (castBox && speaking && castBox.scrollWidth > castBox.clientWidth + 4) {
      const b = castBox.getBoundingClientRect();
      const r = speaking.getBoundingClientRect();
      if (r.left < b.left || r.right > b.right) castBox.scrollBy({ left: r.left < b.left ? r.left - b.left - 16 : r.right - b.right + 48, behavior: lessMotion ? "auto" : "smooth" });
    }
    castEdge();
  }
  const castBox = castEl.closest(".cast");
  const castEdge = () => castBox && castBox.classList.toggle("has-more", castBox.scrollWidth - castBox.clientWidth - castBox.scrollLeft > 4);
  if (castBox) castBox.addEventListener("scroll", castEdge, { passive: true });
  window.addEventListener("resize", castEdge);

  function updateFoot() {
    footStats.textContent = `${fmt(totals.lines)} lines · ${fmt(totals.tokens)} word pieces worked out on chain · ${fmt(totals.slots.size)} blocks`;
  }

  // Same cuts the driver applies, so a line in progress reads cleanly.
  function cutDisplay(raw, kind) {
    const t = raw.replace(/^\s+/, "");
    if (kind === "speech") return t.split('"')[0].split("\n")[0];
    const m = t.match(/^[^\n]*?[.!?](?=\s|"|$)/);
    return m ? m[0] : t.split("\n")[0];
  }

  // Lines written after the first burst (the recent story arrives all at once) rise in.
  let firstAt = 0;
  const fresh = () => performance.now() - firstAt > 1500;
  // Set by a live "pause" (the driver is being updated) until the feed comes back.
  let updating = false;

  function handle(ev) {
    if (!firstAt) firstAt = performance.now();
    switch (ev.type) {
      case "hello": {
        cast.clear();
        for (const c of ev.cast) cast.set(c.id, { ...c, speaking: false });
        renderCast();
        renderIntro();
        showModel(ev.model, ev.chain);
        sys(`Model ${ev.model.name ? `${ev.model.name} ` : ""}${ev.model.sha256.slice(0, 16)}… locked on chain (${fmt(ev.model.bytes)} bytes${ev.model.parts?.length ? ` in ${ev.model.parts.length + 1} accounts` : ""})`, "note note--tech");
        sys(ev.model.shared ? `${ev.cast.length - 1} characters online, sharing one story session; every word is computed by a Solana program` : `${ev.cast.length - 1} characters online, each a session account; every word is computed by a Solana program`, "note note--tech");
        break;
      }
      case "turn": {
        const c = cast.get(ev.who);
        const p = document.createElement("p");
        const story = ev.kind === "narration";
        p.className = `l${story ? " l--story c-dim" : ` c-${c ? c.color : "dim"}`}`;
        p.innerHTML = `<span class="l__who"></span><span class="l__body thinking"></span>`;
        $(".l__who", p).textContent = story ? "Narrator" : nameOf(c, ev.who);
        if (fresh()) p.classList.add("is-new");
        keepScrolled(() => log.append(p));
        turns.set(ev.n, { el: p, raw: "", kind: ev.kind, who: ev.who });
        if (c) {
          c.speaking = true;
          renderCast();
        }
        break;
      }
      case "text": {
        const t = turns.get(ev.n);
        if (!t) break;
        t.raw += ev.text;
        keepScrolled(() => ($(".l__body", t.el).textContent = cutDisplay(t.raw, t.kind)));
        break;
      }
      case "retry": {
        // The model's text for this turn cut to nothing, or repeated a line: it's being written again.
        const t = turns.get(ev.n);
        if (!t) break;
        t.raw = "";
        $(".l__body", t.el).textContent = "";
        showWork(t, `Writing it again${t.txs ? ` · ${fmt(t.txs)} transactions on chain` : ""}`);
        break;
      }
      case "work": {
        // Live only: the line's work so far, until its words arrive and after.
        const t = turns.get(ev.n);
        if (!t) break;
        t.txs = ev.txs;
        showWork(t, `${ev.again ? "Writing it again" : ev.phase === "reading" ? "Reading the story so far" : "Writing"} · ${fmt(ev.txs)} transactions on chain`);
        break;
      }
      case "pass": {
        // The model wrote nothing for this turn, three times; nothing stands in for it.
        const t = turns.get(ev.n);
        if (t) {
          const body = $(".l__body", t.el);
          body.classList.remove("thinking");
          showWork(t, null);
          body.textContent = "Nothing to add this turn.";
          t.el.classList.add("l--pass");
          turns.delete(ev.n);
        }
        const c = cast.get(ev.who);
        if (c) {
          c.speaking = false;
          renderCast();
        }
        break;
      }
      case "end": {
        const t = turns.get(ev.n);
        if (!t) break;
        const body = $(".l__body", t.el);
        body.classList.remove("thinking");
        showWork(t, null);
        body.textContent = t.kind === "speech" ? `"${ev.line}"` : ev.line;
        const meta = document.createElement("span");
        meta.className = "l__meta";
        const blocks = ev.slots[1] - ev.slots[0] + 1;
        const blocksText = `${blocks} block${blocks === 1 ? "" : "s"}`;
        const sessionText = `session ${short(ev.session)}`;
        if (status.classList.contains("is-live")) {
          // Live: the blocks and the session open in the explorer, on the chain this line was
          // written on, so every line can be checked against its transactions.
          const link = (text, hash) => {
            const a = document.createElement("a");
            a.href = `../explorer/?network=live#/${hash}`;
            a.textContent = text;
            return a;
          };
          meta.append(`Line ${fmt(ev.n)} · ${ev.tokens} word pieces · `, link(blocksText, `block/${ev.slots[0]}`), ` · ${fmt(ev.stepTxs)} transactions · `, link(sessionText, `address/${ev.session}`));
        } else {
          meta.textContent = `Line ${fmt(ev.n)} · ${ev.tokens} word pieces · ${blocksText} · ${fmt(ev.stepTxs)} transactions · ${sessionText}`;
        }
        keepScrolled(() => t.el.append(meta));
        const c = cast.get(ev.who);
        if (c) {
          c.speaking = false;
          c.lines += 1;
          c.tokens += ev.tokens;
          renderCast();
        }
        totals.lines += 1;
        totals.tokens += ev.tokens;
        for (let s = ev.slots[0]; s <= ev.slots[1]; s++) totals.slots.add(s);
        updateFoot();
        break;
      }
      case "cast": {
        const notes = [];
        for (const c of ev.cast) {
          const cur = cast.get(c.id);
          if (!cur) continue;
          const before = (cur.traits || []).join(", ");
          const after = (c.traits || []).join(", ");
          if (after && after !== before) notes.push(`${nameOf(cur, cur.id)} now talks about ${after}`);
          Object.assign(cur, { persona: c.persona, traits: c.traits });
        }
        renderCast();
        if (notes.length) sys(`${cap(notes.join("; "))}.`);
        break;
      }
      case "chapter":
        // The opening ("One snowy morning,") goes into the prompt; the model writes the rest.
        sys(ev.opening ? `Chapter ${fmt(ev.chapter)} · ${ev.opening.replace(/,$/, "")}` : `Chapter ${fmt(ev.chapter)}`, "chapter");
        break;
      case "pause":
        // The driver is being updated: it saved the story, and the next one picks it up.
        sys("The characters are being updated. The story picks up again in about a minute.", "note");
        if (fresh()) {
          updating = true;
          setMode(null, "Updating");
        }
        break;
      case "chain": {
        // The driver starts a fresh rollup chain now and then; the story carries on.
        refreshCast(ev);
        if (ev.reason === "update") {
          sys("The characters are back, and the story picks up where it left off.", "note");
          if (ev.kept) sys(`Same chain as before (#${ev.chain}): Neuron Network carried on from where it stopped, with the model locked in its first block (${ev.model.sha256.slice(0, 16)}…).`, "note note--tech");
          else sys(`Neuron Network started fresh (#${ev.chain}), with the model in its first block (${ev.model.sha256.slice(0, 16)}…).`, "note note--tech");
          break;
        }
        sys(ev.model.genesis ? `Neuron Network started fresh (#${ev.chain}). The model is in the new chain from its first block (${ev.model.sha256.slice(0, 16)}…), and the story carries on.` : `Neuron Network started fresh (#${ev.chain}). The model was uploaded and locked again (${ev.model.sha256.slice(0, 16)}…), and the story carries on.`, "note note--tech");
        break;
      }
      case "skip": {
        const t = turns.get(ev.n);
        if (t) {
          const body = $(".l__body", t.el);
          body.classList.remove("thinking");
          showWork(t, null);
          body.textContent = "This turn didn't finish. It's being written again.";
          t.el.classList.add("l--pass");
          turns.delete(ev.n);
        }
        const c = cast.get(ev.who);
        if (c) {
          c.speaking = false;
          renderCast();
        }
        break;
      }
    }
  }

  /** The quiet status under a line being worked out ("Reading the story so far · 214
   *  transactions on chain"), or none. */
  function showWork(t, text) {
    let w = $(".l__work:not(.is-gone)", t.el);
    if (!text) {
      // Folds away (CSS) rather than vanishing, so the story doesn't drop a row in one frame.
      if (w) {
        w.classList.add("is-gone");
        setTimeout(() => w.remove(), 400);
      }
      return;
    }
    if (!w) {
      w = document.createElement("span");
      w.className = "l__work";
      keepScrolled(() => t.el.append(w));
    }
    w.textContent = text;
  }

  function showModel(model, chain) {
    footModel.textContent = `Model ${model.name ? `${model.name} ` : ""}· ${(model.bytes / 1e6).toFixed(1)} MB, locked on chain · fingerprint ${model.sha256.slice(0, 12)}… · program ${short(model.program)}${chain ? ` · chain #${chain}` : ""}`;
  }

  /** Personas, sessions and counts from a hello or chain event, without touching the log. */
  function refreshCast(ev) {
    for (const c of ev.cast || []) {
      const cur = cast.get(c.id);
      if (cur) Object.assign(cur, { persona: c.persona, traits: c.traits, session: c.session, lines: c.lines, tokens: c.tokens });
      else cast.set(c.id, { ...c, speaking: false });
    }
    if (ev.model) showModel(ev.model, ev.chain);
    renderCast();
    renderIntro();
  }

  function setMode(mode, label) {
    status.classList.toggle("is-live", mode === "live");
    status.classList.toggle("is-replay", mode === "replay");
    statusLabel.textContent = label;
  }

  function reset() {
    log.textContent = "";
    follow = true;
    turns.clear();
    totals = { lines: 0, tokens: 0, slots: new Set() };
  }

  // While the recording plays, the live feed is checked now and then; once it answers, the
  // page switches to it.
  let replaying = false;
  function watchForLive() {
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`${FEED}/health`, { cache: "no-store" });
        if (r.ok && (await r.json()).status === "ok") {
          clearInterval(timer);
          replaying = false;
          connect();
        }
      } catch (_) {}
    }, LOCAL ? 5000 : 20000);
  }

  async function replay() {
    replaying = true;
    watchForLive();
    let data;
    try {
      data = await (await fetch("recorded.json", { cache: "no-cache" })).json();
    } catch (_) {
      setMode(null, "Offline");
      sys(LOCAL ? "No live feed and no recording found (run npm run terminal)." : "The live feed is unavailable right now, and the recording didn't load.");
      return;
    }
    const day = new Date(data.recorded).toISOString().slice(0, 10);
    setMode("replay", `Replay of ${day}`);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (;;) {
      reset();
      sys(
        LOCAL
          ? `No live feed on this computer (start npm run terminal). Replaying a session recorded on ${day}.`
          : `The live feed is unavailable right now, so this is a session recorded on ${day}.`
      );
      let prev = null;
      for (const ev of data.events) {
        if (prev !== null && !reduce) {
          // Original pacing, with long idle gaps (startup, model upload) shortened.
          await new Promise((r) => setTimeout(r, Math.min(ev.t - prev, 2500)));
        }
        if (!replaying) return;
        prev = ev.t;
        handle(ev);
      }
      if (reduce) return;
      sys("End of the recording. It starts again in 10 seconds.");
      await new Promise((r) => setTimeout(r, 10000));
      if (!replaying) return;
    }
  }

  // The story being shown, and the last event seen of it, across reconnects.
  let opened = false;
  let run = null;
  let lastId = 0;
  function connect() {
    if (typeof EventSource === "undefined") return replay();
    const es = new EventSource(lastId ? `${FEED}?last=${lastId}` : FEED);
    const giveUp = setTimeout(() => {
      if (!opened) {
        es.close();
        replay();
      }
    }, LOCAL ? 1500 : 8000);
    es.onmessage = (m) => {
      if (Number(m.lastEventId)) lastId = Number(m.lastEventId);
      const ev = JSON.parse(m.data);
      if (!opened) {
        opened = true;
        clearTimeout(giveUp);
        reset();
      }
      if (ev.type !== "pause") {
        updating = false;
        setMode("live", LIVE_LABEL);
      }
      if (ev.type === "hello") {
        // A reconnect to the same story only sends what we missed: pick up where we were.
        if (ev.resume && ev.run === run) return refreshCast(ev);
        if (run !== null) reset();
        run = ev.run;
      }
      handle(ev);
    };
    es.onerror = () => {
      if (!opened) {
        clearTimeout(giveUp);
        es.close();
        replay();
      } else {
        setMode(null, updating ? "Updating" : "Reconnecting");
        // The browser retries a dropped connection by itself, but not after an error reply,
        // which is what the site answers while the terminal restarts: try again from here.
        if (es.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
      }
    };
  }

  // "How each line was made": word pieces, blocks, transactions and sessions under each line,
  // and the technical notes. Off by default; remembered on this device.
  const details = $("[data-details]");
  const setDetails = (on) => {
    // Every line grows or shrinks at once: a reader following the newest line keeps following.
    keepScrolled(() => document.body.classList.toggle("show-details", on));
    try { localStorage.setItem("terminal-details", on ? "1" : "0"); } catch (_) {}
  };
  if (details) {
    let saved = false;
    try { saved = localStorage.getItem("terminal-details") === "1"; } catch (_) {}
    details.checked = saved;
    setDetails(saved);
    details.addEventListener("change", () => setDetails(details.checked));
  }

  connect();
})();
