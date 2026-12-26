const api = window.havenDesktop;
const projectList = document.querySelector("#project-list");
const albumList = document.querySelector("#album-list");
const mediaGrid = document.querySelector("#media-grid");
const jobList = document.querySelector("#job-list");
const errorMessage = document.querySelector("#error-message");
const noticeMessage = document.querySelector("#notice-message");
const projectsView = document.querySelector("#projects-view");
const projectDetailView = document.querySelector("#project-detail-view");
const connectionPanel = document.querySelector("#connection-panel");
const cullSourcesElement = document.querySelector("#cull-sources");
const cullStatusElement = document.querySelector("#cull-status");
const cullSummaryElement = document.querySelector("#cull-summary");
const cullRecommendationsElement = document.querySelector("#cull-recommendations");
const cullFilterBarElement = document.querySelector("#cull-filter-bar");
const colorSourcesElement = document.querySelector("#color-sources");
const colorItemsElement = document.querySelector("#color-items");
const colorFilterBarElement = document.querySelector("#color-filter-bar");
const colorStatusElement = document.querySelector("#color-status");
const colorExportStatusElement = document.querySelector("#color-export-status");
const editedCompressionStatusElement = document.querySelector("#edited-compression-status");
const folderCompressionStatusElement = document.querySelector("#folder-compression-status");
const workflowDialog = document.querySelector("#workflow-dialog");
const workflowStepsElement = document.querySelector("#workflow-steps");
const workflowStatusElement = document.querySelector("#workflow-status");
const workflowRuntimeElement = document.querySelector("#workflow-runtime");

let snapshot = null;
let projects = [];
let activeProject = null;
let activeAlbumId = null;
let activeCollection = null;
let albumTrail = [];
let detail = null;
let cloudSearchKey = "";
let cloudSearchReady = false;
let cloudSearchCheckedAt = 0;
let cloudSearchRequest = 0;
let cloudSearchResults = [];
let cloudSearchFilter = "";
let cloudSearchRun = 0;
let currentCullRun = null;
let currentCullSources = [];
let activeCullDirectory = null;
let cullDirectoryRunId = null;
let cullDirectoryRequest = 0;
let cullRefreshRequest = 0;
let cullDirectoryParent = null;
let cullPreviewObserver = null;
const cullPreviewCache = new Map();
const cullThumbnailQueue = [];
let cullThumbnailActive = 0;
let cullCoverRunId = null;
const cullFolderCoverIds = new Map();
let currentColorSources = [];
let currentColorItems = [];
let currentColorGroups = [];
let currentColorGrouping = null;
let activeColorGroup = null;
let colorGroupingRunId = null;
let colorExportRunId = null;
let editedCompressionRunId = null;
let folderCompressionRunId = null;
let folderCompressionProgress = null;
let pendingFolderImport = null;
let editedCompressionProgress = null;
let currentColorExport = null;
let currentColorPresets = [];
let colorPreviewTimer = null;
let colorPreviewRequest = 0;
let activeColorQueue = [];
let activeColorIndex = -1;
let colorRecipeDirty = false;
let colorZoom = 1;
let colorZoomPan = { x: 0, y: 0 };
let colorZoomDrag = null;
let colorHasMore = false;
let activeColorFilter = "all";
let colorThumbnailObserver = null;
const colorThumbnailCache = new Map();
const colorThumbnailQueue = [];
let colorThumbnailActive = false;
let activeColorItem = null;
let loadingDetail = false;
let projectsLoaded = false;
let loadingMoreMedia = false;
let mediaHasMore = false;
let pointerMode = "open";
let activeViewMode = "studio";
let activeStudioTab = "process";
let selectedMediaIds = new Set();
let viewerIndex = -1;
let viewerZoom = 1;
let viewerPan = { x: 0, y: 0 };
let currentWorkflow = null;
let currentWorkflowProjectId = null;
let workflowRuns = [];
let eventProcesses = [];
let currentWorkflowTemplateId = null;
let workflowEditorMode = "library";
let workflowEditorDirty = false;
let workflowSaving = false;

const workflowStorageKey = "haven-desktop-workflows-v1";
const workflowCatalog = window.havenWorkflowCatalog.actions;

function createDefaultWorkflow() {
  const stages = [
    ["trigger", "Project created", "Start this workflow when a new project is created."],
    ["watch", "Add watch folder", workflowCatalog.watch.description],
    ["organize", "Organize into albums", workflowCatalog.organize.description],
    ["delay", "Wait for folder stability", workflowCatalog.delay.description],
    ["cull", "Cull photos", workflowCatalog.cull.description],
    ["review", "Review selects", "Wait for a person to approve the selects before editing."],
    ["edit", "Automatic color", workflowCatalog.edit.description],
    ["review", "Review edits", "Wait for a person to approve the edited gallery."],
    ["compress", "Compress files", workflowCatalog.compress.description],
    ["index", "Index gallery", workflowCatalog.index.description],
    ["upload", "Upload to cloud", workflowCatalog.upload.description],
  ];
  return { name: "Project delivery", stages: stages.map(([type, title, description]) => ({ id: crypto.randomUUID(), type, title, description, enabled: true, ...(type === "delay" ? { delayMinutes: 5 } : {}) })) };
}

function readWorkflowMap() {
  try { return JSON.parse(localStorage.getItem(workflowStorageKey) || "{}"); } catch { return {}; }
}

function renderWorkflowSteps() {
  if (!currentWorkflow) return;
  workflowStepsElement.innerHTML = currentWorkflow.stages.map((stage, index) => {
    const item = workflowCatalog[stage.type] || workflowCatalog.custom;
    const isTrigger = stage.type === "trigger";
    const isPinned = isTrigger || stage.type === "watch" || stage.type === "organize";
    return '<article class="workflow-step ' + (stage.enabled ? "" : "is-disabled") + '" data-workflow-index="' + index + '">' +
      '<div class="workflow-step-rail"><span>' + (isTrigger ? "✳" : item.icon) + '</span>' + (index < currentWorkflow.stages.length - 1 ? '<i></i>' : '') + '</div>' +
      '<div class="workflow-step-fields"><div class="workflow-step-top"><label>Step ' + String(index + 1).padStart(2, "0") + '<input data-workflow-field="title" value="' + escapeHtml(stage.title) + '" maxlength="52" ' + (isTrigger ? "readonly" : "") + ' /></label><label class="workflow-enabled"><input data-workflow-enabled type="checkbox" ' + (stage.enabled ? "checked" : "") + ' ' + (isTrigger || stage.type === "watch" ? "disabled" : "") + ' /> Active</label></div>' +
      '<label class="workflow-description-label">What happens<textarea data-workflow-field="description" rows="2" maxlength="220">' + escapeHtml(stage.description) + '</textarea></label>' +
      (stage.type === "delay" ? '<label class="workflow-delay-label">Wait until no media has arrived for (minutes)<input type="number" min="1" max="1440" step="1" data-workflow-field="delayMinutes" value="' + escapeHtml(stage.delayMinutes || 5) + '" /></label>' : '') +
      '<div class="workflow-step-actions"><button type="button" data-workflow-action="up" ' + (index <= 1 || isPinned ? "disabled" : "") + '>↑ Move up</button><button type="button" data-workflow-action="down" ' + (index >= currentWorkflow.stages.length - 1 || isPinned ? "disabled" : "") + '>↓ Move down</button><button type="button" data-workflow-action="remove" ' + (isTrigger || stage.type === "watch" ? "disabled" : "") + '>Remove</button></div></div></article>';
  }).join("");
}

const workflowLibraryKey = "haven-desktop-workflow-library-v1";
function cloneWorkflow(workflow) { return JSON.parse(JSON.stringify(workflow)); }
function workflowFingerprint(workflow) {
  return JSON.stringify([workflow.name, (workflow.stages || []).map((stage) => [
    stage.type, stage.title, stage.description, stage.enabled !== false,
    stage.type === "delay" ? Number(stage.delayMinutes) || 5 : null,
  ])]);
}
function readWorkflowLibrary() {
  let library;
  try { library = JSON.parse(localStorage.getItem(workflowLibraryKey) || "null"); } catch { library = null; }
  if (!library || !Array.isArray(library.templates) || !Array.isArray(library.importedProjects)) {
    library = { templates: [], importedProjects: [] };
  }
  const legacy = readWorkflowMap();
  const sources = { ...legacy };
  for (const run of workflowRuns) if (run.workflow) sources[run.projectId] = run.workflow;
  let changed = false;
  for (const [projectId, workflow] of Object.entries(sources)) {
    if (library.importedProjects.includes(projectId) || !workflow || !Array.isArray(workflow.stages)) continue;
    const fingerprint = workflowFingerprint(workflow);
    if (!library.templates.some((item) => workflowFingerprint(item) === fingerprint)) {
      library.templates.push({ ...cloneWorkflow(workflow), id: crypto.randomUUID() });
    }
    library.importedProjects.push(projectId);
    changed = true;
  }
  if (!library.templates.length) {
    library.templates.push({ ...createDefaultWorkflow(), id: crypto.randomUUID() });
    changed = true;
  }
  if (changed) writeWorkflowLibrary(library);
  return library;
}
function writeWorkflowLibrary(library) {
  localStorage.setItem(workflowLibraryKey, JSON.stringify(library));
}
function renderWorkflowLibrary() {
  const library = readWorkflowLibrary();
  document.querySelector("#workflow-library-list").innerHTML = library.templates.map((workflow) => {
    const steps = workflow.stages.filter((stage) => stage.enabled !== false);
    return '<article class="workflow-library-card"><span class="workflow-library-dot" aria-hidden="true"></span>' +
      '<div class="workflow-library-copy"><strong>' + escapeHtml(workflow.name) +
      '</strong><small>' + steps.length + (steps.length === 1 ? ' enabled step' : ' enabled steps') +
      '</small></div><div class="workflow-library-actions"><button type="button" class="secondary-button" data-workflow-edit="' +
      escapeHtml(workflow.id) + '">Edit</button><button type="button" class="secondary-button" data-workflow-copy="' +
      escapeHtml(workflow.id) + '">Duplicate</button></div></article>';
  }).join("");
}
function openWorkflowLibrary() {
  renderWorkflowLibrary();
  document.querySelector("#workflow-library-dialog").showModal();
}
function openWorkflowEditor(workflow, { templateId = null, projectId = null } = {}) {
  currentWorkflow = cloneWorkflow(workflow);
  currentWorkflowTemplateId = templateId;
  currentWorkflowProjectId = projectId;
  workflowEditorMode = projectId ? "project" : "library";
  workflowEditorDirty = false;
  workflowSaving = false;
  document.querySelector("#workflow-editor-title").textContent = projectId ? "Project workflow" : templateId ? "Edit workflow" : "Create workflow";
  document.querySelector("#workflow-editor-copy").textContent = projectId
    ? "Set the workflow for this project before its watch folder is added."
    : "Arrange the steps and review points for this reusable workflow. Changes apply to future assignments.";
  document.querySelector("#workflow-editor-back").textContent = projectId ? "Cancel" : "Back to workflows";
  document.querySelector("#project-workflow-template-field").hidden = !projectId;
  if (projectId) {
    const select = document.querySelector("#project-workflow-template");
    select.innerHTML = '<option value="">Choose a workflow</option>' + readWorkflowLibrary().templates.map((item) =>
      '<option value="' + escapeHtml(item.id) + '">' + escapeHtml(item.name) + '</option>'
    ).join("");
    select.value = "";
  }
  document.querySelector("#workflow-name").value = currentWorkflow.name || "Project delivery";
  workflowStatusElement.textContent = "Enabled steps run in order. Review and custom steps wait for you.";
  renderWorkflowSteps();
  const list = document.querySelector("#workflow-library-dialog");
  if (list.open) list.close();
  workflowDialog.showModal();
}
function returnFromWorkflowEditor() {
  if (workflowSaving) return;
  if (workflowEditorDirty && !window.confirm("Discard unsaved workflow changes?")) return;
  const returnToLibrary = workflowEditorMode === "library";
  workflowDialog.close();
  if (returnToLibrary) openWorkflowLibrary();
}
document.querySelector("#workflow-create").addEventListener("click", () => {
  const starter = createDefaultWorkflow();
  starter.name = "New workflow";
  starter.stages = starter.stages.filter((stage) => ["trigger", "watch", "organize"].includes(stage.type));
  openWorkflowEditor(starter);
});
document.querySelector("#workflow-library-list").addEventListener("click", (event) => {
  const edit = event.target.closest("[data-workflow-edit]");
  const copy = event.target.closest("[data-workflow-copy]");
  const id = edit?.dataset.workflowEdit || copy?.dataset.workflowCopy;
  if (!id) return;
  const library = readWorkflowLibrary();
  const workflow = library.templates.find((item) => item.id === id);
  if (!workflow) return;
  if (edit) openWorkflowEditor(workflow, { templateId: id });
  else {
    const duplicate = { ...cloneWorkflow(workflow), id: crypto.randomUUID(), name: (workflow.name + " copy").slice(0, 48) };
    duplicate.stages = duplicate.stages.map((stage) => ({ ...stage, id: crypto.randomUUID() }));
    library.templates.push(duplicate);
    writeWorkflowLibrary(library);
    renderWorkflowLibrary();
  }
});
document.querySelector("#workflow-editor-back").addEventListener("click", returnFromWorkflowEditor);
workflowDialog.querySelector(".dialog-close").addEventListener("click", returnFromWorkflowEditor);
workflowDialog.addEventListener("cancel", (event) => { event.preventDefault(); returnFromWorkflowEditor(); });
document.querySelector("#project-workflow-template").addEventListener("change", (event) => {
  const workflow = readWorkflowLibrary().templates.find((item) => item.id === event.currentTarget.value);
  if (!workflow || workflowEditorMode !== "project") return;
  currentWorkflow = { name: workflow.name, stages: workflow.stages.map((stage) => ({ ...stage, id: crypto.randomUUID() })) };
  document.querySelector("#workflow-name").value = currentWorkflow.name;
  workflowEditorDirty = true;
  workflowStatusElement.textContent = "Workflow loaded. Save to assign it to this project.";
  renderWorkflowSteps();
});
document.querySelector("#project-workflow-edit").addEventListener("click", () => {
  if (!activeProject) return;
  const run = workflowRuns.find((item) => item.projectId === activeProject.id);
  if (run && run.state !== "awaiting_folder") {
    const copy = cloneWorkflow(run.workflow);
    copy.name = ((copy.name || "Project workflow") + " copy").slice(0, 48);
    openWorkflowEditor(copy);
    document.querySelector("#workflow-editor-title").textContent = "Save a workflow copy";
    return;
  }
  openWorkflowEditor(run?.workflow || createDefaultWorkflow(), { projectId: activeProject.id });
});

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = !message;
  noticeMessage.hidden = true;
}

function showNotice(message) {
  noticeMessage.textContent = message;
  noticeMessage.hidden = !message;
  errorMessage.hidden = true;
}

function renderSnapshot(nextSnapshot) {
  const inventoryChanged = snapshot && nextSnapshot.localScanRevision !== snapshot.localScanRevision;
  const foldersChanged = snapshot && JSON.stringify(nextSnapshot.folders) !== JSON.stringify(snapshot.folders);
  snapshot = nextSnapshot;
  if ((inventoryChanged || foldersChanged) && activeProject) {
    void refreshCullPanel();
    void refreshColorPanel();
  }
  const connected = Boolean(snapshot.cloudConnected);
  if (!connected) projectsLoaded = false;
  const watchStatus = document.querySelector("#watch-status");
  watchStatus.textContent = snapshot.paused ? "Watching paused" : connected ? "" : "Connect to Haven Cloud";
  watchStatus.hidden = connected && !snapshot.paused;
  document.querySelector("#cloud-state").textContent = connected ? "DEVICE ENROLLED" : "LOCAL ONLY";
  document.querySelector("#cloud-state").classList.toggle("is-connected", connected);
  connectionPanel.hidden = (connected || activeViewMode === "archive") && !connectionPanel.dataset.open;
  document.querySelector("#cloud-form").hidden = connected;
  document.querySelector("#connection-instructions").textContent = connected
    ? `This computer is enrolled as ${snapshot.deviceName || "this desktop"}. Manage the local connection below.`
    : "Sign in to Haven in your browser, then choose a workspace to add this computer. Your device credential stays on this computer.";
  document.querySelector("#connected-device-controls").hidden = !connected;
  if (!document.querySelector("#cloud-url").value) document.querySelector("#cloud-url").value = snapshot.cloudBaseUrl || "";
  if (!document.querySelector("#device-name").value) document.querySelector("#device-name").value = snapshot.deviceName || "";
  document.querySelector("#pair-device").disabled = snapshot.pairingPending;
  document.querySelector("#pair-device").textContent = snapshot.pairingPending ? "Waiting for browser approval…" : "Sign in and add device";
  const pairingMessage = document.querySelector("#pairing-message");
  pairingMessage.hidden = !snapshot.pairingPending && !["expired", "revoked"].includes(snapshot.pairingStatus);
  pairingMessage.textContent = snapshot.pairingPending
    ? "Finish signing in and approve this computer in your browser. This request expires after 10 minutes."
    : snapshot.pairingStatus === "expired" ? "The pairing request expired. Start again to get a new sign-in request."
      : snapshot.pairingStatus === "revoked" ? "This desktop was revoked. You can enroll it again when ready." : "";
  document.querySelector("#create-project-open").disabled = !connected;
  document.querySelector("#empty-create-project").disabled = !connected;
  projects = Array.isArray(snapshot.projects) ? snapshot.projects : projects;
  workflowRuns = Array.isArray(snapshot.workflowRuns) ? snapshot.workflowRuns : [];
  eventProcesses = Array.isArray(snapshot.eventProcesses) ? snapshot.eventProcesses : [];
  queueMicrotask(maybePromptNewWorkflowBatch);
  document.querySelector("#workflow-open-projects").disabled = false;
  renderCompletionTray();
  renderProjects();
  if (connected && !projectsLoaded) {
    projectsLoaded = true;
    queueMicrotask(() => void refreshProjects().catch((error) => {
      projectsLoaded = false;
      showError(error.message || "Could not load Haven projects.");
    }));
  }
  if (activeProject && detail) {
    renderProgress();
    renderProjectFolders();
    renderWorkflowRuntime();
  }
}

document.querySelector("#project-completion").addEventListener("click", async (event) => {
  if (!activeProject) return;
  const projectId = activeProject.id;
  const complete = !(snapshot?.completedProjects || []).includes(projectId);
  if (!window.confirm(complete
    ? "Mark this project complete and restore its sorted originals to their previous folders?"
    : "Reopen this project for original sorting?")) return;
  const button = event.currentTarget;
  button.disabled = true;
  try { renderSnapshot(await api.setProjectCompleted(projectId, complete)); showError(""); renderWorkspaceMode(); }
  catch (error) { showError(error.message || "Could not update project completion."); }
  finally { button.disabled = false; }
});

function renderWorkflowRuntime() {
  const run = workflowRuns.find((item) => item.projectId === activeProject?.id);
  renderWorkflowProcess(run);
  renderEventProcesses();
  workflowRuntimeElement.hidden = !run;
  if (!run) return;
  const stage = run.workflow?.stages?.[run.stageIndex];
  const title = ({ awaiting_folder: "Add a local watch folder", awaiting_photos: "Waiting for photos", waiting_new_photos: "Waiting for new photos to settle", confirm_new_batch: "Process new photos?", culling: stage?.title || "Cull in progress", auto_color: stage?.title || "Automatic color correction", color_interrupted: "Automatic color interrupted", waiting_review: "Waiting for human review", waiting_custom: stage?.title || "Waiting for you", waiting_delay: stage?.title || "Waiting for folder stability", delivering: "Delivering to Haven Cloud", completed: "Workflow complete", finished_without_delivery: "Workflow steps complete", failed: "Workflow needs attention" })[run.state] || stage?.title || "Workflow";
  let copy = stage?.description || "";
  if (run.state === "awaiting_folder") copy = "Choose a local watch folder to begin this workflow.";
  else if (run.state === "awaiting_photos") copy = "Waiting for media to finish copying and become ready.";
  else if (run.state === "waiting_new_photos") copy = "New photos were detected. Waiting until the watch folder stops receiving files.";
  else if (run.state === "confirm_new_batch") copy = String(run.newPhotoCount || 0) + " new or changed photos found. Run the workflow on these photos?";
  else if (run.state === "culling") copy = "Cull is analyzing the watched project photos.";
  else if (run.state === "auto_color") copy = `Applying automatic color correction · ${run.progressDone || 0} of ${run.progressTotal || 0} photos.`;
  else if (run.state === "color_interrupted") copy = "Haven closed before automatic color finished. Resume the step or skip it to continue.";
  else if (run.state === "waiting_review") copy = stage?.description || "Review this stage in Studio, then approve to continue.";
  else if (run.state === "waiting_custom") copy = stage?.description || "Complete this custom step, then continue.";
  else if (run.state === "waiting_delay") {
    const minutes = Math.max(1, Number(stage?.delayMinutes) || 5);
    const remaining = Math.max(0, minutes * 60_000 - (Date.now() - (run.lastActivityAt || Date.now())));
    copy = `Waiting for ${minutes} minutes without incoming media · about ${Math.ceil(remaining / 60_000)} min remaining.`;
  } else if (run.state === "delivering") copy = "Compression, indexing, and cloud upload are running.";
  else if (run.state === "completed") copy = "Workflow delivery is complete.";
  else if (run.state === "finished_without_delivery") copy = "All enabled steps are complete. Delivery steps are disabled.";
  else if (run.state === "failed") copy = run.error || "A workflow stage needs attention.";
  document.querySelector("#workflow-runtime-title").textContent = title;
  document.querySelector("#workflow-runtime-copy").textContent = copy;
  const primary = document.querySelector("#workflow-runtime-action");
  const secondary = document.querySelector("#workflow-runtime-secondary");
  primary.hidden = false; secondary.hidden = true;
  if (run.state === "awaiting_folder") { primary.textContent = "＋ Choose local watch folder"; primary.dataset.action = "folder"; }
  else if (run.state === "confirm_new_batch") { primary.textContent = "Process new photos"; primary.dataset.action = "process-new-batch"; secondary.hidden = false; secondary.textContent = "Skip this set"; secondary.dataset.action = "skip-new-batch"; }
  else if (run.state === "color_interrupted") { primary.textContent = "Resume color"; primary.dataset.action = "resume-color"; secondary.hidden = false; secondary.textContent = "Skip color"; secondary.dataset.action = "skip-color"; }
  else if (run.state === "waiting_review") { primary.textContent = "Open Studio review"; primary.dataset.action = "open-review"; secondary.hidden = false; secondary.textContent = "Approve and continue"; secondary.dataset.action = "continue"; }
  else if (run.state === "waiting_custom") { primary.textContent = "Mark step complete"; primary.dataset.action = "continue"; }
  else { primary.hidden = true; }
}

function renderEventProcesses() {
  const section = document.querySelector("#event-processes");
  const list = document.querySelector("#event-process-list");
  const entries = eventProcesses.filter(entry => entry.projectId === activeProject?.id);
  section.hidden = !entries.length;
  const titles = { original_requested: "Non compressed media request", selection_confirmed: "Selection confirmed" };
  const stepTitles = { request_approval: "Recipient request approval", review: "Human review", retrieve_original: "Non compressed media retrieval", upload: "Cloud upload", retrieve_raw: "Original source retrieval" };
  const stateLabels = { request_approval: "Needs approval", review: "Human review", waiting_source: "Waiting for source", running: "In progress", completed: "Completed", declined: "Declined", attention: "Needs attention" };
  list.innerHTML = entries.map(entry => {
    const steps = entry.steps.map((step, index) => {
      const done = entry.state === "completed" || index < entry.stepIndex;
      const current = index === entry.stepIndex && !done;
      const state = done ? "completed" : current ? (["review", "request_approval"].includes(entry.state) ? "review" : entry.state === "declined" || entry.state === "attention" ? "failed" : "active") : "upcoming";
      return '<div class="process-step is-' + state + '"><span class="process-step-mark">' + (done ? "✓" : current ? "●" : "·") +
        '</span><span class="process-step-copy"><strong>' + escapeHtml(stepTitles[step] || workflowCatalog[step]?.title || step) +
        '</strong></span><span class="process-step-status">' + escapeHtml(done ? "Completed" : current ? stateLabels[entry.state] || "In progress" : "Up next") + '</span></div>';
    }).join("");
    const action = entry.state === "request_approval" && entry.requestId ? "request" : entry.state === "review" && entry.reviewId ? "review" : "";
    const buttons = (entry.event === "selection_confirmed" && entry.state === "completed" && (snapshot?.sortedSelections || []).includes(entry.identity)
        ? ' <button type="button" class="secondary-button" data-event-action="open-sorted">Open sorted folder</button>'
        : entry.event === "selection_confirmed" && entry.state === "completed" && !(snapshot?.completedProjects || []).includes(entry.projectId) && !(snapshot?.closingProjects || []).includes(entry.projectId)
          ? ' <button type="button" class="secondary-button" data-event-action="organize">Organize originals</button>' : "") +
      (entry.event === "selection_confirmed" && entry.state === "attention"
        ? ' <button type="button" class="primary-button" data-event-action="retry">Retry</button>' : "") +
      (entry.event === "selection_confirmed" && entry.state === "waiting_source" && entry.detail?.includes("RAW not linked")
        ? ' <button type="button" class="secondary-button" data-event-action="raw-links">Review RAW links</button>' : "") +
      (action ? '<button type="button" class="primary-button" data-event-action="' + action + '-approve">Approve</button> <button type="button" class="secondary-button" data-event-action="' + action + '-decline">Decline</button>' : "");
    return '<article class="event-process-card"><div class="event-process-heading"><div><strong>' + escapeHtml(titles[entry.event] || entry.event) +
      '</strong><p>' + escapeHtml(entry.label) + ' · ' + escapeHtml(entry.detail || "") + '</p></div><span class="local-badge">' +
      escapeHtml(stateLabels[entry.state] || entry.state) + '</span></div><div class="process-steps">' + steps +
      '</div><div class="event-process-actions" data-event="' + escapeHtml(entry.event) + '" data-identity="' + escapeHtml(entry.identity) + '" data-review-id="' + escapeHtml(entry.reviewId || "") +
      '" data-request-id="' + escapeHtml(entry.requestId || "") + '">' + buttons + '</div></article>';
  }).join("");
}

document.querySelector("#event-process-list").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-event-action]");
  if (!button) return;
  const data = button.closest(".event-process-actions").dataset;
  button.disabled = true;
  try {
    const action = button.dataset.eventAction;
    if (action === "master") {
      showError("");
      activeViewMode = "archive";
      renderWorkspaceMode();
      document.dispatchEvent(new CustomEvent("haven:archive-context", { detail: { type: data.event, identity: data.identity, variant: action } }));
      return;
    }
    else if (action === "retry") { await api.retrySelection(data.identity); showError(""); }
    else if (action === "organize") { await api.organizeSelection(data.identity); showError(""); }
    else if (action === "open-sorted") { await api.openSortedSelection(data.identity); showError(""); }
    else if (action === "raw-links") { await openRawLinkReview(data.identity); return; }
    else if (action.startsWith("review-")) await api.decideUniversalReview(data.reviewId, action === "review-approve" ? "APPROVE" : "DECLINE");
    else if (action.startsWith("request-")) await api.decideRequest(data.requestId, action === "request-approve" ? "APPROVE" : "REJECT");
    renderSnapshot(await api.getSnapshot());
  } catch (error) { showError(error.message || "Could not update this workflow."); }
  finally { button.disabled = false; }
});

let rawReviewIdentity = null;
async function openRawLinkReview(identity) {
  const dialog = document.querySelector("#raw-link-dialog");
  rawReviewIdentity = identity;
  await renderRawLinkReview();
  if (!dialog.open) dialog.showModal();
}
async function renderRawLinkReview() {
  const list = document.querySelector("#raw-link-list"), status = document.querySelector("#raw-link-status");
  const identity = rawReviewIdentity;
  const photos = await api.rawLinkReview(identity);
  list.replaceChildren();
  status.textContent = photos.length ? "" : "All photos have RAW links.";
  for (const photo of photos) {
    const row = document.createElement("div");
    row.className = "raw-link-row";
    const image = document.createElement("img");
    image.alt = "";
    image.hidden = true;
    if (typeof photo.previewUrl === "string" && photo.previewUrl.startsWith("https://")) {
      image.src = photo.previewUrl;
      image.hidden = false;
    } else if (/^[a-f0-9]{64}$/i.test(photo.sha256 || "")) {
      void api.previewEventSource("selection_confirmed", identity, photo.sha256).then(url => { image.src = url; image.hidden = false; }).catch(() => {});
    }
    const name = document.createElement("span");
    name.textContent = photo.filename;
    const choose = document.createElement("button");
    choose.type = "button";
    choose.className = "secondary-button";
    choose.textContent = "Choose RAW";
    choose.addEventListener("click", async () => {
      choose.disabled = true;
      try {
        if (await api.chooseRawLink(identity, photo.id)) await renderRawLinkReview();
        else choose.disabled = false;
      } catch (error) { status.textContent = error.message || "Could not link this RAW."; choose.disabled = false; }
    });
    row.append(image, name, choose);
    list.append(row);
  }
}

function renderWorkflowProcess(run = workflowRuns.find((item) => item.projectId === activeProject?.id)) {
  renderProcessWatchedFolders();
  const summary = document.querySelector("#process-summary");
  const label = document.querySelector("#process-progress-label");
  const stepsElement = document.querySelector("#process-steps");
  if (!summary || !label || !stepsElement) return;
  if (!run) {
    label.textContent = "NO WORKFLOW";
    summary.textContent = "No workflow is assigned to this project. Choose one when creating a project to track its steps here.";
    stepsElement.innerHTML = "";
    return;
  }
  const stages = Array.isArray(run.workflow?.stages) ? run.workflow.stages : [];
  const enabled = stages.map((stage, index) => ({ ...stage, index })).filter((stage) => stage.enabled !== false);
  if (!enabled.length) {
    label.textContent = "0%";
    summary.textContent = "This workflow has no active steps.";
    stepsElement.innerHTML = "";
    return;
  }
  const completedStates = new Set(["completed", "finished_without_delivery"]);
  let completed = 0;
  const fractions = [];
  const rows = enabled.map((stage) => {
    let state = "upcoming";
    let status = "Up next";
    if (stage.type === "trigger") { state = "completed"; status = "Completed"; }
    else if (stage.type === "watch") {
      state = run.folderId ? "completed" : run.state === "awaiting_folder" ? "active" : "upcoming";
      status = state === "completed" ? "Completed" : state === "active" ? "Add watch folder" : "Up next";
    } else if (stage.type === "organize" && run.folderId) { state = "completed"; status = "Completed"; }
    else if (stage.index < (run.stageIndex || 0) || completedStates.has(run.state)) { state = "completed"; status = "Completed"; }
    else if (["failed", "color_interrupted"].includes(run.state) && stage.index === run.stageIndex) { state = "failed"; status = "Needs attention"; }
    else if (run.state === "waiting_review" && stage.index === run.stageIndex) { state = "review"; status = "Human review"; }
    else if (run.state === "waiting_custom" && stage.index === run.stageIndex) { state = "review"; status = "Waiting for you"; }
    else if (run.state === "waiting_delay" && stage.index === run.stageIndex) { state = "active"; status = "Waiting for stable folder"; }
    else if (run.state === "awaiting_photos" && stage.index === run.stageIndex) { state = "active"; status = "Waiting for photos"; }
    else if (["culling", "auto_color", "delivering"].includes(run.state) && (
      stage.index === run.stageIndex || run.state === "delivering" && ["compress", "index", "upload"].includes(stage.type)
    )) { state = "active"; status = "In progress"; }
    const progress = run.stageProgress?.[stage.type];
    if (state === "active" && progress?.total > 0) {
      const done = Math.max(0, Math.min(progress.total, Number(progress.done) || 0));
      status = `${done.toLocaleString()} of ${Number(progress.total).toLocaleString()} photos`;
      if (run.state === "delivering" && done === progress.total) { state = "completed"; status = "Completed"; }
    }
    if (state === "completed") completed++;
    fractions.push(state === "completed" ? 1 : state === "active" && progress?.total > 0
      ? Math.max(0, Math.min(1, (Number(progress.done) || 0) / progress.total)) : 0);
    const mark = state === "completed" ? "✓" : state === "active" ? "…" : state === "failed" ? "!" : state === "review" ? "●" : String(enabled.indexOf(stage) + 1).padStart(2, "0");
    return '<article class="process-step is-' + state + '"><span class="process-step-mark" aria-hidden="true">' + mark + '</span><span class="process-step-copy"><strong>' + escapeHtml(stage.title || workflowCatalog[stage.type]?.title || "Workflow step") + '</strong><small>' + escapeHtml(stage.description || "") + '</small></span><span class="process-step-status">' + escapeHtml(status) + '</span></article>';
  }).join("");
  const percent = completed === enabled.length ? 100 : Math.min(99, Math.floor(fractions.reduce((sum, value) => sum + value, 0) / enabled.length * 100));
  label.textContent = percent + "% COMPLETE";
  summary.textContent = completed + " of " + enabled.length + " enabled steps complete" + (completed === enabled.length ? "." : " · " + (enabled.length - completed) + " remaining.");
  const segments = fractions.map((fraction) => '<i><b></b></i>').join("");
  stepsElement.innerHTML = '<div class="process-progress-track" role="progressbar" aria-label="Workflow completion" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '">' + segments + '</div>' + rows;
  stepsElement.querySelectorAll(".process-progress-track i b").forEach((segment, index) => { segment.style.width = `${fractions[index] * 100}%`; });
}

function renderProcessWatchedFolders() {
  const container = document.querySelector("#process-watched-folders");
  if (!container) return;
  const folders = (snapshot?.folders || []).filter((folder) => folder.projectId === activeProject?.id);
  container.innerHTML = folders.length ? folders.map((folder) =>
    '<div class="folder-row"><span class="folder-icon" aria-hidden="true">▱</span><span class="folder-details"><strong>' +
    escapeHtml(folder.path.split(/[\\/]/).filter(Boolean).at(-1) || folder.path) + '</strong><small title="' + escapeHtml(folder.path) + '">' +
    escapeHtml(folder.path) + '</small><em>' + (folder.policy === "desktop_compressed_upload" ? "Project workflow source" : "Local source") + '</em></span></div>'
  ).join("") : '<p class="quiet-empty">No watched folders are linked to this project.</p>';
}

function projectWorkflowFractions(run) {
  if (!run) return [];
  return (run.workflow?.stages || []).filter(stage => stage.enabled !== false).map(stage => {
    const index = run.workflow.stages.indexOf(stage);
    if (["completed", "finished_without_delivery"].includes(run.state)) return 1;
    if (stage.type === "trigger") return 1;
    if (stage.type === "watch") return run.folderId ? 1 : 0;
    if (stage.type === "organize" && run.folderId) return 1;
    if (index < (run.stageIndex || 0)) return 1;
    const active = (["culling", "auto_color", "delivering"].includes(run.state) && index === run.stageIndex) ||
      (run.state === "delivering" && ["compress", "index", "upload"].includes(stage.type));
    const progress = run.stageProgress?.[stage.type];
    return active && progress?.total > 0 ? Math.max(0, Math.min(1, (Number(progress.done) || 0) / progress.total)) : 0;
  });
}

function projectWorkflowState(run) {
  if (!run) return "No workflow";
  return ({
    awaiting_folder: "Awaiting folder", awaiting_photos: "Awaiting photos",
    waiting_new_photos: "Waiting for stable folder", confirm_new_batch: "Awaiting confirmation",
    culling: "Culling", auto_color: "Editing", color_interrupted: "Edit interrupted",
    waiting_review: "Human review", waiting_custom: "Awaiting custom step",
    waiting_delay: "Waiting for folder stability", delivering: "Delivering",
    completed: "Complete", finished_without_delivery: "Steps complete", failed: "Needs attention",
  })[run.state] || "Preparing";
}

function groupDesktopProjects(items, query) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const groups = new Map();
  const search = query.trim().toLocaleLowerCase();
  for (const project of items) {
    if (!project.name.toLocaleLowerCase().includes(search)) continue;
    const date = project.eventDate || project.createdAt;
    const match = typeof date === "string" && date.match(/^(\d{4})-(\d{2})/);
    const valid = match && Number(match[2]) >= 1 && Number(match[2]) <= 12;
    const key = valid ? `${match[1]}-${match[2]}` : "";
    const label = valid ? `${months[Number(match[2]) - 1]}'${match[1].slice(-2)}` : "Undated";
    const group = groups.get(key) || { key, label, projects: [] };
    group.projects.push(project);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.key.localeCompare(a.key));
}

const projectSearchInput = document.querySelector("#project-name-search");
const projectSearchClear = document.querySelector(".project-search-clear");
projectSearchInput.addEventListener("input", () => {
  projectSearchClear.hidden = !projectSearchInput.value;
  renderProjects();
});
projectSearchClear.addEventListener("click", () => {
  projectSearchInput.value = "";
  projectSearchClear.hidden = true;
  renderProjects();
  projectSearchInput.focus();
});

function renderProjects() {
  projectsView.hidden = Boolean(activeProject);
  projectDetailView.hidden = !activeProject;
  document.querySelector("#workflow-open-projects").disabled = false;
  renderWorkspaceMode();
  document.querySelector("#project-empty").hidden = projects.length > 0;
  projectList.hidden = projects.length === 0;
  const query = document.querySelector("#project-name-search").value;
  const groups = groupDesktopProjects(projects, query);
  const projectCard = (project) => {
    const mediaCount = project._count?.mediaFiles ?? 0;
    const albumCount = project._count?.albums ?? 0;
    const accessibleLabel = `${project.name}, ${mediaCount} items, ${albumCount} albums`;
    const run = workflowRuns.find(item => item.projectId === project.id);
    const fractions = projectWorkflowFractions(run);
    const percent = fractions.length ? Math.floor(fractions.reduce((a, b) => a + b, 0) / fractions.length * 100) : 0;
    const segments = fractions.map(value => '<i><b style="width:' + Math.round(value * 100) + '%"></b></i>').join("");
    const accentVariant = [...String(project.id || project.name)].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 3;
    return '<button type="button" class="project-card project-card-accent-' + accentVariant + '" data-project-id="' + escapeHtml(project.id) + '" aria-label="' + escapeHtml(accessibleLabel) + '" title="' + escapeHtml(project.description || project.name) + '">' +
      '<span class="project-card-top"><span class="project-card-icon" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span class="project-card-badge" aria-hidden="true"></span></span>' +
      '<strong class="project-card-name">' + escapeHtml(project.name) + '</strong>' +
      '<span class="project-card-meta"><span>Project</span><b>·</b><span>' + albumCount + (albumCount === 1 ? ' album' : ' albums') + '</span><b>·</b><span>' + escapeHtml(projectWorkflowState(run)) + '</span></span>' +
      '<span class="project-card-inventory"><span class="project-card-segments" aria-hidden="true" style="grid-template-columns:repeat(' + Math.max(1, fractions.length) + ',minmax(0,1fr))">' + segments + '</span><small>' + (fractions.length ? percent + '% · ' + fractions.length + ' steps' : 'No workflow') + '</small></span></button>';
  };
  projectList.innerHTML = groups.map((group) => '<section class="project-month-group"><h2>' + group.label + '</h2><div class="project-card-grid">' + group.projects.map(projectCard).join("") + '</div></section>').join("") || (query.trim() ? '<p class="project-search-empty" role="status">No projects match your search.</p>' : "");
}

function renderWorkspaceMode() {
  const isStudio = activeViewMode === "studio";
  const isCloud = activeViewMode === "cloud";
  const isArchive = activeViewMode === "archive";
  void refreshCloudSearchStatus();
  const completionButton = document.querySelector("#project-completion");
  const projectCompleted = (snapshot?.completedProjects || []).includes(activeProject?.id);
  const projectClosing = (snapshot?.closingProjects || []).includes(activeProject?.id);
  completionButton.hidden = !isStudio || !activeProject;
  document.querySelector("#project-add-watch-folder").hidden = !isStudio || !activeProject;
  completionButton.textContent = projectClosing ? "Finish restoring originals" : projectCompleted ? "Reopen project" : "Mark project complete";
  connectionPanel.hidden = (Boolean(snapshot?.cloudConnected) || isArchive) && !connectionPanel.dataset.open;
  projectsView.hidden = isArchive || Boolean(activeProject);
  projectDetailView.hidden = isArchive || !activeProject;
  const archiveView = document.querySelector("#archive-view");
  if (archiveView.hidden !== !isArchive) archiveView.hidden = !isArchive;
  document.querySelectorAll("[data-view-mode]").forEach((button) => {
    const selected = button.dataset.viewMode === activeViewMode;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const indexingActive = isStudio && activeStudioTab === "indexing";
  document.querySelector("#add-index-folder").hidden = !indexingActive;
  document.querySelector("#indexing-intro").hidden = !indexingActive;
  document.querySelector("#album-breadcrumbs").hidden = !isCloud;
  document.querySelector(".magic-pointer").hidden = !isCloud || !activeProject;
  document.querySelector(".cloud-toolbar").hidden = !isCloud;
  document.querySelector(".desktop-status").hidden = isCloud;
  document.querySelector("#cloud-share").disabled = !activeProject;
  document.querySelector("#cloud-upload").disabled = !activeProject;

  document.querySelector("#magic-cursor-indicator").hidden = true;
  document.querySelector("#selection-menu").hidden = !isCloud || selectedMediaIds.size === 0;
  document.querySelector("#studio-tools-nav").hidden = !isStudio;
  document.querySelectorAll(".cloud-content").forEach((section) => { section.hidden = !isCloud || (section.dataset.cloudSection === "videos" && Boolean(cloudSearchFilter)); });
  document.querySelectorAll(".studio-content").forEach((section) => {
    const sectionTab = section.matches(".local-cull-section") ? "cull"
      : section.matches(".local-color-section") ? "edit"
        : section.matches(".progress-section") ? ["compress", "indexing"]
          : section.dataset.studioSection;
    section.hidden = !isStudio || !(Array.isArray(sectionTab) ? sectionTab.includes(activeStudioTab) : sectionTab === activeStudioTab);
  });
  document.querySelectorAll(".studio-tool-tab").forEach((button) => {
    const selected = button.dataset.studioTab === activeStudioTab;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-selected", String(selected));
  });
  renderWorkflowProcess();
  if (isStudio && activeStudioTab === "compress") {
    document.querySelector("#processing-kicker").textContent = "LOCAL PROCESSING";
    document.querySelector("#processing-heading").textContent = "Compress";
  } else if (isStudio && activeStudioTab === "indexing") {
    document.querySelector("#processing-kicker").textContent = "LOCAL CATALOGUE";
    document.querySelector("#processing-heading").textContent = "Indexing";
  }
  if (detail) renderProgress();
}

async function refreshProjects() {
  const result = await api.listProjects();
  projects = result.projects || [];
  renderProjects();
  renderSnapshot(await api.getSnapshot());
  return projects;
}

async function openProject(projectId) {
  activeProject = projects.find((project) => project.id === projectId) || { id: projectId, name: "Project" };
  currentColorSources = [];
  currentColorItems = [];
  currentColorGroups = [];
  currentColorGrouping = { state: "none", groups: [] };
  colorHasMore = false;
  renderColorSources();
  renderColorGroups();
  renderColorItems();
  activeAlbumId = null;
  activeCollection = null;
  albumTrail = [];
  detail = null;
  loadingDetail = true;
  renderProjects();
  await loadProjectDetail();
}

async function loadProjectDetail() {
  if (!activeProject) return;

  loadingDetail = true;
  document.querySelector("#project-name").textContent = activeProject.name || "Project";
  albumList.innerHTML = '<div class="quiet-empty">Loading albums…</div>';
  const loadingTiles = '<div class="media-loading" role="status" aria-live="polite"><span class="route-loading-spinner" aria-hidden="true"></span><span>Loading album media…</span><div class="media-loading-grid">' + Array.from({length:8},()=>'<span class="media-loading-tile"></span>').join('') + '</div></div>';
  mediaGrid.innerHTML = loadingTiles;
  document.querySelector("#video-grid").innerHTML = '';
  try {
    detail = await api.getProjectDetail(activeProject.id, activeAlbumId, activeCollection);
    mediaHasMore = Boolean(detail.hasMore);
    activeProject = detail.project;
    renderProjectDetail();
    renderSnapshot(await api.getSnapshot());
    void refreshCullPanel();
    void refreshColorPanel();
  } catch (error) {
    albumList.innerHTML = '<div class="quiet-empty">Could not load albums. <button type="button" class="secondary-button" data-retry-project>Retry</button></div>';
    mediaGrid.innerHTML = '<div class="quiet-empty">Could not load project media.</div>';
    showError(error.message || "Could not load this project.");
  } finally {
    loadingDetail = false;
  }
}

albumList.addEventListener("click", (event) => {
  if (event.target.closest("[data-retry-project]")) {
    showError("");
    void loadProjectDetail();
  }
});

function renderBreadcrumbs() {
  const crumbs = [{ id: null, name: activeProject?.name || "Projects" }, ...albumTrail];
  document.querySelector("#album-breadcrumbs").innerHTML = crumbs.map((crumb, index) =>
    '<button type="button" class="breadcrumb-button ' + (index === crumbs.length - 1 ? "is-current" : "") + '" data-breadcrumb-index="' + index + '">' + escapeHtml(crumb.name) + '</button>' +
    (index < crumbs.length - 1 ? '<span aria-hidden="true">›</span>' : "")
  ).join("");
}

function renderProjectDetail() {
  if (!detail) return;
  document.querySelector("#project-name").textContent = detail.project.name;
  document.querySelector("#project-title-back").innerHTML = '← Projects<span aria-hidden="true">◉</span>';
  document.querySelector("#project-description").hidden = true;
  document.querySelector("#album-kicker").textContent = activeAlbumId ? "NESTED COLLECTIONS" : "PROJECT COLLECTIONS";
  document.querySelector("#album-heading").textContent = activeAlbumId ? "Sub-albums" : "Albums";
  document.querySelector("#create-album-open").textContent = activeAlbumId ? "＋ Create sub-album" : "＋ Create album";
  renderBreadcrumbs();
  const albums = detail.albums || [];
  document.querySelector("#album-empty").hidden = albums.length > 0;
  albumList.innerHTML = (activeAlbumId ? '<button type="button" class="album-card album-virtual-card" data-collection="clientLikes"><span class="album-card-icon">♡</span><span><small>CLIENT PICKS</small><strong>Client picks</strong><em>Client-liked images in this album</em></span><b>›</b></button><button type="button" class="album-card album-virtual-card" data-collection="myLikes"><span class="album-card-icon">♥</span><span><small>LIKED BY YOU</small><strong>My likes</strong><em>Your liked images in this album</em></span><b>›</b></button>' : '') + albums.map((album) => {
    const mediaCount = album._count?.mediaFiles ?? 0;
    const childCount = album._count?.children ?? 0;
    if (album.coverPreviewUrl) return '<button type="button" class="album-card has-cover" data-album-id="' + escapeHtml(album.id) + '" aria-label="Open album ' + escapeHtml(album.name) + '"><span class="album-cover-visual"><img src="' + escapeHtml(album.coverPreviewUrl) + '" alt="" loading="lazy" /><span class="album-cover-shade"></span></span><span class="album-cover-copy"><span class="album-cover-details"><small class="album-cover-kicker">COLLECTION COVER</small><strong>' + escapeHtml(album.name) + '</strong><small>' + mediaCount + ' ' + (mediaCount === 1 ? 'item' : 'items') + ' · ' + childCount + ' ' + (childCount === 1 ? 'sub-album' : 'sub-albums') + '</small></span><span class="album-cover-arrow" aria-hidden="true">↗</span></span></button>';
    return '<button type="button" class="album-card" data-album-id="' + escapeHtml(album.id) + '"><span class="album-card-icon" aria-hidden="true">▱</span><span><small>ALBUM</small><strong>' + escapeHtml(album.name) + '</strong><em>' + mediaCount + ' media · ' + childCount + ' sub-albums</em></span><b aria-hidden="true">›</b></button>';
  }).join("");
  const media = cloudSearchFilter ? cloudSearchResults : (detail.media || []);
  const renderMedia = (items) => items.map((item) => '<article class="pinterest-tile media-card ' + (selectedMediaIds.has(item.id) ? 'is-selected' : '') + '" data-media-id="' + escapeHtml(item.id) + '"><div class="media-tile-visual" data-media-action="primary"><div class="media-card-preview" style="' + (item.width && item.height ? 'aspect-ratio:' + item.width + '/' + item.height : '') + '">' + (item.previewUrl ? (item.mediaType === "VIDEO" ? '<video src="' + escapeHtml(item.previewUrl) + '" muted preload="metadata"></video>' : '<img src="' + escapeHtml(item.previewUrl) + '" alt="" loading="lazy" />') : '<span>' + (item.mediaType === "VIDEO" ? "VIDEO" : "IMAGE") + '</span>') + (item.mediaType === "VIDEO" ? '<span class="video-play-mark">▶</span>' : '') + '</div>' + (item.clientLiked ? '<span class="client-like-badge">Client pick</span>' : '') + (selectedMediaIds.has(item.id) ? '<span class="media-selection-shade"></span>' : '') + '</div><div class="media-tile-icon-box">' + (activeAlbumId && item.mediaType !== "VIDEO" ? '<button type="button" class="media-tile-icon set-album-cover-action" data-media-action="set-cover" aria-label="Set as album cover" title="Set as album cover">▧</button>' : '') + '<button type="button" class="media-tile-icon ' + (item.likedByMe ? 'is-liked' : '') + '" data-media-action="like" aria-label="' + (item.likedByMe ? 'Unlike' : 'Like') + '">♡</button></div></article>').join("");
  const images = media.filter((item) => item.mediaType !== "VIDEO");
  const videos = media.filter((item) => item.mediaType === "VIDEO");
  document.querySelector("#image-count").textContent = `${images.length}${!cloudSearchFilter && detail.hasMore ? "+" : ""} ITEMS`;
  document.querySelector("#video-count").textContent = `${videos.length} ITEMS`;
  document.querySelector("#media-empty").hidden = images.length > 0;
  document.querySelector("#media-empty").textContent = cloudSearchFilter ? "No photos matched this search." : "No photos in this collection.";
  document.querySelector("#video-empty").hidden = videos.length > 0;
  mediaGrid.innerHTML = renderMedia(images);
  document.querySelector("#video-grid").innerHTML = renderMedia(videos);
  document.querySelectorAll("[data-pointer-mode]").forEach((button) => button.classList.toggle("is-active", button.dataset.pointerMode === pointerMode));
  document.querySelector("#pointer-search-open").classList.toggle("is-active", Boolean(cloudSearchFilter));
  document.querySelector("#cloud-filter-bar").hidden = !cloudSearchFilter;
  document.querySelector("#cloud-filter-label").textContent = cloudSearchFilter ? `Filter: “${cloudSearchFilter}” · ${images.length} top matches` : "";
  document.querySelector("#cloud-search-clear").hidden = !cloudSearchFilter;
  const menu = document.querySelector("#selection-menu");
  menu.hidden = activeViewMode === "studio" || selectedMediaIds.size === 0;
  document.querySelector("#selection-count").textContent = `${selectedMediaIds.size} selected`;
  document.querySelector("#media-load-sentinel").hidden = !mediaHasMore || Boolean(cloudSearchFilter);
  renderProgress();
  renderProjectFolders();
  renderWorkspaceMode();
  renderWorkflowRuntime();
}

async function loadMoreMedia() {
  if (!activeProject || !detail || !mediaHasMore || loadingMoreMedia || cloudSearchFilter) return;
  loadingMoreMedia = true;
  try {
    const next = await api.getProjectDetail(activeProject.id, activeAlbumId, activeCollection, detail.media.length);
    detail.media = [...detail.media, ...(next.media || [])];
    mediaHasMore = Boolean(next.hasMore);
    renderProjectDetail();
  } catch (error) { showError(error.message || "Could not load more media."); }
  finally { loadingMoreMedia = false; }
}

const mediaLoadObserver = new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting)) void loadMoreMedia();
}, { rootMargin: "500px 0px" });
mediaLoadObserver.observe(document.querySelector("#media-load-sentinel"));

function renderProgress() {
  if (!snapshot || !activeProject) return;
  const jobs = (snapshot.jobs || []).filter((job) => job.projectId === activeProject.id && (job.albumId || "") === (activeAlbumId || ""));
  const featureJobs = activeStudioTab === "indexing"
    ? jobs.filter((job) => job.embeddingStatus !== "indexed")
    : jobs.filter((job) => job.processingStatus !== "compressed");
  const activeJobs = featureJobs.filter((job) => job.progress < 100 || job.stage === "Needs attention" || job.stage === "Waiting for drive").slice(0, 12);
  document.querySelector("#job-count").textContent = activeJobs.length ? `${activeJobs.length} ACTIVE` : "IDLE";
  jobList.innerHTML = activeJobs.length ? activeJobs.map((job) =>
    '<article class="job-row"><div class="job-heading"><strong title="' + escapeHtml(job.filename) + '">' + escapeHtml(job.filename) + '</strong><span>' + escapeHtml(job.stage) + '</span></div>' +
    '<div class="job-track" role="progressbar" aria-label="' + escapeHtml(job.filename) + ' processing progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + job.progress + '"><span class="' + (job.progress > 0 && job.progress < 100 ? "is-active" : "") + '" style="width:' + job.progress + '%"></span></div>' +
    (job.error ? '<small class="job-error">' + escapeHtml(job.error) + '</small>' : "") + '</article>'
  ).join("") : `<p class="quiet-empty">${activeStudioTab === "indexing" ? "No photos are waiting for indexing." : "No photos are waiting for compression. Add an upload folder to begin."}</p>`;
}

function renderCompletionTray() {
  if (!snapshot) return;
  const projectName = (id) => (snapshot.projects || []).find(project => project.id === id)?.name || "Project";
  const tasks = [];
  for (const process of snapshot.projectProcessProgress || []) {
    const total = Number(process.total) || 0;
    if (!total || Number(process.uploaded) >= total && !Number(process.unavailable)) continue;
    for (const [title, countKey, failureKey] of [
      ["Compression", "compressed", "compressionFailed"],
      ["Indexing", "indexed", "indexingFailed"],
      ["Cloud upload", "uploaded", "uploadFailed"],
    ]) {
      const done = Math.max(0, Math.min(total, Number(process[countKey]) || 0));
      const failed = Number(process[failureKey]) || 0;
      const unavailable = countKey === "compressed" && Number(process.unavailable) > 0;
      tasks.push({
        title: `${projectName(process.projectId)} · ${title}`,
        stage: failed ? "Needs attention" : unavailable ? "Waiting for drive" : `${done.toLocaleString()} of ${total.toLocaleString()} photos`,
        progress: Math.round(done / total * 100),
        error: failed ? `${failed.toLocaleString()} photos need attention in this process.` : "",
      });
    }
  }
  if (currentCullRun?.state === "running") {
    const progress = currentCullRun.progress || { done: 0, total: 0 };
    tasks.unshift({ title: `${activeProject?.name || "Project"} · Cull review`, stage: "Analyzing photos", progress: progress.total ? Math.round(progress.done / progress.total * 100) : 0, error: "" });
  }
  for (const run of workflowRuns.filter((item) => item.state === "culling" && item.cullRunId !== currentCullRun?.runId)) {
    const progress = run.stageProgress?.cull || { done: 0, total: 0 };
    tasks.unshift({ title: `${projectName(run.projectId)} · Cull`, stage: "Analyzing photos", progress: progress.total ? Math.round(progress.done / progress.total * 100) : 0, error: "" });
  }
  for (const run of workflowRuns.filter((item) => item.state === "auto_color")) {
    const progress = run.progressTotal ? Math.round(run.progressDone / run.progressTotal * 100) : 0;
    tasks.unshift({ title: `${projectName(run.projectId)} · Automatic color correction`, stage: "Auto Basic", progress, error: "" });
  }
  for (const run of workflowRuns.filter((item) => item.state === "color_interrupted")) {
    tasks.unshift({ title: `${projectName(run.projectId)} · Automatic color correction`, stage: "Needs attention", progress: 0, error: "Open the project to resume or skip this step." });
  }
  if (currentColorGrouping?.state === "running") {
    const total = Number(currentColorGrouping.progressTotal || currentColorGrouping.total || 0);
    const done = Number(currentColorGrouping.progressDone || currentColorGrouping.done || 0);
    tasks.unshift({ title: "Edit · Group similar lighting", stage: "Analyzing photos", progress: total ? Math.round(done / total * 100) : 0, error: "" });
  }
  if (currentColorExport?.state === "running") {
    const total = Number(currentColorExport.progressTotal || currentColorExport.total || 0);
    const done = Number(currentColorExport.progressDone || currentColorExport.done || 0);
    tasks.unshift({ title: "Edit · Export corrected photos", stage: "Preparing output", progress: total ? Math.round(done / total * 100) : 0, error: "" });
  }
  if (folderCompressionProgress) tasks.unshift(folderCompressionProgress);
  if (editedCompressionProgress) tasks.unshift(editedCompressionProgress);
  const complete = tasks.filter((task) => task.progress >= 100 && task.stage !== "Needs attention").length;
  const active = tasks.length - complete;
  const percent = tasks.length ? Math.round(tasks.reduce((sum, task) => sum + task.progress, 0) / tasks.length) : 100;
  const title = tasks.length ? `${percent}% complete` : "All caught up";
  const summary = tasks.length ? `${active} active · ${complete} complete` : "No active items";
  document.querySelector("#completion-tray-title").textContent = title;
  document.querySelector("#completion-tray-summary").textContent = summary;
  const trayPercent = document.querySelector("#completion-tray-percent");
  trayPercent.hidden = tasks.length === 0;
  trayPercent.textContent = `${percent}%`;
  document.querySelector("#completion-tray-overview").textContent = tasks.length ? `${complete} of ${tasks.length} items complete` : "Nothing to process right now";
  document.querySelector("#completion-tray-mark").classList.toggle("is-complete", active === 0);
  const list = document.querySelector("#completion-tray-list");
  if (!tasks.length) {
    list.innerHTML = '<div class="completion-tray-empty"><span>✓</span><p>Nothing is processing right now.<small>New work will appear here automatically.</small></p></div>';
    return;
  }
  const ordered = [...tasks].sort((a, b) => Number(a.progress >= 100) - Number(b.progress >= 100));
  list.innerHTML = ordered.slice(0, 8).map((task) => {
    const isDone = task.progress >= 100 && task.stage !== "Needs attention";
    const isAttention = task.stage === "Needs attention";
    return '<article class="completion-task ' + (isDone ? "is-done" : isAttention ? "is-attention" : "") + '">' +
      '<span class="completion-task-mark" aria-hidden="true">' + (isDone ? "✓" : isAttention ? "!" : "◌") + '</span>' +
      '<div class="completion-task-copy"><div class="completion-task-heading"><strong title="' + escapeHtml(task.title) + '">' + escapeHtml(task.title) + '</strong><span>' + task.progress + '%</span></div>' +
      '<div class="completion-task-track" role="progressbar" aria-label="' + escapeHtml(task.title) + ' completion" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + task.progress + '">' +
      Array.from({ length: 24 }, (_, index) => '<span class="completion-task-segment' + (index < Math.ceil(task.progress / 100 * 24) ? ' is-filled' : '') + '"></span>').join("") + '</div>' +
      '<small>' + escapeHtml(task.stage) + '</small>' +
      (task.error ? '<small class="completion-task-error">' + escapeHtml(task.error) + '</small>' : "") + '</div></article>';
  }).join("");
}

function renderCullSources() {
  cullSourcesElement.innerHTML = currentCullSources.length ? currentCullSources.map((source) =>
    '<div class="cull-source-row"><span>▱</span><strong>' + escapeHtml(source.name) + '</strong><small>' + (source.enabled ? `${Number(source.ready || 0)} ready · ${Number(source.verifying || 0)} scanning` : "Folder unavailable") + (source.groups?.length ? ' · ' + escapeHtml(source.groups.join(", ")) : "") + '</small><button type="button" class="icon-button remove-cull-source" data-folder-id="' + escapeHtml(source.folderId) + '" aria-label="Unlink Cull folder">×</button></div>'
  ).join("") : '<p class="quiet-empty">No Cull folders are linked to this collection.</p>';
  document.querySelector("#run-cull").disabled = currentCullSources.length === 0 || currentCullRun?.state === "running";
}

function describeCullRejection(item) {
  if (item.rejectionReasons?.length && !item.rejectionReasons.includes("Reason unavailable for this run")) return item.rejectionReasons;
  const codes = item.reasonCodes || [];
  const labels = [
    ["SOURCE_OFFLINE", "Source folder is offline"], ["SOURCE_CHANGED", "File changed during analysis"],
    ["UNREADABLE_SOURCE", "File could not be read"], ["EXACT_DUPLICATE", "Identical copy of another photo"],
    ["BRIGHT_CLIPPING", "Very bright highlights"], ["DARK_CLIPPING", "Very dark shadows"],
    ["POSSIBLE_CLIPPING", "Very bright or dark areas"], ["LOW_CONFIDENCE", "Sharpness unclear"],
    ["SIMILAR_SCORES_TOO_CLOSE", "Similar shots have close scores"],
    ["LOWER_RANKED_SIMILAR_SHOT", "Similar shots scored higher"],
  ];
  const reasons = labels.filter(([code]) => codes.includes(code)).map(([, label]) => label);
  if (reasons.length) return reasons.slice(0, 2);
  if (item.humanDecision === "exclude") return ["Excluded manually"];
  if (item.recommendation === "reject_candidate" && item.groupId) return ["Similar shots scored higher"];
  return ["No reason was saved for this result"];
}

function renderCullRun() {
  const runId = currentCullRun?.runId || null;
  if (runId !== cullDirectoryRunId) {
    cullDirectoryRunId = runId;
    activeCullDirectory = null;
    cullDirectoryParent = null;
    cullDirectoryRequest++;
  }
  const directoryNav = document.querySelector("#cull-directory-nav");
  const running = currentCullRun?.state === "running";
  const progressRow = document.querySelector("#cull-progress-row");
  progressRow.hidden = !running;
  if (running) {
    const progress = currentCullRun.progress || { done: 0, total: 0 };
    const percent = progress.total ? Math.round(progress.done / progress.total * 100) : 0;
    document.querySelector("#cull-progress-label").textContent = `${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} photos`;
    document.querySelector("#cull-progress-value").style.width = `${percent}%`;
  }
  document.querySelector("#cancel-cull").hidden = !running;
  document.querySelector("#run-cull").disabled = currentCullSources.length === 0 || running;
  document.querySelector("#run-cull").textContent = running ? "Analyzing…" : "Analyze photos";
  if (!currentCullRun) {
    const ready = currentCullSources.reduce((sum, source) => sum + Number(source.ready || 0), 0);
    const verifying = currentCullSources.reduce((sum, source) => sum + Number(source.verifying || 0), 0);
    const unsupported = currentCullSources.reduce((sum, source) => sum + Number(source.unsupported || 0), 0);
    cullStatusElement.textContent = !currentCullSources.length
      ? "Add a local folder to start a culling review."
      : verifying > 0 && ready === 0
        ? "Photos are still being copied or verified. Cull will list them when scanning finishes."
        : ready === 0 && unsupported > 0
          ? "No JPEG or supported camera RAW photos found in this folder."
          : ready > 0
            ? `${ready.toLocaleString()} photo${ready === 1 ? " is" : "s are"} ready to analyze.`
            : "Scanning the linked folder for photos.";
    cullSummaryElement.hidden = true;
    cullFilterBarElement.hidden = true;
    directoryNav.hidden = true;
    document.querySelector("#cull-filter-caption").hidden = true;
    cullRecommendationsElement.innerHTML = "";
    cullRecommendationsElement.classList.remove("has-cull-items");
    document.querySelector("#cull-pagination").hidden = true;
    return;
  }
  const progress = currentCullRun.progress || { done: 0, total: 0 };
  cullStatusElement.textContent = running
    ? "Analyzing photos. You can keep reviewing once the run finishes."
    : `${currentCullRun.state === "completed" ? "Analysis complete" : currentCullRun.state === "cancelled" ? "Analysis paused" : "Analysis needs attention"} · ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} photos checked`;
  const summary = currentCullRun.summary;
  const directories = currentCullRun.directories || [];
  const warnings = Array.isArray(summary?.warnings) ? summary.warnings : [];
  cullSummaryElement.innerHTML = warnings.map((warning) => '<small class="cull-run-warning">' + escapeHtml(warning) + '</small>').join("");
  const items = currentCullRun.recommendations || [];
  const page = currentCullRun.recommendationPage || { offset: 0, limit: 100, total: items.length, allTotal: items.length };
  if (cullCoverRunId !== currentCullRun.runId) {
    cullCoverRunId = currentCullRun.runId;
    cullFolderCoverIds.clear();
  }
  const coverDirectory = (item) => item.recommendation === "error" && item.humanDecision !== "keep" ? "attention"
    : item.humanDecision === "exclude" ? "rejected"
    : item.humanDecision === "keep" || item.recommendation === "keep" ? "keep"
    : item.recommendation === "review" ? "review" : "rejected";
  const rememberCovers = (id, assetIds, prepend = false) => {
    const existing = cullFolderCoverIds.get(id) || [];
    const next = [...new Set([...(prepend ? assetIds : existing), ...(prepend ? existing : assetIds)])].slice(0, 6);
    cullFolderCoverIds.set(id, next);
  };
  for (const folder of currentCullRun.directories || []) rememberCovers(folder.id, folder.previewAssetIds || []);
  for (const folder of currentCullRun.directories || []) {
    const currentAssets = items.filter((item) => item.available && coverDirectory(item) === folder.id).map((item) => item.assetId);
    if (currentAssets.length) rememberCovers(folder.id, currentAssets, true);
  }
  rememberCovers("all", currentCullRun.allPreviewAssetIds || []);
  const allCurrentAssets = items.filter((item) => item.available).map((item) => item.assetId);
  if (allCurrentAssets.length) rememberCovers("all", allCurrentAssets, true);
  const withCovers = (folder) => ({ ...folder, previewAssetIds: cullFolderCoverIds.get(folder.id) || [] });
  const folders = [withCovers({ id: "all", label: "All photos", description: "Every photo in this run", count: page.allTotal ?? page.total, previewAssetIds: currentCullRun.allPreviewAssetIds }), ...directories.map(withCovers)];
  const visibleFolders = folders.filter((folder) => Number(folder.count) > 0);
  const selectedFolder = folders.find((folder) => folder.id === activeCullDirectory) ||
    (activeCullDirectory?.startsWith("group:") && currentCullRun.similarGroup ? { id: activeCullDirectory, label: "Similar shots" } : null);
  const browsing = Boolean(selectedFolder && currentCullRun.directory === selectedFolder.id);
  cullSummaryElement.hidden = running || browsing || warnings.length === 0;
  cullFilterBarElement.hidden = running || browsing || !visibleFolders.length;
  document.querySelector("#cull-filter-caption").hidden = running || browsing || !visibleFolders.length;
  directoryNav.hidden = !browsing;
  document.querySelector("#cull-directory-title").textContent = selectedFolder?.label || "";
  document.querySelector("#cull-directory-back").textContent = activeCullDirectory?.startsWith("group:") ? "‹ Back to folder" : "‹ Cull folders";
  cullFilterBarElement.innerHTML = visibleFolders.map((folder) => {
    const candidates = folder.previewAssetIds || [];
    const previews = candidates.slice(0, 3);
    const stack = previews.map((assetId, index) =>
      '<span class="cull-directory-photo cull-directory-photo-' + index + '" data-cull-thumb="' + escapeHtml(assetId) + '" data-cull-run="' + escapeHtml(currentCullRun.runId) + '" data-cull-thumbnail="true"></span>'
    ).join("");
    return '<button type="button" class="cull-directory-card" data-cull-directory="' + escapeHtml(folder.id) + '">' +
      '<span class="cull-directory-copy"><small>CULL FOLDER</small><strong>' + escapeHtml(folder.label) + '</strong><em>' + Number(folder.count || 0).toLocaleString() + (folder.count === 1 ? ' photo' : ' photos') + '</em></span>' +
      '<span class="cull-directory-stack stack-count-' + previews.length + '" data-cull-alternates="' + escapeHtml(JSON.stringify(candidates.slice(3))) + '" aria-hidden="true"><span class="cull-directory-placeholder"></span>' + stack + '</span></button>';
  }).join("");
  if (!browsing) {
    cullRecommendationsElement.innerHTML = "";
    cullRecommendationsElement.classList.remove("has-cull-items");
    document.querySelector("#cull-pagination").hidden = true;
    setupCullThumbnailObserver();
    return;
  }
  const visibleItems = items;
  cullRecommendationsElement.classList.toggle("has-cull-items", visibleItems.length > 0);
  cullRecommendationsElement.innerHTML = visibleItems.length ? visibleItems.map((item) => {
    const decision = item.humanDecision || "unset";
    const folder = coverDirectory(item);
    const isKept = folder === "keep";
    const statusLabel = ({ keep: "Keep", review: "In review", rejected: "Rejected", attention: "Needs attention" })[folder];
    const reasons = describeCullRejection(item);
    const reasonText = isKept ? "" : '<p class="cull-rejection-reason">' + reasons.map(escapeHtml).join(" · ") + '</p>';
    const groupControl = item.groupId ? '<button type="button" class="cull-group-action" data-group-id="' + escapeHtml(item.groupId) + '" data-group-override="' + (item.groupKind === "ignored" ? "restore" : "ignore") + '">' + (item.groupKind === "ignored" ? "Use similar-shot suggestions" : "Mark as not similar") + '</button>' : "";
    const viewSimilar = item.groupId && item.groupKind !== "ignored" && !activeCullDirectory?.startsWith("group:")
      ? '<button type="button" class="cull-group-action" data-cull-similar="' + escapeHtml(item.groupId) + '">View similar shots</button>' : "";
    const thumbnail = item.available
      ? '<div class="cull-photo-frame" data-cull-thumb="' + escapeHtml(item.assetId) + '" data-cull-run="' + escapeHtml(currentCullRun.runId) + '"><span class="cull-thumb-loading">Loading preview…</span></div>'
      : '<div class="cull-photo-frame is-unavailable"><span>Original unavailable</span></div>';
    const decisionActions = [
      { value: "keep", label: "Keep", icon: '<path d="m5 12 4 4L19 6" />' },
      { value: "exclude", label: "Exclude", icon: '<path d="m6 6 12 12M18 6 6 18" />' },
    ].map((action) => '<button type="button" class="cull-' + action.value + '-action" data-asset-id="' + escapeHtml(item.assetId) +
      '" data-decision="' + action.value + '" aria-pressed="' + (decision === action.value) + '" aria-label="' + action.label + ' ' + escapeHtml(item.filename) + '">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + action.icon + '</svg>' + action.label + '</button>').join("");
    return '<article class="cull-item ' + (isKept ? 'cull-item-kept' : folder === "rejected" ? 'cull-item-rejected' : 'cull-item-review') + '">' + thumbnail +
      '<div class="cull-item-main"><div class="cull-card-labels"><span class="cull-recommendation-label">' + statusLabel + '</span></div>' +
      '<strong class="cull-filename" title="' + escapeHtml(item.filename) + '">' + escapeHtml(item.filename) + '</strong>' + reasonText + '</div>' +
      '<div class="cull-item-actions"><div class="cull-decision-actions">' + decisionActions + '</div>' +
      (viewSimilar || groupControl ? '<div class="cull-related-actions">' + viewSimilar + groupControl + '</div>' : '') + '</div></article>';
  }).join("") : '<p class="quiet-empty">This folder has no photos.</p>';
  const pagination = document.querySelector("#cull-pagination");
  pagination.hidden = page.total <= page.limit;
  document.querySelector("#cull-page-label").textContent = `Photos ${page.total ? page.offset + 1 : 0}–${Math.min(page.offset + items.length, page.total)} of ${page.total.toLocaleString()}`;
  document.querySelector("#cull-prev-page").disabled = page.offset <= 0;
  document.querySelector("#cull-next-page").disabled = page.offset + page.limit >= page.total;
  setupCullThumbnailObserver();
}

function setupCullThumbnailObserver() {
  cullPreviewObserver?.disconnect();
  const container = cullFilterBarElement.hidden ? cullRecommendationsElement : cullFilterBarElement;
  const thumbnails = container.querySelectorAll("[data-cull-thumb]");
  if (!thumbnails.length) return;
  if (!("IntersectionObserver" in window)) {
    thumbnails.forEach(queueCullThumbnail);
    return;
  }
  cullPreviewObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      cullPreviewObserver.unobserve(entry.target);
      if (entry.target.matches(".cull-directory-card")) {
        entry.target.querySelectorAll("[data-cull-thumb]").forEach(queueCullThumbnail);
      } else queueCullThumbnail(entry.target);
    });
  }, { rootMargin: "450px 0px" });
  thumbnails.forEach((thumbnail) => cullPreviewObserver.observe(thumbnail.closest(".cull-directory-card") || thumbnail));
}

function queueCullThumbnail(frame) {
  if (frame.dataset.loaded || frame.dataset.loading) return;
  frame.dataset.loading = "true";
  cullThumbnailQueue.push(frame);
  pumpCullThumbnailQueue();
}

function pumpCullThumbnailQueue() {
  while (cullThumbnailActive < 2 && cullThumbnailQueue.length) {
    const frame = cullThumbnailQueue.shift();
    if (!frame.isConnected) continue;
    cullThumbnailActive++;
    const runId = frame.dataset.cullRun;
    const assetId = frame.dataset.cullThumb;
    const thumbnail = frame.dataset.cullThumbnail === "true";
    const key = `${runId}:${assetId}:${thumbnail ? "small" : "preview"}`;
    let previewRequest = cullPreviewCache.get(key);
    if (!previewRequest) {
      previewRequest = Promise.resolve().then(() => api.getCullPreview(runId, assetId, thumbnail)).then((result) => result.dataUrl);
      cullPreviewCache.set(key, previewRequest);
      while (cullPreviewCache.size > 200) cullPreviewCache.delete(cullPreviewCache.keys().next().value);
      previewRequest.catch(() => { if (cullPreviewCache.get(key) === previewRequest) cullPreviewCache.delete(key); });
    }
    previewRequest.then((dataUrl) => {
      if (!frame.isConnected) return;
      frame.classList.add("has-preview");
      frame.dataset.loaded = "true";
      frame.innerHTML = '<img alt="" loading="lazy" decoding="async" src="' + dataUrl + '" />';
    }).catch(() => {
      if (!frame.isConnected) return;
      if (thumbnail) {
        const stack = frame.closest(".cull-directory-stack");
        const alternates = JSON.parse(stack?.dataset.cullAlternates || "[]");
        if (alternates.length) {
          frame.dataset.cullThumb = alternates.shift();
          stack.dataset.cullAlternates = JSON.stringify(alternates);
          delete frame.dataset.loading;
          queueCullThumbnail(frame);
          return;
        }
      }
      frame.classList.add("is-unavailable");
      if (!thumbnail) frame.textContent = "Preview unavailable";
    }).finally(() => {
      cullThumbnailActive--;
      pumpCullThumbnailQueue();
    });
  }
}

async function refreshCullPanel() {
  if (!activeProject) return;
  const request = ++cullRefreshRequest;
  const projectId = activeProject.id;
  const albumId = activeAlbumId;
  const directory = activeCullDirectory;
  const navigation = cullDirectoryRequest;
  const offset = currentCullRun?.recommendationPage?.offset || 0;
  try {
    const [sources, latestRun] = await Promise.all([
      api.listCullSources(projectId, albumId),
      api.getLatestCullRun(projectId, albumId),
    ]);
    if (request !== cullRefreshRequest || !activeProject || activeProject.id !== projectId || activeAlbumId !== albumId || navigation !== cullDirectoryRequest) return;
    const run = latestRun && latestRun.runId === cullDirectoryRunId && directory
      ? await api.getCullRun(latestRun.runId, offset, directory) : latestRun;
    if (request !== cullRefreshRequest || !activeProject || activeProject.id !== projectId || activeAlbumId !== albumId || navigation !== cullDirectoryRequest) return;
    currentCullSources = sources || [];
    currentCullRun = run;
    renderCullSources();
    renderCullRun();
  } catch (error) {
    cullStatusElement.textContent = error.message || "Could not load this local Cull collection.";
  }
}

async function openCullDirectory(directory, parent = null) {
  if (!currentCullRun?.runId) return;
  const runId = currentCullRun.runId;
  const request = ++cullDirectoryRequest;
  try {
    const run = await api.getCullRun(runId, 0, directory);
    if (request !== cullDirectoryRequest || currentCullRun?.runId !== runId) return;
    activeCullDirectory = directory;
    cullDirectoryParent = parent;
    currentCullRun = run;
    renderCullRun();
  } catch (error) { showError(error.message || "Could not open this Cull folder."); }
}
cullFilterBarElement.addEventListener("click", (event) => {
  const button = event.target.closest("[data-cull-directory]");
  if (button) void openCullDirectory(button.dataset.cullDirectory);
});
document.querySelector("#cull-directory-back").addEventListener("click", () => {
  if (activeCullDirectory?.startsWith("group:") && cullDirectoryParent) {
    void openCullDirectory(cullDirectoryParent);
    return;
  }
  cullDirectoryRequest++;
  activeCullDirectory = null;
  cullDirectoryParent = null;
  renderCullRun();
});

const colorControlIds = {
  exposureEv: "color-exposure",
  temperature: "color-temperature",
  tint: "color-tint",
  contrast: "color-contrast",
  highlights: "color-highlights",
  shadows: "color-shadows",
  saturation: "color-saturation",
};

function readColorRecipe() {
  const adjustments = Object.fromEntries(Object.entries(colorControlIds).map(([key, id]) => [key, Number(document.querySelector(`#${id}`).value)]));
  return { mode: document.querySelector("#color-mode").value, adjustments };
}

function readColorExportRecipe() {
  const recipe = readColorRecipe();
  return { ...recipe, mode: document.querySelector("#color-export-mode").value };
}

function writeColorRecipe(recipe = {}) {
  document.querySelector("#color-mode").value = ["manual", "auto_basic", "studio_warm", "saved_recipes"].includes(recipe.mode) ? recipe.mode : "manual";
  document.querySelector("#color-saved-preset").value = "";
  for (const [key, id] of Object.entries(colorControlIds)) {
    const input = document.querySelector(`#${id}`);
    input.value = Number(recipe.adjustments?.[key] ?? (key === "contrast" || key === "saturation" ? 1 : 0));
  }
  updateColorControlLabels();
}

function updateColorControlLabels() {
  for (const [key, id] of Object.entries(colorControlIds)) {
    const value = Number(document.querySelector(`#${id}`).value);
    const label = document.querySelector(`#${id}-value`);
    label.textContent = key === "exposureEv" ? `${value.toFixed(2)} EV`
      : key === "contrast" || key === "saturation" ? value.toFixed(2)
        : value.toFixed(3);
  }
}

function renderColorSources() {
  const sourcePanel = document.querySelector("#color-source-panel");
  sourcePanel.hidden = currentColorSources.length === 0;
  document.querySelector("#color-source-caption").textContent = `${currentColorSources.length} linked`;
  colorSourcesElement.innerHTML = currentColorSources.length ? currentColorSources.map((source) =>
    '<div class="color-source-row"><strong>' + escapeHtml(source.name) + '</strong><small>' + (source.enabled ? `${Number(source.ready || 0)} ready · ${Number(source.verifying || 0)} scanning` : "Folder unavailable") + (source.groups?.length ? ' · ' + escapeHtml(source.groups.join(", ")) : "") + '</small><button type="button" class="icon-button remove-color-source" data-folder-id="' + escapeHtml(source.folderId) + '" aria-label="Unlink Color folder">×</button></div>'
  ).join("") : '<p class="quiet-empty">No local Color folders are linked. Add a folder to work without running Cull.</p>';
}

function renderColorGroups() {
  const state = currentColorGrouping?.state;
  const button = document.querySelector("#group-color-lighting");
  const status = document.querySelector("#color-group-status");
  const running = state === "running";
  button.disabled = currentColorItems.length === 0 || running;
  button.textContent = running ? "Grouping lighting…" : state === "completed" ? "Refresh groups" : "Group similar lighting";
  document.querySelector("#cancel-color-grouping").hidden = !running;
  status.textContent = running
    ? `Grouping similar lighting · ${Number(currentColorGrouping.progressDone || 0)} of ${Number(currentColorGrouping.progressTotal || currentColorItems.length)} photos`
    : state === "completed"
      ? `${currentColorGroups.length} similar-lighting groups · applied to the gallery`
      : state === "stale"
        ? "The folder changed. Refresh lighting groups to update the gallery."
        : state === "failed"
          ? currentColorGrouping.errorMessage || "Lighting grouping failed. Try again."
          : state === "cancelled"
            ? "Grouping was cancelled. Run it again to refresh the gallery."
            : "Select Group similar lighting to analyze this collection.";
}

function renderColorItems() {
  document.querySelector("#color-batch-tools").hidden = currentColorItems.length === 0 && !colorExportRunId && currentColorExport?.state !== "failed";
  const filters = [
    { id: "all", label: "All photos", matches: () => true },
    { id: "needs-edit", label: "Ready to edit", matches: (item) => item.recipeStatus !== "applied" },
    { id: "saved", label: "Recipe saved", matches: (item) => item.recipeStatus === "applied" },
  ];
  if (!filters.some((filter) => filter.id === activeColorFilter)) activeColorFilter = "all";
  const savedCount = currentColorItems.filter((item) => item.recipeStatus === "applied").length;
  const readyCount = currentColorItems.length - savedCount;
  const summary = document.querySelector("#color-summary");
  summary.hidden = currentColorItems.length === 0;
  summary.textContent = currentColorItems.length
    ? `${currentColorItems.length.toLocaleString()} loaded · ${readyCount.toLocaleString()} ready to edit · ${savedCount.toLocaleString()} recipes saved${colorHasMore ? " · more available" : ""}`
    : "";
  colorFilterBarElement.hidden = currentColorItems.length === 0;
  colorFilterBarElement.innerHTML = filters.map((filter) => {
    const count = currentColorItems.filter(filter.matches).length;
    return '<button type="button" class="color-filter-button ' + (activeColorFilter === filter.id ? "is-active" : "") + '" data-color-filter="' + filter.id + '" aria-pressed="' + (activeColorFilter === filter.id) + '">' + escapeHtml(filter.label) + '<span>' + count + '</span></button>';
  }).join("");
  const visibleItems = currentColorItems.filter(filters.find((filter) => filter.id === activeColorFilter).matches);
  colorItemsElement.classList.toggle("has-color-items", visibleItems.length > 0);
  const renderCard = (item) => {
    const extension = item.filename.split(".").pop().toLowerCase();
    const raw = ["raw", "arw", "cr2", "cr3", "nef", "nrw", "dng", "raf", "orf", "rw2", "pef", "srw"].includes(extension);
    const format = raw ? "RAW preview" : "JPEG";
    return '<button type="button" class="color-item" data-color-edit="' + escapeHtml(item.assetId) + '" data-source-version="' + escapeHtml(item.sourceVersionId) + '" aria-label="Open ' + escapeHtml(item.filename) + ' in Edit"><span class="color-photo-frame" data-color-thumb="' + escapeHtml(item.assetId) + '" data-color-version="' + escapeHtml(item.sourceVersionId) + '"><span class="color-thumb-loading">Loading preview…</span></span><span class="color-item-main"><span class="color-item-labels"><span class="color-recipe-state ' + (item.recipeStatus === "applied" ? "is-saved" : "") + '">' + (item.recipeStatus === "applied" ? "Recipe saved" : "Ready to edit") + '</span><span class="color-format-badge">' + format + '</span></span><strong title="' + escapeHtml(item.filename) + '">' + escapeHtml(item.filename) + '</strong><span class="color-edit-action">Open in Edit →</span></span></button>';
  };
  const groupedIds = new Set();
  const visibleByKey = new Map(visibleItems.map((item) => [`${item.assetId}:${item.sourceVersionId}`, item]));
  const groupedSections = currentColorGrouping?.state === "completed" ? currentColorGroups.map((group, index) => {
    const members = group.members.map((member) => visibleByKey.get(`${member.assetId}:${member.sourceVersionId}`)).filter(Boolean);
    if (members.length < 2) return "";
    members.forEach((member) => groupedIds.add(`${member.assetId}:${member.sourceVersionId}`));
    return '<section class="color-gallery-group"><h4>Similar lighting <span>' + members.length + ' photos</span></h4><div class="color-gallery-group-grid">' + members.map(renderCard).join("") + '</div></section>';
  }).join("") : "";
  const otherItems = visibleItems.filter((item) => !groupedIds.has(`${item.assetId}:${item.sourceVersionId}`));
  const otherSection = groupedIds.size
    ? '<section class="color-gallery-group color-gallery-other"><h4>Other photos <span>' + otherItems.length + '</span></h4><div class="color-gallery-group-grid">' + otherItems.map(renderCard).join("") + '</div></section>'
    : otherItems.map(renderCard).join("");
  colorItemsElement.innerHTML = visibleItems.length ? groupedSections + otherSection : currentColorItems.length
    ? '<p class="quiet-empty color-no-filter-results">No photos match this filter in the loaded collection.</p>'
    : '<p class="quiet-empty">No verified JPEG or supported RAW photos are available in these Color folders yet.</p>';
  setupColorThumbnailObserver();
  document.querySelector("#color-pagination").hidden = !colorHasMore;
  document.querySelector("#export-color-copies").disabled = currentColorItems.length === 0 || Boolean(colorExportRunId || editedCompressionRunId || currentColorExport?.state === "running");
  document.querySelector("#compress-edited-copies").disabled = currentColorItems.length === 0 || Boolean(colorExportRunId || editedCompressionRunId || currentColorExport?.state === "running");
}

async function startColorGrouping() {
  if (!currentColorItems.length || currentColorGrouping?.state === "running") return;
  currentColorGrouping = { state: "running", progressDone: 0, progressTotal: currentColorItems.length, groups: [] };
  renderCompletionTray();
  renderColorGroups();
  renderColorItems();
  try {
    const started = await api.startColorLightingGroups(activeProject?.id);
    colorGroupingRunId = started.groupingRunId;
    currentColorGrouping = { ...currentColorGrouping, progressTotal: started.total };
    renderColorGroups();
    colorStatusElement.textContent = `Grouping lighting for 0 of ${started.total} photos…`;
  } catch (error) {
    currentColorGrouping = { ...currentColorGrouping, state: "failed", errorMessage: error.message || "Could not start lighting analysis." };
    renderColorGroups();
    colorStatusElement.textContent = currentColorGrouping.errorMessage;
  }
}

function setupColorThumbnailObserver() {
  colorThumbnailObserver?.disconnect();
  const thumbnails = colorItemsElement.querySelectorAll("[data-color-thumb]");
  if (!thumbnails.length) return;
  if (!("IntersectionObserver" in window)) {
    thumbnails.forEach(queueColorThumbnail);
    return;
  }
  colorThumbnailObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      colorThumbnailObserver.unobserve(entry.target);
      queueColorThumbnail(entry.target);
    });
  }, { rootMargin: "450px 0px" });
  thumbnails.forEach((thumbnail) => colorThumbnailObserver.observe(thumbnail));
}

function queueColorThumbnail(frame) {
  if (frame.dataset.loaded || frame.dataset.loading) return;
  frame.dataset.loading = "true";
  colorThumbnailQueue.push(frame);
  pumpColorThumbnailQueue();
}

function pumpColorThumbnailQueue() {
  if (colorThumbnailActive) return;
  let frame = colorThumbnailQueue.shift();
  while (frame && !frame.isConnected) frame = colorThumbnailQueue.shift();
  if (!frame) return;
  colorThumbnailActive = true;
  const key = `${frame.dataset.colorThumb}:${frame.dataset.colorVersion}`;
  let previewRequest = colorThumbnailCache.get(key);
  if (!previewRequest) {
    const item = currentColorItems.find((candidate) => candidate.assetId === frame.dataset.colorThumb && candidate.sourceVersionId === frame.dataset.colorVersion);
    previewRequest = api.getColorThumbnail(frame.dataset.colorThumb, frame.dataset.colorVersion, item?.recipe || null).then((result) => result.dataUrl);
    colorThumbnailCache.set(key, previewRequest);
    while (colorThumbnailCache.size > 200) colorThumbnailCache.delete(colorThumbnailCache.keys().next().value);
    previewRequest.catch(() => { if (colorThumbnailCache.get(key) === previewRequest) colorThumbnailCache.delete(key); });
  }
  previewRequest.then((dataUrl) => {
    if (!frame.isConnected) return;
    frame.classList.add("has-preview");
    frame.dataset.loaded = "true";
    frame.innerHTML = '<img alt="" loading="lazy" decoding="async" src="' + dataUrl + '" />';
  }).catch(() => {
    if (!frame.isConnected) return;
    frame.classList.add("is-unavailable");
    frame.textContent = "Preview unavailable";
  }).finally(() => {
    colorThumbnailActive = false;
    pumpColorThumbnailQueue();
  });
}

async function refreshColorPanel() {
  const projectId = activeProject?.id;
  if (!projectId) return;
  try {
    const [sources, items, grouping, exportRun] = await Promise.all([
      api.listColorSources(projectId), api.listColorItems(projectId, 0), api.getColorLightingGroups(projectId), api.getLatestColorExport(projectId),
    ]);
    if (activeProject?.id !== projectId) return;
    currentColorSources = sources || [];
    currentColorItems = items || [];
    currentColorGrouping = grouping || { state: "none", groups: [] };
    currentColorExport = exportRun;
    currentColorGroups = currentColorGrouping.state === "completed" ? currentColorGrouping.groups || [] : [];
    colorHasMore = currentColorItems.length === 100;
    renderColorSources();
    renderColorGroups();
    renderColorItems();
    if (currentColorExport?.state === "running") {
      document.querySelector("#color-batch-tools").open = true;
      colorExportRunId = currentColorExport.exportRunId;
      document.querySelector("#cancel-color-export").hidden = false;
      document.querySelector("#export-color-copies").disabled = true;
      colorExportStatusElement.hidden = false;
      colorExportStatusElement.textContent = `Exporting ${currentColorExport.progressDone} of ${currentColorExport.progressTotal} corrected JPEGs…`;
    } else if (currentColorExport?.state === "failed") {
      document.querySelector("#color-batch-tools").open = true;
      colorExportRunId = null;
      document.querySelector("#cancel-color-export").hidden = true;
      colorExportStatusElement.hidden = false;
      colorExportStatusElement.textContent = `Previous export stopped after ${currentColorExport.progressDone} of ${currentColorExport.progressTotal}; completed copies remain in the output folder. ${currentColorExport.errors?.[0]?.message || ""}`;
    }
    const verifying = currentColorSources.reduce((sum, source) => sum + Number(source.verifying || 0), 0);
    const unsupported = currentColorSources.reduce((sum, source) => sum + Number(source.unsupported || 0), 0);
    colorStatusElement.textContent = !currentColorSources.length
      ? "Add a local folder to start color correction."
      : currentColorItems.length
        ? "Local photos are ready in your edit library. Open a card to adjust it."
        : verifying
          ? "Photos are still being copied or verified. They will appear here when scanning finishes."
          : unsupported
            ? "No supported JPEG or RAW photos found in the linked folders."
            : "Scanning the linked folders for verified photos.";
  } catch (error) {
    if (activeProject?.id !== projectId) return;
    colorStatusElement.textContent = error.message || "Could not load the local Color workspace.";
  }
}

async function refreshColorPresets() {
  try { currentColorPresets = await api.listColorPresets(); }
  catch { currentColorPresets = []; }
  const select = document.querySelector("#color-saved-preset");
  select.innerHTML = '<option value="">Choose saved preset…</option>' + currentColorPresets.map((preset) =>
    '<option value="' + escapeHtml(preset.presetId) + '">' + escapeHtml(preset.name) + '</option>'
  ).join("");
}

async function openColorEditor(assetId, sourceVersionId, queue = currentColorItems) {
  const nextItem = queue.find((item) => item.assetId === assetId && item.sourceVersionId === sourceVersionId) ||
    currentColorGroups.flatMap((group) => group.members).find((item) => item.assetId === assetId && item.sourceVersionId === sourceVersionId);
  if (!nextItem) return;
  const dialog = document.querySelector("#color-editor");
  if (activeColorItem && activeColorItem !== nextItem) {
    clearTimeout(colorPreviewTimer);
    colorPreviewRequest++;
    await api.closeColorPreview(activeColorItem.assetId, activeColorItem.sourceVersionId).catch(() => {});
  }
  activeColorQueue = queue?.length ? queue : [nextItem];
  activeColorIndex = activeColorQueue.findIndex((item) => item.assetId === assetId && item.sourceVersionId === sourceVersionId);
  activeColorItem = currentColorItems.find((item) => item.assetId === assetId && item.sourceVersionId === sourceVersionId) ||
    currentColorGroups.flatMap((group) => group.members).find((item) => item.assetId === assetId && item.sourceVersionId === sourceVersionId);
  if (!activeColorItem) return;
  colorRecipeDirty = false;
  colorPreviewRequest++;
  clearTimeout(colorPreviewTimer);
  activeColorGroup = currentColorGroups.find((group) => group.members.some((member) => member.assetId === assetId && member.sourceVersionId === sourceVersionId)) || null;
  document.querySelector("#color-editor-title").textContent = activeColorItem.filename;
  document.querySelector("#color-photo-position").textContent = `${activeColorIndex + 1} / ${activeColorQueue.length}${activeColorQueue === currentColorItems && colorHasMore ? "+" : ""}`;
  document.querySelector("#color-photo-previous").disabled = activeColorIndex <= 0;
  document.querySelector("#color-photo-next").disabled = activeColorIndex < 0 || (activeColorIndex >= activeColorQueue.length - 1 && !(activeColorQueue === currentColorItems && colorHasMore));
  const applyGroupButton = document.querySelector("#apply-color-group");
  applyGroupButton.hidden = !activeColorGroup;
  applyGroupButton.textContent = activeColorGroup ? `Apply recipe to ${activeColorGroup.memberCount} photos` : "Apply to lighting group";
  const needsDefaultCorrection = !activeColorItem.recipe;
  writeColorRecipe(activeColorItem.recipe || { mode: "auto_basic" });
  document.querySelector("#color-editor-status").textContent = needsDefaultCorrection ? "Applying lighting-based correction…" : "Loading preview…";
  document.querySelector("#color-before").removeAttribute("src");
  document.querySelector("#color-after").removeAttribute("src");
  if (!dialog.open) dialog.showModal();
  const previewPromise = renderActiveColorPreview({ commit: needsDefaultCorrection, cacheResult: true });
  void refreshColorPresets();
  if (needsDefaultCorrection) {
    const requestId = colorPreviewRequest;
    void api.getColorThumbnail(assetId, sourceVersionId).then((result) => {
      if (requestId !== colorPreviewRequest || activeColorItem?.assetId !== assetId) return;
      const before = document.querySelector("#color-before");
      const after = document.querySelector("#color-after");
      if (!before.src) before.src = result.dataUrl;
      if (!after.src) after.src = result.dataUrl;
    }).catch(() => {});
  }
  await previewPromise;
}

async function renderActiveColorPreview({ commit = false, cacheResult = false } = {}) {
  if (!activeColorItem) return;
  const requestId = ++colorPreviewRequest;
  const item = activeColorItem;
  const status = document.querySelector("#color-editor-status");
  const button = document.querySelector("#render-color-preview");
  if (commit) button.disabled = true;
  status.textContent = commit ? "Saving this photo’s recipe…" : "Updating preview…";
  try {
    const result = await api.getColorPreview(item.assetId, item.sourceVersionId, readColorRecipe(), { persist: commit, cacheResult });
    if (requestId !== colorPreviewRequest || activeColorItem !== item) return;
    document.querySelector("#color-before").src = result.before;
    document.querySelector("#color-after").src = result.after;
    if (commit) {
      item.recipe = result.recipe;
      item.recipeStatus = "applied";
      if (activeColorItem === item) writeColorRecipe(result.recipe);
      colorThumbnailCache.set(`${item.assetId}:${item.sourceVersionId}`, Promise.resolve(result.after));
      colorRecipeDirty = false;
      renderColorItems();
      status.textContent = "Recipe saved for this photo version.";
    } else {
      status.textContent = colorRecipeDirty ? "Live preview · release the slider to save" : "Preview ready";
    }
  } catch (error) {
    if (requestId === colorPreviewRequest && activeColorItem === item) status.textContent = error.message || "Could not render this color preview.";
  } finally {
    if (requestId === colorPreviewRequest) button.disabled = false;
  }
}

function scheduleColorPreview(commit = false) {
  if (!activeColorItem) return;
  if (commit) colorRecipeDirty = true;
  colorPreviewRequest++;
  clearTimeout(colorPreviewTimer);
  document.querySelector("#color-editor-status").textContent = commit ? "Updating preview and saving recipe…" : "Updating live preview…";
  colorPreviewTimer = setTimeout(() => void renderActiveColorPreview({ commit, cacheResult: commit }), 120);
}

function setColorZoom(value) {
  colorZoom = Math.max(1, Math.min(5, value));
  if (colorZoom === 1) colorZoomPan = { x: 0, y: 0 };
  const transform = `translate(${colorZoomPan.x}px, ${colorZoomPan.y}px) scale(${colorZoom})`;
  document.querySelectorAll(".color-zoom-image-window img").forEach((image) => { image.style.transform = transform; });
  document.querySelector("#color-zoom-reset").textContent = `${Math.round(colorZoom * 100)}%`;
}

function showColorZoom() {
  const before = document.querySelector("#color-before");
  const after = document.querySelector("#color-after");
  if (!before?.src || !after?.src) return;
  const dialog = document.querySelector("#color-image-zoom");
  document.querySelector("#color-zoom-before").src = before.src;
  document.querySelector("#color-zoom-after").src = after.src;
  document.querySelector("#color-zoom-label").textContent = "Original and edited · synchronized zoom";
  colorZoomPan = { x: 0, y: 0 };
  setColorZoom(1);
  if (!dialog.open) dialog.showModal();
}

function renderProjectFolders() {
  if (!snapshot || !activeProject) return;
  const folders = (snapshot.folders || []).filter((folder) => folder.projectId === activeProject.id && (folder.albumId || "") === (activeAlbumId || ""));
  document.querySelector("#folder-list").innerHTML = folders.length ? folders.map((folder) =>
    '<div class="folder-row"><span class="folder-icon" aria-hidden="true">▱</span><span class="folder-details"><strong>' + escapeHtml(folder.path.split(/[\\/]/).filter(Boolean).at(-1) || folder.path) + '</strong><small title="' + escapeHtml(folder.path) + '">' + escapeHtml(folder.path) + '</small><em>' + (folder.policy === "desktop_compressed_upload" ? `Compress, index & upload · ${folder.structure?.routes?.length || 0} album routes` : "Index only") + '</em></span><button type="button" class="icon-button remove-folder" data-folder-id="' + escapeHtml(folder.id) + '" aria-label="Remove folder">×</button></div>'
  ).join("") : '<p class="quiet-empty">No folders are linked to this album.</p>';
  document.querySelector("#drive-list").innerHTML = (snapshot.drives || []).map((drive) =>
    '<div class="drive-row"><span class="drive-marker" aria-hidden="true">▱</span><span><strong>' + escapeHtml(drive.displayName) + '</strong><small>' + escapeHtml(drive.state === "available" ? "Available" : drive.state === "conflict" ? "Identity conflict" : "Offline") + '</small></span></div>'
  ).join("");
}

function visibleMedia() {
  return (cloudSearchFilter ? cloudSearchResults : (detail?.media || [])).filter((item) => activeCollection === "clientLikes" ? item.clientLiked : activeCollection === "myLikes" ? item.likedByMe : true);
}

function currentCloudSearchKey() {
  return activeViewMode === "cloud" && activeProject && !activeCollection ? `${activeProject.id}:${activeAlbumId || ""}` : "";
}

function setCloudSearchState(ready, message) {
  cloudSearchReady = ready;
  const status = document.querySelector("#cloud-search-status");
  const pointerSearch = document.querySelector("#pointer-search-open");
  pointerSearch.disabled = !ready;
  pointerSearch.title = ready ? `${activeAlbumId ? "Search photos in this album" : "Search photos across this project"} · ${message}` : message;
  status.hidden = ready || !currentCloudSearchKey();
  if (status.textContent !== message) status.textContent = message;
}

function setCloudSearchPanel(open) {
  const panel = document.querySelector("#cloud-search-panel");
  panel.hidden = !open;
  document.querySelector("#pointer-search-open").setAttribute("aria-expanded", String(open));
  if (open) document.querySelector("#cloud-search-query").focus();
}

function clearCloudFilter() {
  cloudSearchRun++;
  cloudSearchFilter = "";
  cloudSearchResults = [];
  document.querySelector("#cloud-search-query").value = "";
  document.querySelector("#cloud-search-message").textContent = "";
  document.querySelector("#cloud-search-form button[type=submit]").disabled = false;
  setCloudSearchPanel(false);
}

for (const selector of ["#cloud-filter-clear", "#cloud-search-clear"]) {
  document.querySelector(selector).addEventListener("click", () => {
    clearCloudFilter();
    renderProjectDetail();
  });
}
document.querySelector("#cloud-search-close").addEventListener("click", () => setCloudSearchPanel(false));
document.querySelector("#cloud-search-panel").addEventListener("keydown", (event) => {
  if (event.key === "Escape") setCloudSearchPanel(false);
});

async function refreshCloudSearchStatus() {
  const key = currentCloudSearchKey();
  document.querySelector("#pointer-search-open").hidden = !key;
  if (key !== cloudSearchKey) {
    cloudSearchKey = key;
    cloudSearchCheckedAt = 0;
    cloudSearchRequest++;
    clearCloudFilter();
    setCloudSearchState(false, "Checking indexing…");
  }
  if (!key || Date.now() - cloudSearchCheckedAt < 15000) return;
  cloudSearchCheckedAt = Date.now();
  const request = ++cloudSearchRequest;
  try {
    const result = await api.cloudImageSearch(activeProject.id, activeAlbumId);
    if (request !== cloudSearchRequest || key !== currentCloudSearchKey()) return;
    const message = result.total ? `${result.indexed} of ${result.total} photos indexed` : "No photos to search yet";
    setCloudSearchState(Boolean(result.ready), message);
    if (!result.ready) {
      setCloudSearchPanel(false);
      if (cloudSearchFilter) { clearCloudFilter(); if (detail) renderProjectDetail(); }
    }
  } catch {
    if (request === cloudSearchRequest && key === currentCloudSearchKey()) {
      setCloudSearchState(false, "Search unavailable · check cloud connection");
      setCloudSearchPanel(false);
    }
  }
}

document.querySelector("#pointer-search-open").addEventListener("click", () => {
    if (!cloudSearchReady || cloudSearchKey !== currentCloudSearchKey()) return;
    const panel = document.querySelector("#cloud-search-panel");
    panel.classList.add("is-pointer-search");
    setCloudSearchPanel(panel.hidden);
  });

document.querySelector("#cloud-search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!cloudSearchReady || cloudSearchKey !== currentCloudSearchKey()) return;
  const key = cloudSearchKey;
  const run = ++cloudSearchRun;
  const submit = event.currentTarget.querySelector("button[type=submit]");
  const message = document.querySelector("#cloud-search-message");
  const query = document.querySelector("#cloud-search-query").value.trim();
  if (query.length < 2) return;
  submit.disabled = true;
  message.textContent = "Filtering photos…";
  try {
    const response = await api.cloudImageSearch(activeProject.id, activeAlbumId, query);
    if (key !== currentCloudSearchKey() || run !== cloudSearchRun) return;
    const existing = new Map((detail?.media || []).map((item) => [item.id, item]));
    cloudSearchResults = (response.matches || []).map((item) => ({ ...existing.get(item.id), ...item.mediaFile, ...item, previewUrl: item.url || existing.get(item.id)?.previewUrl }));
    cloudSearchFilter = query;
    selectedMediaIds.clear();
    message.textContent = "";
    setCloudSearchPanel(false);
    renderProjectDetail();
    document.querySelector("#cloud-filter-bar").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    if (key === currentCloudSearchKey() && run === cloudSearchRun) {
      message.textContent = error.message || "Search could not be completed.";
      cloudSearchCheckedAt = 0;
    
    }
  } finally {
    if (run === cloudSearchRun) submit.disabled = false;
  }
});

function showViewer(index) {
  const items = visibleMedia();
  if (!items.length) return;
  viewerIndex = (index + items.length) % items.length;
  viewerZoom = 1;
  viewerPan = { x: 0, y: 0 };
  const item = items[viewerIndex];
  document.querySelector("#viewer-link-edited").hidden = activeViewMode === "studio" || item.mediaType !== "PHOTO";
  document.querySelector("#viewer-media").innerHTML = item.previewUrl
    ? item.mediaType === "VIDEO" ? '<video src="' + escapeHtml(item.previewUrl) + '" controls autoplay></video>' : '<img id="viewer-image" draggable="false" src="' + escapeHtml(item.previewUrl) + '" alt="' + escapeHtml(item.filename) + '" />'
    : '<span>Media preview unavailable</span>';
  document.querySelector("#viewer-download").href = item.previewUrl || "#";
  document.querySelector("#viewer-download").download = item.filename;
  document.querySelector("#viewer-counter").textContent = `${viewerIndex + 1} / ${items.length} · ${item.filename}`;
  const dialog = document.querySelector("#media-viewer");
  if (!dialog.open) dialog.showModal();
}
async function toggleMediaLike(item) {
  const next = !item.likedByMe;
  item.likedByMe = next;
  renderProjectDetail();
  try {
    await api.setMediaLike(item.id, next);
    if (activeCollection) renderProjectDetail();
  } catch (error) {
    item.likedByMe = !next;
    renderProjectDetail();
    showError(error.message || "Could not update the like.");
  }
}
async function assignAlbumCover(item) {
  if (!activeProject || !activeAlbumId || item.mediaType === "VIDEO") return;
  const buttons = document.querySelectorAll("[data-media-action='set-cover']");
  buttons.forEach((button) => { button.disabled = true; });
  try {
    await api.setAlbumCover(activeProject.id, activeAlbumId, item.id);
    showNotice(`“${item.filename}” is now the cover for this album.`);
  } catch (error) {
    showError(error.message || "Could not set this photo as the album cover.");
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}
for (const grid of [mediaGrid, document.querySelector("#video-grid")]) grid.addEventListener("click", (event) => {
  const card = event.target.closest("[data-media-id]");
  if (!card || !detail) return;
  const item = visibleMedia().find((media) => media.id === card.dataset.mediaId);
  if (!item) return;
  const action = event.target.closest("[data-media-action]")?.dataset.mediaAction || "primary";
  if (action === "set-cover") void assignAlbumCover(item);
  else if (action === "like" || (action === "primary" && pointerMode === "like")) void toggleMediaLike(item);
  else if (action === "select" || (action === "primary" && pointerMode === "select")) {
    selectedMediaIds.has(item.id) ? selectedMediaIds.delete(item.id) : selectedMediaIds.add(item.id);
    renderProjectDetail();
  } else showViewer(visibleMedia().findIndex((media) => media.id === item.id));
});
document.querySelectorAll("[data-pointer-mode]").forEach((button) => button.addEventListener("click", () => {
  pointerMode = button.dataset.pointerMode;
  selectedMediaIds.clear();
  document.body.dataset.pointerMode = pointerMode;
  document.querySelector("#selection-menu").hidden = true;
  const cursor = document.querySelector("#magic-cursor-indicator");
  cursor.className = `magic-cursor-indicator is-${pointerMode}`;
  const paths = { open: "M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Zm9.5-2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z", like: "M20.8 8.8c0 5.1-8.8 10.1-8.8 10.1S3.2 13.9 3.2 8.8a4.4 4.4 0 0 1 8.8-1.1 4.4 4.4 0 0 1 8.8 1.1Z", select: "M5 12.5 9.5 17 19 7" };
  cursor.querySelector("path").setAttribute("d", paths[pointerMode]);
  document.querySelectorAll("[data-pointer-mode]").forEach((option) => {
    option.classList.toggle("is-active", option === button);
    option.setAttribute("aria-pressed", String(option === button));
  });
  renderProjectDetail();
}));
document.addEventListener("pointermove", (event) => {
  const cursor = document.querySelector("#magic-cursor-indicator");
  cursor.hidden = activeViewMode !== "cloud" || !event.target.closest?.(".media-tile-visual");
  if (!cursor.hidden) {
    cursor.style.left = `${event.clientX + 12}px`;
    cursor.style.top = `${event.clientY + 12}px`;
  }
}, { passive: true });
document.addEventListener("pointerleave", () => { document.querySelector("#magic-cursor-indicator").hidden = true; });
window.addEventListener("blur", () => { document.querySelector("#magic-cursor-indicator").hidden = true; });
document.querySelector("#selection-clear").addEventListener("click", () => { selectedMediaIds.clear(); renderProjectDetail(); });
document.querySelector("#selection-like").addEventListener("click", async () => { for (const item of visibleMedia().filter((media) => selectedMediaIds.has(media.id))) if (!item.likedByMe) await toggleMediaLike(item); selectedMediaIds.clear(); renderProjectDetail(); });
const selectionDialog = document.querySelector("#selection-action-dialog");
const selectionConfirm = document.querySelector("#selection-action-confirm");
const selectionCancel = document.querySelector("#selection-action-cancel");
const selectionActionStatus = document.querySelector("#selection-action-status");
let selectionAction = null;
let selectionBusy = false;
function albumDestinations(albums) {
  const result = [{ id: null, label: "Project root" }];
  const visited = new Set();
  function visit(parent, depth) {
    for (const album of albums.filter(a => (a.parentAlbumId || null) === parent)) {
      if (visited.has(album.id)) continue;
      visited.add(album.id);
      result.push({ id: album.id, label: "　".repeat(depth) + album.name });
      visit(album.id, depth + 1);
    }
  }
  visit(null, 0);
  return result;
}
async function openSelectionAction(action) {
  if (!activeProject || !selectedMediaIds.size || selectionBusy) return;
  selectionAction = action;
  const count = selectedMediaIds.size;
  document.querySelector("#selection-action-title").textContent = action === "move" ? "Move selected media" : "Delete selected media";
  document.querySelector("#selection-action-copy").textContent = action === "move"
    ? `Choose where to move ${count} selected item${count === 1 ? "" : "s"}.`
    : `Permanently delete ${count} selected item${count === 1 ? "" : "s"} from Haven and Backblaze B2? Local source files will remain on their drives.`;
  document.querySelector("#selection-destination-label").hidden = action !== "move";
  selectionConfirm.textContent = action === "move" ? "Move media" : "Delete permanently";
  selectionConfirm.classList.toggle("is-danger", action === "delete");
  selectionConfirm.disabled = action === "move";
  selectionActionStatus.textContent = action === "move" ? "Loading albums…" : "";
  selectionDialog.showModal();
  if (action === "move") {
    try {
      const { albums } = await api.mediaActionAlbums(activeProject.id);
      if (!selectionDialog.open || selectionAction !== "move") return;
      const select = document.querySelector("#selection-destination");
      select.replaceChildren(...albumDestinations(albums).map(album => new Option(album.label, album.id || "")));
      select.value = activeAlbumId || "";
      selectionActionStatus.textContent = "";
      selectionConfirm.disabled = false;
    } catch (error) {
      if (selectionDialog.open && selectionAction === "move") {
        selectionActionStatus.textContent = "Could not load destination albums from Haven Cloud. ";
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "secondary-button";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => { selectionDialog.close(); void openSelectionAction("move"); }, { once: true });
        selectionActionStatus.append(retry);
      }
    }
  }
}
document.querySelector("#selection-move").addEventListener("click", () => void openSelectionAction("move"));
document.querySelector("#selection-delete").addEventListener("click", () => void openSelectionAction("delete"));
selectionCancel.addEventListener("click", () => { if (!selectionBusy) selectionDialog.close(); });
selectionDialog.addEventListener("cancel", event => { if (selectionBusy) event.preventDefault(); });
selectionConfirm.addEventListener("click", async () => {
  if (selectionBusy || !activeProject || !selectionAction) return;
  const projectId = activeProject.id;
  const ids = [...selectedMediaIds];
  const action = selectionAction;
  const destination = document.querySelector("#selection-destination").value || null;
  selectionBusy = true;
  selectionConfirm.disabled = selectionCancel.disabled = true;
  let completed = 0;
  const failures = [];
  try {
    const batchSize = action === "delete" ? 1 : 50;
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      selectionActionStatus.textContent = `${completed} of ${ids.length} completed…`;
      try {
        await api.mediaAction(projectId, action, batch, destination);
        completed += batch.length;
        for (const id of batch) selectedMediaIds.delete(id);
      } catch (error) { failures.push(error.message || "Action failed."); }
    }
    if (completed) {
      clearCloudFilter();
      await loadProjectDetail();
    }
    if (failures.length) {
      selectionActionStatus.textContent = `${completed} completed. ${failures[0]}`;
    } else {
      selectionDialog.close();
      showNotice(action === "move" ? "Selected media moved." : "Selected media permanently deleted.");
    }
  } finally {
    selectionBusy = false;
    selectionConfirm.disabled = selectionCancel.disabled = false;
    renderProjectDetail();
  }
});
document.querySelector("#viewer-link-edited").addEventListener("click", async () => {
  const item = visibleMedia()[viewerIndex];
  if (!activeProject || !item || item.mediaType !== "PHOTO") return;
  const button = document.querySelector("#viewer-link-edited");
  button.disabled = true;
  try {
    const result = await api.linkEditedPhoto(activeProject.id, item.id);
    if (result.cancelled) return;
    const failure = result.results.find(entry => !entry.ok);
    if (failure) throw new Error(failure.error);
    document.querySelector("#media-viewer").close();
    await loadProjectDetail();
    showNotice("Edited JPEG linked to the existing gallery photo.");
  } catch (error) {
    document.querySelector("#viewer-counter").textContent = error.message || "Could not link the edited JPEG.";
  }
  finally { button.disabled = false; }
});
document.querySelector(".viewer-close").addEventListener("click", () => document.querySelector("#media-viewer").close());
document.querySelector("#media-viewer").addEventListener("click", (event) => { if (event.target === event.currentTarget) event.currentTarget.close(); });
document.querySelector(".viewer-prev").addEventListener("click", () => showViewer(viewerIndex - 1));
document.querySelector(".viewer-next").addEventListener("click", () => showViewer(viewerIndex + 1));
document.querySelector("#viewer-zoom-in").addEventListener("click", () => setViewerZoom(viewerZoom + 0.25));
document.querySelector("#viewer-zoom-out").addEventListener("click", () => setViewerZoom(viewerZoom - 0.25));
document.querySelector("#viewer-zoom-reset").addEventListener("click", () => setViewerZoom(1));
function setViewerZoom(value) {
  viewerZoom = Math.max(1, Math.min(4, value));
  if (viewerZoom === 1) viewerPan = { x: 0, y: 0 };
  const image = document.querySelector("#viewer-image");
  if (image) image.style.transform = `translate(${viewerPan.x}px, ${viewerPan.y}px) scale(${viewerZoom})`;
  document.querySelector("#viewer-zoom-reset").textContent = `${Math.round(viewerZoom * 100)}%`;
}
let viewerDrag = null;
document.querySelector("#viewer-media").addEventListener("pointerdown", (event) => {
  if (event.target.id !== "viewer-image" || viewerZoom <= 1) return;
  viewerDrag = { x: event.clientX, y: event.clientY, panX: viewerPan.x, panY: viewerPan.y };
  event.target.setPointerCapture(event.pointerId);
});
document.querySelector("#viewer-media").addEventListener("pointermove", (event) => {
  if (!viewerDrag || event.target.id !== "viewer-image") return;
  viewerPan = { x: viewerDrag.panX + event.clientX - viewerDrag.x, y: viewerDrag.panY + event.clientY - viewerDrag.y };
  event.target.style.transform = `translate(${viewerPan.x}px, ${viewerPan.y}px) scale(${viewerZoom})`;
});
document.querySelector("#viewer-media").addEventListener("pointerup", () => { viewerDrag = null; });
document.addEventListener("keydown", (event) => {
  const dialog = document.querySelector("#media-viewer");
  if (!dialog.open) return;
  if (event.key === "Escape") { dialog.close(); return; }
  if (event.key === "ArrowLeft") { event.preventDefault(); showViewer(viewerIndex - 1); }
  else if (event.key === "ArrowRight") { event.preventDefault(); showViewer(viewerIndex + 1); }
  else if (event.key === "+" || event.key === "=") { event.preventDefault(); setViewerZoom(viewerZoom + 0.25); }
  else if (event.key === "-") { event.preventDefault(); setViewerZoom(viewerZoom - 0.25); }
  else if (event.key === "0") { event.preventDefault(); setViewerZoom(1); }
});
document.addEventListener("keydown", (event) => {
  if (!document.querySelector("#color-editor").open || document.querySelector("#color-image-zoom").open) return;
  if (event.target.matches("input, select, textarea, button")) return;
  if (event.key === "ArrowLeft" && activeColorIndex > 0) {
    event.preventDefault();
    const item = activeColorQueue[activeColorIndex - 1];
    void openColorEditor(item.assetId, item.sourceVersionId, activeColorQueue);
  } else if (event.key === "ArrowRight" && activeColorIndex >= 0 && activeColorIndex < activeColorQueue.length - 1) {
    event.preventDefault();
    const item = activeColorQueue[activeColorIndex + 1];
    void openColorEditor(item.assetId, item.sourceVersionId, activeColorQueue);
  }
});

async function refreshSnapshot() {
  try { renderSnapshot(await api.getSnapshot()); } catch { /* The main process also publishes snapshots as jobs change. */ }
}

document.querySelector("#cloud-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  try {
    renderSnapshot(await api.startDevicePairing({ baseUrl: document.querySelector("#cloud-url").value, deviceName: document.querySelector("#device-name").value }));
  } catch (error) { showError(error.message || "Could not enroll this desktop."); }
});

document.querySelector("#revoke-device").addEventListener("click", async (event) => {
  if (!window.confirm("Revoke this desktop's Haven Cloud access? The local catalogue and source files will remain on this computer.")) return;
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Revoking…";
  showError("");
  try {
    renderSnapshot(await api.revokeDeviceEnrollment());
    showNotice("This desktop was revoked. Its local catalogue and source files were kept.");
  } catch (error) {
    showError(error.message || "Could not revoke this desktop.");
  } finally {
    button.disabled = false;
    button.textContent = "Revoke this desktop";
  }
});

document.querySelector("#settings-toggle").addEventListener("click", () => {
  const open = connectionPanel.hidden;
  connectionPanel.dataset.open = open ? "true" : "";
  connectionPanel.hidden = !open;
});
const projectSettingsDialog = document.querySelector("#cloud-project-settings-dialog");
const settingsForm = document.querySelector("#cloud-project-settings-form");
const settingsNoProject = document.querySelector("#settings-no-project");
const settingsLimit = document.querySelector("#settings-like-limit");
const settingsMessage = document.querySelector("#settings-like-message");
const settingsSave = document.querySelector("#settings-like-save");
const settingsName = document.querySelector("#settings-project-name");
const settingsDescription = document.querySelector("#settings-project-description");
const settingsCompression = document.querySelector("#settings-compression");
const settingsAlbumName = document.querySelector("#settings-album-name");
const settingsAlbumContext = document.querySelector("#settings-album-context");
const settingsAlbumSection = document.querySelector(".settings-album-section");
const settingsRename = document.querySelector("#settings-album-rename");
const settingsDeleteProject = document.querySelector("#settings-project-delete");
const settingsDeleteAlbum = document.querySelector("#settings-album-delete");
const settingsConfirm = document.querySelector("#settings-confirm");
const settingsConfirmName = document.querySelector("#settings-confirm-name");
const settingsConfirmDelete = document.querySelector("#settings-confirm-delete");
let settingsLoadVersion = 0;
let settingsAlbums = [];
let settingsCurrent = null;
let settingsProjectId = null;
let settingsDeletion = null;
let settingsBusy = false;

function selectedSettingsAlbum() {
  if (!activeAlbumId || settingsCurrent?.id !== activeProject?.id) return null;
  return settingsAlbums.find(album => album.id === activeAlbumId) || null;
}
function cancelSettingsDeletion() {
  settingsDeletion = null;
  settingsConfirm.hidden = true;
  settingsConfirmName.value = "";
  settingsConfirmDelete.disabled = true;
}
function updateSettingsAlbum() {
  cancelSettingsDeletion();
  const album = selectedSettingsAlbum();
  settingsAlbumSection.hidden = !album;
  settingsAlbumName.value = album?.name || "";
  settingsAlbumName.placeholder = album ? "" : "No album open";
  settingsAlbumContext.textContent = album
    ? "Editing the album currently open in the gallery."
    : "Open an album in this project to rename or delete it.";
  settingsAlbumName.disabled = !album || settingsBusy;
  settingsRename.disabled = !album || settingsBusy;
  settingsDeleteAlbum.disabled = !album || settingsBusy;
}
function setSettingsBusy(busy) {
  settingsBusy = busy;
  settingsSave.disabled = busy || !settingsCurrent;
  settingsDeleteProject.disabled = busy || !settingsCurrent;
  settingsAlbumName.disabled = busy || !selectedSettingsAlbum();
  settingsRename.disabled = busy || !selectedSettingsAlbum();
  settingsDeleteAlbum.disabled = busy || !selectedSettingsAlbum();
}
function fillSettingsAlbums(albums) {
  settingsAlbums = albums;
  updateSettingsAlbum();
}
async function loadProjectSettings() {
  const version = ++settingsLoadVersion;
  settingsCurrent = null;
  fillSettingsAlbums([]);
  setSettingsBusy(false);
  settingsMessage.textContent = "Loading settings…";
  if (!settingsProjectId) { settingsMessage.textContent = ""; return; }
  try {
    const { project, albums } = await api.projectSettings(settingsProjectId);
    if (version !== settingsLoadVersion) return;
    settingsCurrent = project;
    settingsName.value = project.name;
    settingsDescription.value = project.description || "";
    settingsCompression.checked = Boolean(project.compressionEnabled);
    settingsLimit.value = project.clientLikeLimit == null ? "" : String(project.clientLikeLimit);
    fillSettingsAlbums(albums || []);
    settingsMessage.textContent = "";
    setSettingsBusy(false);
  } catch (error) {
    if (version === settingsLoadVersion) settingsMessage.textContent = error.message || "Could not load settings.";
  }
}
document.querySelector("#cloud-settings").addEventListener("click", async () => {
  settingsProjectId = activeProject?.id || null;
  settingsCurrent = null;
  settingsForm.hidden = !settingsProjectId;
  settingsNoProject.hidden = Boolean(settingsProjectId);
  setSettingsBusy(false);
  projectSettingsDialog.showModal();
  await loadProjectSettings();
});
projectSettingsDialog.addEventListener("close", () => { ++settingsLoadVersion; });
async function refreshAfterSettings() {
  const result = await api.listProjects();
  projects = result.projects || [];
  if (activeProject) {
    const updated = projects.find(project => project.id === activeProject.id);
    if (!updated) {
      activeProject = null; activeAlbumId = null; activeCollection = null; albumTrail = []; detail = null;
    } else {
      activeProject = updated;
      await loadProjectDetail();
    }
  }
  renderProjects();
}
document.querySelector("#cloud-project-settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!settingsCurrent || settingsBusy) return;
  const limit = settingsLimit.value.trim() === "" ? null : Number(settingsLimit.value);
  if (limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > 2147483647)) return;
  setSettingsBusy(true);
  try {
    const { project } = await api.updateProjectSettings(settingsCurrent.id, {
      name: settingsName.value.trim(),
      description: settingsDescription.value, clientLikeLimit: limit
    });
    settingsCurrent = project;
    settingsMessage.textContent = "Settings saved.";
    await refreshAfterSettings().catch(() => {});
  } catch (error) { settingsMessage.textContent = error.message || "Could not save settings."; }
  finally { setSettingsBusy(false); }
});
settingsRename.addEventListener("click", async () => {
  const album = selectedSettingsAlbum();
  const name = settingsAlbumName.value.trim();
  if (!album || !name || settingsBusy) return;
  setSettingsBusy(true);
  try {
    await api.manageProjectAlbum(settingsCurrent.id, "rename", { albumId: album.id, name });
    album.name = name;
    fillSettingsAlbums(settingsAlbums);
    if (albumTrail.some(item => item.id === album.id)) albumTrail = albumTrail.map(item => item.id === album.id ? { ...item, name } : item);
    settingsMessage.textContent = "Album renamed.";
    await refreshAfterSettings().catch(() => {});
  } catch (error) { settingsMessage.textContent = error.message || "Could not rename album."; }
  finally { setSettingsBusy(false); }
});
function requestSettingsDeletion(kind) {
  const target = kind === "project" ? settingsCurrent : selectedSettingsAlbum();
  if (!target) return;
  settingsDeletion = { kind, id: target.id, name: target.name };
  document.querySelector("#settings-confirm-copy").textContent = kind === "project"
    ? "Delete this project from the workspace and revoke its share links? Stored files are retained in cloud storage."
    : "Delete this album and its share links? Its photos and sub-albums will move to the parent album or project.";
  settingsConfirm.hidden = false;
  settingsConfirmName.value = "";
  settingsConfirmDelete.disabled = true;
  settingsConfirmName.focus();
}
settingsDeleteProject.addEventListener("click", () => requestSettingsDeletion("project"));
settingsDeleteAlbum.addEventListener("click", () => requestSettingsDeletion("album"));
document.querySelector("#settings-confirm-cancel").addEventListener("click", cancelSettingsDeletion);
settingsConfirmName.addEventListener("input", () => {
  settingsConfirmDelete.disabled = !settingsDeletion || settingsConfirmName.value !== settingsDeletion.name || settingsBusy;
});
settingsConfirmDelete.addEventListener("click", async () => {
  const deletion = settingsDeletion;
  if (!deletion || settingsConfirmName.value !== deletion.name || settingsBusy) return;
  setSettingsBusy(true);
  settingsConfirmDelete.disabled = true;
  try {
    if (deletion.kind === "project") {
      await api.deleteCloudProject(deletion.id, settingsConfirmName.value);
      projects = projects.filter(project => project.id !== deletion.id);
      if (activeProject?.id === deletion.id) {
        activeProject = null; activeAlbumId = null; activeCollection = null; albumTrail = []; detail = null;
      }
      settingsCurrent = null;
      cancelSettingsDeletion();
      projectSettingsDialog.close();
      renderProjects();
      await refreshAfterSettings().catch(() => {});
      showNotice("Project deleted from the workspace.");
    } else {
      await api.manageProjectAlbum(settingsCurrent.id, "delete", { albumId: deletion.id, confirmation: settingsConfirmName.value });
      if (albumTrail.some(item => item.id === deletion.id) && activeProject?.id === settingsCurrent.id) {
        const index = albumTrail.findIndex(item => item.id === deletion.id);
        albumTrail = albumTrail.slice(0, index);
        activeAlbumId = albumTrail.at(-1)?.id || null;
      }
      await loadProjectSettings();
      settingsMessage.textContent = "Album deleted.";
      await refreshAfterSettings().catch(() => {});
    }
  } catch (error) {
    settingsMessage.textContent = error.message || "Could not delete.";
    settingsConfirmDelete.disabled = false;
  } finally { setSettingsBusy(false); }
});
document.querySelector("#settings-connection-open").addEventListener("click", () => {
  projectSettingsDialog.close();
  if (connectionPanel.hidden) document.querySelector("#settings-toggle").click();
  connectionPanel.scrollIntoView({ behavior: "smooth", block: "start" });
});

document.querySelector("#cloud-upload").addEventListener("click", () => {
  if (!activeProject) return;
  document.querySelector("#cloud-upload-message").textContent = "";
  document.querySelector("#cloud-upload-dialog").showModal();
});

const cloudShareDialog = document.querySelector("#cloud-share-dialog");
const cloudShareForm = document.querySelector("#cloud-share-form");
const cloudShareMessage = document.querySelector("#cloud-share-message");
let cloudShareMode = "link";
let cloudShareText = "";
function setShareHeader(mode, complete = false) {
  const setup = Boolean(mode);
  const mark = document.querySelector("#share-header-mark");
  mark.innerHTML = mode === "link"
    ? '<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/></svg>'
    : mode === "email"
      ? '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/></svg>'
      : '<svg viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 10.5 6.8-4m-6.8 7 6.8 4"/></svg>';
  document.querySelector("#share-header-kicker").textContent = setup ? complete ? "PROJECT SHARING · READY" : "PROJECT SHARING · SETUP" : "PROJECT ACCESS";
  document.querySelector("#share-header-title").textContent = setup
    ? complete ? mode === "link" ? "Your link is ready" : "Your invitations are ready" : mode === "link" ? "Create a PIN link" : "Invite by email"
    : "Share this project";
  document.querySelector("#share-header-copy").textContent = setup
    ? `${complete ? "Access to" : "Sharing"} ${activeProject?.name || "this project"}` : "Choose who can view the full gallery.";
  document.querySelector("#cloud-share-project-name").hidden = setup;
  const step = document.querySelector("#share-step");
  step.hidden = !setup;
  step.textContent = complete ? "02 / 02" : "01 / 02";
  document.querySelector(".flow-tabs").hidden = setup;
}
function showShareTab(download) {
  setShareHeader(null);
  document.querySelector("#share-access-tab").setAttribute("aria-selected", String(!download));
  document.querySelector("#share-download-tab").setAttribute("aria-selected", String(download));
  document.querySelector("#share-methods").hidden = download;
  document.querySelector("#share-download-panel").hidden = !download;
  cloudShareForm.hidden = true;
  document.querySelector("#cloud-share-result").hidden = true;
  cloudShareMessage.textContent = "";
}
document.querySelector("#cloud-share").addEventListener("click", () => {
  if (!activeProject) return;
  cloudShareForm.reset();
  document.querySelector("#share-guest-length").hidden = true;
  cloudShareText = "";
  document.querySelector("#cloud-share-project-name").textContent = activeProject.name;
  showShareTab(false);
  cloudShareDialog.showModal();
});
document.querySelector("#share-access-tab").addEventListener("click", () => showShareTab(false));
document.querySelector("#share-download-tab").addEventListener("click", () => showShareTab(true));
function chooseShareMode(mode) {
  cloudShareMode = mode;
  setShareHeader(mode);
  document.querySelector("#share-methods").hidden = true;
  document.querySelector("#share-email-field").hidden = mode !== "email";
  document.querySelector("#share-pin-settings").hidden = mode !== "link";
  cloudShareForm.elements.emails.required = mode === "email";
  document.querySelector("#share-form-title").textContent = mode === "email" ? "Private email access" : "One link. One permanent PIN.";
  document.querySelector("#share-form-copy").textContent = mode === "email"
    ? "Create private access for up to five email addresses."
    : "Anyone with both can view the entire project. The PIN can't be changed later.";
  cloudShareForm.querySelector("button[type=submit]").textContent = mode === "email" ? "Create invitations" : "Generate PIN link";
  cloudShareForm.hidden = false;
  if (mode === "email") cloudShareForm.elements.emails.focus();
}
document.querySelector("#share-email-choice").addEventListener("click", () => chooseShareMode("email"));
document.querySelector("#share-link-choice").addEventListener("click", () => chooseShareMode("link"));
document.querySelector("#share-back").addEventListener("click", () => showShareTab(false));
cloudShareForm.elements.guestSearchEnabled.addEventListener("change", (event) => {
  document.querySelector("#share-guest-length").hidden = !event.currentTarget.checked;
});
cloudShareForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!activeProject) return;
  const submit = cloudShareForm.querySelector("button[type=submit]");
  submit.disabled = true;
  cloudShareMessage.textContent = "Creating access...";
  try {
    const options = cloudShareMode === "email"
      ? { mode: "email", emails: cloudShareForm.elements.emails.value.split(/[\s,;]+/).filter(Boolean) }
      : {
          pinLength: Number(cloudShareForm.elements.pinLength.value),
          guestSearchEnabled: cloudShareForm.elements.guestSearchEnabled.checked,
          guestPinLength: Number(cloudShareForm.elements.guestPinLength.value),
        };
    const result = await api.createProjectShare(activeProject.id, options);
    cloudShareText = result.shares ? result.shares.map((share) => share.recipientEmail + ": " + share.url).join("\n") : result.share.url + "\nPIN: " + result.share.pin + (result.share.guestPin ? "\nGuest selfie PIN: " + result.share.guestPin : "");
    const isEmail = Boolean(result.shares);
    document.querySelector("#share-result-title").textContent = isEmail ? "Private access created" : "PIN-protected link created";
    document.querySelector("#share-result-subtitle").textContent = isEmail
      ? "Copy the links to send to the recipients." : "The generated PIN stays fixed for this invitation.";
    document.querySelector("#share-result-pin-block").hidden = isEmail;
    document.querySelector("#share-result-link-label").hidden = isEmail;
    document.querySelector("#share-result-email-label").hidden = !isEmail;
    document.querySelector("#share-result-guest-block").hidden = isEmail || !result.share.guestPin;
    document.querySelector("#share-result-pin").textContent = isEmail ? "" : result.share.pin;
    document.querySelector("#share-result-guest-pin").textContent = isEmail ? "" : result.share.guestPin || "";
    document.querySelector("#cloud-share-url").value = isEmail ? "" : result.share.url;
    document.querySelector("#cloud-share-emails").value = isEmail ? cloudShareText : "";
    document.querySelector("#cloud-share-copy").textContent = isEmail ? "Copy details" : "Copy link and PIN";
    cloudShareForm.hidden = true;
    setShareHeader(cloudShareMode, true);
    document.querySelector("#cloud-share-result").hidden = false;
    cloudShareMessage.textContent = "";
  } catch (error) {
    cloudShareMessage.textContent = String(error.message).includes("No handler registered")
      ? "The desktop process needs restarting. Quit Studio Haven from its tray menu, then reopen it and try again."
      : error.message || "Could not create access.";
  }
  finally { submit.disabled = false; }
});
document.querySelector("#cloud-share-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(cloudShareText); cloudShareMessage.textContent = "Share details copied."; }
  catch { cloudShareMessage.textContent = "Select the share details to copy them."; }
});
document.querySelector("#cloud-share-done").addEventListener("click", () => cloudShareDialog.close());
document.querySelector("#share-download-start").addEventListener("click", async (event) => {
  if (!activeProject) return;
  const button = event.currentTarget;
  button.disabled = true;
  cloudShareMessage.textContent = "Preparing download...";
  try {
    const result = await api.downloadProject(activeProject.id);
    cloudShareMessage.textContent = result.cancelled ? "" : "Project downloaded.";
  } catch (error) { cloudShareMessage.textContent = error.message || "Download failed."; }
  finally { button.disabled = false; }
});

const uploadDialog = document.querySelector("#cloud-upload-dialog");
const uploadMessage = document.querySelector("#cloud-upload-message");
const dropzone = document.querySelector("#cloud-dropzone");
let uploadBusy = false;
async function uploadCloudFiles(files = null) {
  if (!activeProject || uploadBusy) return;
  uploadBusy = true;
  const projectId = activeProject.id;
  const albumId = activeAlbumId;
  const browse = document.querySelector("#cloud-browse-files");
  const folder = document.querySelector("#cloud-upload-folder");
  const close = uploadDialog.querySelector(".flow-close");
  browse.disabled = folder.disabled = close.disabled = true;
  uploadMessage.textContent = "Uploading files...";
  const unsubscribe = api.onUploadProgress(({ completed, total, filename, stage }) => {
    uploadMessage.textContent = completed + " of " + total + " finished · " + (stage || "Processing") + " - " + filename;
  });
  try {
    const result = files ? await api.dropFiles(projectId, albumId, files) : await api.uploadFiles(projectId, albumId);
    if (result.cancelled) { uploadMessage.textContent = ""; return; }
    const failed = result.results.filter((item) => !item.ok);
    const succeeded = result.results.length - failed.length;
    uploadMessage.textContent = succeeded + " uploaded, " + failed.length + " failed." + (failed.length ? " " + failed.map((item) => item.filename + ": " + item.error).join(" | ") : "");
    if (succeeded && activeProject?.id === projectId) await loadProjectDetail();
    if (!failed.length && succeeded) { uploadDialog.close(); showNotice(succeeded + " files uploaded."); }
  } catch (error) { uploadMessage.textContent = error.message || "Upload failed."; }
  finally { unsubscribe(); uploadBusy = false; browse.disabled = folder.disabled = close.disabled = false; }
}
document.querySelector("#cloud-browse-files").addEventListener("click", () => void uploadCloudFiles());
document.querySelector("#cloud-upload-folder").addEventListener("click", () => {
  uploadDialog.close();
  void addProjectFolder();
});
for (const name of ["dragenter", "dragover", "dragleave", "drop"]) {
  dropzone.addEventListener(name, (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (name === "dragover") event.dataTransfer.dropEffect = "copy";
    dropzone.classList.toggle("is-active", name === "dragenter" || name === "dragover");
    if (name === "drop" && event.dataTransfer.files.length) void uploadCloudFiles(Array.from(event.dataTransfer.files));
  });
}
uploadDialog.addEventListener("cancel", (event) => { if (uploadBusy) event.preventDefault(); });
document.addEventListener("dragover", (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
document.addEventListener("drop", (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
document.querySelector("#workflow-open-projects").addEventListener("click", openWorkflowLibrary);
const batchDialog = document.querySelector("#workflow-batch-dialog");
const deferredWorkflowBatches = new Set();
let promptedWorkflowBatch = null;
function workflowBatchKey(run) { return run.projectId + ":" + (run.lastActivityAt || 0); }
function maybePromptNewWorkflowBatch() {
  if (batchDialog.open && promptedWorkflowBatch && !workflowRuns.some((run) => run.projectId === promptedWorkflowBatch.projectId && run.state === "confirm_new_batch" && workflowBatchKey(run) === workflowBatchKey(promptedWorkflowBatch))) {
    promptedWorkflowBatch = null;
    batchDialog.close();
  }
  const activeKeys = new Set(workflowRuns.filter((run) => run.state === "confirm_new_batch").map(workflowBatchKey));
  for (const key of deferredWorkflowBatches) if (!activeKeys.has(key)) deferredWorkflowBatches.delete(key);
  if (batchDialog.open || document.querySelector("dialog[open]")) return;
  const run = workflowRuns.find((item) => item.state === "confirm_new_batch" && !deferredWorkflowBatches.has(workflowBatchKey(item)));
  if (!run) return;
  promptedWorkflowBatch = run;
  const name = projects.find((project) => project.id === run.projectId)?.name || "Project";
  document.querySelector("#workflow-batch-copy").textContent = name + " · " + (run.newPhotoCount || 0) + " new or changed photos found.";
  document.querySelector("#workflow-batch-error").textContent = "";
  batchDialog.showModal();
}
function deferWorkflowBatch() {
  if (promptedWorkflowBatch) deferredWorkflowBatches.add(workflowBatchKey(promptedWorkflowBatch));
  promptedWorkflowBatch = null;
  batchDialog.close();
  queueMicrotask(maybePromptNewWorkflowBatch);
}
document.querySelector("#workflow-batch-later").addEventListener("click", deferWorkflowBatch);
batchDialog.addEventListener("cancel", (event) => { event.preventDefault(); deferWorkflowBatch(); });
async function decideWorkflowBatch(action) {
  if (!promptedWorkflowBatch) return;
  const buttons = batchDialog.querySelectorAll("button");
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const updated = await api.approveWorkflowStage(promptedWorkflowBatch.projectId, action);
    workflowRuns = [...workflowRuns.filter((item) => item.projectId !== updated.projectId), updated];
    promptedWorkflowBatch = null;
    batchDialog.close();
    renderWorkflowRuntime();
    renderWorkspaceMode();
    queueMicrotask(maybePromptNewWorkflowBatch);
  } catch (error) {
    document.querySelector("#workflow-batch-error").textContent = error.message || "Could not update this workflow.";
    if (!workflowRuns.some((run) => run.projectId === promptedWorkflowBatch?.projectId && run.state === "confirm_new_batch")) deferWorkflowBatch();
  } finally { buttons.forEach((button) => { button.disabled = false; }); }
}
document.querySelector("#workflow-batch-process").addEventListener("click", () => void decideWorkflowBatch("process-new-batch"));
document.querySelector("#workflow-batch-skip").addEventListener("click", () => void decideWorkflowBatch("skip-new-batch"));
document.addEventListener("close", () => queueMicrotask(maybePromptNewWorkflowBatch), true);
async function runWorkflowAction(action) {
  if (action === "folder") { await addProjectFolder(); return; }
  if (action === "open-review") {
    const run = workflowRuns.find((item) => item.projectId === activeProject?.id);
    const previous = run?.workflow?.stages?.slice(0, run.stageIndex).filter((step) => step.enabled).at(-1);
    activeViewMode = "studio";
    activeStudioTab = previous?.type === "cull" ? "cull" : "edit";
    renderWorkspaceMode();
    return;
  }
  try {
    const updated = await api.approveWorkflowStage(activeProject.id, ["resume-color", "skip-color", "process-new-batch", "skip-new-batch"].includes(action) ? action : "continue");
    workflowRuns = [...workflowRuns.filter((item) => item.projectId !== updated.projectId), updated];
    renderWorkflowRuntime(); renderWorkspaceMode();
  } catch (error) { showError(error.message || "Could not advance this workflow."); }
}
document.querySelector("#workflow-runtime-action").addEventListener("click", (event) => void runWorkflowAction(event.currentTarget.dataset.action));
document.querySelector("#workflow-runtime-secondary").addEventListener("click", (event) => void runWorkflowAction(event.currentTarget.dataset.action));
const completionTray = document.querySelector("#completion-tray");
const completionTrayToggle = document.querySelector("#completion-tray-toggle");
function setCompletionTrayOpen(open) {
  document.querySelector("#completion-tray-panel").hidden = !open;
  completionTrayToggle.setAttribute("aria-expanded", String(open));
  completionTray.classList.toggle("is-open", open);
}
completionTrayToggle.addEventListener("click", () => setCompletionTrayOpen(completionTrayToggle.getAttribute("aria-expanded") !== "true"));
document.querySelector("#completion-tray-collapse").addEventListener("click", () => setCompletionTrayOpen(false));
document.querySelector("#home-link").addEventListener("click", (event) => {
  event.preventDefault();
  activeViewMode = "studio";
  activeProject = null; detail = null; activeAlbumId = null; albumTrail = [];
  renderProjects();
  showError("");
});
document.querySelectorAll("[data-view-mode]").forEach((button) => button.addEventListener("click", () => {
  activeViewMode = button.dataset.viewMode;
  renderWorkspaceMode();
}));
document.querySelectorAll(".studio-tool-tab").forEach((button) => button.addEventListener("click", () => {
  activeStudioTab = button.dataset.studioTab;
  renderWorkspaceMode();
}));
document.querySelector("#project-title-back").addEventListener("click", () => {
  activeProject = null; detail = null; activeAlbumId = null; activeCollection = null; albumTrail = [];
  renderProjects(); showError("");
});

projectList.addEventListener("click", (event) => {
  const card = event.target.closest("[data-project-id]");
  if (card) void openProject(card.dataset.projectId);
});
document.querySelector("#album-list").addEventListener("click", (event) => {
  const collectionCard = event.target.closest("[data-collection]");
  if (collectionCard) { activeCollection = activeCollection === collectionCard.dataset.collection ? null : collectionCard.dataset.collection; detail = null; void loadProjectDetail(); return; }
  const card = event.target.closest("[data-album-id]");
  if (!card || !detail) return;
  const album = detail.albums.find((item) => item.id === card.dataset.albumId);
  if (!album) return;
  activeCollection = null;
  albumTrail.push({ id: album.id, name: album.name });
  activeAlbumId = album.id;
  void loadProjectDetail();
});
document.querySelector("#album-breadcrumbs").addEventListener("click", (event) => {
  const crumb = event.target.closest("[data-breadcrumb-index]");
  if (!crumb) return;
  const index = Number(crumb.dataset.breadcrumbIndex);
  activeCollection = null;
  albumTrail = albumTrail.slice(0, index);
  activeAlbumId = albumTrail.at(-1)?.id ?? null;
  void loadProjectDetail();
});

function openDialog(id) { document.getElementById(id).showModal(); }
function populateProjectWorkflowOptions() {
  const select = document.querySelector("#project-workflow");
  select.innerHTML = '<option value="">None</option>' + readWorkflowLibrary().templates.map((workflow) =>
    '<option value="' + escapeHtml(workflow.id) + '">' + escapeHtml(workflow.name) + '</option>'
  ).join("");
  select.value = "";
}

document.querySelector("#create-project-open").addEventListener("click", () => { populateProjectWorkflowOptions(); openDialog("project-dialog"); });
document.querySelector("#empty-create-project").addEventListener("click", () => { populateProjectWorkflowOptions(); openDialog("project-dialog"); });
document.querySelector("#workflow-name").addEventListener("input", (event) => {
  if (!currentWorkflow) return;
  currentWorkflow.name = event.currentTarget.value;
  workflowEditorDirty = true;
  workflowStatusElement.textContent = "Unsaved changes.";
});
document.querySelector("#workflow-add-step").addEventListener("click", () => {
  if (!currentWorkflow) return;
  const type = document.querySelector("#workflow-add-type").value;
  const item = workflowCatalog[type] || workflowCatalog.custom;
  const stage = { id: crypto.randomUUID(), type, title: item.title, description: item.description, enabled: true, ...(type === "delay" ? { delayMinutes: 5 } : {}) };
  const uploadIndex = currentWorkflow.stages.findIndex((step) => step.type === "upload");
  currentWorkflow.stages.splice(uploadIndex >= 0 ? uploadIndex : currentWorkflow.stages.length, 0, stage);
  workflowEditorDirty = true;
  workflowStatusElement.textContent = "Unsaved changes.";
  renderWorkflowSteps();
});
workflowStepsElement.addEventListener("input", (event) => {
  const field = event.target.closest("[data-workflow-field]");
  const item = event.target.closest("[data-workflow-index]");
  if (!field || !item || !currentWorkflow) return;
  const stage = currentWorkflow.stages[Number(item.dataset.workflowIndex)];
  if (!stage) return;
  stage[field.dataset.workflowField] = field.dataset.workflowField === "delayMinutes" ? Math.max(1, Math.min(1440, Number(field.value) || 5)) : field.value;
  if (field.dataset.workflowField === "delayMinutes") field.value = String(stage.delayMinutes);
  workflowEditorDirty = true;
  workflowStatusElement.textContent = "Unsaved changes.";
});
workflowStepsElement.addEventListener("change", (event) => {
  const checkbox = event.target.closest("[data-workflow-enabled]");
  const item = event.target.closest("[data-workflow-index]");
  if (!checkbox || !item || !currentWorkflow) return;
  const stage = currentWorkflow.stages[Number(item.dataset.workflowIndex)];
  if (stage) stage.enabled = checkbox.checked;
  workflowEditorDirty = true;
  workflowStatusElement.textContent = "Unsaved changes.";
  renderWorkflowSteps();
});
workflowStepsElement.addEventListener("click", (event) => {
  const button = event.target.closest("[data-workflow-action]");
  const item = event.target.closest("[data-workflow-index]");
  if (!button || !item || !currentWorkflow || button.disabled) return;
  const index = Number(item.dataset.workflowIndex);
  const direction = button.dataset.workflowAction;
  if (direction === "remove") currentWorkflow.stages.splice(index, 1);
  else {
    const target = index + (direction === "up" ? -1 : 1);
    if (target < 1 || target >= currentWorkflow.stages.length) return;
    [currentWorkflow.stages[index], currentWorkflow.stages[target]] = [currentWorkflow.stages[target], currentWorkflow.stages[index]];
  }
  workflowEditorDirty = true;
  workflowStatusElement.textContent = "Unsaved changes.";
  renderWorkflowSteps();
});
document.querySelector("#workflow-save").addEventListener("click", async () => {
  if (!currentWorkflow || workflowSaving) return;
  currentWorkflow.name = currentWorkflow.name.trim();
  if (!currentWorkflow.name) { workflowStatusElement.textContent = "Enter a workflow name."; return; }
  const enabledDelivery = currentWorkflow.stages.map((stage, index) => ({ ...stage, index })).filter((stage) => stage.enabled && ["compress", "index", "upload"].includes(stage.type));
  if (enabledDelivery.length && enabledDelivery.length !== 3) { workflowStatusElement.textContent = "Cloud delivery needs Compress, Index, and Cloud upload enabled together."; return; }
  if (enabledDelivery.length === 3) {
    const order = enabledDelivery.map((stage) => stage.type);
    const first = Math.min(...enabledDelivery.map((stage) => stage.index));
    const last = Math.max(...enabledDelivery.map((stage) => stage.index));
    const interrupted = currentWorkflow.stages.slice(first, last + 1).some((stage) => stage.enabled && !["compress", "index", "upload"].includes(stage.type));
    if (!(order[0] === "compress" && order[1] === "index" && order[2] === "upload") || interrupted) {
      workflowStatusElement.textContent = "Keep Compress, Index, and Cloud upload together in that order. Other workflow steps can be reordered around them.";
      return;
    }
  }
  workflowSaving = true;
  const saveButton = document.querySelector("#workflow-save");
  saveButton.disabled = true;
  try {
    if (workflowEditorMode === "project") {
      const run = await api.saveWorkflow(currentWorkflowProjectId, currentWorkflow);
      workflowRuns = [...workflowRuns.filter((item) => item.projectId !== run.projectId), run];
      const saved = readWorkflowMap();
      saved[run.projectId] = cloneWorkflow(currentWorkflow);
      localStorage.setItem(workflowStorageKey, JSON.stringify(saved));
      const library = readWorkflowLibrary();
      if (!library.importedProjects.includes(run.projectId)) library.importedProjects.push(run.projectId);
      writeWorkflowLibrary(library);
      renderWorkflowRuntime();
      workflowEditorDirty = false;
      workflowDialog.close();
      showNotice("Project workflow saved.");
    } else {
      const library = readWorkflowLibrary();
      const id = currentWorkflowTemplateId || crypto.randomUUID();
      const entry = { ...cloneWorkflow(currentWorkflow), id };
      const index = library.templates.findIndex((item) => item.id === id);
      if (index < 0) library.templates.push(entry);
      else library.templates[index] = entry;
      writeWorkflowLibrary(library);
      workflowEditorDirty = false;
      workflowDialog.close();
      openWorkflowLibrary();
    }
  } catch (error) {
    workflowStatusElement.textContent = error.message || "Could not save this workflow.";
  } finally {
    workflowSaving = false;
    saveButton.disabled = false;
  }
});

document.querySelector("#create-album-open").addEventListener("click", () => {
  document.querySelector("#album-dialog-title").textContent = activeAlbumId ? "Create a sub-album" : "Create an album";
  document.querySelector("#album-dialog-kicker").textContent = activeAlbumId ? "NEW SUB-ALBUM" : "NEW ALBUM";
  document.querySelector("#album-dialog-copy").textContent = activeAlbumId ? `Inside ${albumTrail.map((album) => album.name).join(" / ")}.` : `In ${activeProject?.name || "this project"}.`;
  openDialog("album-dialog");
});
document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => document.getElementById(button.dataset.closeDialog).close()));

document.querySelector("#project-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const workflowTemplateId = String(form.get("workflowTemplate") || "");
  const template = workflowTemplateId ? readWorkflowLibrary().templates.find((item) => item.id === workflowTemplateId) : null;
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true; button.textContent = "Creating…";
  try {
    const project = await api.createProject({ name: form.get("name"), description: form.get("description") });
    if (template && Array.isArray(template.stages)) {
      const workflow = { name: template.name, stages: template.stages.map((stage) => ({ ...stage, id: crypto.randomUUID() })) };
      const workflowRun = await api.saveWorkflow(project.id, workflow);
      const saved = readWorkflowMap(); saved[project.id] = workflow; localStorage.setItem(workflowStorageKey, JSON.stringify(saved));
      const library = readWorkflowLibrary();
      if (!library.importedProjects.includes(project.id)) library.importedProjects.push(project.id);
      writeWorkflowLibrary(library);
      workflowRuns = [...workflowRuns.filter((item) => item.projectId !== project.id), workflowRun];
    }
    formElement.reset(); document.querySelector("#project-dialog").close();
    await refreshProjects(); await openProject(project.id);
    if (template) {
      showNotice("Project created with " + (template.name || "the selected workflow") + ". Add a local watch folder to begin.");
      await addProjectFolder();
    } else {
      showNotice("Project created without a workflow. You can add a folder or choose a workflow later.");
    }
  } catch (error) { showError(error.message || "Could not create this project."); }
  finally { button.disabled = false; button.textContent = "Create project"; }
});
document.querySelector("#album-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const button = formElement.querySelector("button[type=submit]");
  button.disabled = true; button.textContent = "Creating…";
  try {
    detail = await api.createAlbum(activeProject.id, activeAlbumId, String(form.get("name") || "").trim());
    formElement.reset(); document.querySelector("#album-dialog").close();
    renderProjectDetail(); showNotice(activeAlbumId ? "Sub-album created." : "Album created.");
  } catch (error) { showError(error.message || "Could not create this album."); }
  finally { button.disabled = false; button.textContent = "Create album"; }
});

async function addProjectFolder() {
  if (activeProject) await beginFolderReview("upload");
}

document.querySelector("#project-add-watch-folder").addEventListener("click", () => void addProjectFolder());

async function beginFolderReview(mode) {
  if (mode === "edit" && !activeProject) {
    showError("Open a project before adding an Edit folder.");
    return;
  }
  showError("");
  const purposes = { upload: "upload", cull: "cull", edit: "edit", compress: "compress" };
  try {
    const analysis = await api.inspectWatchFolder(purposes[mode]);
    if (analysis.cancelled) return;
    if (mode === "upload" && workflowRuns.some((run) => run.projectId === activeProject?.id)) {
      const groups = analysis.groups.map((group) => ({ id: group.id, include: true, albumPath: group.albumPath }));
      snapshot = await api.addWatchFolder({ analysisToken: analysis.token, groups, projectId: activeProject.id, albumId: null, policy: "desktop_compressed_upload", workflow: true });
      renderSnapshot(snapshot);
      detail = await api.getProjectDetail(activeProject.id, activeAlbumId);
      renderProjectDetail();
      showNotice(`Smart folder organization created ${groups.length} album route${groups.length === 1 ? "" : "s"}. Haven will check the folder for new photos.`);
      return;
    }
    pendingFolderImport = { ...analysis, mode };
    const copy = {
      upload: ["CLOUD ALBUMS", "Review the album layout", "Edit cloud album paths. Storage folders such as DCIM are transparent; PRIVATE folders are excluded.", "Create albums & add folder"],
      cull: ["CULL SOURCE", "Review the folder groups", "Cull will analyze the supported photos across these groups. PRIVATE folders are excluded from the source.", "Add organized Cull folder"],
      edit: ["EDIT SOURCE", "Review the folder groups", "Edit will use these source groups for the photo library. PRIVATE folders are excluded from the source.", "Add organized Edit folder"],
      compress: ["COMPRESS SOURCE", "Review the output groups", "Compressed copies will be organized by these names. DCIM is transparent; PRIVATE folders are skipped.", "Choose output & compress"],
    }[mode];
    document.querySelector("#folder-review-kicker").textContent = copy[0];
    document.querySelector("#folder-review-title").textContent = copy[1];
    document.querySelector("#folder-review-help").textContent = copy[2];
    const submit = document.querySelector("#folder-review-submit");
    submit.textContent = copy[3];
    document.querySelector("#folder-review-summary").textContent = `${analysis.folderName} · ${analysis.mediaCount} supported media files${analysis.excludedPaths.length ? ` · ${analysis.excludedPaths.length} PRIVATE folder${analysis.excludedPaths.length === 1 ? "" : "s"} excluded` : ""}`;
    const groups = document.querySelector("#folder-review-groups");
    document.querySelector("#folder-review-empty").hidden = analysis.groups.length > 0;
    groups.innerHTML = analysis.groups.map((group) => {
      const canSelect = mode === "upload" || mode === "compress";
      const label = mode === "upload" ? "Cloud album path" : mode === "compress" ? "Output group path" : "Group label";
      return '<div class="folder-review-group ' + (canSelect ? "" : "is-local-review") + '" data-group-id="' + escapeHtml(group.id) + '">' +
        (canSelect ? '<input type="checkbox" checked aria-label="Include ' + escapeHtml(group.albumPath) + ' group" />' : '<span class="folder-review-mark" aria-hidden="true">✳</span>') +
        '<span><strong>' + escapeHtml(group.albumPath) + '</strong><small>' + escapeHtml(group.sourcePrefixes.join(" · ") || "Files in selected folder") + '</small></span>' +
        '<b class="folder-review-count">' + group.mediaCount + ' files</b>' +
        '<label>' + label + '<input type="text" maxlength="510" value="' + escapeHtml(group.albumPath) + '" aria-label="' + label + ' for ' + escapeHtml(group.albumPath) + '" /></label>' +
        '</div>';
    }).join("");
    groups.querySelectorAll(".folder-review-group input[type=checkbox]").forEach((checkbox) => checkbox.addEventListener("change", () => {
      checkbox.closest(".folder-review-group").classList.toggle("is-disabled", !checkbox.checked);
    }));
    openDialog("folder-review-dialog");
  } catch (error) { showError(error.message || "Could not analyze this folder."); }
}

document.querySelector("#folder-review-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pendingFolderImport) return;
  const form = event.currentTarget;
  const button = form.querySelector("button[type=submit]");
  const groups = [...document.querySelectorAll(".folder-review-group")].map((row) => ({
    id: row.dataset.groupId,
    include: row.querySelector('input[type="checkbox"]')?.checked ?? true,
    albumPath: row.querySelector('input[type="text"]').value.trim(),
  }));
  const pending = pendingFolderImport;
  button.disabled = true;
  try {
    if (pending.mode === "upload") {
      if (!activeProject) throw new Error("Choose a project before adding an upload folder.");
      button.textContent = "Creating albums…";
      const hasWorkflow = workflowRuns.some((run) => run.projectId === activeProject.id);
      snapshot = await api.addWatchFolder({ analysisToken: pending.token, groups, projectId: activeProject.id, albumId: activeAlbumId, policy: "desktop_compressed_upload", workflow: hasWorkflow });
      renderSnapshot(snapshot);
      detail = await api.getProjectDetail(activeProject.id, activeAlbumId);
      renderProjectDetail();
      showNotice("Folder organized. Albums were created from your approved layout; local compression and indexing will run before each photo uploads to its album.");
    } else if (pending.mode === "cull") {
      if (!activeProject) throw new Error("Choose a project before adding a Cull source.");
      button.textContent = "Adding source…";
      await api.addCullSource(activeProject.id, activeAlbumId, { analysisToken: pending.token, groups });
      await refreshCullPanel();
      showNotice("Organized folder added to Cull. Its detected groups are shown with the source; PRIVATE folders are skipped.");
    } else if (pending.mode === "edit") {
      button.textContent = "Adding source…";
      if (!activeProject) throw new Error("Choose a project before adding an Edit folder.");
      await api.addColorSource({ analysisToken: pending.token, groups, projectId: activeProject.id });
      await refreshColorPanel();
      showNotice("Organized folder added to Edit. Its detected groups are shown with the source; PRIVATE folders are skipped.");
    } else if (pending.mode === "compress") {
      button.textContent = "Preparing compression…";
      const result = await api.compressFolder({ analysisToken: pending.token, groups, quality: Number(document.querySelector("#folder-compression-quality").value), maxEdge: Number(document.querySelector("#folder-compression-edge").value) });
      if (result.cancelled) return;
      folderCompressionRunId = result.runId;
      document.querySelector("#compress-folder").disabled = true;
      document.querySelector("#cancel-folder-compression").hidden = false;
      folderCompressionStatusElement.textContent = `Compressing 0 of ${result.total} photos…`;
    }
    pendingFolderImport = null;
    form.reset();
    document.querySelector("#folder-review-dialog").close();
  } catch (error) {
    if (pending.mode === "compress") document.querySelector("#compress-folder").disabled = false;
    showError(error.message || "Could not organize this folder.");
  }
  finally { button.disabled = false; button.textContent = { upload: "Create albums & add folder", cull: "Add organized Cull folder", edit: "Add organized Edit folder", compress: "Choose output & compress" }[pending.mode]; }
});
document.querySelector("#add-cull-source").addEventListener("click", async () => {
  if (!activeProject) return;
  await beginFolderReview("cull");
});
document.querySelector("#add-color-source").addEventListener("click", async () => {
  await beginFolderReview("edit");
});
document.querySelector("#group-color-lighting").addEventListener("click", () => void startColorGrouping());
document.querySelector("#cancel-color-grouping").addEventListener("click", async () => {
  if (!colorGroupingRunId) return;
  try {
    await api.cancelColorLightingGroups(colorGroupingRunId);
    colorStatusElement.textContent = "Cancelling lighting analysis…";
  } catch (error) { colorStatusElement.textContent = error.message || "Could not cancel lighting analysis."; }
});
colorSourcesElement.addEventListener("click", async (event) => {
  const button = event.target.closest(".remove-color-source");
  if (!button) return;
  try {
    await api.removeColorSource(activeProject.id, button.dataset.folderId);
    await refreshColorPanel();
  } catch (error) { showError(error.message || "Could not unlink this Color folder."); }
});
colorFilterBarElement.addEventListener("click", (event) => {
  const button = event.target.closest("[data-color-filter]");
  if (!button) return;
  activeColorFilter = button.dataset.colorFilter;
  renderColorItems();
});
colorItemsElement.addEventListener("click", (event) => {
  const button = event.target.closest("[data-color-edit]");
  if (button) void openColorEditor(button.dataset.colorEdit, button.dataset.sourceVersion);
});
document.querySelector("#render-color-preview").addEventListener("click", () => void renderActiveColorPreview({ commit: true, cacheResult: true }));
document.querySelector("#color-photo-previous").addEventListener("click", () => {
  const item = activeColorQueue[activeColorIndex - 1];
  if (item) void openColorEditor(item.assetId, item.sourceVersionId, activeColorQueue);
});
document.querySelector("#color-photo-next").addEventListener("click", () => {
  if (activeColorQueue[activeColorIndex + 1]) {
    const item = activeColorQueue[activeColorIndex + 1];
    void openColorEditor(item.assetId, item.sourceVersionId, activeColorQueue);
    return;
  }
  if (activeColorQueue !== currentColorItems || !colorHasMore) return;
  void (async () => {
    try {
      const next = await api.listColorItems(activeProject?.id, currentColorItems.length);
      currentColorItems = [...currentColorItems, ...(next || [])];
      activeColorQueue = currentColorItems;
      colorHasMore = (next || []).length === 100;
      renderColorItems();
      const item = activeColorQueue[activeColorIndex + 1];
      if (item) void openColorEditor(item.assetId, item.sourceVersionId, activeColorQueue);
    } catch (error) { document.querySelector("#color-editor-status").textContent = error.message || "Could not load the next photos."; }
  })();
});
document.querySelectorAll(".color-zoom-trigger").forEach((button) => button.addEventListener("click", () => showColorZoom()));
document.querySelector("#color-zoom-close").addEventListener("click", () => document.querySelector("#color-image-zoom").close());
document.querySelector("#color-image-zoom").addEventListener("click", (event) => { if (event.target === event.currentTarget) event.currentTarget.close(); });
document.querySelector("#color-zoom-in").addEventListener("click", () => setColorZoom(colorZoom + 0.25));
document.querySelector("#color-zoom-out").addEventListener("click", () => setColorZoom(colorZoom - 0.25));
document.querySelector("#color-zoom-reset").addEventListener("click", () => setColorZoom(1));
document.querySelector("#color-zoom-stage").addEventListener("wheel", (event) => { event.preventDefault(); setColorZoom(colorZoom + (event.deltaY < 0 ? 0.15 : -0.15)); }, { passive: false });
document.querySelector("#color-zoom-stage").addEventListener("pointerdown", (event) => {
  if (!event.target.closest(".color-zoom-image-window") || colorZoom <= 1) return;
  colorZoomDrag = { x: event.clientX, y: event.clientY, panX: colorZoomPan.x, panY: colorZoomPan.y };
  event.currentTarget.setPointerCapture(event.pointerId);
});
document.querySelector("#color-zoom-stage").addEventListener("pointermove", (event) => {
  if (!colorZoomDrag) return;
  colorZoomPan = { x: colorZoomDrag.panX + event.clientX - colorZoomDrag.x, y: colorZoomDrag.panY + event.clientY - colorZoomDrag.y };
  const transform = `translate(${colorZoomPan.x}px, ${colorZoomPan.y}px) scale(${colorZoom})`;
  document.querySelectorAll(".color-zoom-image-window img").forEach((image) => { image.style.transform = transform; });
});
document.querySelector("#color-zoom-stage").addEventListener("pointerup", () => { colorZoomDrag = null; });
document.querySelector("#color-zoom-stage").addEventListener("pointercancel", () => { colorZoomDrag = null; });
document.querySelector("#color-editor").addEventListener("close", () => {
  clearTimeout(colorPreviewTimer);
  colorPreviewRequest++;
  const item = activeColorItem;
  activeColorItem = null;
  activeColorQueue = [];
  activeColorIndex = -1;
  colorRecipeDirty = false;
  if (document.querySelector("#color-image-zoom").open) document.querySelector("#color-image-zoom").close();
  if (item) void api.closeColorPreview(item.assetId, item.sourceVersionId).catch(() => {});
});
document.querySelector("#reset-color-settings").addEventListener("click", () => {
  writeColorRecipe({ mode: "manual" });
  document.querySelector("#color-saved-preset").value = "";
  scheduleColorPreview(true);
});
document.querySelector("#apply-color-group").addEventListener("click", async () => {
  if (!activeColorGroup) return;
  const button = document.querySelector("#apply-color-group");
  button.disabled = true;
  try {
    const latest = await api.getColorLightingGroups(activeProject?.id);
    const currentGroup = latest?.state === "completed"
      ? (latest.groups || []).find((group) => group.members.some((member) => member.assetId === activeColorItem?.assetId && member.sourceVersionId === activeColorItem?.sourceVersionId))
      : null;
    if (!currentGroup) throw new Error("This photo’s lighting group changed. Refresh the lighting groups and try again.");
    activeColorGroup = currentGroup;
    const result = await api.applyColorLightingGroup(activeProject?.id, currentGroup.groupId, readColorRecipe());
    document.querySelector("#color-editor-status").textContent = `Saved this recipe for ${result.applied} photos in the lighting group.`;
    colorThumbnailCache.clear();
    await refreshColorPanel();
  } catch (error) {
    document.querySelector("#color-editor-status").textContent = error.message || "Could not apply the recipe to this lighting group.";
    void refreshColorPanel();
  } finally { button.disabled = false; }
});
document.querySelector("#color-saved-preset").addEventListener("change", () => {
  const preset = currentColorPresets.find((item) => item.presetId === document.querySelector("#color-saved-preset").value);
  if (!preset) return;
  writeColorRecipe(preset.recipe);
  document.querySelector("#color-saved-preset").value = preset.presetId;
  document.querySelector("#color-editor-status").textContent = `Loaded “${preset.name}”. Updating preview…`;
  scheduleColorPreview(true);
});
document.querySelector("#save-color-preset").addEventListener("click", async () => {
  try {
    const name = document.querySelector("#color-preset-name").value.trim();
    const preset = await api.saveColorPreset(name, readColorRecipe());
    await refreshColorPresets();
    document.querySelector("#color-saved-preset").value = preset.presetId;
    document.querySelector("#color-preset-name").value = "";
    document.querySelector("#color-editor-status").textContent = `Saved preset “${preset.name}”.`;
  } catch (error) { document.querySelector("#color-editor-status").textContent = error.message || "Could not save this preset."; }
});
document.querySelector("#load-more-color").addEventListener("click", async () => {
  try {
      const next = await api.listColorItems(activeProject?.id, currentColorItems.length);
    currentColorItems = [...currentColorItems, ...(next || [])];
    colorHasMore = (next || []).length === 100;
    renderColorItems();
  } catch (error) { colorStatusElement.textContent = error.message || "Could not load more Color photos."; }
});
document.querySelectorAll(".color-controls input").forEach((input) => {
  input.addEventListener("input", () => {
    colorRecipeDirty = true;
    document.querySelector("#color-mode").value = "manual";
    document.querySelector("#color-saved-preset").value = "";
    updateColorControlLabels();
    scheduleColorPreview(false);
  });
  input.addEventListener("change", () => scheduleColorPreview(true));
});
document.querySelector("#color-mode").addEventListener("change", () => {
  document.querySelector("#color-saved-preset").value = "";
  scheduleColorPreview(true);
});
document.querySelector("#export-color-copies").addEventListener("click", async () => {
  const button = document.querySelector("#export-color-copies");
  button.disabled = true;
  try {
    const result = await api.exportColorCopies(activeProject?.id, readColorExportRecipe());
    if (result.cancelled) {
      await refreshColorPanel();
      return;
    }
    colorExportRunId = result.exportRunId;
    currentColorExport = { exportRunId: result.exportRunId, state: "running", progressDone: 0, progressTotal: result.total };
    renderCompletionTray();
    colorExportStatusElement.hidden = false;
    colorExportStatusElement.textContent = `Exporting 0 of ${result.total} corrected JPEGs…`;
    document.querySelector("#cancel-color-export").hidden = false;
  } catch (error) {
    colorExportStatusElement.hidden = false;
    colorExportStatusElement.textContent = error.message || "Could not export corrected copies.";
    button.disabled = currentColorItems.length === 0;
  } finally {
    if (!colorExportRunId) button.disabled = currentColorItems.length === 0;
  }
});
document.querySelector("#cancel-color-export").addEventListener("click", async () => {
  if (!colorExportRunId) return;
  try {
    await api.cancelColorExport(colorExportRunId);
    colorExportStatusElement.textContent = "Cancelling after the current photo…";
  } catch (error) { colorExportStatusElement.textContent = error.message || "Could not cancel this Color export."; }
});
for (const [inputId, outputId] of [["folder-compression-quality", "folder-compression-quality-value"], ["edited-compression-quality", "edited-compression-quality-value"]]) {
  document.querySelector(`#${inputId}`).addEventListener("input", (event) => {
    document.querySelector(`#${outputId}`).textContent = event.target.value;
  });
}
document.querySelector("#compress-folder").addEventListener("click", async () => {
  const button = document.querySelector("#compress-folder");
  button.disabled = true;
  await beginFolderReview("compress");
  button.disabled = false;
});
document.querySelector("#cancel-folder-compression").addEventListener("click", async () => {
  if (!folderCompressionRunId) return;
  try {
    await api.cancelFolderCompression(folderCompressionRunId);
    folderCompressionStatusElement.textContent = "Cancelling after the current photo…";
  } catch (error) { folderCompressionStatusElement.textContent = error.message || "Could not cancel compression."; }
});
document.querySelector("#compress-edited-copies").addEventListener("click", async () => {
  const button = document.querySelector("#compress-edited-copies");
  button.disabled = true;
  try {
    const result = await api.compressColorCopies(activeProject?.id, readColorExportRecipe(), {
      quality: Number(document.querySelector("#edited-compression-quality").value),
      maxEdge: Number(document.querySelector("#edited-compression-edge").value),
    });
    if (result.cancelled) return;
    editedCompressionRunId = result.exportRunId;
    document.querySelector("#cancel-edited-compression").hidden = false;
    editedCompressionStatusElement.hidden = false;
    editedCompressionStatusElement.textContent = `Compressing 0 of ${result.total} edited photos…`;
  } catch (error) {
    editedCompressionStatusElement.hidden = false;
    editedCompressionStatusElement.textContent = error.message || "Could not start edited photo compression.";
  } finally {
    button.disabled = Boolean(editedCompressionRunId);
  }
});
document.querySelector("#cancel-edited-compression").addEventListener("click", async () => {
  if (!editedCompressionRunId) return;
  try {
    await api.cancelColorExport(editedCompressionRunId);
    editedCompressionStatusElement.textContent = "Cancelling after the current photo…";
  } catch (error) { editedCompressionStatusElement.textContent = error.message || "Could not cancel compression."; }
});
document.querySelector("#run-cull").addEventListener("click", async () => {
  if (!activeProject) return;
  const thresholdInput = document.querySelector("#cull-group-threshold");
  const keepInput = document.querySelector("#cull-group-keep");
  const similarGroupThreshold = Number(thresholdInput.value);
  const keepPerSimilarGroup = Number(keepInput.value);
  if (!thresholdInput.checkValidity() || !keepInput.checkValidity() || keepPerSimilarGroup >= similarGroupThreshold) {
    document.querySelector(".cull-rule-settings").open = true;
    showError("Choose a group threshold from 2 to 100 and keep fewer shots than the threshold.");
    return;
  }
  try {
    showError("");
    const started = await api.startCull(activeProject.id, activeAlbumId, { strictness: "conservative", similarGroupThreshold, keepPerSimilarGroup });
    currentCullRun = { runId: started.runId, state: "running", progress: { done: 0, total: started.total }, recommendations: [] };
    renderCullRun();
    currentCullRun = await api.getCullRun(started.runId);
    renderCullRun();
  } catch (error) { showError(error.message || "Could not start this Cull run."); }
});
document.querySelector("#cancel-cull").addEventListener("click", async () => {
  if (!currentCullRun?.runId) return;
  try { await api.cancelCull(currentCullRun.runId); }
  catch (error) { showError(error.message || "Could not cancel this Cull run."); }
});
cullSourcesElement.addEventListener("click", async (event) => {
  const button = event.target.closest(".remove-cull-source");
  if (!button || !activeProject) return;
  try {
    await api.removeCullSource(activeProject.id, activeAlbumId, button.dataset.folderId);
    await refreshCullPanel();
    showNotice("Cull folder unlinked. Its files remain untouched and the folder stays watched locally.");
  } catch (error) { showError(error.message || "Could not unlink this Cull folder."); }
});
cullRecommendationsElement.addEventListener("click", async (event) => {
  const similarButton = event.target.closest("[data-cull-similar]");
  if (similarButton) {
    await openCullDirectory(`group:${similarButton.dataset.cullSimilar}`, activeCullDirectory);
    return;
  }
  const groupButton = event.target.closest("[data-group-override][data-group-id]");
  if (groupButton && currentCullRun?.runId) {
    cullRefreshRequest++;
    try {
      const offset = currentCullRun.recommendationPage?.offset || 0;
      const result = await api.setCullGroupOverride(currentCullRun.runId, groupButton.dataset.groupId, groupButton.dataset.groupOverride === "ignore", offset, activeCullDirectory || "all");
      if (result.ignored) {
        cullFolderCoverIds.clear();
        currentCullRun = result.run;
        renderCullRun();
      } else {
        currentCullRun = { runId: result.nextRun.runId, state: "running", progress: { done: 0, total: result.nextRun.total }, recommendations: [] };
        renderCullRun();
      }
    } catch (error) { showError(error.message || "Could not update this suggested group."); }
    return;
  }
  const button = event.target.closest("[data-decision][data-asset-id]");
  if (!button || !currentCullRun?.runId) return;
  cullRefreshRequest++;
  try {
    currentCullRun = await api.setCullDecision(currentCullRun.runId, button.dataset.assetId, button.dataset.decision, currentCullRun.recommendationPage?.offset || 0, activeCullDirectory || "all");
    cullFolderCoverIds.clear();
    renderCullRun();
  } catch (error) { showError(error.message || "Could not save the Cull decision."); }
});
document.querySelector("#cull-prev-page").addEventListener("click", async () => {
  if (!currentCullRun?.runId) return;
  cullRefreshRequest++;
  const offset = Math.max(0, (currentCullRun.recommendationPage?.offset || 0) - 100);
  currentCullRun = await api.getCullRun(currentCullRun.runId, offset, activeCullDirectory || "all");
  renderCullRun();
});
document.querySelector("#cull-next-page").addEventListener("click", async () => {
  if (!currentCullRun?.runId) return;
  cullRefreshRequest++;
  const offset = (currentCullRun.recommendationPage?.offset || 0) + 100;
  currentCullRun = await api.getCullRun(currentCullRun.runId, offset, activeCullDirectory || "all");
  renderCullRun();
});
api.onCullProgress((progress) => {
  if (!currentCullRun || currentCullRun.runId !== progress.runId) return;
  currentCullRun.progress = { done: progress.done, total: progress.total };
  if (progress.state !== "running") void api.getCullRun(progress.runId, currentCullRun.recommendationPage?.offset || 0, activeCullDirectory || "all").then((run) => {
    currentCullRun = run;
    renderCullRun();
    renderCompletionTray();
  }).catch(() => {});
  else { renderCullRun(); renderCompletionTray(); }
});
document.querySelector("#add-index-folder").addEventListener("click", () => void addProjectFolder());
document.querySelector("#register-storage-drive").addEventListener("click", async (event) => {
  event.preventDefault();
  event.stopPropagation();
  try { renderSnapshot(await api.registerStorageDrive()); }
  catch (error) { showError(error.message || "Could not register this storage drive."); }
});
document.querySelector("#folder-list").addEventListener("click", async (event) => {
  const button = event.target.closest(".remove-folder");
  if (!button) return;
  try {
    snapshot = await api.removeWatchFolder(button.dataset.folderId);
    renderSnapshot(snapshot);
    detail = await api.getProjectDetail(activeProject.id, activeAlbumId);
    renderProjectDetail();
  } catch (error) { showError(error.message || "Could not remove this folder."); }
});


api.onSnapshot(renderSnapshot);
api.onColorProgress((progress) => {
  if (progress.operation === "compress-folder" || progress.operation === "compress-edited") renderCompletionTray();
  if (progress.operation === "compress-folder") {
    if (!folderCompressionRunId || progress.runId !== folderCompressionRunId) return;
    folderCompressionProgress = { title: "Studio · Compress folder", stage: progress.state === "running" ? "Compressing photos" : progress.state === "completed" ? "Compression complete" : progress.state === "cancelled" ? "Compression cancelled" : "Needs attention", progress: progress.state === "completed" ? 100 : progress.total ? Math.round(progress.done / progress.total * 100) : 0, error: progress.state === "failed" ? progress.errors?.[0]?.message || "Compression failed." : "" };
    renderCompletionTray();
    if (progress.state === "running") {
      folderCompressionStatusElement.textContent = `Compressing ${progress.done} of ${progress.total} photos · ${progress.compressed} saved · ${progress.failed} failed…`;
      return;
    }
    folderCompressionRunId = null;
    document.querySelector("#cancel-folder-compression").hidden = true;
    document.querySelector("#compress-folder").disabled = false;
    const prefix = progress.state === "cancelled" ? "Compression cancelled" : progress.state === "failed" ? "Compression failed" : "Compression finished";
    folderCompressionStatusElement.textContent = `${prefix}: ${progress.compressed} saved, ${progress.failed} failed. Output: ${progress.outputDirectory || ""}${progress.errors?.[0]?.message ? ` ${progress.errors[0].message}` : ""}`;
    return;
  }
  if (progress.operation === "compress-edited") {
    if (!editedCompressionRunId || progress.exportRunId !== editedCompressionRunId) return;
    editedCompressionProgress = { title: "Studio · Compress edited photos", stage: progress.state === "running" ? "Compressing photos" : progress.state === "completed" ? "Compression complete" : progress.state === "cancelled" ? "Compression cancelled" : "Needs attention", progress: progress.state === "completed" ? 100 : progress.total ? Math.round(progress.done / progress.total * 100) : 0, error: progress.state === "failed" ? progress.errors?.[0]?.message || "Compression failed." : "" };
    renderCompletionTray();
    if (progress.state === "running") {
      editedCompressionStatusElement.textContent = `Compressing ${progress.done} of ${progress.total} edited photos · ${progress.exported} saved · ${progress.failed} failed…`;
      return;
    }
    editedCompressionRunId = null;
    document.querySelector("#cancel-edited-compression").hidden = true;
    document.querySelector("#compress-edited-copies").disabled = false;
    document.querySelector("#export-color-copies").disabled = currentColorItems.length === 0;
    const prefix = progress.state === "cancelled" ? "Compression cancelled" : progress.state === "failed" ? "Compression failed" : "Compression finished";
    editedCompressionStatusElement.textContent = `${prefix}: ${progress.exported} saved, ${progress.failed} failed.${progress.errors?.[0]?.message ? ` ${progress.errors[0].message}` : ""}`;
    void refreshColorPanel();
    return;
  }
  if (progress.operation === "export") {
    if (!colorExportRunId || progress.exportRunId !== colorExportRunId) return;
    currentColorExport = { ...currentColorExport, ...progress, progressDone: progress.done, progressTotal: progress.total };
    renderCompletionTray();
    colorExportStatusElement.hidden = false;
    if (progress.state === "running") {
      colorExportStatusElement.textContent = `Exporting ${progress.done} of ${progress.total} corrected JPEGs · ${progress.exported} saved · ${progress.failed} failed…`;
      return;
    }
    colorExportRunId = null;
    document.querySelector("#cancel-color-export").hidden = true;
    document.querySelector("#export-color-copies").disabled = currentColorItems.length === 0;
    const mode = document.querySelector("#color-export-mode").selectedOptions[0].textContent;
    const prefix = progress.state === "cancelled" ? "Export cancelled" : progress.state === "failed" ? "Export failed" : "Export finished";
    colorExportStatusElement.textContent = `${prefix}: ${progress.exported} saved, ${progress.failed} failed, using ${mode}.${progress.errors?.[0]?.message ? ` ${progress.errors[0].message}` : ""}`;
    currentColorExport = { ...currentColorExport, state: progress.state };
    void refreshColorPanel();
    return;
  }
  if (!colorGroupingRunId || progress.groupingRunId !== colorGroupingRunId) return;
  currentColorGrouping = { ...currentColorGrouping, ...progress };
  renderCompletionTray();
  if (progress.state === "running") {
    document.querySelector("#color-status").textContent = `Grouping lighting for ${progress.done} of ${progress.total} photos…`;
    renderColorGroups();
    return;
  }
  colorGroupingRunId = null;
  document.querySelector("#cancel-color-grouping").hidden = true;
  if (progress.state === "completed") colorStatusElement.textContent = `Lighting analysis complete · ${progress.groupCount} similar-lighting groups suggested.`;
  else if (progress.state === "cancelled") colorStatusElement.textContent = "Lighting analysis cancelled. Completed measurements were kept.";
  else colorStatusElement.textContent = progress.error || "Lighting analysis failed.";
  void refreshColorPanel();
});
void (async () => {
  try {
    renderSnapshot(await api.getSnapshot());
  } catch (error) { showError(error.message || "Could not load Haven Desktop."); }
})();
setInterval(() => void refreshSnapshot(), 1200);
setInterval(() => {
  if (!snapshot?.cloudConnected) return;
  if (activeProject && !loadingDetail) void loadProjectDetail();
  else void refreshProjects().catch(() => {});
}, 10 * 60 * 1000);
