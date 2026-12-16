export const MAX_IMAGE_BASE64_BYTES = 5_242_880;

export class ImageFormatError extends Error {
  statusCode = 400;
  code = "invalid_image";
}

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mimeType: "image/jpeg" };
  }
  if (buf.subarray(0, 8).equals(pngSignature)) return { ext: "png", mimeType: "image/png" };
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" &&
      buf.toString("latin1", 8, 12) === "WEBP") return { ext: "webp", mimeType: "image/webp" };
  return null;
}

function requireFormat(valid) {
  if (!valid) throw new ImageFormatError("Malformed or truncated image");
}

function exifOrientation(app1) {
  if (!app1.subarray(0, 6).equals(Buffer.from("Exif\0\0"))) return null;
  const tiff = app1.subarray(6);
  requireFormat(tiff.length >= 8);
  const endian = tiff.toString("latin1", 0, 2);
  requireFormat(endian === "II" || endian === "MM");
  const short = endian === "II" ? tiff.readUInt16LE.bind(tiff) : tiff.readUInt16BE.bind(tiff);
  const long = endian === "II" ? tiff.readUInt32LE.bind(tiff) : tiff.readUInt32BE.bind(tiff);
  requireFormat(short(2) === 42);
  const ifd = long(4);
  requireFormat(ifd >= 8 && ifd + 2 <= tiff.length);
  const count = short(ifd);
  requireFormat(ifd + 2 + count * 12 + 4 <= tiff.length);
  for (let i = 0; i < count; i++) {
    const at = ifd + 2 + i * 12;
    if (short(at) === 0x112 && short(at + 2) === 3 && long(at + 4) === 1) {
      const value = short(at + 8);
      if (value >= 1 && value <= 8) return value;
    }
  }
  return null;
}

function stripJpeg(buf) {
  const parts = [buf.subarray(0, 2)];
  let orientation;
  let offset = 2;
  let inScan = false;
  while (offset < buf.length) {
    if (inScan) {
      const start = offset;
      while (offset < buf.length) {
        offset = buf.indexOf(0xff, offset);
        requireFormat(offset >= 0 && offset + 1 < buf.length);
        let code = offset + 1;
        while (buf[code] === 0xff) code++;
        requireFormat(code < buf.length);
        const marker = buf[code];
        if (marker !== 0 && (marker < 0xd0 || marker > 0xd7)) break;
        offset = code + 1;
      }
      parts.push(buf.subarray(start, offset));
      inScan = false;
    }
    const start = offset;
    requireFormat(buf[offset++] === 0xff);
    while (buf[offset] === 0xff) offset++;
    const marker = buf[offset++];
    if (marker === 0xd9) {
      parts.push(buf.subarray(start, offset));
      if (orientation && orientation !== 1) {
        const app1 = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010000000000000000", "hex");
        app1.writeUInt16BE(orientation, 28);
        parts.splice(1, 0, app1);
      }
      return Buffer.concat(parts);
    }
    requireFormat(marker >= 0xc0 && marker !== 0xd8 && (marker < 0xd0 || marker > 0xd7));
    requireFormat(offset + 2 <= buf.length);
    const size = buf.readUInt16BE(offset);
    const end = offset + size;
    requireFormat(size >= 2 && end <= buf.length);
    if (marker === 0xe1) orientation = exifOrientation(buf.subarray(offset + 2, end)) ?? orientation;
    if (![0xe1, 0xed, 0xfe].includes(marker)) parts.push(buf.subarray(start, end));
    offset = end;
    inScan = marker === 0xda;
  }
  throw new ImageFormatError("JPEG is missing its end marker");
}

function stripPng(buf) {
  const parts = [buf.subarray(0, 8)];
  let offset = 8;
  while (offset < buf.length) {
    requireFormat(offset + 12 <= buf.length);
    const size = buf.readUInt32BE(offset);
    const end = offset + 12 + size;
    requireFormat(end <= buf.length);
    const kind = buf.toString("latin1", offset + 4, offset + 8);
    if (!["eXIf", "tEXt", "iTXt", "zTXt"].includes(kind)) parts.push(buf.subarray(offset, end));
    if (kind === "IEND") {
      requireFormat(size === 0 && end === buf.length);
      return Buffer.concat(parts);
    }
    offset = end;
  }
  throw new ImageFormatError("PNG is missing its end chunk");
}

function stripWebp(buf) {
  requireFormat(buf.readUInt32LE(4) === buf.length - 8);
  const parts = [Buffer.from(buf.subarray(0, 12))];
  let offset = 12;
  while (offset < buf.length) {
    requireFormat(offset + 8 <= buf.length);
    const kind = buf.toString("latin1", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size & 1);
    requireFormat(end <= buf.length);
    if (kind === "VP8X") {
      requireFormat(size === 10);
      const chunk = Buffer.from(buf.subarray(offset, end));
      chunk[8] &= ~0x0c;
      parts.push(chunk);
    } else if (kind !== "EXIF" && kind !== "XMP ") {
      parts.push(buf.subarray(offset, end));
    }
    offset = end;
  }
  const result = Buffer.concat(parts);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

export function stripImageMetadata(buf, ext = detectImageType(buf)?.ext) {
  requireFormat(Boolean(ext) && detectImageType(buf)?.ext === ext);
  if (ext === "jpg") return stripJpeg(buf);
  if (ext === "png") return stripPng(buf);
  return stripWebp(buf);
}

export function decodeScanImage(base64) {
  if (typeof base64 !== "string" || !base64 || base64.length > MAX_IMAGE_BASE64_BYTES) {
    throw new ImageFormatError("Each image must be at most 5,242,880 base64 bytes. Resize the image and try again.");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) throw new ImageFormatError("Invalid base64 image");
  return bytes;
}
