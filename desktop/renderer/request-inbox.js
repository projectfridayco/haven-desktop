(() => {
  const api = window.havenDesktop;
  const byId = id => document.getElementById("request-inbox-" + id);
  const dialog = byId("dialog");
  const trigger = byId("open");
  const status = byId("status");
  let busy = false;
  let pendingIds = new Set();
  let readIds = new Set();
  try { readIds = new Set(JSON.parse(localStorage.getItem("haven-read-original-requests") || "[]")); } catch {}
  function markRead() {
    for (const id of pendingIds) readIds.add(id);
    try { localStorage.setItem("haven-read-original-requests", JSON.stringify([...readIds].slice(-1000))); } catch {}
    byId("badge").hidden = true;
    document.dispatchEvent(new CustomEvent("haven:original-notifications-changed"));
    trigger.setAttribute("aria-label", "Original requests");
  }
  const pendingApproval = r => Boolean(r.shareId && !r.decidedByUserId && r.policyAtRequest !== "AUTOMATIC_CLOUD" &&
    ["PENDING", "QUEUED", "PHYSICAL_COPY", "READY"].includes(r.status));
  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function render(requests, workflow, workflowError) {
    const pending = requests.filter(r => Boolean(r.shareId));
    pendingIds = new Set(pending.map(r => r.id));
    if (dialog.open) markRead();
    const unread = pending.filter(r => !readIds.has(r.id));
    byId("badge").hidden = !unread.length;
    document.dispatchEvent(new CustomEvent("haven:original-notifications-changed"));
    trigger.setAttribute("aria-label", unread.length ? `Original requests, ${unread.length} unread` : "Original requests");
    const list = byId("list");
    list.replaceChildren();
    for (const r of requests) {
      const card = element("article", null, "request-inbox-card");
      card.append(element("strong", r.project?.name || "Project"));
      const waiting = pendingApproval(r);
      const sourceMissing = r.items.filter(i => !i.sourceFound && ["QUEUED", "UPLOADING"].includes(i.status)).length;
      const label = waiting ? "Needs your approval" : r.policyAtRequest === "AUTOMATIC_CLOUD" ? "Auto-approved" : sourceMissing ? "Waiting for matching source" :
        String(r.status).replaceAll("_", " ").toLowerCase();
      card.append(element("p", `${r.shareId ? "Shared gallery" : "Your request"} · ${label} · ${r.items.length} file(s)`));
      if (r.requestedByEmail) card.append(element("p", r.requestedByEmail));
      if (workflow) {
        const flow = element("details");
        flow.append(element("summary", `Workflow · ${workflow.name}`));
        const steps = element("ol", null, "event-workflow-steps");
        for (const type of workflow.steps) steps.append(element("li", window.havenWorkflowCatalog.actions[type]?.title || type));
        flow.append(steps);
        card.append(flow);
      }
      if (workflowError) card.append(element("p", workflowError, "workflow-status"));
      const details = element("details");
      details.append(element("summary", "Files"));
      for (const item of r.items) {
        const state = !item.sourceFound && ["QUEUED", "UPLOADING"].includes(item.status)
          ? "Waiting for matching source" : String(item.fulfillmentStage && item.status === "UPLOADING" ? item.fulfillmentStage : item.status).replaceAll("_", " ").toLowerCase();
        details.append(element("p", `${item.mediaFile?.originalFilename || "Media"} · ${state}`));
      }
      card.append(details);
      if (waiting) {
        const actions = element("div", null, "request-inbox-actions");
        for (const [label, decision] of [["Approve", "APPROVE"], ["Decline", "REJECT"]]) {
          const button = element("button", label, "secondary-button");
          button.type = "button";
          button.addEventListener("click", async () => {
            for (const control of actions.querySelectorAll("button")) control.disabled = true;
            try {
              await api.decideRequest(r.id, decision);
              await refresh(true);
            } catch (error) {
              status.textContent = error.message || "Could not save the decision.";
              for (const control of actions.querySelectorAll("button")) control.disabled = false;
            }
          });
          actions.append(button);
        }
        card.append(actions);
      }
      list.append(card);
    }
    document.dispatchEvent(new CustomEvent("haven:original-requests-loaded", { detail: requests }));
  }
  async function refresh(visible = false) {
    if (busy || !api?.requestInbox) return;
    busy = true;
    if (visible) status.textContent = "Loading requests…";
    try {
      const result = await api.requestInbox();
      render(result.requests || [], result.eventWorkflow, result.eventWorkflowError);
      if (visible || dialog.open) status.textContent = !result.connected ? "Connect to Haven Cloud to view requests." :
        result.requests.length ? "" : "No original requests yet.";
    } catch (error) {
      if (visible || dialog.open) status.textContent = error.message || "Could not load requests.";
    } finally { busy = false; }
  }
  trigger.addEventListener("click", () => { markRead(); if (!dialog.open) dialog.showModal(); void refresh(true); });
  byId("close").addEventListener("click", () => dialog.close());
  byId("refresh").addEventListener("click", () => void refresh(true));
  document.addEventListener("haven:refresh-original-requests", () => void refresh());
  document.addEventListener("haven:original-notifications-read", markRead);
  void refresh();
  setInterval(() => void refresh(), 30_000);
})();
