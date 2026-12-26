const fs = require("node:fs/promises");
const path = require("node:path");
const { normalizeRelativePath, validateDriveMarker } = require("./catalog.cjs");

function ensureManualSources(database) {
  database.exec("CREATE TABLE IF NOT EXISTS local_manual_sources (project_id TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, path TEXT NOT NULL, PRIMARY KEY(project_id, sha256, path))");
  const columns = new Set(database.prepare("PRAGMA table_info(local_manual_sources)").all().map(row => row.name));
  if (!columns.has("drive_id")) database.exec("ALTER TABLE local_manual_sources ADD COLUMN drive_id TEXT");
  if (!columns.has("relative_path")) database.exec("ALTER TABLE local_manual_sources ADD COLUMN relative_path TEXT");
}

function recordManualSource(database, { projectId, sha256, sizeBytes, filePath, drive }) {
  ensureManualSources(database);
  const relativePath = normalizeRelativePath(drive.rootPath, filePath);
  if (!relativePath || !/^[a-f0-9]{64}$/i.test(sha256) || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error("Invalid persistent source.");
  database.prepare("INSERT OR REPLACE INTO local_manual_sources (project_id, sha256, size_bytes, path, drive_id, relative_path) VALUES (?, ?, ?, ?, ?, ?)")
    .run(projectId, sha256.toLowerCase(), sizeBytes, filePath, drive.id, relativePath);
}

async function resolveManualSource(database, projectId, sha256, sizeBytes) {
  ensureManualSources(database);
  const rows = database.prepare("SELECT s.path, s.relative_path AS relativePath, d.id, d.workspace_id AS workspaceId, d.root_path AS rootPath, d.state FROM local_manual_sources s LEFT JOIN enrolled_drives d ON d.id = s.drive_id WHERE s.project_id = ? AND s.sha256 = ? AND s.size_bytes = ?")
    .all(projectId, sha256.toLowerCase(), sizeBytes);
  for (const row of rows) {
    if (!row.id || row.state !== "available" || !row.relativePath) continue;
    try {
      const marker = JSON.parse(await fs.readFile(path.join(row.rootPath, ".haven", "drive.json"), "utf8"));
      if (!validateDriveMarker(marker) || marker.driveId !== row.id || marker.workspaceId !== row.workspaceId) continue;
      const candidate = path.resolve(row.rootPath, ...row.relativePath.split("/"));
      if (normalizeRelativePath(row.rootPath, candidate) !== row.relativePath) continue;
      if (!(await fs.stat(candidate)).isFile()) continue;
      return { path: candidate, sha256, sizeBytes, status: "ready", sourceScope: "manual_upload" };
    } catch { /* The registered drive or file is offline. */ }
  }
  // Older uploads retain their original lookup until explicitly linked to a drive.
  for (const row of rows) {
    if (row.id || row.relativePath) continue;
    try {
      if ((await fs.stat(row.path)).isFile()) return { path: row.path, sha256, sizeBytes, status: "ready", sourceScope: "manual_upload" };
    } catch {}
  }
  return null;
}

async function resolveRegisteredSource(database, source) {
  if (!source || typeof source.sourceDriveId !== "string" || typeof source.sourceRelativePath !== "string") return null;
  const drive = database.prepare("SELECT id, workspace_id AS workspaceId, root_path AS rootPath, state FROM enrolled_drives WHERE cloud_drive_id = ?").get(source.sourceDriveId);
  if (!drive || drive.state !== "available") return null;
  try {
    const marker = JSON.parse(await fs.readFile(path.join(drive.rootPath, ".haven", "drive.json"), "utf8"));
    if (!validateDriveMarker(marker) || marker.driveId !== drive.id || marker.workspaceId !== drive.workspaceId) return null;
    const candidate = path.resolve(drive.rootPath, ...source.sourceRelativePath.split("/"));
    if (normalizeRelativePath(drive.rootPath, candidate) !== source.sourceRelativePath || !(await fs.stat(candidate)).isFile()) return null;
    return { path: candidate, sourceScope: "registered_drive" };
  } catch { return null; }
}
module.exports = { recordManualSource, resolveManualSource, resolveRegisteredSource };
