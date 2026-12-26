// Keep the latest acknowledged version of each image, and mark only the
// versions selected for the current run as active.
function acknowledgeNewWorkflowBatch(database, projectId, extensions, processBatch) {
  if (!extensions.length) throw new Error("Photo extensions are required.");
  const placeholders = extensions.map(() => "?").join(", ");
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("UPDATE local_workflow_batch_media SET active = 0 WHERE project_id = ?").run(projectId);
    const result = database.prepare(
      "INSERT INTO local_workflow_batch_media (project_id, media_id, source_version_id, active)" +
      " SELECT ?, m.id, m.source_version_id, ? FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " LEFT JOIN local_workflow_batch_media b ON b.project_id = f.project_id AND b.media_id = m.id" +
      " WHERE f.project_id = ? AND f.enabled = 1 AND f.policy = 'desktop_compressed_upload'" +
      " AND m.status = 'ready' AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL" +
      " AND (b.media_id IS NULL OR b.source_version_id != m.source_version_id)" +
      ` AND m.extension IN (${placeholders})` +
      " ON CONFLICT(project_id, media_id) DO UPDATE SET source_version_id = excluded.source_version_id, active = excluded.active"
    ).run(projectId, processBatch ? 1 : 0, projectId, ...extensions);
    database.exec("COMMIT");
    return Number(result.changes);
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

module.exports = { acknowledgeNewWorkflowBatch };
