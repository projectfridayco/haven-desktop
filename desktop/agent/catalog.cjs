const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

async function sha256File(filePath) {
  const before = await fsp.stat(filePath);
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  const after = await fsp.stat(filePath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    const error = new Error("File changed while it was being hashed.");
    error.code = "SOURCE_CHANGED";
    throw error;
  }
  return { sha256: hash.digest("hex"), sizeBytes: after.size, modifiedAt: Math.trunc(after.mtimeMs) };
}

function normalizeRelativePath(root, candidate, platform = process.platform) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const relative = pathApi.relative(root, candidate);
  if (!relative || relative === ".") return "";
  if (pathApi.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${pathApi.sep}`)) {
    throw new Error("Path is outside the approved root.");
  }
  return relative.split(pathApi.sep).join("/").normalize("NFC");
}

function getVolumeRoot(filePath, platform = process.platform) {
  if (platform === "win32") return path.win32.parse(path.win32.resolve(filePath)).root;
  if (platform === "darwin") {
    const xml = execFileSync("diskutil", ["info", "-plist", filePath], { encoding: "utf8", timeout: 5000 });
    const mountPoint = execFileSync("plutil", ["-extract", "MountPoint", "raw", "-o", "-", "-"], {
      input: xml, encoding: "utf8", timeout: 5000,
    }).trim();
    if (!mountPoint || mountPoint === "/") throw new Error("Could not identify a mounted volume for this folder.");
    return mountPoint;
  }
  throw new Error("Drive enrollment is supported on Windows and macOS.");
}

function validateDriveMarker(value) {
  return Boolean(value && Object.keys(value).every((key) => ["schemaVersion", "driveId", "workspaceId", "displayName"].includes(key)) &&
    value.schemaVersion === 1 &&
    typeof value.driveId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.driveId) &&
    typeof value.workspaceId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.workspaceId) &&
    typeof value.displayName === "string" && value.displayName.length <= 120);
}

module.exports = { getVolumeRoot, normalizeRelativePath, sha256File, validateDriveMarker };
