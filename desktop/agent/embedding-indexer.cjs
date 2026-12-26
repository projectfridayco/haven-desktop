const path = require("node:path");
const fs = require("node:fs/promises");
const sharp = require("sharp");
const ort = require("onnxruntime-node");
const { isImageContext } = require("./image-context.cjs");

const TEXT_MODEL_ID = "Xenova/clip-vit-base-patch32";
const TEXT_MODEL_VERSION = "clip-vit-base-patch32-xenova-v1";
const FACE_MODEL_VERSION = "yunet-2023mar-sface-2021dec-v1";
const TEXT_VECTOR_SIZE = 512;
const FACE_VECTOR_SIZE = 128;
const DETECTOR_INPUT_SIZE = 640;
const DETECTOR_NAME = "face_detection_yunet_2023mar.onnx";
const RECOGNIZER_NAME = "face_recognition_sface_2021dec.onnx";
const STRIDES = [8, 16, 32];
const LANDMARK_TEMPLATE = [
  [38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
  [41.5493, 92.3655], [70.7299, 92.2041],
];

let faceSessionsPromise;
let textModelPromise;
let tokenizerPromise;

function normalizedVector(values, expectedSize) {
  if (!values || values.length !== expectedSize) throw new Error(`Embedding model returned an unexpected vector size (expected ${expectedSize}).`);
  let squaredNorm = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) throw new Error("Embedding model returned a non-finite value.");
    squaredNorm += value * value;
  }
  const norm = Math.sqrt(squaredNorm);
  if (norm === 0) throw new Error("Embedding model returned an empty vector.");
  return Array.from(values, (value) => value / norm);
}

function imageInputName(session) {
  if (!session.inputNames.length) throw new Error("The ONNX model has no input tensor.");
  return session.inputNames[0];
}

async function getFaceSessions(modelDirectory) {
  if (!faceSessionsPromise) {
    faceSessionsPromise = Promise.all([
      ort.InferenceSession.create(path.join(modelDirectory, DETECTOR_NAME), { executionProviders: ["cpu"], logSeverityLevel: 3 }),
      ort.InferenceSession.create(path.join(modelDirectory, RECOGNIZER_NAME), { executionProviders: ["cpu"], logSeverityLevel: 3 }),
    ]).then(([detector, recognizer]) => ({ detector, recognizer })).catch((error) => {
      faceSessionsPromise = null;
      throw error;
    });
  }
  return faceSessionsPromise;
}

async function getTextModel(cacheDirectory) {
  if (!textModelPromise) {
    textModelPromise = (async () => {
      const { AutoProcessor, CLIPModel, RawImage, Tensor, env } = await import("@huggingface/transformers");
      env.cacheDir = cacheDirectory;
      env.allowRemoteModels = true;
      env.allowLocalModels = true;
      env.useFSCache = true;
      env.useBrowserCache = false;
      const [processor, model] = await Promise.all([
        AutoProcessor.from_pretrained(TEXT_MODEL_ID),
        CLIPModel.from_pretrained(TEXT_MODEL_ID, { device: "cpu" }),
      ]);
      const textConfig = model.config.text_config;
      const bos = BigInt(textConfig?.bos_token_id ?? 49406);
      const eos = BigInt(textConfig?.eos_token_id ?? 49407);
      // The cached full CLIP graph requires text inputs even for image-only
      // embeddings. Its image projection is independent of these fixed tokens.
      const textInputs = {
        input_ids: new Tensor("int64", BigInt64Array.from([bos, eos]), [1, 2]),
        attention_mask: new Tensor("int64", BigInt64Array.from([1n, 1n]), [1, 2]),
      };
      return { RawImage, processor, model, textInputs };
    })().catch((error) => {
      textModelPromise = null;
      throw error;
    });
  }
  return textModelPromise;
}

async function readRgbImage(imageSource) {
  const imageBytes = Buffer.isBuffer(imageSource) ? imageSource : await fs.readFile(imageSource);
  return sharp(imageBytes, { failOn: "error", limitInputPixels: 60_000_000 })
    .rotate()
    .resize({ width: DETECTOR_INPUT_SIZE, height: DETECTOR_INPUT_SIZE, fit: "contain", background: { r: 0, g: 0, b: 0 } })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}

function unpackFaces(outputs, width, height) {
  const paddedWidth = Math.ceil(width / 32) * 32;
  const paddedHeight = Math.ceil(height / 32) * 32;
  const faces = [];
  for (const stride of STRIDES) {
    const columns = paddedWidth / stride;
    const rows = paddedHeight / stride;
    const classes = outputs[`cls_${stride}`]?.data;
    const objects = outputs[`obj_${stride}`]?.data;
    const boxes = outputs[`bbox_${stride}`]?.data;
    const landmarks = outputs[`kps_${stride}`]?.data;
    if (!classes || !objects || !boxes || !landmarks) throw new Error("The YuNet model returned an unsupported output format.");
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const index = row * columns + column;
        const score = Math.sqrt(Math.max(0, Math.min(1, classes[index])) * Math.max(0, Math.min(1, objects[index])));
        if (score < 0.85) continue;
        const centerX = (column + boxes[index * 4]) * stride;
        const centerY = (row + boxes[index * 4 + 1]) * stride;
        const faceWidth = Math.exp(boxes[index * 4 + 2]) * stride;
        const faceHeight = Math.exp(boxes[index * 4 + 3]) * stride;
        const points = Array.from({ length: 10 }, (_, point) =>
          (landmarks[index * 10 + point] + (point % 2 === 0 ? column : row)) * stride,
        );
        faces.push({ x: centerX - faceWidth / 2, y: centerY - faceHeight / 2, width: faceWidth, height: faceHeight, points, score });
      }
    }
  }
  faces.sort((left, right) => right.score - left.score);
  const kept = [];
  for (const candidate of faces) {
    if (kept.every((face) => intersectionOverUnion(candidate, face) <= 0.3)) kept.push(candidate);
    if (kept.length === 100) break;
  }
  return kept;
}

function intersectionOverUnion(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const overlap = Math.max(0, right - left) * Math.max(0, bottom - top);
  return overlap / (a.width * a.height + b.width * b.height - overlap || 1);
}

function faceTransform(face) {
  const source = Array.from({ length: 5 }, (_, index) => [face.points[index * 2], face.points[index * 2 + 1]]);
  const sourceMean = [0, 1].map((axis) => source.reduce((sum, point) => sum + point[axis], 0) / 5);
  const targetMean = [0, 1].map((axis) => LANDMARK_TEMPLATE.reduce((sum, point) => sum + point[axis], 0) / 5);
  let dot = 0;
  let cross = 0;
  let variance = 0;
  for (let index = 0; index < 5; index++) {
    const sx = source[index][0] - sourceMean[0];
    const sy = source[index][1] - sourceMean[1];
    const dx = LANDMARK_TEMPLATE[index][0] - targetMean[0];
    const dy = LANDMARK_TEMPLATE[index][1] - targetMean[1];
    dot += dx * sx + dy * sy;
    cross += dy * sx - dx * sy;
    variance += sx * sx + sy * sy;
  }
  const magnitude = Math.hypot(dot, cross);
  const scale = magnitude / Math.max(variance, 1e-9);
  const a = scale * dot / Math.max(magnitude, 1e-9);
  const b = scale * cross / Math.max(magnitude, 1e-9);
  const tx = targetMean[0] - a * sourceMean[0] + b * sourceMean[1];
  const ty = targetMean[1] - b * sourceMean[0] - a * sourceMean[1];
  return { a, b, tx, ty, determinant: Math.max(a * a + b * b, 1e-9) };
}

function alignedFace(rgb, width, height, face) {
  const transform = faceTransform(face);
  const output = new Float32Array(3 * 112 * 112);
  const plane = 112 * 112;
  for (let y = 0; y < 112; y++) {
    for (let x = 0; x < 112; x++) {
      const dx = x - transform.tx;
      const dy = y - transform.ty;
      const sourceX = (transform.a * dx + transform.b * dy) / transform.determinant;
      const sourceY = (-transform.b * dx + transform.a * dy) / transform.determinant;
      const x0 = Math.floor(sourceX);
      const y0 = Math.floor(sourceY);
      const x1 = x0 + 1;
      const y1 = y0 + 1;
      const fx = sourceX - x0;
      const fy = sourceY - y0;
      const target = y * 112 + x;
      for (let channel = 0; channel < 3; channel++) {
        const sample = (sx, sy) => (sx < 0 || sy < 0 || sx >= width || sy >= height) ? 0 : rgb[(sy * width + sx) * 3 + channel];
        const top = sample(x0, y0) * (1 - fx) + sample(x1, y0) * fx;
        const bottom = sample(x0, y1) * (1 - fx) + sample(x1, y1) * fx;
        output[channel * plane + target] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return output;
}

async function detectFaces(imageSource, modelDirectory) {
  const { data: rgb, info } = await readRgbImage(imageSource);
  const paddedWidth = DETECTOR_INPUT_SIZE;
  const paddedHeight = DETECTOR_INPUT_SIZE;
  const detectorInput = new Float32Array(3 * paddedWidth * paddedHeight);
  const plane = paddedWidth * paddedHeight;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const source = (y * info.width + x) * 3;
      const target = y * paddedWidth + x;
      detectorInput[target] = rgb[source + 2];
      detectorInput[plane + target] = rgb[source + 1];
      detectorInput[plane * 2 + target] = rgb[source];
    }
  }
  const { detector } = await getFaceSessions(modelDirectory);
  const detectorOutput = await detector.run({
    [imageInputName(detector)]: new ort.Tensor("float32", detectorInput, [1, 3, paddedHeight, paddedWidth]),
  });
  const faces = unpackFaces(detectorOutput, info.width, info.height);
  return { rgb, info, faces };
}

async function detectFaceCount(imageSource, modelDirectory) {
  return (await detectFaces(imageSource, modelDirectory)).faces.length;
}

async function embedFaces(imageSource, modelDirectory) {
  const { rgb, info, faces } = await detectFaces(imageSource, modelDirectory);
  const { recognizer } = await getFaceSessions(modelDirectory);
  const vectors = [];
  for (const face of faces) {
    const facePixels = alignedFace(rgb, info.width, info.height, face);
    const result = await recognizer.run({
      [imageInputName(recognizer)]: new ort.Tensor("float32", facePixels, [1, 3, 112, 112]),
    });
    const vector = result[recognizer.outputNames[0]]?.data;
    if (!vector) throw new Error("The SFace model returned no embedding.");
    vectors.push(normalizedVector(vector, FACE_VECTOR_SIZE));
  }
  return vectors;
}

async function embedImage(imageSource, cacheDirectory) {
  const { RawImage, processor, model, textInputs } = await getTextModel(cacheDirectory);
  const image = Buffer.isBuffer(imageSource)
    ? await RawImage.fromBlob(new Blob([imageSource], { type: "image/webp" }))
    : await RawImage.fromURL(imageSource);
  const inputs = await processor(image);
  const result = await model({ ...inputs, ...textInputs });
  return normalizedVector(result.image_embeds?.data, TEXT_VECTOR_SIZE);
}

async function embedSearchText(query, cacheDirectory) {
  const { model } = await getTextModel(cacheDirectory);
  const { AutoTokenizer, Tensor } = await import("@huggingface/transformers");
  if (!tokenizerPromise) {
    tokenizerPromise = AutoTokenizer.from_pretrained(TEXT_MODEL_ID).catch((error) => {
      tokenizerPromise = null;
      throw error;
    });
  }
  const tokenizer = await tokenizerPromise;
  const inputs = tokenizer([query], { padding: true, truncation: true });
  // The full cached CLIP graph also expects an image input. Text projection is independent of it.
  const pixel_values = new Tensor("float32", new Float32Array(3 * 224 * 224), [1, 3, 224, 224]);
  const result = await model({ ...inputs, pixel_values });
  return normalizedVector(result.text_embeds?.data, TEXT_VECTOR_SIZE);
}

function indexCompressedImage(imageSource, options) {
  return require("./adaptive-workers.cjs").indexGate.run(() => indexCompressedImageInSlot(imageSource, options));
}

async function indexCompressedImageInSlot(imageSource, { modelDirectory, cacheDirectory, encodedVariantKey }) {
  if (isImageContext(imageSource)) {
    const artifact = imageSource.encodedVariant(encodedVariantKey);
    if (!artifact || artifact.format !== "webp") {
      throw Object.assign(new Error("The shared image context has no compatible compressed WebP variant."), { code: "ENCODED_VARIANT_MISSING" });
    }
    imageSource = artifact.data;
  }
  const [textEmbedding, faceEmbeddings] = await Promise.all([
    embedImage(imageSource, cacheDirectory),
    embedFaces(imageSource, modelDirectory),
  ]);
  return {
    textEmbedding,
    textModelId: TEXT_MODEL_ID,
    textModelVersion: TEXT_MODEL_VERSION,
    faceEmbeddings,
    faceModelVersion: FACE_MODEL_VERSION,
  };
}

module.exports = {
  FACE_MODEL_VERSION,
  FACE_VECTOR_SIZE,
  TEXT_MODEL_ID,
  TEXT_MODEL_VERSION,
  TEXT_VECTOR_SIZE,
  embedFaces,
  detectFaceCount,
  embedImage,
  embedSearchText,
  indexCompressedImage,
  normalizedVector,
};
