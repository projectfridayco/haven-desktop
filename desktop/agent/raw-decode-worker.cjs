const fs = require("node:fs/promises");
const { parentPort, workerData } = require("node:worker_threads");

function processingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function copyBytes(data, size) {
  if (!data || !Number.isInteger(size) || size < 1 || size > data.byteLength) return null;
  return Uint8Array.from(data.subarray(0, size));
}

function validDimensions(width, height, limit) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width * height <= limit;
}

async function decodeEmbedded(LibRaw, input, minimumLongEdge, maxInputPixels) {
  const thumbnailDecoder = new LibRaw();
  await thumbnailDecoder.waitUntilReady();
  try {
    thumbnailDecoder.open(input);
    const thumbnail = thumbnailDecoder.getThumbnail();
    const candidate = {
      format: String(thumbnail.tformat || "unknown").replace("LIBRAW_THUMBNAIL_", "").toLowerCase(),
      width: thumbnail.twidth || 0,
      height: thumbnail.theight || 0,
      sourceFlip: thumbnailDecoder.getFlip(),
      colorCount: thumbnail.tcolors || 0,
    };
    thumbnailDecoder.unpackThumb();
    const image = thumbnailDecoder.dcrawMakeMemThumb();
    candidate.outputFormat = String(image.type_ || "unknown").replace("LIBRAW_IMAGE_", "").toLowerCase();
    candidate.width = image.width || candidate.width;
    candidate.height = image.height || candidate.height;

    if (!validDimensions(candidate.width, candidate.height, maxInputPixels)) {
      return { candidate, usable: false, reason: "invalid_dimensions" };
    }
    if (Math.max(candidate.width, candidate.height) < minimumLongEdge) {
      return { candidate, usable: false, reason: "undersized" };
    }

    const bytes = copyBytes(image.data, image.data_size);
    if (!bytes) return { candidate, usable: false, reason: "invalid_data_length" };
    if (image.type_ === "LIBRAW_IMAGE_JPEG") {
      return { candidate, usable: true, encoding: "jpeg", data: bytes };
    }
    if (image.type_ === "LIBRAW_IMAGE_BITMAP" && image.bits === 8 && [3, 4].includes(image.colors)) {
      const expected = candidate.width * candidate.height * image.colors;
      if (bytes.byteLength !== expected) return { candidate, usable: false, reason: "invalid_bitmap_length" };
      if (![0, 3, 5, 6].includes(candidate.sourceFlip)) {
        return { candidate, usable: false, reason: "unsupported_orientation" };
      }
      return { candidate, usable: true, encoding: "bitmap", channels: image.colors, data: bytes };
    }
    return { candidate, usable: false, reason: `unsupported_${candidate.outputFormat}` };
  } finally {
    thumbnailDecoder.dispose();
  }
}

async function decodeRendered(LibRaw, input, maxInputPixels, fullSize = false) {
  const decoder = new LibRaw();
  await decoder.waitUntilReady();
  try {
    decoder.open(input);
    decoder.setHalfSize(fullSize ? 0 : 1);
    decoder.setUseCameraWb(1);
    decoder.setOutputColor(1);
    decoder.setOutputBps(8);
    decoder.unpack();
    decoder.dcrawProcess();
    const image = decoder.dcrawMakeMemImage();
    if (image.type_ !== "LIBRAW_IMAGE_BITMAP" || image.bits !== 8 || ![3, 4].includes(image.colors)) {
      throw processingError("RAW_OUTPUT_UNSUPPORTED", "LibRaw returned an unsupported pixel format for this camera RAW file.");
    }
    const expectedBytes = image.width * image.height * image.colors;
    if (!validDimensions(image.width, image.height, maxInputPixels) || image.data.byteLength !== expectedBytes) {
      throw processingError("RAW_OUTPUT_INVALID", "LibRaw returned incomplete or oversized image data.");
    }
    return {
      width: image.width,
      height: image.height,
      channels: image.colors,
      data: Uint8Array.from(image.data),
      orientationTreatment: "libraw-render-default",
    };
  } finally {
    decoder.dispose();
  }
}

async function run() {
  const rawBytes = await fs.readFile(workerData.sourcePath);
  const input = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
  const { LibRaw } = await import("@colorhythm/libraw-wasm");
  await LibRaw.initialize();

  const metadataDecoder = new LibRaw();
  await metadataDecoder.waitUntilReady();
  let sourceWidth;
  let sourceHeight;
  let captureMetadata = null;
  try {
    metadataDecoder.open(input);
    sourceWidth = metadataDecoder.getRawWidth();
    sourceHeight = metadataDecoder.getRawHeight();
    try {
      const camera = metadataDecoder.getIParams?.() || {};
      const capture = metadataDecoder.getImgOther?.() || {};
      const shooting = metadataDecoder.getShootingInfo?.() || {};
      const timestampSeconds = Number(capture.timestamp);
      captureMetadata = {
        make: camera.normalized_make || camera.make || null,
        model: camera.normalized_model || camera.model || null,
        bodySerial: shooting.BodySerial || null,
        internalBodySerial: shooting.InternalBodySerial || null,
        timestampSeconds: Number.isFinite(timestampSeconds) && timestampSeconds > 0 ? timestampSeconds : null,
      };
    } catch {
      captureMetadata = null;
    }
  } finally {
    metadataDecoder.dispose();
  }
  const sourcePixels = sourceWidth * sourceHeight;
  if (!sourcePixels || sourcePixels > workerData.maxInputPixels) {
    throw processingError("IMAGE_PIXEL_LIMIT", `Camera RAW images larger than ${workerData.maxInputPixels.toLocaleString()} pixels are not processed.`);
  }

  const rawPolicy = workerData.rawPolicy || "rendered_required";
  let thumbnailAttempt = null;
  let decoded = null;
  if (rawPolicy === "embedded_preferred") {
    try {
      const embedded = await decodeEmbedded(LibRaw, input, workerData.minimumEmbeddedLongEdge, workerData.maxInputPixels);
      thumbnailAttempt = { ...embedded.candidate, used: Boolean(embedded.usable), fallbackReason: embedded.reason || null };
      if (embedded.usable) {
        decoded = {
          width: embedded.candidate.width,
          height: embedded.candidate.height,
          channels: embedded.channels || 0,
          data: embedded.data,
          encoding: embedded.encoding,
          kind: "raw_embedded_preview",
          orientationTreatment: embedded.encoding === "jpeg"
            ? "embedded-jpeg-orientation-deferred-to-sharp"
            : `libraw-thumbnail-flip-${embedded.candidate.sourceFlip}`,
        };
      }
    } catch (error) {
      thumbnailAttempt = { used: false, fallbackReason: error?.code || "thumbnail_decode_failed" };
    }
  } else if (rawPolicy !== "rendered_required") {
    throw processingError("RAW_POLICY_UNSUPPORTED", `Unsupported RAW preview policy: ${rawPolicy}`);
  }

  if (!decoded) {
    const rendered = await decodeRendered(LibRaw, input, workerData.maxInputPixels, workerData.fullSize);
    decoded = { ...rendered, encoding: "bitmap", kind: "raw_rendered_preview" };
  }

  const data = decoded.data;
  parentPort.postMessage({
    ok: true,
    ...decoded,
    data: data.buffer,
    sourceWidth,
    sourceHeight,
    decoderVersion: LibRaw.version(),
    rawPolicy,
    thumbnailAttempt,
    captureMetadata,
  }, [data.buffer]);
}

run().catch((error) => {
  parentPort.postMessage({ ok: false, code: typeof error?.code === "string" ? error.code : "RAW_DECODE_FAILED", message: String(error?.message || "Camera RAW decoding failed.").slice(0, 1000) });
}).finally(() => parentPort.close());
