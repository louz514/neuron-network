// Neuron landing page: hero demo, allowance controls, waitlist form. No dependencies.
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const money = (n) => `$${n.toFixed(2)}`;

  // ----- Hero demo (mirrors how neuron_allowance behaves) -----
  const demo = $(".demo");
  const state = { spent: 0.03, limit: 20, paused: false, answered: false };
  const left = $("[data-demo-left]");
  const bar = $("[data-demo-bar]");
  const feed = $("[data-demo-feed]");
  const status = $("[data-demo-status]");
  const pauseBtn = $("[data-demo-pause]");
  const foot = $(".demo__foot");

  const renderMeter = () => {
    const remaining = Math.max(0, state.limit - state.spent);
    left.textContent = `${money(remaining)} left of $${state.limit}`;
    bar.style.width = `${Math.min(100, (state.spent / state.limit) * 100)}%`;
  };

  const row = (html, extra = "") => {
    const li = document.createElement("li");
    li.className = `feed__item is-new ${extra}`.trim();
    li.innerHTML = html;
    return li;
  };

  const answer = (yes) => {
    if (state.paused || state.answered) return;
    state.answered = true;
    const ask = $("[data-demo-ask]");
    const next = yes
      ? row('<span class="feed__what">Booked flight to Toronto</span><span class="feed__cost">$274.00</span><span class="verified" title="Receipt anchored on Solana">Verified</span>')
      : row('<span class="feed__what">Skipped the $274 flight</span><span class="feed__cost">$0.00</span><span class="verified" title="Receipt anchored on Solana">Verified</span>');
    ask.replaceWith(next);
    // Owner-approved purchases don't use up the assistant's own weekly allowance.
    foot.textContent = yes
      ? "You approved it, so it didn't use the weekly allowance."
      : "Declined. Nothing was charged.";
  };

  $("[data-demo-yes]")?.addEventListener("click", () => answer(true));
  $("[data-demo-no]")?.addEventListener("click", () => answer(false));

  pauseBtn?.addEventListener("click", () => {
    state.paused = !state.paused;
    demo.classList.toggle("is-paused", state.paused);
    pauseBtn.setAttribute("aria-pressed", String(state.paused));
    pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    status.lastChild.textContent = state.paused ? "Paused by you" : "Working";
    demo.querySelectorAll(".ask button").forEach((b) => (b.disabled = state.paused));
    const existing = $(".feed__item--paused", feed);
    if (state.paused && !existing) {
      feed.append(row('<span class="feed__what">Paused. It can’t spend a cent until you resume.</span>', "feed__item--paused"));
    } else if (!state.paused && existing) {
      existing.remove();
    }
  });

  // ----- Allowance controls (drive the demo's meter) -----
  const range = $("[data-rule-range]");
  const amount = $("[data-rule-amount]");
  range?.addEventListener("input", () => {
    state.limit = Number(range.value);
    amount.textContent = `$${state.limit}`;
    renderMeter();
  });

  renderMeter();

  // ----- Waitlist -----
  const form = $("[data-waitlist]");
  const msg = $("[data-waitlist-msg]");
  const role = $("#role");

  document.querySelectorAll("[data-role-link]").forEach((a) =>
    a.addEventListener("click", () => {
      if (role) role.value = a.dataset.roleLink;
    })
  );

  const say = (text, kind) => {
    msg.textContent = text;
    msg.className = `form__msg ${kind ? `is-${kind}` : ""}`;
  };

  const field = (name) => form.elements.namedItem(name);

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = field("email").value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      say("Please enter a valid email address.", "error");
      field("email").focus();
      return;
    }
    const endpoint = form.dataset.endpoint;
    if (!endpoint) {
      // Not connected to a form service yet (see site/README.md). Never fake a sign-up.
      say("Sign-ups open soon. Please check back shortly.", "error");
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    say("Joining…");
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ email, role: field("role").value, source: "landing" }),
      });
      if (!res.ok) throw new Error(String(res.status));
      form.reset();
      say("You're on the list. We'll be in touch.", "ok");
    } catch {
      say("Something went wrong. Please try again.", "error");
    } finally {
      button.disabled = false;
    }
  });

  const year = $("[data-year]");
  if (year) year.textContent = String(new Date().getFullYear());
})();
