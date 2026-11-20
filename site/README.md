# Neuron landing page

A static, dependency-free site: `index.html`, `styles.css`, `main.js` and `favicon.svg`. It uses no framework, no build step, no web fonts, no trackers and no third-party requests.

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

The form POSTs JSON `{ email, role, source }` to the URL in `data-endpoint` on the `<form data-waitlist>` element in `index.html`. Any form service that accepts JSON works: Formspree, Basin, Getform, or your own endpoint.

```html
<form class="form" data-waitlist data-endpoint="https://formspree.io/f/your-id" novalidate>
```

Until `data-endpoint` is set, the form says sign-ups open soon. It never pretends a sign-up worked.

## Content notes

- The page is framed as **early access**. The consumer app, the card onramp and cash-out are planned, not built, and the footer says so.
- **Developer section claims** come from what's built and measured in this repo:
  - **0 SOL in agent keys:** the session key only signs.
  - **Under 1¢ per receipt batch:** one transaction, no new accounts.
  - **94× cheaper int8 matmul:** `rollup/sequencer/tests/sol_infer.rs`.
- The $NEURO token isn't mentioned. Its ticker and trademark checks are still open in `docs/10-open-questions.md`.
