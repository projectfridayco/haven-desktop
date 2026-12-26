function createEventProcesses(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_event_processes (
    workspace_id TEXT NOT NULL, event TEXT NOT NULL, identity TEXT NOT NULL,
    project_id TEXT NOT NULL, label TEXT NOT NULL, steps_json TEXT NOT NULL,
    state TEXT NOT NULL, step_index INTEGER NOT NULL, detail TEXT NOT NULL,
    review_id TEXT, request_id TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(workspace_id, event, identity)
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS local_event_processes_workspace ON local_event_processes(workspace_id, updated_at DESC)");
  db.exec(`CREATE TABLE IF NOT EXISTS local_event_process_sources (
    workspace_id TEXT NOT NULL, event TEXT NOT NULL, identity TEXT NOT NULL,
    hash TEXT NOT NULL, size INTEGER NOT NULL, filename TEXT NOT NULL,
    PRIMARY KEY(workspace_id, event, identity, hash)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS local_event_process_locations (
    workspace_id TEXT NOT NULL, event TEXT NOT NULL, identity TEXT NOT NULL,
    hash TEXT NOT NULL, path TEXT NOT NULL,
    PRIMARY KEY(workspace_id, event, identity, hash, path)
  )`);
  function saveLocations(workspace, event, identity, locations) {
    const insert = db.prepare("INSERT OR IGNORE INTO local_event_process_locations VALUES (?, ?, ?, ?, ?)");
    for (const location of locations) {
      if (/^[a-f0-9]{64}$/i.test(location.hash || "") && typeof location.path === "string" && location.path) {
        insert.run(workspace, event, identity, location.hash.toLowerCase(), location.path);
      }
    }
  }
  function locations(workspace, event, identity, hash) {
    return db.prepare("SELECT path FROM local_event_process_locations WHERE workspace_id = ? AND event = ? AND identity = ? AND hash = ?")
      .all(workspace, event, identity, hash);
  }
  function saveSources(workspace, event, identity, sources) {
    if (!Array.isArray(sources)) return false;
    let changed = false;
    const insert = db.prepare("INSERT OR IGNORE INTO local_event_process_sources VALUES (?, ?, ?, ?, ?, ?)");
    for (const source of sources) {
      if (/^[a-f0-9]{64}$/i.test(source.hash || "") && Number.isSafeInteger(Number(source.size)) && Number(source.size) > 0) {
        if (insert.run(workspace, event, identity, source.hash.toLowerCase(), Number(source.size), String(source.filename || "Original").slice(0, 255)).changes) changed = true;
      }
    }
    return changed;
  }
  function sources(workspace, event, identity) {
    return db.prepare("SELECT hash, size, filename FROM local_event_process_sources WHERE workspace_id = ? AND event = ? AND identity = ?")
      .all(workspace, event, identity);
  }
  function update(workspace, entry) {
    const { event, identity, projectId, label, steps, state, stepIndex = 0, detail = "", reviewId = null, requestId = null } = entry;
    if (!projectId || !identity || !["original_requested", "selection_confirmed"].includes(event)) return false;
    const sourcesChanged = saveSources(workspace, event, identity, entry.sources);
    const values = [projectId, label, JSON.stringify(steps), state, stepIndex, detail, reviewId, requestId];
    const previous = db.prepare("SELECT project_id, label, steps_json, state, step_index, detail, review_id, request_id FROM local_event_processes WHERE workspace_id = ? AND event = ? AND identity = ?")
      .get(workspace, event, identity);
    if (previous && JSON.stringify(Object.values(previous)) === JSON.stringify(values)) return sourcesChanged;
    db.prepare(`INSERT INTO local_event_processes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, event, identity) DO UPDATE SET project_id = excluded.project_id,
      label = excluded.label, steps_json = excluded.steps_json, state = excluded.state, step_index = excluded.step_index,
      detail = excluded.detail, review_id = excluded.review_id, request_id = excluded.request_id, updated_at = excluded.updated_at`)
      .run(workspace, event, identity, ...values, Date.now());
    return true;
  }
  function list(workspace) {
    return db.prepare(`SELECT event, identity, project_id AS projectId, label, steps_json AS stepsJson,
      state, step_index AS stepIndex, detail, review_id AS reviewId, request_id AS requestId
      , (SELECT count(*) FROM local_event_process_sources s WHERE s.workspace_id = p.workspace_id AND s.event = p.event AND s.identity = p.identity) AS sourceCount
      FROM local_event_processes p WHERE workspace_id = ? AND
      (state NOT IN ('completed', 'declined') OR rowid IN
        (SELECT rowid FROM local_event_processes WHERE workspace_id = ? AND state IN ('completed', 'declined') ORDER BY updated_at DESC LIMIT 200))
      ORDER BY updated_at DESC`).all(workspace, workspace)
      .map(({ stepsJson, ...entry }) => ({ ...entry, steps: JSON.parse(stepsJson) }));
  }
  function get(workspace, event, identity) {
    const row = db.prepare(`SELECT event, identity, project_id AS projectId, label, steps_json AS stepsJson,
      state, step_index AS stepIndex, detail, review_id AS reviewId, request_id AS requestId
      FROM local_event_processes WHERE workspace_id = ? AND event = ? AND identity = ?`).get(workspace, event, identity);
    if (!row) return null;
    const { stepsJson, ...entry } = row;
    return { ...entry, steps: JSON.parse(stepsJson) };
  }
  return { update, list, get, sources, saveLocations, locations };
}
module.exports = { createEventProcesses };
