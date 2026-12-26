const path = require("node:path");
const { Worker } = require("node:worker_threads");

const MAX_INPUT_PIXELS = 60_000_000;
const RAW_EXTENSIONS = new Set([
  ".raw", ".arw", ".cr2", ".cr3", ".nef", ".nrw", ".dng", ".raf", ".orf", ".rw2", ".pef", ".srw",
  ".3fr", ".ari", ".bay", ".cap", ".crw", ".dcr", ".erf", ".fff", ".iiq", ".kdc", ".mef", ".mos",
  ".mrw", ".rwl", ".sr2", ".srf", ".x3f", ".rwz", ".gpr",
]);
const RAW_WORKER_PATH = path.join(__dirname, "raw-decode-worker.cjs");

function processingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function decodeRawImage(sourcePath, options = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(RAW_WORKER_PATH, {
      workerData: {
        sourcePath,
        maxInputPixels: options.maxInputPixels || MAX_INPUT_PIXELS,
        rawPolicy: options.rawPolicy || "rendered_required",
        fullSize: options.fullSize === true,
        minimumEmbeddedLongEdge: Number.isInteger(options.minimumEmbeddedLongEdge)
          ? Math.max(1, Math.min(8192, options.minimumEmbeddedLongEdge))
          : 1600,
      },
    });
    let resultMessage;
    worker.once("message", (result) => { resultMessage = result; });
    worker.once("error", (error) => {
      reject(processingError("RAW_DECODE_FAILED", `Camera RAW decoding failed: ${error.message || "unknown decoder error"}`));
    });
    worker.once("exit", (code) => {
      const result = resultMessage;
      if (!result?.ok) {
        if (code !== 0 && !result) {
          reject(processingError("RAW_DECODE_FAILED", `Camera RAW decoder exited unexpectedly (${code}).`));
          return;
        }
        reject(processingError(result?.code || "RAW_DECODE_FAILED", result?.message || "Camera RAW decoding failed."));
        return;
      }
      resolve({
        width: result.width,
        height: result.height,
        sourceWidth: result.sourceWidth,
        sourceHeight: result.sourceHeight,
        channels: result.channels,
        data: Buffer.from(result.data),
        encoding: result.encoding || "bitmap",
        kind: result.kind || "raw_rendered_preview",
        decoderVersion: result.decoderVersion,
        orientationTreatment: result.orientationTreatment,
        rawPolicy: result.rawPolicy || "rendered_required",
        thumbnailAttempt: result.thumbnailAttempt || null,
        captureMetadata: result.captureMetadata || null,
      });
    });
  });
}

module.exports = { MAX_INPUT_PIXELS, RAW_EXTENSIONS, decodeRawImage, processingError };
