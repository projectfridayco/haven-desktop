const { randomUUID } = require("node:crypto");
const { actions, events } = require("./workflow-catalog.js");

function createUniversalWorkflowStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_universal_workflows (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL,
    event TEXT NOT NULL, steps_json TEXT NOT NULL, revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS local_universal_workflows_workspace
    ON local_universal_workflows(workspace_id, updated_at DESC);`);

  function workspace(value) {
    if (typeof value !== "string" || !value.trim()) throw new Error("Connect this desktop to a workspace first.");
    return value;
  }
  function decode(row) {
    return row && { id: row.id, name: row.name, event: row.event, steps: JSON.parse(row.steps_json), revision: row.revision, updatedAt: row.updated_at };
  }
  function list(workspaceId) {
    return db.prepare("SELECT * FROM local_universal_workflows WHERE workspace_id = ? ORDER BY updated_at DESC, id").all(workspace(workspaceId)).map(decode);
  }
  function save(workspaceId, input) {
    const scope = workspace(workspaceId);
    if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80) throw new Error("Enter a workflow name of up to 80 characters.");
    if (!Object.prototype.hasOwnProperty.call(events, input.event)) throw new Error("Choose a supported event.");
    if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 50 ||
        input.steps.some(type => typeof type !== "string" || !Object.prototype.hasOwnProperty.call(actions, type) || actions[type].kind !== "action")) {
      throw new Error("Choose between 1 and 50 supported actions.");
    }
    const name = input.name.trim();
    const steps = JSON.stringify(input.steps);
    const now = Date.now();
    let id = input.id;
    if (id != null) {
      if (typeof id !== "string" || !Number.isSafeInteger(input.revision)) throw new Error("Reload this workflow before editing.");
      const result = db.prepare("UPDATE local_universal_workflows SET name = ?, event = ?, steps_json = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND workspace_id = ? AND revision = ?")
        .run(name, input.event, steps, now, id, scope, input.revision);
      if (!result.changes) throw new Error("This workflow changed or was deleted. Reload and try again.");
    } else {
      id = randomUUID();
      db.prepare("INSERT INTO local_universal_workflows (id, workspace_id, name, event, steps_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
        .run(id, scope, name, input.event, steps, now);
    }
    return decode(db.prepare("SELECT * FROM local_universal_workflows WHERE id = ? AND workspace_id = ?").get(id, scope));
  }
  function remove(workspaceId, id, revision) {
    if (typeof id !== "string" || !Number.isSafeInteger(revision)) throw new Error("Choose a valid workflow.");
    const result = db.prepare("DELETE FROM local_universal_workflows WHERE id = ? AND workspace_id = ? AND revision = ?").run(id, workspace(workspaceId), revision);
    if (!result.changes) throw new Error("This workflow changed or was deleted. Reload and try again.");
  }
  return { list, save, remove };
}

module.exports = { createUniversalWorkflowStore };
