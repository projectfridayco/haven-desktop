const { createHash } = require("node:crypto");

function createUniversalReviewStore(db, notify) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_universal_reviews (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, event TEXT NOT NULL, label TEXT NOT NULL,
    step_index INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  )`);
  function reviewId(event, identity, plan, index, workspace) {
    return createHash("sha256").update(JSON.stringify([workspace, event, identity, plan.id, plan.revision, plan.steps, index])).digest("hex");
  }
  function status(event, identity, plan, workspace = "") {
    for (const [index, step] of plan.steps.entries()) {
      if (step !== "review") continue;
      const id = reviewId(event, identity, plan, index, workspace);
      const row = db.prepare("SELECT approved FROM local_universal_reviews WHERE id = ?").get(id);
      if (row?.approved !== 1) return { id, index, declined: row?.approved === -1 };
    }
    return null;
  }
  function check(event, identity, plan, label, workspace = "") {
    for (const [index, step] of plan.steps.entries()) {
      if (step !== "review") continue;
      const id = reviewId(event, identity, plan, index, workspace);
      const existing = db.prepare("SELECT approved FROM local_universal_reviews WHERE id = ?").get(id);
      if (existing?.approved === 1) continue;
      if (!existing) {
        db.prepare("INSERT INTO local_universal_reviews (id, workspace_id, event, label, step_index, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, workspace, event, label, index, Date.now());
        notify({ id, event, label, stepIndex: index });
      }
      return false;
    }
    return true;
  }
  function pending(workspace = "") {
    return db.prepare("SELECT id, event, label, step_index AS stepIndex FROM local_universal_reviews WHERE approved = 0 AND workspace_id = ? ORDER BY created_at").all(workspace);
  }
  function decide(id, decision, workspace = "") {
    if (!["APPROVE", "DECLINE"].includes(decision)) throw new Error("Choose Approve or Decline.");
    return Boolean(db.prepare("UPDATE local_universal_reviews SET approved = ? WHERE id = ? AND workspace_id = ? AND approved = 0")
      .run(decision === "APPROVE" ? 1 : -1, id, workspace).changes);
  }
  function approve(id, workspace = "") { return decide(id, "APPROVE", workspace); }
  function clearPending(event, workspace = "") {
    db.prepare("DELETE FROM local_universal_reviews WHERE event = ? AND workspace_id = ? AND approved = 0").run(event, workspace);
  }
  return { check, status, pending, approve, decide, clearPending };
}

module.exports = { createUniversalReviewStore };
