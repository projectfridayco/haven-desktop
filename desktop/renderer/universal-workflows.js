(function () {
  const api = window.havenDesktop;
  const { actions, events, validateEventWorkflow } = window.havenWorkflowCatalog;
  const element = id => document.getElementById(id);
  const listDialog = element("universal-workflows-dialog");
  const editor = element("universal-workflow-editor");
  const list = element("universal-workflows-list");
  const status = element("universal-workflows-status");
  const editorStatus = element("universal-editor-status");
  const name = element("universal-name");
  const eventSelect = element("universal-event");
  const actionSelect = element("universal-action");
  let current = null;
  let busy = false;
  let dirty = false;

  function button(label, callback, disabled = false) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "secondary-button";
    item.textContent = label;
    item.disabled = disabled;
    item.addEventListener("click", callback);
    return item;
  }
  function option(value, label) {
    const item = document.createElement("option");
    item.value = value;
    item.textContent = label;
    return item;
  }
  for (const [key, label] of Object.entries(events)) eventSelect.append(option(key, label));
  for (const [key, action] of Object.entries(actions)) if (action.kind === "action") actionSelect.append(option(key, action.title));

  async function refresh() {
    status.textContent = "Loading workflows…";
    list.replaceChildren();
    try {
      const workflows = await api.listUniversalWorkflows();
      status.textContent = workflows.length ? "" : "No universal workflows yet.";
      for (const workflow of workflows) {
        const card = document.createElement("article");
        card.className = "workflow-library-card";
        const copy = document.createElement("div");
        copy.className = "workflow-library-copy";
        const title = document.createElement("strong");
        title.textContent = workflow.name;
        const detail = document.createElement("small");
        detail.textContent = `${events[workflow.event]} · ${workflow.steps.length} actions`;
        copy.append(title, detail);
        const steps = document.createElement("ol");
        steps.className = "event-workflow-steps";
        for (const type of workflow.steps) {
          const step = document.createElement("li");
          step.textContent = actions[type]?.title || type;
          steps.append(step);
        }
        copy.append(steps);
        try { validateEventWorkflow(workflow.event, workflow); }
        catch (error) {
          const warning = document.createElement("small");
          warning.textContent = error.message;
          copy.append(warning);
        }
        const controls = document.createElement("div");
        controls.className = "workflow-library-actions";
        controls.append(button("Edit", () => openEditor(workflow)), button("Delete", async () => {
          if (busy || !window.confirm(`Delete “${workflow.name}”?`)) return;
          busy = true;
          try { await api.deleteUniversalWorkflow(workflow.id, workflow.revision); await refresh(); }
          catch (error) { status.textContent = error.message || "Could not delete workflow."; }
          finally { busy = false; }
        }));
        card.append(copy, controls);
        list.append(card);
      }
    } catch (error) { status.textContent = error.message || "Could not load workflows."; }
  }
  function openList() {
    if (!listDialog.open) listDialog.showModal();
    void refresh();
  }
  function renderSteps() {
    const container = element("universal-steps");
    container.replaceChildren();
    current.steps.forEach((type, index) => {
      const card = document.createElement("article");
      card.className = "workflow-library-card";
      const title = document.createElement("strong");
      title.textContent = `${index + 1}. ${actions[type].title}`;
      const controls = document.createElement("div");
      controls.className = "workflow-library-actions";
      const move = offset => {
        [current.steps[index], current.steps[index + offset]] = [current.steps[index + offset], current.steps[index]];
        dirty = true;
        renderSteps();
      };
      controls.append(button("↑", () => move(-1), index === 0), button("↓", () => move(1), index === current.steps.length - 1),
        button("Remove", () => { current.steps.splice(index, 1); dirty = true; renderSteps(); }));
      card.append(title, controls);
      container.append(card);
    });
  }
  function openEditor(workflow) {
    if (busy) return;
    current = workflow ? { ...workflow, steps: [...workflow.steps] } : { name: "", event: Object.keys(events)[0], steps: [] };
    dirty = false;
    name.value = current.name;
    eventSelect.value = current.event;
    editorStatus.textContent = "";
    element("universal-editor-title").textContent = workflow ? "Edit event workflow" : "Create event workflow";
    renderSteps();
    listDialog.close();
    editor.showModal();
  }
  function closeEditor() {
    if (busy || (dirty && !window.confirm("Discard unsaved changes?"))) return;
    editor.close();
    current = null;
    openList();
  }
  function backToLibrary() {
    listDialog.close();
    openWorkflowLibrary();
  }
  for (const toggle of document.querySelectorAll("[data-workflow-view]")) {
    toggle.addEventListener("click", () => {
      if (toggle.getAttribute("aria-pressed") === "true") return;
      if (toggle.dataset.workflowView === "event") {
        element("workflow-library-dialog").close();
        openList();
      } else backToLibrary();
    });
  }
  element("universal-workflows-close").addEventListener("click", () => listDialog.close());
  element("universal-workflow-create").addEventListener("click", () => openEditor(null));
  name.addEventListener("input", () => { dirty = true; });
  eventSelect.addEventListener("change", () => { dirty = true; });
  element("universal-add-action").addEventListener("click", () => {
    if (!current || current.steps.length >= 50) return;
    current.steps.push(actionSelect.value);
    dirty = true;
    renderSteps();
  });
  element("universal-editor-close").addEventListener("click", closeEditor);
  element("universal-editor-cancel").addEventListener("click", closeEditor);
  editor.addEventListener("cancel", event => { event.preventDefault(); closeEditor(); });
  element("universal-editor-save").addEventListener("click", async () => {
    if (!current || busy) return;
    if (!name.value.trim() || !current.steps.length) { editorStatus.textContent = "Enter a name and add at least one action."; return; }
    busy = true;
    const save = element("universal-editor-save");
    save.disabled = true;
    try {
      await api.saveUniversalWorkflow({ ...current, name: name.value.trim(), event: eventSelect.value });
      editor.close();
      current = null;
      openList();
    } catch (error) {
      const message = error.message || "Could not save workflow.";
      editorStatus.textContent = message.includes("No handler registered for 'desktop:save-universal-workflow'")
        ? "Studio Haven needs a full restart. Quit it from the system tray, reopen it, and save again. Your current edits are still in this window."
        : message;
    }
    finally { busy = false; save.disabled = false; }
  });
})();
