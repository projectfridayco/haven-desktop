const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { sha256File } = require("./catalog.cjs");
const { MAX_INPUT_PIXELS, RAW_EXTENSIONS, decodeRawImage, processingError } = require("./raw-decoder.cjs");
const { ImageContextFactory, SUPPORTED_FORMATS, isImageContext } = require("./image-context.cjs");

async function compressImage(sourceOrContext, destinationPath, options = {}) {
  const sourcePath = isImageContext(sourceOrContext) ? sourceOrContext.sourcePath : sourceOrContext;
  const extension = path.extname(sourcePath).toLowerCase();
  const isRaw = RAW_EXTENSIONS.has(extension);
  const maxEdge = Number.isInteger(options.maxEdge) ? Math.max(256, Math.min(8192, options.maxEdge)) : 1600;
  const quality = Number.isInteger(options.quality) ? Math.max(40, Math.min(95, options.quality)) : 82;
  const contextOwned = !isImageContext(sourceOrContext);
  let context = sourceOrContext;
  let temporaryPath;

  try {
    if (contextOwned) {
      context = await ImageContextFactory.open({ sourcePath }, {
        maxLongEdge: maxEdge,
        rawPolicy: options.rawPolicy || "rendered_required",
        minimumEmbeddedLongEdge: options.minimumEmbeddedLongEdge,
        version: "preview-v1",
      }, {
        rawDecoder: options.rawDecoder || decodeRawImage,
        maxInputPixels: options.maxInputPixels || MAX_INPUT_PIXELS,
      });
    }
    if (!isImageContext(context)) throw processingError("IMAGE_CONTEXT_REQUIRED", "Image compression requires a shared image context.");

    const image = await context.master();
    const outputImage = image.width > maxEdge || image.height > maxEdge
      ? await context.variant({ maxLongEdge: maxEdge, interpolation: "lanczos3", inputVariantKey: image.variantKey })
      : image;
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    temporaryPath = path.join(
      path.dirname(destinationPath),
      `.${path.basename(destinationPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    );

    const encoded = await sharp(outputImage.data, {
      raw: { width: outputImage.width, height: outputImage.height, channels: 3 },
      failOn: "error",
      limitInputPixels: options.maxInputPixels || MAX_INPUT_PIXELS,
    }).webp({ quality, effort: 4, smartSubsample: true }).toBuffer({ resolveWithObject: true });
    await fs.writeFile(temporaryPath, encoded.data, { flag: "wx" });
    await context.assertSourceUnchanged();
    await fs.rm(destinationPath, { force: true });
    await fs.rename(temporaryPath, destinationPath);
    temporaryPath = null;

    const output = await sha256File(destinationPath);
    const artifactKey = `compressed-upload:webp:${maxEdge}:q${quality}:sharp-v1`;
    context.registerEncodedVariant(artifactKey, encoded.data, {
      format: "webp",
      width: encoded.info.width,
      height: encoded.info.height,
      quality,
      variantKey: artifactKey,
    });
    return {
      path: destinationPath,
      buffer: encoded.data,
      encodedVariantKey: artifactKey,
      sha256: output.sha256,
      sizeBytes: output.sizeBytes,
      width: encoded.info.width,
      height: encoded.info.height,
      mimeType: "image/webp",
      processorVersion: isRaw ? "libraw-wasm-sharp-webp-1600-q82-shared-preview-v1" : "sharp-webp-1600-q82-shared-preview-v1",
      provenance: context.provenance,
    };
  } catch (error) {
    if (temporaryPath) await fs.rm(temporaryPath, { force: true }).catch(() => {});
    if (error?.code) throw error;
    throw processingError("IMAGE_PROCESSING_FAILED", `Image compression failed: ${error.message || "unknown decoder error"}`);
  } finally {
    if (contextOwned && context) context.release();
  }
}

module.exports = { MAX_INPUT_PIXELS, RAW_EXTENSIONS, SUPPORTED_FORMATS, compressImage, decodeRawImage };
