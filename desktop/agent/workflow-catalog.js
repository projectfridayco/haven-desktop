// Shared by the desktop renderer and main process.
(function (root, factory) {
  const catalog = factory();
  if (typeof module === "object" && module.exports) module.exports = catalog;
  else root.havenWorkflowCatalog = catalog;
})(globalThis, function () {
  const actions = Object.freeze({
    watch: { title: "Add watch folder", description: "Watch an incoming folder for project media.", icon: "◉", kind: "setup" },
    organize: { title: "Smart folder organization", description: "Create album routes from the folder layout and camera media structure.", icon: "▤", kind: "setup" },
    cull: { title: "Cull photos", description: "Find the strongest frames and group likely duplicates.", icon: "◫", kind: "action" },
    review: { title: "Human review", description: "Pause here until someone approves this stage.", icon: "✓", kind: "action" },
    edit: { title: "Automatic color", description: "Apply Auto Basic color correction to the selected photos.", icon: "✦", kind: "action" },
    delay: { title: "Wait for folder stability", description: "Wait until no new media has arrived for the selected duration.", icon: "◷", kind: "control" },
    compress: { title: "Compress files", description: "Create smaller delivery files while preserving the originals.", icon: "⇣", kind: "action" },
    index: { title: "Index gallery", description: "Make the finished photos searchable by text and faces.", icon: "⌕", kind: "action" },
    upload: { title: "Cloud upload", description: "Deliver the finished gallery to connected cloud storage.", icon: "↑", kind: "action" },
    retrieve_raw: { title: "Original source retrieval", description: "Locate the verified source image, including edited JPGs and camera RAW files.", icon: "↓", kind: "action" },
    retrieve_original: { title: "Non compressed media retrieval", description: "Retrieve the full-resolution uncompressed published master with its published edits.", icon: "↓", kind: "action" },
    custom: { title: "Custom step", description: "Pause for a manually completed step.", icon: "＋", kind: "control" },
  });
  const events = Object.freeze({
    original_requested: "Recipient requests original",
    selection_confirmed: "Recipient confirms selected images",
    user_uploaded: "User uploads media",
    watch_folder_changed: "Watch folder changes",
  });
  // A catalog entry describes an action. Execution requires a registered handler.
  const desktopProjectActions = Object.freeze(["watch", "organize", "cull", "review", "edit", "delay", "compress", "index", "upload", "custom"]);
  const deliveryActions = Object.freeze(["compress", "index", "upload"]);
  function isDesktopProjectAction(type) { return desktopProjectActions.includes(type); }
  function runWorkflowAction(type, handlers, context) {
    if (!Object.prototype.hasOwnProperty.call(actions, type)) throw new Error(`Unknown workflow action: ${type}`);
    if (typeof handlers[type] !== "function") throw new Error(`No handler registered for workflow action: ${type}`);
    return handlers[type](context);
  }
  function validateEventWorkflow(event, plan) {
    const supported = {
      original_requested: ["retrieve_original", "upload"],
      selection_confirmed: ["retrieve_raw"],
      user_uploaded: ["compress", "index", "upload"],
      watch_folder_changed: ["compress", "index", "upload"],
    }[event];
    const delivery = Array.isArray(plan.steps) ? plan.steps.filter(step => step !== "review") : [];
    if (!supported || delivery.length !== supported.length || delivery.some((step, index) => step !== supported[index])) {
      throw new Error(`${plan.name} cannot run for this event yet. Supported actions: ${(supported || []).map(type => actions[type].title).join(", ")}, Human review.`);
    }
    return plan;
  }
  return { actions, events, desktopProjectActions, deliveryActions, isDesktopProjectAction, runWorkflowAction, validateEventWorkflow };
});
