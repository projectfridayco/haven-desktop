const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

function openDictionary(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS roots (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', last_scan INTEGER, error TEXT);
    CREATE TABLE IF NOT EXISTS contents (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, type TEXT NOT NULL,
      first_seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS locations (id TEXT PRIMARY KEY, root_id TEXT NOT NULL REFERENCES roots(id),
      relative_path TEXT NOT NULL, hash TEXT NOT NULL REFERENCES contents(hash), size INTEGER NOT NULL,
      mtime REAL NOT NULL, state TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      UNIQUE(root_id, relative_path, hash));
    CREATE INDEX IF NOT EXISTS locations_hash ON locations(hash);
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, root_id TEXT NOT NULL REFERENCES roots(id),
      relative_path TEXT NOT NULL, hash TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS events_hash ON events(hash, at);
    CREATE TABLE IF NOT EXISTS project_links (hash TEXT NOT NULL REFERENCES contents(hash),
      workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, project_name TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(hash, workspace_id, project_id));`);
  const columns = new Set(db.prepare('PRAGMA table_info(roots)').all().map(column => column.name));
  for (const [name, definition] of [
    ['drive_id', 'TEXT'], ['drive_relative', 'TEXT'], ['workspace_id', 'TEXT'], ['drive_state', 'TEXT'], ['drive_root', 'TEXT'],
    ['enabled', 'INTEGER NOT NULL DEFAULT 1'], ['scan_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['scan_total', 'INTEGER'], ['scan_phase', "TEXT NOT NULL DEFAULT 'pending'"], ['cloud_drive_id', 'TEXT'],
  ]) if (!columns.has(name)) db.exec('ALTER TABLE roots ADD COLUMN ' + name + ' ' + definition);
  const contentColumns = new Set(db.prepare('PRAGMA table_info(contents)').all().map(column => column.name));
  for (const name of ['capture_date', 'camera', 'association_json']) {
    if (!contentColumns.has(name)) db.exec('ALTER TABLE contents ADD COLUMN ' + name + ' TEXT');
  }
  db.exec("CREATE INDEX IF NOT EXISTS contents_unique_id ON contents(json_extract(association_json,'$.uniqueId')); CREATE INDEX IF NOT EXISTS contents_capture_key ON contents(json_extract(association_json,'$.captureKey'));");
  db.exec(`CREATE TABLE IF NOT EXISTS archive_sync_state (drive_id TEXT PRIMARY KEY, cursor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS archive_sync_entries (drive_id TEXT NOT NULL, relative_path TEXT NOT NULL,
      revision TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(drive_id,relative_path));
    CREATE TABLE IF NOT EXISTS archive_shared_drives (id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS archive_sync_conflicts (drive_id TEXT NOT NULL, relative_path TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY(drive_id,relative_path));`);
  return db;
}

function addRoot(db, rootPath, name, drive = null) {
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO roots (id,path,name,drive_id,drive_relative,workspace_id,drive_state,drive_root) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(path) DO NOTHING')
    .run(id, rootPath, name, drive?.id || null, drive?.relative || null, drive?.workspaceId || null, drive?.state || null, drive?.root || null);
  return db.prepare('SELECT * FROM roots WHERE path=?').get(rootPath);
}

function recordObservation(db, rootId, relativePath, hash, size, mtime, type, now = Date.now(), metadata = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const old = db.prepare("SELECT * FROM locations WHERE root_id=? AND relative_path=? AND state!='replaced'").get(rootId, relativePath);
    db.prepare('INSERT OR IGNORE INTO contents (hash,size,type,first_seen,capture_date,camera) VALUES (?,?,?,?,?,?)')
      .run(hash, size, type, now, metadata.captureDate || null, metadata.camera || null);
    if (old && old.hash !== hash) {
      db.prepare('INSERT INTO events(root_id,relative_path,hash,kind,at) VALUES (?,?,?,?,?)').run(rootId, relativePath, old.hash, 'replaced', now);
      db.prepare("UPDATE locations SET state='replaced' WHERE id=?").run(old.id);
    }
    const kind = !old ? 'discovered' : old.hash !== hash ? 'created' : old.state !== 'available' ? 'restored' : null;
    db.prepare(`INSERT INTO locations VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(root_id,relative_path,hash) DO UPDATE SET
      size=excluded.size,mtime=excluded.mtime,state='available',last_seen=excluded.last_seen`)
      .run(crypto.randomUUID(), rootId, relativePath, hash, size, mtime, 'available', now, now);
    if (kind) db.prepare('INSERT INTO events(root_id,relative_path,hash,kind,at) VALUES (?,?,?,?,?)').run(rootId, relativePath, hash, kind, now);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function finishScan(db, rootId, started, complete, error = null) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (complete) {
      const missing = db.prepare("SELECT * FROM locations WHERE root_id=? AND last_seen<? AND state='available'").all(rootId, started);
      const event = db.prepare('INSERT INTO events(root_id,relative_path,hash,kind,at) VALUES (?,?,?,?,?)');
      for (const row of missing) event.run(rootId, row.relative_path, row.hash, 'missing', Date.now());
      db.prepare("UPDATE locations SET state='missing' WHERE root_id=? AND last_seen<? AND state='available'").run(rootId, started);
    }
    db.prepare('UPDATE roots SET state=?,last_scan=?,error=? WHERE id=?')
      .run(complete ? 'available' : 'unavailable', Date.now(), error, rootId);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

function searchDictionary(db, { query = '', type = '', rootId = '', assignment = '', offset = 0 } = {}) {
  const conditions = [];
  const args = [];
  if (query) {
    conditions.push("(instr(lower(l.relative_path),lower(?))>0 OR instr(c.hash,lower(?))>0 OR instr(lower(r.name),lower(?))>0 OR instr(lower(coalesce(c.camera,'')),lower(?))>0 OR instr(coalesce(c.capture_date,''),?)>0 OR EXISTS (SELECT 1 FROM project_links p WHERE p.hash=c.hash AND instr(lower(p.project_name),lower(?))>0))");
    args.push(query, query, query, query, query, query);
  }
  if (type === 'photo' || type === 'video') { conditions.push('c.type=?'); args.push(type); }
  if (rootId) { conditions.push('l.root_id=?'); args.push(rootId); }
  if (assignment === 'unassigned') conditions.push('NOT EXISTS (SELECT 1 FROM project_links p WHERE p.hash=c.hash)');
  if (assignment === 'assigned') conditions.push('EXISTS (SELECT 1 FROM project_links p WHERE p.hash=c.hash)');
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const from = ' FROM contents c JOIN locations l ON l.hash=c.hash JOIN roots r ON r.id=l.root_id';
  const total = db.prepare('SELECT count(DISTINCT c.hash) AS n' + from + where).get(...args).n;
  const hashes = db.prepare('SELECT DISTINCT c.hash,c.first_seen' + from + where + ' ORDER BY c.first_seen DESC,c.hash LIMIT 50 OFFSET ?').all(...args, Math.max(0, Math.trunc(offset) || 0));
  const locations = db.prepare('SELECT l.*,r.name AS root_name,r.state AS root_state FROM locations l JOIN roots r ON r.id=l.root_id WHERE l.hash=? ORDER BY l.last_seen DESC');
  const links = db.prepare('SELECT workspace_id,project_id,project_name FROM project_links WHERE hash=?');
  const content = db.prepare('SELECT * FROM contents WHERE hash=?');
  return { total, roots: db.prepare('SELECT * FROM roots ORDER BY name').all(), items: hashes.map(({ hash }) => ({ ...content.get(hash), locations: locations.all(hash), projects: links.all(hash) })) };
}

function dictionaryHistory(db, hash) {
  return db.prepare('SELECT e.*,r.name AS root_name FROM events e JOIN roots r ON r.id=e.root_id WHERE hash=? ORDER BY at DESC,id DESC LIMIT 200').all(hash);
}

function archiveFolders(db) {
  return db.prepare('SELECT id,name,path,enabled,state,error,last_scan,scan_count,scan_total,scan_phase,cloud_drive_id FROM roots ORDER BY name').all();
}

module.exports = { openDictionary, addRoot, recordObservation, finishScan, searchDictionary, dictionaryHistory, archiveFolders };
