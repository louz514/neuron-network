#!/usr/bin/env node
// Generates site/docs/programs.html from the Anchor IDLs in sdk/idl, so the
// programs reference can't drift from the code. Run: npm run docs:reference
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const idlDir = path.join(root, "sdk/idl");
const out = path.join(root, "site/docs/programs.html");

// `devnet` is true once the program is on Solana's test network at the address in its IDL.
// Change it in the same commit as the README row that says so.
const PROGRAMS = [
  {
    file: "neuron_allowance.json",
    title: "neuron_allowance",
    devnet: true,
    blurb:
      "A USDC vault per assistant, spendable by its session key only within owner-set rules. Payments outside the rules become spend requests the owner approves or cancels. Events are emitted as CPI events (read them with <code>cpiEventsOf</code>).",
  },
  {
    file: "neuron_bridge.json",
    title: "neuron_bridge",
    devnet: false,
    blurb:
      "Moves SPL tokens between Solana and Neuron Network (our rollup); one program on both chains. On Solana: per-asset vaults, numbered deposits folded into a hash chain, and <code>finalize_withdrawal</code>, which pays a Neuron Network withdrawal once a Merkle proof shows it in a state root <code>neuron_settlement</code> has settled. On Neuron Network (<code>rollup_*</code>): the relayer mints wrapped tokens in deposit order; <code>rollup_withdraw</code> burns them and writes a permanent withdrawal record.",
  },
  {
    file: "neuron_check.json",
    title: "neuron_check",
    devnet: true,
    blurb:
      "Rules an ordinary wallet saves about its own transactions (limits for SOL and for each token, and its contacts). A wallet app puts <code>begin</code> first and <code>end</code> last in a transaction, and <code>end</code> refuses the whole transaction if a rule is broken. The money stays in the wallet. Events are ordinary log events.",
  },
  {
    file: "neuron_receipts.json",
    title: "neuron_receipts",
    devnet: false,
    blurb:
      "One constant-size log per assistant. The runtime posts Merkle roots of receipt batches; each batch extends a hash chain, and the last 8 roots stay on chain for direct verification.",
  },
  {
    file: "neuron_settlement.json",
    title: "neuron_settlement",
    devnet: true,
    // What the program on devnet doesn't have yet. Take this out in the commit that records the upgrade.
    behind:
      "The program on devnet is an older build. It doesn't have <code>rewind_to</code> or errors 6010 and 6011 yet.",
    blurb:
      "Records Neuron Network's checkpoints on Solana: forward-only, parent-linked and hash-chained. Recent state roots are verifiable on chain after a challenge window.",
  },
];

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Doc comments mark code with `backticks`, as Rust does; render those spans as <code>.
const inlineCode = (html) => html.replace(/`([^`]+)`/g, "<code>$1</code>");
const docs = (d) => (Array.isArray(d) && d.length ? inlineCode(esc(d.join(" "))) : "");

function typeName(t) {
  if (typeof t === "string") return t === "pubkey" ? "Pubkey" : t;
  if (t.array) return `[${typeName(t.array[0])}; ${t.array[1]}]`;
  if (t.vec) return `Vec&lt;${typeName(t.vec)}&gt;`;
  if (t.option) return `Option&lt;${typeName(t.option)}&gt;`;
  if (t.defined) return esc(t.defined.name ?? t.defined);
  return esc(JSON.stringify(t));
}

const slug = (...parts) => parts.join("-").replace(/[^a-z0-9-]/gi, "-").toLowerCase();

function section(p) {
  const idl = JSON.parse(fs.readFileSync(path.join(idlDir, p.file), "utf8"));
  const accountNames = new Set((idl.accounts ?? []).map((a) => a.name));
  const eventNames = new Set((idl.events ?? []).map((e) => e.name));
  const id = slug(p.title);
  let h = `<h2 id="${id}">${esc(p.title)}</h2>\n`;
  h += `<p>${p.blurb}</p>\n<p class="kv"><span>${p.devnet ? "Program ID (on devnet)" : "Program ID (local validator only, not deployed)"}</span><code>${esc(idl.address)}</code></p>\n`;
  if (p.behind) h += `<p>${p.behind}</p>\n`;

  h += `<h3 id="${id}-instructions">Instructions</h3>\n`;
  for (const ix of idl.instructions) {
    h += `<div class="ref">\n<h4 id="${slug(p.title, ix.name)}"><code>${esc(ix.name)}</code></h4>\n`;
    if (ix.docs?.length) h += `<p>${docs(ix.docs)}</p>\n`;
    if (ix.args.length) {
      h += `<p class="ref__label">Arguments</p><ul class="params">${ix.args
        .map((a) => `<li><code>${esc(a.name)}</code> <span class="type">${typeName(a.type)}</span></li>`)
        .join("")}</ul>\n`;
    }
    h += `<p class="ref__label">Accounts</p><table><thead><tr><th>Account</th><th>Flags</th><th>Notes</th></tr></thead><tbody>`;
    for (const a of ix.accounts) {
      const flags = [a.writable && "writable", a.signer && "signer", a.optional && "optional", a.address && "fixed"].filter(Boolean);
      const notes = [docs(a.docs), a.pda && !a.address ? "PDA" : ""].filter(Boolean).join(" · ");
      h += `<tr><td><code>${esc(a.name)}</code></td><td>${flags.map((f) => `<span class="flag">${f}</span>`).join(" ")}</td><td>${notes}</td></tr>`;
    }
    h += `</tbody></table>\n</div>\n`;
  }

  const stateTypes = (idl.types ?? []).filter((t) => accountNames.has(t.name));
  if (stateTypes.length) {
    h += `<h3 id="${id}-accounts">Accounts</h3>\n`;
    for (const t of stateTypes) h += fieldsTable(t, id);
  }
  const helperTypes = (idl.types ?? []).filter((t) => !accountNames.has(t.name) && !eventNames.has(t.name));
  if (helperTypes.length) {
    h += `<h3 id="${id}-types">Types</h3>\n`;
    for (const t of helperTypes) h += fieldsTable(t, id);
  }
  const events = (idl.types ?? []).filter((t) => eventNames.has(t.name));
  if (events.length) {
    h += `<h3 id="${id}-events">Events</h3>\n`;
    for (const t of events) h += fieldsTable(t, id);
  }
  if (idl.errors?.length) {
    h += `<h3 id="${id}-errors">Errors</h3>\n<table><thead><tr><th>Code</th><th>Name</th><th>Message</th></tr></thead><tbody>`;
    for (const e of idl.errors) h += `<tr><td><code>${e.code}</code></td><td><code>${esc(e.name)}</code></td><td>${esc(e.msg)}</td></tr>`;
    h += `</tbody></table>\n`;
  }
  return h;
}

function fieldsTable(t, programId) {
  const fields = t.type?.fields ?? [];
  let h = `<div class="ref"><h4 id="${slug(programId, "type", t.name)}"><code>${esc(t.name)}</code></h4>`;
  if (t.docs?.length) h += `<p>${docs(t.docs)}</p>`;
  if (!fields.length) return h + "</div>\n";
  h += `<table><thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead><tbody>`;
  for (const f of fields) h += `<tr><td><code>${esc(f.name)}</code></td><td><span class="type">${typeName(f.type)}</span></td><td>${docs(f.docs)}</td></tr>`;
  return h + `</tbody></table></div>\n`;
}

const body = PROGRAMS.map(section).join("\n");

// Where each program is, said once at the top from the same flags the sections use.
const named = (programs) => {
  const names = programs.map((p) => `<code>${esc(p.title)}</code>`);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
};
const onDevnet = PROGRAMS.filter((p) => p.devnet);
const notDeployed = PROGRAMS.filter((p) => !p.devnet);
const where = [
  onDevnet.length &&
    `${named(onDevnet)} ${onDevnet.length > 1 ? "are" : "is"} on Solana's test network (devnet) at the address shown.`,
  notDeployed.length &&
    `${named(notDeployed)} ${notDeployed.length > 1 ? "aren't" : "isn't"} deployed anywhere, and the address shown is the one ${
      notDeployed.length > 1 ? "they have" : "it has"
    } on a local validator.`,
  "Nothing is on mainnet.",
]
  .filter(Boolean)
  .join(" ");
const count = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight"][PROGRAMS.length] ?? PROGRAMS.length;
const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#0b0a0f">
  <meta name="color-scheme" content="dark">
  <title>Programs reference · Neuron docs</title>
  <meta name="description" content="Instructions, accounts, events and errors for the Neuron Network Solana programs, generated from their IDLs.">
  <link rel="icon" href="../favicon.png" type="image/png">
  <link rel="preconnect" href="https://api.fontshare.com">
  <link rel="preconnect" href="https://cdn.fontshare.com" crossorigin>
  <link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=satoshi@300,400,500,700&amp;display=swap">
  <link rel="stylesheet" href="../tokens.css">
  <link rel="stylesheet" href="../site.css">
  <link rel="stylesheet" href="docs.css">
</head>
<body class="docs">
  <!-- GENERATED by scripts/gen-program-reference.cjs from sdk/idl. Do not edit by hand. -->
  <div class="site-header" data-site-header data-root="../" data-current="docs" data-section="Docs"></div>
  <div class="docs__layout wrap">
    <aside class="docs__side" data-docs-nav></aside>
    <main class="docs__main prose" id="main">
      <p class="eyebrow">Build</p>
      <h1>Programs reference</h1>
      <p class="lead">Every instruction, account, event and error in the ${count} Solana programs, generated from their Anchor IDLs. ${where}</p>
      <div class="callout"><strong>Signers.</strong> Instructions marked <span class="flag">signer</span> need that key's signature. The fee payer can be anyone (a relayer), which is how assistant session keys never need SOL. In <code>neuron_allowance</code>, Anchor clients fill in <code>event_authority</code> and <code>program</code> automatically.</div>
${body}
    </main>
    <aside class="docs__toc" data-docs-toc></aside>
  </div>
  <div data-site-footer data-root="../"></div>
  <script src="../chrome.js"></script>
  <script src="docs.js" defer></script>
</body>
</html>
`;
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, page);
console.log(`wrote ${path.relative(root, out)} (${PROGRAMS.length} programs)`);
