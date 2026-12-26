function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  return value;
}
function equal(a, b) { return JSON.stringify(stable(a)) === JSON.stringify(stable(b)); }
function drivePath(prefix, relative) { return prefix ? prefix + "/" + relative : relative; }
function parseJson(value) { try { return value ? JSON.parse(value) : null; } catch { return null; } }
function remoteEntry(db, driveId, relativePath) {
  if (!driveId) return null;
  const row = db.prepare("SELECT revision,payload FROM archive_sync_entries WHERE drive_id=? AND relative_path=?").get(driveId, relativePath);
  return row ? { revision: row.revision, payload: parseJson(row.payload) } : null;
}
function reusableEntry(db, root, relative, stat) {
  const entry = remoteEntry(db, root.cloud_drive_id, drivePath(root.drive_relative, relative));
  const p = entry?.payload;
  return p?.state === "available" && p.sizeBytes === stat.size && p.mtimeMs === stat.mtimeMs &&
    /^[a-f0-9]{64}$/.test(p.sha256 || "") ? p : null;
}
async function pullDrive(db, driveId, request) {
  let cursor = db.prepare("SELECT cursor FROM archive_sync_state WHERE drive_id=?").get(driveId)?.cursor || "0";
  for (;;) {
    const page = await request("GET", "?after=" + cursor);
    if (!Array.isArray(page.changes) || !/^\d{1,18}$/.test(page.cursor || "") || BigInt(page.cursor) < BigInt(cursor)) throw new Error("Invalid archive cursor.");
    db.exec("BEGIN IMMEDIATE");
    try {
      const save = db.prepare("INSERT INTO archive_sync_entries VALUES (?,?,?,?) ON CONFLICT(drive_id,relative_path) DO UPDATE SET revision=excluded.revision,payload=excluded.payload");
      for (const change of page.changes) {
        if (!/^\d{1,18}$/.test(change.revision) || !change.payload?.relativePath || BigInt(change.revision) <= BigInt(cursor)) throw new Error("Invalid archive change.");
        save.run(driveId, change.payload.relativePath, change.revision, JSON.stringify(change.payload));
      }
      db.prepare("INSERT INTO archive_sync_state VALUES (?,?) ON CONFLICT(drive_id) DO UPDATE SET cursor=excluded.cursor").run(driveId, page.cursor);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    cursor = page.cursor;
    if (!page.more) break;
    if (!page.changes.length) throw new Error("Archive cursor did not advance.");
  }
}
function localPayload(row, prefix) {
  return { relativePath: drivePath(prefix, row.relative_path), sha256: row.hash, sizeBytes: row.size,
    mtimeMs: row.mtime, mediaType: row.type, state: "available", captureDate: row.capture_date || null,
    camera: row.camera || null, association: parseJson(row.association_json) };
}
async function publishRoot(db, root, request) {
  if (!root.cloud_drive_id || root.state !== "available" || root.scan_phase !== "complete") return false;
  const driveId = root.cloud_drive_id;
  const batch = [];
  let conflicts = false;
  async function flush() {
    if (!batch.length) return;
    const changes = batch.splice(0);
    const result = await request("POST", "", { changes });
    if (!Array.isArray(result.results) || result.results.length !== changes.length) throw new Error("Invalid archive response.");
    for (let i = 0; i < changes.length; i++) {
      const payload = changes[i].payload;
      if (!result.results[i].accepted) {
        conflicts = true;
        db.prepare("INSERT OR REPLACE INTO archive_sync_conflicts VALUES (?,?,?)").run(driveId, payload.relativePath, JSON.stringify(payload));
      }
    }
  }
  const queue = async (payload, remote) => {
    const prior = db.prepare("SELECT payload FROM archive_sync_conflicts WHERE drive_id=? AND relative_path=?").get(driveId, payload.relativePath);
    if (remote && equal(remote.payload, payload)) {
      if (prior) db.prepare("DELETE FROM archive_sync_conflicts WHERE drive_id=? AND relative_path=?").run(driveId, payload.relativePath);
      return;
    }
    if (prior && equal(parseJson(prior.payload), payload)) { conflicts = true; return; }
    if (prior) db.prepare("DELETE FROM archive_sync_conflicts WHERE drive_id=? AND relative_path=?").run(driveId, payload.relativePath);
    batch.push({ payload, expectedRevision: remote?.revision || null });
    if (batch.length >= 100) await flush();
  };
  const rows = db.prepare(`SELECT l.relative_path,l.hash,l.size,l.mtime,c.type,c.capture_date,c.camera,c.association_json
    FROM locations l JOIN contents c ON c.hash=l.hash WHERE l.root_id=? AND l.state='available'`).iterate(root.id);
  for (const row of rows) {
    const payload = localPayload(row, root.drive_relative);
    await queue(payload, remoteEntry(db, driveId, payload.relativePath));
  }
  // Only a completed scan can establish that a previously indexed file is missing.
  const prefix = root.drive_relative ? root.drive_relative + "/" : "";
  const exists = db.prepare("SELECT 1 FROM locations WHERE root_id=? AND relative_path=? AND state='available' LIMIT 1");
  const remotes = db.prepare("SELECT relative_path,revision,payload FROM archive_sync_entries WHERE drive_id=?").iterate(driveId);
  for (const row of remotes) {
    if (!row.relative_path.startsWith(prefix) || exists.get(root.id, row.relative_path.slice(prefix.length))) continue;
    const payload = parseJson(row.payload);
    if (payload?.state === "available") await queue({ ...payload, state: "missing" }, { revision: row.revision, payload });
  }
  await flush();
  return conflicts;
}
module.exports = { drivePath, reusableEntry, pullDrive, publishRoot, equal };
