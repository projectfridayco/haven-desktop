const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_QUEUED_CACHE_READS = 16;
const CACHE_FORMATS = new Set(["webp", "jpeg", "png", "avif"]);

function cacheError(code, message) {
  return Object.assign(new Error(message), { code });
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function validateKey(key) {
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) {
    throw cacheError("PREVIEW_CACHE_KEY_INVALID", "Preview cache keys must be lowercase SHA-256 hex strings.");
  }
}

class PreviewCache {
  constructor({ database, rootDirectory, maxBytes = DEFAULT_QUOTA_BYTES, maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES, now = Date.now } = {}) {
    if (!database || typeof database.prepare !== "function") throw new TypeError("A local SQLite database is required for preview cache bookkeeping.");
    if (typeof rootDirectory !== "string" || !rootDirectory) throw new TypeError("A preview cache directory is required.");
    this.database = database;
    this.rootDirectory = path.resolve(rootDirectory);
    this.maxBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_QUOTA_BYTES;
    this.maxArtifactBytes = Number.isSafeInteger(maxArtifactBytes) && maxArtifactBytes > 0 ? maxArtifactBytes : DEFAULT_MAX_ARTIFACT_BYTES;
    this.now = now;
    this.pinned = new Set();
    this._writeChain = Promise.resolve();
    this._readActive = false;
    this._readWaiters = [];
    this.metrics = { hits: 0, misses: 0, writes: 0, evictions: 0, corruptions: 0, bytesRead: 0, bytesWritten: 0 };
  }

  async reconcile({ staleTemporaryAgeMs = 24 * 60 * 60 * 1000 } = {}) {
    await fs.mkdir(this.rootDirectory, { recursive: true });
    const known = new Set(this.database.prepare("SELECT artifact_path FROM local_preview_cache").all().map((row) => path.resolve(row.artifact_path)));
    const removed = { orphanFiles: 0, staleTemporaryFiles: 0 };
    const visit = async (directory) => {
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await visit(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        if (entry.name.endsWith(".tmp")) {
          const stat = await fs.stat(fullPath).catch(() => null);
          if (stat && this.now() - stat.mtimeMs >= staleTemporaryAgeMs) {
            await fs.rm(fullPath, { force: true });
            removed.staleTemporaryFiles++;
          }
        } else if (!known.has(path.resolve(fullPath))) {
          await fs.rm(fullPath, { force: true });
          removed.orphanFiles++;
        }
      }
    };
    await visit(this.rootDirectory);
    await this._makeRoom(0);
    return Object.freeze(removed);
  }

  artifactPath(key, format) {
    validateKey(key);
    if (!CACHE_FORMATS.has(format)) throw cacheError("PREVIEW_CACHE_FORMAT_INVALID", "This encoded preview format cannot be cached.");
    return path.join(this.rootDirectory, key.slice(0, 2), `${key}.${format}`);
  }

  async get(key) {
    const release = await this._acquireReadSlot();
    try {
      return await this._getUnsafe(key);
    } finally {
      release();
    }
  }

  async _getUnsafe(key) {
    validateKey(key);
    const row = this.database.prepare(
      "SELECT cache_key, asset_id, source_version_id, artifact_path, format, width, height, size_bytes, sha256, provenance_json, created_at, last_accessed_at" +
      " FROM local_preview_cache WHERE cache_key = ?"
    ).get(key);
    if (!row) {
      this.metrics.misses++;
      return null;
    }
    try {
      const info = await fs.stat(row.artifact_path);
      if (!info.isFile() || info.size !== row.size_bytes || info.size > this.maxArtifactBytes) throw new Error("artifact size mismatch");
      const data = await fs.readFile(row.artifact_path);
      const actualHash = sha256(data);
      if (actualHash !== row.sha256) throw new Error("artifact checksum mismatch");
      const accessedAt = this.now();
      this.database.prepare("UPDATE local_preview_cache SET last_accessed_at = ? WHERE cache_key = ?").run(accessedAt, key);
      this.metrics.hits++;
      this.metrics.bytesRead += data.byteLength;
      return {
        cacheKey: row.cache_key,
        assetId: row.asset_id,
        sourceVersionId: row.source_version_id,
        format: row.format,
        width: row.width,
        height: row.height,
        sizeBytes: row.size_bytes,
        sha256: actualHash,
        provenance: JSON.parse(row.provenance_json),
        createdAt: row.created_at,
        lastAccessedAt: accessedAt,
        data,
      };
    } catch {
      this.metrics.corruptions++;
      await this._removeRow(row, true);
      this.metrics.misses++;
      return null;
    }
  }

  put(key, data, metadata = {}) {
    const operation = () => this._putUnsafe(key, data, metadata);
    const pending = this._writeChain.then(operation, operation);
    this._writeChain = pending.catch(() => {});
    return pending;
  }

  async _putUnsafe(key, data, metadata = {}) {
    validateKey(key);
    if (!Buffer.isBuffer(data) || !data.byteLength) throw cacheError("PREVIEW_CACHE_DATA_INVALID", "A non-empty encoded preview buffer is required.");
    if (data.byteLength > this.maxArtifactBytes) throw cacheError("PREVIEW_CACHE_ARTIFACT_TOO_LARGE", "The encoded preview exceeds the per-artifact cache limit.");
    if (!CACHE_FORMATS.has(metadata.format)) throw cacheError("PREVIEW_CACHE_FORMAT_INVALID", "Only WebP, JPEG, PNG, or AVIF preview artifacts can be cached.");
    if (!Number.isInteger(metadata.width) || metadata.width < 1 || !Number.isInteger(metadata.height) || metadata.height < 1) {
      throw cacheError("PREVIEW_CACHE_DIMENSIONS_INVALID", "Encoded preview dimensions are required.");
    }
    if (typeof metadata.sourceVersionId !== "string" || !metadata.sourceVersionId) {
      throw cacheError("PREVIEW_CACHE_SOURCE_VERSION_REQUIRED", "A verified source version is required before caching a preview.");
    }
    const existingRow = this.database.prepare("SELECT 1 AS present FROM local_preview_cache WHERE cache_key = ?").get(key);
    if (existingRow) {
      const existing = await this.get(key);
      if (existing) return existing;
    }

    await this._makeRoom(data.byteLength);
    const destination = this.artifactPath(key, metadata.format);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    const handle = await fs.open(temporary, "wx");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const digest = sha256(data);
    const now = this.now();
    try {
      // The cache key names immutable content. Once the complete temp file exists,
      // rename exposes it atomically to later readers.
      await fs.rm(destination, { force: true });
      await fs.rename(temporary, destination);
      this.database.prepare(
        "INSERT INTO local_preview_cache (cache_key, asset_id, source_version_id, artifact_path, format, width, height, size_bytes, sha256, provenance_json, created_at, last_accessed_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" +
        " ON CONFLICT(cache_key) DO UPDATE SET asset_id = excluded.asset_id, source_version_id = excluded.source_version_id," +
        " artifact_path = excluded.artifact_path, format = excluded.format, width = excluded.width, height = excluded.height," +
        " size_bytes = excluded.size_bytes, sha256 = excluded.sha256, provenance_json = excluded.provenance_json," +
        " created_at = excluded.created_at, last_accessed_at = excluded.last_accessed_at"
      ).run(key, metadata.assetId || null, metadata.sourceVersionId, destination, metadata.format,
        metadata.width, metadata.height, data.byteLength, digest, JSON.stringify(metadata.provenance || {}), now, now);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      await fs.rm(destination, { force: true }).catch(() => {});
      throw error;
    }
    this.metrics.writes++;
    this.metrics.bytesWritten += data.byteLength;
    return {
      cacheKey: key, assetId: metadata.assetId || null, sourceVersionId: metadata.sourceVersionId,
      format: metadata.format, width: metadata.width, height: metadata.height,
      sizeBytes: data.byteLength, sha256: digest, provenance: metadata.provenance || {},
      createdAt: now, lastAccessedAt: now, data,
    };
  }

  async withArtifact(key, use) {
    if (typeof use !== "function") throw new TypeError("A cache artifact callback is required.");
    const release = await this._acquireReadSlot();
    this.pinned.add(key);
    try {
      const artifact = await this._getUnsafe(key);
      if (!artifact) return null;
      return await use(artifact);
    } finally {
      this.pinned.delete(key);
      release();
    }
  }

  async remove(key) {
    validateKey(key);
    const row = this.database.prepare("SELECT * FROM local_preview_cache WHERE cache_key = ?").get(key);
    if (!row) return false;
    await this._removeRow(row, true);
    return true;
  }

  snapshot() {
    const row = this.database.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(size_bytes), 0) AS bytes FROM local_preview_cache").get();
    return Object.freeze({ ...this.metrics, entries: row.entries, bytes: row.bytes, quotaBytes: this.maxBytes,
      maxArtifactBytes: this.maxArtifactBytes, maxConcurrentArtifactReads: 1, pinnedEntries: this.pinned.size });
  }

  _acquireReadSlot() {
    if (!this._readActive) {
      this._readActive = true;
      return Promise.resolve(() => this._releaseReadSlot());
    }
    if (this._readWaiters.length >= MAX_QUEUED_CACHE_READS) {
      return Promise.reject(cacheError("PREVIEW_CACHE_READ_QUEUE_FULL", "The encoded preview read queue is full. Retry after active consumers finish."));
    }
    return new Promise((resolve) => this._readWaiters.push(resolve));
  }

  _releaseReadSlot() {
    const next = this._readWaiters.shift();
    if (next) next(() => this._releaseReadSlot());
    else this._readActive = false;
  }

  async _makeRoom(incomingBytes) {
    if (incomingBytes > this.maxBytes) throw cacheError("PREVIEW_CACHE_QUOTA_EXCEEDED", "The encoded preview is larger than the entire cache quota.");
    let current = this.database.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM local_preview_cache").get().bytes;
    while (current + incomingBytes > this.maxBytes) {
      const candidates = this.database.prepare("SELECT * FROM local_preview_cache ORDER BY last_accessed_at ASC, created_at ASC").all();
      const candidate = candidates.find((entry) => !this.pinned.has(entry.cache_key));
      if (!candidate) throw cacheError("PREVIEW_CACHE_QUOTA_EXCEEDED", "All preview cache entries are in use and the cache quota is full.");
      await this._removeRow(candidate, true);
      current -= candidate.size_bytes;
      this.metrics.evictions++;
    }
  }

  async _removeRow(row, removeFile) {
    this.database.prepare("DELETE FROM local_preview_cache WHERE cache_key = ?").run(row.cache_key);
    if (removeFile && typeof row.artifact_path === "string" && path.resolve(row.artifact_path).startsWith(`${this.rootDirectory}${path.sep}`)) {
      await fs.rm(row.artifact_path, { force: true }).catch(() => {});
    }
  }
}

module.exports = { DEFAULT_MAX_ARTIFACT_BYTES, DEFAULT_QUOTA_BYTES, PreviewCache };
