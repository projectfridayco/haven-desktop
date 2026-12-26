const { captureTimestamp } = require("./capture-metadata.cjs");

const ASSOCIATION_VERSION = 2;

function textValue(value) {
  if (value == null) return "";
  if (typeof value === "object") return String(value.rawValue || "");
  return String(value);
}

function cameraAssociation(tags = {}) {
  const unique = textValue(tags.ImageUniqueID || tags.ImageUniqueId).trim().toLowerCase();
  const uniqueId = /^[a-f0-9]{32}$/.test(unique) && !/^0+$/.test(unique) ? unique : null;
  const serials = [...new Set([tags.BodySerialNumber, tags.SerialNumber, tags.InternalSerialNumber]
    .map(value => textValue(value).trim().toLowerCase())
    .filter(value => value && !/^(?:0+|unknown|none|n\/a)$/.test(value)))];
  const composite = textValue(tags.SubSecDateTimeOriginal);
  const match = /^(\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2}:?\d{2}|Z)?/.exec(composite);
  const date = match?.[1] || textValue(tags.DateTimeOriginal);
  const subsecond = match?.[2] || textValue(tags.SubSecTimeOriginal);
  const offset = match?.[3] === "Z" ? "+00:00" : match?.[3] || textValue(tags.OffsetTimeOriginal);
  const capture = captureTimestamp(date, subsecond, offset);
  const time = capture?.precision === "subsecond" ? capture.timestampMs + (capture.offsetMinutes || 0) * 60000 : null;
  const captureKeys = time === null ? [] : serials.map(serial => `${serial}:${time}`);
  return { version: ASSOCIATION_VERSION, uniqueId, captureKey: captureKeys[0] || null, captureKeys,
    offsetMinutes: capture?.offsetMinutes ?? null };
}

async function readCameraAssociation(file) {
  const { exiftool } = require("exiftool-vendored");
  // Read the full metadata, including maker notes and embedded EXIF in RAWs.
  const tags = await exiftool.read(file);
  if (tags.errors?.length) throw new Error(tags.errors.join("; "));
  return cameraAssociation(tags);
}

module.exports = { ASSOCIATION_VERSION, cameraAssociation, readCameraAssociation };
