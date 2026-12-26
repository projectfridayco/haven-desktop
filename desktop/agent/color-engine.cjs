const crypto = require("node:crypto");
const { constants: fsConstants } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { ImageContextFactory } = require("./image-context.cjs");
const { RAW_EXTENSIONS } = require("./raw-decoder.cjs");
const { cachePreviewContext, previewCacheKeyForVersion } = require("./preview-compat.cjs");

const COLOR_VERSION = "haven-basic-color-v2";
const LIGHTING_FEATURE_VERSION = "lighting-stats-v1-preview-v1-2560-rendered";
const LIGHTING_GROUP_VERSION = "lighting-groups-v1";
const PREVIEW_SPEC = Object.freeze({ maxLongEdge: 2560, rawPolicy: "rendered_required", colorSpace: "sRGB", version: "preview-v1" });
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ...RAW_EXTENSIONS]);
const IDENTITY = Object.freeze({ exposureEv: 0, temperature: 0, tint: 0, contrast: 1, highlights: 0, shadows: 0, saturation: 1 });

function colorError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function commitWithoutOverwrite(temporaryPath, outputDirectory, stem, extension = ".jpg") {
  let suffix = 1;
  while (true) {
    const name = `${stem}${suffix === 1 ? "" : `-${suffix}`}${extension}`;
    const destination = path.join(outputDirectory, name);
    try {
      await fs.link(temporaryPath, destination);
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
      return destination;
    } catch (error) {
      if (error?.code === "EEXIST") { suffix++; continue; }
      if (["EPERM", "ENOTSUP", "EOPNOTSUPP"].includes(error?.code)) {
        try {
          await fs.copyFile(temporaryPath, destination, fsConstants.COPYFILE_EXCL);
          await fs.rm(temporaryPath, { force: true }).catch(() => {});
          return destination;
        } catch (copyError) {
          if (copyError?.code === "EEXIST") { suffix++; continue; }
          throw copyError;
        }
      }
      throw error;
    }
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

function normalizeRecipe(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw colorError("COLOR_RECIPE_INVALID", "Choose valid color settings.");
  const mode = ["manual", "auto_basic", "studio_warm", "saved_recipes"].includes(input.mode) ? input.mode : "manual";
  const incoming = input.adjustments && typeof input.adjustments === "object" ? input.adjustments : {};
  const read = (key, fallback, min, max) => {
    const value = incoming[key] === undefined ? fallback : Number(incoming[key]);
    if (!Number.isFinite(value)) throw colorError("COLOR_RECIPE_INVALID", "Color settings must be finite numbers.");
    return clamp(value, min, max);
  };
  let adjustments = {
    exposureEv: read("exposureEv", IDENTITY.exposureEv, -1, 1),
    temperature: read("temperature", IDENTITY.temperature, -0.1, 0.1),
    tint: read("tint", IDENTITY.tint, -0.1, 0.1),
    contrast: read("contrast", IDENTITY.contrast, 0.75, 1.25),
    highlights: read("highlights", IDENTITY.highlights, -0.25, 0.25),
    shadows: read("shadows", IDENTITY.shadows, -0.25, 0.25),
    saturation: read("saturation", IDENTITY.saturation, 0.75, 1.25),
  };
  if (mode === "studio_warm") adjustments = { ...adjustments, temperature: 0.035, tint: 0.005, contrast: 1.02, saturation: 1.02 };
  return Object.freeze({ algorithmVersion: COLOR_VERSION, mode, adjustments: Object.freeze(adjustments) });
}

function autoBasicAdjustments(master) {
  const histogram = new Uint32Array(256);
  const pixels = master.width * master.height;
  let neutralRed = 0; let neutralGreen = 0; let neutralBlue = 0; let neutralCount = 0;
  for (let i = 0; i < master.data.length; i += 3) {
    const red = master.data[i] / 255; const green = master.data[i + 1] / 255; const blue = master.data[i + 2] / 255;
    const luminance = Math.round((0.2126 * red + 0.7152 * green + 0.0722 * blue) * 255);
    histogram[luminance]++;
    const maximum = Math.max(red, green, blue); const minimum = Math.min(red, green, blue);
    if (luminance >= 46 && luminance <= 224 && maximum > 0.02 && (maximum - minimum) / maximum <= 0.14) {
      neutralRed += red / maximum; neutralGreen += green / maximum; neutralBlue += blue / maximum; neutralCount++;
    }
  }
  const quantile = (fraction) => {
    const target = Math.ceil(pixels * fraction);
    let seen = 0;
    for (let level = 0; level < histogram.length; level++) {
      seen += histogram[level];
      if (seen >= target) return level / 255;
    }
    return 1;
  };
  const low = quantile(0.1); const median = quantile(0.5); const high = quantile(0.9);
  let exposureEv = median < 0.025 || median > 0.97 ? 0 : clamp(Math.log2(0.42 / median), -0.5, 0.5);
  if (high > 0.9) exposureEv = Math.min(exposureEv, clamp(Math.log2(0.97 / high), -0.5, 0.5));
  const contrastRange = high - low;
  const contrast = clamp(1 + (0.72 - contrastRange) * 0.22, 0.92, 1.08);
  const shadows = low < 0.2 ? clamp((0.2 - low) * 0.42, 0, 0.12) : 0;
  const highlights = high > 0.82 ? -clamp((high - 0.82) * 0.5, 0, 0.12) : 0;
  let temperature = 0; let tint = 0;
  if (neutralCount >= Math.max(64, Math.floor(pixels * 0.002))) {
    const red = neutralRed / neutralCount; const green = neutralGreen / neutralCount; const blue = neutralBlue / neutralCount;
    temperature = clamp((blue - red) * 0.35, -0.06, 0.06);
    tint = clamp(((red + blue) / 2 - green) * 0.35, -0.05, 0.05);
  }
  return Object.freeze({ exposureEv, temperature, tint, contrast, highlights, shadows, saturation: 1 });
}

function resolveAdjustments(recipe, item, master) {
  let effective = recipe;
  if (recipe.mode === "saved_recipes") {
    try { effective = item.recipeJson ? normalizeRecipe(JSON.parse(item.recipeJson)) : normalizeRecipe({}); }
    catch { effective = normalizeRecipe({}); }
  }
  const adjustments = effective.mode === "auto_basic" ? autoBasicAdjustments(master)
    : effective.mode === "studio_warm" ? normalizeRecipe({ mode: "studio_warm" }).adjustments
      : effective.adjustments;
  return { effective, adjustments };
}

function collectionRevision(items) {
  const ids = items.map((item) => [item.assetId, item.sourceVersionId]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return crypto.createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

async function lightingFeatures(context) {
  return context.feature({ type: "lighting-stats", version: LIGHTING_FEATURE_VERSION }, async () => {
    const image = await context.variant({ maxLongEdge: 512, interpolation: "lanczos3" });
    const pixels = image.width * image.height;
    const histogram = new Uint32Array(256);
    let red = 0; let green = 0; let blue = 0;
    let neutralRed = 0; let neutralGreen = 0; let neutralBlue = 0; let neutralCount = 0;
    for (let i = 0; i < image.data.length; i += 3) {
      const r = image.data[i] / 255; const g = image.data[i + 1] / 255; const b = image.data[i + 2] / 255;
      const y = Math.round((0.2126 * r + 0.7152 * g + 0.0722 * b) * 255);
      histogram[y]++;
      red += r; green += g; blue += b;
      const max = Math.max(r, g, b); const min = Math.min(r, g, b);
      if (y >= 46 && y <= 224 && max > 0.02 && (max - min) / max <= 0.14) {
        neutralRed += r / max; neutralGreen += g / max; neutralBlue += b / max; neutralCount++;
      }
    }
    const quantile = (fraction) => {
      const target = Math.ceil(pixels * fraction);
      let count = 0;
      for (let value = 0; value < histogram.length; value++) {
        count += histogram[value];
        if (count >= target) return value / 255;
      }
      return 0;
    };
    const capture = context.sourceMetadata?.capture || null;
    const cast = neutralCount >= Math.max(64, Math.floor(pixels * 0.002))
      ? [neutralRed / neutralCount, neutralGreen / neutralCount, neutralBlue / neutralCount]
      : null;
    return Object.freeze({
      featureVersion: LIGHTING_FEATURE_VERSION,
      medianLuminance: quantile(0.5),
      lowLuminance: quantile(0.1),
      highLuminance: quantile(0.9),
      meanRgb: [red / pixels, green / pixels, blue / pixels],
      neutralCast: cast,
      neutralSampleConfidence: cast ? "usable" : "insufficient_neutral_pixels",
      captureTimeMs: Number.isFinite(capture?.captureTimeMs) ? capture.captureTimeMs : null,
      cameraId: typeof capture?.cameraId === "string" ? capture.cameraId : null,
      dimensions: { width: image.width, height: image.height },
    });
  });
}

function lightingDistance(left, right) {
  const brightness = Math.abs(left.medianLuminance - right.medianLuminance);
  const contrastLeft = left.highLuminance - left.lowLuminance;
  const contrastRight = right.highLuminance - right.lowLuminance;
  const contrast = Math.abs(contrastLeft - contrastRight);
  const cast = left.neutralCast && right.neutralCast
    ? Math.max(...left.neutralCast.map((value, index) => Math.abs(value - right.neutralCast[index])))
    : 0;
  const timeDistanceMs = left.captureTimeMs !== null && right.captureTimeMs !== null
    ? Math.abs(left.captureTimeMs - right.captureTimeMs)
    : null;
  const compatible = brightness <= 0.14 && contrast <= 0.22 && cast <= 0.065 && (timeDistanceMs === null || timeDistanceMs <= 20 * 60 * 1000);
  return { compatible, score: brightness / 0.14 + contrast / 0.22 + cast / 0.065 };
}

function proposeLightingGroups(items) {
  const ordered = items.slice().sort((a, b) => {
    const left = a.features.captureTimeMs ?? Number.MAX_SAFE_INTEGER;
    const right = b.features.captureTimeMs ?? Number.MAX_SAFE_INTEGER;
    return left - right || a.assetId.localeCompare(b.assetId);
  });
  const groups = [];
  const candidateBuckets = new Map();
  const bucketCoordinates = (features) => [
    Math.floor(features.medianLuminance / 0.12),
    Math.floor((features.highLuminance - features.lowLuminance) / 0.2),
  ];
  for (const item of ordered) {
    const [brightnessBin, contrastBin] = bucketCoordinates(item.features);
    const nearbyGroups = new Set();
    for (let brightness = brightnessBin - 2; brightness <= brightnessBin + 2; brightness++) {
      for (let contrast = contrastBin - 2; contrast <= contrastBin + 2; contrast++) {
        const bucket = candidateBuckets.get(`${brightness}:${contrast}`) || [];
        for (const index of bucket) nearbyGroups.add(index);
      }
    }
    let best = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const groupIndex of nearbyGroups) {
      const group = groups[groupIndex];
      if (group.members.length >= 100) continue;
      const distance = lightingDistance(item.features, group.representative.features);
      if (distance.compatible && distance.score < bestScore) { best = group; bestScore = distance.score; }
    }
    if (best) best.members.push(item);
    else {
      const groupIndex = groups.length;
      groups.push({ representative: item, members: [item] });
      const bucketKey = `${brightnessBin}:${contrastBin}`;
      const bucket = candidateBuckets.get(bucketKey) || [];
      if (bucket.length >= 128) bucket.shift();
      bucket.push(groupIndex);
      candidateBuckets.set(bucketKey, bucket);
    }
  }
  return groups.filter((group) => group.members.length >= 2).map((group) => {
    const members = group.members.slice().sort((a, b) => a.assetId.localeCompare(b.assetId));
    const medianLuminance = members.reduce((sum, item) => sum + item.features.medianLuminance, 0) / members.length;
    const neutralCastMembers = members.filter((item) => item.features.neutralCast);
    const neutralCast = neutralCastMembers.length
      ? [0, 1, 2].map((index) => neutralCastMembers.reduce((sum, item) => sum + item.features.neutralCast[index], 0) / neutralCastMembers.length)
      : null;
    const contrastRange = members.reduce((sum, item) => sum + item.features.highLuminance - item.features.lowLuminance, 0) / members.length;
    return { members, summary: { version: LIGHTING_GROUP_VERSION, medianLuminance, contrastRange, neutralCast, neutralSampleCount: neutralCastMembers.length } };
  });
}

function correctRgb(master, adjustments) {
  const result = Buffer.allocUnsafe(master.data.length);
  const exposure = 2 ** adjustments.exposureEv;
  for (let i = 0; i < master.data.length; i += 3) {
    let r = master.data[i] / 255 * exposure * (1 + adjustments.temperature);
    let g = master.data[i + 1] / 255 * exposure * (1 + adjustments.tint);
    let b = master.data[i + 2] / 255 * exposure * (1 - adjustments.temperature);
    r = (r - 0.5) * adjustments.contrast + 0.5;
    g = (g - 0.5) * adjustments.contrast + 0.5;
    b = (b - 0.5) * adjustments.contrast + 0.5;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const tone = adjustments.shadows * (1 - luminance) ** 2 + adjustments.highlights * luminance ** 2;
    r += tone;
    g += tone;
    b += tone;
    const correctedLuminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = correctedLuminance + (r - correctedLuminance) * adjustments.saturation;
    g = correctedLuminance + (g - correctedLuminance) * adjustments.saturation;
    b = correctedLuminance + (b - correctedLuminance) * adjustments.saturation;
    result[i] = Math.round(clamp(r, 0, 1) * 255);
    result[i + 1] = Math.round(clamp(g, 0, 1) * 255);
    result[i + 2] = Math.round(clamp(b, 0, 1) * 255);
  }
  return result;
}

function recipeHash(recipe) {
  return crypto.createHash("sha256").update(JSON.stringify(canonical(recipe))).digest("hex");
}

class ColorEngine {
  constructor(database, { previewCache, previewCacheReady = Promise.resolve(), onProgress = () => {} } = {}) {
    this.database = database;
    this.previewCache = previewCache;
    this.previewCacheReady = previewCacheReady;
    this.onProgress = onProgress;
    this.groupingJobs = new Map();
    this.cancelledGroupRuns = new Set();
    this.exportJobs = new Map();
    this.cancelledExportRuns = new Set();
    this.activePreviewSession = null;
    this.previewReleaseTimer = null;
    this.database.prepare("UPDATE local_color_group_runs SET state = 'failed', finished_at = ? WHERE state = 'running'").run(Date.now());
    this.database.prepare(
      "UPDATE local_color_export_runs SET state = 'failed', error_json = ?, finished_at = ? WHERE state = 'running'"
    ).run(JSON.stringify([{ message: "The desktop closed before this Color export finished. Completed files remain in the output folder." }]), Date.now());
  }

  listSources(projectId) {
    return this.database.prepare(
      "SELECT f.id AS folderId, f.path, f.enabled, f.structure_json AS structureJson FROM local_color_sources s JOIN watch_folders f ON f.id = s.folder_id WHERE s.project_id = ? ORDER BY s.created_at"
    ).all(projectId).map((row) => ({
      folderId: row.folderId,
      name: path.basename(row.path),
      enabled: Boolean(row.enabled),
      groups: (() => { try { return (JSON.parse(row.structureJson || "{}").groups || []).map((group) => group.label); } catch { return []; } })(),
      ...this._folderCounts(row.folderId),
    }));
  }

  _folderCounts(folderId) {
    const rows = this.database.prepare("SELECT path, status, sha256, source_version_id AS sourceVersionId FROM local_media WHERE folder_id = ?").all(folderId);
    const counts = { ready: 0, verifying: 0, unsupported: 0 };
    for (const row of rows) {
      if (!IMAGE_EXTENSIONS.has(path.extname(row.path).toLowerCase())) counts.unsupported++;
      else if (row.status === "stabilizing" || row.status === "ready" && (!row.sha256 || !row.sourceVersionId)) counts.verifying++;
      else if (row.status === "ready" && row.sha256 && row.sourceVersionId) counts.ready++;
    }
    return counts;
  }

  listItems({ projectId, limit = 200, offset = 0 } = {}) {
    const safeLimit = Number.isInteger(limit) ? clamp(limit, 1, 500) : 200;
    const safeOffset = Number.isInteger(offset) ? clamp(offset, 0, 1_000_000) : 0;
    const supportedExtensions = [...IMAGE_EXTENSIONS];
    const extensionParameters = supportedExtensions.map(() => "?").join(",");
    return this.database.prepare(
      "SELECT m.asset_id AS assetId, m.source_version_id AS sourceVersionId, MIN(m.path) AS path," +
      " MIN(m.file_name) AS filename, MIN(m.size_bytes) AS sizeBytes, MIN(m.modified_at) AS modifiedAt," +
      " r.recipe_json AS recipeJson, r.status AS recipeStatus" +
      " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id JOIN local_color_sources s ON s.folder_id = f.id" +
      " LEFT JOIN local_color_recipes r ON r.asset_id = m.asset_id AND r.source_version_id = m.source_version_id" +
      " WHERE s.project_id = ? AND f.enabled = 1 AND m.status = 'ready' AND m.source_validation_required = 0" +
      ` AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL AND LOWER(m.extension) IN (${extensionParameters})` +
      " GROUP BY m.asset_id, m.source_version_id ORDER BY MIN(m.file_name) COLLATE NOCASE LIMIT ? OFFSET ?"
    ).all(projectId, ...supportedExtensions, safeLimit, safeOffset).filter((row) => IMAGE_EXTENSIONS.has(path.extname(row.path).toLowerCase())).map((row) => ({
      assetId: row.assetId,
      sourceVersionId: row.sourceVersionId,
      filename: row.filename,
      recipe: row.recipeJson ? JSON.parse(row.recipeJson) : null,
      recipeStatus: row.recipeStatus || null,
    }));
  }

  _allItems(projectId) {
    const items = [];
    for (let offset = 0; ; offset += 200) {
      const page = this.listItems({ projectId, limit: 200, offset });
      items.push(...page);
      if (page.length < 200) return items;
    }
  }

  listPresets() {
    return this.database.prepare(
      "SELECT preset_id AS presetId, name, recipe_json AS recipeJson, updated_at AS updatedAt FROM local_color_presets ORDER BY name COLLATE NOCASE"
    ).all().map((row) => ({ presetId: row.presetId, name: row.name, recipe: JSON.parse(row.recipeJson), updatedAt: row.updatedAt }));
  }

  savePreset(name, inputRecipe) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 60) throw colorError("COLOR_PRESET_NAME_INVALID", "Enter a preset name between 1 and 60 characters.");
    const recipe = normalizeRecipe(inputRecipe);
    if (recipe.mode === "saved_recipes") throw colorError("COLOR_PRESET_RECIPE_INVALID", "A reusable preset must contain manual, Auto Basic, or Studio Warm settings.");
    const cleanName = name.trim();
    const encoded = JSON.stringify(canonical(recipe));
    const existing = this.database.prepare("SELECT preset_id AS presetId, created_at AS createdAt FROM local_color_presets WHERE name = ? COLLATE NOCASE").get(cleanName);
    const presetId = existing?.presetId || crypto.randomUUID();
    const now = Date.now();
    this.database.prepare(
      "INSERT INTO local_color_presets (preset_id, name, recipe_json, recipe_hash, created_at, updated_at)" +
      " VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET recipe_json = excluded.recipe_json," +
      " recipe_hash = excluded.recipe_hash, updated_at = excluded.updated_at"
    ).run(presetId, cleanName, encoded, recipeHash(recipe), existing?.createdAt || now, now);
    return { presetId, name: cleanName, recipe, updatedAt: now };
  }

  startLightingGrouping(projectId) {
    if ([...this.groupingJobs.keys()].some((runId) => this.database.prepare("SELECT project_id FROM local_color_group_runs WHERE grouping_run_id = ?").get(runId)?.project_id === projectId)) throw colorError("COLOR_GROUPING_RUNNING", "Lighting groups are already being analyzed for this project.");
    const items = this._allItems(projectId);
    if (!items.length) throw colorError("COLOR_COLLECTION_EMPTY", "Add verified JPEG or supported RAW photos before grouping by lighting.");
    if (items.length > 10_000) throw colorError("COLOR_COLLECTION_TOO_LARGE", "Lighting suggestions are currently limited to 10,000 photos per run. Use smaller local folders and group them separately.");
    const groupingRunId = crypto.randomUUID();
    const revision = collectionRevision(items);
    this.database.prepare(
      "INSERT INTO local_color_group_runs (grouping_run_id, project_id, collection_revision, algorithm_version, state, progress_total, created_at)" +
      " VALUES (?, ?, ?, ?, 'running', ?, ?)"
    ).run(groupingRunId, projectId, revision, LIGHTING_GROUP_VERSION, items.length, Date.now());
    const promise = new Promise((resolve) => setImmediate(() => {
      void this._runLightingGrouping({ groupingRunId, projectId, revision, items }).then(resolve);
    }));
    this.groupingJobs.set(groupingRunId, promise);
    promise.finally(() => this.groupingJobs.delete(groupingRunId));
    this.onProgress({ groupingRunId, state: "running", done: 0, total: items.length });
    return { groupingRunId, total: items.length };
  }

  async autoColorWorkflow(projectId) {
    const items = this.database.prepare(
      "SELECT DISTINCT m.asset_id AS assetId, m.source_version_id AS sourceVersionId FROM local_media m" +
      " JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id = ? AND f.policy = 'desktop_compressed_upload' AND m.status = 'ready'" +
      " AND EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = f.project_id AND b.media_id = m.id AND b.source_version_id = m.source_version_id AND b.active = 1)" +
      " AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL AND NOT EXISTS (" +
      " SELECT 1 FROM local_cull_decisions d WHERE d.project_id = ? AND d.asset_id = m.asset_id AND d.decision = 'exclude')" +
      " ORDER BY m.file_name COLLATE NOCASE"
    ).all(projectId, projectId);
    let done = 0; let failed = 0; const errors = [];
    this.onProgress({ operation: "workflow-auto-color", state: "running", projectId, done, total: items.length });
    for (const row of items) {
      let context;
      try {
        const item = this._findItem(row.assetId, row.sourceVersionId);
        context = await this._openContext(item);
        const master = await context.master();
        const recipe = normalizeRecipe({ mode: "manual", adjustments: autoBasicAdjustments(master) });
        await context.assertSourceUnchanged();
        this._saveRecipe(item.assetId, item.sourceVersionId, { ...recipe, adjustments: recipe.adjustments });
      } catch (error) {
        failed++;
        if (errors.length < 20) errors.push(String(error?.message || "Automatic color correction failed.").slice(0, 300));
      } finally {
        context?.release(); done++;
        this.onProgress({ operation: "workflow-auto-color", state: "running", projectId, done, total: items.length });
      }
    }
    const result = { state: "completed", projectId, done, total: items.length, failed, errors };
    this.onProgress({ operation: "workflow-auto-color", ...result });
    return result;
  }

  cancelLightingGrouping(groupingRunId) {
    if (!this.groupingJobs.has(groupingRunId)) return false;
    this.cancelledGroupRuns.add(groupingRunId);
    return true;
  }

  getLightingGroups(projectId) {
    const run = this.database.prepare(
      "SELECT grouping_run_id AS groupingRunId, collection_revision AS collectionRevision, algorithm_version AS algorithmVersion," +
      " state, progress_total AS progressTotal, progress_done AS progressDone, group_count AS groupCount," +
      " error_message AS errorMessage, created_at AS createdAt, finished_at AS finishedAt" +
      " FROM local_color_group_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1"
    ).get(projectId);
    if (!run) return { state: "none", groups: [] };
    const items = this._allItems(projectId);
    const revision = collectionRevision(items);
    const stale = run.state === "completed" && revision !== run.collectionRevision;
    const state = stale ? "stale" : run.state;
    if (state !== "completed") return { ...run, state, groups: [] };
    const itemMap = new Map(items.map((item) => [`${item.assetId}\0${item.sourceVersionId}`, item]));
    const groupRows = this.database.prepare(
      "SELECT group_id AS groupId, member_count AS memberCount, feature_json AS featureJson," +
      " recipe_json AS recipeJson, recipe_applied_at AS recipeAppliedAt FROM local_color_lighting_groups" +
      " WHERE grouping_run_id = ? ORDER BY member_count DESC, group_id"
    ).all(run.groupingRunId);
    const memberQuery = this.database.prepare(
      "SELECT asset_id AS assetId, source_version_id AS sourceVersionId FROM local_color_lighting_members" +
      " WHERE group_id = ? ORDER BY member_order, asset_id"
    );
    const groups = groupRows.map((group) => ({
      groupId: group.groupId,
      memberCount: group.memberCount,
      summary: JSON.parse(group.featureJson),
      recipe: group.recipeJson ? JSON.parse(group.recipeJson) : null,
      recipeAppliedAt: group.recipeAppliedAt,
      members: memberQuery.all(group.groupId).map((member) => itemMap.get(`${member.assetId}\0${member.sourceVersionId}`)).filter(Boolean),
    }));
    return { ...run, state, groups };
  }

  async applyLightingGroupRecipe(projectId, groupId, inputRecipe) {
    if (typeof groupId !== "string" || groupId.length > 100) throw colorError("COLOR_GROUP_INVALID", "Choose a valid lighting group.");
    const recipe = normalizeRecipe(inputRecipe);
    if (recipe.mode === "saved_recipes") throw colorError("COLOR_GROUP_RECIPE_INVALID", "Choose a color recipe or Auto Basic to apply to this group.");
    const latest = this.getLightingGroups(projectId);
    if (latest.state !== "completed") throw colorError("COLOR_GROUPS_STALE", "Refresh the lighting groups before applying a recipe.");
    const group = latest.groups.find((item) => item.groupId === groupId);
    if (!group) throw colorError("COLOR_GROUP_NOT_FOUND", "This lighting group is no longer available.");
    const members = group.members.map((member) => this._findItem(member.assetId, member.sourceVersionId));
    const savedRecipe = { ...recipe, scope: "lighting_group", groupId };
    const encoded = JSON.stringify(canonical(savedRecipe));
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const item of members) this._saveRecipe(item.assetId, item.sourceVersionId, savedRecipe);
      this.database.prepare(
        "UPDATE local_color_lighting_groups SET recipe_json = ?, recipe_hash = ?, recipe_applied_at = ? WHERE group_id = ?"
      ).run(encoded, recipeHash(savedRecipe), Date.now(), groupId);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return { groupId, applied: members.length, recipe: savedRecipe };
  }

  async _runLightingGrouping({ groupingRunId, projectId, revision, items }) {
    const computed = [];
    try {
      await this.previewCacheReady;
      for (let index = 0; index < items.length; index++) {
        if (this.cancelledGroupRuns.has(groupingRunId)) {
          this.database.prepare("UPDATE local_color_group_runs SET state = 'cancelled', progress_done = ?, finished_at = ? WHERE grouping_run_id = ?")
            .run(index, Date.now(), groupingRunId);
          this.onProgress({ groupingRunId, state: "cancelled", done: index, total: items.length });
          return { groupingRunId, state: "cancelled" };
        }
        const item = items[index];
        let features = null;
        const cached = this.database.prepare(
          "SELECT feature_json AS featureJson FROM local_color_lighting_features WHERE source_version_id = ? AND feature_version = ?"
        ).get(item.sourceVersionId, LIGHTING_FEATURE_VERSION);
        if (cached) {
          try { features = JSON.parse(cached.featureJson); }
          catch { this.database.prepare("DELETE FROM local_color_lighting_features WHERE source_version_id = ? AND feature_version = ?").run(item.sourceVersionId, LIGHTING_FEATURE_VERSION); }
        }
        if (!features) {
          let context;
          try {
            const source = this._findItem(item.assetId, item.sourceVersionId);
            context = await this._openContext(source);
            features = await lightingFeatures(context);
            await context.assertSourceUnchanged();
            this.database.prepare(
              "INSERT OR REPLACE INTO local_color_lighting_features (source_version_id, feature_version, feature_json, created_at) VALUES (?, ?, ?, ?)"
            ).run(item.sourceVersionId, LIGHTING_FEATURE_VERSION, JSON.stringify(features), Date.now());
          } finally {
            context?.release();
          }
        }
        computed.push({ ...item, features });
        this.database.prepare("UPDATE local_color_group_runs SET progress_done = ? WHERE grouping_run_id = ?").run(index + 1, groupingRunId);
        if (index % 4 === 0 || index + 1 === items.length) {
          this.onProgress({ groupingRunId, state: "running", done: index + 1, total: items.length });
        }
      }
      if (this.cancelledGroupRuns.has(groupingRunId)) {
        this.database.prepare("UPDATE local_color_group_runs SET state = 'cancelled', progress_done = ?, finished_at = ? WHERE grouping_run_id = ?")
          .run(items.length, Date.now(), groupingRunId);
        this.onProgress({ groupingRunId, state: "cancelled", done: items.length, total: items.length });
        return { groupingRunId, state: "cancelled" };
      }
      if (collectionRevision(this._allItems(projectId)) !== revision) throw colorError("COLOR_COLLECTION_CHANGED", "The Color folder changed during lighting analysis. Run grouping again to include the latest photos.");
      const groups = proposeLightingGroups(computed);
      this.database.exec("BEGIN IMMEDIATE");
      try {
        const insertGroup = this.database.prepare(
          "INSERT INTO local_color_lighting_groups (group_id, grouping_run_id, member_count, feature_json, created_at) VALUES (?, ?, ?, ?, ?)"
        );
        const insertMember = this.database.prepare(
          "INSERT INTO local_color_lighting_members (group_id, asset_id, source_version_id, member_order) VALUES (?, ?, ?, ?)"
        );
        for (const group of groups) {
          const groupId = crypto.createHash("sha256").update(`${groupingRunId}\0${group.members.map((member) => `${member.assetId}:${member.sourceVersionId}`).join("\0")}`).digest("hex").slice(0, 64);
          insertGroup.run(groupId, groupingRunId, group.members.length, JSON.stringify(group.summary), Date.now());
          group.members.forEach((member, memberOrder) => insertMember.run(groupId, member.assetId, member.sourceVersionId, memberOrder));
        }
        this.database.prepare(
          "UPDATE local_color_group_runs SET state = 'completed', progress_done = ?, group_count = ?, finished_at = ? WHERE grouping_run_id = ?"
        ).run(items.length, groups.length, Date.now(), groupingRunId);
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      }
      this.onProgress({ groupingRunId, state: "completed", done: items.length, total: items.length, groupCount: groups.length });
      return { groupingRunId, state: "completed", groupCount: groups.length };
    } catch (error) {
      const cancelled = this.cancelledGroupRuns.has(groupingRunId);
      const state = cancelled ? "cancelled" : "failed";
      this.database.prepare(
        "UPDATE local_color_group_runs SET state = ?, error_message = ?, finished_at = ? WHERE grouping_run_id = ?"
      ).run(state, cancelled ? null : String(error?.message || "Lighting analysis failed.").slice(0, 500), Date.now(), groupingRunId);
      this.onProgress({ groupingRunId, state, done: computed.length, total: items.length, error: cancelled ? null : String(error?.message || "Lighting analysis failed.").slice(0, 500) });
      return { groupingRunId, state, error: cancelled ? null : String(error?.message || "Lighting analysis failed.").slice(0, 500) };
    } finally {
      this.cancelledGroupRuns.delete(groupingRunId);
    }
  }

  _findItem(assetId, sourceVersionId) {
    if (typeof assetId !== "string" || assetId.length > 100 || typeof sourceVersionId !== "string" || sourceVersionId.length > 100) {
      throw colorError("COLOR_ASSET_INVALID", "Choose a valid local image.");
    }
    const row = this.database.prepare(
      "SELECT m.asset_id AS assetId, m.source_version_id AS sourceVersionId, m.path, m.file_name AS filename," +
      " m.size_bytes AS sizeBytes, m.modified_at AS modifiedAt, r.recipe_json AS recipeJson FROM local_media m" +
      " JOIN local_color_sources s ON s.folder_id = m.folder_id JOIN watch_folders f ON f.id = m.folder_id" +
      " LEFT JOIN local_color_recipes r ON r.asset_id = m.asset_id AND r.source_version_id = m.source_version_id" +
      " WHERE m.asset_id = ? AND m.source_version_id = ? AND f.enabled = 1 AND m.status = 'ready'" +
      " AND m.source_validation_required = 0 AND m.sha256 IS NOT NULL LIMIT 1"
    ).get(assetId, sourceVersionId);
    if (!row) throw colorError("COLOR_SOURCE_NOT_READY", "This image is not ready for Color. Wait for local verification or refresh the source folder.");
    if (!IMAGE_EXTENSIONS.has(path.extname(row.path).toLowerCase())) throw colorError("COLOR_FORMAT_UNSUPPORTED", "Color currently supports JPEG and verified camera RAW files only.");
    return row;
  }

  async _openContext(item) {
    const stat = await fs.stat(item.path).catch(() => null);
    if (!stat) throw colorError("SOURCE_OFFLINE", "This local image is unavailable. Reconnect its folder to continue.");
    if (stat.size !== item.sizeBytes || Math.trunc(stat.mtimeMs) !== item.modifiedAt) {
      throw colorError("SOURCE_CHANGED", "This image changed after verification. Let folder scanning finish, then try again.");
    }
    return ImageContextFactory.open({ assetId: item.assetId, sourceVersionId: item.sourceVersionId, sourcePath: item.path }, PREVIEW_SPEC);
  }

  _releasePreviewSession() {
    clearTimeout(this.previewReleaseTimer);
    this.previewReleaseTimer = null;
    this.activePreviewSession?.context.release();
    this.activePreviewSession = null;
  }

  async _getPreviewContext(item) {
    const active = this.activePreviewSession;
    if (active?.assetId === item.assetId && active.sourceVersionId === item.sourceVersionId) {
      const stat = await fs.stat(item.path).catch(() => null);
      if (!stat || stat.size !== item.sizeBytes || Math.trunc(stat.mtimeMs) !== item.modifiedAt) {
        this._releasePreviewSession();
        throw colorError("SOURCE_CHANGED", "This image changed after verification. Let folder scanning finish, then try again.");
      }
      clearTimeout(this.previewReleaseTimer);
      this.previewReleaseTimer = null;
      return active.context;
    }
    this._releasePreviewSession();
    const context = await this._openContext(item);
    this.activePreviewSession = { assetId: item.assetId, sourceVersionId: item.sourceVersionId, context };
    return context;
  }

  closePreview(assetId, sourceVersionId) {
    if (this.activePreviewSession?.assetId !== assetId || this.activePreviewSession?.sourceVersionId !== sourceVersionId) return false;
    this._releasePreviewSession();
    return true;
  }

  _expirePreviewSession() {
    clearTimeout(this.previewReleaseTimer);
    this.previewReleaseTimer = setTimeout(() => this._releasePreviewSession(), 2 * 60 * 1000);
    this.previewReleaseTimer.unref?.();
  }

  async thumbnail(assetId, sourceVersionId, inputRecipe = null) {
    if (!this.previewCache) throw colorError("PREVIEW_CACHE_UNAVAILABLE", "The local preview cache is unavailable.");
    await this.previewCacheReady;
    const item = this._findItem(assetId, sourceVersionId);
    const context = await this._openContext(item);
    try {
      const storedRecipe = inputRecipe || (item.recipeJson ? JSON.parse(item.recipeJson) : null);
      if (storedRecipe) {
        let recipe;
        try { recipe = normalizeRecipe(storedRecipe); }
        catch { recipe = normalizeRecipe({}); }
        const master = await context.variant({ maxLongEdge: 600, interpolation: "lanczos3" });
        const { effective, adjustments } = resolveAdjustments(recipe, item, master);
        const rgb = correctRgb(master, adjustments);
        const output = await sharp(rgb, { raw: { width: master.width, height: master.height, channels: 3 }, limitInputPixels: 60_000_000 })
          .webp({ quality: 76, effort: 3 }).toBuffer();
        await context.assertSourceUnchanged();
        return { format: "webp", data: output, corrected: true, recipe: effective };
      }
      const preview = await cachePreviewContext(context, { cache: this.previewCache, maxEdge: 600, quality: 76 });
      await context.assertSourceUnchanged();
      return preview.artifact;
    } finally {
      context.release();
    }
  }

  async preview(assetId, sourceVersionId, inputRecipe = {}, { persist = true, cacheResult = true } = {}) {
    if (!this.previewCache) throw colorError("PREVIEW_CACHE_UNAVAILABLE", "The local preview cache is unavailable.");
    await this.previewCacheReady;
    const item = this._findItem(assetId, sourceVersionId);
    const recipe = normalizeRecipe(inputRecipe);
    const context = await this._getPreviewContext(item);
    try {
      const source = await cachePreviewContext(context, { cache: this.previewCache, maxEdge: 2560, quality: 84 });
      const master = await context.master();
      const { effective, adjustments } = resolveAdjustments(recipe, item, master);
      const hash = recipeHash({ algorithmVersion: COLOR_VERSION, mode: effective.mode, adjustments });
      const cacheKey = crypto.createHash("sha256").update(`${sourceVersionId}\0${context.previewSpec.version}\0${hash}\0color-preview-2560-webp-v2`).digest("hex");
      let corrected = cacheResult ? await this.previewCache.get(cacheKey) : null;
      if (!corrected) {
        const rgb = correctRgb(master, adjustments);
        const output = await sharp(rgb, { raw: { width: master.width, height: master.height, channels: 3 }, limitInputPixels: 60_000_000 })
          .resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true, kernel: "lanczos3" })
          .webp({ quality: 84, effort: 4 }).toBuffer({ resolveWithObject: true });
        await context.assertSourceUnchanged();
        const metadata = {
          assetId, sourceVersionId, format: "webp", width: output.info.width, height: output.info.height,
          provenance: { ...context.provenance, colorAlgorithmVersion: COLOR_VERSION, recipe: { mode: effective.mode, adjustments } },
        };
        corrected = cacheResult ? await this.previewCache.put(cacheKey, output.data, metadata) : { ...metadata, data: output.data };
      }
      await context.assertSourceUnchanged();
      if (persist && recipe.mode !== "saved_recipes") this._saveRecipe(assetId, sourceVersionId, { ...recipe, adjustments });
      return {
        assetId, sourceVersionId,
        before: `data:image/webp;base64,${source.artifact.data.toString("base64")}`,
        after: `data:image/webp;base64,${corrected.data.toString("base64")}`,
        recipe: { ...effective, adjustments },
      };
    } catch (error) {
      if (["SOURCE_CHANGED", "SOURCE_OFFLINE", "IMAGE_CONTEXT_RELEASED"].includes(error?.code)) this._releasePreviewSession();
      throw error;
    } finally {
      if (this.activePreviewSession?.context === context) this._expirePreviewSession();
    }
  }

  _saveRecipe(assetId, sourceVersionId, recipe) {
    const encoded = JSON.stringify(canonical(recipe));
    this.database.prepare(
      "INSERT INTO local_color_recipes (asset_id, source_version_id, recipe_json, recipe_hash, status, updated_at)" +
      " VALUES (?, ?, ?, ?, 'applied', ?) ON CONFLICT(asset_id, source_version_id) DO UPDATE SET" +
      " recipe_json = excluded.recipe_json, recipe_hash = excluded.recipe_hash, status = 'applied', updated_at = excluded.updated_at"
    ).run(assetId, sourceVersionId, encoded, recipeHash(recipe), Date.now());
  }

  _saveDerivative(item, outputPath, encoded, dimensions, recipe) {
    this.database.prepare(
      "INSERT INTO local_color_derivatives (derivative_id, asset_id, source_version_id, output_path, sha256, size_bytes, width, height, recipe_hash, created_at)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(crypto.randomUUID(), item.assetId, item.sourceVersionId, outputPath,
      crypto.createHash("sha256").update(encoded).digest("hex"), encoded.byteLength,
      dimensions.width, dimensions.height, recipeHash(recipe), Date.now());
  }

  getLatestExportRun(projectId) {
    const row = this.database.prepare(
      "SELECT export_run_id AS exportRunId, state, progress_total AS progressTotal, progress_done AS progressDone," +
      " exported, failed, error_json AS errorJson, output_directory AS outputDirectory, created_at AS createdAt, finished_at AS finishedAt" +
      " FROM local_color_export_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1"
    ).get(projectId);
    if (!row) return null;
    const { errorJson, outputDirectory, ...dto } = row;
    return { ...dto, errors: errorJson ? JSON.parse(errorJson) : [] };
  }

  startExport(projectId, inputRecipe, outputDirectory, compression = null) {
    if (typeof outputDirectory !== "string" || !outputDirectory) throw colorError("COLOR_OUTPUT_INVALID", "Choose an output folder for corrected copies.");
    const recipe = normalizeRecipe(inputRecipe);
    const options = compression ? {
      quality: Number.isInteger(compression.quality) ? Math.max(40, Math.min(95, compression.quality)) : 82,
      maxEdge: Number.isInteger(compression.maxEdge) ? Math.max(256, Math.min(8192, compression.maxEdge)) : 1600,
    } : null;
    if (this.exportJobs.size) throw colorError("COLOR_EXPORT_RUNNING", "A Color export is already in progress.");
    const items = this._allItems(projectId);
    if (!items.length) throw colorError("COLOR_COLLECTION_EMPTY", "No verified JPEG or supported RAW photos are linked to Color yet.");
    const exportRunId = crypto.randomUUID();
    const revision = collectionRevision(items);
    const encodedRecipe = JSON.stringify(canonical(recipe));
    const now = Date.now();
    this.database.prepare(
      "INSERT INTO local_color_export_runs (export_run_id, project_id, state, recipe_json, output_directory, progress_total, created_at)" +
      " VALUES (?, ?, 'running', ?, ?, ?, ?)"
    ).run(exportRunId, projectId, encodedRecipe, outputDirectory, items.length, now);
    const promise = new Promise((resolve) => setImmediate(() => {
      void this._runExport({ exportRunId, projectId, recipe, outputDirectory, revision, total: items.length, options }).then(resolve);
    }));
    this.exportJobs.set(exportRunId, promise);
    promise.finally(() => this.exportJobs.delete(exportRunId));
    this.onProgress({ operation: options ? "compress-edited" : "export", exportRunId, state: "running", done: 0, total: items.length, exported: 0, failed: 0 });
    return { exportRunId, total: items.length };
  }

  async compressForWorkflow(assetId, sourceVersionId, outputPath, { quality = 82, maxEdge = 1600 } = {}) {
    const item = this._findItem(assetId, sourceVersionId);
    const context = await this._openContext(item);
    try {
      const master = await context.master();
      const recipe = normalizeRecipe(item.recipeJson ? JSON.parse(item.recipeJson) : {});
      const { effective, adjustments } = resolveAdjustments(recipe, item, master);
      const rgb = correctRgb(master, adjustments);
      const resized = master.width > maxEdge || master.height > maxEdge
        ? await sharp(rgb, { raw: { width: master.width, height: master.height, channels: 3 }, limitInputPixels: 60_000_000 }).resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true, kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true })
        : { data: rgb, info: { width: master.width, height: master.height } };
      const encoded = await sharp(resized.data, { raw: { width: resized.info.width, height: resized.info.height, channels: 3 }, limitInputPixels: 60_000_000 }).webp({ quality, effort: 5, smartSubsample: true }).toBuffer();
      await context.assertSourceUnchanged();
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      const temporary = `${outputPath}.${process.pid}.${crypto.randomBytes(5).toString("hex")}.tmp`;
      await fs.writeFile(temporary, encoded, { flag: "wx" });
      await fs.rm(outputPath, { force: true });
      await fs.rename(temporary, outputPath);
      return { path: outputPath, sha256: crypto.createHash("sha256").update(encoded).digest("hex"), sizeBytes: encoded.byteLength, width: resized.info.width, height: resized.info.height, provenance: { processor: "workflow-color-compression", recipe: { mode: "manual", adjustments } } };
    } finally { context.release(); }
  }

  cancelExport(exportRunId) {
    if (!this.exportJobs.has(exportRunId)) return false;
    this.cancelledExportRuns.add(exportRunId);
    return true;
  }

  async _runExport({ exportRunId, projectId, recipe, outputDirectory, revision, total, options }) {
    const results = { exported: 0, failed: 0, errors: [] };
    let done = 0;
    try {
      await fs.mkdir(outputDirectory, { recursive: true });
      for (let offset = 0; ; offset += 200) {
        if (this.cancelledExportRuns.has(exportRunId)) break;
        if (collectionRevision(this._allItems(projectId)) !== revision) throw colorError("COLOR_COLLECTION_CHANGED", "The Color folder changed during export. Completed copies remain safe; run export again for the latest photos.");
        const items = this.listItems({ projectId, limit: 200, offset });
        if (!items.length) break;
        for (const row of items) {
          if (this.cancelledExportRuns.has(exportRunId)) break;
      let context;
      try {
        const item = this._findItem(row.assetId, row.sourceVersionId);
        context = await this._openContext(item);
        const master = await context.master();
        const { effective, adjustments } = resolveAdjustments(recipe, item, master);
        const rgb = correctRgb(master, adjustments);
        const outputMaxEdge = options?.maxEdge || Math.max(master.width, master.height);
        const outputRgb = options && (master.width > outputMaxEdge || master.height > outputMaxEdge)
          ? await sharp(rgb, { raw: { width: master.width, height: master.height, channels: 3 }, limitInputPixels: 60_000_000 })
            .resize({ width: outputMaxEdge, height: outputMaxEdge, fit: "inside", withoutEnlargement: true, kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true })
          : { data: rgb, info: { width: master.width, height: master.height } };
        const encoder = sharp(outputRgb.data, { raw: { width: outputRgb.info.width, height: outputRgb.info.height, channels: 3 }, limitInputPixels: 60_000_000 });
        const encoded = options
          ? await encoder.webp({ quality: options.quality, effort: 5, smartSubsample: true }).toBuffer()
          : await encoder.jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
        await context.assertSourceUnchanged();
        const stem = path.basename(item.filename, path.extname(item.filename)).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").slice(0, 140) || "image";
        const formatSuffix = options ? "-compressed" : "-color";
        const extension = options ? ".webp" : ".jpg";
        const temporary = path.join(outputDirectory, `.${stem}${formatSuffix}.${process.pid}.${crypto.randomBytes(5).toString("hex")}.tmp`);
        let destination;
        try {
          await fs.writeFile(temporary, encoded, { flag: "wx" });
          await context.assertSourceUnchanged();
          destination = await commitWithoutOverwrite(temporary, outputDirectory, `${stem}${formatSuffix}`, extension);
        } catch (error) {
          await fs.rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
        this.database.exec("BEGIN IMMEDIATE");
        try {
          this._saveRecipe(item.assetId, item.sourceVersionId, { ...effective, adjustments });
          this._saveDerivative(item, destination, encoded, { width: outputRgb.info.width, height: outputRgb.info.height }, { ...effective, adjustments });
          this.database.exec("COMMIT");
        } catch (error) {
          this.database.exec("ROLLBACK");
          await fs.rm(destination, { force: true }).catch(() => {});
          throw error;
        }
        results.exported++;
      } catch (error) {
        results.failed++;
        if (results.errors.length < 20) results.errors.push({ filename: row.filename, message: String(error?.message || "Color export failed.").slice(0, 300) });
      } finally {
        context?.release();
      }
          done++;
          this.database.prepare(
            "UPDATE local_color_export_runs SET progress_done = ?, exported = ?, failed = ?, error_json = ? WHERE export_run_id = ?"
          ).run(done, results.exported, results.failed, JSON.stringify(results.errors), exportRunId);
        this.onProgress({ operation: options ? "compress-edited" : "export", exportRunId, state: "running", done, total, exported: results.exported, failed: results.failed });
        }
        if (items.length < 200) break;
      }
      const cancelled = this.cancelledExportRuns.has(exportRunId);
      if (!cancelled && collectionRevision(this._allItems(projectId)) !== revision) throw colorError("COLOR_COLLECTION_CHANGED", "The Color folder changed during export. Completed copies remain safe; run export again for the latest photos.");
      const state = cancelled ? "cancelled" : results.failed ? "completed_with_errors" : "completed";
      this.database.prepare(
        "UPDATE local_color_export_runs SET state = ?, progress_done = ?, exported = ?, failed = ?, error_json = ?, finished_at = ? WHERE export_run_id = ?"
      ).run(state, done, results.exported, results.failed, JSON.stringify(results.errors), Date.now(), exportRunId);
      this.onProgress({ operation: options ? "compress-edited" : "export", exportRunId, state, done, total, exported: results.exported, failed: results.failed, errors: results.errors });
      return { exportRunId, state, done, total, ...results };
    } catch (error) {
      results.failed++;
      results.errors.push({ message: String(error?.message || "Color export failed.").slice(0, 300) });
      this.database.prepare(
        "UPDATE local_color_export_runs SET state = 'failed', progress_done = ?, exported = ?, failed = ?, error_json = ?, finished_at = ? WHERE export_run_id = ?"
      ).run(done, results.exported, results.failed, JSON.stringify(results.errors), Date.now(), exportRunId);
      this.onProgress({ operation: options ? "compress-edited" : "export", exportRunId, state: "failed", done, total, exported: results.exported, failed: results.failed, errors: results.errors });
      return { exportRunId, state: "failed", done, total, ...results };
    } finally {
      this.cancelledExportRuns.delete(exportRunId);
    }
  }
}

module.exports = { ColorEngine, COLOR_VERSION, normalizeRecipe, autoBasicAdjustments, correctRgb };
