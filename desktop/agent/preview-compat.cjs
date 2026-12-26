const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { isImageContext } = require("./image-context.cjs");
const { compressImage } = require("./image-processor.cjs");
const { indexCompressedImage } = require("./embedding-indexer.cjs");

const COMPAT_VARIANT_PREFIX = "preview-cache:";
const LIBRAW_PACKAGE = require(path.join(path.dirname(require.resolve("@colorhythm/libraw-wasm")), "..", "package.json"));
const DECODER_ADAPTER_VERSION = "preview-adapter-v1";

function cacheError(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizeEncoderOptions(options = {}) {
  const maxEdge = Number.isInteger(options.maxEdge) ? Math.max(256, Math.min(8192, options.maxEdge)) : 2560;
  const quality = Number.isInteger(options.quality) ? Math.max(40, Math.min(95, options.quality)) : 84;
  return { maxEdge, quality, format: "webp", encoder: "sharp-webp-v1" };
}

function previewCacheKeyFor(context, options = {}) {
  if (!isImageContext(context)) throw new TypeError("A shared image context is required to derive a preview cache key.");
  if (!context.sourceVersionId) throw cacheError("PREVIEW_CACHE_SOURCE_VERSION_REQUIRED", "A verified source version is required before looking up a shared preview.");
  return previewCacheKeyForVersion(context.sourceVersionId, context.previewSpec, options);
}

function previewCacheKeyForVersion(sourceVersionId, previewSpec, options = {}) {
  if (typeof sourceVersionId !== "string" || !sourceVersionId || !previewSpec) throw cacheError("PREVIEW_CACHE_SOURCE_VERSION_REQUIRED", "A verified source version and preview specification are required to derive a cache key.");
  const encoder = normalizeEncoderOptions(options);
  const descriptor = {
    sourceVersionId,
    previewSpecVersion: previewSpec.version,
    sourceMaxLongEdge: previewSpec.maxLongEdge,
    rawPolicy: previewSpec.rawPolicy,
    colorSpace: previewSpec.colorSpace,
    decoderProfile: {
      sharp: sharp.versions.sharp || "unknown",
      vips: sharp.versions.vips || "unknown",
      librawWasm: LIBRAW_PACKAGE.version || "unknown",
      adapter: DECODER_ADAPTER_VERSION,
    },
    ...encoder,
  };
  return crypto.createHash("sha256").update(JSON.stringify(descriptor)).digest("hex");
}

async function cachePreviewContext(context, { cache, ...options } = {}) {
  if (!isImageContext(context)) throw cacheError("IMAGE_CONTEXT_REQUIRED", "A shared image context is required to cache a preview.");
  if (!cache || typeof cache.put !== "function") throw new TypeError("A preview cache is required.");
  const encoder = normalizeEncoderOptions(options);
  const cacheKey = previewCacheKeyFor(context, encoder);
  const variantKey = `${COMPAT_VARIANT_PREFIX}${cacheKey}`;
  const resident = context.encodedVariant(variantKey);
  if (resident) return { cacheKey, artifact: resident, cacheHit: true };
  const cached = await cache.get(cacheKey);
  if (cached) {
    if (cached.format !== "webp") throw cacheError("PREVIEW_CACHE_FORMAT_INVALID", "The cached artifact is not a compatible WebP preview.");
    context.registerEncodedVariant(variantKey, cached.data, { format: "webp", width: cached.width, height: cached.height, variantKey });
    return { cacheKey, artifact: cached, cacheHit: true };
  }
  const variant = await context.variant({ maxLongEdge: encoder.maxEdge, interpolation: "lanczos3" });
  const encoded = await sharp(variant.data, {
    raw: { width: variant.width, height: variant.height, channels: 3 },
    failOn: "error",
    limitInputPixels: 60_000_000,
  }).webp({ quality: encoder.quality, effort: 4, smartSubsample: true }).toBuffer({ resolveWithObject: true });
  await context.assertSourceUnchanged();
  const artifact = await cache.put(cacheKey, encoded.data, {
    assetId: context.assetId, sourceVersionId: context.sourceVersionId, format: "webp",
    width: encoded.info.width, height: encoded.info.height, provenance: context.provenance,
  });
  context.registerEncodedVariant(variantKey, artifact.data, { format: "webp", width: artifact.width, height: artifact.height, variantKey });
  return { cacheKey, artifact, cacheHit: false };
}

async function writeCachedPreview(context, destinationPath, artifact, encoder) {
  await context.assertSourceUnchanged();
  await fs.mkdir(path.dirname(destinationPath), { recursive: true });
  const temporaryPath = path.join(path.dirname(destinationPath),
    `.${path.basename(destinationPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(temporaryPath, artifact.data, { flag: "wx" });
    await context.assertSourceUnchanged();
    await fs.rm(destinationPath, { force: true });
    await fs.rename(temporaryPath, destinationPath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
  return {
    path: destinationPath,
    buffer: artifact.data,
    encodedVariantKey: `${COMPAT_VARIANT_PREFIX}${artifact.cacheKey}`,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    width: artifact.width,
    height: artifact.height,
    mimeType: "image/webp",
    processorVersion: `shared-preview-cache-webp-${encoder.maxEdge}-q${encoder.quality}-v1`,
    provenance: artifact.provenance,
  };
}

async function compressAndCachePreview(context, destinationPath, { cache, ...options } = {}) {
  if (!isImageContext(context)) throw cacheError("IMAGE_CONTEXT_REQUIRED", "The compatibility compression adapter requires a shared image context.");
  if (!cache || typeof cache.put !== "function") throw new TypeError("A preview cache is required.");
  const encoder = normalizeEncoderOptions(options);
  const cacheKey = previewCacheKeyFor(context, encoder);
  const contextVariantKey = `${COMPAT_VARIANT_PREFIX}${cacheKey}`;
  let cacheArtifact = null;
  let result = context.encodedVariant(contextVariantKey);
  if (result) {
    result = await writeCachedPreview(context, destinationPath, {
      ...result, cacheKey, sizeBytes: result.data.byteLength,
      sha256: crypto.createHash("sha256").update(result.data).digest("hex"),
      provenance: context.provenance,
    }, encoder);
  } else {
    const cached = await cache.get(cacheKey);
    if (cached) {
      if (cached.format !== "webp") throw cacheError("PREVIEW_CACHE_FORMAT_INVALID", "The cached artifact is not a compatible WebP preview.");
      cacheArtifact = cached;
      result = await writeCachedPreview(context, destinationPath, cached, encoder);
      context.registerEncodedVariant(contextVariantKey, cached.data, {
        format: "webp", width: cached.width, height: cached.height, quality: encoder.quality, variantKey: contextVariantKey,
      });
    } else {
      result = await compressImage(context, destinationPath, encoder);
      context.registerEncodedVariant(contextVariantKey, result.buffer, {
        format: "webp", width: result.width, height: result.height, quality: encoder.quality, variantKey: contextVariantKey,
      });
    }
  }
  cacheArtifact = cacheArtifact || await cache.put(cacheKey, result.buffer, {
    assetId: context.assetId,
    sourceVersionId: context.sourceVersionId,
    format: "webp",
    width: result.width,
    height: result.height,
    provenance: result.provenance,
  });
  return { ...result, previewCacheKey: cacheKey, cacheSha256: cacheArtifact.sha256, cacheSizeBytes: cacheArtifact.sizeBytes };
}

async function indexCompatiblePreview(contextOrNull, {
  cache,
  previewCacheKey,
  maxEdge,
  quality,
  modelDirectory,
  cacheDirectory,
} = {}) {
  let contextArtifact = null;
  let cacheKey = previewCacheKey;
  if (isImageContext(contextOrNull)) {
    cacheKey = cacheKey || previewCacheKeyFor(contextOrNull, { maxEdge, quality });
    contextArtifact = contextOrNull.encodedVariant(`${COMPAT_VARIANT_PREFIX}${cacheKey}`);
    if (contextArtifact) {
      const result = await indexCompressedImage(contextOrNull, {
        modelDirectory, cacheDirectory, encodedVariantKey: `${COMPAT_VARIANT_PREFIX}${cacheKey}`,
      });
      return { ...result, previewReuse: { source: "shared_context", cacheKey, sourceDecodeRepeated: false } };
    }
  }

  if (!cache || typeof cache.withArtifact !== "function" || typeof cacheKey !== "string") {
    throw cacheError("PREVIEW_CACHE_MISS", "No shared encoded preview is available. Open the authorized source in a later job to decode and cache one.");
  }
  const result = await cache.withArtifact(cacheKey, async (artifact) => {
    if (artifact.format !== "webp") throw cacheError("PREVIEW_CACHE_FORMAT_INVALID", "The cached artifact is not a compatible WebP preview.");
    const indexed = await indexCompressedImage(artifact.data, { modelDirectory, cacheDirectory });
    return {
      ...indexed,
      previewReuse: {
        source: "encoded_preview_cache",
        cacheKey,
        sourceDecodeRepeated: false,
        encodedPreviewDecodedForConsumer: true,
      },
    };
  });
  if (!result) throw cacheError("PREVIEW_CACHE_MISS", "No encoded preview is cached for this source version. Open the authorized source in a later job to decode and cache one.");
  return result;
}

module.exports = { cachePreviewContext, compressAndCachePreview, indexCompatiblePreview, normalizeEncoderOptions, previewCacheKeyFor, previewCacheKeyForVersion };
