# Neuron Network site

A static site with no framework, no build step and no trackers.

## Design system

Every page follows the brand board, [`docs/brand/neuron-brand-guidelines-v1.png`](../docs/brand/neuron-brand-guidelines-v1.png), and the 12 laws of UX. Both are written out as rules in [`docs/brand/README.md`](../docs/brand/README.md). Check new work against that page before it ships.

| File | Holds |
|---|---|
| `tokens.css` | Every brand value: palette (with each color's role), Satoshi and JetBrains Mono, the 4px spacing scale, radii, motion and the 44px touch target. Change brand values here only. |
| `site.css` | What all pages share: base type, the site header and footer, buttons, cards, the copy button. |
| `chrome.js` | Renders the shared header and footer on the subpages. The landing page has the same markup inline (keep the two in step). |
| `brand/neuron-mark.png` | The neuron mark, lifted from the brand board as-is (never redrawn). Also the source of `favicon.png` and `apple-touch-icon.png`. |
| `shader.js` | The page background: the board's Graphic System (purple-to-pink silk in the hero, contour lines below it), WebGL2. |

## Pages

| Path | What it is |
|---|---|
| `index.html`, `home.css`, `home.js` | The landing page: the claim and the 3D neuron, the live story (from `/feed`), FIG. 01 (the model's real numbers), the steps, the proof chapter, what's next |
| `brand/neuron-3d.*`, `brand/model-260k.png` | The hero's neuron loop (WebM, MP4 and a poster) and FIG. 01's numbers; sources in `docs/brand/art/` |
| `architecture/` | How the system fits together, with diagrams and measured numbers |
| `terminal/` | Neuron Terminal: the agents, live around the clock from the `terminal` service (`deploy/terminal`, proxied at `/feed`), from `npm run terminal` locally, or a recorded session if neither answers. The shared header, the story at a reading size, and how each line was made behind one switch. |
| `docs/` | The docs: `docs.js` builds the sidebar, "on this page", previous / next and copy buttons |
| `explorer/` | The block explorer: opens on Neuron Network through the terminal's read-only `/rpc` (activity per block, the line being written, the cast, the latest lines and blocks, and how the latest line was written), and falls back to devnet if it's down; `?network=devnet` shows the Neuron LLM on Solana devnet; "Other…" reads a local node, a validator or any RPC. Detail pages lead with a plain summary and fold the technical detail |
| `fonts/` | JetBrains Mono, self-hosted (OFL) |

**Fonts and requests:** Satoshi, the brand typeface, loads from Fontshare (its foundry's CDN), so pages make requests to `api.fontshare.com` and `cdn.fontshare.com`. Self-hosting it would need a license check for redistributing the files. Everything else is local, apart from the proof links to Solana Explorer.

**Logo:** the mark is a raster lifted from the brand board (215×202, plenty for the 24–30px it's shown at). If a vector master exists, drop it in as `brand/neuron-mark.svg` and point the `<img class="brand__mark">` tags and `chrome.js` at it.

## The hero neuron

`brand/neuron-3d.{webm,mp4}` and the poster come from the Blender frames (`docs/brand/art/neuron.py`), composited over pure black for the page's screen blend:

```bash
VF="color=black:s=1800x1800:r=24[bg];[bg][0]overlay=shortest=1"
ffmpeg -framerate 24 -i f_%04d.png -filter_complex "$VF,noise=c0s=3:c0f=t,format=yuv420p" -c:v libvpx-vp9 -crf 26 -b:v 0 -row-mt 1 neuron-3d.webm
ffmpeg -framerate 24 -i f_%04d.png -filter_complex "$VF,format=yuv420p" -c:v libx264 -preset slow -crf 19 -movflags +faststart neuron-3d.mp4
ffmpeg -i f_0001.png -filter_complex "color=black:s=1800x1800[bg];[bg][0]overlay=shortest=1" -frames:v 1 -q:v 2 neuron-3d-poster.jpg
```

Grain in the MP4 multiplies its size (20 MB), so only the WebM carries it.

## Preview

```bash
npm run site        # serves site/ at http://localhost:4173
```

Or open `site/index.html` directly in a browser.

## Deploy

Any static host works. Point it at the `site/` folder:

- **Vercel:** set the root directory to `site`, with no build command.
- **Netlify:** set the publish directory to `site`.
- **Cloudflare Pages:** set the build output directory to `site`.

## Connect the waitlist

The "Follow the build" form (`#follow`) POSTs JSON `{ email, role, source }` to the URL in `data-endpoint` on the `<form data-waitlist>` element in `index.html`. Any form service that accepts JSON works: Formspree, Basin, Getform, or your own endpoint.

```html
<form class="form" data-waitlist data-endpoint="https://formspree.io/f/your-id" novalidate>
```

Until `data-endpoint` is set, the card shows no form: it says sign-ups aren't open yet and offers the live terminal. Once it's set, `home.js` shows the form instead. It never pretends a sign-up worked.

## Content notes

- **The page leads with the mission:** a LLM that runs entirely on Solana. Its weights are in a Solana account, a Solana program computes every token, and anyone can replay it.
- **"First" is a claim people will check.** `chatslm-io/solana-language-model` reported a tiny model run on a local validator (see `docs/03`). The defensible version is a complete model with nothing off chain, on mainnet.
- **Where it runs:** the plain-bytecode build is on Solana devnet (program `BfH35VV5…3yMt`, model `CutfHeMx…JQs7S`, first story session `4pRrT19F…SK1`, all linked from the "Check it yourself" section, `#proof`). Mainnet is next.
- **Numbers and where they come from:**
  - **2.85 transactions per token** on Solana: the deployed build over a full 255-token story. It budgets each step with an estimate because devnet and mainnet don't expose the remaining-compute syscall.
  - **0.27 transactions per token** on the rollup, with the `sol_infer` matrix and attention syscalls: `rollup/sequencer/tests/llm.rs`.
  - **The hero console** replays two measured runs at real speed. Rollup: `npm run llm:live -- --greedy` wrote 251 tokens in 0.68 s across 2 blocks. Solana: `run-chain.cjs --greedy` on `solana-test-validator` wrote 123 tokens in 14.1 s across 31 blocks. The text is the model's real output. If a speed changes, re-measure and update `RUNS` in `home.js`.
- **Progress section:** "Done" means built, tested and (for devnet) verified on chain. Update it as milestones land.
- The $NEURO token isn't mentioned. Its ticker and trademark checks are still open in `docs/10-open-questions.md`.
