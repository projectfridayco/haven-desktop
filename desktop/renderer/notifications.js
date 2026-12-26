(() => {
  const api = window.havenDesktop;
  const byId = id => document.getElementById(id);
  const toggle = byId("notifications-toggle");
  const panel = byId("notifications-panel");
  const list = byId("notifications-reviews");
  const status = byId("notifications-status");
  let reviews = [];
  let originals = [];
  let selections = [];
  let busy = false;

  function updateBadge() {
    const originalsUnread = !byId("request-inbox-badge").hidden;
    const unread = selections.some(selection => selection.unread);
    toggle.setAttribute("aria-label", reviews.length || originalsUnread || unread ? "Notifications, new requests" : "Notifications");
  }
  function close() {
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  }
  function open() {
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    document.dispatchEvent(new CustomEvent("haven:original-notifications-read"));
    void api.readSelectionNotifications().then(() => {
      selections = selections.map(item => ({ ...item, unread: 0 }));
      updateBadge();
    }).catch(() => {});
    void refresh();
  }
  function render() {
    list.replaceChildren();
    for (const review of reviews) {
      const card = document.createElement("article");
      card.className = "notification-review";
      const title = document.createElement("strong");
      title.textContent = "Human review required";
      const description = document.createElement("p");
      description.textContent = `${review.label} · ${review.event.replaceAll("_", " ")} · Step ${review.stepIndex + 1}`;
      const actions = document.createElement("div");
      actions.className = "notification-review-actions";
      for (const [label, decision] of [["Approve", "APPROVE"], ["Decline", "DECLINE"]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = decision === "APPROVE" ? "primary-button" : "secondary-button";
        button.textContent = label;
        button.addEventListener("click", async () => {
          for (const control of actions.querySelectorAll("button")) control.disabled = true;
          try {
            await api.decideUniversalReview(review.id, decision);
            status.textContent = decision === "APPROVE" ? "Review approved." : "Review declined. Delivery remains paused.";
            await refresh(true);
          } catch (error) {
            status.textContent = error.message || "Could not save the decision.";
            for (const control of actions.querySelectorAll("button")) control.disabled = false;
          }
        });
        actions.append(button);
      }
      card.append(title, description, actions);
      list.append(card);
    }
    for (const request of originals) {
      const card = document.createElement("article");
      card.className = "notification-review";
      const title = document.createElement("strong");
      title.textContent = "Original request";
      const description = document.createElement("p");
      description.textContent = `${request.requestedByEmail || "Recipient"} · ${request.project?.name || "Project"} · ${request.items.length} file(s)`;
      const state = document.createElement("p");
      state.textContent = request.policyAtRequest === "AUTOMATIC_CLOUD" ? "Auto-approved" :
        String(request.status).replaceAll("_", " ").toLowerCase();
      card.append(title, description, state);
      list.append(card);
    }
    for (const selection of selections) {
      const card = document.createElement("article");
      card.className = "notification-review";
      const title = document.createElement("strong");
      title.textContent = "Selection confirmed";
      const description = document.createElement("p");
      description.textContent = `${selection.label} · ${selection.detail}`;
      card.append(title, description);
      list.append(card);
    }
    updateBadge();
  }
  async function refresh(force = false) {
    if (busy || !api?.listUniversalReviews) return;
    busy = true;
    try {
      const [result, selectionResult] = await Promise.all([api.listUniversalReviews(), api.listSelectionNotifications()]);
      if (force || JSON.stringify(result) !== JSON.stringify(reviews) || JSON.stringify(selectionResult) !== JSON.stringify(selections)) {
        reviews = result;
        selections = selectionResult;
        render();
      } else updateBadge();
    } catch (error) {
      if (!panel.hidden) status.textContent = error.message || "Could not load notifications.";
    } finally { busy = false; }
  }
  toggle.addEventListener("click", () => {
    status.textContent = "";
    if (panel.hidden) open(); else close();
  });
  byId("notifications-close").addEventListener("click", () => { close(); toggle.focus(); });
  byId("request-inbox-open").addEventListener("click", close);
  document.addEventListener("click", event => {
    if (!panel.hidden && !event.target.closest(".navbar-notifications")) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) { close(); toggle.focus(); }
  });
  document.addEventListener("haven:original-notifications-changed", updateBadge);
  document.addEventListener("haven:original-requests-loaded", event => {
    originals = event.detail.filter(request => request.shareId).slice(0, 10);
    render();
  });
  api?.onNotificationsChanged?.(shouldOpen => {
    if (shouldOpen) open();
    void refresh();
  });
  void refresh();
  setInterval(() => void refresh(), 30_000);
})();
