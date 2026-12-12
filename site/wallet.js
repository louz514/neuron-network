// The Solana wallets this browser has, for the pages where a reader signs a message: a
// question for the cast (terminal/) and picks on the story's lines (picks/). Signing a message
// costs nothing and moves no funds. Wallets are found the Wallet Standard way, with Phantom's
// own object as a fallback.
//
//
// A wallet the reader connected is remembered by name on this device, so the next page (or a
// reload) can connect to it again without asking, where the wallet still trusts this site.
//
//   <script src="../wallet.js" defer></script>   (before the page's own script)
//   NeuronWallet.choices() -> [{ name, icon, open() -> { name, address, sign(bytes) } }]
//   NeuronWallet.resume()  -> the remembered wallet, connected again without a prompt, or null
//   NeuronWallet.forget()  -> stop remembering it (the reader disconnected)
//   NeuronWallet.short(address) -> "7xKp…3fQz"
(() => {
  const KEY = "neuron.wallet";
  const remember = (name) => { try { localStorage.setItem(KEY, name); } catch (_) {} };
  const remembered = () => { try { return localStorage.getItem(KEY); } catch (_) { return null; } };
  const forget = () => { try { localStorage.removeItem(KEY); } catch (_) {} };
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
        return {
          name: w.name,
          address: account.address,
          sign: async (bytes) => {
            const [res] = await w.features["solana:signMessage"].signMessage({ account, message: bytes });
            // The wallet has to sign exactly what the page showed, or the terminal turns it down.
            if (res.signedMessage && !sameBytes(res.signedMessage, bytes)) throw new Error("the wallet changed the message");
            return res.signature;
          },
        };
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
          return { name: "Phantom", address: r.publicKey.toString(), sign: async (bytes) => (await p.signMessage(bytes, "utf8")).signature };
        },
      });
    }
    return list;
  }

  /** The wallet this reader connected before, connected again without a prompt; or null (none
   *  was, it's gone, or it no longer trusts this site). Wallets announce themselves a moment
   *  after the page loads, so this waits a little for the one it remembers. */
  async function resume() {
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
  }
  const short = (a) => (a && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");

  window.NeuronWallet = { choices, resume, forget, short, base64 };
})();
