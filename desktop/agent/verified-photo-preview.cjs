const sharp = require("sharp");
const { sha256File } = require("./catalog.cjs");
const { ImageContextFactory } = require("./image-context.cjs");
const { decodeRawImage } = require("./raw-decoder.cjs");

async function verifiedPhotoPreview(filePath, hash, size) {
  const fingerprint = await sha256File(filePath);
  if (fingerprint.sha256.toLowerCase() !== hash || fingerprint.sizeBytes !== size) {
    throw new Error("This source has changed since it was indexed.");
  }
  const context = await ImageContextFactory.open({ sourcePath: filePath },
    { maxLongEdge: 640, rawPolicy: "embedded_preferred" }, { rawDecoder: decodeRawImage });
  try {
    const image = await context.variant({ maxLongEdge: 640 });
    const encoded = await sharp(image.data, { raw: { width: image.width, height: image.height, channels: 3 } })
      .webp({ quality: 76 }).toBuffer();
    await context.assertSourceUnchanged();
    return "data:image/webp;base64," + encoded.toString("base64");
  } finally { context.release(); }
}

module.exports = { verifiedPhotoPreview };
