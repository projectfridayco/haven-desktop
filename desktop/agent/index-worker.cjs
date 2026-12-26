const { parentPort } = require("node:worker_threads");
const { indexCompressedImage } = require("./embedding-indexer.cjs");

parentPort.on("message", async ({ image, options }) => {
  try {
    const source = typeof image === "string" ? image : Buffer.from(image);
    const result = await indexCompressedImage(source, options);
    parentPort.postMessage({ result });
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  }
});
