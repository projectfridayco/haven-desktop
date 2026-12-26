const { actions, events, runWorkflowAction, validateEventWorkflow } = require("./workflow-catalog.js");

// The existing original request queue supplies the authorization and retry policy.
const builtInWorkflows = Object.freeze({
  original_requested: Object.freeze(["retrieve_original", "upload"]),
  user_uploaded: Object.freeze(["compress", "index", "upload"]),
  watch_folder_changed: Object.freeze(["compress", "index", "upload"]),
});

function resolveEventWorkflow(event, definitions) {
  if (!Object.prototype.hasOwnProperty.call(events, event)) throw new Error(`Unknown workflow event: ${event}`);
  const matches = definitions.filter(workflow => workflow.event === event);
  if (matches.length > 1) throw new Error(`Multiple workflows use ${events[event]}. Keep one workflow for this event.`);
  const workflow = matches[0];
  return workflow ? { id: workflow.id, revision: workflow.revision, name: workflow.name, steps: [...workflow.steps] }
    : { id: null, name: "Default workflow", steps: builtInWorkflows[event] ? [...builtInWorkflows[event]] : [] };
}

const validateDeliveryPlan = validateEventWorkflow;

async function runUniversalWorkflow(event, context, handlers, workflows = builtInWorkflows) {
  if (!Object.prototype.hasOwnProperty.call(events, event)) throw new Error(`Unknown workflow event: ${event}`);
  const steps = workflows[event];
  if (!Array.isArray(steps)) throw new Error(`No workflow configured for event: ${event}`);
  // Validate the entire plan before starting any side effects.
  for (const type of steps) {
    if (actions[type]?.kind !== "action" || typeof handlers[type] !== "function") {
      throw new Error(`No executable action registered for: ${type}`);
    }
  }
  let result = context;
  for (const type of steps) result = await runWorkflowAction(type, handlers, result);
  return result;
}

module.exports = { builtInWorkflows, resolveEventWorkflow, validateDeliveryPlan, runUniversalWorkflow };
