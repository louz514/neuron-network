// Neuron docs shell: sidebar, "on this page", prev/next, copy buttons.
// Pages are plain HTML; this file is the single source for navigation.
(() => {
  const PAGES = [
    { group: "Get started", items: [
      ["Overview", "./"],
      ["Quickstart", "quickstart.html"],
      ["How it works", "concepts.html"],
    ]},
    { group: "The model", items: [
      ["The language model", "llm.html"],
    ]},
    { group: "Build", items: [
      ["Agent plugin", "agent.html"],
      ["TypeScript SDK", "sdk.html"],
      ["Programs reference", "programs.html"],
    ]},
    { group: "Neuron Network", items: [
      ["Neuron Network (the rollup)", "rollup.html"],
    ]},
    { group: "Trust", items: [
      ["Security & trust model", "security.html"],
    ]},
  ];

  const file = location.pathname.split("/").pop();
  const here = !file || file === "index.html" ? "./" : file;
  const flat = PAGES.flatMap((g) => g.items);
  const idx = flat.findIndex(([, href]) => href === here);

  // The site header and footer come from ../chrome.js, shared with every other page.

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

  // Identifiers in table cells (neuron_settlement, challenge_window_slots) may break after an
  // underscore, so on phones a table fits by wrapping a name at a word, never mid-word.
  document.querySelectorAll(".prose td code").forEach((code) => {
    if (code.children.length || !code.textContent.includes("_")) return;
    const parts = code.textContent.split("_");
    code.textContent = "";
    parts.forEach((part, i) => {
      code.append(i < parts.length - 1 ? `${part}_` : part);
      if (i < parts.length - 1) code.append(document.createElement("wbr"));
    });
  });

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
