const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { compressImage, RAW_EXTENSIONS } = require("./image-processor.cjs");
const { isExcludedRelativePath } = require("./folder-understanding.cjs");
const { runAdaptiveBatch } = require("./adaptive-workers.cjs");

const IMAGE_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".heic", ".heif", ".avif",
  ...RAW_EXTENSIONS,
]);

function matchingFolderGroup(relativeDirectory, groups = []) {
  const normalized = relativeDirectory.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
  let best = null;
  for (const group of groups) {
    for (const sourcePrefix of group.sourcePrefixes || []) {
      const prefix = String(sourcePrefix).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
      if (prefix && normalized !== prefix && !normalized.startsWith(`${prefix}/`)) continue;
      if (!best || prefix.length > best.prefix.length) best = { prefix, group };
    }
  }
  return best?.group || null;
}

async function collectImages(root, { excludedPaths = [], groups = [] } = {}) {
  const files = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        const relativeDirectory = path.relative(root, entryPath).replace(/\\/g, "/");
        if (!isExcludedRelativePath(relativeDirectory, excludedPaths)) pending.push(entryPath);
      }
      else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        const relative = path.relative(root, entryPath).replace(/\\/g, "/");
        if (isExcludedRelativePath(relative, excludedPaths)) continue;
        const group = matchingFolderGroup(path.dirname(relative), groups);
        if (group && group.enabled === false) continue;
        files.push(entryPath);
      }
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

class CompressionEngine {
  constructor({ onProgress = () => {} } = {}) {
    this.onProgress = onProgress;
    this.jobs = new Map();
    this.cancelled = new Set();
  }

  async startFolder(sourceDirectory, outputDirectory, options = {}) {
    if (this.jobs.size) throw new Error("A compression run is already in progress.");
    const source = await fs.realpath(sourceDirectory);
    const output = await fs.realpath(outputDirectory);
    const isWithin = (parent, child) => {
      const relative = path.relative(path.resolve(parent), path.resolve(child));
      return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
    };
    if (isWithin(source, output) || isWithin(output, source)) {
      throw new Error("Choose separate source and output folders so compression never reads or overwrites its own files.");
    }
    const groups = options.groups || [];
    const files = await collectImages(source, { excludedPaths: options.excludedPaths || [], groups });
    if (!files.length) throw new Error("No supported image files were found in that folder.");
    const runId = crypto.randomUUID();
    const quality = Number.isInteger(options.quality) ? Math.max(40, Math.min(95, options.quality)) : 82;
    const maxEdge = Number.isInteger(options.maxEdge) ? Math.max(256, Math.min(8192, options.maxEdge)) : 1600;
    const promise = new Promise((resolve) => setImmediate(() => {
      void this._run({ runId, source, output, files, groups, quality, maxEdge }).then(resolve);
    }));
    this.jobs.set(runId, promise);
    promise.finally(() => this.jobs.delete(runId));
    this.onProgress({ operation: "compress-folder", runId, state: "running", done: 0, total: files.length, compressed: 0, failed: 0 });
    return { runId, total: files.length };
  }

  cancel(runId) {
    if (!this.jobs.has(runId)) return false;
    this.cancelled.add(runId);
    return true;
  }

  async _run({ runId, source, output, files, groups, quality, maxEdge }) {
    let done = 0;
    let compressed = 0;
    let failed = 0;
    const errors = [];
    const destinations = new Set();
    try {
      await fs.mkdir(output, { recursive: true });
      await runAdaptiveBatch(files, async (sourcePath) => {
        if (this.cancelled.has(runId)) return;
        try {
          const relative = path.relative(source, sourcePath);
          const parsed = path.parse(relative);
          const sourceDirectory = path.dirname(relative).replace(/\\/g, "/");
          const group = matchingFolderGroup(sourceDirectory, groups);
          const outputRelative = group ? group.label.split("/").filter(Boolean).join(path.sep) : parsed.dir;
          const outputDirectory = path.join(output, outputRelative);
          await fs.mkdir(outputDirectory, { recursive: true });
          const stem = parsed.name.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").slice(0, 140) || "image";
          let outputPath;
          for (let suffix = 1; ; suffix++) {
            const name = `${stem}${suffix === 1 ? "" : `-${suffix}`}.webp`;
            const candidate = path.join(outputDirectory, name);
            if (destinations.has(candidate.toLowerCase())) continue;
            destinations.add(candidate.toLowerCase());
            try { await fs.access(candidate); continue; }
            catch (error) { if (error.code !== "ENOENT") throw error; }
            outputPath = candidate;
            break;
          }
          await compressImage(sourcePath, outputPath, { quality, maxEdge });
          compressed++;
        } catch (error) {
          failed++;
          if (errors.length < 20) errors.push({ filename: path.basename(sourcePath), message: String(error?.message || "Compression failed.").slice(0, 300) });
        }
        done++;
        this.onProgress({ operation: "compress-folder", runId, state: "running", done, total: files.length, compressed, failed });
      });
      const state = this.cancelled.has(runId) ? "cancelled" : failed ? "completed_with_errors" : "completed";
      this.onProgress({ operation: "compress-folder", runId, state, done, total: files.length, compressed, failed, outputDirectory: output, errors });
      return { runId, state, done, total: files.length, compressed, failed, outputDirectory: output, errors };
    } catch (error) {
      failed++;
      errors.push({ message: String(error?.message || "Folder compression failed.").slice(0, 300) });
      this.onProgress({ operation: "compress-folder", runId, state: "failed", done, total: files.length, compressed, failed, outputDirectory: output, errors });
      return { runId, state: "failed", done, total: files.length, compressed, failed, outputDirectory: output, errors };
    } finally {
      this.cancelled.delete(runId);
    }
  }
}

module.exports = { CompressionEngine, IMAGE_EXTENSIONS, collectImages };
