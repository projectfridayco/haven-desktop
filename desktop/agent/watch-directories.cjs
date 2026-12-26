const path = require("node:path");
const fs = require("node:fs/promises");
const { albumPathFor, isExcludedRelativePath } = require("./folder-understanding.cjs");

async function listAlbumDirectories(root, excludedPaths = [], ignoreDirectory = () => false) {
  const directories = [];
  async function walk(directory, relative = "") {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".") || ignoreDirectory(entry.name)) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (isExcludedRelativePath(`${child}/_`, excludedPaths)) continue;
      if (albumPathFor(child) !== albumPathFor(relative)) directories.push(child);
      await walk(path.join(directory, entry.name), child);
    }
  }
  await walk(root);
  return directories;
}

// The first scan establishes the existing folder layout. Later discoveries
// remain pending until their cloud albums have been created successfully.
function recordWatchDirectories(database, folderId, directories) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const initialized = database.prepare("SELECT directory_scan_initialized AS initialized FROM watch_folders WHERE id = ?").get(folderId)?.initialized;
    const existing = new Map(database.prepare("SELECT relative_path AS path FROM local_watch_directories WHERE folder_id = ?").all(folderId)
      .map((row) => [row.path.toLocaleLowerCase(), row.path]));
    const insert = database.prepare("INSERT OR IGNORE INTO local_watch_directories (folder_id, relative_path, pending) VALUES (?, ?, ?)");
    for (const directory of directories) {
      existing.delete(directory.toLocaleLowerCase());
      insert.run(folderId, directory, initialized ? 1 : 0);
    }
    const remove = database.prepare("DELETE FROM local_watch_directories WHERE folder_id = ? AND relative_path = ?");
    for (const directory of existing.values()) remove.run(folderId, directory);
    database.prepare("UPDATE watch_folders SET directory_scan_initialized = 1 WHERE id = ?").run(folderId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return database.prepare("SELECT relative_path AS path FROM local_watch_directories WHERE folder_id = ? AND pending = 1 ORDER BY length(relative_path), relative_path").all(folderId).map((row) => row.path);
}

module.exports = { listAlbumDirectories, recordWatchDirectories };
