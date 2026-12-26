const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

function ensureColumn(database, table, column, definition) {
  const existing = database.prepare(`PRAGMA table_info(${table})`).all().some((entry) => entry.name === column);
  if (!existing) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function migrateProjectFolderKeys(database) {
  const tables = [
    ["watch_folders", "UNIQUE(path, project_id)"],
    ["local_media", "UNIQUE(path, folder_id)"],
  ];
  const pending = tables.map(([table, key]) => {
    const sql = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
    return /path TEXT NOT NULL UNIQUE/i.test(sql) ? { table, key, sql } : null;
  }).filter(Boolean);
  if (!pending.length) return;
  database.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;");
  try {
    for (const { table, key, sql } of pending) {
      const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").all(table);
      const definition = sql.replace(table, table + "_new")
        .replace(/path TEXT NOT NULL UNIQUE/i, "path TEXT NOT NULL")
        .replace(/\)\s*$/, ", " + key + ")");
      database.exec(definition + "; INSERT INTO " + table + "_new SELECT * FROM " + table + "; DROP TABLE " + table +
        "; ALTER TABLE " + table + "_new RENAME TO " + table + ";");
      for (const index of indexes) database.exec(index.sql);
    }
    database.exec("COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK;");
    throw error;
  } finally {
    database.exec("PRAGMA foreign_keys = ON;");
  }
}

function sourceVersionId(assetId, sha256) {
  return crypto.createHash("sha256").update(`haven-source-v1\0${assetId}\0${sha256}`).digest("hex");
}

function recordSourceVersion(database, assetId, sha256, sizeBytes, modifiedAt, verifiedAt = Date.now()) {
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) throw new Error("A verified SHA-256 fingerprint is required.");
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new Error("A valid source size is required.");
  const id = sourceVersionId(assetId, sha256.toLowerCase());
  database.prepare(
    "INSERT INTO local_source_versions (source_version_id, asset_id, sha256, size_bytes, first_verified_at, last_verified_at, modified_at)" +
    " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(asset_id, sha256) DO UPDATE SET" +
    " size_bytes = excluded.size_bytes, last_verified_at = excluded.last_verified_at, modified_at = excluded.modified_at"
  ).run(id, assetId, sha256.toLowerCase(), sizeBytes, verifiedAt, verifiedAt, modifiedAt);
  return database.prepare("SELECT source_version_id AS sourceVersionId FROM local_source_versions WHERE asset_id = ? AND sha256 = ?")
    .get(assetId, sha256.toLowerCase()).sourceVersionId;
}

function recordAssetLocation(database, { assetId, locationId, driveId, folderId, relativePath, path, state = "current", firstSeenAt, lastSeenAt }) {
  // Newly scanned media gets an asset ID before its first location is recorded.
  // Register the asset first to satisfy the location's foreign key.
  database.prepare("INSERT OR IGNORE INTO local_assets (asset_id, created_at) VALUES (?, ?)").run(assetId, firstSeenAt);
  const existing = database.prepare("SELECT path, is_current FROM local_asset_locations WHERE location_id = ?").get(locationId);
  if (existing && existing.path !== path) {
    database.prepare("UPDATE local_asset_locations SET is_current = 0, state = 'moved', retired_at = ? WHERE location_id = ?")
      .run(lastSeenAt, locationId);
    locationId = crypto.randomUUID();
  }
  database.prepare(
    "INSERT INTO local_asset_locations (location_id, asset_id, drive_id, folder_id, relative_path, path, state, is_current, first_seen_at, last_seen_at)" +
    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(location_id) DO UPDATE SET" +
    " asset_id = excluded.asset_id, drive_id = excluded.drive_id, folder_id = excluded.folder_id," +
    " relative_path = excluded.relative_path, path = excluded.path, state = excluded.state," +
    " is_current = excluded.is_current, last_seen_at = excluded.last_seen_at, retired_at = NULL"
  ).run(locationId, assetId, driveId ?? null, folderId, relativePath || "", path, state,
    state === "current" ? 1 : 0, firstSeenAt, lastSeenAt);
  return locationId;
}

function openLocalDatabase(filePath) {
  const database = new DatabaseSync(filePath);
  database.exec(
    "PRAGMA journal_mode = WAL;" +
    "PRAGMA foreign_keys = ON;" +
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS watch_folders (" +
      "id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, added_at TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1," +
      "drive_id TEXT, relative_path TEXT NOT NULL DEFAULT '', project_id TEXT, direction TEXT NOT NULL DEFAULT 'INPUT'," +
      "policy TEXT NOT NULL DEFAULT 'index_only', config_revision INTEGER NOT NULL DEFAULT 1, album_id TEXT," +
      " structure_json TEXT NOT NULL DEFAULT '{}');" +
    "CREATE TABLE IF NOT EXISTS local_workflow_runs (" +
      "project_id TEXT PRIMARY KEY, workflow_json TEXT NOT NULL, state TEXT NOT NULL," +
      "folder_id TEXT, cull_run_id TEXT, error_message TEXT, progress_done INTEGER NOT NULL DEFAULT 0," +
      "progress_total INTEGER NOT NULL DEFAULT 0, stage_index INTEGER NOT NULL DEFAULT 0," +
      "last_activity_at INTEGER, updated_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS enrolled_drives (" +
      "id TEXT PRIMARY KEY, cloud_drive_id TEXT, workspace_id TEXT NOT NULL, display_name TEXT NOT NULL," +
      "kind TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'offline', added_at TEXT NOT NULL," +
      "mount_reference TEXT);" +
    "CREATE TABLE IF NOT EXISTS local_assets (" +
      "asset_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, identity_state TEXT NOT NULL DEFAULT 'active');" +
    "CREATE TABLE IF NOT EXISTS local_source_versions (" +
      "source_version_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES local_assets(asset_id)," +
      "sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, modified_at INTEGER NOT NULL," +
      "first_verified_at INTEGER NOT NULL, last_verified_at INTEGER NOT NULL, UNIQUE(asset_id, sha256));" +
    "CREATE TABLE IF NOT EXISTS local_asset_locations (" +
      "location_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES local_assets(asset_id)," +
      "drive_id TEXT, folder_id TEXT NOT NULL, relative_path TEXT NOT NULL DEFAULT '', path TEXT NOT NULL," +
      "state TEXT NOT NULL DEFAULT 'current', is_current INTEGER NOT NULL DEFAULT 1," +
      "first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, retired_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS local_preview_cache (" +
      "cache_key TEXT PRIMARY KEY, asset_id TEXT, source_version_id TEXT NOT NULL," +
      "artifact_path TEXT NOT NULL UNIQUE, format TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL," +
      "size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, provenance_json TEXT NOT NULL," +
      "created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS local_cull_features (" +
      "source_version_id TEXT NOT NULL, input_variant_key TEXT NOT NULL, feature_key TEXT NOT NULL," +
      "feature_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(source_version_id, input_variant_key, feature_key));" +
    "CREATE TABLE IF NOT EXISTS local_cull_sources (" +
      "folder_id TEXT PRIMARY KEY REFERENCES watch_folders(id) ON DELETE CASCADE, project_id TEXT NOT NULL," +
      "album_id TEXT, created_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS local_color_sources (" +
      "folder_id TEXT PRIMARY KEY REFERENCES watch_folders(id) ON DELETE CASCADE, created_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS local_color_recipes (" +
      "asset_id TEXT NOT NULL, source_version_id TEXT NOT NULL, recipe_json TEXT NOT NULL," +
      "recipe_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'applied', updated_at INTEGER NOT NULL," +
      "PRIMARY KEY(asset_id, source_version_id));" +
    "CREATE TABLE IF NOT EXISTS local_color_derivatives (" +
      "derivative_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, source_version_id TEXT NOT NULL," +
      "output_path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL," +
      "width INTEGER NOT NULL, height INTEGER NOT NULL, recipe_hash TEXT NOT NULL, created_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS local_color_presets (" +
      "preset_id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, recipe_json TEXT NOT NULL," +
      "recipe_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS local_color_group_runs (" +
      "grouping_run_id TEXT PRIMARY KEY, collection_revision TEXT NOT NULL, algorithm_version TEXT NOT NULL," +
      "state TEXT NOT NULL, progress_total INTEGER NOT NULL DEFAULT 0, progress_done INTEGER NOT NULL DEFAULT 0," +
      "group_count INTEGER NOT NULL DEFAULT 0, error_message TEXT, created_at INTEGER NOT NULL, finished_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS local_color_lighting_features (" +
      "source_version_id TEXT NOT NULL, feature_version TEXT NOT NULL, feature_json TEXT NOT NULL," +
      "created_at INTEGER NOT NULL, PRIMARY KEY(source_version_id, feature_version));" +
    "CREATE TABLE IF NOT EXISTS local_color_lighting_groups (" +
      "group_id TEXT PRIMARY KEY, grouping_run_id TEXT NOT NULL REFERENCES local_color_group_runs(grouping_run_id) ON DELETE CASCADE," +
      "member_count INTEGER NOT NULL, feature_json TEXT NOT NULL, recipe_json TEXT, recipe_hash TEXT, created_at INTEGER NOT NULL, recipe_applied_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS local_color_lighting_members (" +
      "group_id TEXT NOT NULL REFERENCES local_color_lighting_groups(group_id) ON DELETE CASCADE," +
      "asset_id TEXT NOT NULL, source_version_id TEXT NOT NULL, member_order INTEGER NOT NULL," +
      "PRIMARY KEY(group_id, asset_id, source_version_id));" +
    "CREATE TABLE IF NOT EXISTS local_color_export_runs (" +
      "export_run_id TEXT PRIMARY KEY, state TEXT NOT NULL, recipe_json TEXT NOT NULL, output_directory TEXT NOT NULL," +
      "progress_total INTEGER NOT NULL, progress_done INTEGER NOT NULL DEFAULT 0, exported INTEGER NOT NULL DEFAULT 0," +
      "failed INTEGER NOT NULL DEFAULT 0, error_json TEXT, created_at INTEGER NOT NULL, finished_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS local_cull_runs (" +
      "cull_run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, album_id TEXT, collection_revision TEXT NOT NULL," +
      "config_json TEXT NOT NULL, config_version TEXT NOT NULL, state TEXT NOT NULL, progress_total INTEGER NOT NULL DEFAULT 0," +
      "progress_done INTEGER NOT NULL DEFAULT 0, summary_json TEXT, created_at INTEGER NOT NULL, finished_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS local_cull_recommendations (" +
      "cull_run_id TEXT NOT NULL REFERENCES local_cull_runs(cull_run_id) ON DELETE CASCADE," +
      "asset_id TEXT NOT NULL, source_version_id TEXT NOT NULL, group_id TEXT, group_kind TEXT," +
      "group_rank INTEGER, technical_score REAL, recommendation TEXT NOT NULL, reason_codes_json TEXT NOT NULL," +
      "preview_cache_key TEXT," +
      "feature_refs_json TEXT NOT NULL, PRIMARY KEY(cull_run_id, asset_id));" +
    "CREATE TABLE IF NOT EXISTS local_cull_decisions (" +
      "project_id TEXT NOT NULL, album_id TEXT NOT NULL DEFAULT '', asset_id TEXT NOT NULL," +
      "decision TEXT NOT NULL CHECK(decision IN ('keep', 'exclude', 'unset')), updated_at INTEGER NOT NULL," +
      "PRIMARY KEY(project_id, album_id, asset_id));" +
    "CREATE TABLE IF NOT EXISTS local_cull_group_overrides (" +
      "project_id TEXT NOT NULL, album_id TEXT NOT NULL DEFAULT '', group_id TEXT NOT NULL," +
      "action TEXT NOT NULL CHECK(action IN ('ignore')), updated_at INTEGER NOT NULL," +
      "PRIMARY KEY(project_id, album_id, group_id));" +
    "CREATE TABLE IF NOT EXISTS local_media (" +
      "id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, folder_id TEXT NOT NULL REFERENCES watch_folders(id) ON DELETE CASCADE," +
      "file_name TEXT NOT NULL, extension TEXT NOT NULL, size_bytes INTEGER NOT NULL, modified_at INTEGER NOT NULL," +
      "first_seen_at INTEGER NOT NULL, status TEXT NOT NULL, last_seen_at INTEGER NOT NULL," +
      "drive_id TEXT, relative_path TEXT NOT NULL DEFAULT '', sha256 TEXT, hashed_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS local_media_embeddings (" +
      "media_id TEXT NOT NULL REFERENCES local_media(id) ON DELETE CASCADE, kind TEXT NOT NULL," +
      "face_number INTEGER NOT NULL DEFAULT -1, model_id TEXT NOT NULL, model_version TEXT NOT NULL," +
      "dimensions INTEGER NOT NULL, vector_json TEXT NOT NULL, updated_at INTEGER NOT NULL," +
      "PRIMARY KEY(media_id, kind, face_number));" +
    "CREATE INDEX IF NOT EXISTS local_media_status_seen ON local_media(status, last_seen_at DESC);"
  );
  // The replacement unique key needs this column on older catalogues.
  ensureColumn(database, "watch_folders", "project_id", "TEXT");
  migrateProjectFolderKeys(database);
  ensureColumn(database, "watch_folders", "drive_id", "TEXT");
  ensureColumn(database, "watch_folders", "relative_path", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(database, "watch_folders", "project_id", "TEXT");
  ensureColumn(database, "watch_folders", "direction", "TEXT NOT NULL DEFAULT 'INPUT'");
  ensureColumn(database, "watch_folders", "policy", "TEXT NOT NULL DEFAULT 'index_only'");
  ensureColumn(database, "watch_folders", "config_revision", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(database, "watch_folders", "album_id", "TEXT");
  ensureColumn(database, "watch_folders", "cloud_watch_id", "TEXT");
  ensureColumn(database, "watch_folders", "local_folder_key", "TEXT");
  ensureColumn(database, "local_workflow_runs", "progress_done", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_workflow_runs", "progress_total", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_workflow_runs", "stage_index", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_workflow_runs", "last_activity_at", "INTEGER");
  ensureColumn(database, "local_workflow_runs", "batch_initialized", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_workflow_runs", "batch_reprocess", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_media", "replace_existing", "INTEGER NOT NULL DEFAULT 0");
  database.exec("CREATE TABLE IF NOT EXISTS local_workflow_batch_media (" +
    "project_id TEXT NOT NULL, media_id TEXT NOT NULL, source_version_id TEXT NOT NULL," +
    "PRIMARY KEY(project_id, media_id))");
  ensureColumn(database, "local_workflow_batch_media", "active", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(database, "watch_folders", "structure_json", "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(database, "watch_folders", "directory_scan_initialized", "INTEGER NOT NULL DEFAULT 0");
  database.exec("CREATE TABLE IF NOT EXISTS local_watch_directories (" +
    "folder_id TEXT NOT NULL REFERENCES watch_folders(id) ON DELETE CASCADE," +
    "relative_path TEXT NOT NULL COLLATE NOCASE, pending INTEGER NOT NULL DEFAULT 0," +
    "PRIMARY KEY(folder_id, relative_path))");
  ensureColumn(database, "local_color_sources", "project_id", "TEXT");
  ensureColumn(database, "local_color_group_runs", "project_id", "TEXT");
  ensureColumn(database, "local_color_export_runs", "project_id", "TEXT");
  ensureColumn(database, "enrolled_drives", "mount_reference", "TEXT");
  ensureColumn(database, "local_media", "drive_id", "TEXT");
  ensureColumn(database, "local_media", "relative_path", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(database, "local_media", "sha256", "TEXT");
  ensureColumn(database, "local_media", "hashed_at", "INTEGER");
  ensureColumn(database, "local_media", "asset_id", "TEXT");
  ensureColumn(database, "local_media", "source_version_id", "TEXT");
  ensureColumn(database, "local_media", "location_id", "TEXT");
  ensureColumn(database, "local_media", "identity_pending", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_media", "source_validation_required", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_media", "processing_status", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(database, "local_media", "embedding_status", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(database, "local_media", "embedding_attempts", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_media", "embedding_next_retry_at", "INTEGER");
  ensureColumn(database, "local_media", "upload_status", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(database, "local_media", "upload_attempts", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "local_media", "upload_next_retry_at", "INTEGER");
  ensureColumn(database, "local_media", "cloud_media_file_id", "TEXT");
  ensureColumn(database, "local_media", "cloud_media_item_id", "TEXT");
  ensureColumn(database, "local_media", "uploaded_at", "INTEGER");
  ensureColumn(database, "local_media", "derivative_path", "TEXT");
  ensureColumn(database, "local_media", "derivative_sha256", "TEXT");
  ensureColumn(database, "local_media", "derivative_size_bytes", "INTEGER");
  ensureColumn(database, "local_media", "derivative_width", "INTEGER");
  ensureColumn(database, "local_media", "derivative_height", "INTEGER");
  ensureColumn(database, "local_media", "preview_provenance_json", "TEXT");
  ensureColumn(database, "local_media", "processing_error", "TEXT");
  ensureColumn(database, "local_cull_recommendations", "preview_cache_key", "TEXT");
  database.exec(
    "CREATE INDEX IF NOT EXISTS local_media_sha256 ON local_media(sha256);" +
    "CREATE INDEX IF NOT EXISTS local_media_processing ON local_media(processing_status, status);" +
    "CREATE INDEX IF NOT EXISTS local_media_upload ON local_media(upload_status, status);" +
    "UPDATE local_media SET processing_status = 'pending' WHERE processing_status = 'processing';" +
    "UPDATE local_media SET embedding_status = 'pending' WHERE embedding_status = 'processing';" +
    "UPDATE local_media SET embedding_status = 'pending', embedding_attempts = 0, embedding_next_retry_at = NULL, processing_error = NULL" +
      " WHERE embedding_status IN ('retry', 'failed') AND processing_error LIKE '%Missing the following inputs:%input_ids%attention_mask%';" +
    "UPDATE local_media SET upload_status = 'retry' WHERE upload_status = 'uploading';" +
    "UPDATE local_media SET upload_status = 'pending', upload_attempts = 0, upload_next_retry_at = NULL, processing_error = NULL" +
      " WHERE upload_status = 'retry' AND cloud_media_file_id IS NOT NULL AND processing_error = 'Haven Cloud returned 500.';"
  );
  database.exec("BEGIN IMMEDIATE");
  try {
    const rows = database.prepare("SELECT id, path, folder_id, drive_id, relative_path, first_seen_at, last_seen_at, status, sha256, hashed_at, size_bytes, modified_at, asset_id, location_id FROM local_media").all();
    const insertAsset = database.prepare("INSERT OR IGNORE INTO local_assets (asset_id, created_at) VALUES (?, ?)");
    const updateMedia = database.prepare("UPDATE local_media SET asset_id = ?, location_id = ? WHERE id = ?");
    for (const row of rows) {
      const assetId = row.asset_id || crypto.randomUUID();
      const locationId = row.location_id || crypto.createHash("sha256").update(`haven-location-v1\0${row.id}`).digest("hex");
      insertAsset.run(assetId, row.first_seen_at);
      updateMedia.run(assetId, locationId, row.id);
      database.prepare(
        "INSERT OR IGNORE INTO local_asset_locations (location_id, asset_id, drive_id, folder_id, relative_path, path, state, is_current, first_seen_at, last_seen_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(locationId, assetId, row.drive_id, row.folder_id, row.relative_path || "", row.path,
        row.status === "missing" ? "missing" : row.status === "offline" ? "offline" : "current",
        row.status === "missing" ? 0 : 1, row.first_seen_at, row.last_seen_at);
      if (row.sha256) {
        const versionId = sourceVersionId(assetId, row.sha256.toLowerCase());
        database.prepare(
          "INSERT OR IGNORE INTO local_source_versions (source_version_id, asset_id, sha256, size_bytes, modified_at, first_verified_at, last_verified_at)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run(versionId, assetId, row.sha256.toLowerCase(), row.size_bytes, row.modified_at, row.hashed_at || row.last_seen_at, row.hashed_at || row.last_seen_at);
        database.prepare("UPDATE local_media SET source_version_id = ? WHERE id = ?").run(versionId, row.id);
      }
    }
    database.exec(
      "CREATE INDEX IF NOT EXISTS local_source_versions_sha256 ON local_source_versions(sha256);" +
      "CREATE INDEX IF NOT EXISTS local_asset_locations_asset ON local_asset_locations(asset_id, is_current);" +
      "CREATE INDEX IF NOT EXISTS local_preview_cache_lru ON local_preview_cache(last_accessed_at);" +
      "CREATE INDEX IF NOT EXISTS local_cull_features_key ON local_cull_features(feature_key, input_variant_key);" +
      "CREATE INDEX IF NOT EXISTS local_cull_sources_collection ON local_cull_sources(project_id, album_id);" +
      "CREATE INDEX IF NOT EXISTS local_color_recipes_asset ON local_color_recipes(asset_id, updated_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_color_derivatives_asset ON local_color_derivatives(asset_id, source_version_id, created_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_color_group_runs_latest ON local_color_group_runs(created_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_color_group_runs_project ON local_color_group_runs(project_id, created_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_color_groups_run ON local_color_lighting_groups(grouping_run_id, created_at);" +
      "CREATE INDEX IF NOT EXISTS local_color_group_members_asset ON local_color_lighting_members(asset_id, source_version_id);" +
      "CREATE INDEX IF NOT EXISTS local_color_export_runs_latest ON local_color_export_runs(created_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_color_export_runs_project ON local_color_export_runs(project_id, created_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_cull_runs_collection ON local_cull_runs(project_id, album_id, created_at DESC);" +
      "CREATE INDEX IF NOT EXISTS local_cull_recommendations_asset ON local_cull_recommendations(asset_id, source_version_id);" +
      "CREATE INDEX IF NOT EXISTS local_media_asset_id ON local_media(asset_id);" +
      "CREATE INDEX IF NOT EXISTS local_media_identity_pending ON local_media(identity_pending, status);" +
      "CREATE INDEX IF NOT EXISTS local_media_source_validation ON local_media(source_validation_required, status);" +
      "DROP INDEX IF EXISTS local_asset_locations_current_path;" +
      "CREATE UNIQUE INDEX IF NOT EXISTS local_asset_locations_current_folder_path ON local_asset_locations(path, folder_id) WHERE is_current = 1;" +
      "PRAGMA user_version = 14;" +
      "COMMIT;"
    );
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return database;
}

module.exports = { openLocalDatabase, recordAssetLocation, recordSourceVersion };
