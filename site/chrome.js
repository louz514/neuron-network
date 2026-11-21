// Site header and footer for every page except the landing page, which carries the same
// markup inline so it paints without JavaScript (keep the two in step: index.html <header
// class="nav"> and <footer class="foot">). One definition here means the docs, explorer and
// architecture pages can't drift apart (Jakob's law: the same navigation everywhere).
//
// Usage, with paths relative to the site root:
//   <div class="site-header" data-site-header data-root="../" data-current="docs" data-section="Docs"></div>
//   <div data-site-footer data-root="../"></div>
//   <script src="../chrome.js"></script>   (before any script that looks for .nav)
(() => {
  const head = document.querySelector("[data-site-header]");
  const foot = document.querySelector("[data-site-footer]");
  const root = (head || foot)?.dataset.root ?? "";

  // Order of importance, the one action last (serial position); five links (Hick's law).
  const LINKS = [
    ["how", "How it works", "index.html#how"],
    ["runtimes", "Runtimes", "index.html#runtimes"],
    ["agents", "Agents", "index.html#agents"],
    ["architecture", "Architecture", "architecture/index.html"],
    ["docs", "Docs", "docs/index.html"],
  ];
  const FOOT_LINKS = [
    ["Terminal", "terminal/index.html"],
    ["Architecture", "architecture/index.html"],
    ["Docs", "docs/index.html"],
    ["Explorer", "explorer/index.html"],
  ];
  const mark = `<img class="brand__mark" src="${root}brand/neuron-mark.png" width="215" height="202" alt="">`;

  if (head) {
    const current = head.dataset.current || "";
    const section = head.dataset.section;
    head.outerHTML = `
      <a class="skip" href="#main">Skip to content</a>
      <header class="nav" data-nav>
        <div class="wrap nav__in">
          <a class="brand" href="${root}index.html" aria-label="Neuron Network home">${mark}<span>Neuron Network</span>${section ? `<span class="brand__sub">${section}</span>` : ""}</a>
          <button class="nav__toggle" type="button" aria-expanded="false" aria-controls="menu" data-nav-toggle>
            <span class="sr-only">Menu</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
          </button>
          <nav class="nav__menu" id="menu" aria-label="Main" data-nav-menu>
            ${LINKS.map(([key, label, href]) => `<a href="${root}${href}"${key === current ? ' aria-current="page"' : ""}>${label}</a>`).join("\n            ")}
            <a class="btn btn--outline btn--small" href="${root}index.html#follow">Follow the build</a>
          </nav>
        </div>
      </header>`;
  }

  if (foot) {
    foot.outerHTML = `
      <footer class="foot">
        <div class="wrap foot__in">
          <a class="brand brand--small" href="${root}index.html">${mark}Neuron Network</a>
          <nav class="foot__links" aria-label="Footer">
            ${FOOT_LINKS.map(([label, href]) => `<a href="${root}${href}">${label}</a>`).join("\n            ")}
          </nav>
          <p>&copy; ${new Date().getFullYear()} Neuron Network · In development</p>
        </div>
      </footer>`;
  }

  // Mobile menu: opens and closes at once (Doherty), closes on a link or Escape.
  const nav = document.querySelector("[data-nav]");
  const toggle = document.querySelector("[data-nav-toggle]");
  const menu = document.querySelector("[data-nav-menu]");
  if (!nav || !toggle || !menu) return;
  const setOpen = (open) => {
    nav.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => setOpen(!nav.classList.contains("is-open")));
  menu.addEventListener("click", (e) => {
    if (e.target.closest("a")) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && nav.classList.contains("is-open")) {
      setOpen(false);
      toggle.focus();
    }
  });
})();
