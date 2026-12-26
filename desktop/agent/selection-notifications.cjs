function createSelectionNotifications(db, changed) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_selection_notifications (
    workspace_id TEXT NOT NULL, selection_id TEXT NOT NULL, label TEXT NOT NULL,
    state TEXT NOT NULL, detail TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, selection_id)
  )`);
  function update(workspace, id, label, state, detail) {
    const previous = db.prepare("SELECT state, detail FROM local_selection_notifications WHERE workspace_id = ? AND selection_id = ?").get(workspace, id);
    if (previous?.state === state && previous.detail === detail) return false;
    db.prepare(`INSERT INTO local_selection_notifications (workspace_id, selection_id, label, state, detail, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, selection_id) DO UPDATE SET
      label = excluded.label, state = excluded.state, detail = excluded.detail, unread = 1, updated_at = excluded.updated_at`)
      .run(workspace, id, label, state, detail, Date.now());
    // Desktop notification delivery must never interrupt source processing.
    try { changed({ id, label, state, detail, fresh: !previous }); } catch { /* The saved notification remains available in the app. */ }
    return true;
  }
  function list(workspace) {
    return db.prepare("SELECT selection_id AS id, label, state, detail, unread FROM local_selection_notifications WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 50").all(workspace);
  }
  function markRead(workspace) {
    db.prepare("UPDATE local_selection_notifications SET unread = 0 WHERE workspace_id = ?").run(workspace);
  }
  return { update, list, markRead };
}
module.exports = { createSelectionNotifications };
