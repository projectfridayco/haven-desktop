const fs = require('node:fs/promises');
const path = require('node:path');
const { sha256File, normalizeRelativePath, validateDriveMarker } = require('./catalog.cjs');
const { recordObservation, finishScan } = require('./dictionary-store.cjs');
const { readExifValues, normalizeCaptureMetadata } = require('./capture-metadata.cjs');
const { readPhotoAssociation } = require('./raw-association.cjs');
const { ASSOCIATION_VERSION } = require('./camera-metadata.cjs');
const { RAW_EXTENSIONS } = require('./raw-decoder.cjs');
const { reusableEntry } = require('./archive-sync.cjs');

const photos = new Set([...'.jpg .jpeg .png .tif .tiff .webp .heic .heif .avif'.split(' '), ...RAW_EXTENSIONS]);
const videos = new Set('.mov .mp4 .m4v .avi .mkv .mts .m2ts .mpg .mpeg .webm'.split(' '));
function mediaType(file) {
  const ext = path.extname(file).toLowerCase();
  return photos.has(ext) ? 'photo' : videos.has(ext) ? 'video' : null;
}

async function captureInfo(file) {
  if (!['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp', '.heic', '.heif', '.avif'].includes(path.extname(file).toLowerCase())) return {};
  try {
    const metadata = await require('sharp')(file, { limitInputPixels: 60000000 }).metadata();
    const capture = normalizeCaptureMetadata(readExifValues(metadata.exif));
    return { camera: capture.cameraLabel, captureDate: capture.captureTimeMs == null ? null : new Date(capture.captureTimeMs).toISOString().slice(0, 10) };
  } catch {
    return {};
  }
}

async function* walk(root) {
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === '.haven' || entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && mediaType(file)) yield file;
    }
  }
}

async function scanRoot(db, root, onProgress = () => {}) {
  const enabled = () => Boolean(db.prepare('SELECT enabled FROM roots WHERE id=?').get(root.id)?.enabled);
  if (!enabled()) return { complete: false, count: 0 };
  const lastSeen = db.prepare('SELECT max(last_seen) AS at FROM locations WHERE root_id=?').get(root.id).at || 0;
  const started = Math.max(Date.now(), lastSeen + 1);
  let count = 0;
  let total = 0;
  let lastProgress = 0;
  const progress = db.prepare('UPDATE roots SET scan_phase=?,scan_count=?,scan_total=? WHERE id=?');
  function report(phase, processed, expected, force = false) {
    const now = Date.now();
    if (!force && now - lastProgress < 250) return;
    lastProgress = now;
    progress.run(phase, processed, expected, root.id);
    onProgress(processed, expected, phase);
  }
  db.prepare("UPDATE roots SET state='scanning',error=NULL WHERE id=?").run(root.id);
  report('counting', 0, null, true);
  const lookup = db.prepare("SELECT * FROM locations WHERE root_id=? AND relative_path=? AND state!='replaced'");
  const touch = db.prepare("UPDATE locations SET last_seen=?,state='available' WHERE id=?");
  try {
    if (root.drive_id) {
      if (root.drive_state !== 'available' || !root.drive_root) throw new Error('Registered drive is offline or in conflict.');
      const marker = JSON.parse(await fs.readFile(path.join(root.drive_root, '.haven', 'drive.json'), 'utf8'));
      if (!validateDriveMarker(marker) || marker.driveId !== root.drive_id || marker.workspaceId !== root.workspace_id) {
        throw new Error('Registered drive identity does not match.');
      }
    }
    const stat = await fs.lstat(root.path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The approved folder is unavailable.');
    // Count supported media first so the UI has a denominator before processing.
    for await (const file of walk(root.path)) {
      if (!enabled()) return { complete: false, count };
      total++;
      report('counting', total, null);
    }
    report('scanning', 0, total, true);
    for await (const file of walk(root.path)) {
      if (!enabled()) return { complete: false, count };
      const relative = normalizeRelativePath(root.path, file);
      const stat = await fs.stat(file);
      const old = lookup.get(root.id, relative);
      const shared = reusableEntry(db, root, relative, stat);
      if (shared && (!old || old.hash !== shared.sha256 || old.state !== 'available')) {
        recordObservation(db, root.id, relative, shared.sha256, shared.sizeBytes, stat.mtimeMs, shared.mediaType, started,
          { captureDate: shared.captureDate, camera: shared.camera });
        if (shared.association) db.prepare('UPDATE contents SET association_json=? WHERE hash=?').run(JSON.stringify(shared.association), shared.sha256);
      } else if (old && old.size === stat.size && old.mtime === stat.mtimeMs && old.state === 'available') {
        touch.run(started, old.id);
        const indexed = db.prepare('SELECT association_json FROM contents WHERE hash=?').get(old.hash);
        let association;
        try { association = JSON.parse(indexed?.association_json || '{}'); } catch { association = {}; }
        if (association.version !== ASSOCIATION_VERSION && mediaType(file) === 'photo') {
          const keys = await readPhotoAssociation(file);
          db.prepare('UPDATE contents SET association_json=? WHERE hash=?').run(JSON.stringify(keys), old.hash);
        }
      } else {
        const fingerprint = await sha256File(file);
        const metadata = mediaType(file) === 'photo' ? await captureInfo(file) : {};
        recordObservation(db, root.id, relative, fingerprint.sha256, fingerprint.sizeBytes, stat.mtimeMs, mediaType(file), started, metadata);
        if (mediaType(file) === 'photo') {
          const keys = await readPhotoAssociation(file);
          db.prepare('UPDATE contents SET association_json=? WHERE hash=?').run(JSON.stringify(keys), fingerprint.sha256);
        }
      }
      count++;
      report('scanning', count, Math.max(total, count));
    }
    if (!enabled()) return { complete: false, count };
    finishScan(db, root.id, started, true);
    report('complete', count, count, true);
    return { complete: true, count };
  } catch (error) {
    if (!enabled()) return { complete: false, count };
    // An incomplete traversal cannot establish that unseen files were deleted.
    finishScan(db, root.id, started, false, String(error.message || 'Folder unavailable').slice(0, 300));
    report('unavailable', count, null, true);
    return { complete: false, count };
  }
}

module.exports = { mediaType, scanRoot };
