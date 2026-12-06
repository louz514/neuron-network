// The Solana wallets this browser has, for the pages where a reader signs a message: a
// question for the cast (terminal/) and picks on the story's lines (picks/). Signing a message
// costs nothing and moves no funds. Wallets are found the Wallet Standard way, with Phantom's
// own object as a fallback.
//
//   <script src="../wallet.js" defer></script>   (before the page's own script)
//   NeuronWallet.choices() -> [{ name, icon, open() -> { name, address, sign(bytes) } }]
(() => {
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
      open: async () => {
        const out = await w.features["standard:connect"].connect();
        const account = (out && out.accounts && out.accounts[0]) || (w.accounts && w.accounts[0]);
        if (!account) throw new Error("no account");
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
        open: async () => {
          const r = await p.connect();
          return { name: "Phantom", address: r.publicKey.toString(), sign: async (bytes) => (await p.signMessage(bytes, "utf8")).signature };
        },
      });
    }
    return list;
  }

  window.NeuronWallet = { choices, base64 };
})();
