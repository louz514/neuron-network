// The live story: renders the story feed from llm/terminal.cjs.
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
    footStats.textContent = `${fmt(totals.lines)} lines · ${fmt(totals.tokens)} word pieces chosen on chain · ${fmt(totals.slots.size)} blocks`;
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
        setAsks(ev.asks || null);
        setPicks(Boolean(ev.picks));
        setGuests(ev.guests || null);
        sys(`Model ${ev.model.name ? `${ev.model.name} ` : ""}${ev.model.sha256.slice(0, 16)}… locked on chain (${fmt(ev.model.bytes)} bytes${ev.model.parts?.length ? ` in ${ev.model.parts.length + 1} accounts` : ""})`, "note note--tech");
        sys(ev.model.shared ? `${ev.cast.length - 1} characters online, sharing one story session; every word is chosen on chain` : `${ev.cast.length - 1} characters online, each a session account; every word is chosen on chain`, "note note--tech");
        break;
      }
      case "ask":
        // A reader's question joined the line.
        if (asks) asks.waiting = ev.waiting;
        break;
      case "guest":
        // A reader's character joined the line.
        if (guests) guests.waiting = ev.waiting;
        break;
      case "turn": {
        const c = cast.get(ev.who);
        if (ev.ask) readerLine(ev, c);
        if (ev.guest) guestTurn(ev);
        const p = document.createElement("p");
        const story = ev.kind === "narration";
        p.className = `l${story ? " l--story c-dim" : ` c-${c ? c.color : ev.who === "guest" ? "guest" : "dim"}`}`;
        p.innerHTML = `<span class="l__who"></span><span class="l__body thinking"></span>`;
        // A reader's character isn't one of the cast: its line carries its name.
        $(".l__who", p).textContent = story ? "Narrator" : ev.name || nameOf(c, ev.who);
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
        if (ev.ask) askDone(ev, false);
        if (ev.guest) checkGuest();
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
        if (ev.guest) checkGuest();
        totals.lines += 1;
        totals.tokens += ev.tokens;
        for (let s = ev.slots[0]; s <= ev.slots[1]; s++) totals.slots.add(s);
        updateFoot();
        if (ev.ask) askDone(ev, true);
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
    setAsks(null);
    setPicks(false);
    setGuests(null);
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

  // ---- a character of the reader's own ---------------------------------------------------------
  // Where the live terminal takes them (its hello says so, with the lists a character is made
  // from), a reader types a name and picks what the character is like, what it is and one
  // thing it loves. No wallet. The character waits in line; then the narrator brings it into
  // the story, it says a line, and one of the friends answers.
  const guestEl = $("[data-guest]");
  const storyEl = $(".story");
  const gui = guestEl
    ? {
        make: $("[data-guest-make]", guestEl), name: $("[data-guest-name]", guestEl), trait: $("[data-guest-trait]", guestEl), type: $("[data-guest-type]", guestEl), love: $("[data-guest-love]", guestEl),
        send: $("[data-guest-send]", guestEl), mine: $("[data-guest-mine]", guestEl), who: $("[data-guest-who]", guestEl), more: $("[data-guest-more]", guestEl), note: $("[data-guest-note]", guestEl),
      }
    : null;
  let guests = null; // { nameMax, traits, types, loves, waiting } while the feed takes characters
  let adding = false;
  // My character, from when it joins the line until I add another: { id, name, about, state,
  // ahead, wait, lines }. Kept in this browser, so a reload still knows it.
  const GUEST_KEY = "neuron.guest";
  let myGuest = null;
  try {
    myGuest = JSON.parse(localStorage.getItem(GUEST_KEY) || "null");
  } catch (_) {}
  const keepGuest = () => {
    try {
      if (myGuest) localStorage.setItem(GUEST_KEY, JSON.stringify(myGuest));
      else localStorage.removeItem(GUEST_KEY);
    } catch (_) {}
  };
  function guestSay(text, told = false) {
    gui.note.classList.toggle("is-told", told);
    gui.note.textContent = text;
  }
  const waitText = (s) => (s < 60 ? `about ${s} seconds` : s < 90 ? "about a minute" : `about ${Math.round(s / 60)} minutes`);
  /** Where my character is, in words. */
  function guestNews(g) {
    if (g.state === "now") return `${g.name} is in the story now.`;
    if (g.state === "done") {
      const own = (g.lines || []).find((l) => l.who === g.name);
      return own ? `${g.name} was in the story and said, "${own.line}"` : `${g.name} came into the story and had nothing to say this time.`;
    }
    if (!g.ahead) return `${g.name} is next.`;
    return `${g.ahead} ${g.ahead === 1 ? "character is" : "characters are"} ahead of ${g.name}${g.wait ? `, ${waitText(g.wait)}` : ""}.`;
  }
  function renderGuest() {
    if (!gui) return;
    guestEl.hidden = !guests;
    if (storyEl) storyEl.classList.toggle("has-guest", Boolean(guests));
    if (!guests) return;
    if (!gui.trait.options.length) {
      // Each list opens on a pick of its own, so the characters don't all start out the same.
      for (const [el, list] of [[gui.trait, guests.traits], [gui.type, guests.types], [gui.love, guests.loves]]) {
        el.replaceChildren(...list.map((t) => new Option(t, t)));
        el.selectedIndex = Math.floor(Math.random() * list.length);
      }
    }
    gui.name.maxLength = guests.nameMax;
    gui.make.hidden = Boolean(myGuest);
    gui.mine.hidden = !myGuest;
    gui.send.disabled = adding;
    if (!myGuest) return;
    const name = document.createElement("b");
    name.textContent = myGuest.name;
    gui.who.replaceChildren(name, ` is ${myGuest.about}.`);
    gui.more.hidden = myGuest.state !== "done";
    guestSay(guestNews(myGuest), myGuest.state !== "waiting");
  }
  function setGuests(g) {
    const opened = g && !guests;
    guests = g;
    renderGuest();
    if (g) checkGuest();
    // From the homepage's "Put your character in the story": straight to the name.
    if (opened && gui && location.hash === "#character" && !myGuest) gui.name.focus();
  }
  /** A turn of a reader's character's visit begins. The turn that brings it in gets a line
   *  above it saying who it is, since the story doesn't. */
  function guestTurn(ev) {
    if (ev.guest.step === "arrives") {
      const p = document.createElement("p");
      p.className = "l l--ask";
      p.innerHTML = `<span class="l__who"></span><span class="l__body"></span>`;
      $(".l__who", p).textContent = "A reader";
      $(".l__body", p).textContent = `adds ${ev.guest.name}, ${ev.guest.about}`;
      if (fresh()) p.classList.add("is-new");
      keepScrolled(() => log.append(p));
    }
    checkGuest();
  }
  /** Asks the terminal where my character is. Two characters can share a name, so the feed
   *  alone can't say which one is mine. */
  let checkingGuest = false;
  async function checkGuest() {
    if (!gui || !guests || !myGuest || myGuest.state === "done" || checkingGuest) return;
    checkingGuest = true;
    try {
      const r = await fetch(`${FEED}/guest?id=${encodeURIComponent(myGuest.id)}`, { cache: "no-store" });
      if (r.status === 404) {
        const { name } = myGuest;
        myGuest = null;
        keepGuest();
        renderGuest();
        guestSay(`${name} is no longer in line. You can add a character again.`, true);
      } else if (r.ok) {
        const s = await r.json();
        if (myGuest) Object.assign(myGuest, { state: s.state, ahead: s.ahead, wait: s.wait, lines: s.lines });
        keepGuest();
        renderGuest();
      }
    } catch (_) {}
    checkingGuest = false;
  }
  async function addGuest() {
    const name = gui.name.value.trim();
    if (!name) {
      gui.name.focus();
      return guestSay("Give your character a name first.", true);
    }
    adding = true;
    renderGuest();
    let r;
    try {
      r = await (await fetch(`${FEED}/guest`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, trait: gui.trait.value, type: gui.type.value, love: gui.love.value }) })).json();
    } catch (_) {
      r = { error: "down", message: "The story isn't taking characters right now. Try again in a minute." };
    }
    adding = false;
    if (!r.ok) {
      renderGuest();
      return guestSay(r.message || "That didn't work. Try again in a minute.", true);
    }
    myGuest = { id: r.id, name: r.name, about: r.about, state: "waiting", ahead: r.ahead, wait: r.wait };
    keepGuest();
    gui.name.value = "";
    renderGuest();
  }
  if (gui) {
    guestEl.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!adding && !myGuest) addGuest();
    });
    gui.more.addEventListener("click", () => {
      myGuest = null;
      keepGuest();
      guestSay("");
      renderGuest();
      gui.name.focus();
    });
    // The wait gets shorter as the line moves.
    setInterval(() => {
      if (!document.hidden) checkGuest();
    }, 10_000);
  }

  // ---- a question for the cast ---------------------------------------------------------------
  // Where the live terminal takes questions (its hello says so), a reader connects a Solana
  // wallet, picks who to ask and writes a short question. The wallet signs it as a message,
  // which costs nothing and moves no funds; the terminal checks the signature, and the
  // character answers on its next turn.
  const askEl = $("[data-ask]");
  const ui = askEl
    ? { closed: $("[data-ask-closed]", askEl), wallets: $("[data-ask-wallets]", askEl), open: $("[data-ask-open]", askEl), to: $("[data-ask-to]", askEl), text: $("[data-ask-text]", askEl), send: $("[data-ask-send]", askEl), note: $("[data-ask-note]", askEl), connect: $("[data-ask-connect]", askEl) }
    : null;
  let asks = null; // { max, waiting } while the feed takes questions
  let me = null; // the connected wallet: { name, address, sign(bytes) }
  let mine = null; // the id of my question while it waits
  let sending = false;
  // Wallets come from ../wallet.js. Without it (an old copy of this page, say) there are none
  // to pick from, and the story itself still shows.
  const { choices: walletChoices, base64 } = window.NeuronWallet || { choices: () => [], base64: () => "" };

  /** The line under the form. Plain text, or nodes; `told` for news the reader is waiting on. */
  function say(parts, told = false) {
    if (!ui) return;
    ui.note.classList.toggle("is-told", told);
    ui.note.replaceChildren(...[].concat(parts));
  }
  const link = (text, href) => {
    const a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    if (/^https?:/.test(href)) Object.assign(a, { target: "_blank", rel: "noopener" });
    return a;
  };
  const voiceName = (id) => (id === "narrator" ? "the narrator" : nameOf(cast.get(id), id));
  /** What the line says when nothing is going on: who's asking, and what signing means. */
  function idle() {
    if (!me) return say("");
    const leave = document.createElement("button");
    leave.type = "button";
    leave.className = "ask__link";
    leave.textContent = "Disconnect";
    leave.addEventListener("click", () => {
      me = null;
      renderAsk();
    });
    say([`Asking as ${short(me.address)}. `, leave, ". Signing is free and moves no funds. Your question and wallet address are public."]);
  }

  function renderAsk() {
    if (!ui) return;
    askEl.hidden = !asks;
    if (!asks) return;
    ui.closed.hidden = Boolean(me);
    ui.open.hidden = !me;
    ui.wallets.hidden = true;
    ui.text.maxLength = asks.max;
    const voices = [...cast.values()];
    if (ui.to.options.length !== voices.length) {
      ui.to.replaceChildren(...voices.map((c) => new Option(c.id === "narrator" ? "The narrator" : nameOf(c, c.id), c.id)));
    }
    ui.text.placeholder = ui.to.value === "narrator" ? "Tell the narrator what happens next" : `Ask ${voiceName(ui.to.value)} a question`;
    ui.send.disabled = sending || Boolean(mine);
    if (!sending && !mine) idle();
  }
  function setAsks(a) {
    asks = a;
    if (!a) mine = null;
    renderAsk();
  }
  // Where the live terminal takes readers' picks (its hello says so), the sentence above the
  // story links to the page for them (../picks/).
  const picksLink = $("[data-picks-link]");
  function setPicks(on) {
    if (picksLink) picksLink.hidden = !on;
  }

  /** A reader's question in the story, right above the line that answers it. */
  function readerLine(ev, c) {
    const p = document.createElement("p");
    p.className = "l l--ask";
    p.innerHTML = `<span class="l__who"></span><span class="l__body"></span>`;
    $(".l__who", p).textContent = me && ev.ask.by === me.address ? "You" : short(ev.ask.by);
    $(".l__body", p).textContent = ev.kind === "narration" ? `tells the narrator, "${ev.ask.text}"` : `asks ${nameOf(c, ev.who)}, "${ev.ask.text}"`;
    if (fresh()) p.classList.add("is-new");
    keepScrolled(() => log.append(p));
    if (mine && ev.ask.id === mine) say(`${cap(voiceName(ev.who))} is answering your question now.`, true);
  }
  /** The turn that took a reader's question ended: with a line, or with nothing. */
  function askDone(ev, answered) {
    if (asks && (answered || !ev.ask.again)) asks.waiting = Math.max(0, asks.waiting - 1);
    if (!mine || ev.ask.id !== mine) return;
    const who = cap(voiceName(ev.who));
    if (answered) {
      mine = null;
      renderAsk();
      say([`${who} answered your question. `, link("See the transaction that asked it", `../explorer/?network=live#/tx/${ev.promptTx}`), "."], true);
    } else if (ev.ask.again) {
      say(`${who} had nothing to say that time, so your question gets one more turn.`, true);
    } else {
      mine = null;
      renderAsk();
      say(`${who} had no answer for that one. You can ask again in a few minutes.`, true);
    }
  }

  async function postAsk(body) {
    const r = await fetch(`${FEED}/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      return await r.json();
    } catch (_) {
      return { error: "down", message: "The story isn't taking questions right now. Try again in a minute." };
    }
  }
  async function connectWallet(choice) {
    try {
      me = await choice.open();
    } catch (_) {
      me = null;
      renderAsk();
      return say("The wallet didn't connect. Nothing was shared.", true);
    }
    renderAsk();
    ui.text.focus();
  }
  if (ui) {
    ui.connect.addEventListener("click", () => {
      const choices = walletChoices();
      if (choices.length === 1) return connectWallet(choices[0]);
      if (!choices.length) {
        const here = encodeURIComponent(location.href);
        const phone = window.matchMedia("(pointer: coarse)").matches;
        return say(
          phone
            ? ["This browser has no Solana wallet. ", link("Open this page in Phantom", `https://phantom.app/ul/browse/${here}?ref=${encodeURIComponent(location.origin)}`), ", a free one, to ask a question."]
            : ["This browser has no Solana wallet. ", link("Phantom", "https://phantom.app/download"), " is a free one. Install it, then reload this page."],
          true
        );
      }
      // More than one wallet: the reader picks.
      ui.wallets.replaceChildren(
        ...choices.map((c) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "btn btn--secondary btn--small ask__wallet";
          if (c.icon) b.append(Object.assign(document.createElement("img"), { src: c.icon, alt: "" }));
          b.append(c.name);
          b.addEventListener("click", () => connectWallet(c));
          return b;
        })
      );
      ui.wallets.hidden = false;
      say("Pick the wallet to ask with.");
    });
    ui.to.addEventListener("change", renderAsk);
    askEl.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!me || !asks || sending || mine) return;
      const text = ui.text.value.trim();
      if (!text) {
        say("Write your question first.", true);
        return ui.text.focus();
      }
      sending = true;
      renderAsk();
      try {
        // The terminal checks the question and hands back the exact message to sign.
        const first = await postAsk({ wallet: me.address, to: ui.to.value, text });
        if (!first.sign) return say(first.message || "The story isn't taking questions right now.", true);
        say("Approve the message in your wallet. It's free and moves no funds.", true);
        let signature;
        try {
          signature = await me.sign(new TextEncoder().encode(first.sign));
        } catch (_) {
          return say("Nothing was sent, because the wallet didn't sign the question.", true);
        }
        const second = await postAsk({ message: first.sign, signature: base64(signature) });
        if (!second.ok) return say(second.message || "The story isn't taking questions right now.", true);
        mine = second.id;
        // If its answer never shows up here (the terminal restarted, say), the form opens again.
        setTimeout(() => {
          if (mine !== second.id) return;
          mine = null;
          renderAsk();
        }, 6 * 60_000);
        ui.text.value = "";
        const who = cap(voiceName(second.to));
        say(second.ahead > 0 ? `Your question is in line, with ${second.ahead} ahead of it. ${who} answers on a turn of their own.` : `Your question is in line. ${who} answers on their next turn.`, true);
      } catch (_) {
        say("The question didn't go through. Check your connection and send it again.", true);
      } finally {
        sending = false;
        ui.send.disabled = Boolean(mine);
      }
    });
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
