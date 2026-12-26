const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { decodeRawImage, RAW_EXTENSIONS, MAX_INPUT_PIXELS } = require("./raw-decoder.cjs");
const { correctRgb, normalizeRecipe } = require("./color-engine.cjs");
const { sha256File } = require("./catalog.cjs");

// The snapshot belongs to the uploaded derivative, never the current local recipe.
async function renderPublishedOriginal(sourcePath, snapshot, directory) {
  if (!snapshot || snapshot.version !== 1 || !["source", "render"].includes(snapshot.kind)) {
    throw new Error("The published edit snapshot is unavailable. Republish this photo to enable original delivery.");
  }
  const raw = RAW_EXTENSIONS.has(path.extname(sourcePath).toLowerCase());
  await fs.mkdir(directory, { recursive: true });
  if (snapshot.kind === "source") {
    if (raw || snapshot.adjustments) throw new Error("A camera RAW cannot be delivered as a published image.");
    const extension = path.extname(sourcePath).toLowerCase();
    if (extension === ".jpg" || extension === ".jpeg") {
      const destination = path.join(directory, "original.jpg");
      await fs.copyFile(sourcePath, destination);
      return { path: destination, extension: "jpg", mimeType: "image/jpeg", ...await sha256File(destination) };
    }
  }
  let input;
  if (raw) {
    const decoded = await decodeRawImage(sourcePath, { fullSize: true, rawPolicy: "rendered_required" });
    input = sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: decoded.channels }, limitInputPixels: MAX_INPUT_PIXELS });
  } else {
    input = sharp(sourcePath, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS }).rotate();
  }
  const pixels = await input.toColourspace("srgb").flatten({ background: "white" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (pixels.info.channels !== 3) throw new Error("The full-resolution image is not RGB.");
  let data = pixels.data;
  if (snapshot.adjustments) {
    const recipe = normalizeRecipe({ mode: "manual", adjustments: snapshot.adjustments });
    data = correctRgb({ data, width: pixels.info.width, height: pixels.info.height }, recipe.adjustments);
  }
  const destination = path.join(directory, "original.jpg");
  await sharp(data, { raw: { width: pixels.info.width, height: pixels.info.height, channels: 3 }, limitInputPixels: MAX_INPUT_PIXELS })
    .jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toFile(destination);
  return { path: destination, extension: "jpg", mimeType: "image/jpeg", ...await sha256File(destination) };
}

module.exports = { renderPublishedOriginal };
