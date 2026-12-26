async function runCloudPhotoPipeline({ openContext, compress, index, verifySource, upload, onStage = () => {}, steps = ["compress", "index", "upload"] }) {
  if (!Array.isArray(steps) || steps.length !== 3 || steps[0] !== "compress" || steps[1] !== "index" || steps[2] !== "upload") {
    throw new Error("Photo delivery requires Compress, Index, then Cloud upload.");
  }
  let context;
  try {
    const state = {};
    const handlers = {
      compress: async () => { onStage("Compressing"); context = await openContext(); state.compressed = await compress(context); },
      index: async () => { onStage("Indexing"); state.indexed = await index(context, state.compressed); },
      upload: async () => { state.source = await verifySource(); onStage("Uploading"); return upload(state); },
    };
    let result;
    for (const step of steps) result = await handlers[step]();
    return result;
  } finally {
    context?.release();
  }
}
module.exports = { runCloudPhotoPipeline };
