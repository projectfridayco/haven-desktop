const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { isImageContext } = require("./image-context.cjs");
const { indexGate } = require("./adaptive-workers.cjs");

const workers = new Set();

function createWorker() {
  const worker = new Worker(path.join(__dirname, "index-worker.cjs"));
  const slot = { worker, busy: false, pending: null, timer: null };
  workers.add(slot);
  const discard = error => {
    clearTimeout(slot.timer);
    workers.delete(slot);
    if (slot.pending) { slot.pending.reject(error); slot.pending = null; }
  };
  worker.on("message", message => {
    if (!slot.pending) return;
    const { resolve, reject } = slot.pending;
    slot.pending = null;
    if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else resolve(message.result);
  });
  worker.on("error", discard);
  worker.on("exit", code => discard(new Error(`Index worker exited (${code}).`)));
  return slot;
}

function indexInWorker(imageSource, options) {
  let image = imageSource;
  if (isImageContext(imageSource)) {
    const artifact = imageSource.encodedVariant(options.encodedVariantKey);
    if (!artifact || artifact.format !== "webp") return Promise.reject(Object.assign(new Error("The shared image context has no compatible compressed WebP variant."), { code: "ENCODED_VARIANT_MISSING" }));
    image = artifact.data;
  }
  return indexGate.run(async () => {
    const slot = [...workers].find(entry => !entry.busy) || createWorker();
    clearTimeout(slot.timer);
    slot.busy = true;
    try {
      return await new Promise((resolve, reject) => {
        slot.pending = { resolve, reject };
        try { slot.worker.postMessage({ image, options }); }
        catch (error) { slot.pending = null; reject(error); }
      });
    } finally {
      slot.busy = false;
      if (workers.has(slot)) {
        slot.timer = setTimeout(() => { workers.delete(slot); void slot.worker.terminate(); }, 60_000);
        slot.timer.unref();
      }
    }
  });
}

module.exports = { indexInWorker };
