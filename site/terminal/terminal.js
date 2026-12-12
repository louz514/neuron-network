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

  // ---- taking part: a wallet, a character, a question ---------------------------------------
  // Where the live terminal is open to it (its hello says so), a reader connects a Solana
  // wallet. Signing a message there costs nothing and moves no funds. With a wallet they have
  // a profile and one character of their own: a name they type and three picks from lists.
  // The wallet signs the profile, and the same signature sends the character into the story,
  // where it waits in line; then the narrator brings it in, it says a line, and one of the
  // friends welcomes it. The same wallet can ask the cast a short question, which the
  // character answers on its next turn. The bar under the story shows one of these at a time.
  const bar = $("[data-bar]");
  const B = bar
    ? {
        closed: $("[data-bar-closed]", bar), lede: $("[data-bar-lede]", bar), hint: $("[data-bar-hint]", bar), connect: $("[data-connect]", bar), wallets: $("[data-bar-wallets]", bar),
        guest: $("[data-guest]", bar), gLede: $("[data-guest-lede]", bar), name: $("[data-guest-name]", bar), trait: $("[data-guest-trait]", bar), type: $("[data-guest-type]", bar), love: $("[data-guest-love]", bar),
        gSend: $("[data-guest-send]", bar), gCancel: $("[data-guest-cancel]", bar), gHint: $("[data-guest-hint]", bar),
        mine: $("[data-mine]", bar), mineWho: $("[data-mine-who]", bar), mineSend: $("[data-mine-send]", bar),
        ask: $("[data-ask]", bar), to: $("[data-ask-to]", bar), text: $("[data-ask-text]", bar), aSend: $("[data-ask-send]", bar),
        note: $("[data-bar-note]", bar), foot: $("[data-bar-foot]", bar), meLink: $("[data-bar-me]", bar), change: $("[data-bar-change]", bar), sw: $("[data-bar-switch]", bar), leave: $("[data-bar-leave]", bar),
      }
    : null;
  const joinLink = $("[data-join-link]");
  const joinClosed = $("[data-join-closed]");
  // Wallets come from ../wallet.js. Without it (an old copy of this page, say) there are none
  // to pick from, and the story itself still shows.
  const { choices: walletChoices, resume: resumeWallet, current: currentWallet, forget: forgetWallet, base64 } = window.NeuronWallet || { choices: () => [], resume: async () => null, current: () => null, forget: () => {}, base64: () => "" };

  let guests = null; // { nameMin, nameMax, traits, types, loves, waiting } while the feed takes characters
  let asks = null; // { max, waiting } while the feed takes questions
  let me = null; // the connected wallet: { name, address, sign(bytes) }
  let profile = null; // my profile, as the terminal has it (null: this wallet has none yet)
  let mode = "character"; // what the reader chose to see once connected: "character" or "ask"
  let editing = false; // the character form is open on a character that already exists
  let saving = false; // a profile is with the wallet, or on its way to the terminal
  let againAt = 0; // when my character can go back into the story (ms)
  let mine = null; // the id of my question while it waits
  let sending = false;

  // What the line under the bar says: one text for each thing the bar can show. News the
  // reader is waiting on (`told`) is brighter.
  const notes = { connect: { parts: [], told: false }, character: { parts: [], told: false }, ask: { parts: [], told: false } };
  /** What the bar shows once a wallet is connected: the reader's choice where the terminal
   *  takes both characters and questions, and otherwise whichever it takes. */
  const modeNow = () => (guests && asks ? mode : guests ? "character" : "ask");
  const showing = () => (me ? modeNow() : "connect");
  function renderNote() {
    if (!B) return;
    const n = notes[showing()];
    B.note.classList.toggle("is-told", n.told);
    B.note.replaceChildren(...n.parts);
  }
  function sayIn(which, parts, told = false) {
    notes[which] = { parts: [].concat(parts).filter((x) => x !== ""), told };
    renderNote();
  }
  /** The line under a question. Plain text, or nodes. */
  const say = (parts, told = false) => sayIn("ask", parts, told);
  const link = (text, href) => {
    const a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    if (/^https?:/.test(href)) Object.assign(a, { target: "_blank", rel: "noopener" });
    return a;
  };
  const voiceName = (id) => (id === "narrator" ? "the narrator" : nameOf(cast.get(id), id));
  const waitText = (s) => (s < 60 ? `about ${s} seconds` : s < 90 ? "about a minute" : `about ${Math.round(s / 60)} minutes`);
  const againIn = () => Math.max(0, Math.ceil((againAt - Date.now()) / 1000));
  const character = () => (profile && profile.character) || null;
  const visitOf = () => (profile && profile.visit) || { state: "idle" };

  /** Where my character is, in words. An error from the last try stays until the next one. */
  let trouble = null;
  function guestNews() {
    const ch = character();
    if (!ch) return "";
    const v = visitOf();
    if (v.state === "now") return `${ch.name} is in the story now.`;
    if (v.state === "waiting") return !v.ahead ? `${ch.name} is next.` : `${v.ahead} ${v.ahead === 1 ? "character is" : "characters are"} ahead of ${ch.name}${v.wait ? `, ${waitText(v.wait)}` : ""}.`;
    const wait = againIn();
    const back = wait > 0 ? ` ${ch.name} can go back in ${wait < 90 ? "a minute" : `${Math.ceil(wait / 60)} minutes`}.` : "";
    if (!v.lines) return `${ch.name} hasn't been in the story yet.`;
    const was = v.was || ch.name;
    const own = v.lines.find((l) => l.who === was);
    return own ? `${was} was in the story and said, "${own.line}"${back}` : `${was} came into the story and had nothing to say this time.${back}`;
  }

  function renderBar() {
    if (!B) return;
    const open = Boolean(guests || asks);
    bar.hidden = !open;
    if (joinLink) joinLink.hidden = !guests;
    if (!open) return;
    const mode = modeNow();
    const ch = character();
    const form = Boolean(me) && mode === "character" && (!ch || editing);
    B.closed.hidden = Boolean(me);
    if (me) B.wallets.hidden = true;
    B.guest.hidden = !form;
    B.mine.hidden = !(me && mode === "character" && ch && !editing);
    B.ask.hidden = !(me && mode === "ask");
    B.foot.hidden = !me;
    if (!me) {
      B.lede.textContent = guests ? "Put your own character in the story." : "Ask Lily, Ben, Max or the narrator a question, and they answer on their next turn.";
      B.hint.textContent = guests ? "Connect a Solana wallet to make one. Connecting is free and moves no funds." : "Connect a Solana wallet to ask one. Connecting is free and moves no funds.";
      return renderNote();
    }
    // Who is connected, and what else this wallet can do here.
    B.meLink.textContent = (profile && profile.name) || short(me.address);
    if (guests) B.meLink.setAttribute("href", "../profile/");
    else B.meLink.removeAttribute("href");
    B.change.hidden = !(mode === "character" && ch && !editing && visitOf().state === "idle");
    B.sw.hidden = !(guests && asks);
    B.sw.textContent = mode === "character" ? "Ask the cast a question" : ch ? `Back to ${ch.name}` : "Back to your character";
    if (form) {
      if (!B.trait.options.length) {
        // Each list opens on a pick of its own, so the characters don't all start out the same.
        for (const [el, list] of [[B.trait, guests.traits], [B.type, guests.types], [B.love, guests.loves]]) {
          el.replaceChildren(...list.map((t) => new Option(t, t)));
          el.selectedIndex = Math.floor(Math.random() * list.length);
        }
      }
      B.name.maxLength = guests.nameMax;
      // A character that can't go in yet (it was just there) is saved for its next visit.
      const goes = !ch || (visitOf().state === "idle" && againIn() === 0);
      B.gLede.textContent = editing ? `Change ${ch.name}.` : "Put your own character in the story.";
      B.gSend.textContent = saving ? "Waiting for your wallet" : goes ? "Add to the story" : "Save";
      B.gSend.disabled = saving;
      B.gCancel.hidden = !editing;
      const size = `A name is ${guests.nameMin} to ${guests.nameMax} letters.`;
      B.gHint.textContent = !editing
        ? `${size} Your wallet signs it, then the narrator brings your character in, it says a line, and one of the friends welcomes it.`
        : goes
          ? `${size} Your wallet signs the change, and your character goes into the story.`
          : `${size} Your wallet signs the change, which is free.`;
    }
    if (!B.mine.hidden) {
      const name = document.createElement("b");
      name.textContent = ch.name;
      B.mineWho.replaceChildren(name, ` is ${ch.about}.`);
      const v = visitOf();
      B.mineSend.textContent = saving ? "Waiting for your wallet" : v.state === "waiting" ? `${ch.name} is in line` : v.state === "now" ? `${ch.name} is in the story` : profile.visits ? `Send ${ch.name} back in` : `Send ${ch.name} into the story`;
      B.mineSend.disabled = saving || v.state !== "idle" || againIn() > 0;
    }
    // While a character is being changed, only what went wrong shows under the form.
    if (mode === "character" && !saving) sayIn("character", trouble || (form && editing ? "" : guestNews()), Boolean(trouble) || visitOf().state !== "waiting");
    else renderNote();
  }

  /** Puts the reader where the next thing to do is. */
  function focusBar() {
    if (!B || bar.hidden) return;
    if (!me) return B.connect.focus();
    if (!B.guest.hidden) B.name.focus();
    else if (!B.ask.hidden) B.text.focus();
    else if (!B.mineSend.disabled) B.mineSend.focus();
  }

  /** Asks the terminal for my profile: who I am there, my character and where it is. */
  let loading = false;
  async function loadProfile() {
    if (!me || !guests || loading) return;
    loading = true;
    const wallet = me.address;
    try {
      const r = await fetch(`${FEED}/profile?wallet=${encodeURIComponent(wallet)}`, { cache: "no-store" });
      // A wallet with no profile yet is `{ none: true }` (a 404 from a terminal before that).
      const body = r.ok ? await r.json() : null;
      if (me && me.address === wallet && (body || r.status === 404)) {
        profile = body && !body.none ? body : null;
        againAt = Date.now() + ((profile && profile.visit && profile.visit.again) || 0) * 1000;
      }
    } catch (_) {}
    loading = false;
    renderBar();
  }
  /** A turn of a visit began or ended: mine may have moved. */
  function checkGuest() {
    if (character()) loadProfile();
  }
  function setGuests(g) {
    const opened = g && !guests;
    guests = g;
    if (!g) profile = null;
    renderBar();
    if (g && me) loadProfile();
    // From "Put your character in the story" on the homepage: straight to the first step,
    // or a word about why there isn't one (the story has them switched off, or isn't live).
    if (opened && location.hash === "#character") focusBar();
    if (joinClosed) joinClosed.hidden = Boolean(g) || location.hash !== "#character";
  }
  /** A turn of a reader's character's visit begins. The turn that brings it in gets a line
   *  above it saying whose it is and who it is, since the story doesn't. */
  function guestTurn(ev) {
    if (ev.guest.step === "arrives") {
      const p = document.createElement("p");
      p.className = "l l--ask";
      p.innerHTML = `<span class="l__who"></span><span class="l__body"></span>`;
      const whose = me && ev.guest.wallet === me.address ? "You" : ev.guest.by || (ev.guest.wallet ? short(ev.guest.wallet) : "A reader");
      if (ev.guest.wallet) $(".l__who", p).append(link(whose, `../profile/?wallet=${encodeURIComponent(ev.guest.wallet)}`));
      else $(".l__who", p).textContent = whose;
      $(".l__body", p).textContent = `${whose === "You" ? "send" : "sends"} in ${ev.guest.name}, ${ev.guest.about}`;
      if (fresh()) p.classList.add("is-new");
      keepScrolled(() => log.append(p));
    }
    checkGuest();
  }

  async function postProfile(body) {
    const r = await fetch(`${FEED}/profile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      return await r.json();
    } catch (_) {
      return { error: "down", message: "The story isn't taking characters right now. Try again in a minute." };
    }
  }
  /** Saves my profile with this character; `visit` also sends the character into the story.
   *  The terminal hands back the exact message, the wallet signs it, and the terminal checks it. */
  async function saveProfile(sheet, visit) {
    if (!me || !guests || saving) return;
    saving = true;
    trouble = null;
    sayIn("character", "");
    renderBar();
    try {
      const first = await postProfile({ wallet: me.address, name: (profile && profile.name) || "", character: sheet, visit });
      if (!first.sign) {
        trouble = first.message || "The story isn't taking characters right now. Try again in a minute.";
        return;
      }
      sayIn("character", "Approve the message in your wallet. It's free and moves no funds.", true);
      let signature;
      try {
        signature = await me.sign(new TextEncoder().encode(first.sign));
      } catch (_) {
        trouble = "Nothing was saved, because the wallet didn't sign it.";
        return;
      }
      const second = await postProfile({ message: first.sign, signature: base64(signature) });
      if (!second.ok) {
        trouble = second.message || "The story isn't taking characters right now. Try again in a minute.";
        return;
      }
      profile = second.profile;
      againAt = Date.now() + ((profile.visit && profile.visit.again) || 0) * 1000;
      editing = false;
      B.name.value = "";
    } catch (_) {
      trouble = "That didn't go through. Check your connection and try again.";
    } finally {
      saving = false;
      renderBar();
    }
  }

  // ---- a question for the cast ---------------------------------------------------------------
  /** What the line says when nothing is going on: what signing means. */
  function idle() {
    say(me ? "Signing is free and moves no funds. Your question and wallet address are public." : "");
  }
  function renderAsk() {
    if (!B) return;
    renderBar();
    if (!asks) return;
    B.text.maxLength = asks.max;
    const voices = [...cast.values()];
    if (B.to.options.length !== voices.length) {
      B.to.replaceChildren(...voices.map((c) => new Option(c.id === "narrator" ? "The narrator" : nameOf(c, c.id), c.id)));
    }
    B.text.placeholder = B.to.value === "narrator" ? "Tell the narrator what happens next" : `Ask ${voiceName(B.to.value)} a question`;
    B.aSend.disabled = sending || Boolean(mine);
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

  // ---- the wallet ----------------------------------------------------------------------------
  async function connectWallet(choice) {
    try {
      me = await choice.open();
    } catch (_) {
      me = null;
      renderAsk();
      return sayIn("connect", "The wallet didn't connect. Nothing was shared.", true);
    }
    sayIn("connect", "");
    trouble = null;
    renderAsk();
    await loadProfile();
    focusBar();
  }
  if (B) {
    B.connect.addEventListener("click", () => {
      const choices = walletChoices();
      if (choices.length === 1) return connectWallet(choices[0]);
      if (!choices.length) {
        const here = encodeURIComponent(location.href);
        const phone = window.matchMedia("(pointer: coarse)").matches;
        return sayIn(
          "connect",
          phone
            ? ["This browser has no Solana wallet. ", link("Open this page in Phantom", `https://phantom.app/ul/browse/${here}?ref=${encodeURIComponent(location.origin)}`), ", a free one, to take part."]
            : ["This browser has no Solana wallet. ", link("Phantom", "https://phantom.app/download"), " is a free one. Install it, then reload this page."],
          true
        );
      }
      // More than one wallet: the reader picks.
      B.wallets.replaceChildren(
        ...choices.map((c) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "btn btn--secondary btn--small bar__wallet";
          if (c.icon) b.append(Object.assign(document.createElement("img"), { src: c.icon, alt: "" }));
          b.append(c.name);
          b.addEventListener("click", () => connectWallet(c));
          return b;
        })
      );
      B.wallets.hidden = false;
      sayIn("connect", "Pick the wallet to use.");
    });
    B.leave.addEventListener("click", () => {
      me = null;
      profile = null;
      mine = null;
      editing = false;
      trouble = null;
      forgetWallet();
      renderAsk();
      B.connect.focus();
    });
    B.sw.addEventListener("click", () => {
      mode = modeNow() === "character" ? "ask" : "character";
      renderAsk();
      focusBar();
    });

    // My character: make it, change it, send it in.
    B.guest.addEventListener("submit", (e) => {
      e.preventDefault();
      if (saving || !me) return;
      const name = B.name.value.trim();
      if (!name) {
        B.name.focus();
        trouble = "Give your character a name first.";
        return renderBar();
      }
      const ch = character();
      saveProfile({ name, trait: B.trait.value, type: B.type.value, love: B.love.value }, !ch || (visitOf().state === "idle" && againIn() === 0));
    });
    B.change.addEventListener("click", () => {
      const ch = character();
      if (!ch) return;
      editing = true;
      trouble = null;
      renderBar();
      B.name.value = ch.name;
      B.trait.value = ch.trait;
      B.type.value = ch.type;
      B.love.value = ch.love;
      B.name.focus();
    });
    B.gCancel.addEventListener("click", () => {
      editing = false;
      trouble = null;
      B.name.value = "";
      renderBar();
    });
    B.mineSend.addEventListener("click", () => {
      const ch = character();
      if (ch) saveProfile({ name: ch.name, trait: ch.trait, type: ch.type, love: ch.love }, true);
    });
    if (joinLink) joinLink.addEventListener("click", () => setTimeout(focusBar));
    // The wait gets shorter as the line moves, and a character that was just in the story can
    // go back in after a while.
    setInterval(() => {
      if (document.hidden || !me || !character()) return;
      if (visitOf().state !== "idle") loadProfile();
      else if (againAt && !saving) renderBar();
    }, 10_000);

    // A question.
    B.to.addEventListener("change", renderAsk);
    B.ask.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!me || !asks || sending || mine) return;
      const text = B.text.value.trim();
      if (!text) {
        say("Write your question first.", true);
        return B.text.focus();
      }
      sending = true;
      renderAsk();
      try {
        // The terminal checks the question and hands back the exact message to sign.
        const first = await postAsk({ wallet: me.address, to: B.to.value, text });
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
        B.text.value = "";
        const who = cap(voiceName(second.to));
        say(second.ahead > 0 ? `Your question is in line, with ${second.ahead} ahead of it. ${who} answers on a turn of their own.` : `Your question is in line. ${who} answers on their next turn.`, true);
      } catch (_) {
        say("The question didn't go through. Check your connection and send it again.", true);
      } finally {
        sending = false;
        B.aSend.disabled = Boolean(mine);
      }
    });

    // A wallet connected on an earlier visit, or on another page, connects again by itself.
    resumeWallet().then((w) => {
      if (!w || me) return;
      me = w;
      renderAsk();
      loadProfile();
    });
    // The header's Connect button connects the same wallet: the bar follows it.
    window.addEventListener("neuron:wallet", () => {
      const w = currentWallet();
      if (!w || (me && me.address === w.address)) return;
      me = w;
      profile = null;
      mine = null;
      editing = false;
      trouble = null;
      sayIn("connect", "");
      renderAsk();
      loadProfile();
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
