const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { MAX_INPUT_PIXELS, RAW_EXTENSIONS, decodeRawImage, processingError } = require("./raw-decoder.cjs");
const { normalizeCaptureMetadata, readExifValues } = require("./capture-metadata.cjs");
const { decodeGate } = require("./adaptive-workers.cjs");

const SUPPORTED_FORMATS = new Set(["jpeg", "png", "webp", "tiff", "heif", "avif"]);
const CONTEXT_MARKER = Symbol.for("haven.image-context.v1");
const DEFAULT_PREVIEW_SPEC = Object.freeze({
  maxLongEdge: 2560,
  rawPolicy: "rendered_required",
  minimumEmbeddedLongEdge: 1600,
  colorSpace: "sRGB",
  version: "preview-v1",
});
const INTERPOLATION = Object.freeze({
  nearest: "nearest",
  cubic: "cubic",
  mitchell: "mitchell",
  lanczos3: "lanczos3",
});

const MAX_VARIANTS_PER_CONTEXT = 8;
const MAX_FEATURES_PER_CONTEXT = 32;
const MAX_ENCODED_VARIANTS_PER_CONTEXT = 4;

function withDecodeSlot(task) {
  return decodeGate.run(task);
}

function statChanged(before, after) {
  return before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
    (before.ino !== undefined && after.ino !== undefined && before.ino !== after.ino);
}

function normalizePreviewSpec(spec = {}) {
  const maxLongEdge = Number.isInteger(spec.maxLongEdge) ? Math.max(256, Math.min(8192, spec.maxLongEdge)) : DEFAULT_PREVIEW_SPEC.maxLongEdge;
  const rawPolicy = typeof spec.rawPolicy === "string" ? spec.rawPolicy : DEFAULT_PREVIEW_SPEC.rawPolicy;
  if (!["rendered_required", "embedded_preferred"].includes(rawPolicy)) {
    throw processingError("RAW_POLICY_UNSUPPORTED", `Unsupported RAW preview policy: ${rawPolicy}`);
  }
  const minimumEmbeddedLongEdge = Number.isInteger(spec.minimumEmbeddedLongEdge)
    ? Math.max(1, Math.min(8192, spec.minimumEmbeddedLongEdge))
    : DEFAULT_PREVIEW_SPEC.minimumEmbeddedLongEdge;
  const colorSpace = typeof spec.colorSpace === "string" ? spec.colorSpace : DEFAULT_PREVIEW_SPEC.colorSpace;
  const version = typeof spec.version === "string" ? spec.version : DEFAULT_PREVIEW_SPEC.version;
  if (colorSpace.toLowerCase() !== "srgb") throw processingError("COLOR_SPACE_UNSUPPORTED", "The shared preview context currently emits sRGB only.");
  return Object.freeze({ maxLongEdge, rawPolicy, minimumEmbeddedLongEdge, colorSpace, version });
}

function normalizeResizeSpec(spec = {}) {
  const maxLongEdge = Number.isInteger(spec.maxLongEdge) ? Math.max(32, Math.min(8192, spec.maxLongEdge)) : 1024;
  const interpolation = INTERPOLATION[spec.interpolation] ? spec.interpolation : "lanczos3";
  const fit = spec.fit === "contain" ? "contain" : "inside";
  return Object.freeze({
    maxLongEdge,
    interpolation,
    fit,
    layout: "RGB",
    normalization: spec.normalization || "orientation-srgb-v1",
    inputVariantKey: spec.inputVariantKey || "master",
  });
}

function specKey(spec) {
  const canonicalize = (value) => Array.isArray(value)
    ? value.map(canonicalize)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
      : value;
  return JSON.stringify(canonicalize(spec));
}

function rememberBounded(map, key, value, maxEntries) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

class ImageContext {
  constructor(assetRef, previewSpec, sourcePath, beforeStat, options) {
    this[CONTEXT_MARKER] = true;
    this.assetId = assetRef.assetId || assetRef.asset_id || null;
    this.sourceVersionId = assetRef.sourceVersionId || assetRef.source_version_id || null;
    this.sourcePath = sourcePath;
    this.previewSpec = previewSpec;
    this._beforeStat = beforeStat;
    this._options = options;
    this._masterPromise = null;
    this._masterImage = null;
    this.provenance = null;
    this.sourceMetadata = null;
    this._variants = new Map();
    this._features = new Map();
    this._encodedVariants = new Map();
    this._released = false;
    this.decodeCount = 0;
    this.metrics = {
      masterRequests: 0, decodeRuns: 0, decodeDurationMs: 0,
      variantHits: 0, variantMisses: 0, featureHits: 0, featureMisses: 0,
      encodedBytesRegistered: 0, masterBytes: 0, variantBytesCreated: 0,
    };
  }

  async master() {
    this._assertOpen();
    this.metrics.masterRequests++;
    if (!this._masterPromise) {
      const startedAt = Date.now();
      this.metrics.decodeRuns++;
      const pending = withDecodeSlot(() => decodeContext(this));
      this._masterPromise = pending.then((decoded) => {
        if (this._released) throw processingError("IMAGE_CONTEXT_RELEASED", "The image context was released while decoding.");
        this.provenance = Object.freeze({
          assetId: this.assetId,
          sourceVersionId: this.sourceVersionId,
          previewSpecVersion: this.previewSpec.version,
          requestedMaxLongEdge: this.previewSpec.maxLongEdge,
          ...decoded.provenance,
        });
        this.sourceMetadata = Object.freeze(decoded.sourceMetadata);
        this._masterImage = Object.freeze({
          data: decoded.data,
          width: decoded.width,
          height: decoded.height,
          channels: 3,
          layout: "RGB",
          colorSpace: "sRGB",
          variantKey: `master:${this.previewSpec.version}:${this.previewSpec.maxLongEdge}`,
        });
        this.decodeCount = 1;
        this.metrics.decodeDurationMs += Date.now() - startedAt;
        this.metrics.masterBytes = decoded.data.byteLength;
        return this._masterImage;
      });
      this._masterPromise.catch(() => {
        this.metrics.decodeDurationMs += Date.now() - startedAt;
        if (this._masterImage === null) this._masterPromise = null;
      });
    }
    return this._masterPromise;
  }

  async variant(spec = {}) {
    this._assertOpen();
    const normalized = normalizeResizeSpec(spec);
    const key = specKey(normalized);
    if (this._variants.has(key)) this.metrics.variantHits++;
    else this.metrics.variantMisses++;
    if (!this._variants.has(key)) {
      const pending = (async () => {
        const master = await this.master();
        if (normalized.maxLongEdge >= Math.max(master.width, master.height)) return master;
        const resized = await sharp(master.data, {
          raw: { width: master.width, height: master.height, channels: master.channels },
          failOn: "error",
          limitInputPixels: MAX_INPUT_PIXELS,
        }).resize({
          width: normalized.maxLongEdge,
          height: normalized.maxLongEdge,
          fit: normalized.fit,
          withoutEnlargement: true,
          kernel: normalized.interpolation,
        }).raw().toBuffer({ resolveWithObject: true });
        if (resized.info.channels !== 3) throw processingError("IMAGE_LAYOUT_INVALID", "The resized preview is not RGB.");
        const variant = Object.freeze({
          data: resized.data,
          width: resized.info.width,
          height: resized.info.height,
          channels: 3,
          layout: "RGB",
          colorSpace: "sRGB",
          variantKey: `variant:${key}`,
        });
        this.metrics.variantBytesCreated += variant.data.byteLength;
        return variant;
      })();
      rememberBounded(this._variants, key, pending, MAX_VARIANTS_PER_CONTEXT);
      pending.catch(() => {
        if (this._variants.get(key) === pending) this._variants.delete(key);
      });
    }
    return this._variants.get(key);
  }

  async feature(spec, compute) {
    this._assertOpen();
    if (typeof compute !== "function") throw new TypeError("A feature compute function is required.");
    const key = typeof spec === "string" ? spec : specKey(spec || {});
    if (this._features.has(key)) this.metrics.featureHits++;
    else this.metrics.featureMisses++;
    if (!this._features.has(key)) {
      const pending = Promise.resolve().then(() => compute(this));
      rememberBounded(this._features, key, pending, MAX_FEATURES_PER_CONTEXT);
      pending.catch(() => {
        if (this._features.get(key) === pending) this._features.delete(key);
      });
    }
    return this._features.get(key);
  }

  registerEncodedVariant(key, data, metadata = {}) {
    this._assertOpen();
    if (typeof key !== "string" || !key || !Buffer.isBuffer(data)) throw new TypeError("An encoded variant key and Buffer are required.");
    const artifact = Object.freeze({ data, ...metadata });
    const previous = this._encodedVariants.get(key);
    if (previous) this.metrics.encodedBytesRegistered -= previous.data.byteLength;
    this.metrics.encodedBytesRegistered += data.byteLength;
    rememberBounded(this._encodedVariants, key, artifact, MAX_ENCODED_VARIANTS_PER_CONTEXT);
    return artifact;
  }

  getMetrics() {
    return Object.freeze({
      ...this.metrics,
      encodedVariantCount: this._encodedVariants.size,
      variantCount: this._variants.size,
      featureCount: this._features.size,
    });
  }

  encodedVariant(key) {
    this._assertOpen();
    return this._encodedVariants.get(key) || null;
  }

  async assertSourceUnchanged() {
    this._assertOpen();
    const after = await fs.stat(this.sourcePath).catch(() => null);
    if (!after || statChanged(this._beforeStat, after)) {
      throw processingError("SOURCE_CHANGED", "The source changed during image processing. It will be retried after it becomes stable.");
    }
    return true;
  }

  release() {
    if (this._released) return;
    this._released = true;
    this._variants.clear();
    this._features.clear();
    this._encodedVariants.clear();
    this._masterPromise = null;
    this._masterImage = null;
  }

  _assertOpen() {
    if (this._released) throw processingError("IMAGE_CONTEXT_RELEASED", "This image context has already been released.");
  }
}

async function decodeContext(context) {
  const { sourcePath, previewSpec, _options: options, _beforeStat: beforeStat } = context;
  const currentBefore = await fs.stat(sourcePath).catch((error) => {
    throw processingError(error?.code === "ENOENT" ? "SOURCE_OFFLINE" : "SOURCE_UNREADABLE", "The authorized image source is unavailable.");
  });
  if (!currentBefore.isFile()) throw processingError("SOURCE_NOT_FILE", "The selected media source is not a file.");
  if (statChanged(beforeStat, currentBefore)) {
    throw processingError("SOURCE_CHANGED", "The source changed after the image context was opened.");
  }

  const extension = path.extname(sourcePath).toLowerCase();
  const isRaw = RAW_EXTENSIONS.has(extension);
  const maxInputPixels = options.maxInputPixels || MAX_INPUT_PIXELS;
  const rawDecoder = options.rawDecoder || decodeRawImage;
  let decoded;
  let sourceMetadata;
  let provenance;

  if (isRaw) {
    const raw = await rawDecoder(sourcePath, {
      maxInputPixels,
      rawPolicy: previewSpec.rawPolicy,
      minimumEmbeddedLongEdge: previewSpec.minimumEmbeddedLongEdge,
    });
    if (!raw.width || !raw.height || raw.width * raw.height > maxInputPixels) {
      throw processingError("RAW_OUTPUT_INVALID", "The RAW decoder returned invalid or oversized preview dimensions.");
    }
    let rawInput;
    let orientationTreatment = raw.orientationTreatment || "libraw-render-default";
    if (raw.encoding === "jpeg") {
      const embedded = sharp(raw.data, { failOn: "error", limitInputPixels: maxInputPixels });
      const metadata = await embedded.metadata();
      if (metadata.format !== "jpeg" || !metadata.width || !metadata.height || metadata.width * metadata.height > maxInputPixels) {
        throw processingError("RAW_OUTPUT_INVALID", "LibRaw returned an invalid embedded JPEG thumbnail.");
      }
      rawInput = embedded.rotate();
      orientationTreatment = "embedded-jpeg-exif-auto-rotate-applied-once";
    } else {
      if (![3, 4].includes(raw.channels) || raw.data.byteLength !== raw.width * raw.height * raw.channels) {
        throw processingError("RAW_OUTPUT_INVALID", "The RAW decoder returned an invalid bitmap buffer.");
      }
      rawInput = sharp(raw.data, {
        raw: { width: raw.width, height: raw.height, channels: raw.channels },
        failOn: "error",
        limitInputPixels: maxInputPixels,
      });
      if (raw.kind === "raw_embedded_preview") {
        const flip = raw.thumbnailAttempt?.sourceFlip;
        const angle = flip === 3 ? 180 : flip === 5 ? 270 : flip === 6 ? 90 : 0;
        if (![0, 3, 5, 6].includes(flip)) throw processingError("RAW_ORIENTATION_UNSUPPORTED", "The embedded RAW bitmap has an unsupported orientation value.");
        if (angle) rawInput = rawInput.rotate(angle);
        orientationTreatment = `libraw-embedded-bitmap-flip-${flip}-applied-once`;
      }
    }
    const result = await rawInput.toColourspace("srgb").flatten({ background: { r: 255, g: 255, b: 255 } }).removeAlpha().resize({
        width: previewSpec.maxLongEdge,
        height: previewSpec.maxLongEdge,
        fit: "inside",
        withoutEnlargement: true,
      }).raw().toBuffer({ resolveWithObject: true });
    decoded = { data: result.data, width: result.info.width, height: result.info.height };
    sourceMetadata = Object.freeze({
      format: extension.slice(1),
      width: raw.sourceWidth || raw.width,
      height: raw.sourceHeight || raw.height,
      embeddedProfile: false,
      thumbnail: raw.thumbnailAttempt || null,
      capture: normalizeCaptureMetadata(raw.captureMetadata),
    });
    provenance = {
      kind: raw.kind || "raw_rendered_preview",
      decoder: "LibRaw WASM",
      decoderVersion: raw.decoderVersion || "unknown",
      orientationTreatment,
      colorPolicy: raw.encoding === "jpeg" ? "embedded JPEG converted to sRGB" : "LibRaw sRGB render or thumbnail, normalized to sRGB",
      alphaPolicy: "flatten-to-white",
      dimensions: { width: result.info.width, height: result.info.height },
      rawPolicy: previewSpec.rawPolicy,
      thumbnailAttempt: raw.thumbnailAttempt || null,
    };
  } else {
    const input = sharp(sourcePath, { failOn: "error", limitInputPixels: options.maxInputPixels || MAX_INPUT_PIXELS, sequentialRead: true });
    const metadata = await input.metadata();
    if (!metadata.format || !SUPPORTED_FORMATS.has(metadata.format)) {
      throw processingError("UNSUPPORTED_IMAGE_FORMAT", `The desktop image processor does not support ${metadata.format || extension || "this image format"}.`);
    }
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > maxInputPixels) {
      throw processingError("IMAGE_PIXEL_LIMIT", `Images larger than ${maxInputPixels.toLocaleString()} pixels are not processed.`);
    }
    const result = await input.clone()
      .rotate()
      .toColourspace("srgb")
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .removeAlpha()
      .resize({ width: previewSpec.maxLongEdge, height: previewSpec.maxLongEdge, fit: "inside", withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    decoded = { data: result.data, width: result.info.width, height: result.info.height };
    sourceMetadata = Object.freeze({
      format: metadata.format,
      width: metadata.width,
      height: metadata.height,
      orientation: metadata.orientation || 1,
      embeddedProfile: Boolean(metadata.icc),
      capture: normalizeCaptureMetadata(readExifValues(metadata.exif)),
    });
    provenance = {
      kind: metadata.format === "jpeg" ? "jpeg_source" : "raster_source",
      decoder: "Sharp/libvips",
      decoderVersion: sharp.versions?.vips || "unknown",
      orientationTreatment: "Sharp auto-rotate applied once",
      colorPolicy: metadata.icc ? "embedded ICC converted to sRGB" : "untagged input assumed sRGB; output normalized to sRGB",
      alphaPolicy: "flatten-to-white",
      dimensions: { width: result.info.width, height: result.info.height },
      rawPolicy: previewSpec.rawPolicy,
    };
  }

  if (!decoded.width || !decoded.height || decoded.data.byteLength !== decoded.width * decoded.height * 3) {
    throw processingError("IMAGE_LAYOUT_INVALID", "The decoder did not produce a contiguous RGB preview.");
  }
  const afterStat = await fs.stat(sourcePath).catch(() => null);
  if (!afterStat || statChanged(beforeStat, afterStat)) {
    throw processingError("SOURCE_CHANGED", "The source changed while it was being decoded. It will be retried after it becomes stable.");
  }
  return {
    ...decoded,
    sourceMetadata,
    provenance,
  };
}

class ImageContextFactory {
  static async open(assetRef, previewSpec = {}, options = {}) {
    const normalizedSpec = normalizePreviewSpec(previewSpec);
    const sourcePath = assetRef?.sourcePath || assetRef?.path;
    if (typeof sourcePath !== "string" || !sourcePath) throw processingError("SOURCE_NOT_AUTHORIZED", "An authorized local source path is required.");
    const beforeStat = await fs.stat(sourcePath).catch((error) => {
      throw processingError(error?.code === "ENOENT" ? "SOURCE_OFFLINE" : "SOURCE_UNREADABLE", "The authorized image source is unavailable.");
    });
    if (!beforeStat.isFile()) throw processingError("SOURCE_NOT_FILE", "The selected media source is not a file.");
    return new ImageContext(assetRef, normalizedSpec, sourcePath, beforeStat, options);
  }
}

function isImageContext(value) {
  return Boolean(value && value[CONTEXT_MARKER] === true && typeof value.master === "function");
}

module.exports = {
  DEFAULT_PREVIEW_SPEC,
  ImageContext,
  ImageContextFactory,
  MAX_INPUT_PIXELS,
  SUPPORTED_FORMATS,
  isImageContext,
};
