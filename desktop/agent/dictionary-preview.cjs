const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { sha256File, validateDriveMarker } = require('./catalog.cjs');
const { ImageContextFactory } = require('./image-context.cjs');
const { decodeRawImage } = require('./raw-decoder.cjs');

async function dictionaryPreview(db, hash) {
  let lastError;
  const locations = db.prepare(`SELECT l.relative_path,r.path,r.drive_id,r.drive_root,r.drive_state,r.workspace_id
    FROM locations l JOIN roots r ON r.id=l.root_id JOIN contents c ON c.hash=l.hash
    WHERE l.hash=? AND c.type='photo' AND l.state='available' AND r.state IN ('available','scanning')
    AND r.enabled=1 ORDER BY l.last_seen DESC`).all(hash);
  for (const loc of locations) {
    let context;
    try {
      if (loc.drive_id) {
        if (loc.drive_state !== 'available' || !loc.drive_root) continue;
        const marker = JSON.parse(await fs.readFile(path.join(loc.drive_root, '.haven', 'drive.json'), 'utf8'));
        if (!validateDriveMarker(marker) || marker.driveId !== loc.drive_id || marker.workspaceId !== loc.workspace_id) continue;
      }
      const root = await fs.realpath(loc.path);
      if (path.relative(path.resolve(loc.path), root) !== '') continue;
      const source = await fs.realpath(path.join(root, loc.relative_path));
      const relative = path.relative(root, source);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
      if ((await sha256File(source)).sha256 !== hash) continue;
      context = await ImageContextFactory.open({ sourcePath: source }, { maxLongEdge: 640, rawPolicy: 'embedded_preferred' }, { rawDecoder: decodeRawImage });
      const image = await context.variant({ maxLongEdge: 640 });
      const encoded = await sharp(image.data, { raw: { width: image.width, height: image.height, channels: 3 } }).webp({ quality: 76 }).toBuffer();
      await context.assertSourceUnchanged();
      return 'data:image/webp;base64,' + encoded.toString('base64');
    } catch (error) {
      lastError = error;
      // Try another verified location if this copy cannot be read or decoded.
    } finally {
      context?.release();
    }
  }
  throw new Error('No verified, readable photo location is available for preview.', { cause: lastError });
}

module.exports = { dictionaryPreview };
