const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, safeStorage, shell, Tray } = require("electron");
const { requestCloudApi } = require("./agent/cloud-api-request.cjs");
const { mergeProjectSummaries } = require("./agent/project-cache.cjs");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const { resourceLimits, runAdaptiveBatch } = require("./agent/adaptive-workers.cjs");
const { Transform, Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { getVolumeRoot, normalizeRelativePath, sha256File, validateDriveMarker } = require("./agent/catalog.cjs");
const { FACE_MODEL_VERSION, FACE_VECTOR_SIZE, TEXT_MODEL_ID, TEXT_MODEL_VERSION, TEXT_VECTOR_SIZE, embedSearchText } = require("./agent/embedding-indexer.cjs");
const { indexInWorker: indexCompressedImage } = require("./agent/index-worker-pool.cjs");
const { compressImage, RAW_EXTENSIONS } = require("./agent/image-processor.cjs");
const { runCloudPhotoPipeline } = require("./agent/cloud-photo-pipeline.cjs");
const { recordManualSource, resolveManualSource, resolveRegisteredSource } = require("./agent/persistent-source.cjs");
const { renderPublishedOriginal } = require("./agent/published-original.cjs");
const { deliveryActions, runWorkflowAction } = require("./agent/workflow-catalog.js");
const { runUniversalWorkflow, resolveEventWorkflow, validateDeliveryPlan } = require("./agent/universal-workflows.cjs");
const { matchesOriginalSource, validOriginalRequest, dictionarySources, locateDictionarySource } = require("./agent/original-delivery.cjs");
const { createUniversalWorkflowStore } = require("./agent/universal-workflow-store.cjs");
const { createUniversalReviewStore } = require("./agent/universal-review.cjs");
const { referenceConfirmedSources } = require("./agent/selection-raw-output.cjs");
const { createSelectionNotifications } = require("./agent/selection-notifications.cjs");
const { createEventProcesses } = require("./agent/event-processes.cjs");
const { createSelectedOriginals, isSelectedDirectory } = require("./agent/selected-originals.cjs");
const { readPhotoAssociation, findRawAssociation } = require("./agent/raw-association.cjs");
const { findVisualRawAssociation } = require("./agent/raw-visual-match.cjs");
const { ImageContextFactory } = require("./agent/image-context.cjs");
const { openLocalDatabase, recordAssetLocation, recordSourceVersion } = require("./agent/local-store.cjs");
const { acknowledgeNewWorkflowBatch } = require("./agent/workflow-batches.cjs");
const { CullEngine } = require("./agent/cull-engine.cjs");
const { ColorEngine } = require("./agent/color-engine.cjs");
const { CompressionEngine, IMAGE_EXTENSIONS } = require("./agent/compression-engine.cjs");
const { PreviewCache } = require("./agent/preview-cache.cjs");
const { Worker } = require("node:worker_threads");
const { openDictionary, addRoot, searchDictionary, dictionaryHistory, archiveFolders } = require("./agent/dictionary-store.cjs");
const { pullDrive, publishRoot } = require("./agent/archive-sync.cjs");
const { dictionaryPreview } = require("./agent/dictionary-preview.cjs");
const { verifiedPhotoPreview } = require("./agent/verified-photo-preview.cjs");
const { albumRoutePlan, albumRouteForRelativePath, analyzeFolder, isExcludedRelativePath } = require("./agent/folder-understanding.cjs");
const { listAlbumDirectories, recordWatchDirectories } = require("./agent/watch-directories.cjs");

const MEDIA_EXTENSIONS = new Set([
  ...RAW_EXTENSIONS,
  ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".heic", ".heif",
  ".raw", ".arw", ".cr2", ".cr3", ".nef", ".nrw", ".dng", ".raf", ".orf",
  ".rw2", ".pef", ".srw", ".mov", ".mp4", ".m4v", ".avi", ".mkv", ".mts",
  ".m2ts", ".mpg", ".mpeg", ".webm",
]);
const COMPRESSIBLE_IMAGE_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".heic", ".heif", ".avif",
]);
const FILE_STABILITY_MS = 5000;
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const SCAN_DEBOUNCE_MS = 700;

async function queueRawAssociation(cloud, projectId, mediaFileId, sourcePath, sourceSha256) {
  if (!dictionaryDb || ![".jpg", ".jpeg"].includes(path.extname(sourcePath).toLowerCase())) return false;
  try {
  if ((await sha256File(sourcePath)).sha256 !== sourceSha256) return false;
  const keys = await readPhotoAssociation(sourcePath);
  const workspace = readSetting("cloudWorkspaceId", "");
  const raw = findRawAssociation(dictionaryDb, keys, workspace) ||
    await findVisualRawAssociation(dictionaryDb, sourcePath, workspace, sha256File);
  if (!raw || raw.sha256 === sourceSha256) return false;
    database.exec("CREATE TABLE IF NOT EXISTS local_raw_link_outbox (workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, media_id TEXT NOT NULL, source_hash TEXT NOT NULL, raw_hash TEXT NOT NULL, raw_size INTEGER NOT NULL, PRIMARY KEY(workspace_id, media_id, source_hash))");
    database.prepare("INSERT OR IGNORE INTO local_raw_link_outbox VALUES (?, ?, ?, ?, ?, ?)")
      .run(readSetting("cloudWorkspaceId", ""), projectId, mediaFileId, sourceSha256, raw.sha256, raw.sizeBytes);
    await flushRawAssociations(cloud);
    return true;
  } catch (error) { console.warn("RAW association could not be recorded:", error.message); return false; }
}

let flushingRawLinks = false;
async function flushRawAssociations(cloud) {
  if (!cloud || flushingRawLinks || !database) return;
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_raw_link_outbox'").get()) return;
  flushingRawLinks = true;
  try {
    const rows = database.prepare("SELECT * FROM local_raw_link_outbox WHERE workspace_id = ?").all(readSetting("cloudWorkspaceId", ""));
    for (const row of rows) {
      try {
        await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${row.project_id}/raw-links`, {
          mediaFileId: row.media_id, sourceSha256: row.source_hash, rawSha256: row.raw_hash, rawSize: row.raw_size,
        }, "PUT");
        database.prepare("DELETE FROM local_raw_link_outbox WHERE workspace_id=? AND media_id=? AND source_hash=?")
          .run(row.workspace_id, row.media_id, row.source_hash);
      } catch { /* Retry when the cloud connection is available. */ }
    }
  } finally { flushingRawLinks = false; }
}

function isPathWithin(parentPath, childPath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

app.name = "Studio Haven";

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

let windowRef;
let tray;
let database;
let universalWorkflowStore;
let universalReviewStore;
let selectionNotifications;
let eventProcesses;
let selectedOriginals;

function recordEventProcess(entry) {
  if (eventProcesses.update(readSetting("cloudWorkspaceId", ""), entry)) publishSnapshot();
}

function originalFilesBusy(projectId) {
  if (scanning || processingImages.size || uploadingItems.size || handlingOriginalFile) return true;
  return Boolean(database.prepare("SELECT 1 FROM local_workflow_runs WHERE project_id = ? AND state IN ('culling', 'auto_color', 'delivering') LIMIT 1").get(projectId) ||
    database.prepare("SELECT 1 FROM local_cull_runs WHERE project_id = ? AND state = 'running' LIMIT 1").get(projectId) ||
    database.prepare("SELECT 1 FROM local_color_group_runs WHERE project_id = ? AND state = 'running' LIMIT 1").get(projectId) ||
    database.prepare("SELECT 1 FROM local_color_export_runs WHERE project_id = ? AND state = 'running' LIMIT 1").get(projectId));
}

async function eventArchiveLocations(event, identity, onlyHash = null) {
  if (!["original_requested", "selection_confirmed"].includes(event) || typeof identity !== "string" || !/^[a-f0-9-]{36}$/i.test(identity)) {
    throw new Error("Choose a valid workflow.");
  }
  const workspace = readSetting("cloudWorkspaceId", "");
  const entry = eventProcesses.get(workspace, event, identity);
  if (!entry) throw new Error("This workflow is unavailable.");
  const sources = eventProcesses.sources(workspace, event, identity);
  if (event === "selection_confirmed" && !sources.length) {
    const cloud = getCloudConfig();
    if (cloud) {
      const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/selection-events?id=${identity}`, undefined, "GET").catch(() => null);
      const selection = result?.selections?.find(item => item.id === identity && item.projectId === entry.projectId);
      if (selection) {
        const recovered = selection.media.map(media => ({ hash: media.sha256, size: media.sizeBytes, filename: media.filename }));
        eventProcesses.update(workspace, { ...entry, sources: recovered });
        sources.push(...eventProcesses.sources(workspace, event, identity));
        for (const media of selection.media) {
          if (!/^[a-f0-9]{64}$/i.test(media.sha256 || "") || !Number.isSafeInteger(Number(media.sizeBytes))) continue;
          const source = await resolveRegisteredSource(database, media.registeredSource) ||
            await resolveManualSource(database, entry.projectId, media.sha256, Number(media.sizeBytes));
          if (source) eventProcesses.saveLocations(workspace, event, identity, [{ hash: media.sha256, path: source.path }]);
        }
      }
    }
  }
  let manifest = null;
  if (event === "selection_confirmed") {
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(app.getPath("userData"), "Retrieved RAW", identity, "selection.json"), "utf8"));
    } catch { /* A selection may still be waiting for retrieval. */ }
    if (!sources.length && manifest?.selectionId === identity) {
      for (const file of manifest.files || []) {
        const copy = path.join(app.getPath("userData"), "Retrieved RAW", identity, path.basename(file.filename || ""));
        const stat = await fsp.stat(copy).catch(() => null);
        if (stat?.isFile() && /^[a-f0-9]{64}$/i.test(file.sha256 || "")) {
          sources.push({ hash: file.sha256, size: stat.size, filename: file.galleryFilename || file.filename });
        }
      }
    }
  }
  const localSources = database.prepare("SELECT DISTINCT m.path FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE m.sha256 = ? AND m.size_bytes = ? AND m.status = 'ready' AND f.enabled = 1");
  const results = [];
  for (const source of sources) {
    if (onlyHash && source.hash !== onlyHash) continue;
    const locations = [];
    const seen = new Set();
    const add = async (filePath, kind) => {
      if (!filePath) return;
      const key = path.resolve(filePath).toLowerCase();
      if (seen.has(key)) return;
      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat?.isFile() || stat.size !== source.size) return;
      seen.add(key);
      locations.push({ path: filePath, kind });
    };
    for (const row of eventProcesses.locations(workspace, event, identity, source.hash)) await add(row.path, "Matched source");
    for (const row of localSources.all(source.hash, source.size)) await add(row.path, "Watched folder");
    if (dictionaryDb) {
      const indexed = await locateDictionarySource(dictionaryDb, source.hash, source.size, workspace);
      await add(indexed?.path, "Archive folder");
    }
    results.push({ ...source, locations });
  }
  return results;
}
const reviewNotifications = new Map();
let reviewNoticeTimer;
const queuedReviewNotices = new Map();

function notifyUniversalReview(review) {
  sendNotificationUpdate();
  if (!Notification.isSupported()) return;
  queuedReviewNotices.set(review.id, review);
  if (reviewNoticeTimer) return;
  reviewNoticeTimer = setTimeout(() => {
    reviewNoticeTimer = null;
    const reviews = [...queuedReviewNotices.values()];
    queuedReviewNotices.clear();
    const notice = new Notification({
      title: "Human review required",
      body: reviews.length === 1 ? `${reviews[0].label} is waiting for review. Open Haven Desktop to approve.`
        : `${reviews.length} workflow items are waiting for review. Open Haven Desktop to approve.`,
    });
    for (const review of reviews) reviewNotifications.set(review.id, notice);
    notice.on("click", () => openNotificationPanel());
    const release = () => { for (const review of reviews) reviewNotifications.delete(review.id); };
    notice.on("close", release);
    notice.on("failed", release);
    notice.show();
  }, 750);
}

function sendNotificationUpdate() {
  if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send("desktop:notifications-changed");
}

function openNotificationPanel() {
  if (!windowRef || windowRef.isDestroyed()) createWindow();
  const win = windowRef;
  win.show();
  win.focus();
  const send = () => { if (!win.isDestroyed()) win.webContents.send("desktop:open-notifications"); };
  if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", send);
  else send();
}

function decideUniversalReview(id, decision) {
  const workspace = readSetting("cloudWorkspaceId", "");
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) ||
      !universalReviewStore.decide(id, decision, workspace)) throw new Error("This review is no longer available.");
  reviewNotifications.get(id)?.close();
  reviewNotifications.delete(id);
  if (decision === "APPROVE") {
    database.prepare("UPDATE local_media SET processing_status = 'pending' WHERE processing_status = 'review_wait'").run();
    scheduleImageProcessing();
  }
  void processOriginalRequests();
  void processConfirmedSelections();
  sendNotificationUpdate();
}

function universalReviewApproved(event, identity, plan, label) {
  return universalReviewStore.check(event, identity, plan, label, readSetting("cloudWorkspaceId", ""));
}

function eventWorkflowPlan(event) {
  return resolveEventWorkflow(event, universalWorkflowStore.list(readSetting("cloudWorkspaceId", "")));
}
let cullEngine;
let colorEngine;
let compressionEngine;
let previewCacheReady;
let paused = false;
let quitting = false;
let cullShutdownComplete = false;
let scanTimer;
let reconcileTimer;
let heartbeatTimer;
let pairingTimer;
let scanning = false;
let scanEnumerating = false;
let scanAgain = false;
let localScanRevision = 0;
let reconcilingDrives = false;
let processingTimer;
const processingImages = new Set();
let uploadTimer;
const uploadingItems = new Set();
let processingOriginalRequests = false;
let handlingOriginalFile = false;
let dictionaryDb;
let dictionaryWorker;
let dictionaryTimer;
let dictionaryWatchTimer;
const dictionaryWatchers = new Map();
let dictionaryScanning = false;
let dictionaryError = null;
let dictionaryPreviewActive = false;
let dictionaryCycleBusy = false;
let dictionaryScanRequested = false;
let archiveSyncDrives = new Set();

function prepareDictionaryRoots() {
  for (const root of dictionaryDb.prepare("SELECT * FROM roots WHERE drive_id IS NOT NULL").all()) {
    const drive = database.prepare("SELECT * FROM enrolled_drives WHERE id=? AND workspace_id=?").get(root.drive_id, root.workspace_id);
    if (drive?.cloud_drive_id) dictionaryDb.prepare("UPDATE roots SET cloud_drive_id=? WHERE id=?").run(drive.cloud_drive_id, root.id);
    if (!drive || drive.state !== "available") {
      dictionaryDb.prepare("UPDATE roots SET drive_state='offline' WHERE id=?").run(root.id);
      continue;
    }
    const resolved = path.resolve(drive.root_path, root.drive_relative || "");
    const collision = dictionaryDb.prepare("SELECT 1 FROM roots WHERE path=? AND id!=?").get(resolved, root.id);
    if (collision || !isPathWithin(drive.root_path, resolved)) {
      dictionaryDb.prepare("UPDATE roots SET drive_state='conflict' WHERE id=?").run(root.id);
      continue;
    }
    dictionaryDb.prepare("UPDATE roots SET path=?,drive_root=?,drive_state='available' WHERE id=?")
      .run(resolved, drive.root_path, root.id);
  }
  refreshDictionaryWatchers();
}

function archiveRequest(cloud, driveId) {
  return (method, suffix = "", body) => desktopApiRequest(cloud,
    `/api/devices/${cloud.deviceId}/archive/${driveId}${suffix}`, body, method);
}

async function adoptSharedArchiveFolders(cloud, workspace, drives) {
  if (!drives.length) return;
  const volumes = await mountedVolumeRoots();
  for (const volume of volumes) {
    let marker;
    try { marker = JSON.parse(await fsp.readFile(path.join(volume, ".haven", "drive.json"), "utf8")); } catch { continue; }
    if (!validateDriveMarker(marker) || marker.workspaceId !== workspace) continue;
    const shared = drives.find(drive => drive.identityMarkerId === marker.driveId);
    if (!shared || shared.mountedElsewhere) continue;
    let local = database.prepare("SELECT * FROM enrolled_drives WHERE id=? AND workspace_id=?").get(marker.driveId, workspace);
    if (local?.state === "conflict") continue;
    if (!local || local.state !== "available") {
      const mountReference = local?.mount_reference || crypto.randomBytes(18).toString("base64url");
      try {
        const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/drives`, {
          identityMarkerId: marker.driveId, displayName: marker.displayName, kind: "OTHER", mountReference,
        }, "POST");
        if (result.drive?.id !== shared.id) continue;
        database.prepare(`INSERT INTO enrolled_drives
          (id,cloud_drive_id,workspace_id,display_name,kind,root_path,state,added_at,mount_reference)
          VALUES (?,?,?,?,'OTHER',?,'available',?,?)
          ON CONFLICT(id) DO UPDATE SET cloud_drive_id=excluded.cloud_drive_id,root_path=excluded.root_path,state='available'`)
          .run(marker.driveId, shared.id, workspace, marker.displayName, volume, new Date().toISOString(), mountReference);
        local = database.prepare("SELECT * FROM enrolled_drives WHERE id=?").get(marker.driveId);
      } catch { continue; }
    }
    if (!local || !Array.isArray(shared.archiveFolders)) continue;
    for (const folder of shared.archiveFolders) {
      const relative = folder.relativePath;
      if (typeof relative !== "string" || relative.includes("\\") || relative.split("/").some(part => part === ".." || part === ".")) continue;
      const candidate = path.resolve(volume, ...relative.split("/").filter(Boolean));
      try {
        const resolved = await fsp.realpath(candidate);
        if (!isPathWithin(volume, resolved) || !(await fsp.stat(resolved)).isDirectory()) continue;
        const existing = dictionaryDb.prepare("SELECT path FROM roots").all();
        if (existing.some(root => isPathWithin(root.path, resolved) || isPathWithin(resolved, root.path))) continue;
        addRoot(dictionaryDb, resolved, path.basename(resolved) || shared.displayName, {
          id: local.id, workspaceId: workspace, root: volume, state: "available", relative,
        });
      } catch { /* The shared folder is not currently accessible. */ }
    }
  }
}

function requestDictionaryScan() {
  if (!dictionaryWorker || quitting) return;
  dictionaryScanRequested = true;
  if (dictionaryCycleBusy) return;
  dictionaryCycleBusy = true;
  dictionaryScanRequested = false;
  dictionaryScanning = true;
  dictionaryError = null;
  void (async () => {
    prepareDictionaryRoots();
    archiveSyncDrives = new Set();
    const cloud = getCloudConfig();
    const workspace = readSetting("cloudWorkspaceId", "");
    if (cloud && workspace) {
      const localRoots = dictionaryDb.prepare("SELECT * FROM roots WHERE enabled=1 AND workspace_id=? AND cloud_drive_id IS NOT NULL AND drive_state='available'").all(workspace);
      for (const root of localRoots) {
        try { await archiveRequest(cloud, root.cloud_drive_id)("PUT", "", { relativePath: root.drive_relative || "" }); }
        catch { dictionaryError = "Shared Archive folders will sync on the next scan."; }
      }
      try {
        const catalogue = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/archive`, undefined, "GET");
        if (Array.isArray(catalogue.drives)) {
          await adoptSharedArchiveFolders(cloud, workspace, catalogue.drives);
          prepareDictionaryRoots();
          dictionaryDb.exec("BEGIN IMMEDIATE");
          try {
            dictionaryDb.prepare("DELETE FROM archive_shared_drives WHERE workspace_id=?").run(workspace);
            const save = dictionaryDb.prepare("INSERT OR REPLACE INTO archive_shared_drives VALUES (?,?,?)");
            for (const drive of catalogue.drives) save.run(drive.id, drive.displayName, workspace);
            dictionaryDb.exec("COMMIT");
          } catch (error) { dictionaryDb.exec("ROLLBACK"); throw error; }
        }
      } catch { /* Keep the last shared drive list while offline. */ }
      const roots = dictionaryDb.prepare("SELECT DISTINCT cloud_drive_id FROM roots WHERE enabled=1 AND workspace_id=? AND drive_state='available' AND cloud_drive_id IS NOT NULL").all(workspace);
      for (const { cloud_drive_id: driveId } of roots) {
        try {
          await pullDrive(dictionaryDb, driveId, archiveRequest(cloud, driveId));
          archiveSyncDrives.add(driveId);
        } catch { dictionaryError = "Cloud catalogue unavailable. Local scanning will continue."; }
      }
    }
    if (!quitting) dictionaryWorker.postMessage("scan");
  })().catch(error => {
    dictionaryError = error.message;
    dictionaryCycleBusy = false;
    dictionaryScanning = false;
  });
}

async function finishDictionaryCycle() {
  const cloud = getCloudConfig();
  const workspace = readSetting("cloudWorkspaceId", "");
  if (cloud && workspace) {
    const roots = dictionaryDb.prepare("SELECT * FROM roots WHERE enabled=1 AND workspace_id=? AND state='available' AND scan_phase='complete'").all(workspace);
    const changed = new Set();
    for (const root of roots) {
      if (!archiveSyncDrives.has(root.cloud_drive_id)) continue;
      try {
        if (await publishRoot(dictionaryDb, root, archiveRequest(cloud, root.cloud_drive_id))) {
          dictionaryError = "Archive sync found conflicting file changes. The cloud version was kept.";
        }
        changed.add(root.cloud_drive_id);
      } catch { dictionaryError = "Cloud catalogue sync will retry on the next scan."; }
    }
    for (const driveId of changed) {
      try { await pullDrive(dictionaryDb, driveId, archiveRequest(cloud, driveId)); }
      catch { dictionaryError = "Cloud catalogue sync will retry on the next scan."; }
    }
  }
  dictionaryCycleBusy = false;
  dictionaryScanning = false;
  if (dictionaryScanRequested && !quitting) requestDictionaryScan();
}

function refreshDictionaryWatchers() {
  const roots = dictionaryDb.prepare("SELECT id,path,drive_state FROM roots WHERE enabled=1").all()
    .filter(root => !root.drive_state || root.drive_state === "available");
  const active = new Map(roots.map(root => [root.id, root.path]));
  for (const [id, entry] of dictionaryWatchers) {
    if (active.get(id) !== entry.path) { entry.watcher.close(); dictionaryWatchers.delete(id); }
  }
  for (const root of roots) {
    if (dictionaryWatchers.has(root.id)) continue;
    try {
      const watcher = fs.watch(root.path, { recursive: true }, () => {
        clearTimeout(dictionaryWatchTimer);
        dictionaryWatchTimer = setTimeout(requestDictionaryScan, FILE_STABILITY_MS + 250);
      });
      watcher.on("error", () => {
        watcher.close();
        dictionaryWatchers.delete(root.id);
      });
      dictionaryWatchers.set(root.id, { path: root.path, watcher });
    } catch {
      // Periodic reconciliation covers unavailable folders and unsupported watchers.
    }
  }
}

function initializeDictionary() {
  const file = path.join(app.getPath("userData"), "haven-dictionary.sqlite");
  dictionaryDb = openDictionary(file);
  dictionaryWorker = new Worker(path.join(__dirname, "agent", "dictionary-worker.cjs"), { workerData: { file } });
  dictionaryWorker.on("message", (message) => {
    if (message.kind === "progress") dictionaryScanning = true;
    if (message.kind === "idle") void finishDictionaryCycle().catch(error => {
      dictionaryError = error.message; dictionaryCycleBusy = false; dictionaryScanning = false;
    });
    if (message.kind === "error") dictionaryError = message.message;
  });
  dictionaryWorker.on("error", (error) => { dictionaryScanning = false; dictionaryCycleBusy = false; dictionaryError = error.message; });
  requestDictionaryScan();
  dictionaryTimer = setInterval(requestDictionaryScan, RECONCILE_INTERVAL_MS);
}
const folderWatchers = new Map();
const uploadProgress = new Map();
const pendingFolderAnalyses = new Map();
const workflowDelayTimers = new Map();
const workflowBatchTimers = new Map();

function initializeDatabase() {
  database = openLocalDatabase(path.join(app.getPath("userData"), "haven-local.sqlite"));
  universalWorkflowStore = createUniversalWorkflowStore(database);
  universalReviewStore = createUniversalReviewStore(database, notifyUniversalReview);
  eventProcesses = createEventProcesses(database);
  selectedOriginals = createSelectedOriginals(database);
  selectionNotifications = createSelectionNotifications(database, selection => {
    sendNotificationUpdate();
    if (selection.fresh && Notification.isSupported()) {
      const notice = new Notification({ title: "Selection confirmed", body: selection.label + ". " + selection.detail });
      notice.on("click", openNotificationPanel);
      notice.show();
    }
  });
  database.exec("CREATE TABLE IF NOT EXISTS local_cloud_catalogue (project_id TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(project_id, sha256))");
  // Import the prior delivery baseline when upgrading an existing workflow.
  for (const run of database.prepare("SELECT project_id AS projectId, state FROM local_workflow_runs WHERE batch_initialized = 0 AND state IN ('completed', 'finished_without_delivery', 'awaiting_photos')").all()) {
    const delivered = database.prepare(
      "SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE f.project_id = ? AND m.upload_status = 'synced' LIMIT 1"
    ).get(run.projectId);
    if (run.state === "finished_without_delivery") recordWorkflowBatch(run.projectId);
    else if (run.state === "completed" || delivered) {
      recordWorkflowBatch(run.projectId, true);
      if (run.state === "awaiting_photos") database.prepare("UPDATE local_workflow_runs SET state = 'completed' WHERE project_id = ?").run(run.projectId);
    }
  }
  for (const run of database.prepare(
    "SELECT project_id AS projectId FROM local_workflow_runs WHERE batch_initialized = 0" +
    " AND state IN ('culling', 'auto_color', 'color_interrupted', 'waiting_review', 'waiting_custom', 'delivering')"
  ).all()) recordWorkflowBatch(run.projectId);
  // A color operation lives in this process and cannot survive an application restart.
  database.prepare("UPDATE local_workflow_runs SET state = 'color_interrupted', updated_at = ? WHERE state = 'auto_color'").run(Date.now());
  const previewCache = new PreviewCache({ database, rootDirectory: path.join(app.getPath("userData"), "cull-color", "previews") });
  previewCacheReady = previewCache.reconcile();
  cullEngine = new CullEngine(database, {
    onProgress: (progress) => {
      if (progress.state === "completed" || progress.state === "completed_with_errors") {
        database.prepare("UPDATE local_workflow_runs SET state = 'ready', stage_index = stage_index + 1, cull_run_id = ?, updated_at = ? WHERE project_id = ? AND state = 'culling'").run(progress.runId, Date.now(), progress.projectId);
        const recommendations = database.prepare("SELECT asset_id AS assetId, recommendation FROM local_cull_recommendations WHERE cull_run_id = ?").all(progress.runId);
        const saveSelection = database.prepare("INSERT INTO local_cull_decisions (project_id, album_id, asset_id, decision, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, album_id, asset_id) DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at");
        for (const item of recommendations) {
          if (item.recommendation === "keep") saveSelection.run(progress.projectId, "", item.assetId, "keep", Date.now());
          else if (item.recommendation === "reject_candidate" || item.recommendation === "error") saveSelection.run(progress.projectId, "", item.assetId, "exclude", Date.now());
          else saveSelection.run(progress.projectId, "", item.assetId, "unset", Date.now());
        }
        void advanceWorkflow(progress.projectId);
      } else if (progress.state === "failed" || progress.state === "cancelled") {
        database.prepare("UPDATE local_workflow_runs SET state = 'failed', error_message = ?, updated_at = ? WHERE project_id = ? AND state = 'culling'").run(`Cull ${progress.state}.`, Date.now(), progress.projectId);
      }
      if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send("desktop:cull-progress", progress);
      publishSnapshot();
    },
    previewCache,
    previewCacheReady,
  });
  colorEngine = new ColorEngine(database, {
    previewCache,
    previewCacheReady,
    onProgress: (progress) => {
      if (progress.operation === "workflow-auto-color") {
        if (progress.state === "running") database.prepare("UPDATE local_workflow_runs SET progress_done = ?, progress_total = ?, updated_at = ? WHERE project_id = ? AND state = 'auto_color'").run(progress.done, progress.total, Date.now(), progress.projectId);
        else {
          database.prepare("UPDATE local_workflow_runs SET state = 'ready', stage_index = stage_index + 1, progress_done = ?, progress_total = ?, error_message = ?, updated_at = ? WHERE project_id = ? AND state = 'auto_color'").run(progress.done, progress.total, progress.failed ? `${progress.failed} photo${progress.failed === 1 ? "" : "s"} could not be color corrected.` : null, Date.now(), progress.projectId);
          void advanceWorkflow(progress.projectId);
        }
      }
      if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send("desktop:color-progress", progress);
      publishSnapshot();
    },
  });
  compressionEngine = new CompressionEngine({
    onProgress: (progress) => {
      if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send("desktop:color-progress", progress);
    },
  });
  paused = readSetting("watchPaused", "false") === "true";
}

function readSetting(key, fallback) {
  return database.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? fallback;
}

function safeJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function approvedFolderGroups(analysis, selections) {
  if (selections !== undefined && !Array.isArray(selections)) throw new Error("Choose valid folder groups.");
  const byId = new Map((selections || []).map((selection) => [selection?.id, selection]));
  return analysis.groups.map((group) => {
    const selection = byId.get(group.id) || {};
    const label = String(selection.albumPath ?? group.albumPath).trim();
    const segments = label.split("/").map((segment) => segment.trim()).filter(Boolean);
    if (!segments.length || segments.some((segment) => segment === "." || segment === ".." || segment.length > 255 || /[\x00-\x1f]/.test(segment))) {
      throw new Error("Enter a valid name for each detected folder group.");
    }
    return {
      id: group.id,
      label: segments.join("/"),
      mediaCount: group.mediaCount,
      sourcePrefixes: group.sourcePrefixes,
      enabled: selection.include !== false,
    };
  });
}

function writeSetting(key, value) {
  database.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

function listFolders() {
  return database.prepare(
    "SELECT f.id, f.path, f.added_at AS addedAt, f.enabled, f.drive_id AS driveId, f.relative_path AS relativePath," +
    " f.project_id AS projectId, f.album_id AS albumId, f.local_folder_key AS localFolderKey, f.policy, f.structure_json AS structureJson" +
    " FROM watch_folders f WHERE f.enabled = 1 ORDER BY f.added_at"
  ).all();
}

function getWorkflowStageProgress(run) {
  if (run.state === "culling" && run.cullRunId) {
    const cull = database.prepare("SELECT progress_done AS done, progress_total AS total FROM local_cull_runs WHERE cull_run_id = ?").get(run.cullRunId);
    return cull ? { cull } : {};
  }
  if (run.state === "auto_color") return { edit: { done: run.progressDone || 0, total: run.progressTotal || 0 } };
  if (run.state !== "delivering") return {};
  const extensions = [...COMPRESSIBLE_IMAGE_EXTENSIONS, ...RAW_EXTENSIONS];
  const counts = database.prepare(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN m.processing_status = 'compressed' THEN 1 ELSE 0 END) AS compressed," +
    " SUM(CASE WHEN m.embedding_status = 'indexed' THEN 1 ELSE 0 END) AS indexed," +
    " SUM(CASE WHEN m.upload_status = 'synced' THEN 1 ELSE 0 END) AS uploaded" +
    " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.project_id = ? AND f.enabled = 1 AND f.direction != 'OUTPUT' AND f.policy = 'desktop_compressed_upload' AND m.status = 'ready'" +
    ` AND m.extension IN (${extensions.map(() => "?").join(",")})` +
    " AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id" +
    " AND d.album_id IN ('', COALESCE(f.album_id, '')) AND d.asset_id = m.asset_id AND d.decision = 'exclude')"
  ).get(run.projectId, ...extensions);
  return {
    compress: { done: counts.compressed || 0, total: counts.total },
    index: { done: counts.indexed || 0, total: counts.total },
    upload: { done: counts.uploaded || 0, total: counts.total },
  };
}

function getSnapshot() {
  const folders = listFolders();
  const drives = database.prepare("SELECT display_name AS displayName, state FROM enrolled_drives ORDER BY added_at DESC").all();
  const cloudConnected = Boolean(getCloudConfig());
  let projects = [];
  try { projects = JSON.parse(readSetting("cloudProjects", "[]")); } catch { projects = []; }
  const processExtensions = [...new Set([...COMPRESSIBLE_IMAGE_EXTENSIONS, ...RAW_EXTENSIONS])];
  const projectProcessProgress = database.prepare(
    "SELECT f.project_id AS projectId, COUNT(*) AS total," +
    " SUM(CASE WHEN m.processing_status = 'compressed' OR m.upload_status = 'synced' THEN 1 ELSE 0 END) AS compressed," +
    " SUM(CASE WHEN m.embedding_status = 'indexed' OR m.upload_status = 'synced' THEN 1 ELSE 0 END) AS indexed," +
    " SUM(CASE WHEN m.upload_status = 'synced' THEN 1 ELSE 0 END) AS uploaded," +
    " SUM(CASE WHEN m.processing_status = 'failed' THEN 1 ELSE 0 END) AS compressionFailed," +
    " SUM(CASE WHEN m.embedding_status = 'failed' THEN 1 ELSE 0 END) AS indexingFailed," +
    " SUM(CASE WHEN m.upload_status = 'failed' THEN 1 ELSE 0 END) AS uploadFailed," +
    " SUM(CASE WHEN m.status IN ('offline', 'missing') THEN 1 ELSE 0 END) AS unavailable" +
    " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.project_id IS NOT NULL AND f.enabled = 1 AND f.direction != 'OUTPUT'" +
    " AND f.policy = 'desktop_compressed_upload' AND m.status IN ('ready', 'offline', 'missing')" +
    ` AND m.extension IN (${processExtensions.map(() => "?").join(",")})` +
    " AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id" +
    " AND d.album_id IN ('', COALESCE(f.album_id, '')) AND d.asset_id = m.asset_id AND d.decision = 'exclude')" +
    " GROUP BY f.project_id"
  ).all(...processExtensions);
  const jobs = database.prepare(
    "SELECT m.id, m.file_name AS filename, m.status, m.processing_status AS processingStatus," +
    " m.embedding_status AS embeddingStatus, m.upload_status AS uploadStatus, m.processing_error AS error," +
    " f.project_id AS projectId, f.album_id AS albumId, m.first_seen_at AS firstSeenAt" +
    " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id IS NOT NULL" +
    " AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id" +
    " AND d.album_id IN ('', COALESCE(f.album_id, '')) AND d.asset_id = m.asset_id AND d.decision = 'exclude')" +
    " ORDER BY CASE WHEN m.upload_status = 'synced' THEN 1 ELSE 0 END, m.first_seen_at DESC LIMIT 80"
  ).all().map((job) => {
    let stage = "Waiting";
    let progress = 0;
    if (job.status === "offline" || job.status === "missing") stage = "Waiting for drive";
    else if (job.processingStatus === "failed" || job.embeddingStatus === "failed" || job.uploadStatus === "failed") stage = "Needs attention";
    else if (job.uploadStatus === "synced") { stage = "Uploaded"; progress = 100; }
    else if (job.uploadStatus === "uploading") {
      const current = uploadProgress.get(job.id);
      stage = current?.stage || "Preparing cloud upload";
      progress = current?.progress ?? 72;
    }
    else if (job.embeddingStatus === "processing") { stage = "Indexing and embedding"; progress = 48; }
    else if (job.processingStatus === "processing") { stage = "Compressing locally"; progress = 18; }
    else if (job.embeddingStatus === "indexed") { stage = job.uploadStatus === "retry" ? "Retrying upload" : "Ready to upload"; progress = 70; }
    else if (job.processingStatus === "compressed") { stage = "Compressed"; progress = 35; }
    return { ...job, stage, progress };
  });
  return {
    paused,
    localScanRevision,
    startOnLogin: readSetting("startOnLogin", "false") === "true",
    folders: folders.map(({ id, path, driveId, relativePath, projectId, albumId, localFolderKey, policy, structureJson }) => ({
      id, path, driveId, relativePath, projectId: projectId || "", albumId: albumId || "", policy: projectId ? policy : "index_only",
      canMap: Boolean(localFolderKey || (driveId && relativePath)), structure: safeJson(structureJson, {}),
    })),
    drives,
    projects,
    jobs,
    projectProcessProgress,
    completedProjects: selectedOriginals.completed(),
    closingProjects: selectedOriginals.closing(),
    sortedSelections: selectedOriginals.sortedSelections(),
    workflowRuns: database.prepare("SELECT project_id AS projectId, workflow_json AS workflowJson, state, folder_id AS folderId, cull_run_id AS cullRunId, error_message AS error, progress_done AS progressDone, progress_total AS progressTotal, stage_index AS stageIndex, last_activity_at AS lastActivityAt FROM local_workflow_runs").all().map((run) => ({ ...run, newPhotoCount: ["waiting_new_photos", "confirm_new_batch"].includes(run.state) ? pendingWorkflowPhotos(run.projectId) : 0, workflow: JSON.parse(run.workflowJson), stageProgress: getWorkflowStageProgress(run) })),
    eventProcesses: eventProcesses.list(readSetting("cloudWorkspaceId", "")),
    cloudConnected,
    cloudBaseUrl: readSetting("cloudBaseUrl", ""),
    deviceName: readSetting("cloudDeviceName", os.hostname()),
    pairingPending: Boolean(readSetting("pairingChallengeId", "")),
    pairingStatus: readSetting("pairingStatus", "not_started"),
  };
}

function saveWorkflow(projectId, workflow) {
  if (typeof projectId !== "string" || !projectId || !workflow || !Array.isArray(workflow.stages)) throw new Error("Choose a valid project workflow.");
  const projects = JSON.parse(readSetting("cloudProjects", "[]"));
  if (!projects.some((project) => project.id === projectId)) throw new Error("Choose a project in this desktop's current workspace.");
  const existing = database.prepare("SELECT state, folder_id AS folderId FROM local_workflow_runs WHERE project_id = ?").get(projectId);
  if (existing && (existing.state !== "awaiting_folder" || existing.folderId)) {
    throw new Error("This project workflow has already started. Save changes as a reusable workflow copy.");
  }
  const clean = { name: String(workflow.name || "Project delivery").slice(0, 48), stages: workflow.stages.map((step) => ({ id: String(step.id || crypto.randomUUID()), type: String(step.type || "custom"), title: String(step.title || "Step").slice(0, 52), description: String(step.description || "").slice(0, 220), enabled: step.enabled !== false, delayMinutes: Math.max(1, Math.min(1440, Number(step.delayMinutes) || 5)) })) };
  const delivery = clean.stages.map((step, index) => ({ ...step, index })).filter((step) => step.enabled && ["compress", "index", "upload"].includes(step.type));
  if (delivery.length && (!delivery.some((step) => step.type === "compress") || !delivery.some((step) => step.type === "index") || !delivery.some((step) => step.type === "upload"))) throw new Error("Cloud delivery requires Compress, Index, and Cloud upload together. Keep all three enabled or disable all three.");
  const order = delivery.map((step) => step.type);
  if (delivery.length && !(order.indexOf("compress") < order.indexOf("index") && order.indexOf("index") < order.indexOf("upload"))) throw new Error("Keep delivery steps in this order: Compress, Index, then Cloud upload.");
  if (delivery.length) {
    const first = Math.min(...delivery.map((step) => step.index)); const last = Math.max(...delivery.map((step) => step.index));
    if (clean.stages.slice(first, last + 1).some((step) => step.enabled && !["compress", "index", "upload"].includes(step.type))) throw new Error("Keep Compress, Index, and Cloud upload together; other steps can be arranged before or after delivery.");
  }
  database.prepare("INSERT INTO local_workflow_runs (project_id, workflow_json, state, updated_at) VALUES (?, ?, 'awaiting_folder', ?) ON CONFLICT(project_id) DO UPDATE SET workflow_json = excluded.workflow_json, state = CASE WHEN local_workflow_runs.state = 'awaiting_folder' THEN 'awaiting_folder' ELSE local_workflow_runs.state END, updated_at = excluded.updated_at").run(projectId, JSON.stringify(clean), Date.now());
  publishSnapshot();
  return getSnapshot().workflowRuns.find((run) => run.projectId === projectId);
}

const workflowPhotoExtensions = [...COMPRESSIBLE_IMAGE_EXTENSIONS, ...RAW_EXTENSIONS];
const workflowPhotoPlaceholders = workflowPhotoExtensions.map(() => "?").join(",");

function recordWorkflowBatch(projectId, syncedOnly = false) {
  database.prepare("DELETE FROM local_workflow_batch_media WHERE project_id = ?").run(projectId);
  database.prepare(
    "INSERT INTO local_workflow_batch_media (project_id, media_id, source_version_id)" +
    " SELECT ?, m.id, m.source_version_id FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.project_id = ? AND f.enabled = 1 AND f.policy = 'desktop_compressed_upload'" +
    " AND m.status = 'ready' AND m.source_version_id IS NOT NULL AND m.sha256 IS NOT NULL" +
    (syncedOnly ? " AND (m.upload_status = 'synced' OR EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id AND d.asset_id = m.asset_id))" : "") +
    ` AND m.extension IN (${workflowPhotoPlaceholders})`
  ).run(projectId, projectId, ...workflowPhotoExtensions);
  database.prepare("UPDATE local_workflow_runs SET batch_initialized = 1 WHERE project_id = ?").run(projectId);
}

function pendingWorkflowPhotos(projectId) {
  return database.prepare(
    "SELECT COUNT(DISTINCT m.id) AS count FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " LEFT JOIN local_workflow_batch_media b ON b.project_id = f.project_id AND b.media_id = m.id" +
    " WHERE f.project_id = ? AND f.enabled = 1 AND f.policy = 'desktop_compressed_upload'" +
    " AND m.status = 'ready' AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL" +
    " AND (b.media_id IS NULL OR b.source_version_id != m.source_version_id)" +
    ` AND m.extension IN (${workflowPhotoPlaceholders})`
  ).get(projectId, ...workflowPhotoExtensions).count;
}

function workflowPhotosUnstable(projectId) {
  return Boolean(database.prepare(
    "SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.project_id = ? AND f.enabled = 1 AND f.policy = 'desktop_compressed_upload'" +
    " AND (m.status = 'stabilizing' OR (m.status = 'ready' AND (m.sha256 IS NULL OR m.source_version_id IS NULL OR m.source_validation_required != 0)))" +
    ` AND m.extension IN (${workflowPhotoPlaceholders}) LIMIT 1`
  ).get(projectId, ...workflowPhotoExtensions));
}

function checkNewWorkflowBatches() {
  const runs = database.prepare("SELECT project_id AS projectId, workflow_json AS workflowJson, state, last_activity_at AS lastActivityAt FROM local_workflow_runs WHERE batch_initialized = 1 AND state IN ('completed', 'finished_without_delivery', 'waiting_new_photos', 'confirm_new_batch')").all();
  for (const run of runs) {
    const projectId = run.projectId;
    const count = pendingWorkflowPhotos(projectId);
    if (!count && !workflowPhotosUnstable(projectId)) {
      clearTimeout(workflowBatchTimers.get(projectId));
      workflowBatchTimers.delete(projectId);
      if (["waiting_new_photos", "confirm_new_batch"].includes(run.state)) {
        const workflow = JSON.parse(run.workflowJson);
        const state = workflow.stages.some((stage) => stage.enabled && ["compress", "index", "upload"].includes(stage.type)) ? "completed" : "finished_without_delivery";
        database.prepare("UPDATE local_workflow_runs SET state = ?, updated_at = ? WHERE project_id = ?").run(state, Date.now(), projectId);
      }
      continue;
    }
    const workflow = JSON.parse(run.workflowJson);
    const delay = workflow.stages.find((stage) => stage.enabled && stage.type === "delay");
    const waitMs = Math.max(60_000, (Number(delay?.delayMinutes) || 5) * 60_000);
    const remaining = waitMs - (Date.now() - (run.lastActivityAt || Date.now()));
    const unstable = workflowPhotosUnstable(projectId);
    const nextState = count && !unstable && remaining <= 0 ? "confirm_new_batch" : "waiting_new_photos";
    if (run.state !== nextState) database.prepare("UPDATE local_workflow_runs SET state = ?, updated_at = ? WHERE project_id = ?").run(nextState, Date.now(), projectId);
    clearTimeout(workflowBatchTimers.get(projectId));
    workflowBatchTimers.delete(projectId);
    if (nextState === "waiting_new_photos") {
      workflowBatchTimers.set(projectId, setTimeout(() => { workflowBatchTimers.delete(projectId); void scanAll(); }, Math.max(1000, remaining > 0 ? remaining : FILE_STABILITY_MS + 250)));
    }
  }
}

function scheduleWorkflowDelay(projectId) {
  clearTimeout(workflowDelayTimers.get(projectId));
  const run = database.prepare("SELECT workflow_json AS workflowJson, stage_index AS stageIndex, last_activity_at AS lastActivityAt, state FROM local_workflow_runs WHERE project_id = ?").get(projectId);
  if (!run || run.state !== "waiting_delay") return;
  const workflow = JSON.parse(run.workflowJson);
  const stage = workflow.stages[run.stageIndex];
  const waitMs = Math.max(60_000, Number(stage?.delayMinutes || 5) * 60_000);
  const remaining = Math.max(0, waitMs - (Date.now() - (run.lastActivityAt || Date.now())));
  const timer = setTimeout(() => {
    const latest = database.prepare("SELECT last_activity_at AS lastActivityAt, state FROM local_workflow_runs WHERE project_id = ?").get(projectId);
    if (!latest || latest.state !== "waiting_delay") return;
    if (Date.now() - (latest.lastActivityAt || Date.now()) < waitMs) return scheduleWorkflowDelay(projectId);
    database.prepare("UPDATE local_workflow_runs SET stage_index = stage_index + 1, state = 'ready', updated_at = ? WHERE project_id = ?").run(Date.now(), projectId);
    workflowDelayTimers.delete(projectId);
    void advanceWorkflow(projectId);
  }, remaining);
  workflowDelayTimers.set(projectId, timer);
}

function startWorkflowDelivery(projectId, workflow) {
  const deliveryIndexes = workflow.stages.map((stage, index) => ({ stage, index })).filter(({ stage }) => stage.enabled && ["compress", "index", "upload"].includes(stage.type)).map(({ index }) => index);
  if (!deliveryIndexes.length) return false;
  const reprocess = database.prepare("SELECT batch_reprocess AS reprocess FROM local_workflow_runs WHERE project_id = ?").get(projectId)?.reprocess;
  if (reprocess) {
    database.prepare(
      "UPDATE local_media SET processing_status = 'pending', embedding_status = 'pending', upload_status = 'pending'," +
      " derivative_path = NULL, derivative_sha256 = NULL, derivative_size_bytes = NULL, derivative_width = NULL, derivative_height = NULL," +
      " preview_provenance_json = NULL, processing_error = NULL, upload_next_retry_at = NULL, embedding_next_retry_at = NULL, replace_existing = 1" +
      " WHERE folder_id IN (SELECT id FROM watch_folders WHERE project_id = ?) AND status = 'ready'" +
      " AND EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = ? AND b.media_id = local_media.id AND b.source_version_id = local_media.source_version_id AND b.active = 1)" +
      " AND extension IN (" + workflowPhotoPlaceholders + ")"
    ).run(projectId, projectId, ...workflowPhotoExtensions);
    database.prepare("UPDATE local_workflow_runs SET batch_reprocess = 0 WHERE project_id = ?").run(projectId);
  }
  const pending = database.prepare("SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id = ? AND m.status = 'ready' AND m.upload_status != 'synced' AND EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = f.project_id AND b.media_id = m.id AND b.source_version_id = m.source_version_id AND b.active = 1) AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id AND d.asset_id = m.asset_id AND d.decision = 'exclude') LIMIT 1").get(projectId);
  if (!pending) {
    database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'ready', updated_at = ? WHERE project_id = ?").run(Math.max(...deliveryIndexes) + 1, Date.now(), projectId);
    return true;
  }
  database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'delivering', updated_at = ? WHERE project_id = ?").run(Math.min(...deliveryIndexes), Date.now(), projectId);
  database.prepare("UPDATE local_media SET processing_status = 'pending', embedding_status = 'pending', upload_status = 'pending', processing_error = NULL WHERE folder_id IN (SELECT id FROM watch_folders WHERE project_id = ?) AND status = 'ready' AND upload_status != 'synced' AND EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = ? AND b.media_id = local_media.id AND b.source_version_id = local_media.source_version_id AND b.active = 1)").run(projectId, projectId);
  scheduleImageProcessing();
  scheduleCloudUpload();
  publishSnapshot();
  return true;
}

function advanceWorkflow(projectId) {
  const run = database.prepare("SELECT workflow_json AS workflowJson, state, folder_id AS folderId, stage_index AS stageIndex, batch_initialized AS batchInitialized FROM local_workflow_runs WHERE project_id = ?").get(projectId);
  if (!run || !run.folderId || ["culling", "auto_color", "color_interrupted", "waiting_review", "waiting_custom", "waiting_delay", "waiting_new_photos", "confirm_new_batch", "completed", "finished_without_delivery", "delivering", "failed"].includes(run.state)) return;
  const workflow = JSON.parse(run.workflowJson);
  let index = run.stageIndex || 0;
  while (index < workflow.stages.length) {
    const stage = workflow.stages[index];
    if (!stage.enabled || ["trigger", "watch", "organize"].includes(stage.type)) { index++; continue; }
    if (scanEnumerating) {
      database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'awaiting_photos', updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
      return;
    }
    if (!run.batchInitialized && stage.type !== "delay") {
      const ready = database.prepare(
        "SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id = ? AND f.enabled = 1" +
        " AND f.policy = 'desktop_compressed_upload' AND m.status = 'ready' AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL" +
        ` AND m.extension IN (${workflowPhotoPlaceholders}) LIMIT 1`
      ).get(projectId, ...workflowPhotoExtensions);
      if (!ready || workflowPhotosUnstable(projectId)) {
        database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'awaiting_photos', updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
        return;
      }
      recordWorkflowBatch(projectId);
      run.batchInitialized = 1;
    }
    if (stage.type === "cull") {
      const readiness = cullEngine.getSourceReadiness(projectId, null, true);
      if (!readiness.ready || readiness.verifying) {
        database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'awaiting_photos', updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
        return;
      }
      database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'culling', cull_run_id = NULL, updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
      const started = runWorkflowAction("cull", { cull: (input) => cullEngine.start(input) }, { projectId, albumId: null, config: {}, workflowBatch: true });
      database.prepare("UPDATE local_workflow_runs SET cull_run_id = ?, updated_at = ? WHERE project_id = ?").run(started.runId, Date.now(), projectId);
      publishSnapshot();
      return;
    }
    if (stage.type === "review") {
      database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'waiting_review', updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
      publishSnapshot();
      return;
    }
    if (stage.type === "edit") {
      database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'auto_color', progress_done = 0, progress_total = 0, error_message = NULL, updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
      void runWorkflowAction("edit", { edit: (id) => colorEngine.autoColorWorkflow(id) }, projectId).catch((error) => {
        database.prepare("UPDATE local_workflow_runs SET state = 'failed', error_message = ?, updated_at = ? WHERE project_id = ? AND state = 'auto_color'").run(error.message || "Automatic color correction failed.", Date.now(), projectId);
        publishSnapshot();
      });
      publishSnapshot();
      return;
    }
    if (stage.type === "delay") {
      database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'waiting_delay', last_activity_at = COALESCE(last_activity_at, ?), updated_at = ? WHERE project_id = ?").run(index, Date.now(), Date.now(), projectId);
      scheduleWorkflowDelay(projectId);
      publishSnapshot();
      return;
    }
    if (deliveryActions.includes(stage.type)) {
      database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'ready', updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
      if (startWorkflowDelivery(projectId, workflow)) return advanceWorkflowIfReady(projectId);
      index++;
      continue;
    }
    database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = 'waiting_custom', updated_at = ? WHERE project_id = ?").run(index, Date.now(), projectId);
    publishSnapshot();
    return;
  }
  const hasDelivery = workflow.stages.some((stage) => stage.enabled && ["compress", "index", "upload"].includes(stage.type));
  database.prepare("UPDATE local_workflow_runs SET stage_index = ?, state = ?, batch_reprocess = 0, updated_at = ? WHERE project_id = ?").run(index, hasDelivery ? "completed" : "finished_without_delivery", Date.now(), projectId);
  checkNewWorkflowBatches();
  publishSnapshot();
}

function advanceWorkflowIfReady(projectId) {
  const state = database.prepare("SELECT state FROM local_workflow_runs WHERE project_id = ?").get(projectId)?.state;
  if (state === "ready") advanceWorkflow(projectId);
}

function approveWorkflowStage(projectId, action = "continue") {
  const run = database.prepare("SELECT state, stage_index AS stageIndex FROM local_workflow_runs WHERE project_id = ?").get(projectId);
  if (run?.state === "confirm_new_batch" && ["process-new-batch", "skip-new-batch"].includes(action)) {
    // Recheck stability before accepting a prompt that may have become stale.
    if (scanEnumerating) throw new Error("The folder is being scanned. Try again when scanning finishes.");
    checkNewWorkflowBatches();
    const latest = database.prepare("SELECT state, workflow_json AS workflowJson FROM local_workflow_runs WHERE project_id = ?").get(projectId);
    if (latest?.state !== "confirm_new_batch" || workflowPhotosUnstable(projectId)) {
      publishSnapshot();
      throw new Error("Photos are still arriving. Wait for the folder to settle.");
    }
    const selected = acknowledgeNewWorkflowBatch(database, projectId, workflowPhotoExtensions, action === "process-new-batch");
    if (!selected) {
      checkNewWorkflowBatches();
      publishSnapshot();
      throw new Error("The new photos are no longer available. Refresh the workflow.");
    }
    if (action === "skip-new-batch") {
      const workflow = JSON.parse(latest.workflowJson);
      const state = workflow.stages.some((stage) => stage.enabled && ["compress", "index", "upload"].includes(stage.type)) ? "completed" : "finished_without_delivery";
      database.prepare("UPDATE local_workflow_runs SET state = ?, updated_at = ? WHERE project_id = ?").run(state, Date.now(), projectId);
    } else {
      database.prepare("UPDATE local_workflow_runs SET state = 'ready', stage_index = 0, cull_run_id = NULL, batch_reprocess = 0, error_message = NULL, updated_at = ? WHERE project_id = ?").run(Date.now(), projectId);
      advanceWorkflow(projectId);
    }
    publishSnapshot();
    return getSnapshot().workflowRuns.find((item) => item.projectId === projectId);
  }
  if (run?.state === "color_interrupted" && ["resume-color", "skip-color"].includes(action)) {
    database.prepare("UPDATE local_workflow_runs SET stage_index = stage_index + ?, state = 'ready', error_message = NULL, updated_at = ? WHERE project_id = ?")
      .run(action === "skip-color" ? 1 : 0, Date.now(), projectId);
  } else {
    if (!run || !["waiting_review", "waiting_custom"].includes(run.state) || action !== "continue") throw new Error("This workflow is not waiting for your approval.");
    database.prepare("UPDATE local_workflow_runs SET stage_index = stage_index + 1, state = 'ready', updated_at = ? WHERE project_id = ?").run(Date.now(), projectId);
  }
  advanceWorkflow(projectId);
  return getSnapshot().workflowRuns.find((item) => item.projectId === projectId);
}

function getCloudConfig() {
  const baseUrl = readSetting("cloudBaseUrl", "");
  const deviceId = readSetting("cloudDeviceId", "");
  const encrypted = readSetting("cloudCredential", "");
  if (!baseUrl || !deviceId || !encrypted || !safeStorage.isEncryptionAvailable()) return null;
  try {
    return { baseUrl, deviceId, credential: safeStorage.decryptString(Buffer.from(encrypted, "base64")) };
  } catch {
    return null;
  }
}

function encryptedSetting(key) {
  const value = readSetting(key, "");
  if (!value || !safeStorage.isEncryptionAvailable()) return "";
  try { return safeStorage.decryptString(Buffer.from(value, "base64")); } catch { return ""; }
}

function saveEncryptedSetting(key, value) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("This system cannot securely store device credentials.");
  writeSetting(key, safeStorage.encryptString(value).toString("base64"));
}

function clearPairingSecrets() {
  for (const key of ["pairingChallengeId", "pairingVerifier", "pairingCredential"]) writeSetting(key, "");
}

function getPairingConfig() {
  const challengeId = readSetting("pairingChallengeId", "");
  const verifier = encryptedSetting("pairingVerifier");
  const credential = encryptedSetting("pairingCredential");
  const baseUrl = readSetting("cloudBaseUrl", "");
  return challengeId && verifier && credential && baseUrl ? { challengeId, verifier, credential, baseUrl } : null;
}

async function startDevicePairing(input) {
  const baseUrl = typeof input?.baseUrl === "string" ? input.baseUrl.trim().replace(/\/$/, "") : "";
  const deviceName = typeof input?.deviceName === "string" ? input.deviceName.trim().slice(0, 120) : os.hostname().slice(0, 120);
  let parsed;
  try { parsed = new URL(baseUrl); } catch { throw new Error("Enter a valid Haven Cloud URL."); }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
    throw new Error("Haven Cloud must use HTTPS.");
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error("This system cannot securely store the device credential.");
  if (!deviceName) throw new Error("Enter a name for this computer.");
  if (getCloudConfig()) throw new Error("This desktop is already enrolled. Revoke the current device before enrolling it again.");

  const challengeId = crypto.randomUUID();
  const verifier = `hvp_${crypto.randomBytes(32).toString("base64url")}`;
  const credential = `hvdev_${crypto.randomBytes(32).toString("base64url")}`;
  let response;
  try {
    response = await fetch(`${baseUrl}/api/device-pairing/challenges`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: challengeId,
        verifierHash: crypto.createHash("sha256").update(verifier).digest("hex"),
        credentialHash: crypto.createHash("sha256").update(credential).digest("hex"),
        deviceName,
        platform: process.platform,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error("Haven Cloud took too long to start device pairing. Please try again.");
    }
    throw error;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.challenge?.id !== challengeId) throw new Error(payload.error || "Could not start desktop sign-in.");
  writeSetting("cloudBaseUrl", baseUrl);
  writeSetting("cloudDeviceName", deviceName);
  saveEncryptedSetting("pairingVerifier", verifier);
  saveEncryptedSetting("pairingCredential", credential);
  writeSetting("pairingChallengeId", challengeId);
  writeSetting("pairingStatus", "pending");
  const authorizeUrl = new URL(payload.authorizeUrl, `${baseUrl}/`);
  if (authorizeUrl.origin !== parsed.origin || authorizeUrl.protocol !== parsed.protocol || authorizeUrl.pathname !== "/desktop/authorize") {
    clearPairingSecrets();
    throw new Error("Haven returned an invalid desktop authorization URL.");
  }
  await shell.openExternal(authorizeUrl.toString());
  void pollDevicePairing();
  publishSnapshot();
  return getSnapshot();
}

async function revokeDeviceEnrollment() {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("This desktop is not currently enrolled.");
  let response;
  try {
    response = await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloud.credential}`, "content-type": "application/json" },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error("Haven Cloud did not respond. This desktop is still enrolled; try revoking again when online.");
    }
    throw error;
  }
  const payload = await response.json().catch(() => ({}));
  if (response.status === 401 && payload.error === "Authentication required.") {
    throw new Error("This Haven Cloud server has not been updated to accept desktop self-revocation. Revoke this device from a signed-in Haven browser, then deploy the updated Cloud API before trying this button again.");
  }
  if (!response.ok || payload.device?.id !== cloud.deviceId || payload.device?.status !== "REVOKED") {
    throw new Error(payload.error || "Haven Cloud could not revoke this desktop.");
  }

  for (const key of ["cloudCredential", "cloudDeviceId", "cloudWorkspaceId"]) writeSetting(key, "");
  writeSetting("cloudProjects", "[]");
  clearPairingSecrets();
  writeSetting("pairingStatus", "revoked");
  publishSnapshot();
  return getSnapshot();
}

async function pollDevicePairing() {
  const pairing = getPairingConfig();
  if (!pairing) return;
  try {
    const response = await fetch(`${pairing.baseUrl}/api/device-pairing/challenges/${pairing.challengeId}`, {
      headers: { authorization: `Bearer ${pairing.verifier}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 410) {
      clearPairingSecrets();
      writeSetting("pairingStatus", "expired");
      publishSnapshot();
      return;
    }
    if (!response.ok) return;
    const payload = await response.json().catch(() => ({}));
    if (payload.state === "EXPIRED") {
      clearPairingSecrets();
      writeSetting("pairingStatus", "expired");
      publishSnapshot();
      return;
    }
    if (payload.state !== "APPROVED" || !payload.deviceId || !payload.workspaceId) return;
    saveEncryptedSetting("cloudCredential", pairing.credential);
    writeSetting("cloudDeviceId", payload.deviceId);
    writeSetting("cloudWorkspaceId", payload.workspaceId);
    clearPairingSecrets();
    writeSetting("pairingStatus", "connected");
    publishSnapshot();
    void sendCloudHeartbeat();
  } catch {
    // Preserve the pending local pairing state and retry when the network returns.
  }
}

async function registerDriveForFolder(folderPath, { requireCloud = false } = {}) {
  let rootPath;
  try { rootPath = getVolumeRoot(folderPath); } catch (error) {
    if (requireCloud) throw new Error(`Could not identify the folder's storage drive. ${error.message}`);
    return null;
  }
  const cloud = getCloudConfig();
  if (requireCloud && !cloud) throw new Error("Connect this desktop to the project's Haven Cloud workspace before mapping a folder.");
  const local = database.prepare("SELECT * FROM enrolled_drives WHERE root_path = ?").get(rootPath);
  let marker;
  const markerPath = path.join(rootPath, ".haven", "drive.json");
  try {
    marker = JSON.parse(await fsp.readFile(markerPath, "utf8"));
    if (!validateDriveMarker(marker)) throw new Error("The drive identity marker is invalid. Do not overwrite it; resolve the identity first.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const answer = await dialog.showMessageBox(windowRef, {
      type: "question",
      title: "Register this storage drive?",
      message: "Haven can place a small identity marker on this drive so it can be recognized after reconnecting on another enrolled computer.",
      detail: cloud ? "The marker contains a drive ID and workspace ID only. No media or credentials are written." : "Connect this desktop to an enrolled workspace first. You can still watch this folder locally.",
      buttons: cloud ? ["Register drive", "Watch folder only", "Cancel"] : ["Watch folder only", "Cancel"],
      defaultId: 0,
      cancelId: cloud ? 2 : 1,
    });
    if (answer.response !== 0) {
      if (requireCloud && answer.response === 1) throw new Error("Choose Register drive to map this folder to a cloud project.");
      if (requireCloud) throw new Error("Drive registration was cancelled. The folder was not mapped.");
      return null;
    }
    if (!cloud) return null;
    const workspaceId = readSetting("cloudWorkspaceId", "");
    marker = {
      schemaVersion: 1,
      driveId: crypto.randomUUID(),
      workspaceId,
      displayName: path.basename(rootPath.replace(/[\\/]+$/, "")) || rootPath,
    };
    const havenFolder = path.join(rootPath, ".haven");
    await fsp.mkdir(havenFolder, { recursive: true });
    const havenStat = await fsp.lstat(havenFolder);
    if (!havenStat.isDirectory() || havenStat.isSymbolicLink()) throw new Error("The .haven marker directory must be a normal directory.");
    try {
      await fsp.writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    } catch (writeError) {
      if (writeError.code !== "EEXIST") throw writeError;
      marker = JSON.parse(await fsp.readFile(markerPath, "utf8"));
      if (!validateDriveMarker(marker) || marker.workspaceId !== workspaceId) throw new Error("An incompatible Haven drive marker already exists.");
    }
  }
  const connectedWorkspaceId = readSetting("cloudWorkspaceId", "");
  if (connectedWorkspaceId && marker.workspaceId !== connectedWorkspaceId) throw new Error("This drive is enrolled in a different workspace. It was not attached to this catalogue.");
  const workspaceId = connectedWorkspaceId || marker.workspaceId;
  const mountReference = local?.mount_reference || crypto.randomBytes(18).toString("base64url");
  let cloudDriveId = local?.cloud_drive_id || null;
  let driveState = local?.state || "available";
  if (cloud) {
    try {
      const payload = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/drives`, {
        identityMarkerId: marker.driveId, displayName: marker.displayName, kind: "OTHER", mountReference,
      });
      if (!payload.drive?.id) throw new Error("Haven Cloud did not confirm drive registration.");
      cloudDriveId = payload.drive.id;
      driveState = "available";
    } catch (error) {
      if (error.httpStatus === 409) driveState = "conflict";
      if (requireCloud) throw new Error(`Could not register this drive in the connected workspace. ${error.message || "Check the Cloud connection and retry."}`);
    }
  }
  database.prepare(
    "INSERT INTO enrolled_drives (id, cloud_drive_id, workspace_id, display_name, kind, root_path, state, added_at, mount_reference)" +
    " VALUES (?, ?, ?, ?, 'OTHER', ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET cloud_drive_id = excluded.cloud_drive_id," +
    " display_name = excluded.display_name, root_path = excluded.root_path, state = excluded.state, mount_reference = excluded.mount_reference"
  ).run(marker.driveId, cloudDriveId, workspaceId, marker.displayName, rootPath, driveState, new Date().toISOString(), mountReference);
  return { id: marker.driveId, cloudDriveId, rootPath, displayName: marker.displayName, workspaceId };
}

function publishSnapshot() {
  if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send("desktop:snapshot", getSnapshot());
}

function assertTrustedSender(event) {
  if (!windowRef || event.sender !== windowRef.webContents) {
    throw new Error("This desktop action is not available to this window.");
  }
}

function closeWatchers() {
  for (const watcher of folderWatchers.values()) watcher.close();
  folderWatchers.clear();
}

function scheduleScan(delay = SCAN_DEBOUNCE_MS) {
  if (paused) return;
  clearTimeout(scanTimer);
  scanTimer = setTimeout(() => void scanAll(), delay);
}

function refreshWatchers() {
  const folders = listFolders().filter((folder) => folder.enabled);
  const enabledPaths = new Set(folders.map((folder) => folder.path));
  for (const [folderPath, watcher] of folderWatchers) {
    if (paused || !enabledPaths.has(folderPath)) {
      watcher.close();
      folderWatchers.delete(folderPath);
    }
  }
  if (paused) return;
  for (const folder of folders) {
    if (folderWatchers.has(folder.path)) continue;
    try {
      const watcher = fs.watch(folder.path, { recursive: true }, (_eventType, filename) => {
        const now = Date.now();
        if (filename) {
          const changedPath = path.resolve(folder.path, filename.toString());
          if (filename.toString().split(/[\\/]/).some(isSelectedDirectory) || selectedOriginals.protects(changedPath)) return;
          try {
            normalizeRelativePath(folder.path, changedPath);
            database.prepare("UPDATE local_media SET source_validation_required = 1, status = 'stabilizing', first_seen_at = ? WHERE path = ?")
              .run(now, changedPath);
          } catch { /* Ignore watcher names outside the approved folder. */ }
        } else {
          database.prepare("UPDATE local_media SET source_validation_required = 1, status = 'stabilizing', first_seen_at = ? WHERE folder_id IN (SELECT id FROM watch_folders WHERE path = ? AND enabled = 1) AND status NOT IN ('missing', 'offline')")
            .run(now, folder.path);
        }
        scheduleScan();
      });
      watcher.on("error", () => {
        watcher.close();
        folderWatchers.delete(folder.path);
        scheduleScan(100);
      });
      folderWatchers.set(folder.path, watcher);
    } catch {
      // Periodic reconciliation still discovers files if native watching is unavailable.
    }
  }
}

async function* walkMediaFiles(folderPath) {
  let entries;
  try {
    entries = await fsp.readdir(folderPath, { withFileTypes: true });
  } catch (error) {
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || isSelectedDirectory(entry.name)) continue;
    const fullPath = path.join(folderPath, entry.name);
    if (entry.isDirectory()) {
      yield* walkMediaFiles(fullPath);
    } else if (entry.isFile() && MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      yield fullPath;
    }
  }
}

async function mountedVolumeRoots() {
  if (process.platform === "win32") {
    const roots = [];
    for (let code = 65; code <= 90; code++) {
      const root = String.fromCharCode(code) + ":\\";
      try { if ((await fsp.stat(root)).isDirectory()) roots.push(root); } catch { /* no volume at this letter */ }
    }
    return roots;
  }
  if (process.platform === "darwin") {
    const entries = await fsp.readdir("/Volumes", { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join("/Volumes", entry.name));
  }
  return [];
}

async function reconcileDriveMounts() {
  if (reconcilingDrives) return;
  reconcilingDrives = true;
  try {
  const drives = database.prepare("SELECT * FROM enrolled_drives").all();
  if (!drives.length) return;
  const roots = await mountedVolumeRoots();
  const found = new Map();
  for (const root of roots) {
    try {
      const marker = JSON.parse(await fsp.readFile(path.join(root, ".haven", "drive.json"), "utf8"));
      if (validateDriveMarker(marker)) found.set(marker.driveId, [...(found.get(marker.driveId) || []), { root, marker }]);
    } catch { /* unregistered volume or unreadable marker */ }
  }
  for (const drive of drives) {
    if (drive.state === "conflict") continue;
    const matchingMounts = found.get(drive.id) || [];
    if (matchingMounts.length > 1) {
      database.prepare("UPDATE enrolled_drives SET state = 'conflict' WHERE id = ?").run(drive.id);
      database.prepare("UPDATE local_media SET status = 'offline' WHERE drive_id = ? AND status != 'missing'").run(drive.id);
      database.prepare("UPDATE local_asset_locations SET state = 'offline' WHERE location_id IN (SELECT location_id FROM local_media WHERE drive_id = ? AND status = 'offline')").run(drive.id);
      continue;
    }
    const mounted = matchingMounts[0];
    if (!mounted || mounted.marker.workspaceId !== drive.workspace_id) {
      const wasAvailable = drive.state === "available";
      database.prepare("UPDATE enrolled_drives SET state = 'offline' WHERE id = ?").run(drive.id);
      database.prepare("UPDATE local_media SET status = 'offline' WHERE drive_id = ? AND status NOT IN ('missing', 'offline')").run(drive.id);
      database.prepare("UPDATE local_asset_locations SET state = 'offline' WHERE location_id IN (SELECT location_id FROM local_media WHERE drive_id = ? AND status = 'offline')").run(drive.id);
      if (wasAvailable) {
        const cloud = getCloudConfig();
        if (cloud) void reportDriveUnmount(cloud, drive).catch(() => {});
      }
      continue;
    }
    selectedOriginals.remapDrive(drive.id, mounted.root);
    if (drive.state !== "available" || path.resolve(drive.root_path) !== path.resolve(mounted.root)) {
      await selectedOriginals.refreshMounted(drive.id);
    }
    database.prepare("UPDATE enrolled_drives SET root_path = ?, state = 'available' WHERE id = ?").run(mounted.root, drive.id);
    const folders = database.prepare("SELECT id, relative_path FROM watch_folders WHERE drive_id = ? AND enabled = 1").all(drive.id);
    for (const folder of folders) {
      const folderPath = path.resolve(mounted.root, ...folder.relative_path.split("/").filter(Boolean));
      try { normalizeRelativePath(mounted.root, folderPath); } catch { continue; }
      const previous = database.prepare("SELECT path FROM watch_folders WHERE id = ?").get(folder.id)?.path;
      if (previous !== folderPath) {
        database.prepare("UPDATE watch_folders SET path = ? WHERE id = ?").run(folderPath, folder.id);
        const items = database.prepare("SELECT id, asset_id AS assetId, location_id AS locationId, relative_path AS relativePath, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt FROM local_media WHERE folder_id = ?").all(folder.id);
        for (const item of items) {
          const originalPath = path.join(folderPath, ...item.relativePath.split("/").filter(Boolean));
          const fullPath = selectedOriginals.sortedForOriginal(originalPath) || originalPath;
          const locationId = recordAssetLocation(database, {
            assetId: item.assetId || item.id,
            locationId: item.locationId,
            driveId: drive.id,
            folderId: folder.id,
            relativePath: item.relativePath,
            path: fullPath,
            state: "current",
            firstSeenAt: item.firstSeenAt,
            lastSeenAt: Date.now(),
          });
          database.prepare("UPDATE local_media SET path = ?, location_id = ?, status = CASE WHEN status = 'offline' THEN 'stabilizing' ELSE status END WHERE id = ?")
            .run(fullPath, locationId, item.id);
        }
      }
    }
    const cloud = getCloudConfig();
  }
  } finally {
    reconcilingDrives = false;
  }
}

async function reportDriveMount(cloud, drive) {
  const response = await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/drives`, {
    method: "POST",
    headers: { authorization: `Bearer ${cloud.credential}`, "content-type": "application/json" },
    body: JSON.stringify({ identityMarkerId: drive.id, displayName: drive.display_name, kind: drive.kind, mountReference: drive.mount_reference }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 409) {
    database.prepare("UPDATE enrolled_drives SET state = 'conflict' WHERE id = ?").run(drive.id);
    publishSnapshot();
    return;
  }
  if (!response.ok) return;
  const payload = await response.json();
  database.prepare("UPDATE enrolled_drives SET cloud_drive_id = ? WHERE id = ?").run(payload.drive.id, drive.id);
}

async function reportDriveUnmount(cloud, drive) {
  await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/drives`, {
    method: "POST",
    headers: { authorization: `Bearer ${cloud.credential}`, "content-type": "application/json" },
    body: JSON.stringify({ identityMarkerId: drive.id, mounted: false }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function sendCloudHeartbeat() {
  const cloud = getCloudConfig();
  if (!cloud) return;
  try {
    const response = await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloud.credential}`, "content-type": "application/json" },
      body: JSON.stringify({ agentVersion: app.getVersion() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 401 || response.status === 404) {
      writeSetting("cloudCredential", "");
      publishSnapshot();
      return;
    }
    if (!response.ok) return;
    const registryResponse = await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/drives`, {
      headers: { authorization: `Bearer ${cloud.credential}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (registryResponse.ok) {
      const registry = await registryResponse.json();
      for (const drive of registry.drives || []) {
        if (!validateDriveMarker({ schemaVersion: 1, driveId: drive.identityMarkerId, workspaceId: drive.workspaceId, displayName: drive.displayName })) continue;
        const existing = database.prepare("SELECT id, state, root_path, mount_reference FROM enrolled_drives WHERE id = ?").get(drive.identityMarkerId);
        database.prepare(
          "INSERT INTO enrolled_drives (id, cloud_drive_id, workspace_id, display_name, kind, root_path, state, added_at, mount_reference)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET cloud_drive_id = excluded.cloud_drive_id," +
          " display_name = excluded.display_name, kind = excluded.kind, state = CASE WHEN enrolled_drives.state = 'conflict' THEN 'conflict' ELSE excluded.state END"
        ).run(
          drive.identityMarkerId,
          drive.id,
          drive.workspaceId,
          drive.displayName,
          drive.kind,
          existing?.root_path || `cloud:${drive.id}`,
          existing?.state === "conflict" || drive.state === "CONFLICT" ? "conflict" : existing?.state === "available" ? "available" : "offline",
          new Date().toISOString(),
          existing?.mount_reference || crypto.randomBytes(18).toString("base64url"),
        );
      }
    }
    const watchesResponse = await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/watch-folders`, {
      headers: { authorization: `Bearer ${cloud.credential}` },
      signal: AbortSignal.timeout(10_000),
    });
    let sharedWatchMappings = [];
    if (watchesResponse.ok) {
      const payload = await watchesResponse.json();
      sharedWatchMappings = payload.sharedDriveFolders || [];
      const receivedIds = new Set();
      if (Array.isArray(payload.projects)) {
        const cached = safeJson(readSetting("cloudProjects", "[]"), []);
        const projects = mergeProjectSummaries(payload.projects, cached);
        writeSetting("cloudProjects", JSON.stringify(projects));
        // New summaries have no dates until the full project list is fetched.
        if (projects.some(project => !Object.hasOwn(project, "createdAt"))) {
          await refreshCloudProjects(cloud).catch(error => console.warn("Project refresh failed:", error.message));
        }
      }
      for (const watch of payload.watchFolders || []) {
        if (!watch.id || !watch.projectId) continue;
        receivedIds.add(watch.id);
        if (watch.localFolderKey) {
          // The actual path stays on this desktop. A cloud mapping can only be
          // restored when its local folder identity is already known here.
          const known = database.prepare("SELECT path FROM watch_folders WHERE local_folder_key = ? LIMIT 1").get(watch.localFolderKey);
          if (!known) continue;
          const existing = database.prepare("SELECT id FROM watch_folders WHERE local_folder_key = ? AND project_id = ?").get(watch.localFolderKey, watch.projectId);
          const id = existing?.id || watch.id;
          database.prepare(
            "INSERT INTO watch_folders (id, path, added_at, enabled, relative_path, project_id, album_id, policy, direction, config_revision, local_folder_key, cloud_watch_id)" +
            " VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled," +
            " project_id = excluded.project_id, album_id = excluded.album_id, policy = excluded.policy, direction = excluded.direction," +
            " config_revision = excluded.config_revision, cloud_watch_id = excluded.cloud_watch_id"
          ).run(id, known.path, watch.createdAt || new Date().toISOString(), watch.enabled ? 1 : 0, watch.projectId,
            watch.albumId || null, watch.policy, watch.direction, watch.configRevision, watch.localFolderKey, watch.id);
          continue;
        }
        if (!watch.drive?.identityMarkerId || typeof watch.relativePath !== "string") continue;
        const drive = database.prepare("SELECT * FROM enrolled_drives WHERE id = ?").get(watch.drive.identityMarkerId);
        if (!drive) continue;
        if (drive.state !== "available") continue;
        const rootPath = path.resolve(drive.root_path);
        const folderPath = path.resolve(rootPath, ...watch.relativePath.split("/").filter(Boolean));
        try { normalizeRelativePath(rootPath, folderPath); } catch { continue; }
        const localFolder = database.prepare("SELECT id, added_at FROM watch_folders WHERE drive_id = ? AND relative_path = ? AND project_id = ?").get(watch.drive.identityMarkerId, watch.relativePath, watch.projectId);
        database.prepare(
          "INSERT INTO watch_folders (id, path, added_at, enabled, drive_id, relative_path, project_id, direction, policy, config_revision, album_id)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, enabled = excluded.enabled," +
          " drive_id = excluded.drive_id, relative_path = excluded.relative_path, project_id = excluded.project_id," +
          " album_id = excluded.album_id," +
          " direction = excluded.direction, policy = excluded.policy, config_revision = excluded.config_revision"
        ).run(localFolder?.id || watch.id, folderPath, localFolder?.added_at || watch.createdAt || new Date().toISOString(), watch.enabled ? 1 : 0,
          watch.drive.identityMarkerId, watch.relativePath, watch.projectId, watch.direction, watch.policy, watch.configRevision, watch.albumId || null);
        database.prepare("UPDATE watch_folders SET cloud_watch_id = ? WHERE id = ?").run(watch.id, localFolder?.id || watch.id);
      }
      for (const row of database.prepare("SELECT id, cloud_watch_id AS cloudWatchId FROM watch_folders WHERE project_id IS NOT NULL AND cloud_watch_id IS NOT NULL").all()) {
        if (!receivedIds.has(row.cloudWatchId)) {
          database.prepare("UPDATE watch_folders SET enabled = 0, cloud_watch_id = NULL WHERE id = ?").run(row.id);
        }
      }
      publishSnapshot();
    }
    await reconcileDriveMounts();
    void flushRawAssociations(cloud);
    const drives = database.prepare("SELECT * FROM enrolled_drives").all();
    for (const drive of drives) {
      if (drive.state === "available") await reportDriveMount(cloud, drive);
      else if (drive.state === "offline") await reportDriveUnmount(cloud, drive);
    }
    if (watchesResponse.ok) {
      for (const mapping of sharedWatchMappings) {
        const drive = database.prepare("SELECT state FROM enrolled_drives WHERE cloud_drive_id = ?").get(mapping.driveId);
        if (drive?.state !== "available") continue;
        const known = database.prepare("SELECT 1 FROM watch_folders WHERE drive_id = (SELECT id FROM enrolled_drives WHERE cloud_drive_id = ?) AND relative_path = ? AND project_id = ?").get(mapping.driveId, mapping.relativePath, mapping.projectId);
        if (known) continue;
        const enrolled = database.prepare("SELECT id FROM enrolled_drives WHERE cloud_drive_id = ?").get(mapping.driveId);
        try {
          await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/watch-folders`, {
            identityMarkerId: enrolled.id, relativePath: mapping.relativePath, projectId: mapping.projectId,
            albumId: mapping.albumId, policy: mapping.policy, adoptShared: true,
          });
        } catch { /* Retry after the drive lease is available. */ }
      }
    }
    scheduleImageProcessing();
    scheduleCloudUpload();
    void syncSourceCatalogue();
      void syncOriginalProcessInbox();
      void processOriginalRequests();
      void processConfirmedSelections();
  } catch {
    // Local indexing continues while cloud is unavailable; leases expire server-side.
  }
}

async function observeMedia(folder, filePath, stat, now) {
  const extension = path.extname(filePath).toLowerCase();
  const relativePath = normalizeRelativePath(folder.path, filePath);
  const previous = database.prepare("SELECT id, size_bytes, modified_at, asset_id, location_id, status FROM local_media WHERE path = ? AND folder_id = ?").get(filePath, folder.id);
  const id = previous?.id || crypto.createHash("sha256").update(`${folder.id}/${relativePath}`).digest("hex");
  const assetId = previous?.asset_id || crypto.randomUUID();
  const locationId = previous?.location_id || crypto.randomUUID();
  const sourceChanged = previous && (previous.size_bytes !== stat.size || previous.modified_at !== Math.trunc(stat.mtimeMs));
  if (!previous || sourceChanged || ["missing", "offline"].includes(previous.status)) {
    const projectId = database.prepare("SELECT project_id AS projectId FROM watch_folders WHERE id = ?").get(folder.id)?.projectId;
    if (projectId) {
      database.prepare("UPDATE local_workflow_runs SET last_activity_at = ?, updated_at = ? WHERE project_id = ?").run(now, now, projectId);
      if (database.prepare("SELECT 1 FROM local_workflow_runs WHERE project_id = ? AND state = 'waiting_delay'").get(projectId)) scheduleWorkflowDelay(projectId);
    }
  }
  if (sourceChanged) database.prepare("DELETE FROM local_media_embeddings WHERE media_id = ?").run(previous.id);
  database.prepare(
    "INSERT INTO local_media (id, path, folder_id, file_name, extension, size_bytes, modified_at," +
    " first_seen_at, status, last_seen_at, drive_id, relative_path, asset_id, location_id, identity_pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stabilizing', ?, ?, ?, ?, ?, ?)" +
    " ON CONFLICT(path, folder_id) DO UPDATE SET file_name = excluded.file_name," +
    " extension = excluded.extension, size_bytes = excluded.size_bytes, modified_at = excluded.modified_at," +
    " drive_id = excluded.drive_id, relative_path = excluded.relative_path," +
    " asset_id = COALESCE(local_media.asset_id, excluded.asset_id)," +
    " location_id = COALESCE(local_media.location_id, excluded.location_id)," +
    " first_seen_at = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at" +
    " THEN excluded.first_seen_at ELSE local_media.first_seen_at END," +
    " status = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at" +
    " THEN 'stabilizing' WHEN local_media.status IN ('missing', 'offline') THEN 'stabilizing' ELSE local_media.status END," +
    " processing_status = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN 'pending' ELSE local_media.processing_status END," +
    " embedding_status = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN 'pending' ELSE local_media.embedding_status END," +
    " embedding_attempts = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN 0 ELSE local_media.embedding_attempts END," +
    " embedding_next_retry_at = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.embedding_next_retry_at END," +
    " upload_status = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN 'pending' ELSE local_media.upload_status END," +
    " upload_attempts = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN 0 ELSE local_media.upload_attempts END," +
    " upload_next_retry_at = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.upload_next_retry_at END," +
    " cloud_media_file_id = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.cloud_media_file_id END," +
    " cloud_media_item_id = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.cloud_media_item_id END," +
    " uploaded_at = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.uploaded_at END," +
    " derivative_path = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.derivative_path END," +
    " derivative_sha256 = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.derivative_sha256 END," +
    " derivative_size_bytes = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.derivative_size_bytes END," +
    " derivative_width = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.derivative_width END," +
    " derivative_height = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.derivative_height END," +
    " preview_provenance_json = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.preview_provenance_json END," +
    " processing_error = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.processing_error END," +
    " sha256 = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.sha256 END," +
    " source_version_id = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.source_version_id END," +
    " hashed_at = CASE WHEN local_media.size_bytes != excluded.size_bytes OR local_media.modified_at != excluded.modified_at THEN NULL ELSE local_media.hashed_at END," +
    " last_seen_at = excluded.last_seen_at"
  ).run(id, filePath, folder.id, path.basename(filePath), extension, stat.size, Math.trunc(stat.mtimeMs), now, now, folder.driveId ?? null, relativePath, assetId, locationId, previous ? 0 : 1);
  const currentMedia = database.prepare("SELECT id, asset_id AS assetId, location_id AS locationId, first_seen_at AS firstSeenAt FROM local_media WHERE path = ? AND folder_id = ?").get(filePath, folder.id);
  const activeLocationId = recordAssetLocation(database, {
    assetId: currentMedia.assetId,
    locationId: currentMedia.locationId,
    driveId: folder.driveId,
    folderId: folder.id,
    relativePath,
    path: filePath,
    state: "current",
    firstSeenAt: currentMedia.firstSeenAt,
    lastSeenAt: now,
  });
  if (activeLocationId !== currentMedia.locationId) {
    database.prepare("UPDATE local_media SET location_id = ? WHERE id = ?").run(activeLocationId, currentMedia.id);
  }
  database.prepare(
    "UPDATE local_media SET status = 'ready' WHERE path = ? AND folder_id = ? AND status = 'stabilizing' AND first_seen_at <= ?"
  ).run(filePath, folder.id, now - FILE_STABILITY_MS);
  const item = database.prepare("SELECT id, asset_id AS assetId, location_id AS locationId, status, sha256, source_validation_required AS sourceValidationRequired, first_seen_at AS firstSeenAt FROM local_media WHERE path = ? AND folder_id = ?").get(filePath, folder.id);
  if (item?.status === "ready" && (!item.sha256 || item.sourceValidationRequired)) {
    try {
      const result = await sha256File(filePath);
      if (result.sizeBytes !== stat.size || result.modifiedAt !== Math.trunc(stat.mtimeMs)) {
        throw Object.assign(new Error("File changed while being indexed."), { code: "SOURCE_CHANGED" });
      }
      const verifiedAt = Date.now();
      const sourceChanged = Boolean(item.sha256 && item.sha256 !== result.sha256);
      database.exec("BEGIN IMMEDIATE");
      try {
        const sourceVersionId = recordSourceVersion(database, item.assetId, result.sha256, result.sizeBytes, result.modifiedAt, verifiedAt);
        if (sourceChanged) {
          database.prepare("DELETE FROM local_media_embeddings WHERE media_id = ?").run(item.id);
          database.prepare(
            "UPDATE local_media SET sha256 = ?, source_version_id = ?, hashed_at = ?, source_validation_required = 0," +
            " status = 'ready', processing_status = 'pending', embedding_status = 'pending', embedding_attempts = 0," +
            " embedding_next_retry_at = NULL, upload_status = 'pending', upload_attempts = 0, upload_next_retry_at = NULL," +
            " cloud_media_file_id = NULL, cloud_media_item_id = NULL, uploaded_at = NULL, derivative_path = NULL," +
            " derivative_sha256 = NULL, derivative_size_bytes = NULL, derivative_width = NULL, derivative_height = NULL," +
            " preview_provenance_json = NULL, processing_error = NULL WHERE id = ?"
          ).run(result.sha256, sourceVersionId, verifiedAt, item.id);
        } else {
          database.prepare("UPDATE local_media SET sha256 = ?, source_version_id = ?, hashed_at = ?, source_validation_required = 0, status = 'ready' WHERE id = ?")
            .run(result.sha256, sourceVersionId, verifiedAt, item.id);
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      const currentLocationId = recordAssetLocation(database, {
        assetId: item.assetId,
        locationId: item.locationId,
        driveId: folder.driveId,
        folderId: folder.id,
        relativePath,
        path: filePath,
        state: "current",
        firstSeenAt: item.firstSeenAt,
        lastSeenAt: now,
      });
      if (currentLocationId !== item.locationId) {
        database.prepare("UPDATE local_media SET location_id = ? WHERE id = ?").run(currentLocationId, item.id);
      }
    } catch (error) {
      const current = await fsp.stat(filePath).catch(() => null);
      database.prepare("UPDATE local_media SET status = 'stabilizing', first_seen_at = ?, sha256 = NULL, source_version_id = NULL, hashed_at = NULL WHERE path = ? AND folder_id = ?")
        .run(Date.now(), filePath, folder.id);
      if (error?.code !== "SOURCE_CHANGED" && !current) return;
      if (error?.code !== "SOURCE_CHANGED") throw error;
    }
  }
}

function retryEventWorkflowImports() {
  database.prepare("UPDATE local_media SET processing_status = 'pending' WHERE processing_status = 'review_wait'").run();
  database.prepare("UPDATE local_media SET processing_status = 'pending', processing_error = NULL WHERE processing_status = 'failed' AND processing_error LIKE 'Event workflow: %'").run();
  scheduleImageProcessing();
}

function scheduleImageProcessing(delay = 0) {
  if (paused || processingImages.size >= resourceLimits().processing) return;
  clearTimeout(processingTimer);
  processingTimer = setTimeout(() => void processNextImage(), delay);
}

async function processNextImage() {
  if (paused || processingImages.size >= resourceLimits().processing) return;
  if (selectedOriginals.isBusy()) { scheduleImageProcessing(1000); return; }
  const extensions = [...COMPRESSIBLE_IMAGE_EXTENSIONS, ...RAW_EXTENSIONS];
  const placeholders = extensions.map(() => "?").join(",");
  const now = Date.now();
  const item = database.prepare(
    "SELECT m.id, m.path, f.project_id AS projectId, EXISTS (SELECT 1 FROM local_workflow_runs w WHERE w.project_id = f.project_id) AS hasProjectWorkflow, m.asset_id AS assetId, m.source_version_id AS sourceVersionId, m.sha256, m.size_bytes AS sizeBytes, m.modified_at AS modifiedAt," +
    " m.processing_status AS processingStatus, m.embedding_status AS embeddingStatus, m.replace_existing AS replaceExisting, m.derivative_path AS derivativePath" +
    " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.enabled = 1 AND f.direction != 'OUTPUT' AND f.project_id IS NOT NULL AND f.policy = 'desktop_compressed_upload'" +
    " AND (NOT EXISTS (SELECT 1 FROM local_workflow_runs w WHERE w.project_id = f.project_id) OR EXISTS (SELECT 1 FROM local_workflow_runs w WHERE w.project_id = f.project_id AND w.state = 'delivering'" +
    " AND (w.batch_initialized = 0 OR EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = w.project_id AND b.media_id = m.id AND b.source_version_id = m.source_version_id AND b.active = 1))))" +
    " AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id AND d.album_id IN ('', COALESCE(f.album_id, '')) AND d.asset_id = m.asset_id AND d.decision = 'exclude')" +
    " AND m.status = 'ready' AND m.sha256 IS NOT NULL" +
    " AND (m.processing_status = 'pending' OR (m.processing_status = 'compressed' AND m.embedding_status IN ('pending', 'retry') AND COALESCE(m.embedding_next_retry_at, 0) <= ?))" +
    ` AND m.extension IN (${placeholders})` +
    (processingImages.size ? ` AND m.id NOT IN (${[...processingImages].map(() => "?").join(",")})` : "") +
    " ORDER BY m.first_seen_at LIMIT 1"
  ).get(now, ...extensions, ...processingImages);
  if (!item) {
    const retry = database.prepare(
      "SELECT MIN(m.embedding_next_retry_at) AS nextRetry FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE f.enabled = 1 AND f.policy = 'desktop_compressed_upload' AND m.status = 'ready' AND m.processing_status = 'compressed' AND m.embedding_status = 'retry'"
    ).get();
    if (retry?.nextRetry) scheduleImageProcessing(Math.max(1000, retry.nextRetry - now));
    return;
  }

  // Project lifecycle runs own their batches. Standalone watched imports use the event plan.
  if (!item.hasProjectWorkflow) {
    try {
      const plan = validateDeliveryPlan("watch_folder_changed", eventWorkflowPlan("watch_folder_changed"));
      if (!universalReviewApproved("watch_folder_changed", [item.id, item.sourceVersionId], plan, path.basename(item.path))) {
        database.prepare("UPDATE local_media SET processing_status = 'review_wait' WHERE id = ?").run(item.id);
        scheduleImageProcessing();
        return;
      }
    }
    catch (error) {
      database.prepare("UPDATE local_media SET processing_status = 'failed', processing_error = ? WHERE id = ?")
        .run(`Event workflow: ${error.message}`, item.id);
      publishSnapshot();
      scheduleImageProcessing();
      return;
    }
  }

  processingImages.add(item.id);
  scheduleImageProcessing();
  const outputPath = path.join(app.getPath("userData"), "derivatives", item.id, `${item.sha256}.webp`);
  let derivativePath = item.derivativePath;
  let compressedReady = item.processingStatus === "compressed" && Boolean(derivativePath) && Boolean(await fsp.stat(derivativePath).catch(() => null));
  let imageContext = null;
  let encodedVariantKey = null;
  try {
    if (item.processingStatus === "pending" || !derivativePath || !(await fsp.stat(derivativePath).catch(() => null))) {
      database.prepare("UPDATE local_media SET processing_status = 'processing', processing_error = NULL WHERE id = ?").run(item.id);
      publishSnapshot();
      if (!(await fsp.stat(item.path).catch(() => null))) throw Object.assign(new Error("The source drive is offline or the file is unavailable."), { code: "SOURCE_OFFLINE" });
      imageContext = await ImageContextFactory.open({
        assetId: item.assetId,
        sourceVersionId: item.sourceVersionId,
        sourcePath: item.path,
      }, { maxLongEdge: 2560, rawPolicy: "rendered_required", colorSpace: "sRGB", version: "preview-v1" });
      const workflow = database.prepare("SELECT state, workflow_json AS workflowJson FROM local_workflow_runs WHERE project_id = (SELECT project_id FROM watch_folders WHERE id = (SELECT folder_id FROM local_media WHERE id = ?))").get(item.id);
      const useColor = !item.replaceExisting || JSON.parse(workflow?.workflowJson || '{"stages":[]}').stages.some((stage) => stage.enabled && stage.type === "edit");
      const editedRecipe = workflow?.state === "delivering" && useColor ? database.prepare("SELECT 1 AS present FROM local_color_recipes WHERE asset_id = ? AND source_version_id = ?").get(item.assetId, item.sourceVersionId) : null;
      const result = editedRecipe ? await colorEngine.compressForWorkflow(item.assetId, item.sourceVersionId, outputPath) : await compressImage(imageContext, outputPath);
      const sourceNow = await sha256File(item.path);
      if (sourceNow.sha256 !== item.sha256 || sourceNow.sizeBytes !== item.sizeBytes || sourceNow.modifiedAt !== item.modifiedAt) {
        throw Object.assign(new Error("The source changed during compression; it will be rescanned."), { code: "SOURCE_CHANGED" });
      }
      derivativePath = result.path;
      encodedVariantKey = result.encodedVariantKey;
      database.prepare(
        "UPDATE local_media SET processing_status = 'compressed', derivative_path = ?, derivative_sha256 = ?," +
        " derivative_size_bytes = ?, derivative_width = ?, derivative_height = ?, preview_provenance_json = ?," +
        " processing_error = NULL WHERE id = ? AND sha256 = ?"
      ).run(result.path, result.sha256, result.sizeBytes, result.width, result.height, JSON.stringify({
        ...result.provenance,
        publishedOriginal: editedRecipe
          ? { version: 1, kind: "render", adjustments: result.provenance.recipe.adjustments }
          : { version: 1, kind: RAW_EXTENSIONS.has(path.extname(item.path).toLowerCase()) ? "render" : "source" },
      }), item.id, item.sha256);
      compressedReady = true;
      publishSnapshot();
    }

    database.prepare("UPDATE local_media SET embedding_status = 'processing', embedding_attempts = embedding_attempts + 1 WHERE id = ?").run(item.id);
    publishSnapshot();
    const embeddingInput = imageContext && encodedVariantKey ? imageContext : derivativePath;
    const embeddings = await indexCompressedImage(embeddingInput, {
      modelDirectory: path.join(__dirname, "models"),
      cacheDirectory: path.join(app.getPath("userData"), "models"),
      encodedVariantKey,
    });
    const sourceNow = await sha256File(item.path);
    if (sourceNow.sha256 !== item.sha256 || sourceNow.sizeBytes !== item.sizeBytes || sourceNow.modifiedAt !== item.modifiedAt) {
      throw Object.assign(new Error("The source changed during indexing; it will be rescanned."), { code: "SOURCE_CHANGED" });
    }

    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("DELETE FROM local_media_embeddings WHERE media_id = ?").run(item.id);
      database.prepare(
        "INSERT INTO local_media_embeddings (media_id, kind, face_number, model_id, model_version, dimensions, vector_json, updated_at)" +
        " VALUES (?, 'text-image', -1, ?, ?, ?, ?, ?)"
      ).run(item.id, embeddings.textModelId, embeddings.textModelVersion, TEXT_VECTOR_SIZE, JSON.stringify(embeddings.textEmbedding), Date.now());
      const insertFace = database.prepare(
        "INSERT INTO local_media_embeddings (media_id, kind, face_number, model_id, model_version, dimensions, vector_json, updated_at)" +
        " VALUES (?, 'face', ?, 'yunet-sface', ?, ?, ?, ?)"
      );
      embeddings.faceEmbeddings.forEach((vector, index) => insertFace.run(item.id, index, FACE_MODEL_VERSION, FACE_VECTOR_SIZE, JSON.stringify(vector), Date.now()));
      database.prepare("UPDATE local_media SET embedding_status = 'indexed', embedding_next_retry_at = NULL, processing_error = NULL WHERE id = ?").run(item.id);
      database.exec("COMMIT");
      publishSnapshot();
      scheduleCloudUpload();
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    if (error?.code === "SOURCE_CHANGED") {
      database.prepare("DELETE FROM local_media_embeddings WHERE media_id = ?").run(item.id);
      database.prepare(
        "UPDATE local_media SET status = 'stabilizing', first_seen_at = ?, sha256 = NULL, hashed_at = NULL," +
        " source_version_id = NULL," +
        " processing_status = 'pending', derivative_path = NULL, derivative_sha256 = NULL, derivative_size_bytes = NULL," +
        " derivative_width = NULL, derivative_height = NULL, preview_provenance_json = NULL, embedding_status = 'pending', embedding_attempts = 0," +
        " embedding_next_retry_at = NULL, processing_error = NULL WHERE id = ?"
      ).run(Date.now(), item.id);
      scheduleScan(FILE_STABILITY_MS + 250);
    } else if (error?.code === "SOURCE_OFFLINE" || error?.code === "ENOENT") {
      database.prepare("UPDATE local_media SET status = 'offline', processing_status = 'pending', embedding_status = 'pending', processing_error = NULL WHERE id = ?").run(item.id);
      database.prepare("UPDATE local_asset_locations SET state = 'offline' WHERE location_id = (SELECT location_id FROM local_media WHERE id = ?)").run(item.id);
    } else if (!compressedReady) {
      database.prepare("UPDATE local_media SET processing_status = 'failed', processing_error = ? WHERE id = ?")
        .run(String(error?.message || "Image compression failed").slice(0, 1000), item.id);
    } else {
      const attempts = database.prepare("SELECT embedding_attempts AS attempts FROM local_media WHERE id = ?").get(item.id)?.attempts || 1;
      const backoffMs = Math.min(6 * 60 * 60 * 1000, 30_000 * (2 ** Math.min(attempts - 1, 10)));
      database.prepare("UPDATE local_media SET embedding_status = 'retry', embedding_next_retry_at = ?, processing_error = ? WHERE id = ?")
        .run(Date.now() + backoffMs, String(error?.message || "Local image indexing failed").slice(0, 1000), item.id);
    }
  } finally {
    imageContext?.release();
    processingImages.delete(item.id);
    publishSnapshot();
    scheduleImageProcessing();
  }
}

function scheduleCloudUpload(delay = 0) {
  if (paused || uploadingItems.size >= resourceLimits().upload || !getCloudConfig()) return;
  clearTimeout(uploadTimer);
  uploadTimer = setTimeout(() => void uploadNextMedia(), delay);
}

async function desktopApiRequest(cloud, pathname, body, method = "POST") {
  // Chromium uses the operating system's proxy and certificate configuration.
  return requestCloudApi(cloud, pathname, body, method, net.fetch.bind(net));
}

async function setFolderCloudMapping(folderId, input) {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("Connect this desktop to Haven Cloud before mapping folders.");
  const folder = database.prepare("SELECT id, drive_id AS driveId, relative_path AS relativePath, project_id AS projectId, local_folder_key AS localFolderKey, cloud_watch_id AS cloudWatchId FROM watch_folders WHERE id = ? AND enabled = 1").get(folderId);
  if (!folder || (!folder.localFolderKey && (!folder.driveId || !folder.relativePath))) throw new Error("This folder has no local mapping identity. Choose the folder again.");
  if (folder.projectId && input?.projectId && folder.projectId !== input.projectId) throw new Error("Add this folder separately to the other project.");
  const identity = folder.localFolderKey ? { localFolderKey: folder.localFolderKey } : { identityMarkerId: folder.driveId, relativePath: folder.relativePath };
  if (input?.projectId && input.policy === "desktop_compressed_upload" && !input.workflow &&
      database.prepare("SELECT 1 AS present FROM local_cull_sources WHERE folder_id = ?").get(folderId)) {
    throw new Error("This folder is a local-only Cull source. Unlink it from Cull before mapping it to uploads.");
  }
  const pathname = `/api/devices/${cloud.deviceId}/watch-folders`;
  if (!input?.projectId) {
    if (folder.projectId) await desktopApiRequest(cloud, pathname, { ...identity, projectId: folder.projectId }, "DELETE");
    database.prepare("UPDATE watch_folders SET project_id = NULL, album_id = NULL, cloud_watch_id = NULL WHERE id = ?").run(folderId);
  } else {
    const policy = input.policy === "desktop_compressed_upload" ? "desktop_compressed_upload" : "index_only";
    const result = await desktopApiRequest(cloud, pathname, {
      ...identity,
      ...(folder.localFolderKey && folder.cloudWatchId ? { previousWatchFolderId: folder.cloudWatchId } : {}),
      projectId: input.projectId,
      albumId: input.albumId || null,
      policy,
    });
    if (!result.watchFolder?.id) throw new Error("Haven Cloud did not confirm the folder mapping.");
    database.prepare("UPDATE watch_folders SET project_id = ?, album_id = ?, policy = ?, cloud_watch_id = ? WHERE id = ?")
      .run(input.projectId, input.albumId || null, policy, result.watchFolder.id, folderId);
    if (folder.localFolderKey) {
      database.prepare("UPDATE watch_folders SET drive_id = NULL, relative_path = '' WHERE id = ?").run(folderId);
      database.prepare("UPDATE local_media SET drive_id = NULL WHERE folder_id = ?").run(folderId);
      database.prepare("UPDATE local_asset_locations SET drive_id = NULL WHERE folder_id = ?").run(folderId);
    }
  }
  await sendCloudHeartbeat();
  publishSnapshot();
  return getSnapshot();
}

async function refreshCloudProjects(cloud = getCloudConfig()) {
  if (!cloud) return [];
  const payload = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects`, undefined, "GET");
  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  writeSetting("cloudProjects", JSON.stringify(projects));
  publishSnapshot();
  return projects;
}

async function createCloudProject(input) {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("Connect this desktop to Haven Cloud before creating a project.");
  const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects`, {
    name: String(input?.name || "").trim(),
    description: String(input?.description || "").trim(),
  });
  await refreshCloudProjects(cloud);
  return result.project;
}

async function getCloudProjectDetail(projectId, albumId = null, collection = null, skip = 0) {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("Connect this desktop to Haven Cloud to view projects.");
  let projects;
  try { projects = JSON.parse(readSetting("cloudProjects", "[]")); } catch { projects = []; }
  let project = Array.isArray(projects) ? projects.find((item) => item.id === projectId) : null;
  if (!project) project = (await refreshCloudProjects(cloud)).find((item) => item.id === projectId);
  if (!project) throw new Error("Project not found or no longer available.");
  const root = `/api/devices/${cloud.deviceId}/projects/${projectId}`;
  const albumQuery = albumId ? `?parentAlbumId=${encodeURIComponent(albumId)}` : "";
  const mediaParams = new URLSearchParams();
  if (albumId) mediaParams.set("albumId", albumId);
  if (collection === "clientLikes") mediaParams.set("clientLikes", "1");
  if (collection === "myLikes") mediaParams.set("myLikes", "1");
  mediaParams.set("take", "24");
  mediaParams.set("skip", String(skip));
  const mediaQuery = mediaParams.size ? `?${mediaParams}` : "";
  const [albumsResult, mediaResult] = await Promise.all([
    desktopApiRequest(cloud, `${root}/albums${albumQuery}`, undefined, "GET"),
    desktopApiRequest(cloud, `${root}/media${mediaQuery}`, undefined, "GET"),
  ]);
  const snapshot = getSnapshot();
  return {
    project,
    albums: albumsResult.albums || [],
    media: mediaResult.media || [],
    hasMore: Boolean(mediaResult.hasMore),
    folders: snapshot.folders.filter((folder) => folder.projectId === projectId),
    jobs: snapshot.jobs.filter((job) => job.projectId === projectId && (job.albumId || "") === (albumId || "")),
  };
}

async function createCloudAlbum(projectId, parentAlbumId, name) {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("Connect this desktop to Haven Cloud before creating albums.");
  await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/albums`, { name, parentAlbumId });
  return getCloudProjectDetail(projectId, parentAlbumId);
}

async function setCloudAlbumCover(projectId, albumId, mediaFileId) {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("Connect this desktop to Haven Cloud to update album covers.");
  return desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/albums`, { action: "set-cover", albumId, coverMediaFileId: mediaFileId });
}

const albumCreations = new Map();
async function ensureCloudAlbum(projectId, parentAlbumId, name) {
  const key = JSON.stringify([projectId, parentAlbumId || null, name.toLocaleLowerCase()]);
  if (!albumCreations.has(key)) albumCreations.set(key, findOrCreateCloudAlbum(projectId, parentAlbumId, name));
  const creation = albumCreations.get(key);
  try { return await creation; }
  finally { if (albumCreations.get(key) === creation) albumCreations.delete(key); }
}

async function findOrCreateCloudAlbum(projectId, parentAlbumId, name) {
  const cloud = getCloudConfig();
  if (!cloud) throw new Error("Connect this desktop to Haven Cloud before creating import albums.");
  const query = parentAlbumId ? `?parentAlbumId=${encodeURIComponent(parentAlbumId)}` : "";
  const current = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/albums${query}`, undefined, "GET");
  const match = (current.albums || []).find((album) => String(album.name).localeCompare(name, undefined, { sensitivity: "accent" }) === 0);
  if (match) return match.id;
  const created = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/albums`, { name, parentAlbumId });
  if (!created.album?.id) throw new Error(`Haven Cloud did not return the ID for album “${name}”.`);
  return created.album.id;
}

let syncingSourceCatalogue = false;
async function syncSourceCatalogue() {
  const cloud = getCloudConfig();
  if (paused || syncingSourceCatalogue || !cloud) return;
  syncingSourceCatalogue = true;
  try {
    const rows = database.prepare(
      "SELECT m.path, m.sha256, m.size_bytes AS sizeBytes, f.project_id AS projectId, f.cloud_watch_id AS watchFolderId" +
      " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE m.status = 'ready' AND m.sha256 IS NOT NULL AND f.enabled = 1 AND f.cloud_watch_id IS NOT NULL" +
      " AND f.project_id IS NOT NULL AND f.direction != 'OUTPUT' AND NOT EXISTS" +
      " (SELECT 1 FROM local_cloud_catalogue c WHERE c.project_id = f.project_id AND c.sha256 = m.sha256)"
    ).all();
    const groups = new Map();
    for (const row of rows) {
      const extension = path.extname(row.path).toLowerCase();
      if (!/^\.[a-z0-9]{1,19}$/.test(extension) || !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes <= 0) continue;
      const mediaType = [".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".mts"].includes(extension) ? "VIDEO" : "PHOTO";
      const group = groups.get(row.watchFolderId) || [];
      group.push({ projectId: row.projectId, file: { filename: path.basename(row.path), extension, mediaType, sha256: row.sha256.toLowerCase(), sizeBytes: row.sizeBytes } });
      groups.set(row.watchFolderId, group);
    }
    const remember = database.prepare("INSERT OR IGNORE INTO local_cloud_catalogue (project_id, sha256) VALUES (?, ?)");
    for (const [watchFolderId, entries] of groups) {
      for (let index = 0; index < entries.length; index += 100) {
        const batch = entries.slice(index, index + 100);
        try {
          await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/catalogue`, { watchFolderId, files: batch.map(entry => entry.file) });
          for (const entry of batch) remember.run(entry.projectId, entry.file.sha256);
        } catch { /* Retry on the next heartbeat. */ }
      }
    }
  } finally { syncingSourceCatalogue = false; }
}

let syncingOriginalProcesses = false;
async function syncOriginalProcessInbox() {
  const cloud = getCloudConfig();
  if (!cloud || syncingOriginalProcesses) return;
  syncingOriginalProcesses = true;
  try {
    const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-request-inbox`, undefined, "GET");
    const workspace = readSetting("cloudWorkspaceId", "");
    const plan = eventWorkflowPlan("original_requested");
    for (const request of result.requests || []) {
      if (!request.projectId) continue;
      const needsApproval = Boolean(request.shareId && request.policyAtRequest !== "AUTOMATIC_CLOUD");
      for (const item of request.items || []) {
        const previous = eventProcesses.get(workspace, "original_requested", item.id);
        const sources = [{ hash: item.sourceChecksum, size: item.originalSizeBytes, filename: item.mediaFile?.originalFilename }];
        if (request.status === "PENDING" && needsApproval) {
          recordEventProcess({ event: "original_requested", identity: item.id, projectId: request.projectId,
            label: item.mediaFile?.originalFilename || "Original request", steps: ["request_approval", ...plan.steps],
            state: "request_approval", stepIndex: 0, detail: "Recipient request needs approval.", requestId: request.id, sources });
        } else if (!previous && request.status === "QUEUED") {
          const steps = [...(needsApproval ? ["request_approval"] : []), ...plan.steps];
          recordEventProcess({ event: "original_requested", identity: item.id, projectId: request.projectId,
            label: item.mediaFile?.originalFilename || "Original request", steps, state: "waiting_source",
            stepIndex: needsApproval ? 1 : 0, detail: "Waiting for the desktop source.", requestId: request.id, sources });
        } else if (previous && ["REJECTED", "READY"].includes(item.status)) {
          const steps = previous?.steps || [...(needsApproval ? ["request_approval"] : []), ...plan.steps];
          recordEventProcess({ event: "original_requested", identity: item.id, projectId: request.projectId,
            label: item.mediaFile?.originalFilename || "Original request", steps,
            state: item.status === "READY" ? "completed" : "declined", stepIndex: item.status === "READY" ? steps.length : 0,
            detail: item.status === "READY" ? "Uncompressed media is available." : "Request declined.", requestId: request.id, sources });
        } else if (previous?.state === "request_approval" && request.status === "QUEUED") {
          recordEventProcess({ ...previous, state: "waiting_source", stepIndex: 1, detail: "Waiting for the desktop source." });
        }
      }
    }
  } catch { /* Retry on the next heartbeat. */ }
  finally { syncingOriginalProcesses = false; }
}

async function processOriginalRequests() {
  const cloud = getCloudConfig();
  if (paused || processingOriginalRequests || selectedOriginals.isBusy() || !cloud) return;
  processingOriginalRequests = true;
  try {
    let cursor = null;
    do {
    const response = await fetch(`${cloud.baseUrl}/api/devices/${cloud.deviceId}/original-requests${cursor ? `?after=${encodeURIComponent(cursor)}` : ""}`, {
      headers: { authorization: `Bearer ${cloud.credential}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 401 || response.status === 404) {
      writeSetting("cloudCredential", "");
      publishSnapshot();
      return;
    }
    if (!response.ok) return;
    const payload = await response.json();
    for (const request of payload.requests || []) {
      let processEntry;
      try {
      if (!validOriginalRequest(request)) continue;
      const plan = validateDeliveryPlan("original_requested", eventWorkflowPlan("original_requested"));
      const workspace = readSetting("cloudWorkspaceId", "");
      const previous = eventProcesses.get(workspace, "original_requested", request.requestItemId);
      const prefix = previous?.steps[0] === "request_approval" ? ["request_approval"] : [];
      const steps = [...prefix, ...plan.steps];
      const base = { event: "original_requested", identity: request.requestItemId, projectId: request.projectId,
        label: request.filename || "Original request", steps, requestId: request.requestId,
        sources: [{ hash: request.sourceSha256, size: request.sourceSizeBytes, filename: request.filename }] };
      processEntry = base;
      if (!universalReviewApproved("original_requested", request.requestItemId, plan, base.label)) {
        const review = universalReviewStore.status("original_requested", request.requestItemId, plan, workspace);
        recordEventProcess({ ...base, state: review?.declined ? "declined" : "review",
          stepIndex: prefix.length + (review?.index || 0), reviewId: review?.id, detail: review?.declined ? "Human review declined." : "Waiting for human review." });
        continue;
      }
      const waiting = () => recordEventProcess({ ...base, state: "waiting_source", stepIndex: steps.indexOf("retrieve_original"), detail: "Waiting for the matching source." });
      waiting();
      const sourceSizeBytes = Number(request.sourceSizeBytes);
      if (!Number.isSafeInteger(sourceSizeBytes) || sourceSizeBytes <= 0) continue;
      let local = database.prepare(
        "SELECT m.id, m.path, m.status, m.sha256, m.size_bytes AS sizeBytes, f.cloud_watch_id AS watchFolderId" +
        " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
        " WHERE m.sha256 = ? AND m.size_bytes = ? AND m.status = 'ready' AND f.enabled = 1 AND f.cloud_watch_id IS NOT NULL AND f.project_id = ?" +
        " AND f.policy IN ('desktop_compressed_upload', 'index_only') AND f.direction != 'OUTPUT' LIMIT 1"
      ).get(request.sourceSha256.toLowerCase(), sourceSizeBytes, request.projectId);
      if (!local && request.registeredSource) {
        await reconcileDriveMounts();
        const registered = await resolveRegisteredSource(database, request.registeredSource);
        if (registered) local = { ...registered, status: "ready", sha256: request.sourceSha256, sizeBytes: sourceSizeBytes };
      }
      if (!local) {
        await reconcileDriveMounts();
        local = await resolveManualSource(database, request.projectId, request.sourceSha256, sourceSizeBytes);
      }
      if (!local) {
        const sorted = selectedOriginals.locate(request.projectId, request.sourceSha256, sourceSizeBytes);
        if (sorted && (request.registeredSource || request.allowDictionarySource ||
          database.prepare("SELECT 1 FROM local_manual_sources WHERE project_id = ? AND sha256 = ? AND size_bytes = ? LIMIT 1")
            .get(request.projectId, request.sourceSha256.toLowerCase(), sourceSizeBytes))) {
          local = { path: sorted, status: "ready", sha256: request.sourceSha256, sizeBytes: sourceSizeBytes,
            sourceScope: request.registeredSource ? "registered_drive" : request.allowDictionarySource ? "approved_dictionary" : "manual_upload" };
        }
      }
      if (!local && request.allowDictionarySource) {
        local = await locateDictionarySource(dictionaryDb, request.sourceSha256, sourceSizeBytes, readSetting("cloudWorkspaceId", ""));
      }
      if (!matchesOriginalSource(request, local)) continue;
      if (!request.publishedOriginal) continue;
      if (selectedOriginals.isBusy()) return;
      handlingOriginalFile = true;
      const sourceBeforeUpload = await sha256File(local.path);
      if (sourceBeforeUpload.sha256.toLowerCase() !== request.sourceSha256.toLowerCase() || sourceBeforeUpload.sizeBytes !== sourceSizeBytes) {
        scheduleScan(FILE_STABILITY_MS + 250);
        continue;
      }
      eventProcesses.saveLocations(workspace, "original_requested", request.requestItemId, [{ hash: request.sourceSha256, path: local.path }]);
      const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "haven-original-"));
      try {
      recordEventProcess({ ...base, state: "running", stepIndex: steps.indexOf("retrieve_original"), detail: "Retrieving uncompressed media." });
      await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-requests/${request.requestItemId}/stage`, {
        watchFolderId: local.watchFolderId, sourceSha256: sourceBeforeUpload.sha256,
      });
      await runUniversalWorkflow("original_requested", {
        source: local.path, snapshot: request.publishedOriginal, output: temporaryDirectory,
        mediaType: request.mediaType, sourceBeforeUpload, cloud, request, local, sourceSizeBytes,
      }, {
        retrieve_original: async (context) => {
          const { source, snapshot, output, mediaType, sourceBeforeUpload } = context;
          const master = mediaType === "VIDEO" ? { path: source, ...sourceBeforeUpload }
            : await renderPublishedOriginal(source, snapshot, output);
          return { ...context, master };
        },
        upload: async ({ master, cloud, request, local, sourceBeforeUpload, sourceSizeBytes }) => {
      recordEventProcess({ ...base, state: "running", stepIndex: steps.indexOf("upload"), detail: "Uploading uncompressed media." });
      const sourceAfterRender = await sha256File(local.path);
      if (sourceAfterRender.sha256 !== request.sourceSha256.toLowerCase() || sourceAfterRender.sizeBytes !== sourceSizeBytes) {
        throw new Error("The source changed during retrieval. Waiting for a new scan.");
      }
      const registration = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-requests/${request.requestItemId}/upload-url`, {
        watchFolderId: local.watchFolderId,
        sourceScope: local.sourceScope,
        sourceSha256: sourceBeforeUpload.sha256,
        sourceSizeBytes: sourceBeforeUpload.sizeBytes,
        masterSha256: master.sha256,
        masterSizeBytes: master.sizeBytes,
        masterExtension: master.extension,
        masterMimeType: master.mimeType,
      });
      if (registration.alreadyAvailable) return;
      if (!registration.mediaItemId || !registration.uploadUrl) throw new Error("Haven Cloud returned an incomplete original upload authorization.");
      const uploadUrl = new URL(registration.uploadUrl);
      if (uploadUrl.protocol !== "https:" || !uploadUrl.hostname.endsWith(".backblazeb2.com") || !uploadUrl.searchParams.has("X-Amz-Signature")) {
        throw new Error("Haven Cloud returned an invalid signed original upload URL.");
      }
      const uploadResponse = await fetch(uploadUrl, {
        method: "PUT",
        headers: { ...registration.headers, "content-length": String(master.sizeBytes) },
        body: fs.createReadStream(master.path),
        duplex: "half",
        redirect: "error",
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      if (!uploadResponse.ok) throw new Error(`Backblaze returned ${uploadResponse.status} while storing a specifically requested original.`);
      const sourceAfterUpload = await sha256File(local.path);
      if (sourceAfterUpload.sha256.toLowerCase() !== request.sourceSha256.toLowerCase() || sourceAfterUpload.sizeBytes !== sourceSizeBytes) {
        scheduleScan(FILE_STABILITY_MS + 250);
        throw new Error("The source changed during upload. Waiting for a new scan.");
      }
      await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-requests/${request.requestItemId}/confirm`, {
        mediaItemId: registration.mediaItemId,
        watchFolderId: local.watchFolderId,
        sourceScope: local.sourceScope,
      });
        },
      }, { original_requested: plan.steps.filter(step => step !== "review") });
      recordEventProcess({ ...base, state: "completed", stepIndex: steps.length, detail: "Uncompressed media is available." });
      } finally { await fsp.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {}); }
      } catch (error) {
        if (processEntry) recordEventProcess({ ...processEntry, state: "attention", stepIndex: 0, detail: error.message || "Original retrieval needs attention." });
      } finally { handlingOriginalFile = false; }
    }
    cursor = payload.nextCursor || null;
    } while (cursor);
  } catch {
    // The cloud request remains pending and is retried at the next heartbeat.
  } finally {
    processingOriginalRequests = false;
  }
}

let processingSelections = false;
const rawLinkRetryAt = new Map();

async function retrySelectionRawLinks(cloud, selection, rawLinks) {
  const retried = [];
  const workspace = readSetting("cloudWorkspaceId", "");
  for (const media of selection.media) {
    if (rawLinks.has(media.id) || RAW_EXTENSIONS.has(path.extname(media.filename || "").toLowerCase())) continue;
    const key = `${workspace}:${media.id}`;
    if ((rawLinkRetryAt.get(key) || 0) > Date.now()) continue;
    rawLinkRetryAt.set(key, Date.now() + 5 * 60_000);
    const size = Number(media.sizeBytes);
    if (!/^[a-f0-9]{64}$/i.test(media.sha256 || "") || !Number.isSafeInteger(size) || size <= 0) continue;
    const row = database.prepare("SELECT m.path FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id = ? AND f.enabled = 1 AND m.sha256 = ? AND m.size_bytes = ? AND m.status = 'ready' LIMIT 1")
      .get(selection.projectId, media.sha256, size);
    const source = row || await resolveRegisteredSource(database, media.registeredSource) ||
      await resolveManualSource(database, selection.projectId, media.sha256, size) ||
      (dictionaryDb && await locateDictionarySource(dictionaryDb, media.sha256, size, workspace));
    if (source && await queueRawAssociation(cloud, selection.projectId, media.id, source.path, media.sha256)) retried.push(media.id);
  }
  for (let offset = 0; offset < retried.length; offset += 100) {
    const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${selection.projectId}/raw-links`,
      { mediaIds: retried.slice(offset, offset + 100) }, "POST");
    for (const link of result.links || []) rawLinks.set(link.mediaFileId, link);
  }
}

async function processConfirmedSelections() {
  const cloud = getCloudConfig();
  if (paused || processingSelections || selectedOriginals.isBusy() || !cloud) return;
  let plan;
  let planError;
  try {
    plan = eventWorkflowPlan("selection_confirmed");
    if (plan.steps.length) validateDeliveryPlan("selection_confirmed", plan);
  } catch (error) { planError = error.message; }
  const workspace = readSetting("cloudWorkspaceId", "");
  processingSelections = true;
  const endpoint = `/api/devices/${cloud.deviceId}/selection-events`;
  try {
    const { selections = [] } = await desktopApiRequest(cloud, endpoint, undefined, "GET");
    for (const selection of selections) {
      const label = `Selection of ${selection.media.length} photo(s)`;
      const steps = plan?.steps || [];
      const report = (state, detail, stepIndex = 0, reviewId = null) => {
        selectionNotifications.update(workspace, selection.id, label, state, detail);
        recordEventProcess({ event: "selection_confirmed", identity: selection.id, projectId: selection.projectId,
          label, steps, state: state === "waiting" ? "waiting_source" : state, stepIndex, detail, reviewId,
          sources: selection.media.map(media => ({ hash: media.sha256, size: media.sizeBytes, filename: media.filename })) });
      };
      if (planError) { report("attention", planError); continue; }
      if ([...selectedOriginals.completed(), ...selectedOriginals.closing()].includes(selection.projectId)) {
        report("waiting", "Reopen the completed project before sorting new selections.");
        continue;
      }
      if (originalFilesBusy(selection.projectId)) {
        report("waiting", "Waiting for active media processing before sorting originals.");
        continue;
      }
      if (!plan?.steps.length) {
        report("attention", "No event workflow is configured. Add original source retrieval under Workflows → Event workflows.");
        continue;
      }
      let claimed = selection.status === "PROCESSING" && selection.owned;
      try {
        if (!universalReviewApproved("selection_confirmed", selection.id, plan, label)) {
          const review = universalReviewStore.status("selection_confirmed", selection.id, plan, workspace);
          report(review?.declined ? "declined" : "review", review?.declined ? "Human review declined." : "Waiting for human review.",
            review?.index || 0, review?.id);
          continue;
        }
        const sources = [];
        const rawLinks = new Map();
        for (let offset = 0; offset < selection.media.length; offset += 100) {
          const mediaIds = selection.media.slice(offset, offset + 100).map(media => media.id);
          const response = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${selection.projectId}/raw-links`, { mediaIds }, "POST");
          for (const link of response.links || []) rawLinks.set(link.mediaFileId, link);
        }
        await retrySelectionRawLinks(cloud, selection, rawLinks);
        let unlinked = false;
        for (const selected of selection.media) {
          const link = rawLinks.get(selected.id);
          const isRaw = RAW_EXTENSIONS.has(path.extname(selected.filename || "").toLowerCase());
          if (!link && !isRaw) { unlinked = true; break; }
          const media = link ? { ...selected, sha256: link.rawSha256, sizeBytes: link.rawSize, registeredSource: null } : selected;
          const size = Number(media.sizeBytes);
          if (!/^[a-f0-9]{64}$/i.test(media.sha256 || "") || !Number.isSafeInteger(size) || size <= 0) throw new Error("Selection has an invalid source fingerprint.");
          const row = database.prepare("SELECT m.path FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id = ? AND f.enabled = 1 AND m.sha256 = ? AND m.size_bytes = ? AND m.status = 'ready' LIMIT 1").get(selection.projectId, media.sha256, size);
          const source = row || await resolveRegisteredSource(database, media.registeredSource) ||
            await resolveManualSource(database, selection.projectId, media.sha256, size) ||
            (selectedOriginals.locate(selection.projectId, media.sha256, size) && { path: selectedOriginals.locate(selection.projectId, media.sha256, size) }) ||
            (dictionaryDb && await locateDictionarySource(dictionaryDb, media.sha256, size, workspace));
          if (!source || !RAW_EXTENSIONS.has(path.extname(source.path).toLowerCase())) break;
          sources.push({ media, path: source.path });
        }
        if (!sources.length || sources.length !== selection.media.length) {
          report("waiting", unlinked ? "RAW not linked for one or more selected photos. Check Archive metadata and source associations." : "Waiting for matching RAW sources. Reconnect the archived drive and retry.");
          continue;
        }
        if (!claimed) {
          await desktopApiRequest(cloud, endpoint, { id: selection.id, action: "CLAIM" }, "PATCH");
          claimed = true;
        }
        report("running", "Verifying and linking original image sources.", steps.indexOf("retrieve_raw"));
        await runUniversalWorkflow("selection_confirmed", { selection, sources }, {
          retrieve_raw: async context => {
            const references = await referenceConfirmedSources(context.sources, sha256File);
            await selectedOriginals.sort(selection.projectId, selection.id, context.sources.map(({ media, path: sourcePath }) =>
              ({ hash: media.sha256.toLowerCase(), size: Number(media.sizeBytes), path: sourcePath })));
            eventProcesses.saveLocations(workspace, "selection_confirmed", selection.id, references.map(reference => ({
              ...reference, path: selectedOriginals.locate(selection.projectId, reference.hash, Number(context.sources.find(s => s.media.sha256.toLowerCase() === reference.hash).media.sizeBytes)) || reference.path,
            })));
            return context;
          },
        }, { selection_confirmed: plan.steps.filter(step => step !== "review") });
        await desktopApiRequest(cloud, endpoint, { id: selection.id, action: "COMPLETE" }, "PATCH");
        report("completed", "Selected originals grouped in the Haven Selected folder.", steps.length);
      } catch (error) {
        report("attention", error.message || "Original source retrieval could not finish.");
        try {
          if (!claimed) { await desktopApiRequest(cloud, endpoint, { id: selection.id, action: "CLAIM" }, "PATCH"); claimed = true; }
          if (claimed) await desktopApiRequest(cloud, endpoint, { id: selection.id, action: "FAIL", error: error.message }, "PATCH");
        } catch { /* Another device may own this selection. */ }
      }
    }
  } catch { /* Retry at the next heartbeat. */ }
  finally { processingSelections = false; }
}

async function resolveFolderAlbum(folderId, projectId, baseAlbumId, relativeDirectory) {
  const readStructure = () => safeJson(database.prepare("SELECT structure_json AS value FROM watch_folders WHERE id = ?").get(folderId)?.value, {});
  const structure = readStructure();
  const plan = albumRoutePlan(relativeDirectory, structure.routes, baseAlbumId || null);
  let albumId = plan.parentAlbumId;
  for (const segment of plan.segments) albumId = await ensureCloudAlbum(projectId, albumId, segment);
  if (plan.segments.length && albumId) {
    const latest = readStructure();
    const existing = albumRouteForRelativePath(relativeDirectory, latest.routes || []);
    const normalized = relativeDirectory.replace(/\\/g, "/").toLocaleLowerCase();
    if (existing?.prefix === normalized) return existing.albumId;
    latest.routes = [...(latest.routes || []), { relativePrefix: relativeDirectory, albumId }];
    database.prepare("UPDATE watch_folders SET structure_json = ? WHERE id = ?").run(JSON.stringify(latest), folderId);
  }
  return albumId;
}

async function resolveUploadAlbum(item) {
  const relativeDirectory = path.relative(item.folderPath, item.path).replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  return resolveFolderAlbum(item.localFolderId, item.projectId, item.albumId, relativeDirectory);
}

function localPhotoVectors(id) {
  const rows = database.prepare("SELECT kind, face_number AS faceNumber, model_id AS modelId, model_version AS modelVersion, dimensions, vector_json AS vectorJson FROM local_media_embeddings WHERE media_id = ? ORDER BY kind, face_number").all(id);
  const text = rows.find(row => row.kind === "text-image"), faces = rows.filter(row => row.kind === "face");
  if (!text || text.modelId !== TEXT_MODEL_ID || text.modelVersion !== TEXT_MODEL_VERSION || faces.length > 20 ||
      faces.some(row => row.modelVersion !== FACE_MODEL_VERSION || row.dimensions !== FACE_VECTOR_SIZE)) {
    throw new Error("The local embedding catalogue is incomplete or uses an unsupported model version.");
  }
  return { textModelVersion: text.modelVersion, textEmbedding: JSON.parse(text.vectorJson),
    faceModelVersion: FACE_MODEL_VERSION, faceEmbeddings: faces.map(row => JSON.parse(row.vectorJson)) };
}

async function uploadNextMedia() {
  const cloud = getCloudConfig();
  if (paused || uploadingItems.size >= resourceLimits().upload || !cloud) return;
  if (selectedOriginals.isBusy()) { scheduleCloudUpload(1000); return; }
  const now = Date.now();
  const item = database.prepare(
    "SELECT m.id, m.path, m.file_name AS fileName, m.extension, m.sha256 AS sourceSha256," +
    " m.size_bytes AS sourceSizeBytes, m.replace_existing AS replaceExisting, m.preview_provenance_json AS provenanceJson, m.derivative_path AS derivativePath, m.derivative_sha256 AS compressedSha256," +
    " m.derivative_size_bytes AS compressedSizeBytes, m.derivative_width AS width, m.derivative_height AS height," +
    " f.cloud_watch_id AS watchFolderId, f.path AS folderPath, f.structure_json AS structureJson, m.folder_id AS localFolderId," +
    " f.project_id AS projectId, f.album_id AS albumId, m.upload_attempts AS uploadAttempts" +
    " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.enabled = 1 AND f.direction != 'OUTPUT' AND f.policy = 'desktop_compressed_upload' AND f.project_id IS NOT NULL AND f.cloud_watch_id IS NOT NULL" +
    " AND (NOT EXISTS (SELECT 1 FROM local_workflow_runs w WHERE w.project_id = f.project_id) OR EXISTS (SELECT 1 FROM local_workflow_runs w WHERE w.project_id = f.project_id AND w.state = 'delivering'" +
    " AND (w.batch_initialized = 0 OR EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = w.project_id AND b.media_id = m.id AND b.source_version_id = m.source_version_id AND b.active = 1))))" +
    " AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id AND d.album_id IN ('', COALESCE(f.album_id, '')) AND d.asset_id = m.asset_id AND d.decision = 'exclude')" +
    " AND m.status = 'ready' AND m.processing_status = 'compressed' AND m.embedding_status = 'indexed'" +
    " AND m.upload_status IN ('pending', 'retry') AND COALESCE(m.upload_next_retry_at, 0) <= ?" +
    (uploadingItems.size ? ` AND m.id NOT IN (${[...uploadingItems].map(() => "?").join(",")})` : "") +
    " ORDER BY m.first_seen_at LIMIT 1"
  ).get(now, ...uploadingItems);
  if (!item) {
    const retry = database.prepare(
      "SELECT MIN(m.upload_next_retry_at) AS nextRetry FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE f.enabled = 1 AND f.policy = 'desktop_compressed_upload' AND m.status = 'ready' AND m.embedding_status = 'indexed' AND m.upload_status = 'retry'"
    ).get();
    if (retry?.nextRetry) scheduleCloudUpload(Math.max(1000, retry.nextRetry - now));
    return;
  }

  uploadingItems.add(item.id);
  uploadProgress.set(item.id, { progress: 72, stage: "Preparing cloud upload" });
  database.prepare("UPDATE local_media SET upload_status = 'uploading', upload_attempts = upload_attempts + 1 WHERE id = ?").run(item.id);
  scheduleCloudUpload();
  publishSnapshot();
  try {
    const derivative = await sha256File(item.derivativePath);
    if (derivative.sha256 !== item.compressedSha256 || derivative.sizeBytes !== item.compressedSizeBytes) {
      database.prepare("UPDATE local_media SET processing_status = 'pending', embedding_status = 'pending', upload_status = 'pending', derivative_path = NULL, derivative_sha256 = NULL, derivative_size_bytes = NULL, derivative_width = NULL, derivative_height = NULL, preview_provenance_json = NULL WHERE id = ?")
        .run(item.id);
      database.prepare("DELETE FROM local_media_embeddings WHERE media_id = ?").run(item.id);
      scheduleImageProcessing();
      return;
    }

    const apiRoot = `/api/devices/${cloud.deviceId}/media`;
    const albumId = await resolveUploadAlbum(item);
    const registration = await desktopApiRequest(cloud, apiRoot, {
      watchFolderId: item.watchFolderId,
      projectId: item.projectId,
      albumId,
      sourceSha256: item.sourceSha256,
      compressedSha256: item.compressedSha256,
      originalFilename: item.fileName,
      sourceExtension: item.extension,
      sourceSizeBytes: item.sourceSizeBytes,
      compressedSizeBytes: item.compressedSizeBytes,
      width: item.width,
      height: item.height,
      processorVersion: "sharp-webp-1600-q82-shared-preview-v1",
      publishedOriginal: safeJson(item.provenanceJson, {})?.publishedOriginal || null,
      replaceExisting: Boolean(item.replaceExisting),
    });
    if (!registration.mediaFileId || !registration.mediaItemId) throw new Error("Haven Cloud returned an incomplete desktop media registration.");
    database.prepare("UPDATE local_media SET cloud_media_file_id = ?, cloud_media_item_id = ? WHERE id = ?")
      .run(registration.mediaFileId, registration.mediaItemId, item.id);

    if (!registration.alreadyAvailable) {
      const uploadUrl = new URL(registration.uploadUrl);
      if (uploadUrl.protocol !== "https:" || !uploadUrl.hostname.endsWith(".backblazeb2.com") || !uploadUrl.searchParams.has("X-Amz-Signature")) {
        throw new Error("Haven Cloud returned an invalid signed upload URL.");
      }
      const uploadStream = new Transform({
        transform(chunk, _encoding, callback) {
          uploadedBytes += chunk.length;
          const percentage = Math.min(100, Math.floor(uploadedBytes * 100 / item.compressedSizeBytes));
          uploadProgress.set(item.id, {
            progress: 72 + Math.floor(percentage * 0.25),
            stage: `Uploading compressed media · ${percentage}%`,
          });
          const now = Date.now();
          if (now - lastProgressPublish >= 200 || percentage === 100) {
            lastProgressPublish = now;
            publishSnapshot();
          }
          callback(null, chunk);
        },
      });
      const sourceStream = fs.createReadStream(item.derivativePath);
      let uploadedBytes = 0;
      let lastProgressPublish = 0;
      sourceStream.on("error", (error) => uploadStream.destroy(error));
      sourceStream.pipe(uploadStream);
      const uploadResponse = await fetch(uploadUrl, {
        method: "PUT",
        headers: { ...registration.headers, "content-length": String(item.compressedSizeBytes) },
        body: uploadStream,
        duplex: "half",
        redirect: "error",
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      if (!uploadResponse.ok) {
        throw Object.assign(new Error(`Backblaze returned ${uploadResponse.status} while storing the compressed derivative.`), { retryable: true });
      }
      uploadProgress.set(item.id, { progress: 98, stage: "Compressed media uploaded · sending embeddings" });
      publishSnapshot();
      await desktopApiRequest(cloud, `${apiRoot}/${registration.mediaFileId}/confirm`, {
        mediaItemId: registration.mediaItemId,
        watchFolderId: item.watchFolderId,
        replacement: registration.replacement || null,
      });
    }

    uploadProgress.set(item.id, { progress: 98, stage: "Uploading embeddings to Haven Cloud" });
    publishSnapshot();
    await desktopApiRequest(cloud, `${apiRoot}/${registration.mediaFileId}/embeddings`, {
      watchFolderId: item.watchFolderId, ...localPhotoVectors(item.id),
    });
    await queueRawAssociation(cloud, item.projectId, registration.mediaFileId, item.path, item.sourceSha256);
    database.prepare("UPDATE local_media SET upload_status = 'synced', replace_existing = 0, upload_next_retry_at = NULL, uploaded_at = ?, processing_error = NULL WHERE id = ?")
      .run(Date.now(), item.id);
    const workflow = database.prepare("SELECT project_id AS projectId, workflow_json AS workflowJson FROM local_workflow_runs WHERE project_id = ? AND state = 'delivering'").get(item.projectId);
    if (workflow) {
      const pendingDelivery = database.prepare("SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id WHERE f.project_id = ? AND m.status = 'ready' AND m.upload_status != 'synced' AND EXISTS (SELECT 1 FROM local_workflow_batch_media b WHERE b.project_id = f.project_id AND b.media_id = m.id AND b.source_version_id = m.source_version_id AND b.active = 1) AND NOT EXISTS (SELECT 1 FROM local_cull_decisions d WHERE d.project_id = f.project_id AND d.album_id IN ('', COALESCE(f.album_id, '')) AND d.asset_id = m.asset_id AND d.decision = 'exclude') LIMIT 1").get(item.projectId);
      if (!pendingDelivery) {
        const workflowDefinition = JSON.parse(workflow.workflowJson);
        const deliveryIndexes = workflowDefinition.stages.map((stage, index) => ({ stage, index })).filter(({ stage }) => stage.enabled && ["compress", "index", "upload"].includes(stage.type)).map(({ index }) => index);
        database.prepare("UPDATE local_workflow_runs SET state = 'ready', stage_index = ?, updated_at = ? WHERE project_id = ?").run(Math.max(...deliveryIndexes) + 1, Date.now(), item.projectId);
        void advanceWorkflow(item.projectId);
      }
    }
    uploadProgress.delete(item.id);
    publishSnapshot();
  } catch (error) {
    const attempts = (item.uploadAttempts || 0) + 1;
    const retryable = error?.retryable || !error?.httpStatus || error.httpStatus === 408 || error.httpStatus === 429 || error.httpStatus >= 500;
    if (retryable) {
      const backoffMs = Math.min(6 * 60 * 60 * 1000, 30_000 * (2 ** Math.min(attempts - 1, 10)));
      database.prepare("UPDATE local_media SET upload_status = 'retry', upload_next_retry_at = ?, processing_error = ? WHERE id = ?")
        .run(Date.now() + backoffMs, String(error?.message || "Desktop media upload failed").slice(0, 1000), item.id);
    } else {
      database.prepare("UPDATE local_media SET upload_status = 'failed', processing_error = ? WHERE id = ?")
        .run(String(error?.message || "Desktop media upload failed").slice(0, 1000), item.id);
    }
  } finally {
    uploadProgress.delete(item.id);
    uploadingItems.delete(item.id);
    publishSnapshot();
    scheduleCloudUpload();
  }
}

async function scanAll() {
  if (paused) return;
  if (selectedOriginals.isBusy()) { scheduleScan(1000); return; }
  if (scanning) {
    scanAgain = true;
    return;
  }
  scanning = true;
  scanEnumerating = true;
  const scanStartedAt = Date.now();
  try {
    await selectedOriginals.recover();
    await reconcileDriveMounts();
    if (dictionaryDb?.prepare("SELECT 1 FROM roots WHERE drive_id IS NOT NULL LIMIT 1").get()) requestDictionaryScan();
    for (const folder of listFolders()) {
      if (!folder.enabled) continue;
      let rootIsAvailable = false;
      try {
        rootIsAvailable = (await fsp.stat(folder.path)).isDirectory();
      } catch {
        rootIsAvailable = false;
      }
      if (!rootIsAvailable) continue;

      let scopeCompleted = true;
      const folderStructure = safeJson(folder.structureJson, {});
      try {
        for await (const filePath of walkMediaFiles(folder.path)) {
        if (selectedOriginals.protects(filePath)) continue;
        const relativePath = path.relative(folder.path, filePath).replace(/\\/g, "/");
        if (isExcludedRelativePath(relativePath, folderStructure.excludedPaths)) continue;
        try {
          await observeMedia(folder, filePath, await fsp.stat(filePath), Date.now());
        } catch {
          scopeCompleted = false;
        }
        }
      } catch {
        scopeCompleted = false;
      }
      if (scopeCompleted && folder.projectId && folder.policy === "desktop_compressed_upload" && folder.direction !== "OUTPUT") {
        try {
          const directories = await listAlbumDirectories(folder.path, folderStructure.excludedPaths || [], isSelectedDirectory);
          const pending = recordWatchDirectories(database, folder.id, directories);
          for (const directory of pending) {
            try {
              await resolveFolderAlbum(folder.id, folder.projectId, folder.albumId, directory);
              database.prepare("UPDATE local_watch_directories SET pending = 0 WHERE folder_id = ? AND relative_path = ?").run(folder.id, directory);
            } catch {
              // Keep the directory pending and retry when Cloud is available.
            }
          }
        } catch {
          // An incomplete directory scan must not retire previously observed folders.
        }
      }
      if (scopeCompleted) {
        database.prepare(
          "UPDATE local_media SET status = 'missing' WHERE folder_id = ? AND last_seen_at < ? AND status != 'missing'" +
          " AND NOT EXISTS (SELECT 1 FROM local_selected_originals s WHERE s.state != 'restored' AND (s.original_path = local_media.path OR s.sorted_path = local_media.path))"
        ).run(folder.id, scanStartedAt);
        database.prepare(
          "UPDATE local_asset_locations SET state = 'missing', is_current = 0, retired_at = ?" +
          " WHERE location_id IN (SELECT location_id FROM local_media WHERE folder_id = ? AND status = 'missing' AND last_seen_at < ?)"
        ).run(Date.now(), folder.id, scanStartedAt);
      }
    }
    scanEnumerating = false;
    reconcileMovedAssets();
    checkNewWorkflowBatches();
    scheduleImageProcessing();
    localScanRevision++;
    publishSnapshot();
    const pendingFiles = database.prepare(
      "SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE f.enabled = 1 AND m.status = 'stabilizing' LIMIT 1"
    ).get();
    if (pendingFiles) scheduleScan(FILE_STABILITY_MS + 250);
    const pendingWorkflow = database.prepare("SELECT project_id AS projectId FROM local_workflow_runs WHERE state = 'awaiting_photos' AND folder_id IS NOT NULL").all();
    for (const run of pendingWorkflow) {
      advanceWorkflow(run.projectId);
    }
  } finally {
    scanEnumerating = false;
    scanning = false;
    if (scanAgain) {
      scanAgain = false;
      scheduleScan();
    }
  }
}

function reconcileMovedAssets() {
  const newcomers = database.prepare(
    "SELECT m.id, m.asset_id AS assetId, m.location_id AS locationId, m.path, m.folder_id AS folderId," +
    " m.file_name AS fileName, m.extension, m.size_bytes AS sizeBytes, m.modified_at AS modifiedAt," +
    " m.last_seen_at AS lastSeenAt, m.drive_id AS driveId, m.relative_path AS relativePath," +
    " m.sha256, m.source_version_id AS sourceVersionId, f.project_id AS projectId" +
    " FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
    " WHERE f.enabled = 1 AND m.identity_pending = 1 AND m.status = 'ready' AND m.sha256 IS NOT NULL AND m.source_version_id IS NOT NULL" +
    " AND m.processing_status = 'pending' AND m.embedding_status = 'pending' AND m.upload_status = 'pending'" +
    " AND m.derivative_path IS NULL AND m.cloud_media_file_id IS NULL AND m.cloud_media_item_id IS NULL"
  ).all();

  for (const candidate of newcomers) {
    const scopeClause = candidate.driveId ? "old.drive_id = ?" : "old.drive_id IS NULL AND old.folder_id = ?";
    const scopeId = candidate.driveId || candidate.folderId;
    const matchingRows = database.prepare(
      "SELECT old.id, old.asset_id AS assetId, old.location_id AS locationId, old.status," +
      " old.sha256, old_folder.project_id AS projectId FROM local_media old" +
      " JOIN watch_folders old_folder ON old_folder.id = old.folder_id" +
      ` WHERE old.id != ? AND old.sha256 = ? AND ${scopeClause}` +
      " AND old_folder.enabled = 1 AND COALESCE(old_folder.project_id, '') = COALESCE(?, '')"
    ).all(candidate.id, candidate.sha256, scopeId, candidate.projectId);
    if (matchingRows.length !== 1 || matchingRows[0].status !== "missing") {
      database.prepare("UPDATE local_media SET identity_pending = 0 WHERE id = ?").run(candidate.id);
      continue;
    }
    const previous = matchingRows[0];
    if (previous.assetId === candidate.assetId) {
      database.prepare("UPDATE local_media SET identity_pending = 0 WHERE id = ?").run(candidate.id);
      continue;
    }
    const oldVersion = database.prepare(
      "SELECT source_version_id AS sourceVersionId FROM local_source_versions WHERE asset_id = ? AND sha256 = ?"
    ).get(previous.assetId, candidate.sha256);
    if (!oldVersion) {
      database.prepare("UPDATE local_media SET identity_pending = 0 WHERE id = ?").run(candidate.id);
      continue;
    }

    const now = Date.now();
    database.exec("BEGIN IMMEDIATE");
    try {
      const currentNew = database.prepare(
        "SELECT asset_id AS assetId, location_id AS locationId, path, sha256, status," +
        " processing_status AS processingStatus, embedding_status AS embeddingStatus, upload_status AS uploadStatus," +
        " identity_pending AS identityPending, derivative_path AS derivativePath, cloud_media_file_id AS cloudMediaFileId," +
        " cloud_media_item_id AS cloudMediaItemId FROM local_media WHERE id = ?"
      ).get(candidate.id);
      const currentOld = database.prepare("SELECT asset_id AS assetId, status, sha256 FROM local_media WHERE id = ?").get(previous.id);
      if (!currentNew || !currentOld || currentOld.status !== "missing" || currentOld.sha256 !== candidate.sha256 ||
          currentNew.sha256 !== candidate.sha256 || currentNew.status !== "ready" ||
          currentNew.identityPending !== 1 ||
          currentNew.processingStatus !== "pending" || currentNew.embeddingStatus !== "pending" || currentNew.uploadStatus !== "pending" ||
          currentNew.derivativePath || currentNew.cloudMediaFileId || currentNew.cloudMediaItemId) {
        database.exec("ROLLBACK");
        continue;
      }
      database.prepare("UPDATE local_asset_locations SET state = 'moved', is_current = 0, retired_at = ? WHERE location_id = ?")
        .run(now, previous.locationId);
      database.prepare("UPDATE local_asset_locations SET asset_id = ?, state = 'current', is_current = 1, retired_at = NULL WHERE location_id = ?")
        .run(previous.assetId, currentNew.locationId);
      database.prepare("DELETE FROM local_media WHERE id = ?").run(candidate.id);
      database.prepare(
        "UPDATE local_media SET path = ?, folder_id = ?, file_name = ?, extension = ?, size_bytes = ?, modified_at = ?," +
        " status = 'ready', last_seen_at = ?, drive_id = ?, relative_path = ?, location_id = ?, source_version_id = ? WHERE id = ?"
      ).run(candidate.path, candidate.folderId, candidate.fileName, candidate.extension, candidate.sizeBytes, candidate.modifiedAt,
        candidate.lastSeenAt, candidate.driveId, candidate.relativePath, currentNew.locationId, oldVersion.sourceVersionId, previous.id);
      database.prepare("DELETE FROM local_source_versions WHERE asset_id = ?").run(candidate.assetId);
      database.prepare("DELETE FROM local_assets WHERE asset_id = ?").run(candidate.assetId);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}

function createWindow() {
  const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "haven.png"));
  windowRef = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    show: false,
    title: "Studio Haven",
    backgroundColor: "#031510",
    icon,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    ...(process.platform !== "darwin" ? { titleBarOverlay: { color: "#031510", symbolColor: "#effaf4", height: 38 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  windowRef.loadFile(path.join(__dirname, "renderer", "index.html"));
  windowRef.once("ready-to-show", () => {
    windowRef.maximize();
    if (!process.argv.includes("--hidden")) windowRef.show();
    publishSnapshot();
  });
  windowRef.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      windowRef.hide();
    }
  });
  windowRef.on("closed", () => { windowRef = undefined; });
}

function updateTrayMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open Studio Haven", click: () => { if (!windowRef) createWindow(); else windowRef.show(); } },
    {
      label: paused ? "Resume folder watching" : "Pause folder watching",
      click: async () => {
        paused = !paused;
        writeSetting("watchPaused", paused);
        if (paused) {
          clearTimeout(scanTimer);
          closeWatchers();
        } else {
          refreshWatchers();
          await scanAll();
        }
        publishSnapshot();
        updateTrayMenu();
      },
    },
    { type: "separator" },
    { label: "Quit Studio Haven", click: () => app.quit() },
  ]));
}

function registerIpc() {
  ipcMain.handle("desktop:menu-action", async (event, action) => {
    assertTrustedSender(event);
    if (!windowRef) return;
    const contents = windowRef.webContents;
    const actions = {
      undo: () => contents.undo(), redo: () => contents.redo(), cut: () => contents.cut(),
      copy: () => contents.copy(), paste: () => contents.paste(), selectAll: () => contents.selectAll(),
      reload: () => contents.reload(), zoomIn: () => contents.setZoomLevel(Math.min(3, contents.getZoomLevel() + 0.5)),
      zoomOut: () => contents.setZoomLevel(Math.max(-3, contents.getZoomLevel() - 0.5)),
      resetZoom: () => contents.setZoomLevel(0), fullscreen: () => windowRef.setFullScreen(!windowRef.isFullScreen()),
      minimize: () => windowRef.minimize(), maximize: () => windowRef.isMaximized() ? windowRef.unmaximize() : windowRef.maximize(),
      close: () => windowRef.close(), quit: () => app.quit(),
      about: () => dialog.showMessageBox(windowRef, { type: "info", title: "Studio Haven", message: "Studio Haven Desktop", detail: `Version ${app.getVersion()}`, icon: nativeImage.createFromPath(path.join(__dirname, "assets", "haven.png")) }),
    };
    if (Object.hasOwn(actions, action)) return actions[action]();
  });
  ipcMain.handle("desktop:request-inbox", async (event) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud) return { connected: false, requests: [] };
    const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-request-inbox`, undefined, "GET");
    const findSource = database.prepare(
      "SELECT 1 FROM local_media m JOIN watch_folders f ON f.id = m.folder_id" +
      " WHERE m.sha256 = ? AND m.size_bytes = ? AND m.status = 'ready' AND f.enabled = 1" +
      " AND f.cloud_watch_id IS NOT NULL AND f.project_id = ?" +
      " AND f.policy IN ('desktop_compressed_upload', 'index_only') AND f.direction != 'OUTPUT' LIMIT 1"
    );
    let eventWorkflow;
    let eventWorkflowError;
    try {
      eventWorkflow = eventWorkflowPlan("original_requested");
      validateDeliveryPlan("original_requested", eventWorkflow);
    } catch (error) { eventWorkflowError = error.message; }
    return { connected: true, eventWorkflow, eventWorkflowError, requests: (result.requests || []).map(request => ({
      ...request, items: request.items.map(item => ({
        ...item, sourceFound: Boolean(item.sourceChecksum && item.originalSizeBytes &&
          Number.isSafeInteger(Number(item.originalSizeBytes)) &&
          (findSource.get(item.sourceChecksum.toLowerCase(), Number(item.originalSizeBytes), request.projectId) ||
            (!request.shareId && dictionarySources(dictionaryDb, item.sourceChecksum, Number(item.originalSizeBytes),
              readSetting("cloudWorkspaceId", "")).length)))
      }))
    })) };
  });
  ipcMain.handle("desktop:decide-request", async (event, requestId, decision) => {
    assertTrustedSender(event);
    if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(requestId) || !["APPROVE", "REJECT"].includes(decision)) {
      throw new Error("Choose a valid request and decision.");
    }
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect this desktop to Haven Cloud first.");
    const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-request-inbox`, { requestId, decision }, "PATCH");
    void syncOriginalProcessInbox();
    if (decision === "APPROVE") void processOriginalRequests();
    return result;
  });
  ipcMain.handle("dictionary:folders", (event) => {
    assertTrustedSender(event);
    const roots = archiveFolders(dictionaryDb);
    const localDrives = new Set(roots.map(root => root.cloud_drive_id).filter(Boolean));
    const workspace = readSetting("cloudWorkspaceId", "");
    const shared = dictionaryDb.prepare("SELECT id,name FROM archive_shared_drives WHERE workspace_id=? ORDER BY name").all(workspace)
      .filter(drive => !localDrives.has(drive.id))
      .map(drive => ({ id: "shared:" + drive.id, name: drive.name, shared: true, state: "shared" }));
    return { roots: [...roots, ...shared], scanning: dictionaryScanning, error: dictionaryError };
  });
  ipcMain.handle("dictionary:search", (event, filters = {}) => {
    assertTrustedSender(event);
    const input = {
      query: String(filters?.query || "").slice(0, 300), type: String(filters?.type || ""),
      rootId: String(filters?.rootId || "").slice(0, 80), assignment: String(filters?.assignment || ""),
      offset: Math.min(10000000, Math.max(0, Number(filters?.offset) || 0)),
    };
    return { ...searchDictionary(dictionaryDb, input), scanning: dictionaryScanning, error: dictionaryError };
  });
  ipcMain.handle("desktop:event-archive-context", async (event, type, identity) => {
    assertTrustedSender(event);
    const sources = await eventArchiveLocations(type, identity);
    return sources.map(source => ({ ...source, locations: source.locations.map(location => ({
      kind: location.kind, folder: path.dirname(location.path), filename: path.basename(location.path),
    })) }));
  });
  ipcMain.handle("desktop:retry-selection", async (event, identity) => {
    assertTrustedSender(event);
    const workspace = readSetting("cloudWorkspaceId", "");
    const entry = typeof identity === "string" && /^[a-f0-9-]{36}$/i.test(identity)
      ? eventProcesses.get(workspace, "selection_confirmed", identity) : null;
    const cloud = getCloudConfig();
    if (!entry || entry.state !== "attention" || !cloud) throw new Error("This selection cannot be retried.");
    await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/selection-events`, { id: identity, action: "RETRY" }, "PATCH");
    recordEventProcess({ ...entry, state: "waiting_source", detail: "Selection queued for retry." });
    void processConfirmedSelections();
  });
  ipcMain.handle("desktop:preview-uncompressed-media", async (event, identity) => {
    assertTrustedSender(event);
    const workspace = readSetting("cloudWorkspaceId", "");
    const entry = typeof identity === "string" && /^[a-f0-9-]{36}$/i.test(identity)
      ? eventProcesses.get(workspace, "original_requested", identity) : null;
    const cloud = getCloudConfig();
    if (!entry || entry.state !== "completed" || !cloud) throw new Error("The published master is unavailable.");
    const master = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/original-requests/${identity}/download`, undefined, "GET");
    const url = new URL(master.downloadUrl);
    const size = Number(master.size);
    const mime = String(master.mimeType || "").toLowerCase();
    if (url.protocol !== "https:" || !url.hostname.endsWith(".backblazeb2.com") || !url.searchParams.has("X-Amz-Signature") ||
        !/^[a-f0-9]{64}$/i.test(master.sha256 || "") || !Number.isSafeInteger(size) || size <= 0 || size > 128 * 1024 * 1024 ||
        !["image/jpeg", "image/png", "image/webp", "video/mp4", "video/quicktime", "video/webm"].includes(mime)) {
      throw new Error("This published master cannot be previewed here.");
    }
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error("Could not load the published master.");
    const chunks = [];
    const hash = crypto.createHash("sha256");
    let received = 0;
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received > size) throw new Error("The published master exceeded its expected size.");
      hash.update(chunk);
      chunks.push(Buffer.from(chunk));
    }
    if (received !== size || hash.digest("hex") !== master.sha256.toLowerCase()) throw new Error("The published master could not be verified.");
    return { mimeType: mime, dataUrl: `data:${mime};base64,${Buffer.concat(chunks).toString("base64")}` };
  });
  ipcMain.handle("desktop:organize-selection", async (event, identity) => {
    assertTrustedSender(event);
    const workspace = readSetting("cloudWorkspaceId", "");
    const entry = typeof identity === "string" && /^[a-f0-9-]{36}$/i.test(identity)
      ? eventProcesses.get(workspace, "selection_confirmed", identity) : null;
    if (!entry || entry.state !== "completed") throw new Error("Choose a completed selection.");
    if (processingSelections || originalFilesBusy(entry.projectId)) throw new Error("Wait for active media processing to finish, then try again.");
    const sources = await eventArchiveLocations("selection_confirmed", identity);
    if (!sources.length || sources.some(source => !source.locations.length)) throw new Error("Connect all source drives before organizing this selection.");
    try {
      await selectedOriginals.sort(entry.projectId, identity, sources.map(source => ({ hash: source.hash, size: source.size, path: source.locations[0].path })));
      eventProcesses.saveLocations(workspace, "selection_confirmed", identity, sources.map(source => ({
        hash: source.hash, path: selectedOriginals.locate(entry.projectId, source.hash, source.size) || source.locations[0].path,
      })));
      recordEventProcess({ ...entry, detail: "Selected originals grouped in the Haven Selected folder." });
    } finally { publishSnapshot(); }
  });
  async function rawLinkReview(identity) {
    const workspace = readSetting("cloudWorkspaceId", ""), cloud = getCloudConfig();
    const entry = typeof identity === "string" && /^[a-f0-9-]{36}$/i.test(identity)
      ? eventProcesses.get(workspace, "selection_confirmed", identity) : null;
    if (!entry || !cloud) throw new Error("This selection is unavailable.");
    const response = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/selection-events?id=${identity}`, undefined, "GET");
    const selection = response.selections?.find(row => row.id === identity && row.projectId === entry.projectId);
    if (!selection) throw new Error("This selection is unavailable.");
    const linked = new Set(), previews = new Map();
    for (let i = 0; i < selection.media.length; i += 100) {
      const mediaIds = selection.media.slice(i, i + 100).map(row => row.id);
      const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${entry.projectId}/raw-links`, { mediaIds, includePreviews: true }, "POST");
      for (const link of result.links || []) linked.add(link.mediaFileId);
      for (const preview of result.previews || []) previews.set(preview.mediaFileId, preview.url);
    }
    return { cloud, projectId: entry.projectId, media: selection.media.filter(row => !linked.has(row.id) && !RAW_EXTENSIONS.has(path.extname(row.filename || "").toLowerCase())).map(row => ({ ...row, previewUrl: previews.get(row.id) })) };
  }
  ipcMain.handle("desktop:raw-link-review", async (event, identity) => {
    assertTrustedSender(event);
    return (await rawLinkReview(identity)).media.map(({ id, filename, sha256, previewUrl }) => ({ id, filename, sha256, previewUrl }));
  });
  ipcMain.handle("desktop:choose-raw-link", async (event, identity, mediaId) => {
    assertTrustedSender(event);
    const review = await rawLinkReview(identity);
    const photo = review.media.find(row => row.id === mediaId);
    if (!photo || !/^[a-f0-9]{64}$/i.test(photo.sha256 || "")) throw new Error("This photo no longer needs a RAW link.");
    const picked = await dialog.showOpenDialog(windowRef, { title: `Choose archived RAW for ${photo.filename}`,
      properties: ["openFile"], filters: [{ name: "Camera RAW", extensions: [...RAW_EXTENSIONS].map(ext => ext.slice(1)) }] });
    if (picked.canceled || !picked.filePaths[0]) return false;
    const file = picked.filePaths[0];
    if (!RAW_EXTENSIONS.has(path.extname(file).toLowerCase())) throw new Error("Choose a camera RAW file.");
    const fingerprint = await sha256File(file);
    const indexed = dictionarySources(dictionaryDb, fingerprint.sha256, fingerprint.sizeBytes, readSetting("cloudWorkspaceId", ""))
      .some(row => RAW_EXTENSIONS.has(path.extname(row.relative_path).toLowerCase()));
    if (!indexed) throw new Error("Add and scan this RAW folder in Archive first.");
    await desktopApiRequest(review.cloud, `/api/devices/${review.cloud.deviceId}/projects/${review.projectId}/raw-links`, {
      mediaFileId: photo.id, sourceSha256: photo.sha256, rawSha256: fingerprint.sha256, rawSize: fingerprint.sizeBytes,
    }, "PUT");
    void processConfirmedSelections();
    return true;
  });
  ipcMain.handle("desktop:open-sorted-selection", async (event, identity) => {
    assertTrustedSender(event);
    const entry = typeof identity === "string" && /^[a-f0-9-]{36}$/i.test(identity)
      ? eventProcesses.get(readSetting("cloudWorkspaceId", ""), "selection_confirmed", identity) : null;
    const folder = entry && selectedOriginals.sortedFolder(entry.projectId, identity);
    if (!folder) throw new Error("This selection has no sorted folder.");
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  ipcMain.handle("desktop:set-project-completed", async (event, projectId, completed) => {
    assertTrustedSender(event);
    const projects = JSON.parse(readSetting("cloudProjects", "[]"));
    if (typeof completed !== "boolean" || !projects.some(project => project.id === projectId)) throw new Error("Choose a project in this workspace.");
    if (completed) {
      if (processingSelections || originalFilesBusy(projectId)) throw new Error("Wait for active media processing to finish, then try again.");
      try {
        await selectedOriginals.complete(projectId);
        const workspace = readSetting("cloudWorkspaceId", "");
        for (const entry of eventProcesses.list(workspace).filter(item => item.projectId === projectId && item.event === "selection_confirmed" && item.state === "completed")) {
          eventProcesses.update(workspace, { ...entry, detail: "Project complete. Sorted originals were restored to their previous folders." });
        }
      } finally { publishSnapshot(); }
    } else { selectedOriginals.reopen(projectId); publishSnapshot(); }
    return getSnapshot();
  });
  ipcMain.handle("desktop:preview-event-source", async (event, type, identity, hash) => {
    assertTrustedSender(event);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Choose a valid source.");
    const [source] = await eventArchiveLocations(type, identity, hash);
    if (!source?.locations.length) throw new Error("Connect the source drive to preview this image.");
    let lastError;
    for (const location of source.locations) {
      try { return await verifiedPhotoPreview(location.path, hash, source.size); }
      catch (error) { lastError = error; }
    }
    throw new Error("This image could not be previewed.", { cause: lastError });
  });
  ipcMain.handle("desktop:open-event-archive-folder", async (event, type, identity, hash, index) => {
    assertTrustedSender(event);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) || !Number.isInteger(index) || index < 0) throw new Error("Choose a valid source.");
    const source = (await eventArchiveLocations(type, identity)).find(item => item.hash === hash);
    const location = source?.locations[index];
    if (!location) throw new Error("This source folder is unavailable. Reconnect the drive and try again.");
    const error = await shell.openPath(path.dirname(location.path));
    if (error) throw new Error(error);
  });
  ipcMain.handle("desktop:reveal-event-archive-source", async (event, type, identity, hash, index) => {
    assertTrustedSender(event);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) || !Number.isInteger(index) || index < 0) throw new Error("Choose a valid source.");
    const source = (await eventArchiveLocations(type, identity)).find(item => item.hash === hash);
    const location = source?.locations[index];
    if (!location) throw new Error("This source location is unavailable.");
    const fingerprint = await sha256File(location.path);
    if (fingerprint.sha256.toLowerCase() !== hash || fingerprint.sizeBytes !== source.size) throw new Error("This file has changed since it was indexed.");
    shell.showItemInFolder(location.path);
  });
  ipcMain.handle("dictionary:add-folder", async (event) => {
    assertTrustedSender(event);
    const selection = await dialog.showOpenDialog(windowRef, { title: "Add a Dictionary folder", properties: ["openDirectory"] });
    if (selection.canceled || !selection.filePaths[0]) return;
    const rootPath = await fsp.realpath(selection.filePaths[0]);
    const roots = dictionaryDb.prepare("SELECT path FROM roots").all();
    if (roots.some(root => isPathWithin(root.path, rootPath) || isPathWithin(rootPath, root.path))) {
      throw new Error("This folder overlaps a folder already in the Dictionary.");
    }
    const drive = database.prepare("SELECT * FROM enrolled_drives ORDER BY length(root_path) DESC").all()
      .find(item => isPathWithin(item.root_path, rootPath));
    addRoot(dictionaryDb, rootPath, path.basename(rootPath) || rootPath, drive ? {
      id: drive.id, workspaceId: drive.workspace_id, root: drive.root_path, state: drive.state,
      relative: normalizeRelativePath(drive.root_path, rootPath),
    } : null);
    requestDictionaryScan();
  });
  ipcMain.handle("dictionary:scan", (event) => { assertTrustedSender(event); requestDictionaryScan(); });
  ipcMain.handle("dictionary:share-folder", async (event, id) => {
    assertTrustedSender(event);
    if (typeof id !== "string" || id.length > 80) throw new Error("Invalid folder.");
    const root = dictionaryDb.prepare("SELECT * FROM roots WHERE id=?").get(id);
    if (!root) throw new Error("Folder not found.");
    const drive = await registerDriveForFolder(root.path, { requireCloud: true });
    const relative = normalizeRelativePath(drive.rootPath, root.path);
    dictionaryDb.prepare("UPDATE roots SET drive_id=?,cloud_drive_id=(SELECT cloud_drive_id FROM enrolled_drives WHERE id=?),workspace_id=?,drive_root=?,drive_relative=?,drive_state='available' WHERE id=?")
      .run(drive.id, drive.id, drive.workspaceId, drive.rootPath, relative, id);
    requestDictionaryScan();
  });
  ipcMain.handle("dictionary:toggle-folder", (event, id, enabled) => {
    assertTrustedSender(event);
    if (typeof id !== "string" || id.length > 80 || typeof enabled !== "boolean") throw new Error("Invalid folder.");
    dictionaryDb.prepare("UPDATE roots SET enabled=?,state=?,scan_phase=? WHERE id=?").run(enabled ? 1 : 0, enabled ? "pending" : "paused", enabled ? "pending" : "paused", id);
    requestDictionaryScan();
  });
  ipcMain.handle("dictionary:history", (event, hash) => {
    assertTrustedSender(event);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid fingerprint.");
    return dictionaryHistory(dictionaryDb, hash);
  });
  ipcMain.handle("dictionary:preview", async (event, hash) => {
    assertTrustedSender(event);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid fingerprint.");
    if (dictionaryPreviewActive) throw new Error("Another preview is loading. Try again shortly.");
    dictionaryPreviewActive = true;
    try { return await dictionaryPreview(dictionaryDb, hash); }
    finally { dictionaryPreviewActive = false; }
  });
  ipcMain.handle("dictionary:projects", async (event) => {
    assertTrustedSender(event);
    const workspaceId = readSetting("cloudWorkspaceId", "");
    return { workspaceId, projects: await refreshCloudProjects() };
  });
  ipcMain.handle("dictionary:link", async (event, hash, projectId) => {
    assertTrustedSender(event);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) || !dictionaryDb.prepare("SELECT 1 FROM contents WHERE hash=?").get(hash)) throw new Error("Media not found.");
    const workspaceId = readSetting("cloudWorkspaceId", "");
    if (!workspaceId) throw new Error("Connect a Haven workspace first.");
    const projects = await refreshCloudProjects();
    const project = projects.find(item => item.id === projectId);
    if (!project) throw new Error("Project not found in the connected workspace.");
    dictionaryDb.prepare("INSERT OR IGNORE INTO project_links VALUES (?,?,?,?,?)").run(hash, workspaceId, project.id, project.name, Date.now());
  });
  ipcMain.handle("dictionary:unlink", (event, hash, workspaceId, projectId) => {
    assertTrustedSender(event);
    if (![hash, workspaceId, projectId].every(value => typeof value === "string" && value.length <= 80)) throw new Error("Invalid link.");
    dictionaryDb.prepare("DELETE FROM project_links WHERE hash=? AND workspace_id=? AND project_id=?").run(hash, workspaceId, projectId);
  });
  ipcMain.handle("desktop:get-snapshot", (event) => {
    assertTrustedSender(event);
    return getSnapshot();
  });
  ipcMain.handle("desktop:start-device-pairing", async (event, config) => {
    assertTrustedSender(event);
    return startDevicePairing(config);
  });
  ipcMain.handle("desktop:revoke-device-enrollment", async (event) => {
    assertTrustedSender(event);
    return revokeDeviceEnrollment();
  });
  ipcMain.handle("desktop:set-folder-cloud-mapping", async (event, folderId, mapping) => {
    assertTrustedSender(event);
    if (typeof folderId !== "string" || !mapping || typeof mapping !== "object") throw new Error("Choose a valid folder and project mapping.");
    return setFolderCloudMapping(folderId, mapping);
  });
  ipcMain.handle("desktop:list-projects", async (event) => {
    assertTrustedSender(event);
    return { projects: await refreshCloudProjects() };
  });
  ipcMain.handle("desktop:project-settings", async (event, projectId, limit) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect to Haven Cloud first.");
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId)) throw new Error("Choose a project.");
    if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > 2147483647)) throw new Error("Enter a nonnegative whole number.");
    return desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/settings`,
      limit === undefined ? undefined : { clientLikeLimit: limit }, limit === undefined ? "GET" : "PATCH");
  });
  ipcMain.handle("desktop:update-project-settings", async (event, projectId, fields) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect to Haven Cloud first.");
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId) || !fields || typeof fields !== "object") throw new Error("Choose a project.");
    const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/settings`, fields, "PATCH");
    await refreshCloudProjects(cloud).catch(() => {});
    return result;
  });
  ipcMain.handle("desktop:manage-project-album", async (event, projectId, action, fields) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect to Haven Cloud first.");
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId) ||
        !fields || typeof fields.albumId !== "string" || !/^[0-9a-f-]{36}$/i.test(fields.albumId) ||
        !["rename", "delete"].includes(action)) throw new Error("Choose an album.");
    const path = `/api/devices/${cloud.deviceId}/projects/${projectId}/albums`;
    return desktopApiRequest(cloud, path, action === "rename"
      ? { action, albumId: fields.albumId, name: fields.name }
      : { albumId: fields.albumId, confirmation: fields.confirmation }, action === "rename" ? "PATCH" : "DELETE");
  });
  ipcMain.handle("desktop:delete-cloud-project", async (event, projectId, confirmation) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect to Haven Cloud first.");
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId) || typeof confirmation !== "string") throw new Error("Choose a project.");
    const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/settings`, { confirmation }, "DELETE");
    let cached;
    try { cached = JSON.parse(readSetting("cloudProjects", "[]")); } catch { cached = []; }
    writeSetting("cloudProjects", JSON.stringify(cached.filter(project => project.id !== projectId)));
    publishSnapshot();
    await refreshCloudProjects(cloud).catch(() => {});
    return result;
  });
  ipcMain.handle("desktop:register-storage-drive", async (event) => {
    assertTrustedSender(event);
    if (!getCloudConfig()) throw new Error("Connect this desktop to Haven Cloud before registering a storage drive.");
    const selection = await dialog.showOpenDialog(windowRef, {
      title: "Choose a folder on the storage drive", properties: ["openDirectory"],
    });
    if (selection.canceled || !selection.filePaths[0]) return getSnapshot();
    const drive = await registerDriveForFolder(await fsp.realpath(selection.filePaths[0]), { requireCloud: true });
    if (drive) await sendCloudHeartbeat();
    publishSnapshot();
    return getSnapshot();
  });
  ipcMain.handle("desktop:create-project", async (event, input) => {
    assertTrustedSender(event);
    return createCloudProject(input || {});
  });
  ipcMain.handle("desktop:save-workflow", (event, projectId, workflow) => {
    assertTrustedSender(event);
    return saveWorkflow(projectId, workflow);
  });
  ipcMain.handle("desktop:list-universal-workflows", (event) => {
    assertTrustedSender(event);
    return universalWorkflowStore.list(readSetting("cloudWorkspaceId", ""));
  });
  ipcMain.handle("desktop:list-universal-reviews", (event) => {
    assertTrustedSender(event);
    return universalReviewStore.pending(readSetting("cloudWorkspaceId", ""));
  });
  ipcMain.handle("desktop:list-selection-notifications", event => {
    assertTrustedSender(event);
    return selectionNotifications.list(readSetting("cloudWorkspaceId", ""));
  });
  ipcMain.handle("desktop:read-selection-notifications", event => {
    assertTrustedSender(event);
    selectionNotifications.markRead(readSetting("cloudWorkspaceId", ""));
  });
  ipcMain.handle("desktop:decide-universal-review", (event, id, decision) => {
    assertTrustedSender(event);
    decideUniversalReview(id, decision);
  });
  ipcMain.handle("desktop:save-universal-workflow", (event, workflow) => {
    assertTrustedSender(event);
    const workspace = readSetting("cloudWorkspaceId", "");
    const previous = universalWorkflowStore.list(workspace).find(item => item.id === workflow?.id);
    const saved = universalWorkflowStore.save(readSetting("cloudWorkspaceId", ""), workflow);
    if (previous) universalReviewStore.clearPending(previous.event, workspace);
    universalReviewStore.clearPending(saved.event, workspace);
    sendNotificationUpdate();
    retryEventWorkflowImports();
    void processOriginalRequests();
    void processConfirmedSelections();
    return saved;
  });
  ipcMain.handle("desktop:delete-universal-workflow", (event, id, revision) => {
    assertTrustedSender(event);
    const workspace = readSetting("cloudWorkspaceId", "");
    const previous = universalWorkflowStore.list(workspace).find(item => item.id === id);
    universalWorkflowStore.remove(readSetting("cloudWorkspaceId", ""), id, revision);
    if (previous) universalReviewStore.clearPending(previous.event, workspace);
    sendNotificationUpdate();
    retryEventWorkflowImports();
    void processOriginalRequests();
  });
  ipcMain.handle("desktop:approve-workflow-stage", async (event, projectId, stage) => {
    assertTrustedSender(event);
    if (["process-new-batch", "skip-new-batch"].includes(stage)) {
      if (paused || scanning) throw new Error("Wait for folder watching and scanning to finish, then try again.");
      await scanAll();
    }
    return approveWorkflowStage(projectId, stage);
  });
  ipcMain.handle("desktop:cloud-image-search", async (event, projectId, albumId, query) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect to Haven Cloud to search.");
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId) ||
        (albumId != null && (typeof albumId !== "string" || !/^[0-9a-f-]{36}$/i.test(albumId)))) {
      throw new Error("Choose a valid project and album.");
    }
    const root = `/api/devices/${cloud.deviceId}/projects/${projectId}/search`;
    if (query === undefined) {
      return desktopApiRequest(cloud, root + (albumId ? `?albumId=${encodeURIComponent(albumId)}` : ""), undefined, "GET");
    }
    if (typeof query !== "string" || query.trim().length < 2 || query.length > 500) {
      throw new Error("Enter at least two characters (up to 500).");
    }
    const embedding = await embedSearchText(query.trim(), path.join(app.getPath("userData"), "models"));
    return desktopApiRequest(cloud, root, { albumId: albumId || null, modelVersion: TEXT_MODEL_VERSION, embedding });
  });
  ipcMain.handle("desktop:get-project-detail", async (event, projectId, albumId, collection, skip = 0) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || (albumId !== null && albumId !== undefined && typeof albumId !== "string")) throw new Error("Choose a valid project and album.");
    if (collection !== undefined && collection !== null && !["clientLikes", "myLikes"].includes(collection)) throw new Error("Choose a valid media collection.");
    if (!Number.isInteger(skip) || skip < 0) throw new Error("Choose a valid media page.");
    return getCloudProjectDetail(projectId, albumId || null, collection || null, skip);
  });
  ipcMain.handle("desktop:start-cull", async (event, projectId, albumId, config = {}) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 200 || (albumId !== null && albumId !== undefined && (typeof albumId !== "string" || albumId.length > 200))) {
      throw new Error("Choose a valid local project collection.");
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Choose valid Cull settings.");
    if (paused) throw new Error("Folder watching is paused. Resume folder watching, then analyze again.");
    await scanAll();
    while (scanning) await new Promise((resolve) => setTimeout(resolve, 50));
    const readiness = cullEngine.getSourceReadiness(projectId, albumId || null);
    if (readiness.verifying > 0) {
      throw new Error(`${readiness.verifying} supported photo${readiness.verifying === 1 ? " is" : "s are"} still being copied or verified. Wait for folder scanning to finish, then analyze again.`);
    }
    if (readiness.ready === 0) {
      if (readiness.unsupported > 0) throw new Error(`No JPEG or supported RAW photos were found. ${readiness.unsupported} other media file${readiness.unsupported === 1 ? " was" : "s were"} found; Cull does not analyze those formats.`);
      throw new Error("No verified JPEG or supported RAW photos were found in the linked Cull folders. Check the folder and try again.");
    }
    return cullEngine.start({ projectId, albumId: albumId || null, config });
  });
  ipcMain.handle("desktop:add-cull-source", async (event, projectId, albumId, selection = {}) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 200 || (albumId !== null && albumId !== undefined && (typeof albumId !== "string" || albumId.length > 200))) {
      throw new Error("Choose a valid local project collection.");
    }
    let allowedProjects = [];
    try { allowedProjects = JSON.parse(readSetting("cloudProjects", "[]")); } catch { allowedProjects = []; }
    if (!Array.isArray(allowedProjects) || !allowedProjects.some((project) => project.id === projectId)) throw new Error("Choose a project in this desktop's current workspace.");
    const pending = pendingFolderAnalyses.get(selection.analysisToken);
    if (!pending) throw new Error("This folder preview expired. Choose the folder again.");
    const folderPath = pending.folderPath;
    const structure = { version: 1, excludedPaths: pending.analysis.excludedPaths, groups: approvedFolderGroups(pending.analysis, selection.groups), routes: [] };
    const existing = database.prepare("SELECT id, project_id AS projectId, direction, policy FROM watch_folders WHERE path = ?").get(folderPath);
    if (existing?.projectId || existing?.direction === "OUTPUT" || existing?.policy === "desktop_compressed_upload") {
      throw new Error("That folder is already linked to the upload flow. Choose a separate local-only folder so Cull cannot affect uploads.");
    }
    const folderId = existing?.id || crypto.randomUUID();
    const previous = database.prepare("SELECT project_id AS projectId, album_id AS albumId FROM local_cull_sources WHERE folder_id = ?").get(folderId);
    if (previous && (previous.projectId !== projectId || (previous.albumId || null) !== (albumId || null))) {
      throw new Error("This local folder is already assigned to another Cull collection.");
    }
    if (!existing) {
      database.prepare(
        "INSERT INTO watch_folders (id, path, added_at, enabled, relative_path, direction, policy, structure_json) VALUES (?, ?, ?, 1, '', 'INPUT', 'index_only', ?)"
      ).run(folderId, folderPath, new Date().toISOString(), JSON.stringify(structure));
    } else {
      database.prepare("UPDATE watch_folders SET enabled = 1, structure_json = ? WHERE id = ?").run(JSON.stringify(structure), folderId);
    }
    database.prepare(
      "INSERT INTO local_cull_sources (folder_id, project_id, album_id, created_at) VALUES (?, ?, ?, ?)" +
      " ON CONFLICT(folder_id) DO UPDATE SET project_id = excluded.project_id, album_id = excluded.album_id"
    ).run(folderId, projectId, albumId || null, Date.now());
    refreshWatchers();
    publishSnapshot();
    await scanAll();
    pendingFolderAnalyses.delete(selection.analysisToken);
    return { cancelled: false, sources: cullEngine.listSources(projectId, albumId || null) };
  });
  ipcMain.handle("desktop:remove-cull-source", (event, projectId, albumId, folderId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || typeof folderId !== "string" || folderId.length > 100 ||
        (albumId !== null && albumId !== undefined && typeof albumId !== "string")) throw new Error("Choose a valid local Cull source.");
    return cullEngine.unlinkSource(projectId, albumId || null, folderId);
  });
  ipcMain.handle("desktop:list-cull-sources", (event, projectId, albumId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 200 || (albumId !== null && albumId !== undefined && typeof albumId !== "string")) throw new Error("Choose a valid local project collection.");
    return cullEngine.listSources(projectId, albumId || null);
  });
  ipcMain.handle("desktop:get-cull-run", (event, runId, offset = 0, directory = "all") => {
    assertTrustedSender(event);
    if (runId !== null && runId !== undefined && (typeof runId !== "string" || runId.length > 100) || !Number.isInteger(offset) || offset < 0) throw new Error("Choose a valid Cull run page.");
    return runId ? cullEngine.getRun(runId, { offset, limit: 100, directory }) : null;
  });
  ipcMain.handle("desktop:get-cull-preview", async (event, runId, assetId, thumbnail = false) => {
    assertTrustedSender(event);
    if (typeof runId !== "string" || runId.length > 100 || typeof assetId !== "string" || assetId.length > 100) throw new Error("Choose a valid Cull preview.");
    const preview = await cullEngine.getPreview(runId, assetId);
    if (preview.format !== "webp" || preview.data.byteLength > 8 * 1024 * 1024) throw new Error("This local preview is too large to display safely.");
    const data = thumbnail === true
      ? await require("sharp")(preview.data).resize({ width: 480, height: 480, fit: "inside", withoutEnlargement: true }).webp({ quality: 72 }).toBuffer()
      : preview.data;
    return { dataUrl: `data:image/webp;base64,${data.toString("base64")}` };
  });
  ipcMain.handle("desktop:get-latest-cull-run", (event, projectId, albumId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 200 || (albumId !== null && albumId !== undefined && (typeof albumId !== "string" || albumId.length > 200))) {
      throw new Error("Choose a valid local project collection.");
    }
    return cullEngine.getLatest(projectId, albumId || null);
  });
  ipcMain.handle("desktop:set-cull-decision", (event, runId, assetId, decision, offset = 0, directory = "all") => {
    assertTrustedSender(event);
    if (typeof runId !== "string" || runId.length > 100 || typeof assetId !== "string" || assetId.length > 100 || !Number.isInteger(offset) || offset < 0) throw new Error("Choose a valid Cull item.");
    return cullEngine.setDecision(runId, assetId, decision, offset, directory);
  });
  ipcMain.handle("desktop:set-cull-group-override", (event, runId, groupId, ignored, offset = 0, directory = "all") => {
    assertTrustedSender(event);
    if (typeof runId !== "string" || runId.length > 100 || typeof groupId !== "string" || groupId.length > 100 ||
        typeof ignored !== "boolean" || !Number.isInteger(offset) || offset < 0) throw new Error("Choose a valid Cull group action.");
    return cullEngine.setGroupOverride(runId, groupId, ignored, offset, directory);
  });
  ipcMain.handle("desktop:cancel-cull", (event, runId) => {
    assertTrustedSender(event);
    if (typeof runId !== "string" || runId.length > 100) throw new Error("Choose a valid Cull run.");
    return { cancelled: cullEngine.cancel(runId) };
  });
  ipcMain.handle("desktop:list-color-sources", (event, projectId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100) throw new Error("Choose a project to open its Edit library.");
    return colorEngine.listSources(projectId);
  });
  ipcMain.handle("desktop:list-color-presets", (event) => {
    assertTrustedSender(event);
    return colorEngine.listPresets();
  });
  ipcMain.handle("desktop:save-color-preset", (event, name, recipe) => {
    assertTrustedSender(event);
    return colorEngine.savePreset(name, recipe || {});
  });
  ipcMain.handle("desktop:start-color-lighting-groups", (event, projectId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100) throw new Error("Choose a project before grouping its Edit photos.");
    return colorEngine.startLightingGrouping(projectId);
  });
  ipcMain.handle("desktop:cancel-color-lighting-groups", (event, groupingRunId) => {
    assertTrustedSender(event);
    if (typeof groupingRunId !== "string" || groupingRunId.length > 100) throw new Error("Choose a valid lighting analysis.");
    return { cancelled: colorEngine.cancelLightingGrouping(groupingRunId) };
  });
  ipcMain.handle("desktop:get-color-lighting-groups", (event, projectId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100) throw new Error("Choose a project to load its lighting groups.");
    return colorEngine.getLightingGroups(projectId);
  });
  ipcMain.handle("desktop:apply-color-lighting-group", (event, projectId, groupId, recipe) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100 || typeof groupId !== "string" || groupId.length > 100) throw new Error("Choose a valid project lighting group.");
    return colorEngine.applyLightingGroupRecipe(projectId, groupId, recipe || {});
  });
  ipcMain.handle("desktop:add-color-source", async (event, selection = {}) => {
    assertTrustedSender(event);
    const pending = pendingFolderAnalyses.get(selection.analysisToken);
    if (!pending) throw new Error("This folder preview expired. Choose the folder again.");
    if (typeof selection.projectId !== "string" || selection.projectId.length > 100) throw new Error("Choose a project before adding an Edit folder.");
    const folderPath = pending.folderPath;
    const structure = { version: 1, excludedPaths: pending.analysis.excludedPaths, groups: approvedFolderGroups(pending.analysis, selection.groups), routes: [] };
    const existing = database.prepare("SELECT id, project_id AS projectId, direction, policy FROM watch_folders WHERE path = ?").get(folderPath);
    if (existing?.projectId || existing?.direction === "OUTPUT" || existing?.policy === "desktop_compressed_upload") {
      throw new Error("That folder is linked to cloud upload. Choose a separate local-only Color folder so corrected copies cannot enter the upload flow.");
    }
    const existingColorOwner = existing && database.prepare("SELECT project_id AS projectId FROM local_color_sources WHERE folder_id = ?").get(existing.id);
    if (existingColorOwner?.projectId && existingColorOwner.projectId !== selection.projectId) throw new Error("This Edit folder is already assigned to another project.");
    const mappedRoots = database.prepare(
      "SELECT path FROM watch_folders WHERE project_id IS NOT NULL OR direction = 'OUTPUT' OR policy = 'desktop_compressed_upload'"
    ).all();
    if (mappedRoots.some((root) => isPathWithin(root.path, folderPath) || isPathWithin(folderPath, root.path))) {
      throw new Error("Choose a local Color folder that does not overlap a watched cloud-upload folder.");
    }
    const folderId = existing?.id || crypto.randomUUID();
    if (!existing) {
      database.prepare(
        "INSERT INTO watch_folders (id, path, added_at, enabled, relative_path, direction, policy, structure_json) VALUES (?, ?, ?, 1, '', 'INPUT', 'index_only', ?)"
      ).run(folderId, folderPath, new Date().toISOString(), JSON.stringify(structure));
    } else {
      database.prepare("UPDATE watch_folders SET enabled = 1, structure_json = ? WHERE id = ?").run(JSON.stringify(structure), folderId);
    }
    database.prepare("INSERT INTO local_color_sources (folder_id, project_id, created_at) VALUES (?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET project_id = excluded.project_id").run(folderId, selection.projectId, Date.now());
    refreshWatchers();
    await scanAll();
    pendingFolderAnalyses.delete(selection.analysisToken);
    return { cancelled: false, sources: colorEngine.listSources(selection.projectId) };
  });
  ipcMain.handle("desktop:remove-color-source", (event, projectId, folderId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || typeof folderId !== "string" || folderId.length > 100) throw new Error("Choose a valid project Edit folder.");
    const result = database.prepare("DELETE FROM local_color_sources WHERE folder_id = ? AND project_id = ?").run(folderId, projectId);
    return { removed: result.changes > 0, sources: colorEngine.listSources(projectId) };
  });
  ipcMain.handle("desktop:list-color-items", (event, projectId, offset = 0) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || !Number.isInteger(offset) || offset < 0) throw new Error("Choose a valid project Edit photo page.");
    return colorEngine.listItems({ projectId, limit: 100, offset });
  });
  ipcMain.handle("desktop:get-color-thumbnail", async (event, assetId, sourceVersionId, recipe) => {
    assertTrustedSender(event);
    if (typeof assetId !== "string" || assetId.length > 100 || typeof sourceVersionId !== "string" || sourceVersionId.length > 100) {
      throw new Error("Choose a valid local Color image.");
    }
    const preview = await colorEngine.thumbnail(assetId, sourceVersionId, recipe || null);
    if (preview.format !== "webp" || preview.data.byteLength > 2 * 1024 * 1024) throw new Error("This local thumbnail is too large to display safely.");
    return { dataUrl: `data:image/webp;base64,${preview.data.toString("base64")}` };
  });
  ipcMain.handle("desktop:get-color-preview", async (event, assetId, sourceVersionId, recipe, options = {}) => {
    assertTrustedSender(event);
    if (typeof assetId !== "string" || assetId.length > 100 || typeof sourceVersionId !== "string" || sourceVersionId.length > 100) {
      throw new Error("Choose a valid local Color image.");
    }
    const result = await colorEngine.preview(assetId, sourceVersionId, recipe || {}, {
      persist: options?.persist === true,
      cacheResult: options?.cacheResult !== false,
    });
    if (Buffer.byteLength(result.before) > 8 * 1024 * 1024 || Buffer.byteLength(result.after) > 8 * 1024 * 1024) {
      throw new Error("The Color preview is too large to display safely.");
    }
    return result;
  });
  ipcMain.handle("desktop:close-color-preview", (event, assetId, sourceVersionId) => {
    assertTrustedSender(event);
    if (typeof assetId !== "string" || typeof sourceVersionId !== "string") return { closed: false };
    return { closed: colorEngine.closePreview(assetId, sourceVersionId) };
  });
  ipcMain.handle("desktop:export-color-copies", async (event, projectId, recipe) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100) throw new Error("Choose a project before exporting its Edit photos.");
    const result = await dialog.showOpenDialog(windowRef, {
      title: "Choose where to save corrected copies",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    const destination = await fsp.realpath(result.filePaths[0]);
    for (const source of colorEngine.listSources(projectId)) {
      const row = database.prepare("SELECT path FROM watch_folders WHERE id = ?").get(source.folderId);
      if (row && isPathWithin(row.path, destination)) throw new Error("Choose an export folder outside the Color source folders.");
    }
    const uploadFolders = database.prepare(
      "SELECT path FROM watch_folders WHERE project_id IS NOT NULL OR direction = 'OUTPUT' OR policy = 'desktop_compressed_upload'"
    ).all();
    if (uploadFolders.some((folder) => isPathWithin(folder.path, destination))) {
      throw new Error("Choose an export folder outside watched cloud-upload folders. Corrected copies are never uploaded automatically.");
    }
    return { cancelled: false, ...colorEngine.startExport(projectId, recipe || {}, destination) };
  });
  ipcMain.handle("desktop:compress-color-copies", async (event, projectId, recipe, options) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100) throw new Error("Choose a project before compressing its Edit photos.");
    const result = await dialog.showOpenDialog(windowRef, {
      title: "Choose where to save compressed edited photos",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    const destination = await fsp.realpath(result.filePaths[0]);
    for (const source of colorEngine.listSources(projectId)) {
      const row = database.prepare("SELECT path FROM watch_folders WHERE id = ?").get(source.folderId);
      if (row && (isPathWithin(row.path, destination) || isPathWithin(destination, row.path))) {
        throw new Error("Choose an output folder that does not overlap the Edit source folders.");
      }
    }
    const uploadFolders = database.prepare(
      "SELECT path FROM watch_folders WHERE project_id IS NOT NULL OR direction = 'OUTPUT' OR policy = 'desktop_compressed_upload'"
    ).all();
    if (uploadFolders.some((folder) => isPathWithin(folder.path, destination) || isPathWithin(destination, folder.path))) {
      throw new Error("Choose an output folder outside watched cloud-upload folders. Compressed copies are never uploaded automatically.");
    }
    return { cancelled: false, ...colorEngine.startExport(projectId, recipe || {}, destination, options || {}) };
  });
  ipcMain.handle("desktop:compress-folder", async (event, options) => {
    assertTrustedSender(event);
    const pending = pendingFolderAnalyses.get(options?.analysisToken);
    if (!pending) throw new Error("This folder preview expired. Choose the folder again.");
    const source = pending.folderPath;
    const groups = approvedFolderGroups(pending.analysis, options.groups);
    const outputResult = await dialog.showOpenDialog(windowRef, {
      title: "Choose where to save compressed copies",
      properties: ["openDirectory", "createDirectory"],
    });
    if (outputResult.canceled || !outputResult.filePaths[0]) return { cancelled: true };
    const output = await fsp.realpath(outputResult.filePaths[0]);
    const uploadFolders = database.prepare(
      "SELECT path FROM watch_folders WHERE project_id IS NOT NULL OR direction = 'OUTPUT' OR policy = 'desktop_compressed_upload'"
    ).all();
    if (uploadFolders.some((folder) => isPathWithin(folder.path, output) || isPathWithin(output, folder.path))) {
      throw new Error("Choose an output folder outside watched cloud-upload folders. Compressed copies are never uploaded automatically.");
    }
    const result = await compressionEngine.startFolder(source, output, { ...options, groups, excludedPaths: pending.analysis.excludedPaths });
    pendingFolderAnalyses.delete(options.analysisToken);
    return { cancelled: false, ...result };
  });
  ipcMain.handle("desktop:cancel-folder-compression", (event, runId) => {
    assertTrustedSender(event);
    if (typeof runId !== "string" || runId.length > 100) throw new Error("Choose a valid compression run.");
    return { cancelled: compressionEngine.cancel(runId) };
  });
  ipcMain.handle("desktop:cancel-color-export", (event, exportRunId) => {
    assertTrustedSender(event);
    if (typeof exportRunId !== "string" || exportRunId.length > 100) throw new Error("Choose a valid Color export.");
    return { cancelled: colorEngine.cancelExport(exportRunId) };
  });
  ipcMain.handle("desktop:get-latest-color-export", (event, projectId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || projectId.length > 100) throw new Error("Choose a project to load its Edit export status.");
    return colorEngine.getLatestExportRun(projectId);
  });
  ipcMain.handle("desktop:media-action-albums", async (event, projectId) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud || typeof projectId !== "string" || !/^[a-f0-9-]{36}$/i.test(projectId)) throw new Error("Connect to a valid project first.");
    return desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/media-actions`, undefined, "GET");
  });
  ipcMain.handle("desktop:media-action", async (event, projectId, action, mediaIds, albumId) => {
    assertTrustedSender(event);
    const cloud = getCloudConfig();
    if (!cloud || typeof projectId !== "string" || !/^[a-f0-9-]{36}$/i.test(projectId) ||
        !["move", "delete"].includes(action) || !Array.isArray(mediaIds) || !mediaIds.length || mediaIds.length > 50 ||
        !mediaIds.every(id => typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id)) ||
        (action === "delete" && mediaIds.length !== 1) ||
        (action === "move" && albumId !== null && (typeof albumId !== "string" || !/^[a-f0-9-]{36}$/i.test(albumId)))) {
      throw new Error("Choose valid media and a destination.");
    }
    return desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/media-actions`,
      { action, mediaIds, ...(action === "move" ? { albumId } : {}) }, "POST");
  });
  ipcMain.handle("desktop:set-media-like", async (event, mediaFileId, liked) => {
    assertTrustedSender(event);
    if (typeof mediaFileId !== "string" || typeof liked !== "boolean") throw new Error("Choose valid media and like state.");
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect this desktop to Haven Cloud first.");
    return desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/media/${mediaFileId}/likes`, { liked });
  });
  const uploadCloudFilesToProject = async (event, projectId, albumId, droppedPaths, explicitLinkOptions = null) => {
    assertTrustedSender(event);
    const validId = (id) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
    if (!validId(projectId) || (albumId !== null && !validId(albumId))) throw new Error("Choose a valid project and album.");
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect this desktop to Haven Cloud first.");
    let paths = droppedPaths;
    if (paths === null) {
      const selection = await dialog.showOpenDialog(windowRef, { title: "Choose photos or videos", properties: ["openFile", "multiSelections"], filters: [{ name: "Photos and videos", extensions: [...MEDIA_EXTENSIONS].map((ext) => ext.slice(1)) }] });
      if (selection.canceled) return { cancelled: true, results: [] };
      paths = selection.filePaths;
    }
    if (!Array.isArray(paths) || paths.length > 1000 || paths.some((entry) => typeof entry !== "string" || !entry)) throw new Error("Choose valid local files.");
    const mimeTypes = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic", heif: "image/heif", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", avi: "video/x-msvideo", mkv: "video/x-matroska", webm: "video/webm", mts: "video/mp2t", m2ts: "video/mp2t", mpg: "video/mpeg", mpeg: "video/mpeg" };
    const route = `/api/devices/${cloud.deviceId}/projects/${projectId}/uploads`;
    const results = [];
    let completed = 0;
    const registeredDrives = new Map();
    await runAdaptiveBatch(paths, async (source, index) => {
      const filename = path.basename(source);
      const report = stage => {
        if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send("desktop:upload-progress", { index, completed, total: paths.length, filename, stage });
      };
      report("Processing");
      try {
        const linkOptions = explicitLinkOptions;
        const resolved = await fsp.realpath(source);
        const stat = await fsp.stat(resolved);
        const extension = path.extname(resolved).slice(1).toLowerCase();
        const mimeType = mimeTypes[extension];
        if (linkOptions && !["jpg", "jpeg"].includes(extension)) throw new Error("Choose an edited JPEG to link.");
        if (stat.isFile() && IMAGE_EXTENSIONS.has("." + extension) && stat.size > 0 && stat.size <= 5_000_000_000) {
          const root = getVolumeRoot(resolved);
          if (!registeredDrives.has(root)) registeredDrives.set(root, registerDriveForFolder(resolved, { requireCloud: true }));
          const drive = await registeredDrives.get(root);
          if (!drive) throw new Error("Register the source drive before uploading.");
          const sourceFingerprint = await sha256File(resolved);
          const plan = linkOptions ? null : validateDeliveryPlan("user_uploaded", eventWorkflowPlan("user_uploaded"));
          if (plan && !universalReviewApproved("user_uploaded", [projectId, sourceFingerprint.sha256], plan, filename)) {
            throw new Error("Human review required. Open Workflow reviews in Haven Desktop, approve, then retry the upload.");
          }
          const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), "haven-cloud-photo-"));
          try {
            await runCloudPhotoPipeline({
              ...(plan ? { steps: plan.steps.filter(step => step !== "review") } : {}),
              onStage: report,
              openContext: () => ImageContextFactory.open({ sourcePath: resolved }, { maxLongEdge: 2560, rawPolicy: "rendered_required", colorSpace: "sRGB", version: "preview-v1" }),
              compress: context => compressImage(context, path.join(temporary, "photo.webp")),
              index: async (context, compressed) => {
                if (linkOptions?.reuseIndex) return null;
                const indexed = await indexCompressedImage(context, {
                  modelDirectory: path.join(__dirname, "models"), cacheDirectory: path.join(app.getPath("userData"), "models"),
                  encodedVariantKey: compressed.encodedVariantKey,
                });
                if (indexed.faceEmbeddings.length > 20) throw new Error("Too many faces in the photo index.");
                return indexed;
              },
              verifySource: async () => {
                const after = await sha256File(resolved);
                if (after.sha256 !== sourceFingerprint.sha256 || after.sizeBytes !== sourceFingerprint.sizeBytes) throw new Error("The source changed during processing. Try again.");
                return after;
              },
              upload: async ({ compressed, indexed, source }) => {
                const photoRoute = "/api/devices/" + cloud.deviceId + "/projects/" + projectId + (linkOptions ? "/linked-photos" : "/processed-photos");
                const registration = await desktopApiRequest(cloud, photoRoute, {
                  filename, extension, albumId, sourceDriveId: drive.cloudDriveId,
                  sourceRelativePath: normalizeRelativePath(drive.rootPath, resolved),
                  sourceSha256: source.sha256, sourceSizeBytes: source.sizeBytes,
                  compressedSha256: compressed.sha256, compressedSizeBytes: compressed.sizeBytes,
                  width: compressed.width, height: compressed.height,
                  ...(linkOptions ? { mediaFileId: linkOptions.mediaFileId, reuseIndex: linkOptions.reuseIndex } :
                    { publishedOriginal: { version: 1, kind: ["jpg", "jpeg"].includes(extension) ? "source" : "render" } }),
                });
                const uploadUrl = new URL(registration.uploadUrl);
                if (uploadUrl.protocol !== "https:" || !uploadUrl.hostname.endsWith(".backblazeb2.com") || !uploadUrl.searchParams.has("X-Amz-Signature")) throw new Error("Invalid cloud upload URL.");
                const response = await fetch(uploadUrl, { method: "PUT", headers: { ...registration.headers, "content-length": String(compressed.sizeBytes) },
                  body: fs.createReadStream(compressed.path), duplex: "half", redirect: "error", signal: AbortSignal.timeout(30 * 60 * 1000) });
                if (!response.ok) throw new Error("Storage returned " + response.status + ".");
                recordManualSource(database, { projectId, sha256: source.sha256, sizeBytes: source.sizeBytes, filePath: resolved, drive });
                const vectors = indexed ? { textModelVersion: indexed.textModelVersion, textEmbedding: indexed.textEmbedding,
                  faceModelVersion: indexed.faceModelVersion, faceEmbeddings: indexed.faceEmbeddings } : {};
                await desktopApiRequest(cloud, photoRoute, { ...(linkOptions ? { token: registration.token } : { itemId: registration.itemId }), ...vectors }, "PATCH");
                await queueRawAssociation(cloud, projectId, registration.mediaFileId || linkOptions?.mediaFileId, resolved, source.sha256);
              },
            });
            results[index] = { filename, ok: true };
          } finally {
            await fsp.rm(temporary, { recursive: true, force: true }).catch(() => {});
          }
          return;
        }
        if (!stat.isFile() || !mimeType?.startsWith("video/") || stat.size <= 0 || stat.size > 5_000_000_000) throw new Error("Unsupported file or file exceeds 5 GB.");
        const registration = await desktopApiRequest(cloud, route, { filename, extension, mimeType, size: stat.size, mediaType: mimeType.startsWith("video/") ? "VIDEO" : "PHOTO", albumId });
        const uploadUrl = new URL(registration.uploadUrl);
        if (uploadUrl.protocol !== "https:" || !uploadUrl.hostname.endsWith(".backblazeb2.com") || !uploadUrl.searchParams.has("X-Amz-Signature")) throw new Error("Invalid cloud upload URL.");
        const response = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": registration.contentType, "content-length": String(stat.size) }, body: fs.createReadStream(resolved), duplex: "half" });
        if (!response.ok) throw new Error(`Storage returned ${response.status}.`);
        const confirmed = await desktopApiRequest(cloud, route, { itemId: registration.itemId }, "PATCH");
        results[index] = { filename, ok: true, processing: confirmed.processing || null };
      } catch (error) { results[index] = { filename, ok: false, error: error.message || "Upload failed." }; }
      finally { completed++; report("Finished"); }
    });
    return { cancelled: false, results };
  };
  ipcMain.handle("desktop:upload-files", (event, projectId, albumId, paths) => uploadCloudFilesToProject(event, projectId, albumId, paths));
  ipcMain.handle("desktop:link-edited-photo", async (event, projectId, mediaFileId) => {
    assertTrustedSender(event);
    if (typeof mediaFileId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(mediaFileId)) throw new Error("Choose an existing gallery photo.");
    const picked = await dialog.showOpenDialog(windowRef, { title: "Choose the edited JPEG for this gallery photo",
      properties: ["openFile"], filters: [{ name: "JPEG photos", extensions: ["jpg", "jpeg"] }] });
    if (picked.canceled || !picked.filePaths[0]) return { cancelled: true };
    const choice = await dialog.showMessageBox(windowRef, { type: "question", title: "Link edited photo",
      message: "Attach this JPEG to the selected gallery photo?",
      detail: path.basename(picked.filePaths[0]) + "\nReindex if the crop or image content changed. Reuse the index only for tonal or color edits.",
      buttons: ["Link and reindex", "Link and reuse index", "Cancel"], defaultId: 0, cancelId: 2 });
    if (choice.response === 2) return { cancelled: true };
    return uploadCloudFilesToProject(event, projectId, null, picked.filePaths, { mediaFileId, reuseIndex: choice.response === 1 });
  });
  ipcMain.handle("desktop:download-project", async (event, projectId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId)) throw new Error("Choose a valid project.");
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect this desktop to Haven Cloud first.");
    const route = `/api/devices/${cloud.deviceId}/projects/${projectId}/downloads`;
    const manifest = await desktopApiRequest(cloud, `${route}?manifest=1`, undefined, "GET");
    if (!manifest.count) throw new Error("There are no available original files to download.");
    const selection = await dialog.showSaveDialog(windowRef, { title: "Save project ZIP", defaultPath: manifest.archiveName, filters: [{ name: "ZIP archive", extensions: ["zip"] }] });
    if (selection.canceled || !selection.filePath) return { cancelled: true };
    const response = await fetch(`${cloud.baseUrl}${route}`, { headers: { authorization: `Bearer ${cloud.credential}` } });
    if (!response.ok || !response.body) throw new Error("Could not download the project archive.");
    const temporary = `${selection.filePath}.${crypto.randomUUID()}.tmp`;
    try {
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary, { flags: "wx" }));
      await fsp.rename(temporary, selection.filePath);
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {});
      throw error;
    }
    return { cancelled: false };
  });
  ipcMain.handle("desktop:create-project-share", async (event, projectId, options) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId) || !options || typeof options !== "object") throw new Error("Choose a valid project and share method.");
    const cloud = getCloudConfig();
    if (!cloud) throw new Error("Connect this desktop to Haven Cloud first.");
    try {
      return await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects/${projectId}/shares`, options);
    } catch (error) {
      if (error.httpStatus === 404 && error.responseType?.includes("text/html")) {
        throw new Error("Cloud sharing is unavailable on this server version. Deploy the updated Haven Cloud web app, then try again.");
      }
      throw error;
    }
  });
  ipcMain.handle("desktop:create-album", async (event, projectId, albumId, name) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || (albumId !== null && typeof albumId !== "string") || typeof name !== "string") throw new Error("Enter a valid album name.");
    return createCloudAlbum(projectId, albumId, name.trim());
  });
  ipcMain.handle("desktop:set-album-cover", async (event, projectId, albumId, mediaFileId) => {
    assertTrustedSender(event);
    if (typeof projectId !== "string" || typeof albumId !== "string" || (mediaFileId !== null && typeof mediaFileId !== "string")) throw new Error("Choose a valid album cover photo.");
    return setCloudAlbumCover(projectId, albumId, mediaFileId);
  });
  ipcMain.handle("desktop:inspect-watch-folder", async (event, purpose = "upload") => {
    assertTrustedSender(event);
    const titles = { upload: "Choose a folder to organize", cull: "Choose a folder for Cull", edit: "Choose a folder for Edit", compress: "Choose images to compress" };
    const result = await dialog.showOpenDialog(windowRef, {
      title: titles[purpose] || titles.upload,
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    const folderPath = await fsp.realpath(result.filePaths[0]);
    if (!(await fsp.stat(folderPath)).isDirectory()) throw new Error("Choose a folder to organize.");
    const analysis = await analyzeFolder(folderPath, purpose === "compress" ? IMAGE_EXTENSIONS : MEDIA_EXTENSIONS);
    const existingStructure = safeJson(database.prepare("SELECT structure_json AS structureJson FROM watch_folders WHERE path = ?").get(folderPath)?.structureJson, {});
    const savedGroups = Array.isArray(existingStructure.groups) ? existingStructure.groups : [];
    if (savedGroups.length) {
      analysis.groups = analysis.groups.map((group) => {
        const prior = savedGroups.find((saved) => (saved.sourcePrefixes || []).some((prefix) => group.sourcePrefixes.includes(prefix)));
        return prior?.label ? { ...group, albumPath: prior.label } : group;
      });
    }
    const token = crypto.randomUUID();
    pendingFolderAnalyses.set(token, { folderPath, analysis, createdAt: Date.now() });
    for (const [pendingToken, pending] of pendingFolderAnalyses) {
      if (Date.now() - pending.createdAt > 30 * 60 * 1000) pendingFolderAnalyses.delete(pendingToken);
    }
    return { cancelled: false, token, folderName: path.basename(folderPath), ...analysis };
  });
  ipcMain.handle("desktop:add-watch-folder", async (event, mapping = {}) => {
    assertTrustedSender(event);
    const pending = pendingFolderAnalyses.get(mapping.analysisToken);
    if (!pending) throw new Error("This folder preview expired. Choose the folder again.");
    const folderPath = pending.folderPath;
    const analysis = pending.analysis;
    const existing = database.prepare("SELECT id, enabled, structure_json AS structureJson, drive_id AS driveId, relative_path AS relativePath, local_folder_key AS localFolderKey, cloud_watch_id AS cloudWatchId FROM watch_folders WHERE path = ? AND project_id IS ?").get(folderPath, mapping.projectId || null);
    if (mapping?.projectId && mapping.policy === "desktop_compressed_upload" && !mapping.workflow && existing &&
        database.prepare("SELECT 1 AS present FROM local_cull_sources WHERE folder_id = ?").get(existing.id)) {
      throw new Error("This folder is a local-only Cull source. Unlink it from Cull before mapping it to uploads.");
    }

    if (mapping?.projectId) {
      const cloud = getCloudConfig();
      if (!cloud) throw new Error("Connect this desktop to the project's Haven Cloud workspace before mapping a folder.");
      const result = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/projects`, undefined, "GET");
      if (!Array.isArray(result.projects) || !result.projects.some((project) => project.id === mapping.projectId)) {
        throw new Error("This project is no longer available in the connected workspace. Refresh projects and select it again.");
      }
      const capabilities = await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/watch-folders`, undefined, "GET");
      if (!Number.isInteger(capabilities.watchFolderMappingVersion) || capabilities.watchFolderMappingVersion < 2) {
        throw new Error("This Haven Cloud server needs the updated watch-folder API and database migrations before it can accept folders without drive registration.");
      }
      if (existing && !existing.cloudWatchId && existing.driveId && existing.relativePath) {
        const legacy = (capabilities.watchFolders || []).find((watch) => watch.projectId === mapping.projectId &&
          watch.drive?.identityMarkerId === existing.driveId && watch.relativePath === existing.relativePath);
        if (legacy) existing.cloudWatchId = legacy.id;
      }
    }
    // Folder identity belongs to this desktop and is independent of drive enrollment.
    const sharedKey = database.prepare("SELECT local_folder_key AS key FROM watch_folders WHERE path = ? AND local_folder_key IS NOT NULL LIMIT 1").get(folderPath)?.key;
    const localFolderKey = existing?.localFolderKey || sharedKey || crypto.randomUUID();

    const routes = [];
    const savedWorkflow = mapping.workflow ? database.prepare("SELECT workflow_json AS workflowJson FROM local_workflow_runs WHERE project_id = ?").get(mapping.projectId) : null;
    const workflowHasOrganization = !savedWorkflow || JSON.parse(savedWorkflow.workflowJson).stages.some((stage) => stage.enabled && stage.type === "organize");
    const approvedGroups = mapping.workflow && !workflowHasOrganization ? [] : approvedFolderGroups(analysis, mapping.groups);
    const excludedPaths = [...analysis.excludedPaths];
    if (mapping?.projectId) {
      const albumIds = new Map();
      for (const selected of approvedGroups) {
        if (!selected.enabled) {
          excludedPaths.push(...selected.sourcePrefixes);
          continue;
        }
        const segments = selected.label.split("/").filter(Boolean);
        let parentAlbumId = mapping.albumId || null;
        const resolved = [];
        for (const segment of segments) {
          const key = `${parentAlbumId || "root"}/${segment.toLocaleLowerCase()}`;
          let albumId = albumIds.get(key);
          if (!albumId) {
            albumId = await ensureCloudAlbum(mapping.projectId, parentAlbumId, segment);
            albumIds.set(key, albumId);
          }
          parentAlbumId = albumId;
          resolved.push(albumId);
        }
        for (const sourcePrefix of selected.sourcePrefixes) routes.push({ relativePrefix: sourcePrefix, albumId: parentAlbumId });
      }
    }
    const structure = {
      version: 1,
      excludedPaths,
      groups: approvedGroups,
      routes,
    };
    const folderId = existing?.id ?? crypto.randomUUID();
    database.prepare(
      "INSERT INTO watch_folders (id, path, added_at, enabled, drive_id, relative_path, structure_json, project_id, local_folder_key) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)" +
      " ON CONFLICT(id) DO UPDATE SET enabled = 1, structure_json = excluded.structure_json, local_folder_key = excluded.local_folder_key"
    ).run(folderId, folderPath, new Date().toISOString(), existing?.driveId ?? null, existing?.relativePath || "", JSON.stringify(structure), mapping.projectId || null, localFolderKey);
    if (existing?.cloudWatchId) database.prepare("UPDATE watch_folders SET cloud_watch_id = ? WHERE id = ?").run(existing.cloudWatchId, folderId);
    try {
      if (mapping?.projectId) await setFolderCloudMapping(folderId, mapping);
    } catch (error) {
      if (existing) {
        database.prepare("UPDATE watch_folders SET enabled = ?, structure_json = ?, local_folder_key = ? WHERE id = ?")
          .run(existing.enabled, existing.structureJson, existing.localFolderKey, folderId);
      } else {
        database.prepare("UPDATE watch_folders SET enabled = 0 WHERE id = ?").run(folderId);
      }
      refreshWatchers();
      throw error;
    }
    refreshWatchers();
    pendingFolderAnalyses.delete(mapping.analysisToken);
    let startedInitialWorkflow = false;
    if (mapping?.workflow && mapping.projectId) {
      const started = database.prepare("UPDATE local_workflow_runs SET folder_id = ?, cull_run_id = NULL, state = 'ready', stage_index = 0, error_message = NULL, updated_at = ? WHERE project_id = ? AND state = 'awaiting_folder' AND batch_initialized = 0").run(folderId, Date.now(), mapping.projectId);
      startedInitialWorkflow = Boolean(started.changes);
      database.prepare("INSERT INTO local_cull_sources (folder_id, project_id, album_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET project_id = excluded.project_id, album_id = excluded.album_id").run(folderId, mapping.projectId, mapping.albumId || null, Date.now());
      database.prepare("INSERT INTO local_color_sources (folder_id, project_id, created_at) VALUES (?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET project_id = excluded.project_id").run(folderId, mapping.projectId, Date.now());
    }
    publishSnapshot();
    await scanAll();
    if (mapping?.workflow && mapping.projectId) {
      database.prepare("INSERT INTO local_cull_sources (folder_id, project_id, album_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET project_id = excluded.project_id, album_id = excluded.album_id").run(folderId, mapping.projectId, mapping.albumId || null, Date.now());
      database.prepare("INSERT INTO local_color_sources (folder_id, project_id, created_at) VALUES (?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET project_id = excluded.project_id").run(folderId, mapping.projectId, Date.now());
      if (startedInitialWorkflow) advanceWorkflowIfReady(mapping.projectId);
      publishSnapshot();
    }
    return getSnapshot();
  });
  ipcMain.handle("desktop:remove-watch-folder", async (event, id) => {
    assertTrustedSender(event);
    if (typeof id !== "string") throw new Error("Invalid folder identifier.");
    const folder = database.prepare("SELECT drive_id AS driveId, relative_path AS relativePath, project_id AS projectId, local_folder_key AS localFolderKey FROM watch_folders WHERE id = ?").get(id);
    if (folder?.projectId && (folder.localFolderKey || (folder.driveId && folder.relativePath))) {
      const cloud = getCloudConfig();
      const identity = folder.localFolderKey ? { localFolderKey: folder.localFolderKey } : { identityMarkerId: folder.driveId, relativePath: folder.relativePath };
      if (cloud) await desktopApiRequest(cloud, `/api/devices/${cloud.deviceId}/watch-folders`, { ...identity, projectId: folder.projectId }, "DELETE");
    }
    database.prepare("UPDATE watch_folders SET enabled = 0, cloud_watch_id = NULL WHERE id = ?").run(id);
    database.prepare("UPDATE local_media SET status = 'offline' WHERE folder_id = ? AND status != 'missing'").run(id);
    database.prepare("UPDATE local_asset_locations SET state = 'offline' WHERE location_id IN (SELECT location_id FROM local_media WHERE folder_id = ? AND status = 'offline')").run(id);
    refreshWatchers();
    publishSnapshot();
    return getSnapshot();
  });
  ipcMain.handle("desktop:set-paused", async (event, value) => {
    assertTrustedSender(event);
    if (typeof value !== "boolean") throw new Error("Invalid pause setting.");
    paused = value;
    writeSetting("watchPaused", paused);
    if (paused) {
      clearTimeout(scanTimer);
      closeWatchers();
    } else {
      refreshWatchers();
      await scanAll();
    }
    publishSnapshot();
    updateTrayMenu();
    return getSnapshot();
  });
  ipcMain.handle("desktop:set-start-on-login", (event, value) => {
    assertTrustedSender(event);
    if (typeof value !== "boolean") throw new Error("Invalid startup setting.");
    app.setLoginItemSettings({ openAtLogin: value, args: value ? ["--hidden"] : [] });
    writeSetting("startOnLogin", value);
    publishSnapshot();
    return getSnapshot();
  });
}

if (hasSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!windowRef) createWindow();
    else { windowRef.show(); windowRef.focus(); }
  });
  app.whenReady().then(async () => {
    if (process.platform === "win32") app.setAppUserModelId("studio.haven.desktop");
    if (process.platform === "darwin") app.dock?.setIcon(path.join(__dirname, "assets", "haven.png"));
    else Menu.setApplicationMenu(null);
    initializeDatabase();
    await selectedOriginals.recover();
    initializeDictionary();
    registerIpc();
    createWindow();
    const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "haven.png")).resize({ width: 32, height: 32 });
    tray = new Tray(icon);
    tray.setToolTip("Studio Haven folder watcher");
    tray.on("double-click", () => {
      if (!windowRef) createWindow();
      else { windowRef.show(); windowRef.focus(); }
    });
    updateTrayMenu();
    refreshWatchers();
    void sendCloudHeartbeat();
    void pollDevicePairing();
    await scanAll();
    for (const run of database.prepare("SELECT project_id AS projectId FROM local_workflow_runs WHERE state = 'waiting_delay'").all()) scheduleWorkflowDelay(run.projectId);
    scheduleCloudUpload();
    reconcileTimer = setInterval(() => void scanAll(), RECONCILE_INTERVAL_MS);
    heartbeatTimer = setInterval(() => void sendCloudHeartbeat(), 30_000);
    pairingTimer = setInterval(() => void pollDevicePairing(), 5_000);
    if (process.platform === "darwin") app.on("activate", () => {
      if (!windowRef) createWindow();
      else windowRef.show();
    });
  });
}

app.on("before-quit", (event) => {
  if (cullEngine && !cullShutdownComplete) {
    event.preventDefault();
    quitting = true;
    void cullEngine.shutdown().finally(() => {
      cullShutdownComplete = true;
      app.quit();
    });
    return;
  }
  quitting = true;
  clearTimeout(scanTimer);
  clearInterval(reconcileTimer);
  clearInterval(heartbeatTimer);
  clearInterval(pairingTimer);
  clearInterval(dictionaryTimer);
  clearTimeout(dictionaryWatchTimer);
  for (const { watcher } of dictionaryWatchers.values()) watcher.close();
  dictionaryWatchers.clear();
  if (dictionaryWorker) void dictionaryWorker.terminate();
  if (dictionaryDb) dictionaryDb.close();
  closeWatchers();
  if (database) database.close();
});

app.on("window-all-closed", () => {
  // Closing the window hides the app; quitting from the tray stops the watcher.
});
