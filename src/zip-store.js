const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(data) {
  let c = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    c = CRC_TABLE[(c ^ data[index]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function assertSafeName(name) {
  if (typeof name !== "string" || name.length === 0 || /[\\/\0]/.test(name)) {
    throw new Error("INVALID_ZIP_NAME");
  }
}

function dosStamp(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const year = Math.max(1980, date.getFullYear());
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function localHeader(nameBytes, checksum, size, time, day) {
  const header = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, time, true);
  view.setUint16(12, day, true);
  view.setUint32(14, checksum, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  header.set(nameBytes, 30);
  return header;
}

function centralHeader(nameBytes, checksum, size, time, day, offset) {
  const header = new Uint8Array(46 + nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, time, true);
  view.setUint16(14, day, true);
  view.setUint32(16, checksum, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, nameBytes.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, offset, true);
  header.set(nameBytes, 46);
  return header;
}

function endOfCentralDirectory(count, centralSize, centralOffset) {
  const header = new Uint8Array(22);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true);
  return header;
}

function concatBytes(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function buildStoredZipBytes(files, date = new Date()) {
  const { time, day } = dosStamp(date);
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    assertSafeName(file.name);
    const data = file.data;
    const nameBytes = new TextEncoder().encode(file.name);
    const checksum = crc32(data);
    const local = localHeader(nameBytes, checksum, data.length, time, day);
    chunks.push(local, data);
    central.push(centralHeader(nameBytes, checksum, data.length, time, day, offset));
    offset += local.length + data.length;
  }

  const centralBytes = concatBytes(central);
  chunks.push(centralBytes, endOfCentralDirectory(files.length, centralBytes.length, offset));
  return concatBytes(chunks);
}

export async function buildStoredZipFromBlobs(entries, date = new Date()) {
  const { time, day } = dosStamp(date);
  const parts = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    assertSafeName(entry.name);
    const data = new Uint8Array(await entry.blob.arrayBuffer());
    const nameBytes = new TextEncoder().encode(entry.name);
    const checksum = crc32(data);
    const local = localHeader(nameBytes, checksum, data.length, time, day);
    parts.push(local, entry.blob);
    central.push(centralHeader(nameBytes, checksum, data.length, time, day, offset));
    offset += local.length + entry.blob.size;
  }

  const centralBlob = new Blob(central);
  parts.push(centralBlob, endOfCentralDirectory(entries.length, centralBlob.size, offset));
  return new Blob(parts, { type: "application/zip" });
}
