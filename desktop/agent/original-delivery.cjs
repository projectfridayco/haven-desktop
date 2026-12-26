const fs = require("node:fs/promises");
const path = require("node:path");
const { validateDriveMarker } = require("./catalog.cjs");

function dictionarySources(db, hash, size, workspaceId) {
  return db.prepare(`SELECT l.relative_path, r.path, r.drive_id, r.drive_root, r.drive_state, r.workspace_id
    FROM locations l JOIN roots r ON r.id = l.root_id
    WHERE l.hash = ? AND l.size = ? AND l.state = 'available' AND r.enabled = 1
    AND r.state IN ('available', 'scanning') AND (r.workspace_id IS NULL OR r.workspace_id = ?)
    ORDER BY l.last_seen DESC`).all(hash.toLowerCase(), size, workspaceId);
}

async function locateDictionarySource(db, hash, size, workspaceId) {
  for (const loc of dictionarySources(db, hash, size, workspaceId)) {
    try {
      if (loc.drive_id) {
        if (loc.drive_state !== "available" || !loc.drive_root) continue;
        const marker = JSON.parse(await fs.readFile(path.join(loc.drive_root, ".haven", "drive.json"), "utf8"));
        if (!validateDriveMarker(marker) || marker.driveId !== loc.drive_id || marker.workspaceId !== loc.workspace_id) continue;
      }
      const root = await fs.realpath(loc.path);
      if (path.relative(path.resolve(loc.path), root) !== "") continue;
      const source = await fs.realpath(path.join(root, loc.relative_path));
      const relative = path.relative(root, source);
      if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
      if ((await fs.stat(source)).size !== size) continue;
      return { path: source, status: "ready", sha256: hash, sizeBytes: size, sourceScope: "approved_dictionary" };
    } catch { /* Try the next indexed location. */ }
  }
  return null;
}

function validOriginalRequest(request) {
  return Boolean(
    request &&
    typeof request.requestItemId === "string" &&
    /^[a-f0-9]{64}$/i.test(request.sourceSha256 || "") &&
    Number.isSafeInteger(Number(request.sourceSizeBytes)) &&
    Number(request.sourceSizeBytes) > 0,
  );
}

function matchesOriginalSource(request, localMedia) {
  return Boolean(
    validOriginalRequest(request) &&
    localMedia &&
    localMedia.status === "ready" &&
    localMedia.sha256?.toLowerCase() === request.sourceSha256.toLowerCase() &&
    Number(localMedia.sizeBytes) === Number(request.sourceSizeBytes),
  );
}

module.exports = { matchesOriginalSource, validOriginalRequest, dictionarySources, locateDictionarySource };
