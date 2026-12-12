// The Solana wallets this browser has, for the pages where a reader signs a message: a
// profile and a character or a question for the cast (terminal/, profile/) and picks on the
// story's lines (picks/). Signing a message costs nothing and moves no funds. Wallets are
// found the Wallet Standard way, with Phantom's own object as a fallback.
//
// A wallet the reader connected is remembered by name on this device, so the next page (or a
// reload) can connect to it again without asking, where the wallet still trusts this site.
//
// A page has one connected wallet. The header's Connect button (below) and the page's own
// form both connect it here, and each hears of the other's through the `neuron:wallet` event.
//
//   <script src="../wallet.js" defer></script>   (before the page's own script; chrome.js
//                                                 adds it to a page that doesn't have it)
//   NeuronWallet.choices() -> [{ name, icon, open() -> { name, address, sign(bytes) } }]
//   NeuronWallet.resume()  -> the remembered wallet, connected again without a prompt, or null
//   NeuronWallet.current() -> the wallet connected on this page, or null
//   NeuronWallet.forget()  -> stop remembering it (the reader disconnected)
//   NeuronWallet.short(address) -> "7xKp…3fQz"
//   window "neuron:wallet"  -> the connected wallet changed (see current())
(() => {
  const KEY = "neuron.wallet";
  const remember = (name) => { try { localStorage.setItem(KEY, name); } catch (_) {} };
  const remembered = () => { try { return localStorage.getItem(KEY); } catch (_) { return null; } };
  // The wallet connected on this page. Whoever connects or disconnects it finishes its own
  // step first; everyone else is told just after.
  // Its address is kept on this device as well, so the header can show it from the first
  // paint of the next page while the wallet connects again.
  const ADDRESS = "neuron.wallet.address";
  const lastAddress = () => {
    try {
      const a = localStorage.getItem(ADDRESS) || "";
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) ? a : null;
    } catch (_) {
      return null;
    }
  };
  const keepAddress = (a) => {
    try {
      if (a) localStorage.setItem(ADDRESS, a);
      else localStorage.removeItem(ADDRESS);
    } catch (_) {}
  };
  let current = null;
  const set = (w) => {
    const changed = (current ? current.address : null) !== (w ? w.address : null);
    current = w;
    if (w) keepAddress(w.address);
    if (changed) setTimeout(() => { try { window.dispatchEvent(new CustomEvent("neuron:wallet")); } catch (_) {} }, 0);
    return w;
  };
  const forget = () => {
    try { localStorage.removeItem(KEY); } catch (_) {}
    keepAddress(null);
    set(null);
  };
  const found = []; // Wallet Standard wallets that can sign a message
  const usable = (w) => Boolean(w && w.features && w.features["standard:connect"] && w.features["solana:signMessage"]);
  const registry = Object.freeze({
    register(...ws) {
      for (const w of ws) if (usable(w) && !found.some((f) => f.name === w.name)) found.push(w);
      return () => {};
    },
  });
  window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(registry); } catch (_) {} });
  try { window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry })); } catch (_) {}

  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
  /** Wallets this browser has, each as { name, icon, open() -> { name, address, sign } }. */
  function choices() {
    const list = found.map((w) => ({
      name: w.name,
      icon: typeof w.icon === "string" && w.icon.startsWith("data:image/") ? w.icon : null,
      // `silent`: only if the wallet already trusts this site, with no prompt.
      open: async ({ silent = false } = {}) => {
        const out = await w.features["standard:connect"].connect(silent ? { silent: true } : undefined);
        const account = (out && out.accounts && out.accounts[0]) || (w.accounts && w.accounts[0]);
        if (!account) throw new Error("no account");
        if (!silent) remember(w.name);
        return set({
          name: w.name,
          address: account.address,
          sign: async (bytes) => {
            const [res] = await w.features["solana:signMessage"].signMessage({ account, message: bytes });
            // The wallet has to sign exactly what the page showed, or the terminal turns it down.
            if (res.signedMessage && !sameBytes(res.signedMessage, bytes)) throw new Error("the wallet changed the message");
            return res.signature;
          },
        });
      },
    }));
    const p = window.phantom && window.phantom.solana;
    if (!list.length && p && p.isPhantom) {
      list.push({
        name: "Phantom",
        icon: null,
        open: async ({ silent = false } = {}) => {
          const r = await p.connect(silent ? { onlyIfTrusted: true } : undefined);
          if (!silent) remember("Phantom");
          return set({ name: "Phantom", address: r.publicKey.toString(), sign: async (bytes) => (await p.signMessage(bytes, "utf8")).signature });
        },
      });
    }
    return list;
  }

  /** The wallet this reader connected before, connected again without a prompt; or null (none
   *  was, it's gone, or it no longer trusts this site). Wallets announce themselves a moment
   *  after the page loads, so this waits a little for the one it remembers. The header and
   *  the page both ask on load: they share one try. */
  let resuming = null;
  function resume() {
    if (current) return Promise.resolve(current);
    if (!resuming) {
      resuming = (async () => {
        const name = remembered();
        if (!name) return null;
        for (let i = 0; i < 12; i++) {
          const choice = choices().find((c) => c.name === name);
          if (choice) {
            try {
              return await choice.open({ silent: true });
            } catch (_) {
              return null;
            }
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        return null;
      })().then((w) => {
        resuming = null;
        // It didn't come back (locked, gone, or it no longer trusts this site): the next page
        // says Connect from the start. The name stays, so it can come back by itself later.
        if (!w && !current) keepAddress(null);
        return w || current;
      });
    }
    return resuming;
  }
  const short = (a) => (a && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");

  window.NeuronWallet = { choices, resume, current: () => current, forget, short, base64 };

  // ---- the header's Connect button ------------------------------------------------------------
  // Every page's header ends with it (chrome.js; index.html carries the same markup). It is a
  // link to the profile page, so it leads somewhere without this script. With it, a click
  // connects a wallet right here, and once one is connected the link shows its address and
  // leads to that reader's profile.
  const link = document.querySelector("[data-nav-connect]");
  const pop = document.querySelector("[data-nav-pop]");
  if (!link || !pop) return;
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  };
  let connecting = false;
  // The wallet connected here last time, shown while it connects again (chrome.js and
  // index.html put it in the button before this script runs).
  let returning = remembered() ? lastAddress() : null;
  /** What is under the button: nothing, a sentence, or the wallets to pick from. */
  const say = (...nodes) => {
    pop.replaceChildren(...nodes);
    pop.hidden = !nodes.length;
    if (link.hasAttribute("aria-expanded")) link.setAttribute("aria-expanded", String(!pop.hidden));
  };
  const show = () => {
    if (current) returning = null;
    const mine = current || returning ? short(current ? current.address : returning) : null;
    link.textContent = mine || (connecting ? "Connecting…" : "Connect");
    link.setAttribute("aria-label", mine ? `Your profile, wallet ${mine}` : "Connect a Solana wallet");
    // With no wallet the link acts as a button: it connects here and goes nowhere.
    if (mine) {
      link.removeAttribute("role");
      link.removeAttribute("aria-expanded");
      pop.replaceChildren();
      pop.hidden = true;
    } else {
      link.setAttribute("role", "button");
      link.setAttribute("aria-expanded", String(!pop.hidden));
    }
  };
  const connect = async (choice) => {
    connecting = true;
    say();
    show();
    let failed = false;
    try {
      await choice.open();
    } catch (_) {
      failed = true;
    }
    connecting = false;
    show();
    if (failed) say(el("p", "", "The wallet didn't connect. Nothing was shared."));
  };
  link.addEventListener("click", (e) => {
    if (current || returning) return; // connected, or about to be: the link goes to the profile
    e.preventDefault();
    e.stopPropagation(); // the phone menu stays open: what's said next is inside it
    if (connecting) return;
    if (!pop.hidden) return say(); // a second click puts it away
    const list = choices();
    if (list.length === 1) return connect(list[0]);
    if (!list.length) {
      const p = el("p");
      const a = el("a");
      if (window.matchMedia("(pointer: coarse)").matches) {
        a.textContent = "Open this page in Phantom";
        a.href = `https://phantom.app/ul/browse/${encodeURIComponent(location.href)}?ref=${encodeURIComponent(location.origin)}`;
        p.append("This browser has no Solana wallet. ", a, ", a free one, to connect.");
      } else {
        a.textContent = "Phantom";
        a.href = "https://phantom.app/download";
        p.append("This browser has no Solana wallet. ", a, " is a free one. Install it, then reload this page.");
      }
      a.rel = "noopener";
      return say(p);
    }
    // More than one wallet: the reader picks.
    const buttons = list.map((c) => {
      const b = el("button", "btn btn--secondary btn--small nav__choice");
      b.type = "button";
      if (c.icon) b.append(Object.assign(document.createElement("img"), { src: c.icon, alt: "" }));
      b.append(c.name);
      b.addEventListener("click", () => connect(c));
      return b;
    });
    say(el("p", "", "Pick the wallet to use. Connecting is free and moves no funds."), ...buttons);
    buttons[0].focus();
  });
  link.addEventListener("keydown", (e) => {
    if (e.key !== " " || link.getAttribute("role") !== "button") return;
    e.preventDefault(); // a button answers to the space bar too
    link.click();
  });
  document.addEventListener("click", (e) => {
    if (!pop.hidden && !e.target.closest("[data-nav-wallet]")) say();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || pop.hidden) return;
    say();
    link.focus();
  });
  window.addEventListener("neuron:wallet", show);
  show();
  resume().then(() => {
    returning = null;
    show();
  });
})();
