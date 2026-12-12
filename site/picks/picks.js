// Reader picks: a reader connects a Solana wallet, is dealt ten lines of the live story, marks
// each one "good", "not good" or "not sure", and signs all ten picks at once. Signing a message
// costs nothing and moves no funds. The terminal (llm/terminal.cjs, llm/picks.cjs) deals the
// lines, checks the signature and keeps the public log; on neuronnetwork.dev it's proxied at
// /feed/picks, on your own computer it's `npm run terminal -- --picks` (127.0.0.1:4174).
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
  const BASE = LOCAL ? "http://127.0.0.1:4174" : "";
  // Wallets come from ../wallet.js.
  const { choices: walletChoices, resume: resumeWallet, current: currentWallet, forget: forgetWallet, base64 } = window.NeuronWallet || { choices: () => [], resume: async () => null, current: () => null, forget: () => {}, base64: () => "" };
  const short = (s) => (s ? `${s.slice(0, 4)}…${s.slice(-4)}` : "");
  const fmt = (n) => Number(n).toLocaleString("en-US");
  const count = (n, word) => `${fmt(n)} ${word}${n === 1 ? "" : "s"}`;
  const LABEL = { good: "Good", "not good": "Not good", "not sure": "Not sure" };

  const main = $("#main");
  const panels = { start: $('[data-panel="start"]'), read: $('[data-panel="read"]'), review: $('[data-panel="review"]'), done: $('[data-panel="done"]') };
  const ui = {
    connect: $("[data-connect]"), wallets: $("[data-wallets]"), note: $("[data-note]"),
    count: $("[data-read-count]"), pips: $("[data-pips]"), beforeBox: $("[data-before-box]"), before: $("[data-before]"), question: $("[data-question]"),
    line: $("[data-line]"), exactBox: $("[data-exact-box]"), exact: $("[data-exact]"), picks: [...document.querySelectorAll("[data-pick]")],
    back: $("[data-back]"), toReview: $("[data-to-review]"), readNote: $("[data-read-note]"),
    review: $("[data-review]"), send: $("[data-send]"), reviewNote: $("[data-review-note]"),
    doneText: $("[data-done-text]"), more: $("[data-more]"), doneNote: $("[data-done-note]"),
    counts: $("[data-counts]"), logLink: $("[data-log-link]"),
  };
  ui.logLink.href = `${BASE}/feed/picks`;

  let info = null; // { size, sheets, picks, wallets } while the terminal takes picks
  let me = null; // the connected wallet: { name, address, sign(bytes) }
  let sheet = null; // what I was dealt: { sheet, expires, lines }
  let marks = []; // my pick for each of its lines, so far
  let at = 0; // the line showing
  let busy = false;

  /** A line under a panel. Plain text, or nodes; `told` for news the reader is waiting on. */
  function say(el, parts, told = false) {
    el.classList.toggle("is-told", told);
    el.replaceChildren(...[].concat(parts));
  }
  const link = (text, href) => {
    const a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    if (/^https?:/.test(href) && !href.startsWith(location.origin)) Object.assign(a, { target: "_blank", rel: "noopener" });
    return a;
  };
  /** One panel at a time; its heading takes the focus, so a screen reader says where we are. */
  function show(name, focus = true) {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
    main.classList.toggle("is-busy", name !== "start");
    const h = $("h2", panels[name]);
    if (focus && h) h.focus({ preventScroll: true });
    // On a phone the panel may have started above the screen: bring its top back.
    const top = panels[name].getBoundingClientRect().top;
    if (focus && (top < 70 || top > window.innerHeight * 0.6)) window.scrollBy({ top: top - 84, behavior: "auto" });
  }

  // My picks on a sheet survive a reload (this tab only), since the terminal deals the same ten.
  const key = () => `picks:${sheet.sheet}`;
  const remember = () => { try { sessionStorage.setItem(key(), JSON.stringify(marks)); } catch (_) {} };
  const forget = () => { try { sessionStorage.removeItem(key()); } catch (_) {} };
  function recall() {
    try {
      const m = JSON.parse(sessionStorage.getItem(key()) || "[]");
      return Array.isArray(m) && m.length <= sheet.lines.length ? m.map((p) => (LABEL[p] ? p : null)) : [];
    } catch (_) {
      return [];
    }
  }
  const allMarked = () => sheet.lines.every((_, i) => marks[i]);

  async function post(body) {
    try {
      const r = await fetch(`${BASE}/feed/picks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await r.json();
    } catch (_) {
      return { error: "down", message: "Picks aren't being taken right now. Try again in a minute." };
    }
  }

  // ---- start -----------------------------------------------------------------------------------
  function showCounts() {
    ui.counts.hidden = !(info && info.sheets > 0);
    if (info && info.sheets > 0) ui.counts.textContent = `Readers have sent ${count(info.sheets, "set")} of ten from ${count(info.wallets, "wallet")}.`;
  }
  /** The start panel's button and the line under it, for where the reader is. */
  function renderStart(told = null) {
    ui.wallets.hidden = true;
    ui.connect.disabled = !info || busy;
    ui.connect.textContent = me ? "Read ten lines" : "Connect wallet";
    if (told) return say(ui.note, told, true);
    if (!info) return say(ui.note, "Picks aren't open right now. You can still watch the story being written.", true);
    if (!me) return say(ui.note, "Signing is free and moves no funds. Your picks and wallet address are public.");
    const leave = document.createElement("button");
    leave.type = "button";
    leave.className = "link";
    leave.textContent = "Disconnect";
    leave.addEventListener("click", () => {
      me = null;
      sheet = null;
      forgetWallet();
      renderStart();
    });
    say(ui.note, [`Picking as ${short(me.address)}. `, leave]);
  }
  let opened = false; // the terminal has said whether picks are open
  async function open() {
    try {
      const r = await fetch(`${BASE}/rpc/info`, { cache: "no-store" });
      info = r.ok ? (await r.json()).picks || null : null;
    } catch (_) {
      info = null;
    }
    opened = true;
    showCounts();
    renderStart();
  }
  /** A wallet connected on an earlier visit, on another page or by the header's Connect button
   *  is this page's wallet too: the start button then reads ten lines. */
  function adopt() {
    const w = currentWallet();
    if (!w || me) return;
    me = w;
    if (opened) renderStart();
  }
  async function connectWallet(choice) {
    try {
      me = await choice.open();
    } catch (_) {
      me = null;
      return renderStart("The wallet didn't connect. Nothing was shared.");
    }
    deal();
  }
  /** Ten lines for my wallet: new ones, or the ten I was reading before a reload. */
  async function deal(noteEl = ui.note) {
    if (busy || !me) return;
    busy = true;
    ui.connect.disabled = ui.more.disabled = true;
    say(noteEl, "Getting ten lines…", true);
    const r = await post({ wallet: me.address });
    busy = false;
    ui.more.disabled = false;
    if (!Array.isArray(r.lines)) {
      sheet = null;
      if (noteEl === ui.note) return renderStart(r.message || "Picks aren't being taken right now. Try again in a minute.");
      return say(noteEl, r.message || "Picks aren't being taken right now. Try again in a minute.", true);
    }
    sheet = r;
    marks = recall();
    renderStart();
    if (allMarked()) return showReview();
    at = Math.max(0, sheet.lines.findIndex((_, i) => !marks[i]));
    showLine();
  }
  ui.connect.addEventListener("click", () => {
    if (me) return deal();
    const choices = walletChoices();
    if (choices.length === 1) return connectWallet(choices[0]);
    if (!choices.length) {
      const here = encodeURIComponent(location.href);
      const phone = window.matchMedia("(pointer: coarse)").matches;
      return say(
        ui.note,
        phone
          ? ["This browser has no Solana wallet. ", link("Open this page in Phantom", `https://phantom.app/ul/browse/${here}?ref=${encodeURIComponent(location.origin)}`), ", a free one, to send picks."]
          : ["This browser has no Solana wallet. ", link("Phantom", "https://phantom.app/download"), " is a free one. Install it, then reload this page."],
        true
      );
    }
    // More than one wallet: the reader picks.
    ui.wallets.replaceChildren(
      ...choices.map((c) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn btn--secondary btn--small wallet";
        if (c.icon) b.append(Object.assign(document.createElement("img"), { src: c.icon, alt: "" }));
        b.append(c.name);
        b.addEventListener("click", () => connectWallet(c));
        return b;
      })
    );
    ui.wallets.hidden = false;
    say(ui.note, "Choose the wallet to pick with.");
  });

  // ---- one line --------------------------------------------------------------------------------
  /** A line of the story as the terminal shows it: who, then their words. */
  function storyLine(el, l) {
    const story = l.kind === "narration";
    el.className = `${el.dataset.line !== undefined ? "s s--big" : "s"} w-${/^[a-z]+$/.test(l.who) ? l.who : "narrator"}${story ? " s--story" : ""}`;
    $(".s__who", el).textContent = story ? "Narrator" : l.name;
    $(".s__body", el).textContent = story ? l.line : `"${l.line}"`;
    return el;
  }
  function showLine(focus = true) {
    const n = sheet.lines.length;
    const l = sheet.lines[at];
    ui.count.textContent = `Line ${at + 1} of ${n}`;
    ui.pips.replaceChildren(
      ...sheet.lines.map((_, i) => {
        const li = document.createElement("li");
        li.className = i === at ? "is-now" : marks[i] ? "is-marked" : "";
        return li;
      })
    );
    ui.beforeBox.hidden = !l.before.length;
    ui.before.replaceChildren(
      ...l.before.map((b) => {
        const p = document.createElement("p");
        p.innerHTML = `<span class="s__who"></span><span class="s__body"></span>`;
        return storyLine(p, b);
      })
    );
    ui.question.textContent = l.question;
    storyLine(ui.line, l);
    ui.exactBox.hidden = !l.exact;
    ui.exact.textContent = l.exact || "";
    for (const b of ui.picks) b.setAttribute("aria-pressed", String(marks[at] === b.dataset.pick));
    ui.back.disabled = at === 0;
    ui.toReview.hidden = !allMarked();
    say(ui.readNote, "");
    show("read", focus);
  }
  for (const b of ui.picks) {
    b.addEventListener("click", () => {
      if (!sheet || busy) return;
      marks[at] = b.dataset.pick;
      remember();
      if (allMarked()) return showReview();
      // On to the next line without a pick, looking forward first.
      const n = sheet.lines.length;
      for (let k = 1; k <= n; k++) {
        if (!marks[(at + k) % n]) {
          at = (at + k) % n;
          break;
        }
      }
      showLine();
    });
  }
  ui.back.addEventListener("click", () => {
    if (!sheet) return;
    if (at > 0) at -= 1;
    showLine();
  });
  ui.toReview.addEventListener("click", () => sheet && allMarked() && showReview());

  // ---- the ten picks ---------------------------------------------------------------------------
  function showReview(told = null) {
    ui.review.replaceChildren(
      ...sheet.lines.map((l, i) => {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.innerHTML = `<span class="review__n"></span><span class="review__line"></span><span class="review__pick"></span>`;
        $(".review__n", b).textContent = String(i + 1);
        $(".review__line", b).textContent = l.kind === "narration" ? l.line : `${l.name}: "${l.line}"`;
        $(".review__pick", b).textContent = LABEL[marks[i]];
        $(".review__pick", b).classList.toggle("is-unsure", marks[i] === "not sure");
        b.setAttribute("aria-label", `Line ${i + 1}, ${LABEL[marks[i]]}. Change it.`);
        b.addEventListener("click", () => {
          if (busy || !sheet) return;
          at = i;
          showLine();
        });
        li.append(b);
        return li;
      })
    );
    ui.send.disabled = busy;
    say(ui.reviewNote, told || [`Picking as ${short(me.address)}. Signing is free and moves no funds.`], Boolean(told));
    show("review");
  }
  ui.send.addEventListener("click", async () => {
    if (busy || !me || !sheet) return;
    busy = true;
    ui.send.disabled = true;
    try {
      // The terminal checks the picks and hands back the exact message to sign.
      const first = await post({ wallet: me.address, sheet: sheet.sheet, picks: marks });
      if (!first.sign) return first.error === "sheet" ? timedOut(first.message) : say(ui.reviewNote, first.message || "Picks aren't being taken right now.", true);
      say(ui.reviewNote, "Approve the message in your wallet. It lists your ten picks, and signing it is free.", true);
      let signature;
      try {
        signature = await me.sign(new TextEncoder().encode(first.sign));
      } catch (_) {
        return say(ui.reviewNote, "Nothing was sent, because the wallet didn't sign your picks.", true);
      }
      const second = await post({ message: first.sign, signature: base64(signature) });
      if (!second.ok) return second.error === "sheet" ? timedOut(second.message) : say(ui.reviewNote, second.message || "Picks aren't being taken right now.", true);
      forget();
      info = { size: second.size, sheets: second.sheets, picks: second.picks, wallets: second.wallets };
      showCounts();
      say(ui.doneText, [`Your ten picks are in the public log, signed by ${short(me.address)}. `, link("See the log", `${BASE}/feed/picks`), "."]);
      say(ui.doneNote, "");
      sheet = null;
      show("done");
    } finally {
      busy = false;
      ui.send.disabled = false;
    }
  });
  /** The ten lines were held too long: back to the start, where the button deals ten new ones. */
  function timedOut(message) {
    forget();
    sheet = null;
    busy = false;
    show("start");
    renderStart(message || "Those lines have timed out. Start again with ten new ones.");
  }

  // ---- done ------------------------------------------------------------------------------------
  ui.more.addEventListener("click", () => deal(ui.doneNote));

  window.addEventListener("neuron:wallet", adopt);
  resumeWallet().then(adopt);
  open();
})();
