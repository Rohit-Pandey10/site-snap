// Zero-dependency ZIP archive builder supporting STORE (0) and DEFLATE (8)
// via standard Web CompressionStream('deflate-raw').

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined' || bytes.length === 0) {
    return null;
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();

    const chunks = [];
    const reader = cs.readable.getReader();
    let totalLen = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalLen += value.byteLength;
    }

    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

function getDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function concatUint8Arrays(arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
}

/**
 * Build a standard ZIP archive Uint8Array from entries:
 *   [{ name: string, data: Uint8Array | string, compress?: boolean }]
 */
export async function buildZip(entries) {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = getDosDateTime(new Date());

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawData =
      typeof entry.data === 'string'
        ? encoder.encode(entry.data)
        : entry.data instanceof Uint8Array
          ? entry.data
          : new Uint8Array(entry.data);

    const crc = crc32(rawData);
    let method = 0; // STORE
    let payload = rawData;

    if (entry.compress !== false && rawData.length > 64) {
      const deflated = await deflateRaw(rawData);
      if (deflated && deflated.length < rawData.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }

    // Local File Header (30 bytes + name)
    const lfh = new ArrayBuffer(30);
    const lfhView = new DataView(lfh);
    lfhView.setUint32(0, 0x04034b50, true); // signature
    lfhView.setUint16(4, 20, true);         // version needed to extract (2.0)
    lfhView.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    lfhView.setUint16(8, method, true);     // compression method
    lfhView.setUint16(10, dosTime, true);
    lfhView.setUint16(12, dosDate, true);
    lfhView.setUint32(14, crc, true);
    lfhView.setUint32(18, payload.byteLength, true);
    lfhView.setUint32(22, rawData.byteLength, true);
    lfhView.setUint16(26, nameBytes.byteLength, true);
    lfhView.setUint16(28, 0, true);         // extra field length

    const lfhBytes = new Uint8Array(lfh);
    localParts.push(lfhBytes, nameBytes, payload);

    // Central Directory File Header (46 bytes + name)
    const cdfh = new ArrayBuffer(46);
    const cdView = new DataView(cdfh);
    cdView.setUint32(0, 0x02014b50, true);  // signature
    cdView.setUint16(4, 20, true);          // version made by
    cdView.setUint16(6, 20, true);          // version needed
    cdView.setUint16(8, 0x0800, true);      // UTF-8 flag
    cdView.setUint16(10, method, true);
    cdView.setUint16(12, dosTime, true);
    cdView.setUint16(14, dosDate, true);
    cdView.setUint32(16, crc, true);
    cdView.setUint32(20, payload.byteLength, true);
    cdView.setUint32(24, rawData.byteLength, true);
    cdView.setUint16(28, nameBytes.byteLength, true);
    cdView.setUint16(30, 0, true);          // extra length
    cdView.setUint16(32, 0, true);          // comment length
    cdView.setUint16(34, 0, true);          // disk number start
    cdView.setUint16(36, 0, true);          // internal attrs
    cdView.setUint32(38, 0, true);          // external attrs
    cdView.setUint32(42, offset, true);     // local header offset

    centralParts.push(new Uint8Array(cdfh), nameBytes);
    offset += 30 + nameBytes.byteLength + payload.byteLength;
  }

  const centralDirBytes = concatUint8Arrays(centralParts);

  // End of Central Directory Record (22 bytes)
  const eocd = new ArrayBuffer(22);
  const eocdView = new DataView(eocd);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralDirBytes.byteLength, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true);

  return concatUint8Arrays([...localParts, centralDirBytes, new Uint8Array(eocd)]);
}
