const path = require("node:path");
const sharp = require("sharp");
const { RAW_EXTENSIONS, decodeRawImage } = require("./raw-decoder.cjs");
const { locateDictionarySource } = require("./original-delivery.cjs");

function correlation(a, b) {
  let sumA = 0, sumB = 0, aa = 0, bb = 0, ab = 0;
  for (let i = 0; i < a.length; i++) {
    sumA += a[i]; sumB += b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; ab += a[i] * b[i];
  }
  const n = a.length;
  const denominator = Math.sqrt(Math.max(0, aa - sumA * sumA / n) * Math.max(0, bb - sumB * sumB / n));
  return denominator > 1e-8 ? (ab - sumA * sumB / n) / denominator : 0;
}

async function fingerprintImage(image) {
  const { data, info } = await image.greyscale().resize(48, 48, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 1) throw new Error("Unsupported preview layout.");
  const edges = [];
  for (let y = 1; y < 47; y++) for (let x = 1; x < 47; x++) {
    const i = y * 48 + x;
    edges.push(data[i + 1] - data[i - 1], data[i + 48] - data[i - 48]);
  }
  return { pixels: data, edges };
}

async function compareRawPreview(sourcePath, rawPath) {
  const decoded = await decodeRawImage(rawPath, { rawPolicy: "embedded_preferred", minimumEmbeddedLongEdge: 256, maxInputPixels: 250_000_000 });
  const rawInput = decoded.encoding === "jpeg" ? sharp(decoded.data) : sharp(decoded.data, {
    raw: { width: decoded.width, height: decoded.height, channels: decoded.channels },
  });
  const reference = await fingerprintImage(sharp(sourcePath).rotate());
  let best = { score: 0, luminance: 0, edges: 0 };
  for (const angle of [0, 90, 180, 270]) {
    const candidate = await fingerprintImage(rawInput.clone().rotate(angle));
    const luminance = correlation(reference.pixels, candidate.pixels);
    const edges = correlation(reference.edges, candidate.edges);
    const score = 0.7 * luminance + 0.3 * edges;
    if (score > best.score) best = { score, luminance, edges };
  }
  return best;
}

function chooseVisualMatch(matches) {
  const ranked = [...matches].sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best || best.luminance < 0.90 || best.edges < 0.75 || (ranked[1] && best.score - ranked[1].score < 0.04)) return null;
  return best;
}

async function findVisualRawAssociation(db, sourcePath, workspaceId, sha256File) {
  const stem = path.parse(sourcePath).name.toLocaleLowerCase();
  if (!stem) return null;
  const escape = value => value.replace(/[!%_]/g, "!$&");
  const names = [...RAW_EXTENSIONS].map(ext => stem + ext);
  const conditions = names.map(() => "(lower(l.relative_path) = ? OR lower(l.relative_path) LIKE ? ESCAPE '!')").join(" OR ");
  const args = names.flatMap(name => [name, "%/" + escape(name)]);
  const rows = db.prepare(`SELECT DISTINCT l.hash,l.size FROM locations l JOIN roots r ON r.id=l.root_id
    WHERE r.enabled=1 AND (r.workspace_id IS NULL OR r.workspace_id=?) AND l.state='available' AND (${conditions}) LIMIT 21`)
    .all(workspaceId, ...args);
  if (!rows.length || rows.length > 20) return null;
  const matches = [];
  for (const row of rows) {
    const source = await locateDictionarySource(db, row.hash, row.size, workspaceId);
    if (!source) continue;
    try {
      const verified = await sha256File(source.path);
      if (verified.sha256 !== row.hash || verified.sizeBytes !== row.size) continue;
      matches.push({ ...row, ...await compareRawPreview(sourcePath, source.path) });
    } catch { /* Unreadable RAWs remain available for review. */ }
  }
  const best = chooseVisualMatch(matches);
  return best ? { sha256: best.hash, sizeBytes: best.size } : null;
}

module.exports = { fingerprintImage, correlation, compareRawPreview, chooseVisualMatch, findVisualRawAssociation };
