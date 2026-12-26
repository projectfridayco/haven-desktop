const path = require("node:path");
const fsp = require("node:fs/promises");

const TRANSPARENT_DIRECTORY_NAMES = new Set([
  "dcim", "misc", "thumbnails", "thumbnail", "lost+found", "$recycle.bin",
  "system volume information", ".haven",
]);
const EXCLUDED_DIRECTORY_NAMES = new Set(["private"]);

function normalizeParts(relativePath) {
  return relativePath.split(/[\\/]+/).filter(Boolean);
}

function isExcludedRelativePath(relativePath, excludedPaths = []) {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
  if (normalized.split("/").includes("private")) return true;
  return excludedPaths.some((prefix) => {
    const candidate = String(prefix || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
    if (!candidate) return normalized.length > 0 && !normalized.includes("/");
    return normalized === candidate || normalized.startsWith(`${candidate}/`);
  });
}

function albumPathFor(relativeDirectory) {
  const parts = normalizeParts(relativeDirectory);
  const semantic = [];
  let insideCameraStorage = false;
  for (const part of parts) {
    const lower = part.toLocaleLowerCase();
    if (lower === "dcim") { insideCameraStorage = true; continue; }
    if (TRANSPARENT_DIRECTORY_NAMES.has(lower)) continue;
    if (insideCameraStorage && /^\d{3,}$/.test(part)) continue;
    semantic.push(part);
  }
  return semantic.join("/");
}

async function analyzeFolder(rootPath, mediaExtensions) {
  const groups = new Map();
  const excludedPaths = [];
  let mediaCount = 0;

  async function walk(directory, relativeDirectory = "") {
    let entries;
    try { entries = await fsp.readdir(directory, { withFileTypes: true }); }
    catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const childRelative = relativeDirectory ? path.join(relativeDirectory, entry.name) : entry.name;
      if (EXCLUDED_DIRECTORY_NAMES.has(entry.name.toLocaleLowerCase())) {
        excludedPaths.push(childRelative.replace(/\\/g, "/"));
        continue;
      }
      if (entry.name.startsWith(".") || entry.name.toLocaleLowerCase() === "$recycle.bin") continue;
      await walk(path.join(directory, entry.name), childRelative);
    }
    for (const entry of entries) {
      if (!entry.isFile() || !mediaExtensions.has(path.extname(entry.name).toLocaleLowerCase())) continue;
      mediaCount += 1;
      const albumPath = albumPathFor(relativeDirectory) || "Unsorted";
      const key = albumPath.toLocaleLowerCase();
      let group = groups.get(key);
      if (!group) {
        group = { id: `group-${groups.size + 1}`, albumPath, mediaCount: 0, sourcePrefixes: [] };
        groups.set(key, group);
      }
      group.mediaCount += 1;
      const prefix = relativeDirectory.replace(/\\/g, "/");
      if (!group.sourcePrefixes.includes(prefix)) group.sourcePrefixes.push(prefix);
    }
  }

  await walk(rootPath);
  return {
    mediaCount,
    excludedPaths,
    groups: [...groups.values()].sort((a, b) => a.albumPath.localeCompare(b.albumPath, undefined, { sensitivity: "base" })),
  };
}

function albumIdForRelativePath(relativePath, routes, fallbackAlbumId = null) {
  const route = albumRouteForRelativePath(relativePath, routes);
  return route ? route.albumId : fallbackAlbumId || null;
}

function albumRouteForRelativePath(relativePath, routes) {
  const normalized = String(relativePath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
  let best = null;
  for (const route of routes || []) {
    const prefix = String(route.relativePrefix || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
    if (prefix && normalized !== prefix && !normalized.startsWith(`${prefix}/`)) continue;
    if (!best || prefix.length > best.prefix.length) best = { prefix, albumId: route.albumId };
  }
  return best;
}

// Preserve an existing album mapping while extending it for new descendants.
function albumRoutePlan(relativeDirectory, routes, baseAlbumId = null) {
  const directory = normalizeParts(String(relativeDirectory || "")).join("/");
  const route = albumRouteForRelativePath(directory, routes);
  const fullParts = albumPathFor(directory).split("/").filter(Boolean);
  const prefixParts = route ? albumPathFor(route.prefix).split("/").filter(Boolean) : [];
  return {
    parentAlbumId: route ? route.albumId : baseAlbumId,
    segments: fullParts.slice(prefixParts.length),
  };
}

module.exports = { albumIdForRelativePath, albumPathFor, albumRouteForRelativePath, albumRoutePlan, analyzeFolder, isExcludedRelativePath };
