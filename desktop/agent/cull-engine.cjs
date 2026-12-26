const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { ImageContextFactory } = require("./image-context.cjs");
const { RAW_EXTENSIONS } = require("./raw-decoder.cjs");
const { cachePreviewContext, previewCacheKeyForVersion } = require("./preview-compat.cjs");
const { detectFaceCount } = require("./embedding-indexer.cjs");

const FEATURE_VERSION = "cull-technical-v3";
const GROUP_VERSION = "cull-groups-v2";
const CONFIG_VERSION = "cull-config-v4";
const GROUP_PHOTO_MIN_FACES = 3;
const PREVIEW_SPEC = Object.freeze({ maxLongEdge: 2560, rawPolicy: "rendered_required", colorSpace: "sRGB", version: "preview-v1" });
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ...RAW_EXTENSIONS]);
const MAX_NEAR_CANDIDATE_PAIRS = 250_000;
const MAX_GROUP_COMPATIBILITY_CHECKS = 500_000;

const CULL_DIRECTORIES = [
  { id: "keep", label: "Keep", description: "Selected photos" },
  { id: "review", label: "In review", description: "Photos awaiting a decision" },
  { id: "rejected", label: "Rejected", description: "Duplicate candidates and photos excluded by you" },
  { id: "attention", label: "Needs attention", description: "Photos Cull could not analyze" },
];
const CULL_DIRECTORY_CASE = `CASE
  WHEN r.recommendation = 'error' AND COALESCE(d.decision, '') != 'keep' THEN 'attention'
  WHEN d.decision = 'exclude' THEN 'rejected'
  WHEN d.decision = 'keep' THEN 'keep'
  WHEN r.recommendation = 'keep' THEN 'keep'
  WHEN r.recommendation = 'review' THEN 'review'
  WHEN r.recommendation = 'reject_candidate' THEN 'rejected'
  ELSE 'attention' END`;

function cullError(code, message) {
  return Object.assign(new Error(message), { code });
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function featureKey() {
  return crypto.createHash("sha256").update(`${FEATURE_VERSION}\0${PREVIEW_SPEC.version}\0${PREVIEW_SPEC.maxLongEdge}\0${PREVIEW_SPEC.rawPolicy}\0orientation-srgb-v1`).digest("hex");
}

function collectionRevision(items) {
  const stable = items.map((item) => [item.assetId, item.sourceVersionId]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return crypto.createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

async function imageFeatures(context) {
  return context.feature({ type: "quality-and-phash", version: FEATURE_VERSION, input: context.previewSpec.version }, async () => {
    const master = await context.master();
    let faceCount = null;
    try {
      const faceInput = await sharp(master.data, {
        raw: { width: master.width, height: master.height, channels: 3 },
      }).resize(640, 640, { fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      faceCount = await detectFaceCount(faceInput, path.join(__dirname, "..", "models"));
    } catch {
      // Unknown face count must remain distinguishable from zero faces.
    }
    const analysis = await context.variant({ maxLongEdge: 1024, interpolation: "lanczos3" });
    const rgb = analysis.data;
    const { width, height } = analysis;
    const pixelCount = width * height;
    const luminance = new Uint8Array(pixelCount);
    const histogram = new Uint32Array(256);
    let sum = 0;
    let darkClip = 0;
    let brightClip = 0;
    for (let i = 0, p = 0; p < pixelCount; p++, i += 3) {
      const y = Math.round(0.2126 * rgb[i] + 0.7152 * rgb[i + 1] + 0.0722 * rgb[i + 2]);
      luminance[p] = y;
      histogram[y]++;
      sum += y;
      if (y <= 8) darkClip++;
      if (y >= 247) brightClip++;
    }
    let lapSum = 0;
    let lapSumSquares = 0;
    let lapCount = 0;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const index = y * width + x;
        const lap = luminance[index - 1] + luminance[index + 1] + luminance[index - width] + luminance[index + width] - 4 * luminance[index];
        lapSum += lap;
        lapSumSquares += lap * lap;
        lapCount++;
      }
    }
    const lapMean = lapCount ? lapSum / lapCount : 0;
    const laplacianVariance = lapCount ? Math.max(0, lapSumSquares / lapCount - lapMean * lapMean) : 0;
    const quantile = (fraction) => {
      const target = Math.ceil(pixelCount * fraction);
      let count = 0;
      for (let value = 0; value < histogram.length; value++) {
        count += histogram[value];
        if (count >= target) return value;
      }
      return 0;
    };
    const gray32 = await sharp(master.data, {
      raw: { width: master.width, height: master.height, channels: 3 },
      limitInputPixels: 60_000_000,
    }).greyscale().resize(32, 32, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
    const coefficients = [];
    for (let v = 0; v < 8; v++) {
      for (let u = 0; u < 8; u++) {
        let coefficient = 0;
        for (let y = 0; y < 32; y++) {
          const cy = Math.cos(((2 * y + 1) * v * Math.PI) / 64);
          for (let x = 0; x < 32; x++) {
            coefficient += gray32[y * 32 + x] * Math.cos(((2 * x + 1) * u * Math.PI) / 64) * cy;
          }
        }
        coefficients.push(coefficient);
      }
    }
    const sorted = coefficients.slice(1).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    let perceptualHash = 0n;
    coefficients.forEach((coefficient, index) => {
      if (coefficient > median) perceptualHash |= 1n << BigInt(63 - index);
    });
    const darkFraction = darkClip / pixelCount;
    const brightFraction = brightClip / pixelCount;
    const clippedFraction = darkFraction + brightFraction;
    return Object.freeze({
      featureVersion: FEATURE_VERSION,
      faceCount,
      inputVariantKey: master.variantKey,
      analysisDimensions: { width, height },
      sharpness: { laplacianVariance, score: null },
      exposure: {
        meanLuminance: sum / pixelCount,
        p10: quantile(0.10), p50: quantile(0.50), p90: quantile(0.90),
        darkClipFraction: darkFraction,
        brightClipFraction: brightFraction,
        score: clamp(1 - clippedFraction / 0.25, 0, 1),
      },
      perceptualHash: perceptualHash.toString(16).padStart(16, "0"),
      confidence: laplacianVariance > 1 ? "normal" : "low_texture_or_low_confidence",
      capture: context.sourceMetadata?.capture || null,
    });
  });
}

function hammingDistance(left, right) {
  let bits = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let count = 0;
  while (bits) {
    bits &= bits - 1n;
    count++;
  }
  return count;
}

function bands(hash) {
  const value = BigInt(`0x${hash}`);
  const result = [];
  let offset = 0n;
  for (let index = 0; index < 9; index++) {
    const width = index === 0 ? 8n : 7n;
    const mask = (1n << width) - 1n;
    result.push(`${index}:${((value >> offset) & mask).toString(16)}`);
    offset += width;
  }
  return result;
}

function makeBuckets(items, detectExactDuplicates) {
  const byHash = new Map();
  for (const item of items) {
    const fingerprint = detectExactDuplicates && item.sha256 ? item.sha256 : `asset:${item.assetId}`;
    if (!byHash.has(fingerprint)) byHash.set(fingerprint, []);
    byHash.get(fingerprint).push(item);
  }
  return [...byHash.entries()].map(([fingerprint, members]) => ({
    fingerprint,
    members: members.sort((a, b) => a.assetId.localeCompare(b.assetId)),
    representative: members.slice().sort((a, b) => a.assetId.localeCompare(b.assetId))[0],
  })).sort((a, b) => a.representative.assetId.localeCompare(b.representative.assetId));
}

function isBurstGroup(buckets, burstWindowSeconds) {
  const captures = buckets.map((bucket) => bucket.representative.features?.capture);
  if (captures.some((capture) => !capture?.cameraId || !Number.isFinite(capture.captureTimeMs))) return false;
  if (captures.some((capture) => capture.cameraId !== captures[0].cameraId)) return false;
  const times = captures.map((capture) => capture.captureTimeMs);
  return Math.max(...times) - Math.min(...times) <= burstWindowSeconds * 1000;
}

function buildGroups(items, config) {
  const buckets = makeBuckets(items, config.detectExactDuplicates);
  const exactGroups = buckets.filter((bucket) => bucket.members.length > 1);
  const nearCandidates = new Map();
  const bandBuckets = new Map();
  for (let index = 0; config.detectNearDuplicates && index < buckets.length; index++) {
    const hash = buckets[index].representative.features?.perceptualHash;
    if (!hash) continue;
    for (const band of bands(hash)) {
      const bucket = bandBuckets.get(band) || [];
      for (const other of bucket) {
        const key = `${other}:${index}`;
        if (!nearCandidates.has(key)) nearCandidates.set(key, { left: other, right: index });
        if (nearCandidates.size >= MAX_NEAR_CANDIDATE_PAIRS) break;
      }
      bucket.push(index);
      bandBuckets.set(band, bucket);
      if (nearCandidates.size >= MAX_NEAR_CANDIDATE_PAIRS) break;
    }
    if (nearCandidates.size >= MAX_NEAR_CANDIDATE_PAIRS) break;
  }
  const pairs = [];
  for (const pair of nearCandidates.values()) {
    const left = buckets[pair.left].representative;
    const right = buckets[pair.right].representative;
    if (!left.features?.perceptualHash || !right.features?.perceptualHash) continue;
    const distance = hammingDistance(left.features.perceptualHash, right.features.perceptualHash);
    if (distance <= config.phashHammingThreshold) pairs.push({ ...pair, distance });
  }
  pairs.sort((a, b) => a.distance - b.distance || a.left - b.left || a.right - b.right);
  const parent = buckets.map((_, index) => index);
  const members = buckets.map((_, index) => new Set([index]));
  let compatibilityChecks = 0;
  let compatibilityTruncated = false;
  const rootOf = (index) => {
    while (parent[index] !== index) { parent[index] = parent[parent[index]]; index = parent[index]; }
    return index;
  };
  for (const pair of pairs) {
    let leftRoot = rootOf(pair.left);
    let rightRoot = rootOf(pair.right);
    if (leftRoot === rightRoot) continue;
    let compatible = true;
    for (const leftIndex of members[leftRoot]) {
      for (const rightIndex of members[rightRoot]) {
        if (compatibilityChecks >= MAX_GROUP_COMPATIBILITY_CHECKS) {
          compatible = false;
          compatibilityTruncated = true;
          break;
        }
        compatibilityChecks++;
        const leftHash = buckets[leftIndex].representative.features.perceptualHash;
        const rightHash = buckets[rightIndex].representative.features.perceptualHash;
        if (hammingDistance(leftHash, rightHash) > config.phashHammingThreshold) { compatible = false; break; }
      }
      if (!compatible) break;
    }
    if (compatibilityTruncated) break;
    if (!compatible) continue;
    if (buckets[leftRoot].representative.assetId > buckets[rightRoot].representative.assetId) [leftRoot, rightRoot] = [rightRoot, leftRoot];
    parent[rightRoot] = leftRoot;
    for (const index of members[rightRoot]) members[leftRoot].add(index);
  }
  const nearGroups = new Map();
  for (let index = 0; index < buckets.length; index++) {
    const root = rootOf(index);
    if (members[root].size < 2) continue;
    if (!nearGroups.has(root)) nearGroups.set(root, []);
    nearGroups.get(root).push(buckets[index]);
  }
  const used = new Set();
  const groups = [];
  for (const [root, near] of nearGroups) {
    const sorted = near.sort((a, b) => a.representative.assetId.localeCompare(b.representative.assetId));
    const groupItems = sorted.flatMap((bucket) => bucket.members);
    groupItems.forEach((item) => used.add(item.assetId));
    groups.push({ kind: isBurstGroup(sorted, config.burstWindowSeconds) ? "burst" : "near_duplicate", items: groupItems, buckets: sorted });
  }
  for (const bucket of exactGroups) {
    if (bucket.members.some((item) => used.has(item.assetId))) continue;
    groups.push({ kind: "exact_duplicate", items: bucket.members, buckets: [bucket] });
    bucket.members.forEach((item) => used.add(item.assetId));
  }
  return {
    groups,
    ungrouped: items.filter((item) => !used.has(item.assetId)),
    comparisonTruncated: nearCandidates.size >= MAX_NEAR_CANDIDATE_PAIRS || compatibilityTruncated,
  };
}

function groupIdFor(group) {
  return `group-${crypto.createHash("sha256").update(group.items.map((item) => item.assetId).sort().join("\0")).digest("hex").slice(0, 16)}`;
}

function clippingReasons(features) {
  const exposure = features?.exposure;
  return [
    ...((exposure?.brightClipFraction || 0) > 0.12 ? ["BRIGHT_CLIPPING"] : []),
    ...((exposure?.darkClipFraction || 0) > 0.12 ? ["DARK_CLIPPING"] : []),
  ];
}

function rejectionReasons(item, features, selectedFeatures) {
  if (item.humanDecision === "exclude" && item.recommendation === "keep") return ["Excluded manually"];
  if (item.humanDecision === "keep" || item.recommendation === "keep") return [];
  const codes = item.reasonCodes || [];
  if (codes.includes("SOURCE_OFFLINE")) return ["Source folder is offline"];
  if (codes.includes("SOURCE_CHANGED")) return ["File changed during analysis"];
  if (codes.includes("UNREADABLE_SOURCE")) return ["File could not be read"];
  if (codes.includes("EXACT_DUPLICATE")) return ["Identical copy of another photo"];
  if (item.recommendation === "reject_candidate") {
    const reasons = [];
    const sharpness = features?.sharpness?.laplacianVariance;
    const selectedSharpness = selectedFeatures?.sharpness?.laplacianVariance;
    if (Number.isFinite(sharpness) && Number.isFinite(selectedSharpness) && sharpness < selectedSharpness) reasons.push("Less sharp than selected shots");
    const bright = features?.exposure?.brightClipFraction;
    const dark = features?.exposure?.darkClipFraction;
    if (Number.isFinite(bright) && bright > (selectedFeatures?.exposure?.brightClipFraction ?? Infinity)) reasons.push("More bright areas than selected shots");
    if (Number.isFinite(dark) && dark > (selectedFeatures?.exposure?.darkClipFraction ?? Infinity)) reasons.push("More dark areas than selected shots");
    return reasons.length ? reasons.slice(0, 2) : ["Similar shots scored higher"];
  }
  const reasons = [];
  const bright = features?.exposure?.brightClipFraction;
  const dark = features?.exposure?.darkClipFraction;
  if (codes.includes("BRIGHT_CLIPPING") || codes.includes("POSSIBLE_CLIPPING") && bright > 0.12) {
    reasons.push("Very bright highlights");
  }
  if (codes.includes("DARK_CLIPPING") || codes.includes("POSSIBLE_CLIPPING") && dark > 0.12) {
    reasons.push("Very dark shadows");
  }
  if (codes.includes("LOW_CONFIDENCE")) {
    reasons.push(!features ? "Sharpness unclear"
      : features.confidence === "normal" && item.groupId ? "Similar shots have equal sharpness"
        : "Too little detail to judge sharpness");
  }
  if (codes.includes("SIMILAR_SCORES_TOO_CLOSE") || (!reasons.length && item.groupId && item.recommendation === "review")) {
    reasons.push("Similar shots have close scores");
  }
  if (!reasons.length && codes.includes("POSSIBLE_CLIPPING")) reasons.push("Bright or dark areas lost detail");
  return reasons.length ? reasons : ["Reason unavailable for this run"];
}

function recommendGroups(items, config, _runId, decisionsByAsset, ignoredGroupIds = new Set()) {
  const errors = items.filter((item) => item.error);
  const grouped = buildGroups(items.filter((item) => !item.error), config);
  const recommendations = [];
  const ignoredItems = [];
  const add = (item, fields) => recommendations.push({
    assetId: item.assetId, sourceVersionId: item.sourceVersionId, ...fields,
    previewCacheKey: item.previewCacheKey || null,
    humanDecision: decisionsByAsset.get(item.assetId) || "unset",
  });
  for (const group of grouped.groups) {
    const id = groupIdFor(group);
    if (ignoredGroupIds.has(id)) {
      ignoredItems.push({ group, id });
      continue;
    }
    const ranked = group.buckets.map((bucket) => bucket.representative);
    const sharpValues = ranked.map((item) => Math.log1p(item.features?.sharpness?.laplacianVariance || 0));
    const sharpMin = Math.min(...sharpValues);
    const sharpMax = Math.max(...sharpValues);
    const scores = new Map();
    ranked.forEach((item, index) => {
      const sharpScore = sharpMax > sharpMin ? (sharpValues[index] - sharpMin) / (sharpMax - sharpMin) : 0.5;
      const exposureScore = item.features?.exposure?.score;
      const score = Number.isFinite(exposureScore) ? 0.65 * sharpScore + 0.35 * exposureScore : sharpScore;
      scores.set(item.assetId, { score, lowConfidence: sharpMax === sharpMin || item.features?.confidence !== "normal" });
    });
    ranked.sort((a, b) => scores.get(b.assetId).score - scores.get(a.assetId).score || a.assetId.localeCompare(b.assetId));
    // Preserve the best detected group portrait in each similar-shot sequence,
    // even when a technically stronger frame contains fewer people.
    const groupPortrait = ranked
      .filter((item) => item.features?.faceCount >= GROUP_PHOTO_MIN_FACES)
      .reduce((best, item) => !best || item.features.faceCount > best.features.faceCount ? item : best, null);
    const keepCount = group.kind === "exact_duplicate" ? 1
      : ranked.length >= config.similarGroupThreshold ? config.keepPerSimilarGroup : ranked.length;
    const sortedScore = ranked.map((item) => scores.get(item.assetId).score);
    const margin = sortedScore.length > keepCount ? sortedScore[keepCount - 1] - sortedScore[keepCount] : 0;
    const clearMargin = margin >= config.minimumRejectMargin;
    const featureRefs = ranked.flatMap((item) => item.featureKey ? [item.featureKey] : []);
    ranked.forEach((representative, index) => {
      const rank = index + 1;
      const quality = scores.get(representative.assetId);
      const unknownFaces = representative.features?.faceCount == null;
      const representativeRecommendation = representative === groupPortrait || (unknownFaces && group.kind !== "exact_duplicate") ? "keep" : group.kind === "exact_duplicate"
        ? (rank === 1 ? "keep" : "reject_candidate")
        : rank <= keepCount ? "keep" : clearMargin && !quality.lowConfidence ? "reject_candidate" : "review";
      const groupReason = group.kind === "exact_duplicate" ? "EXACT_DUPLICATE" : group.kind === "burst" ? "BURST_SEQUENCE" : "SIMILAR_SEQUENCE";
      const reasons = [groupReason];
      if (quality.lowConfidence) reasons.push("LOW_CONFIDENCE");
      if (rank > keepCount && group.kind !== "exact_duplicate") reasons.push(clearMargin ? "LOWER_RANKED_SIMILAR_SHOT" : "SIMILAR_SCORES_TOO_CLOSE");
      reasons.push(...clippingReasons(representative.features));
      add(representative, {
        groupId: id, groupKind: group.kind, groupRank: rank, technicalScore: quality.score,
        recommendation: representativeRecommendation, reasonCodes: reasons, featureRefs,
      });
      const bucket = group.buckets.find((entry) => entry.representative.assetId === representative.assetId);
      for (const duplicate of bucket.members.filter((item) => item.assetId !== representative.assetId)) {
        add(duplicate, {
          groupId: id, groupKind: group.kind, groupRank: rank, technicalScore: quality.score,
          recommendation: "reject_candidate", reasonCodes: ["EXACT_DUPLICATE", groupReason], featureRefs,
        });
      }
    });
  }
  for (const item of grouped.ungrouped) {
    const reasons = [];
    if ((item.features?.confidence || "") !== "normal") reasons.push("LOW_CONFIDENCE");
    reasons.push(...clippingReasons(item.features));
    const preserve = item.features?.faceCount >= GROUP_PHOTO_MIN_FACES || item.features?.faceCount == null;
    add(item, { groupId: null, groupKind: null, groupRank: null, technicalScore: null, recommendation: preserve || !reasons.length ? "keep" : "review", reasonCodes: reasons, featureRefs: item.featureKey ? [item.featureKey] : [] });
  }
  for (const { group, id } of ignoredItems) {
    for (const item of group.items) {
      const reasons = ["GROUP_IGNORED_BY_PHOTOGRAPHER"];
      if ((item.features?.confidence || "") !== "normal") reasons.push("LOW_CONFIDENCE");
      reasons.push(...clippingReasons(item.features));
      const preserve = item.features?.faceCount >= GROUP_PHOTO_MIN_FACES || item.features?.faceCount == null;
      add(item, { groupId: id, groupKind: "ignored", groupRank: null, technicalScore: null, recommendation: preserve || reasons.length === 1 ? "keep" : "review", reasonCodes: reasons, featureRefs: item.featureKey ? [item.featureKey] : [] });
    }
  }
  for (const item of errors) {
    const reason = item.error?.code === "SOURCE_OFFLINE" ? "SOURCE_OFFLINE" : item.error?.code === "SOURCE_CHANGED" ? "SOURCE_CHANGED" : "UNREADABLE_SOURCE";
    add(item, { groupId: null, groupKind: null, groupRank: null, technicalScore: null, recommendation: "error", reasonCodes: [reason], featureRefs: [] });
  }
  return { recommendations, comparisonTruncated: grouped.comparisonTruncated };
}

class CullEngine {
  constructor(database, { onProgress = () => {}, previewSpec = PREVIEW_SPEC, previewCache = null, previewCacheReady = Promise.resolve() } = {}) {
    this.database = database;
    this.onProgress = onProgress;
    this.previewSpec = previewSpec;
    this.previewCache = previewCache;
    this.previewCacheReady = previewCacheReady;
    this.cancelled = new Set();
    this.running = new Map();
    this.directoryPreviews = new Map();
    this.database.prepare(
      "UPDATE local_cull_runs SET state = 'failed', finished_at = ?, summary_json = ? WHERE state = 'running'"
    ).run(Date.now(), JSON.stringify({ error: "The desktop closed before this cull run finished.", code: "APP_INTERRUPTED" }));
  }

  start({ projectId, albumId = null, config = {}, workflowBatch = false }) {
    if (typeof projectId !== "string" || !projectId) throw cullError("CULL_PROJECT_REQUIRED", "Choose a project before starting Cull.");
    const normalized = this._normalizeConfig(config);
    const album = albumId || null;
    const items = this._listItems(projectId, album, workflowBatch);
    const runId = crypto.randomUUID();
    const revision = collectionRevision(items);
    const now = Date.now();
    this.database.prepare(
      "INSERT INTO local_cull_runs (cull_run_id, project_id, album_id, collection_revision, config_json, config_version, state, progress_total, progress_done, created_at)" +
      " VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 0, ?)"
    ).run(runId, projectId, album, revision, JSON.stringify(normalized), CONFIG_VERSION, items.length, now);
    const promise = new Promise((resolve) => setImmediate(() => {
      void this._run({ runId, projectId, albumId: album, items, config: normalized, revision }).then(resolve);
    }));
    this.running.set(runId, promise);
    promise.finally(() => this.running.delete(runId));
    return { runId, collectionRevision: revision, total: items.length };
  }

  cancel(runId) {
    if (!this.running.has(runId)) return false;
    this.cancelled.add(runId);
    return true;
  }

  async shutdown() {
    for (const runId of this.running.keys()) this.cancelled.add(runId);
    await Promise.allSettled([...this.running.values()]);
  }

  setDecision(runId, assetId, decision, offset = 0, directory = "all") {
    if (!new Set(["keep", "exclude", "unset"]).has(decision)) throw cullError("CULL_DECISION_INVALID", "Choose keep, exclude, or restore the recommendation.");
    const run = this.database.prepare("SELECT project_id AS projectId, album_id AS albumId FROM local_cull_runs WHERE cull_run_id = ?").get(runId);
    if (!run) throw cullError("CULL_RUN_NOT_FOUND", "This Cull run is no longer available.");
    const exists = this.database.prepare("SELECT 1 AS present FROM local_cull_recommendations WHERE cull_run_id = ? AND asset_id = ?").get(runId, assetId);
    if (!exists) throw cullError("CULL_ASSET_NOT_IN_RUN", "This asset is not part of the selected Cull run.");
    this.database.prepare(
      "INSERT INTO local_cull_decisions (project_id, album_id, asset_id, decision, updated_at) VALUES (?, ?, ?, ?, ?)" +
      " ON CONFLICT(project_id, album_id, asset_id) DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at"
    ).run(run.projectId, run.albumId || "", assetId, decision, Date.now());
    this.directoryPreviews.delete(runId);
    return this.getRun(runId, { offset, directory });
  }

  setGroupOverride(runId, groupId, ignored, offset = 0, directory = "all") {
    if (typeof ignored !== "boolean") throw cullError("CULL_GROUP_OVERRIDE_INVALID", "Choose whether to ignore or restore this group.");
    const run = this.database.prepare("SELECT project_id AS projectId, album_id AS albumId, config_json AS configJson FROM local_cull_runs WHERE cull_run_id = ?").get(runId);
    if (!run) throw cullError("CULL_RUN_NOT_FOUND", "This Cull run is no longer available.");
    const group = this.database.prepare("SELECT 1 AS present FROM local_cull_recommendations WHERE cull_run_id = ? AND group_id = ? LIMIT 1").get(runId, groupId);
    if (!group) throw cullError("CULL_GROUP_NOT_FOUND", "This suggested group is no longer available.");
    if (ignored) {
      this.database.prepare(
        "INSERT INTO local_cull_group_overrides (project_id, album_id, group_id, action, updated_at) VALUES (?, ?, ?, 'ignore', ?)" +
        " ON CONFLICT(project_id, album_id, group_id) DO UPDATE SET action = 'ignore', updated_at = excluded.updated_at"
      ).run(run.projectId, run.albumId || "", groupId, Date.now());
      this.database.prepare(
        "UPDATE local_cull_recommendations SET group_kind = 'ignored', group_rank = NULL, technical_score = NULL," +
        " recommendation = 'keep', reason_codes_json = ? WHERE cull_run_id = ? AND group_id = ?"
      ).run(JSON.stringify(["GROUP_IGNORED_BY_PHOTOGRAPHER"]), runId, groupId);
      this.directoryPreviews.delete(runId);
      return { ignored: true, run: this.getRun(runId, { offset, directory }) };
    }
    this.database.prepare("DELETE FROM local_cull_group_overrides WHERE project_id = ? AND album_id = ? AND group_id = ?")
      .run(run.projectId, run.albumId || "", groupId);
    const config = JSON.parse(run.configJson);
    const nextRun = this.start({ projectId: run.projectId, albumId: run.albumId, config });
    return { ignored: false, nextRun };
  }

  listSources(projectId, albumId = null) {
    return this.database.prepare(
      "SELECT f.id AS folderId, f.path, f.enabled, f.structure_json AS structureJson FROM local_cull_sources s JOIN watch_folders f ON f.id = s.folder_id" +
      " WHERE s.project_id = ? AND s.album_id IS ? ORDER BY f.added_at"
    ).all(projectId, albumId || null).map((row) => ({
      folderId: row.folderId,
      name: path.basename(row.path),
      enabled: Boolean(row.enabled),
      groups: (() => { try { return (JSON.parse(row.structureJson || "{}").groups || []).map((group) => group.label); } catch { return []; } })(),
      ...this._sourceCounts(row.folderId),
    }));
  }

  getSourceReadiness(projectId, albumId = null, workflowBatch = false) {
    const sources = this.database.prepare(
      "SELECT f.id AS folderId, f.enabled FROM local_cull_sources s JOIN watch_folders f ON f.id = s.folder_id" +
      " WHERE s.project_id = ?" + (workflowBatch ? "" : " AND s.album_id IS ?")
    ).all(...(workflowBatch ? [projectId] : [projectId, albumId || null]));
    const totals = { sourceCount: sources.length, activeSourceCount: 0, ready: 0, verifying: 0, unavailable: 0, unsupported: 0 };
    for (const source of sources) {
      if (!source.enabled) continue;
      totals.activeSourceCount++;
      const counts = this._sourceCounts(source.folderId);
      for (const key of ["ready", "verifying", "unavailable", "unsupported"]) totals[key] += counts[key];
    }
    return totals;
  }

  _sourceCounts(folderId) {
    const supported = new Set([".jpg", ".jpeg", ...RAW_EXTENSIONS]);
    const records = this.database.prepare(
      "SELECT path, extension, status, source_validation_required AS sourceValidationRequired, sha256, source_version_id AS sourceVersionId" +
      " FROM local_media WHERE folder_id = ?"
    ).all(folderId);
    const counts = { ready: 0, verifying: 0, unavailable: 0, unsupported: 0 };
    for (const record of records) {
      const extension = path.extname(record.path || "").toLowerCase();
      if (!supported.has(extension)) {
        counts.unsupported++;
      } else if (record.status === "offline" || record.status === "missing") {
        counts.unavailable++;
      } else if (record.status === "stabilizing" || record.sourceValidationRequired ||
          (record.status === "ready" && (!record.sha256 || !record.sourceVersionId))) {
        counts.verifying++;
      } else if (record.status === "ready" && record.sha256 && record.sourceVersionId) {
        counts.ready++;
      }
    }
    return counts;
  }

  unlinkSource(projectId, albumId, folderId) {
    const result = this.database.prepare("DELETE FROM local_cull_sources WHERE project_id = ? AND album_id IS ? AND folder_id = ?")
      .run(projectId, albumId || null, folderId);
    return { removed: result.changes > 0, sources: this.listSources(projectId, albumId) };
  }

  getRun(runId, { offset = 0, limit = 100, directory = "all" } = {}) {
    offset = Number.isInteger(offset) ? clamp(offset, 0, 1_000_000) : 0;
    limit = Number.isInteger(limit) ? clamp(limit, 1, 100) : 100;
    const run = this.database.prepare("SELECT * FROM local_cull_runs WHERE cull_run_id = ?").get(runId);
    if (!run) throw cullError("CULL_RUN_NOT_FOUND", "This Cull run is no longer available.");
    const groupId = typeof directory === "string" && /^group:group-[a-f0-9]{16}$/.test(directory) ? directory.slice(6) : null;
    if (!groupId && directory !== "all" && !CULL_DIRECTORIES.some((item) => item.id === directory)) directory = "all";
    const counts = this.database.prepare(
      `SELECT ${CULL_DIRECTORY_CASE} AS directory, COUNT(*) AS total FROM local_cull_recommendations r` +
      " LEFT JOIN local_cull_decisions d ON d.project_id = ? AND d.album_id = ? AND d.asset_id = r.asset_id" +
      " WHERE r.cull_run_id = ? GROUP BY directory"
    ).all(run.project_id, run.album_id || "", runId);
    const countByDirectory = new Map(counts.map((item) => [item.directory, item.total]));
    const total = counts.reduce((sum, item) => sum + item.total, 0);
    let previews = this.directoryPreviews.get(runId);
    if (!previews) previews = this.database.prepare(
      `SELECT assetId, directory FROM (SELECT r.asset_id AS assetId, ${CULL_DIRECTORY_CASE} AS directory,` +
      ` ROW_NUMBER() OVER (PARTITION BY ${CULL_DIRECTORY_CASE} ORDER BY CASE WHEN r.preview_cache_key IS NOT NULL THEN 0 ELSE 1 END, r.asset_id) AS position` +
      " FROM local_cull_recommendations r LEFT JOIN local_cull_decisions d ON d.project_id = ? AND d.album_id = ? AND d.asset_id = r.asset_id" +
      " WHERE r.cull_run_id = ?) WHERE position <= 6 ORDER BY position, directory"
    ).all(run.project_id, run.album_id || "", runId);
    if (run.state !== "running") {
      this.directoryPreviews.set(runId, previews);
      while (this.directoryPreviews.size > 10) this.directoryPreviews.delete(this.directoryPreviews.keys().next().value);
    }
    const previewIds = new Map();
    for (const preview of previews) {
      if (!previewIds.has(preview.directory)) previewIds.set(preview.directory, []);
      previewIds.get(preview.directory).push(preview.assetId);
    }
    const allPreviewAssetIds = [0, 1, 2, 3, 4, 5].flatMap((position) =>
      CULL_DIRECTORIES.map((item) => previewIds.get(item.id)?.[position]).filter(Boolean)
    ).slice(0, 6);
    const similarGroup = groupId ? this.database.prepare(
      "SELECT group_id AS id, group_kind AS kind, COUNT(*) AS count FROM local_cull_recommendations" +
      " WHERE cull_run_id = ? AND group_id = ? GROUP BY group_id, group_kind"
    ).get(runId, groupId) || null : null;
    const count = groupId ? similarGroup?.count || 0 : directory === "all" ? total : countByDirectory.get(directory) || 0;
    offset = count ? Math.min(offset, Math.floor((count - 1) / limit) * limit) : 0;
    const recommendations = this.database.prepare(
      "SELECT r.asset_id AS assetId, r.source_version_id AS sourceVersionId, r.group_id AS groupId," +
      " r.group_kind AS groupKind, r.group_rank AS groupRank, r.technical_score AS technicalScore," +
      " r.recommendation, r.reason_codes_json AS reasonCodesJson, r.preview_cache_key AS previewCacheKey," +
      " r.feature_refs_json AS featureRefsJson," +
      " (SELECT f.feature_json FROM local_cull_features f WHERE f.source_version_id = r.source_version_id AND f.feature_key = ? ORDER BY f.created_at DESC LIMIT 1) AS featureJson," +
      " CASE WHEN r.recommendation = 'reject_candidate' THEN (SELECT f.feature_json FROM local_cull_recommendations s JOIN local_cull_features f ON f.source_version_id = s.source_version_id AND f.feature_key = ?" +
      " WHERE s.cull_run_id = r.cull_run_id AND s.group_id = r.group_id AND s.recommendation = 'keep'" +
      " ORDER BY s.group_rank DESC, f.created_at DESC LIMIT 1) END AS selectedFeatureJson," +
      " (SELECT m.file_name FROM local_media m WHERE m.asset_id = r.asset_id AND m.source_version_id = r.source_version_id" +
      " ORDER BY CASE m.status WHEN 'ready' THEN 0 WHEN 'offline' THEN 1 ELSE 2 END LIMIT 1) AS filename," +
      " (SELECT m.path FROM local_media m WHERE m.asset_id = r.asset_id AND m.source_version_id = r.source_version_id" +
      " ORDER BY CASE m.status WHEN 'ready' THEN 0 WHEN 'offline' THEN 1 ELSE 2 END LIMIT 1) AS _path," +
      " d.decision AS humanDecision" +
      " FROM local_cull_recommendations r" +
      " LEFT JOIN local_cull_decisions d ON d.project_id = ? AND d.album_id = ? AND d.asset_id = r.asset_id" +
      ` WHERE r.cull_run_id = ? AND (? = 'all' OR (? IS NOT NULL AND r.group_id = ?) OR ${CULL_DIRECTORY_CASE} = ?)` +
      " ORDER BY CASE r.recommendation WHEN 'keep' THEN 0 WHEN 'review' THEN 1 WHEN 'reject_candidate' THEN 2 ELSE 3 END," +
      " r.group_id, r.group_rank, filename LIMIT ? OFFSET ?"
    ).all(featureKey(), featureKey(), run.project_id, run.album_id || "", runId, directory, groupId, groupId, directory, limit, offset).map((item) => {
      const reasonCodes = JSON.parse(item.reasonCodesJson);
      let features = null;
      let selectedFeatures = null;
      try { features = item.featureJson ? JSON.parse(item.featureJson) : null; } catch { /* Older feature data may be unavailable. */ }
      try { selectedFeatures = item.selectedFeatureJson ? JSON.parse(item.selectedFeatureJson) : null; } catch { /* Older feature data may be unavailable. */ }
      const humanDecision = item.humanDecision || "unset";
      return {
      assetId: item.assetId, sourceVersionId: item.sourceVersionId, filename: item.filename || "Source unavailable",
      groupId: item.groupId, groupKind: item.groupKind, groupRank: item.groupRank,
      technicalScore: item.technicalScore, recommendation: item.recommendation,
      reasonCodes, featureRefs: JSON.parse(item.featureRefsJson),
      rejectionReasons: rejectionReasons({ ...item, reasonCodes, humanDecision }, features, selectedFeatures),
      previewCacheKey: item.previewCacheKey || null,
      humanDecision, available: Boolean(item._path),
      };
    });
    return {
      runId: run.cull_run_id, projectId: run.project_id, albumId: run.album_id,
      collectionRevision: run.collection_revision, config: JSON.parse(run.config_json), state: run.state,
      progress: { done: run.progress_done, total: run.progress_total },
      directory, similarGroup,
      directories: CULL_DIRECTORIES.map((item) => ({ ...item, count: countByDirectory.get(item.id) || 0, previewAssetIds: previewIds.get(item.id) || [] })),
      allPreviewAssetIds,
      recommendationPage: { offset, limit, total: count, allTotal: total },
      summary: run.summary_json ? JSON.parse(run.summary_json) : null,
      createdAt: run.created_at, finishedAt: run.finished_at, recommendations,
    };
  }

  getLatest(projectId, albumId = null) {
    const row = this.database.prepare(
      "SELECT cull_run_id AS runId FROM local_cull_runs WHERE project_id = ? AND album_id IS ? ORDER BY created_at DESC LIMIT 1"
    ).get(projectId, albumId || null);
    return row ? this.getRun(row.runId) : null;
  }

  async getPreview(runId, assetId) {
    if (!this.previewCache) throw cullError("PREVIEW_CACHE_UNAVAILABLE", "The local preview cache is unavailable.");
    await this.previewCacheReady;
    const run = this.database.prepare("SELECT project_id AS projectId, album_id AS albumId FROM local_cull_runs WHERE cull_run_id = ?").get(runId);
    if (!run) throw cullError("CULL_RUN_NOT_FOUND", "This Cull run is no longer available.");
    const recommendation = this.database.prepare(
      "SELECT source_version_id AS sourceVersionId, preview_cache_key AS previewCacheKey FROM local_cull_recommendations WHERE cull_run_id = ? AND asset_id = ?"
    ).get(runId, assetId);
    if (!recommendation) throw cullError("CULL_ASSET_NOT_IN_RUN", "This asset is not part of the selected Cull run.");
    const cached = recommendation.previewCacheKey ? await this.previewCache.get(recommendation.previewCacheKey) : null;
    if (cached) return cached;
    const source = this.database.prepare(
      "SELECT m.path, m.size_bytes AS sizeBytes, m.modified_at AS modifiedAt" +
      " FROM local_media m JOIN local_cull_sources s ON s.folder_id = m.folder_id" +
      " JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE m.asset_id = ? AND m.source_version_id = ? AND s.project_id = ? AND s.album_id IS ?" +
      " AND f.enabled = 1 AND m.status = 'ready' AND m.source_validation_required = 0 LIMIT 1"
    ).get(assetId, recommendation.sourceVersionId, run.projectId, run.albumId || null);
    if (!source) throw cullError("SOURCE_OFFLINE", "This original is unavailable. Reconnect its folder to regenerate the preview.");
    const stat = await fs.stat(source.path).catch(() => null);
    if (!stat || stat.size !== source.sizeBytes || Math.trunc(stat.mtimeMs) !== source.modifiedAt) {
      throw cullError("SOURCE_CHANGED", "The source changed after this Cull run. Rescan the folder before previewing it.");
    }
    const context = await ImageContextFactory.open({ assetId, sourceVersionId: recommendation.sourceVersionId, sourcePath: source.path }, this.previewSpec);
    try {
      const result = await cachePreviewContext(context, { cache: this.previewCache, maxEdge: 1024, quality: 80 });
      await context.assertSourceUnchanged();
      return result.artifact;
    } finally {
      context.release();
    }
  }

  _normalizeConfig(config) {
    const similarGroupThreshold = Number.isInteger(config.similarGroupThreshold) ? clamp(config.similarGroupThreshold, 2, 100) : 5;
    const keepPerSimilarGroup = clamp(Number.isInteger(config.keepPerSimilarGroup) ? config.keepPerSimilarGroup : 2, 1, Math.min(10, similarGroupThreshold - 1));
    const phashHammingThreshold = Number.isInteger(config.phashHammingThreshold) ? clamp(config.phashHammingThreshold, 0, 8) : 8;
    const burstWindowSeconds = Number.isFinite(config.burstWindowSeconds) ? clamp(config.burstWindowSeconds, 0.25, 10) : 2;
    const strictness = ["conservative", "balanced", "strict"].includes(config.strictness) ? config.strictness : "conservative";
    return Object.freeze({
      mode: "assisted", strictness,
      groupAlgorithmVersion: GROUP_VERSION,
      featureVersion: FEATURE_VERSION,
      detectExactDuplicates: config.detectExactDuplicates !== false,
      detectNearDuplicates: config.detectNearDuplicates !== false,
      similarGroupThreshold, keepPerSimilarGroup, phashHammingThreshold, burstWindowSeconds,
      minimumRejectMargin: { conservative: 0.25, balanced: 0.15, strict: 0.10 }[strictness],
      weights: { sharpness: 0.65, exposure: 0.35 },
      requireReview: true, preserveUniqueImages: true,
    });
  }

  _listItems(projectId, albumId, workflowBatch = false) {
    const rows = this.database.prepare(
      "SELECT m.asset_id AS assetId, m.source_version_id AS sourceVersionId, MIN(m.sha256) AS sha256," +
      " MIN(m.path) AS path, MIN(m.file_name) AS filename, MIN(m.extension) AS extension," +
      " MIN(m.size_bytes) AS sizeBytes, MIN(m.modified_at) AS modifiedAt" +
      " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " JOIN local_cull_sources s ON s.folder_id = f.id" +
      " WHERE f.enabled = 1 AND s.project_id = ?" + (workflowBatch ? "" : " AND COALESCE(s.album_id, '') = ?") +
      " AND m.status = 'ready' AND m.source_validation_required = 0 AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL" +
      (workflowBatch ? " AND EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = s.project_id AND b.media_id = m.id AND b.source_version_id = m.source_version_id AND b.active = 1)" : "") +
      " GROUP BY m.asset_id, m.source_version_id ORDER BY m.asset_id"
    ).all(...(workflowBatch ? [projectId] : [projectId, albumId || ""]));
    return rows.filter((row) => IMAGE_EXTENSIONS.has(path.extname(row.path).toLowerCase())).map((row) => ({
      ...row, features: null, featureKey: featureKey(), error: null,
      previewCacheKey: previewCacheKeyForVersion(row.sourceVersionId, this.previewSpec, { maxEdge: 1024, quality: 80 }),
    }));
  }

  async _run({ runId, projectId, albumId, items, config, revision }) {
    let done = 0;
    let processed = 0;
    let featureHits = 0;
    let failed = 0;
    try {
      await this.previewCacheReady;
      for (const item of items) {
        if (this.cancelled.has(runId)) break;
        try {
          const before = await fs.stat(item.path);
          if (before.size !== item.sizeBytes || Math.trunc(before.mtimeMs) !== item.modifiedAt) {
            throw cullError("SOURCE_CHANGED", "The source changed after its version was verified. Rescan this folder and retry Cull.");
          }
        } catch (error) {
          item.error = { code: error?.code === "ENOENT" ? "SOURCE_OFFLINE" : error?.code || "SOURCE_UNREADABLE", message: String(error?.message || "The source is unavailable.").slice(0, 500) };
          failed++;
        }
        let cached = null;
        if (!item.error) {
          cached = this.database.prepare(
            "SELECT feature_json AS featureJson FROM local_cull_features WHERE source_version_id = ? AND input_variant_key = ? AND feature_key = ?"
          ).get(item.sourceVersionId, `master:${this.previewSpec.version}:${this.previewSpec.maxLongEdge}`, item.featureKey);
          if (cached) {
            try {
              item.features = JSON.parse(cached.featureJson);
              if (item.features.featureVersion !== FEATURE_VERSION || !item.features.perceptualHash) throw new Error("Feature version mismatch");
              featureHits++;
            } catch {
              this.database.prepare("DELETE FROM local_cull_features WHERE source_version_id = ? AND input_variant_key = ? AND feature_key = ?")
                .run(item.sourceVersionId, `master:${this.previewSpec.version}:${this.previewSpec.maxLongEdge}`, item.featureKey);
              cached = null;
            }
          }
        }
        if (!cached && !item.error) {
          let context;
          try {
            context = await ImageContextFactory.open({ assetId: item.assetId, sourceVersionId: item.sourceVersionId, sourcePath: item.path }, this.previewSpec);
            item.features = await imageFeatures(context);
            if (this.previewCache) await cachePreviewContext(context, { cache: this.previewCache, maxEdge: 1024, quality: 80 });
            await context.assertSourceUnchanged();
            this.database.prepare(
              "INSERT OR REPLACE INTO local_cull_features (source_version_id, input_variant_key, feature_key, feature_json, created_at) VALUES (?, ?, ?, ?, ?)"
            ).run(item.sourceVersionId, item.features.inputVariantKey, item.featureKey, JSON.stringify(item.features), Date.now());
            processed++;
          } catch (error) {
            item.error = { code: error?.code || "CULL_FEATURE_FAILED", message: String(error?.message || "Image analysis failed.").slice(0, 500) };
            failed++;
          } finally {
            context?.release();
          }
        }
        if (!item.error) {
          const after = await fs.stat(item.path).catch(() => null);
          if (!after || after.size !== item.sizeBytes || Math.trunc(after.mtimeMs) !== item.modifiedAt) {
            item.error = { code: "SOURCE_CHANGED", message: "The source changed during Cull analysis; rescan and retry this item." };
            item.features = null;
            failed++;
          }
        }
        done++;
        this.database.prepare("UPDATE local_cull_runs SET progress_done = ? WHERE cull_run_id = ?").run(done, runId);
        this.onProgress({ runId, projectId, albumId, done, total: items.length, filename: item.filename, state: "running" });
      }

      const decisions = this.database.prepare("SELECT asset_id AS assetId, decision FROM local_cull_decisions WHERE project_id = ? AND album_id = ?").all(projectId, albumId || "");
      const ignoredGroups = new Set(this.database.prepare(
        "SELECT group_id AS groupId FROM local_cull_group_overrides WHERE project_id = ? AND album_id = ? AND action = 'ignore'"
      ).all(projectId, albumId || "").map((item) => item.groupId));
      const analyzedItems = this.cancelled.has(runId)
        ? items.filter((item) => item.features || item.error)
        : items;
      const proposed = recommendGroups(analyzedItems, config, runId, new Map(decisions.map((item) => [item.assetId, item.decision])), ignoredGroups);
      const insert = this.database.prepare(
        "INSERT OR REPLACE INTO local_cull_recommendations (cull_run_id, asset_id, source_version_id, group_id, group_kind, group_rank, technical_score, recommendation, reason_codes_json, preview_cache_key, feature_refs_json)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      this.database.exec("BEGIN IMMEDIATE");
      try {
        for (const item of proposed.recommendations) {
          insert.run(runId, item.assetId, item.sourceVersionId, item.groupId, item.groupKind, item.groupRank,
            item.technicalScore, item.recommendation, JSON.stringify(item.reasonCodes), item.previewCacheKey, JSON.stringify(item.featureRefs));
        }
        const state = this.cancelled.has(runId) ? "cancelled" : "completed";
        const summary = {
          processed, featureCacheHits: featureHits, failed,
          keep: proposed.recommendations.filter((item) => item.recommendation === "keep").length,
          review: proposed.recommendations.filter((item) => item.recommendation === "review").length,
          rejectCandidates: proposed.recommendations.filter((item) => item.recommendation === "reject_candidate").length,
          errors: proposed.recommendations.filter((item) => item.recommendation === "error").length,
          warnings: [
            "Technical scores are heuristic and not calibrated probabilities or aesthetic judgments.",
            "Burst groups require matching camera identity and capture time within the configured window, plus a visual pHash match.",
            ...(this.cancelled.has(runId) ? ["The run was cancelled; recommendations include only items analyzed before cancellation."] : []),
            ...(proposed.comparisonTruncated ? ["Near-duplicate comparisons reached the configured candidate-pair safety cap."] : []),
          ],
          collectionRevision: revision,
        };
        this.database.prepare("UPDATE local_cull_runs SET state = ?, summary_json = ?, finished_at = ?, progress_done = ? WHERE cull_run_id = ?")
          .run(state, JSON.stringify(summary), Date.now(), done, runId);
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      this.database.prepare("UPDATE local_cull_runs SET state = 'failed', summary_json = ?, finished_at = ? WHERE cull_run_id = ?")
        .run(JSON.stringify({ error: String(error?.message || "Cull failed.").slice(0, 1000), code: error?.code || "CULL_RUN_FAILED" }), Date.now(), runId);
    } finally {
      this.cancelled.delete(runId);
      this.onProgress({ runId, projectId, albumId, done, total: items.length, state: this.getRun(runId).state });
    }
    return this.getRun(runId);
  }
}

module.exports = { CONFIG_VERSION, FEATURE_VERSION, CullEngine, hammingDistance, imageFeatures };
