const EXIF_DATE = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

function cleanText(value) {
  return typeof value === "string" ? value.replace(/[\0\s]+$/g, "").trim() : "";
}

function normalizeOffset(value) {
  const text = cleanText(value);
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(text);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

function captureTimestamp(dateText, subsecondText = "", offsetText = "") {
  const match = EXIF_DATE.exec(cleanText(dateText));
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const base = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(base);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day ||
      check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) return null;
  const subsecond = cleanText(subsecondText);
  const fraction = /^\d+$/.test(subsecond) ? Number(`0.${subsecond}`) : 0;
  const offsetMinutes = normalizeOffset(offsetText);
  return {
    timestampMs: base + Math.floor(fraction * 1000) - (offsetMinutes ?? 0) * 60_000,
    precision: /^\d+$/.test(subsecond) ? "subsecond" : "second",
    offsetMinutes,
  };
}

function readExifValues(input) {
  if (!Buffer.isBuffer(input) || input.length < 8) return {};
  let start = 0;
  if (input.subarray(0, 6).toString("ascii") === "Exif\0\0") start = 6;
  const tiff = input.subarray(start);
  if (tiff.length < 8) return {};
  const endian = tiff.subarray(0, 2).toString("ascii");
  if (endian !== "II" && endian !== "MM") return {};
  const little = endian === "II";
  const u16 = (offset) => offset >= 0 && offset + 2 <= tiff.length ? (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset)) : null;
  const u32 = (offset) => offset >= 0 && offset + 4 <= tiff.length ? (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset)) : null;
  if (u16(2) !== 42) return {};
  const sizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  const values = new Map();
  const readIfd = (offset, depth = 0) => {
    if (depth > 2 || offset === null || offset < 8 || offset + 2 > tiff.length) return;
    const count = u16(offset);
    if (count === null || count > 2048 || offset + 2 + count * 12 > tiff.length) return;
    for (let index = 0; index < count; index++) {
      const entry = offset + 2 + index * 12;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const itemCount = u32(entry + 4);
      const unit = sizes[type];
      if (tag === null || !unit || !itemCount || itemCount > 65536) continue;
      const byteLength = unit * itemCount;
      const dataOffset = byteLength <= 4 ? entry + 8 : u32(entry + 8);
      if (dataOffset === null || dataOffset < 0 || dataOffset + byteLength > tiff.length) continue;
      if (type === 2) values.set(tag, tiff.subarray(dataOffset, dataOffset + byteLength).toString("ascii"));
      else if (type === 3 && itemCount === 1) values.set(tag, u16(dataOffset));
      else if (type === 4 && itemCount === 1) values.set(tag, u32(dataOffset));
      if (tag === 0x8769 && type === 4 && itemCount === 1) readIfd(u32(dataOffset), depth + 1);
    }
  };
  readIfd(u32(4));
  const make = cleanText(values.get(0x010f));
  const model = cleanText(values.get(0x0110));
  const serial = cleanText(values.get(0xa431));
  const capture = captureTimestamp(values.get(0x9003), values.get(0x9291), values.get(0x9011));
  return { make: make || null, model: model || null, serial: serial || null, capture,
    imageUniqueId: cleanText(values.get(0xa420)) || null };
}

function normalizeCaptureMetadata(metadata = {}) {
  const make = cleanText(metadata.make || metadata.normalizedMake);
  const model = cleanText(metadata.model || metadata.normalizedModel);
  const rawSerial = cleanText(metadata.serial || metadata.bodySerial || metadata.internalBodySerial);
  const serial = /^(?:0+|unknown|none|n\/a)$/i.test(rawSerial) ? "" : rawSerial;
  const capture = metadata.capture && Number.isFinite(metadata.capture.timestampMs)
    ? metadata.capture
    : Number.isFinite(metadata.timestampSeconds)
      ? { timestampMs: metadata.timestampSeconds * 1000, precision: "second", offsetMinutes: null }
      : null;
  const cameraLabel = [make, model].filter(Boolean).join(" ");
  const normalizedCamera = cameraLabel.toLocaleLowerCase("en-US").replace(/\s+/g, " ");
  const cameraId = normalizedCamera
    ? `${normalizedCamera}${serial ? `#${serial.toLocaleLowerCase("en-US")}` : ""}`
    : null;
  return Object.freeze({
    captureTimeMs: capture?.timestampMs ?? null,
    capturePrecision: capture?.precision || null,
    captureOffsetMinutes: capture?.offsetMinutes ?? null,
    cameraId,
    cameraIdentityConfidence: cameraId ? (serial ? "serial" : "make_model") : "unavailable",
    cameraLabel: cameraLabel || null,
  });
}

module.exports = { captureTimestamp, normalizeCaptureMetadata, readExifValues };
