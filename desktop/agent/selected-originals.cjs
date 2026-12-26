const fs = require("node:fs/promises");
const path = require("node:path");
const { sha256File } = require("./catalog.cjs");

function commonDirectory(directories) {
  let parent = path.resolve(directories[0]);
  for (const directory of directories.slice(1)) {
    const target = path.resolve(directory);
    while (true) {
      const relative = path.relative(parent, target);
      if (!relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))) break;
      const next = path.dirname(parent);
      if (next === parent) throw new Error("Selected originals are on different drives. Connect them under a common folder to group them.");
      parent = next;
    }
  }
  return parent;
}

function isSelectedDirectory(name) {
  return /^Haven Selected \[[a-f0-9-]{36}\]$/i.test(name);
}

function createSelectedOriginals(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_selected_originals (
    project_id TEXT NOT NULL, selection_id TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL,
    original_path TEXT NOT NULL, sorted_path TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(project_id, original_path))`);
  const columns = new Set(db.prepare("PRAGMA table_info(local_selected_originals)").all().map(c => c.name));
  if (!columns.has("drive_id")) db.exec("ALTER TABLE local_selected_originals ADD COLUMN drive_id TEXT");
  if (!columns.has("drive_root")) db.exec("ALTER TABLE local_selected_originals ADD COLUMN drive_root TEXT");
  db.exec("CREATE TABLE IF NOT EXISTS local_completed_projects (project_id TEXT PRIMARY KEY, completed_at INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS local_closing_projects (project_id TEXT PRIMARY KEY)");
  let busy = false;
  const rows = projectId => db.prepare("SELECT * FROM local_selected_originals WHERE project_id = ? AND state != 'restored'").all(projectId);
  const state = (row, value) => db.prepare("UPDATE local_selected_originals SET state = ? WHERE project_id = ? AND original_path = ?")
    .run(value, row.project_id, row.original_path);
  function updatePaths(row, from, to, finalState) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE local_media SET path = ? WHERE path = ? AND sha256 = ?").run(to, from, row.hash);
      db.prepare("UPDATE local_asset_locations SET path = ? WHERE path = ?").run(to, from);
      db.prepare("UPDATE OR IGNORE local_event_process_locations SET path = ? WHERE path = ? AND hash = ?").run(to, from, row.hash);
      state(row, finalState);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  async function stat(file) {
    try { return await fs.lstat(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  async function verify(file, row) {
    const info = await stat(file);
    if (!info?.isFile() || info.isSymbolicLink() || info.size !== row.size) throw new Error("An original is unavailable or changed.");
    const fingerprint = await sha256File(file);
    if (fingerprint.sha256 !== row.hash || fingerprint.sizeBytes !== row.size) throw new Error("An original changed since it was selected.");
    return info;
  }
  async function relocate(row, restoring) {
    const from = restoring ? row.sorted_path : row.original_path;
    const to = restoring ? row.original_path : row.sorted_path;
    const source = await stat(from);
    const destination = await stat(to);
    if (!source && destination) {
      await verify(to, row);
      updatePaths(row, from, to, restoring ? "restored" : "moved");
      return;
    }
    if (!source) throw new Error("The source drive is unavailable. Reconnect it and retry.");
    await verify(from, row);
    if (destination) {
      if (!source.ino || source.dev !== destination.dev || source.ino !== destination.ino) {
        throw new Error("A file already exists at the destination. It was left untouched.");
      }
    } else {
      // An exclusive hard link followed by unlink moves the file without copying or overwriting.
      try { await fs.link(from, to); }
      catch (error) { throw new Error("Could not move the original. Both locations must be on the same volume with hard-link support.", { cause: error }); }
    }
    const linked = await verify(to, row);
    const current = await stat(from);
    if (!current || !current.ino || current.dev !== linked.dev || current.ino !== linked.ino) {
      throw new Error("The original changed during the move. Both locations were left untouched.");
    }
    await fs.unlink(from);
    updatePaths(row, from, to, restoring ? "restored" : "moved");
  }
  async function exclusive(task) {
    if (busy) throw new Error("Original sorting is already running. Try again when it finishes.");
    busy = true;
    try { return await task(); } finally { busy = false; }
  }
  async function sort(projectId, selectionId, sources) {
    return exclusive(async () => {
      if (!/^[a-f0-9-]{36}$/i.test(selectionId)) throw new Error("Invalid selection.");
      if (db.prepare("SELECT 1 FROM local_completed_projects WHERE project_id = ? UNION ALL SELECT 1 FROM local_closing_projects WHERE project_id = ? LIMIT 1").get(projectId, projectId)) throw new Error("Finish restoring or reopen the project before sorting originals.");
      const unique = [...new Map(sources.map(s => [path.resolve(s.path).toLowerCase(), s])).values()];
      if (!unique.length) return [];
      const existing = rows(projectId);
      const pending = [];
      for (const source of unique) {
        const other = db.prepare("SELECT project_id FROM local_selected_originals WHERE project_id != ? AND state != 'restored' AND (original_path = ? OR sorted_path = ?) LIMIT 1")
          .get(projectId, source.path, source.path);
        if (other) throw new Error("An original is already organized by another project.");
        const prior = existing.find(r => r.hash === source.hash && [r.original_path, r.sorted_path].some(p => path.resolve(p).toLowerCase() === path.resolve(source.path).toLowerCase()));
        if (prior) {
          if (prior.state === "restoring") throw new Error("Finish restoring this project before sorting again.");
          if (prior.state !== "moved") await relocate(prior, false);
          continue;
        }
        const row = { project_id: projectId, selection_id: selectionId, hash: source.hash, size: source.size, original_path: path.resolve(source.path) };
        await verify(row.original_path, row);
        pending.push(row);
      }
      if (!pending.length) return [];
      const priorFolder = existing.find(row => row.selection_id === selectionId);
      const parent = priorFolder ? path.dirname(path.dirname(priorFolder.sorted_path)) : commonDirectory(pending.map(r => path.dirname(r.original_path)));
      const parentStat = await fs.stat(parent);
      for (const row of pending) {
        if ((await fs.stat(row.original_path)).dev !== parentStat.dev) {
          throw new Error("Selected originals are on different volumes. They cannot be grouped without copying.");
        }
      }
      const folder = priorFolder ? path.dirname(priorFolder.sorted_path) : path.join(parent, `Haven Selected [${selectionId}]`);
      if (!isSelectedDirectory(path.basename(folder))) throw new Error("Invalid selection folder.");
      const knownFolder = existing.some(r => path.dirname(r.sorted_path) === folder);
      try { await fs.mkdir(folder); }
      catch (error) {
        if (error.code !== "EEXIST" || !knownFolder || !(await fs.lstat(folder)).isDirectory() || (await fs.lstat(folder)).isSymbolicLink()) throw new Error("The selection folder already exists or cannot be created.", { cause: error });
      }
      const drives = db.prepare("SELECT id, root_path FROM enrolled_drives WHERE state = 'available' ORDER BY length(root_path) DESC").all();
      const insert = db.prepare("INSERT OR REPLACE INTO local_selected_originals (project_id, selection_id, hash, size, original_path, sorted_path, state, drive_id, drive_root) VALUES (?, ?, ?, ?, ?, ?, 'moving', ?, ?)");
      for (const row of pending) {
        let destination = path.join(folder, path.basename(row.original_path));
        let suffix = 0;
        while (await stat(destination) || pending.some(r => r.sorted_path?.toLowerCase() === destination.toLowerCase())) {
          suffix++;
          const ext = path.extname(row.original_path);
          destination = path.join(folder, `${path.basename(row.original_path, ext)}-${row.hash.slice(0, 8)}${suffix > 1 ? '-' + suffix : ''}${ext}`);
        }
        row.sorted_path = destination;
        const drive = drives.find(d => {
          const relative = path.relative(d.root_path, row.original_path);
          return relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
        });
        insert.run(projectId, selectionId, row.hash, row.size, row.original_path, destination, drive?.id || null, drive?.root_path || null);
        await relocate(row, false);
      }
      return pending;
    });
  }
  async function complete(projectId) {
    return exclusive(async () => {
      db.prepare("INSERT OR IGNORE INTO local_closing_projects VALUES (?)").run(projectId);
      const errors = [];
      for (const row of rows(projectId)) {
        try {
          // A planned move may have stopped before the original was moved.
          if (row.state === "moving" && await stat(row.original_path) && !(await stat(row.sorted_path))) {
            await verify(row.original_path, row); state(row, "restored"); continue;
          }
          state(row, "restoring");
          await relocate(row, true);
          await fs.rmdir(path.dirname(row.sorted_path)).catch(() => {});
        } catch (error) { errors.push(error.message); }
      }
      if (errors.length) throw new Error(`Restoration needs attention: ${errors[0]} Remaining files will stay recorded for retry.`);
      db.prepare("INSERT OR REPLACE INTO local_completed_projects VALUES (?, ?)").run(projectId, Date.now());
      db.prepare("DELETE FROM local_closing_projects WHERE project_id = ?").run(projectId);
    });
  }
  function reopen(projectId) {
    if (db.prepare("SELECT 1 FROM local_closing_projects WHERE project_id = ?").get(projectId)) throw new Error("Finish restoring originals before reopening the project.");
    db.prepare("DELETE FROM local_completed_projects WHERE project_id = ?").run(projectId);
  }
  function completed() { return db.prepare("SELECT project_id FROM local_completed_projects").all().map(r => r.project_id); }
  function closing() { return db.prepare("SELECT project_id FROM local_closing_projects").all().map(r => r.project_id); }
  function protects(filePath) {
    return Boolean(db.prepare("SELECT 1 FROM local_selected_originals WHERE state != 'restored' AND (original_path = ? OR sorted_path = ?) LIMIT 1").get(filePath, filePath));
  }
  function locate(projectId, hash, size) {
    return db.prepare("SELECT sorted_path FROM local_selected_originals WHERE project_id = ? AND hash = ? AND size = ? AND state = 'moved' LIMIT 1")
      .get(projectId, hash.toLowerCase(), size)?.sorted_path;
  }
  async function recover() {
    if (busy) return;
    return exclusive(async () => {
      const interrupted = db.prepare("SELECT * FROM local_selected_originals WHERE state IN ('moving', 'restoring')").all();
      for (const row of interrupted) {
        try { await relocate(row, row.state === "restoring"); }
        catch { /* Keep the journal entry until its drive is available or the conflict is resolved. */ }
      }
    });
  }
  function remapDrive(driveId, root) {
    const entries = db.prepare("SELECT * FROM local_selected_originals WHERE drive_id = ? AND state != 'restored'").all(driveId);
    for (const row of entries) {
      if (!row.drive_root || path.resolve(row.drive_root) === path.resolve(root)) continue;
      const remap = file => {
        const relative = path.relative(row.drive_root, file);
        if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error("A sorted original is outside its recorded drive.");
        return path.join(root, relative);
      };
      const original = remap(row.original_path), sorted = remap(row.sorted_path);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [from, to] of [[row.original_path, original], [row.sorted_path, sorted]]) {
          db.prepare("UPDATE local_media SET path = ? WHERE path = ? AND sha256 = ?").run(to, from, row.hash);
          db.prepare("UPDATE local_asset_locations SET path = ? WHERE path = ?").run(to, from);
          db.prepare("UPDATE OR IGNORE local_event_process_locations SET path = ? WHERE path = ? AND hash = ?").run(to, from, row.hash);
        }
        db.prepare("UPDATE local_selected_originals SET original_path = ?, sorted_path = ?, drive_root = ? WHERE project_id = ? AND original_path = ?")
          .run(original, sorted, root, row.project_id, row.original_path);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
  }
  function sortedForOriginal(original) {
    return db.prepare("SELECT sorted_path FROM local_selected_originals WHERE original_path = ? AND state = 'moved' LIMIT 1").get(original)?.sorted_path;
  }
  function sortedSelections() {
    return db.prepare("SELECT DISTINCT selection_id FROM local_selected_originals WHERE state = 'moved'").all().map(row => row.selection_id);
  }
  function sortedFolder(projectId, selectionId) {
    const row = db.prepare("SELECT sorted_path FROM local_selected_originals WHERE project_id = ? AND selection_id = ? AND state = 'moved' LIMIT 1").get(projectId, selectionId);
    return row && path.dirname(row.sorted_path);
  }
  async function refreshMounted(driveId) {
    const entries = db.prepare("SELECT * FROM local_selected_originals WHERE drive_id = ? AND state = 'moved'").all(driveId);
    for (const row of entries) {
      try {
        await verify(row.sorted_path, row);
        db.prepare("UPDATE local_media SET status = 'ready' WHERE path = ? AND sha256 = ? AND status = 'offline'").run(row.sorted_path, row.hash);
        db.prepare("UPDATE local_asset_locations SET state = 'current', is_current = 1, retired_at = NULL WHERE path = ?").run(row.sorted_path);
      } catch { /* Leave unavailable or changed sources offline. */ }
    }
  }
  return { sort, complete, reopen, completed, closing, protects, locate, recover, remapDrive, sortedForOriginal, sortedSelections, sortedFolder, refreshMounted, isBusy: () => busy };
}
module.exports = { createSelectedOriginals, commonDirectory, isSelectedDirectory };
