const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("havenDesktop", Object.freeze({
  menuAction: action => ipcRenderer.invoke("desktop:menu-action", action),
  getSnapshot: () => ipcRenderer.invoke("desktop:get-snapshot"),
  startDevicePairing: (config) => ipcRenderer.invoke("desktop:start-device-pairing", config),
  revokeDeviceEnrollment: () => ipcRenderer.invoke("desktop:revoke-device-enrollment"),
  setFolderCloudMapping: (folderId, mapping) => ipcRenderer.invoke("desktop:set-folder-cloud-mapping", folderId, mapping),
  listProjects: () => ipcRenderer.invoke("desktop:list-projects"),
  projectSettings: (projectId, limit) => ipcRenderer.invoke("desktop:project-settings", projectId, limit),
  updateProjectSettings: (projectId, fields) => ipcRenderer.invoke("desktop:update-project-settings", projectId, fields),
  manageProjectAlbum: (projectId, action, fields) => ipcRenderer.invoke("desktop:manage-project-album", projectId, action, fields),
  deleteCloudProject: (projectId, confirmation) => ipcRenderer.invoke("desktop:delete-cloud-project", projectId, confirmation),
  registerStorageDrive: () => ipcRenderer.invoke("desktop:register-storage-drive"),
  createProject: (project) => ipcRenderer.invoke("desktop:create-project", project),
  saveWorkflow: (projectId, workflow) => ipcRenderer.invoke("desktop:save-workflow", projectId, workflow),
  listUniversalWorkflows: () => ipcRenderer.invoke("desktop:list-universal-workflows"),
  listUniversalReviews: () => ipcRenderer.invoke("desktop:list-universal-reviews"),
  listSelectionNotifications: () => ipcRenderer.invoke("desktop:list-selection-notifications"),
  readSelectionNotifications: () => ipcRenderer.invoke("desktop:read-selection-notifications"),
  decideUniversalReview: (id, decision) => ipcRenderer.invoke("desktop:decide-universal-review", id, decision),
  requestInbox: () => ipcRenderer.invoke("desktop:request-inbox"),
  decideRequest: (id, decision) => ipcRenderer.invoke("desktop:decide-request", id, decision),
  onNotificationsChanged: (callback) => {
    const changed = () => callback(false);
    const open = () => callback(true);
    ipcRenderer.on("desktop:notifications-changed", changed);
    ipcRenderer.on("desktop:open-notifications", open);
    return () => {
      ipcRenderer.removeListener("desktop:notifications-changed", changed);
      ipcRenderer.removeListener("desktop:open-notifications", open);
    };
  },
  saveUniversalWorkflow: (workflow) => ipcRenderer.invoke("desktop:save-universal-workflow", workflow),
  deleteUniversalWorkflow: (id, revision) => ipcRenderer.invoke("desktop:delete-universal-workflow", id, revision),
  eventArchiveContext: (type, identity) => ipcRenderer.invoke("desktop:event-archive-context", type, identity),
  previewEventSource: (type, identity, hash) => ipcRenderer.invoke("desktop:preview-event-source", type, identity, hash),
  organizeSelection: identity => ipcRenderer.invoke("desktop:organize-selection", identity),
  rawLinkReview: identity => ipcRenderer.invoke("desktop:raw-link-review", identity),
  chooseRawLink: (identity, mediaId) => ipcRenderer.invoke("desktop:choose-raw-link", identity, mediaId),
  openSortedSelection: identity => ipcRenderer.invoke("desktop:open-sorted-selection", identity),
  setProjectCompleted: (projectId, completed) => ipcRenderer.invoke("desktop:set-project-completed", projectId, completed),
  retrySelection: identity => ipcRenderer.invoke("desktop:retry-selection", identity),
  previewUncompressedMedia: (identity) => ipcRenderer.invoke("desktop:preview-uncompressed-media", identity),
  revealEventArchiveSource: (type, identity, hash, index) => ipcRenderer.invoke("desktop:reveal-event-archive-source", type, identity, hash, index),
  openEventArchiveFolder: (type, identity, hash, index) => ipcRenderer.invoke("desktop:open-event-archive-folder", type, identity, hash, index),
  dictionarySearch: (filters) => ipcRenderer.invoke("dictionary:search", filters),
  dictionaryFolders: () => ipcRenderer.invoke("dictionary:folders"),
  dictionaryShareFolder: (id) => ipcRenderer.invoke("dictionary:share-folder", id),
  dictionaryAddFolder: () => ipcRenderer.invoke("dictionary:add-folder"),
  dictionaryScan: () => ipcRenderer.invoke("dictionary:scan"),
  dictionaryToggleFolder: (id, enabled) => ipcRenderer.invoke("dictionary:toggle-folder", id, enabled),
  dictionaryHistory: (hash) => ipcRenderer.invoke("dictionary:history", hash),
  dictionaryPreview: (hash) => ipcRenderer.invoke("dictionary:preview", hash),
  dictionaryProjects: () => ipcRenderer.invoke("dictionary:projects"),
  dictionaryLink: (hash, projectId) => ipcRenderer.invoke("dictionary:link", hash, projectId),
  dictionaryUnlink: (hash, workspaceId, projectId) => ipcRenderer.invoke("dictionary:unlink", hash, workspaceId, projectId),
  approveWorkflowStage: (projectId, stage) => ipcRenderer.invoke("desktop:approve-workflow-stage", projectId, stage),
  getProjectDetail: (projectId, albumId, collection, skip) => ipcRenderer.invoke("desktop:get-project-detail", projectId, albumId, collection, skip),
  cloudImageSearch: (projectId, albumId, query) => ipcRenderer.invoke("desktop:cloud-image-search", projectId, albumId, query),
  startCull: (projectId, albumId, config) => ipcRenderer.invoke("desktop:start-cull", projectId, albumId, config),
  addCullSource: (projectId, albumId, selection) => ipcRenderer.invoke("desktop:add-cull-source", projectId, albumId, selection),
  removeCullSource: (projectId, albumId, folderId) => ipcRenderer.invoke("desktop:remove-cull-source", projectId, albumId, folderId),
  listCullSources: (projectId, albumId) => ipcRenderer.invoke("desktop:list-cull-sources", projectId, albumId),
  getCullRun: (runId, offset, directory) => ipcRenderer.invoke("desktop:get-cull-run", runId, offset, directory),
  getCullPreview: (runId, assetId, thumbnail) => ipcRenderer.invoke("desktop:get-cull-preview", runId, assetId, thumbnail),
  getLatestCullRun: (projectId, albumId) => ipcRenderer.invoke("desktop:get-latest-cull-run", projectId, albumId),
  setCullDecision: (runId, assetId, decision, offset, directory) => ipcRenderer.invoke("desktop:set-cull-decision", runId, assetId, decision, offset, directory),
  setCullGroupOverride: (runId, groupId, ignored, offset, directory) => ipcRenderer.invoke("desktop:set-cull-group-override", runId, groupId, ignored, offset, directory),
  cancelCull: (runId) => ipcRenderer.invoke("desktop:cancel-cull", runId),
  listColorSources: (projectId) => ipcRenderer.invoke("desktop:list-color-sources", projectId),
  listColorPresets: () => ipcRenderer.invoke("desktop:list-color-presets"),
  saveColorPreset: (name, recipe) => ipcRenderer.invoke("desktop:save-color-preset", name, recipe),
  addColorSource: (selection) => ipcRenderer.invoke("desktop:add-color-source", selection),
  removeColorSource: (projectId, folderId) => ipcRenderer.invoke("desktop:remove-color-source", projectId, folderId),
  listColorItems: (projectId, offset) => ipcRenderer.invoke("desktop:list-color-items", projectId, offset),
  getColorThumbnail: (assetId, sourceVersionId, recipe) => ipcRenderer.invoke("desktop:get-color-thumbnail", assetId, sourceVersionId, recipe),
  getColorPreview: (assetId, sourceVersionId, recipe, options) => ipcRenderer.invoke("desktop:get-color-preview", assetId, sourceVersionId, recipe, options),
  closeColorPreview: (assetId, sourceVersionId) => ipcRenderer.invoke("desktop:close-color-preview", assetId, sourceVersionId),
  exportColorCopies: (projectId, recipe) => ipcRenderer.invoke("desktop:export-color-copies", projectId, recipe),
  compressColorCopies: (projectId, recipe, options) => ipcRenderer.invoke("desktop:compress-color-copies", projectId, recipe, options),
  compressFolder: (options) => ipcRenderer.invoke("desktop:compress-folder", options),
  cancelFolderCompression: (runId) => ipcRenderer.invoke("desktop:cancel-folder-compression", runId),
  startColorLightingGroups: (projectId) => ipcRenderer.invoke("desktop:start-color-lighting-groups", projectId),
  cancelColorLightingGroups: (runId) => ipcRenderer.invoke("desktop:cancel-color-lighting-groups", runId),
  getColorLightingGroups: (projectId) => ipcRenderer.invoke("desktop:get-color-lighting-groups", projectId),
  applyColorLightingGroup: (projectId, groupId, recipe) => ipcRenderer.invoke("desktop:apply-color-lighting-group", projectId, groupId, recipe),
  cancelColorExport: (runId) => ipcRenderer.invoke("desktop:cancel-color-export", runId),
  getLatestColorExport: (projectId) => ipcRenderer.invoke("desktop:get-latest-color-export", projectId),
  setMediaLike: (mediaFileId, liked) => ipcRenderer.invoke("desktop:set-media-like", mediaFileId, liked),
  mediaActionAlbums: projectId => ipcRenderer.invoke("desktop:media-action-albums", projectId),
  mediaAction: (projectId, action, mediaIds, albumId) => ipcRenderer.invoke("desktop:media-action", projectId, action, mediaIds, albumId),
  createAlbum: (projectId, albumId, name) => ipcRenderer.invoke("desktop:create-album", projectId, albumId, name),
  createProjectShare: (projectId, options) => ipcRenderer.invoke("desktop:create-project-share", projectId, options),
  downloadProject: (projectId) => ipcRenderer.invoke("desktop:download-project", projectId),
  linkEditedPhoto: (projectId, mediaFileId) => ipcRenderer.invoke("desktop:link-edited-photo", projectId, mediaFileId),
  uploadFiles: (projectId, albumId) => ipcRenderer.invoke("desktop:upload-files", projectId, albumId, null),
  dropFiles: (projectId, albumId, files) => ipcRenderer.invoke("desktop:upload-files", projectId, albumId, Array.from(files, (file) => webUtils.getPathForFile(file))),
  onUploadProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("desktop:upload-progress", listener);
    return () => ipcRenderer.removeListener("desktop:upload-progress", listener);
  },
  setAlbumCover: (projectId, albumId, mediaFileId) => ipcRenderer.invoke("desktop:set-album-cover", projectId, albumId, mediaFileId),
  inspectWatchFolder: (purpose) => ipcRenderer.invoke("desktop:inspect-watch-folder", purpose),
  addWatchFolder: (mapping) => ipcRenderer.invoke("desktop:add-watch-folder", mapping),
  removeWatchFolder: (folderId) => ipcRenderer.invoke("desktop:remove-watch-folder", folderId),
  setPaused: (paused) => ipcRenderer.invoke("desktop:set-paused", paused),
  setStartOnLogin: (enabled) => ipcRenderer.invoke("desktop:set-start-on-login", enabled),
  onSnapshot: (callback) => {
    if (typeof callback !== "function") throw new TypeError("A snapshot callback is required.");
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on("desktop:snapshot", listener);
    return () => ipcRenderer.removeListener("desktop:snapshot", listener);
  },
  onCullProgress: (callback) => {
    if (typeof callback !== "function") throw new TypeError("A Cull progress callback is required.");
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("desktop:cull-progress", listener);
    return () => ipcRenderer.removeListener("desktop:cull-progress", listener);
  },
  onColorProgress: (callback) => {
    if (typeof callback !== "function") throw new TypeError("A Color progress callback is required.");
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("desktop:color-progress", listener);
    return () => ipcRenderer.removeListener("desktop:color-progress", listener);
  },
}));
