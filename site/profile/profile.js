// A reader's profile: their name, their character in the live story and what they have done
// there. The terminal keeps the profiles (llm/profiles.cjs) and serves one per wallet at
// /feed/profile?wallet=<address>. Without a wallet in the link this is the reader's own: they
// connect, and can give the profile a name, which the wallet signs. With ?wallet=<address> it
// is that wallet's, for anyone to read. The character itself is made, changed and sent into
// the story on the story page (../terminal/#character).
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
  const FEED = LOCAL ? "http://127.0.0.1:4174/feed" : "/feed";
  // Wallets come from ../wallet.js. Without it there are none to pick from.
  const W = window.NeuronWallet || { choices: () => [], resume: async () => null, current: () => null, forget: () => {}, short: (a) => a || "", base64: () => "" };
  const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const asked = new URLSearchParams(location.search).get("wallet");
  const theirs = asked && ADDRESS.test(asked.trim()) ? asked.trim() : null;

  const panels = Object.fromEntries([...document.querySelectorAll("[data-panel]")].map((el) => [el.dataset.panel, el]));
  const el = {
    title: $("[data-title]"), lead: $("[data-lead]"),
    connect: $("[data-connect]"), wallets: $("[data-wallets]"), note: $("[data-note]"),
    wait: $("[data-wait]"), waitRow: $("[data-wait-row]"), waitMe: $("[data-wait-me]"), waitWallet: $("[data-wait-wallet]"), waitLeave: $("[data-wait-leave]"),
    name: $("[data-name]"), wallet: $("[data-wallet]"), copy: $("[data-copy]"), since: $("[data-since]"), leave: $("[data-leave]"),
    namer: $("[data-namer]"), display: $("[data-display]"), saveName: $("[data-save-name]"), namerNote: $("[data-namer-note]"),
    char: $("[data-char]"), charNote: $("[data-char-note]"), charRow: $("[data-char-row]"), charGo: $("[data-char-go]"), saidBox: $("[data-said-box]"), said: $("[data-said]"),
    questions: $("[data-questions]"), join: $("[data-next-join]"), fine: $("[data-fine]"), logLink: $("[data-log-link]"),
  };
  if (el.logLink) el.logLink.href = `${FEED}/profiles`;

  let me = null; // the connected wallet: { name, address, sign(bytes) }
  let profile = null; // the profile on the page, as the terminal has it
  let saving = false; // a name is with the wallet, or on its way to the terminal
  let nameShown = null; // the profile's name as last put into the name box
  /** The wallet whose profile this page shows, and whether it is the reader's own. */
  const shown = () => theirs || (me && me.address) || null;
  const own = () => Boolean(me && me.address === shown());

  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
  const count = (n, one, many) => `${one && n === 1 ? one : many}`;
  const fmt = (n) => Number(n || 0).toLocaleString("en-US");
  const day = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  };
  /** A day and the time, for a visit: several can fall on one day. */
  const moment = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : `${day(iso)}, ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  };
  const link = (text, href) => {
    const a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    if (/^https?:/.test(href)) Object.assign(a, { target: "_blank", rel: "noopener" });
    return a;
  };
  const node = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  // The three friends, each in the colour the story page gives them.
  const CAST = { Lily: "amber", Ben: "cyan", Max: "pink" };

  /** Shows these panels and hides the rest. */
  function show(...names) {
    for (const [name, panel] of Object.entries(panels)) panel.hidden = !names.includes(name);
    el.fine.hidden = !names.includes("who");
  }
  /** The line under the wallet button, or under the name. Plain text, or nodes. */
  function say(where, parts, told = false) {
    where.classList.toggle("is-told", told);
    where.replaceChildren(...[].concat(parts));
  }
  const NAME_HELP = "2 to 20 letters or numbers. Your wallet signs the change, which is free.";

  function head() {
    const mine = !theirs || own();
    el.title.textContent = mine ? "Your profile" : "Reader profile";
    el.lead.replaceChildren(
      ...(mine
        ? ["Your character in the ", link("live story", "../terminal/"), ", and what you have done there."]
        : ["A reader's character in the ", link("live story", "../terminal/"), ", and what they have done there."])
    );
  }

  // ---- what the page shows -------------------------------------------------------------------
  /** Nothing to show yet: a wallet is needed first. */
  function renderStart() {
    head();
    show("start");
  }
  /** One sentence in place of a profile: it's loading, there is none, or it can't be had. */
  function renderWait(text, { join = false, next = true } = {}) {
    head();
    el.wait.textContent = text;
    el.waitRow.hidden = !join;
    // With a wallet connected and no profile to show, the page still says which wallet it is.
    el.waitMe.hidden = !(me && !theirs);
    if (me) el.waitWallet.textContent = W.short(me.address);
    // The pink button is the one step here, so the same link below it stays away.
    el.join.hidden = true;
    show("wait", ...(next ? ["next"] : []));
  }

  /** Where the character is, in words. */
  function whereabouts(ch, v) {
    const mine = own();
    if (v.state === "now") return `${ch.name} is in the story now.`;
    if (v.state === "waiting") return !v.ahead ? `${ch.name} is next to go into the story.` : `${ch.name} is waiting to go into the story, with ${v.ahead} ahead.`;
    if (!profile.visits) return mine ? `${ch.name} hasn't been in the story yet. You send it in from the story page.` : `${ch.name} hasn't been in the story yet.`;
    if (!mine) return "";
    const wait = v.again || 0;
    return wait > 0
      ? `${ch.name} was just in the story and can go back in ${wait < 90 ? "a minute" : `${Math.ceil(wait / 60)} minutes`}. You can change it on the story page.`
      : `You send ${ch.name} back in, or change it, on the story page.`;
  }

  /** The lines of the character's latest visits, the newest visit first. */
  function renderSaid(lines) {
    const visits = [];
    for (const l of lines) {
      const last = visits[visits.length - 1];
      if (last && last.at === l.at) last.lines.push(l);
      else visits.push({ at: l.at, lines: [l] });
    }
    const latest = visits.slice(-3).reverse();
    el.said.replaceChildren(
      ...latest.map((v) => {
        const box = node("div", "visit");
        if (latest.length > 1 && moment(v.at)) box.append(node("p", "visit__when", moment(v.at)));
        for (const l of v.lines) {
          // Anyone here who is neither the narrator nor one of the friends is the character.
          const kind = !l.who ? "s s--story" : CAST[l.who] ? `s c-${CAST[l.who]}` : "s s--own";
          const p = node("p", kind);
          p.append(node("span", "s__who", l.who || "Narrator"), node("span", "s__body", l.line));
          box.append(p);
        }
        return box;
      })
    );
    el.saidBox.hidden = !latest.length;
  }

  function renderQuestions(recent) {
    const latest = recent.slice(-5).reverse();
    el.questions.replaceChildren(
      ...latest.map((q) => {
        const li = node("li", "q");
        const who = q.to === "narrator" ? "the narrator" : cap(q.to);
        const askedP = node("p", "q__asked");
        askedP.append(node("span", "", q.to === "narrator" ? "Told the narrator " : `Asked ${who} `), `“${q.text}”`);
        li.append(askedP);
        if (q.line) li.append(node("p", "q__answer", `${cap(who)} ${q.to === "narrator" ? "wrote" : "said"}, “${q.line}”`));
        return li;
      })
    );
    return latest.length > 0;
  }

  function renderProfile() {
    const p = profile;
    const mine = own();
    const ch = p.character;
    head();
    const shownName = p.name || W.short(p.wallet);
    document.title = `${mine ? "Your profile" : shownName} · Neuron Network`;

    // Who it is.
    el.name.textContent = shownName;
    el.wallet.textContent = p.wallet;
    el.copy.dataset.copy = p.wallet;
    el.since.textContent = p.since && day(p.since) ? `Here since ${day(p.since)}` : "";
    el.leave.hidden = !mine;
    // A name is signed together with the character, so it waits for one.
    el.namer.hidden = !(mine && ch);
    // The box takes the profile's name when that changes, and otherwise keeps what was typed.
    if (mine && ch && nameShown !== (p.name || "")) {
      nameShown = p.name || "";
      el.display.value = nameShown;
    }
    el.saveName.disabled = saving;

    // Its character, and where that is.
    if (ch) {
      el.char.replaceChildren(node("b", "", ch.name), ` is ${ch.about}.`);
      el.charNote.textContent = whereabouts(ch, p.visit || { state: "idle" });
      const there = p.visit && p.visit.state !== "idle";
      el.charGo.textContent = there ? `Watch ${ch.name} in the story` : "Go to the story page";
      el.charGo.setAttribute("href", there ? "../terminal/" : "../terminal/#character");
    } else {
      el.char.textContent = mine ? "You haven't made a character yet." : "This reader hasn't made a character yet.";
      el.charNote.textContent = mine ? "It takes a name and three picks, and then it goes into the live story." : "";
      el.charGo.textContent = "Put your character in the story";
      el.charGo.setAttribute("href", "../terminal/#character");
    }
    el.charRow.hidden = !mine;
    renderSaid(p.lines || []);

    // What the wallet has done.
    const whose = mine ? "your" : "its";
    const stats = {
      visits: [p.visits, "visit to the story", "visits to the story"],
      said: [p.said, `line ${whose} character said`, `lines ${whose} character said`],
      asked: [p.questions.asked, "question asked", "questions asked"],
      marked: [p.picks.marked, "line marked", "lines marked"],
    };
    for (const [key, [n, one, many]] of Object.entries(stats)) {
      const box = $(`[data-stat="${key}"]`);
      box.textContent = fmt(n);
      box.nextElementSibling.textContent = count(n, one, many);
    }
    const hasQuestions = renderQuestions(p.questions.recent || []);

    // Someone else's profile ends on making one's own; one's own has that button above.
    el.join.hidden = mine;
    show("who", "character", "stats", ...(hasQuestions ? ["questions"] : []), "next");
  }

  // ---- the profile from the terminal ---------------------------------------------------------
  let loading = false;
  async function load({ quiet = false } = {}) {
    const wallet = shown();
    if (!wallet || loading) return;
    loading = true;
    if (!quiet) renderWait("Loading the profile…", { next: false });
    let status = 0;
    let body = null;
    try {
      const r = await fetch(`${FEED}/profile?wallet=${encodeURIComponent(wallet)}`, { cache: "no-store" });
      status = r.status;
      body = await r.json().catch(() => null);
    } catch (_) {}
    loading = false;
    if (wallet !== shown()) return; // the reader disconnected, or switched wallets, meanwhile
    if (status === 200 && body && body.wallet === wallet) {
      profile = body;
      return renderProfile();
    }
    if (quiet && profile) return; // a refresh that failed: what's on the page stays
    profile = null;
    // A wallet with no profile yet is `{ none: true }` (a 404 from a terminal before that).
    if (body && (status === 200 ? body.none : status === 404 && body.error === "none")) {
      return own()
        ? renderWait("This wallet has no profile yet. It starts when you make your character.", { join: true })
        : renderWait("That wallet has no profile here yet.");
    }
    if (status === 404) return renderWait("Profiles aren't open right now. The story itself is still running.");
    renderWait("The profile didn't load. Check your connection, then reload this page.");
  }

  // ---- the wallet ----------------------------------------------------------------------------
  async function connectWallet(choice) {
    try {
      me = await choice.open();
    } catch (_) {
      me = null;
      return say(el.note, "The wallet didn't connect. Nothing was shared.", true);
    }
    el.wallets.hidden = true;
    load();
  }
  el.connect.addEventListener("click", () => {
    const choices = W.choices();
    if (choices.length === 1) return connectWallet(choices[0]);
    if (!choices.length) {
      const here = encodeURIComponent(location.href);
      const phone = window.matchMedia("(pointer: coarse)").matches;
      return say(
        el.note,
        phone
          ? ["This browser has no Solana wallet. ", link("Open this page in Phantom", `https://phantom.app/ul/browse/${here}?ref=${encodeURIComponent(location.origin)}`), ", a free one, to see your profile."]
          : ["This browser has no Solana wallet. ", link("Phantom", "https://phantom.app/download"), " is a free one. Install it, then reload this page."],
        true
      );
    }
    // More than one wallet: the reader picks.
    el.wallets.replaceChildren(
      ...choices.map((c) => {
        const b = node("button", "btn btn--secondary btn--small wallet");
        b.type = "button";
        if (c.icon) b.append(Object.assign(document.createElement("img"), { src: c.icon, alt: "" }));
        b.append(c.name);
        b.addEventListener("click", () => connectWallet(c));
        return b;
      })
    );
    el.wallets.hidden = false;
    say(el.note, "Pick the wallet to use.");
  });
  function leave() {
    me = null;
    nameShown = null;
    W.forget();
    say(el.note, "Connecting a Solana wallet is free and moves no funds.");
    if (theirs && profile) return renderProfile(); // still this wallet's profile, now as anyone sees it
    profile = null;
    renderStart();
    el.connect.focus();
  }
  el.leave.addEventListener("click", leave);
  el.waitLeave.addEventListener("click", leave);
  el.copy.addEventListener("click", () => {
    if (!navigator.clipboard || !el.copy.dataset.copy) return;
    navigator.clipboard.writeText(el.copy.dataset.copy).then(() => {
      el.copy.textContent = "Copied";
      setTimeout(() => { el.copy.textContent = "Copy"; }, 1500);
    }).catch(() => {});
  });

  // ---- the profile's name --------------------------------------------------------------------
  async function post(body) {
    const r = await fetch(`${FEED}/profile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      return await r.json();
    } catch (_) {
      return { error: "down", message: "Profiles can't be changed right now. Try again in a minute." };
    }
  }
  el.namer.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (saving || !own() || !profile || !profile.character) return;
    const name = el.display.value.trim().replace(/\s+/g, " ");
    el.display.value = name;
    if (name === (profile.name || "")) return say(el.namerNote, name ? `${name} is your name already.` : "Type a name first.", true);
    const { name: cn, trait, type, love } = profile.character;
    saving = true;
    el.saveName.disabled = true;
    say(el.namerNote, "");
    try {
      // The terminal checks the name and hands back the exact message, the wallet signs it,
      // and the terminal checks the signature. The character is signed along with it, unchanged.
      const first = await post({ wallet: me.address, name, character: { name: cn, trait, type, love }, visit: false });
      if (!first.sign) return say(el.namerNote, first.message || "Profiles can't be changed right now. Try again in a minute.", true);
      say(el.namerNote, "Approve the message in your wallet. It's free and moves no funds.", true);
      let signature;
      try {
        signature = await me.sign(new TextEncoder().encode(first.sign));
      } catch (_) {
        return say(el.namerNote, "Nothing was saved, because the wallet didn't sign it.", true);
      }
      const second = await post({ message: first.sign, signature: W.base64(signature) });
      if (!second.ok) return say(el.namerNote, second.message || "Profiles can't be changed right now. Try again in a minute.", true);
      profile = second.profile;
      say(el.namerNote, profile.name ? `Saved. Your profile's name is ${profile.name}.` : "Saved. Your profile shows your wallet address again.", true);
    } catch (_) {
      say(el.namerNote, "That didn't go through. Check your connection and try again.", true);
    } finally {
      saving = false;
      if (profile && own()) renderProfile();
    }
  });
  el.display.addEventListener("input", () => {
    if (!saving && el.namerNote.classList.contains("is-told")) say(el.namerNote, NAME_HELP);
  });

  // ---- start ---------------------------------------------------------------------------------
  // A character that is in line or in the story moves on by itself: look again now and then.
  setInterval(() => {
    if (document.hidden || saving || !profile || !profile.visit || profile.visit.state === "idle") return;
    load({ quiet: true });
  }, 10_000);

  // The header's Connect button connects the same wallet: the page follows it.
  window.addEventListener("neuron:wallet", () => {
    const w = W.current();
    if (!w || (me && me.address === w.address) || (asked && !theirs)) return;
    me = w;
    el.wallets.hidden = true;
    if (!theirs) return load();
    if (me.address === theirs && profile) renderProfile();
  });

  if (asked && !theirs) {
    renderWait("That link doesn't hold a Solana wallet address.");
  } else if (theirs) {
    load();
    // If it's the reader's own, it opens as theirs once their wallet is back.
    W.resume().then((w) => {
      if (!w || me) return;
      me = w;
      if (me.address === theirs && profile) renderProfile();
    });
  } else {
    // A wallet connected on an earlier visit, or on another page, connects again by itself.
    W.resume().then((w) => {
      if (me) return;
      if (!w) return renderStart();
      me = w;
      load();
    });
  }
})();
