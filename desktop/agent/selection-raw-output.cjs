const path = require("node:path");
const { RAW_EXTENSIONS } = require("./raw-decoder.cjs");

// The selected gallery source may already be an edited raster image.
const RASTER_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".heic", ".heif", ".avif"]);
function isOriginalImageSource(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return RAW_EXTENSIONS.has(extension) || RASTER_EXTENSIONS.has(extension);
}

async function referenceConfirmedSources(sources, sha256File) {
  const references = [];
  for (const { media, path: sourcePath } of sources) {
    if (!isOriginalImageSource(sourcePath) ||
        !/^[a-f0-9]{64}$/i.test(media.sha256 || "") || !Number.isSafeInteger(Number(media.sizeBytes)) || Number(media.sizeBytes) <= 0) {
      throw new Error("A selected image has an invalid source.");
    }
    const fingerprint = await sha256File(sourcePath);
    if (fingerprint.sha256.toLowerCase() !== media.sha256.toLowerCase() || fingerprint.sizeBytes !== Number(media.sizeBytes)) {
      throw new Error("A selected image no longer matches its source.");
    }
    references.push({ hash: fingerprint.sha256.toLowerCase(), path: sourcePath });
  }
  return references;
}

module.exports = { referenceConfirmedSources, isOriginalImageSource };
