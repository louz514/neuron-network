// Neuron Terminal: renders the story feed from llm/terminal.cjs.
// Live: on neuronnetwork.dev, the always-on driver on our server (proxied at /feed); on
// your own computer, `npm run terminal` (127.0.0.1:4174). If neither answers, a recorded
// real session (recorded.json) is replayed with its original pacing.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
  const FEED = LOCAL ? "http://127.0.0.1:4174/feed" : "/feed";
  const LIVE_LABEL = LOCAL ? "live · on your computer" : "live · Neuron Network";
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
  const pad = (n) => String(n).padStart(4, "0");
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const keepScrolled = (fn) => {
    const stick = nearBottom();
    fn();
    if (stick) log.scrollTop = log.scrollHeight;
  };

  function sys(text, cls = "l--sys") {
    keepScrolled(() => {
      const p = document.createElement("p");
      p.className = `l ${cls}`;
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
      $(".who__name", d).textContent = c.id === "narrator" ? "story" : c.handle;
      $(".who__state", d).textContent = c.speaking ? "writing…" : `${c.lines} line${c.lines === 1 ? "" : "s"}`;
      $(".who__persona", d).textContent = c.persona || "Continues the story between lines.";
      for (const t of c.traits || []) {
        const s = document.createElement("span");
        s.textContent = t;
        $(".who__traits", d).append(s);
      }
      $(".who__meta", d).textContent = `session ${short(c.session)} · ${c.tokens} tokens computed`;
      castEl.append(d);
    }
  }

  function updateFoot() {
    footStats.textContent = `${totals.lines} lines · ${totals.tokens.toLocaleString("en-US")} tokens computed on chain · ${totals.slots.size} blocks`;
  }

  // Same cuts the driver applies, so a line in progress reads cleanly.
  function cutDisplay(raw, kind) {
    const t = raw.replace(/^\s+/, "");
    if (kind === "speech") return t.split('"')[0].split("\n")[0];
    const m = t.match(/^[^\n]*?[.!?](?=\s|"|$)/);
    return m ? m[0] : t.split("\n")[0];
  }

  function handle(ev) {
    switch (ev.type) {
      case "hello": {
        cast.clear();
        for (const c of ev.cast) cast.set(c.id, { ...c, speaking: false });
        renderCast();
        renderIntro();
        showModel(ev.model, ev.chain);
        sys(`model ${ev.model.name ? `${ev.model.name} ` : ""}${ev.model.sha256.slice(0, 16)}… locked on chain (${ev.model.bytes.toLocaleString("en-US")} bytes${ev.model.parts?.length ? ` in ${ev.model.parts.length + 1} accounts` : ""})`);
        sys(`${ev.cast.length - 1} characters online, each a session account; every word is computed by a Solana program`);
        break;
      }
      case "turn": {
        const c = cast.get(ev.who);
        const p = document.createElement("p");
        const story = ev.kind === "narration";
        p.className = `l${story ? " l--story" : ""}`;
        p.innerHTML = `<span class="l__n"></span><span class="l__who"></span><span class="l__body thinking"></span>`;
        $(".l__n", p).textContent = `[${pad(ev.n)}]`;
        const who = $(".l__who", p);
        who.textContent = story ? "story ·" : `${c ? c.handle : ev.who} ›`;
        who.className = `l__who c-${c ? c.color : "dim"}`;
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
        // The model's text for this turn cut to nothing; it's being written again.
        const t = turns.get(ev.n);
        if (!t) break;
        t.raw = "";
        $(".l__body", t.el).textContent = "(rewriting)";
        break;
      }
      case "pass": {
        // The model wrote nothing for this turn, three times; nothing stands in for it.
        const t = turns.get(ev.n);
        if (t) {
          const body = $(".l__body", t.el);
          body.classList.remove("thinking");
          body.textContent = "(nothing to add this turn)";
          t.el.classList.add("l--sys");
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
          meta.append(`↳ ${ev.tokens} tokens computed · `, link(blocksText, `block/${ev.slots[0]}`), ` · ${ev.stepTxs} step txs · `, link(sessionText, `address/${ev.session}`));
        } else {
          meta.textContent = `↳ ${ev.tokens} tokens computed · ${blocksText} · ${ev.stepTxs} step txs · ${sessionText}`;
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
          if (after && after !== before) notes.push(`${cur.handle} now talks about ${after}`);
          Object.assign(cur, { persona: c.persona, traits: c.traits });
        }
        renderCast();
        if (notes.length) sys(`personas grow: ${notes.join("; ")}`);
        break;
      }
      case "chapter":
        // The opening ("One snowy morning,") goes into the prompt; the model writes the rest.
        sys(ev.opening ? `chapter ${ev.chapter} · ${ev.opening.replace(/,$/, "")}` : `chapter ${ev.chapter}`, "l--chapter");
        break;
      case "chain": {
        // The driver starts a fresh rollup chain now and then; the story carries on.
        refreshCast(ev);
        sys(`Neuron Network started fresh (#${ev.chain}). The model was uploaded and locked again (${ev.model.sha256.slice(0, 16)}…), and the story carries on`);
        break;
      }
      case "skip": {
        const t = turns.get(ev.n);
        if (t) {
          const body = $(".l__body", t.el);
          body.classList.remove("thinking");
          body.textContent = "(this turn didn't finish; retrying it on a fresh chain)";
          t.el.classList.add("l--sys");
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

  function showModel(model, chain) {
    footModel.textContent = `model ${model.name ? `${model.name} ` : ""}${model.sha256.slice(0, 12)}… · ${model.bytes.toLocaleString("en-US")} bytes · program ${short(model.program)}${chain ? ` · chain #${chain}` : ""}`;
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
    turns.clear();
    totals = { lines: 0, tokens: 0, slots: new Set() };
  }

  async function replay() {
    let data;
    try {
      data = await (await fetch("recorded.json", { cache: "no-cache" })).json();
    } catch (_) {
      setMode(null, "offline");
      sys(LOCAL ? "no live feed and no recording found (run npm run terminal)" : "the live feed is unavailable right now, and the recording didn't load");
      return;
    }
    const day = new Date(data.recorded).toISOString().slice(0, 10);
    setMode("replay", `replay · ${day}`);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (;;) {
      reset();
      sys(
        LOCAL
          ? `no live feed on this computer (start npm run terminal); replaying a session recorded on ${day}`
          : `the live feed is unavailable right now, so this is a session recorded on ${day}`
      );
      let prev = null;
      for (const ev of data.events) {
        if (prev !== null && !reduce) {
          // Original pacing, with long idle gaps (startup, model upload) shortened.
          await new Promise((r) => setTimeout(r, Math.min(ev.t - prev, 2500)));
        }
        prev = ev.t;
        handle(ev);
      }
      if (reduce) return;
      sys("end of recording · replaying in 10 s");
      await new Promise((r) => setTimeout(r, 10000));
    }
  }

  function connect() {
    if (typeof EventSource === "undefined") return replay();
    let opened = false;
    let run = null;
    const es = new EventSource(FEED);
    const giveUp = setTimeout(() => {
      if (!opened) {
        es.close();
        replay();
      }
    }, LOCAL ? 1500 : 8000);
    es.onmessage = (m) => {
      const ev = JSON.parse(m.data);
      if (!opened) {
        opened = true;
        clearTimeout(giveUp);
        reset();
      }
      setMode("live", LIVE_LABEL);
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
        setMode(null, "reconnecting");
      }
    };
  }

  sys("neuron terminal");
  connect();
})();
