// Neuron docs shell: header, sidebar, "on this page", prev/next, copy buttons.
// Pages are plain HTML; this file is the single source for navigation.
(() => {
  const PAGES = [
    { group: "Get started", items: [
      ["Overview", "index.html"],
      ["Quickstart", "quickstart.html"],
      ["How it works", "concepts.html"],
    ]},
    { group: "Build", items: [
      ["OpenHermit plugin", "openhermit.html"],
      ["TypeScript SDK", "sdk.html"],
      ["Programs reference", "programs.html"],
    ]},
    { group: "Neuron rollup", items: [
      ["Rollup & sol_infer", "rollup.html"],
    ]},
    { group: "Trust", items: [
      ["Security & trust model", "security.html"],
    ]},
  ];

  const here = location.pathname.split("/").pop() || "index.html";
  const flat = PAGES.flatMap((g) => g.items);
  const idx = flat.findIndex(([, href]) => href === here);

  const mark = `<svg class="brand__mark" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="5"/><circle cx="5" cy="7" r="2.5"/><circle cx="27" cy="7" r="2.5"/><circle cx="27" cy="25" r="2.5"/><circle cx="5" cy="25" r="2.5"/><path d="M7 8.5 12.5 13M25 8.5 19.5 13M25 23.5 19.5 19M7 23.5 12.5 19"/></svg>`;

  const header = document.querySelector("[data-docs-header]");
  if (header) {
    header.outerHTML = `
      <a class="skip" href="#main">Skip to content</a>
      <header class="nav">
        <div class="wrap nav__inner">
          <a class="brand" href="../index.html" aria-label="Neuron home">${mark}<span>Neuron</span><span class="brand__docs">Docs</span></a>
          <nav aria-label="Main"><ul class="nav__links">
            <li><a href="../index.html#how">Product</a></li>
            <li><a href="index.html" aria-current="page">Docs</a></li>
          </ul></nav>
          <a class="btn btn--small" href="../index.html#waitlist">Get early access</a>
        </div>
      </header>`;
  }

  const side = document.querySelector("[data-docs-nav]");
  if (side) {
    const groups = PAGES.map((g) => `
      <p class="docs__group">${g.group}</p>
      <ul>${g.items.map(([label, href]) => `<li><a href="${href}"${href === here ? ' aria-current="page"' : ""}>${label}</a></li>`).join("")}</ul>`).join("");
    const current = idx >= 0 ? flat[idx][0] : "Menu";
    side.innerHTML = `
      <details class="docs__menu" open>
        <summary>${current}</summary>
        <nav aria-label="Docs">${groups}</nav>
      </details>`;
    // Collapsed by default on small screens.
    if (window.matchMedia("(max-width: 959px)").matches) side.querySelector("details").removeAttribute("open");
  }

  const main = document.querySelector(".docs__main");
  const toc = document.querySelector("[data-docs-toc]");
  if (main && toc) {
    const heads = [...main.querySelectorAll("h2[id], h3[id]")];
    if (heads.length > 1) {
      toc.innerHTML = `<p class="docs__group">On this page</p><ul>${heads
        .map((h) => `<li class="toc--${h.tagName.toLowerCase()}"><a href="#${h.id}">${h.textContent}</a></li>`)
        .join("")}</ul>`;
    }
    // Anchor links on headings.
    heads.forEach((h) => {
      const a = document.createElement("a");
      a.className = "anchor";
      a.href = `#${h.id}`;
      a.setAttribute("aria-label", `Link to ${h.textContent}`);
      a.textContent = "#";
      h.append(a);
    });
  }

  if (main && idx >= 0) {
    const prev = flat[idx - 1];
    const next = flat[idx + 1];
    const nav = document.createElement("nav");
    nav.className = "pager";
    nav.setAttribute("aria-label", "Previous and next page");
    nav.innerHTML = `${prev ? `<a href="${prev[1]}"><span>Previous</span>${prev[0]}</a>` : "<span></span>"}${next ? `<a class="pager__next" href="${next[1]}"><span>Next</span>${next[0]}</a>` : ""}`;
    main.append(nav);
  }

  // Copy buttons on code blocks.
  document.querySelectorAll(".prose pre").forEach((pre) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy";
    button.textContent = "Copy";
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.innerText);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Select and copy";
      }
      setTimeout(() => (button.textContent = "Copy"), 1500);
    });
    pre.parentElement.classList.add("has-copy");
    pre.before(button);
  });
})();
