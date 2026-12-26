const fs = require("node:fs/promises");
const path = require("node:path");
const { readExifValues } = require("./capture-metadata.cjs");
const { RAW_EXTENSIONS } = require("./raw-decoder.cjs");
const { ASSOCIATION_VERSION, readCameraAssociation } = require("./camera-metadata.cjs");

// Read metadata blocks without developing the RAW. CR3 stores TIFF data in CMT boxes.
function rawExif(bytes) {
  const blocks = [];
  if (["II", "MM"].includes(bytes.subarray(0, 2).toString("ascii"))) blocks.push(bytes);
  for (const tag of ["CMT1", "CMT2", "Exif\0\0"]) {
    let offset = 0;
    while ((offset = bytes.indexOf(Buffer.from(tag, "ascii"), offset)) !== -1) {
      const start = offset + tag.length;
      if (["II", "MM"].includes(bytes.subarray(start, start + 2).toString("ascii"))) blocks.push(bytes.subarray(start));
      offset = start;
    }
  }
  const result = {};
  for (const block of blocks) {
    const exif = readExifValues(block);
    for (const [key, value] of Object.entries(exif)) if (value && !result[key]) result[key] = value;
  }
  return result;
}

function associationKeys(exif = {}) {
  const unique = typeof exif.imageUniqueId === "string" ? exif.imageUniqueId.trim().toLowerCase() : "";
  const serial = typeof exif.serial === "string" ? exif.serial.trim().toLowerCase() : "";
  const capture = exif.capture;
  const time = capture?.precision === "subsecond" && Number.isFinite(capture.timestampMs)
    ? capture.timestampMs + (capture.offsetMinutes || 0) * 60000 : null;
  return { uniqueId: /^[a-f0-9]{32}$/.test(unique) && !/^0+$/.test(unique) ? unique : null,
    captureKey: serial && !/^(?:0+|unknown|none|n\/a)$/.test(serial) && time !== null ? `${serial}:${time}` : null,
    offsetMinutes: Number.isFinite(capture?.offsetMinutes) ? capture.offsetMinutes : null };
}

async function readLegacyPhotoAssociation(file) {
  const ext = path.extname(file).toLowerCase();
  try {
    if (RAW_EXTENSIONS.has(ext)) {
      const handle = await fs.open(file, "r");
      try {
        for (const limit of [256 * 1024, 4 * 1024 * 1024]) {
          const buffer = Buffer.alloc(limit);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const keys = associationKeys(rawExif(buffer.subarray(0, bytesRead)));
          if (keys.uniqueId || keys.captureKey || bytesRead < limit) return keys;
        }
        return { uniqueId: null, captureKey: null };
      } finally { await handle.close(); }
    }
    if ([".jpg", ".jpeg"].includes(ext)) {
      const metadata = await require("sharp")(file).metadata();
      return associationKeys(readExifValues(metadata.exif));
    }
  } catch { /* Unreadable metadata cannot establish an association. */ }
  return { uniqueId: null, captureKey: null };
}

async function readPhotoAssociation(file) {
  const ext = path.extname(file).toLowerCase();
  if (!RAW_EXTENSIONS.has(ext) && ![".jpg", ".jpeg"].includes(ext)) {
    return { version: ASSOCIATION_VERSION, uniqueId: null, captureKey: null, captureKeys: [], offsetMinutes: null };
  }
  let expanded;
  try { expanded = await readCameraAssociation(file); } catch { /* Try the standard EXIF reader. */ }
  if (expanded?.uniqueId || expanded?.captureKeys.length) return expanded;
  const legacy = await readLegacyPhotoAssociation(file);
  return { ...legacy, version: expanded ? ASSOCIATION_VERSION : 1,
    captureKeys: legacy.captureKey ? [legacy.captureKey] : [] };
}

function captureKeysFor(keys) {
  return [...new Set([keys?.captureKey, ...(keys?.captureKeys || [])].filter(Boolean))];
}

function findRawAssociation(db, keys, workspaceId) {
  if (!keys?.uniqueId && !keys?.captureKey) return null;
  const captureKeys = captureKeysFor(keys);
  const placeholders = captureKeys.map(() => "?").join(", ") || "NULL";
  const rows = db.prepare(`SELECT DISTINCT c.hash,c.size,c.association_json,l.relative_path FROM contents c
    JOIN locations l ON l.hash=c.hash JOIN roots r ON r.id=l.root_id
    WHERE r.enabled=1 AND (r.workspace_id IS NULL OR r.workspace_id=?) AND l.state IN ('available','missing')
    AND (json_extract(c.association_json,'$.uniqueId')=? OR json_extract(c.association_json,'$.captureKey') IN (${placeholders})
      OR EXISTS (SELECT 1 FROM json_each(c.association_json,'$.captureKeys') k WHERE k.value IN (${placeholders})))`)
    .all(workspaceId, keys.uniqueId || "", ...captureKeys, ...captureKeys);
  const candidates = rows.filter(row => RAW_EXTENSIONS.has(path.extname(row.relative_path).toLowerCase()));
  const matches = candidates.filter(row => {
    const candidate = JSON.parse(row.association_json || "{}");
    if (keys.offsetMinutes != null && candidate.offsetMinutes != null && keys.offsetMinutes !== candidate.offsetMinutes) return false;
    const candidateKeys = captureKeysFor(candidate);
    const sameCapture = captureKeys.some(key => candidateKeys.includes(key));
    return (keys.uniqueId && candidate.uniqueId === keys.uniqueId && (!captureKeys.length || !candidateKeys.length || sameCapture)) ||
      (sameCapture && (!keys.uniqueId || !candidate.uniqueId || keys.uniqueId === candidate.uniqueId));
  });
  const distinct = new Map(matches.map(row => [row.hash, row]));
  if (distinct.size !== 1) return null;
  const row = [...distinct.values()][0];
  return { sha256: row.hash, sizeBytes: row.size };
}

module.exports = { rawExif, associationKeys, readPhotoAssociation, findRawAssociation };
