import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);

// Design of Record v2 (uMuQc8abYaEM3QE5, Leo pick 2026-12-29: gradient_horizon)
export const DMG_LAYOUT = Object.freeze({
  volumeName: "Open Artifacts",
  appName: "Open Artifacts.app",
  applicationsName: "Applications",
  backgroundDir: ".background",
  backgroundFile: "background.tiff",
  volumeIconFile: ".VolumeIcon.icns",
  windowX: 200,
  windowY: 240,
  contentWidth: 600,
  contentHeight: 400,
  titlebarHeight: 28,
  windowWidth: 600,
  windowHeight: 428,
  iconSize: 128,
  textSize: 13,
  gridSpacing: 100,
  appPosition: Object.freeze({ x: 168, y: 190 }),
  applicationsPosition: Object.freeze({ x: 432, y: 190 }),
});

// 32-byte com.apple.FinderInfo with kHasCustomIcon (0x0400) at finderFlags offset 8..9.
export const FINDER_INFO_CUSTOM_ICON_HEX =
  "0000000000000000040000000000000000000000000000000000000000000000";

const MAC_EPOCH_OFFSET_SECONDS = 2082844800; // 1904-01-01 -> 1970-01-01
const DEFAULT_CREATION_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

// ---------------------------------------------------------------------------
// Apple Binary Property List (bplist00) encoder & decoder
// ---------------------------------------------------------------------------

function intByteLength(value) {
  if (value < 0) return 8;
  if (value <= 0xff) return 1;
  if (value <= 0xffff) return 2;
  if (value <= 0xffffffff) return 4;
  return 8;
}

function encodePlistInt(value) {
  if (!Number.isInteger(value)) {
    throw new Error(`Expected integer for bplist int, got ${value}`);
  }
  const size = intByteLength(value);
  const log2 = size === 1 ? 0 : size === 2 ? 1 : size === 4 ? 2 : 3;
  const buf = Buffer.alloc(1 + size);
  buf[0] = 0x10 | log2;
  if (size === 1) buf.writeUInt8(value, 1);
  else if (size === 2) buf.writeUInt16BE(value, 1);
  else if (size === 4) buf.writeUInt32BE(value, 1);
  else buf.writeBigInt64BE(BigInt(value), 1);
  return buf;
}

function encodePlistLengthHeader(typeNibble, length) {
  if (length < 15) {
    return Buffer.from([typeNibble | length]);
  }
  return Buffer.concat([
    Buffer.from([typeNibble | 0x0f]),
    encodePlistInt(length),
  ]);
}

function writeUIntBE(buf, value, offset, byteLen) {
  if (byteLen === 1) buf.writeUInt8(value, offset);
  else if (byteLen === 2) buf.writeUInt16BE(value, offset);
  else if (byteLen === 4) buf.writeUInt32BE(value, offset);
  else throw new Error(`Unsupported uint byte length: ${byteLen}`);
}

function readUIntBE(buf, offset, byteLen) {
  if (byteLen === 1) return buf.readUInt8(offset);
  if (byteLen === 2) return buf.readUInt16BE(offset);
  if (byteLen === 4) return buf.readUInt32BE(offset);
  if (byteLen === 8) return Number(buf.readBigUInt64BE(offset));
  throw new Error(`Unsupported uint byte length: ${byteLen}`);
}

/**
 * Encodes a JS object tree into Apple's `bplist00` binary plist format.
 * Supports booleans, integers, IEEE-754 floats (wrapped via `{ __bplistReal: n }`
 * or non-integer numbers), Buffers, strings, arrays, and plain object dicts.
 */
export function encodeBinaryPlist(root) {
  const objects = [];
  const descriptors = [];

  function register(value) {
    const id = objects.length;
    objects.push(value);
    if (typeof value === "boolean") {
      descriptors.push({ kind: "bool", value });
    } else if (
      value &&
      typeof value === "object" &&
      "__bplistReal" in value &&
      typeof value.__bplistReal === "number"
    ) {
      descriptors.push({ kind: "real", value: value.__bplistReal });
    } else if (typeof value === "number") {
      if (Number.isInteger(value)) {
        descriptors.push({ kind: "int", value });
      } else {
        descriptors.push({ kind: "real", value });
      }
    } else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      descriptors.push({ kind: "data", value: Buffer.from(value) });
    } else if (typeof value === "string") {
      descriptors.push({ kind: "string", value });
    } else if (Array.isArray(value)) {
      const desc = { kind: "array", refs: [] };
      descriptors.push(desc);
      for (const item of value) desc.refs.push(register(item));
    } else if (value && typeof value === "object") {
      const keys = Object.keys(value).sort();
      const desc = { kind: "dict", keyRefs: [], valRefs: [] };
      descriptors.push(desc);
      for (const k of keys) desc.keyRefs.push(register(k));
      for (const k of keys) desc.valRefs.push(register(value[k]));
    } else {
      throw new Error(`Unsupported bplist value type: ${typeof value}`);
    }
    return id;
  }

  register(root);

  const numObjects = objects.length;
  const objectRefSize = numObjects <= 0xff ? 1 : numObjects <= 0xffff ? 2 : 4;

  const header = Buffer.from("bplist00", "ascii");
  const encodedObjects = [];
  const offsets = [];
  let cursor = header.length;

  for (const desc of descriptors) {
    offsets.push(cursor);
    let chunk;
    if (desc.kind === "bool") {
      chunk = Buffer.from([desc.value ? 0x09 : 0x08]);
    } else if (desc.kind === "int") {
      chunk = encodePlistInt(desc.value);
    } else if (desc.kind === "real") {
      chunk = Buffer.alloc(9);
      chunk[0] = 0x23; // 64-bit IEEE 754 float
      chunk.writeDoubleBE(desc.value, 1);
    } else if (desc.kind === "data") {
      chunk = Buffer.concat([
        encodePlistLengthHeader(0x40, desc.value.length),
        desc.value,
      ]);
    } else if (desc.kind === "string") {
      let isAscii = true;
      for (let i = 0; i < desc.value.length; i += 1) {
        if (desc.value.charCodeAt(i) > 0x7f) {
          isAscii = false;
          break;
        }
      }
      if (isAscii) {
        const bytes = Buffer.from(desc.value, "ascii");
        chunk = Buffer.concat([
          encodePlistLengthHeader(0x50, bytes.length),
          bytes,
        ]);
      } else {
        const utf16 = encodeUtf16BE(desc.value);
        chunk = Buffer.concat([
          encodePlistLengthHeader(0x60, desc.value.length),
          utf16,
        ]);
      }
    } else if (desc.kind === "array") {
      const body = Buffer.alloc(desc.refs.length * objectRefSize);
      for (let i = 0; i < desc.refs.length; i += 1) {
        writeUIntBE(body, desc.refs[i], i * objectRefSize, objectRefSize);
      }
      chunk = Buffer.concat([
        encodePlistLengthHeader(0xa0, desc.refs.length),
        body,
      ]);
    } else if (desc.kind === "dict") {
      const count = desc.keyRefs.length;
      const body = Buffer.alloc(count * 2 * objectRefSize);
      for (let i = 0; i < count; i += 1) {
        writeUIntBE(body, desc.keyRefs[i], i * objectRefSize, objectRefSize);
        writeUIntBE(
          body,
          desc.valRefs[i],
          (count + i) * objectRefSize,
          objectRefSize,
        );
      }
      chunk = Buffer.concat([encodePlistLengthHeader(0xd0, count), body]);
    } else {
      throw new Error(`Unexpected bplist descriptor kind: ${desc.kind}`);
    }
    encodedObjects.push(chunk);
    cursor += chunk.length;
  }

  const offsetTableOffset = cursor;
  const offsetIntSize =
    offsetTableOffset <= 0xff ? 1 : offsetTableOffset <= 0xffff ? 2 : 4;
  const offsetTable = Buffer.alloc(numObjects * offsetIntSize);
  for (let i = 0; i < numObjects; i += 1) {
    writeUIntBE(offsetTable, offsets[i], i * offsetIntSize, offsetIntSize);
  }

  const trailer = Buffer.alloc(32);
  trailer[6] = offsetIntSize;
  trailer[7] = objectRefSize;
  trailer.writeBigUInt64BE(BigInt(numObjects), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);

  return Buffer.concat([header, ...encodedObjects, offsetTable, trailer]);
}

export function decodeBinaryPlist(buf) {
  if (buf.length < 40 || buf.toString("ascii", 0, 8) !== "bplist00") {
    throw new Error("Invalid bplist00 header");
  }
  const trailerOffset = buf.length - 32;
  const offsetIntSize = buf[trailerOffset + 6];
  const objectRefSize = buf[trailerOffset + 7];
  const numObjects = Number(buf.readBigUInt64BE(trailerOffset + 8));
  const topObject = Number(buf.readBigUInt64BE(trailerOffset + 16));
  const offsetTableOffset = Number(buf.readBigUInt64BE(trailerOffset + 24));

  const offsets = new Array(numObjects);
  for (let i = 0; i < numObjects; i += 1) {
    offsets[i] = readUIntBE(
      buf,
      offsetTableOffset + i * offsetIntSize,
      offsetIntSize,
    );
  }

  function readLength(pos, info) {
    if (info < 0x0f) return { length: info, next: pos };
    const marker = buf[pos];
    if ((marker & 0xf0) !== 0x10) {
      throw new Error(`Expected int marker for bplist length at ${pos}`);
    }
    const byteLen = 1 << (marker & 0x0f);
    return {
      length: readUIntBE(buf, pos + 1, byteLen),
      next: pos + 1 + byteLen,
    };
  }

  function decodeObject(objIdx) {
    const start = offsets[objIdx];
    const marker = buf[start];
    const type = marker & 0xf0;
    const info = marker & 0x0f;

    if (marker === 0x08) return false;
    if (marker === 0x09) return true;
    if (marker === 0x00) return null;
    if (type === 0x10) {
      const byteLen = 1 << info;
      if (byteLen === 8) return Number(buf.readBigInt64BE(start + 1));
      return readUIntBE(buf, start + 1, byteLen);
    }
    if (type === 0x20) {
      const byteLen = 1 << info;
      if (byteLen === 4) return buf.readFloatBE(start + 1);
      if (byteLen === 8) return buf.readDoubleBE(start + 1);
      throw new Error(`Unsupported bplist real size: ${byteLen}`);
    }
    if (type === 0x40) {
      const { length, next } = readLength(start + 1, info);
      return Buffer.from(buf.subarray(next, next + length));
    }
    if (type === 0x50) {
      const { length, next } = readLength(start + 1, info);
      return buf.toString("ascii", next, next + length);
    }
    if (type === 0x60) {
      const { length, next } = readLength(start + 1, info);
      return decodeUtf16BE(buf.subarray(next, next + length * 2));
    }
    if (type === 0xa0) {
      const { length, next } = readLength(start + 1, info);
      const out = [];
      for (let i = 0; i < length; i += 1) {
        const ref = readUIntBE(buf, next + i * objectRefSize, objectRefSize);
        out.push(decodeObject(ref));
      }
      return out;
    }
    if (type === 0xd0) {
      const { length, next } = readLength(start + 1, info);
      const out = {};
      for (let i = 0; i < length; i += 1) {
        const kRef = readUIntBE(buf, next + i * objectRefSize, objectRefSize);
        const vRef = readUIntBE(
          buf,
          next + (length + i) * objectRefSize,
          objectRefSize,
        );
        out[String(decodeObject(kRef))] = decodeObject(vRef);
      }
      return out;
    }
    throw new Error(`Unsupported bplist marker 0x${marker.toString(16)}`);
  }

  return decodeObject(topObject);
}

// ---------------------------------------------------------------------------
// macOS Alias Record v2 encoder & decoder
// ---------------------------------------------------------------------------

function encodeUtf16BE(str) {
  const buf = Buffer.alloc(str.length * 2);
  for (let i = 0; i < str.length; i += 1) {
    buf.writeUInt16BE(str.charCodeAt(i), i * 2);
  }
  return buf;
}

function decodeUtf16BE(buf) {
  let out = "";
  for (let i = 0; i + 1 < buf.length; i += 2) {
    out += String.fromCharCode(buf.readUInt16BE(i));
  }
  return out;
}

function encodePascalString(str, fieldLen) {
  const bytes = Buffer.from(str, "utf8");
  if (bytes.length > fieldLen - 1) {
    throw new Error(`Pascal string "${str}" exceeds ${fieldLen - 1} bytes`);
  }
  const buf = Buffer.alloc(fieldLen);
  buf[0] = bytes.length;
  bytes.copy(buf, 1);
  return buf;
}

function encodeAliasTag(tag, payload) {
  const pad = payload.length % 2 === 1 ? 1 : 0;
  const buf = Buffer.alloc(4 + payload.length + pad);
  buf.writeUInt16BE(tag, 0);
  buf.writeUInt16BE(payload.length, 2);
  payload.copy(buf, 4);
  return buf;
}

function toMacTimestamp(ms) {
  const secs = Math.floor(ms / 1000) + MAC_EPOCH_OFFSET_SECONDS;
  return Math.max(0, Math.min(0xffffffff, secs)) >>> 0;
}

/**
 * Encodes a macOS Alias v2 binary record pointing at `<folder>/<filename>` on
 * the mounted HFS+ disk image volume.
 */
export function encodeMacAlias({
  volumeName = DMG_LAYOUT.volumeName,
  folderName = DMG_LAYOUT.backgroundDir,
  fileName = DMG_LAYOUT.backgroundFile,
  folderCnid = 16,
  targetCnid = 17,
  volumeCreationMs = DEFAULT_CREATION_MS,
  targetCreationMs = DEFAULT_CREATION_MS,
  volumeMountPoint = `/Volumes/${volumeName}`,
} = {}) {
  const header = Buffer.alloc(150);
  // 0..3: app info (0)
  // 4..5: total record length (filled after TLV tags)
  header.writeUInt16BE(2, 6); // Alias v2
  header.writeUInt16BE(0, 8); // kind: 0 = file
  encodePascalString(volumeName, 28).copy(header, 10);
  header.writeUInt32BE(toMacTimestamp(volumeCreationMs), 38);
  header.write("H+", 42, 2, "ascii"); // HFS+ signature
  header.writeUInt16BE(5, 44); // disk type: ejectable/disk image
  header.writeUInt32BE(folderCnid >>> 0, 46);
  encodePascalString(fileName, 64).copy(header, 50);
  header.writeUInt32BE(targetCnid >>> 0, 114);
  header.writeUInt32BE(toMacTimestamp(targetCreationMs), 118);
  // 122..129: target type & creator codes (0)
  header.writeInt16BE(-1, 130); // nlvlFrom
  header.writeInt16BE(-1, 132); // nlvlTo
  header.writeUInt32BE(0x00000d02, 134); // volume attributes
  header.writeUInt16BE(0, 138); // volume fsId
  // 140..149: 10 reserved zero bytes

  const cnidPathBuf = Buffer.alloc(4);
  cnidPathBuf.writeUInt32BE(folderCnid >>> 0, 0);

  const unicodeFileBuf = Buffer.concat([
    Buffer.from([(fileName.length >> 8) & 0xff, fileName.length & 0xff]),
    encodeUtf16BE(fileName),
  ]);
  const unicodeVolBuf = Buffer.concat([
    Buffer.from([(volumeName.length >> 8) & 0xff, volumeName.length & 0xff]),
    encodeUtf16BE(volumeName),
  ]);

  const carbonPath = `${volumeName}:${folderName}:${fileName}`;
  const posixPath = `/${folderName}/${fileName}`;

  const tags = [
    encodeAliasTag(0, Buffer.from(folderName, "utf8")), // TAG_CARBON_FOLDER_NAME
    encodeAliasTag(1, cnidPathBuf), // TAG_CNID_PATH
    encodeAliasTag(2, Buffer.from(carbonPath, "utf8")), // TAG_CARBON_PATH
    encodeAliasTag(14, unicodeFileBuf), // TAG_UNICODE_FILENAME
    encodeAliasTag(15, unicodeVolBuf), // TAG_UNICODE_VOLUME_NAME
    encodeAliasTag(18, Buffer.from(posixPath, "utf8")), // TAG_POSIX_PATH
    encodeAliasTag(19, Buffer.from(volumeMountPoint, "utf8")), // TAG_VOLUME_MOUNT_POINT
    Buffer.from([0xff, 0xff, 0x00, 0x00]), // TAG_END (-1, len 0)
  ];

  const record = Buffer.concat([header, ...tags]);
  record.writeUInt16BE(record.length, 4);
  return record;
}

export function decodeMacAlias(buf) {
  if (buf.length < 154) {
    throw new Error(`Alias record too short (${buf.length} bytes)`);
  }
  const size = buf.readUInt16BE(4);
  const version = buf.readUInt16BE(6);
  if (version !== 2) {
    throw new Error(`Unsupported macOS Alias version: ${version}`);
  }
  if (size !== buf.length) {
    throw new Error(
      `Alias length mismatch: header=${size}, actual=${buf.length}`,
    );
  }
  const kind = buf.readUInt16BE(8);
  const volLen = buf[10];
  const volumeName = buf.toString("utf8", 11, 11 + volLen);
  const volumeCreationMacSecs = buf.readUInt32BE(38);
  const fsType = buf.toString("ascii", 42, 44);
  const diskType = buf.readUInt16BE(44);
  const folderCnid = buf.readUInt32BE(46);
  const targetLen = buf[50];
  const fileName = buf.toString("utf8", 51, 51 + targetLen);
  const targetCnid = buf.readUInt32BE(114);
  const targetCreationMacSecs = buf.readUInt32BE(118);

  const tags = {};
  let pos = 150;
  while (pos + 4 <= buf.length) {
    const tag = buf.readUInt16BE(pos);
    const len = buf.readUInt16BE(pos + 2);
    pos += 4;
    if (tag === 0xffff) break;
    const payload = buf.subarray(pos, pos + len);
    pos += len + (len % 2);
    if (tag === 0) tags.carbonFolderName = payload.toString("utf8");
    else if (tag === 1) {
      const cnids = [];
      for (let i = 0; i + 4 <= payload.length; i += 4) {
        cnids.push(payload.readUInt32BE(i));
      }
      tags.cnidPath = cnids;
    } else if (tag === 2) tags.carbonPath = payload.toString("utf8");
    else if (tag === 14) {
      const charCount = payload.readUInt16BE(0);
      tags.unicodeFileName = decodeUtf16BE(
        payload.subarray(2, 2 + charCount * 2),
      );
    } else if (tag === 15) {
      const charCount = payload.readUInt16BE(0);
      tags.unicodeVolumeName = decodeUtf16BE(
        payload.subarray(2, 2 + charCount * 2),
      );
    } else if (tag === 18) tags.posixPath = payload.toString("utf8");
    else if (tag === 19) tags.volumeMountPoint = payload.toString("utf8");
  }

  return {
    size,
    version,
    kind,
    volumeName,
    volumeCreationMacSecs,
    fsType,
    diskType,
    folderCnid,
    fileName,
    targetCnid,
    targetCreationMacSecs,
    tags,
  };
}

// ---------------------------------------------------------------------------
// Apple .DS_Store (Buddy Allocator + B-tree) encoder & parser
// ---------------------------------------------------------------------------

function compareDsStoreRecords(a, b) {
  const al = a.filename.toLowerCase();
  const bl = b.filename.toLowerCase();
  const minLen = Math.min(al.length, bl.length);
  for (let i = 0; i < minLen; i += 1) {
    const diff = al.charCodeAt(i) - bl.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  if (al.length !== bl.length) return al.length - bl.length;
  return a.structureId < b.structureId
    ? -1
    : a.structureId > b.structureId
      ? 1
      : 0;
}

function encodeDsStoreRecord(record) {
  const nameBuf = encodeUtf16BE(record.filename);
  const nameLen = Buffer.alloc(4);
  nameLen.writeUInt32BE(record.filename.length, 0);
  const idBuf = Buffer.from(record.structureId, "ascii");
  const typeBuf = Buffer.from(record.dataType, "ascii");
  if (idBuf.length !== 4 || typeBuf.length !== 4) {
    throw new Error(
      `Invalid .DS_Store record metadata: ${record.structureId}/${record.dataType}`,
    );
  }

  let valueBuf;
  if (record.dataType === "long" || record.dataType === "shor") {
    valueBuf = Buffer.alloc(4);
    valueBuf.writeUInt32BE(record.value >>> 0, 0);
  } else if (record.dataType === "bool") {
    valueBuf = Buffer.from([record.value ? 1 : 0]);
  } else if (record.dataType === "type") {
    valueBuf = Buffer.from(record.value, "ascii");
    if (valueBuf.length !== 4) {
      throw new Error(`Invalid 'type' value: ${record.value}`);
    }
  } else if (record.dataType === "blob") {
    const bytes = Buffer.from(record.value);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(bytes.length, 0);
    valueBuf = Buffer.concat([lenBuf, bytes]);
  } else if (record.dataType === "ustr") {
    const strBytes = encodeUtf16BE(record.value);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(record.value.length, 0);
    valueBuf = Buffer.concat([lenBuf, strBytes]);
  } else {
    throw new Error(`Unsupported .DS_Store dataType: ${record.dataType}`);
  }

  return Buffer.concat([nameLen, nameBuf, idBuf, typeBuf, valueBuf]);
}

/**
 * Encodes a deterministic Apple `.DS_Store` binary file (Buddy Allocator +
 * single-page B-tree leaf node) for Finder window and icon layout.
 */
export function encodeDsStore(records) {
  const sorted = [...records].sort(compareDsStoreRecords);
  const encodedRecords = sorted.map(encodeDsStoreRecord);
  const recordsBytes = Buffer.concat(encodedRecords);

  const pageSize = 0x1000; // 4096 bytes
  if (recordsBytes.length > pageSize - 8) {
    throw new Error(
      `.DS_Store leaf node overflow (${recordsBytes.length} > ${pageSize - 8})`,
    );
  }

  // Allocator address space: 0x0000..0x2000 (8192 bytes) + 4-byte alignment prefix.
  const allocatorSize = 0x2000;
  const file = Buffer.alloc(4 + allocatorSize);
  const writeAlloc = (allocOffset, buf) => buf.copy(file, 4 + allocOffset);

  // File alignment word (bytes 0..3)
  file.writeUInt32BE(0x00000001, 0);

  // 1. Buddy Allocator Header at allocOffset 0x0000 (32 bytes, 2^5)
  const header = Buffer.alloc(32);
  header.write("Bud1", 0, 4, "ascii");
  header.writeUInt32BE(0x0800, 4); // root block offset
  header.writeUInt32BE(0x0800, 8); // root block size (2048)
  header.writeUInt32BE(0x0800, 12); // root block offset copy
  writeAlloc(0x0000, header);

  // 2. Block 1: DSDB B-tree superblock at allocOffset 0x0020 (32 bytes, 2^5 -> addr 0x0025)
  const dsdb = Buffer.alloc(32);
  dsdb.writeUInt32BE(2, 0); // root node block number = 2
  dsdb.writeUInt32BE(0, 4); // height = 0 (leaf is root)
  dsdb.writeUInt32BE(sorted.length, 8); // record count
  dsdb.writeUInt32BE(1, 12); // node count
  dsdb.writeUInt32BE(pageSize, 16); // page size = 0x1000
  writeAlloc(0x0020, dsdb);

  // 3. Block 0: Root Bookkeeping Block at allocOffset 0x0800 (2048 bytes, 2^11 -> addr 0x080b)
  const rootBlock = Buffer.alloc(0x0800);
  let p = 0;
  rootBlock.writeUInt32BE(3, p); // block count = 3
  p += 4;
  rootBlock.writeUInt32BE(0, p); // unknown/reserved
  p += 4;
  // Block address table padded to 256 uint32 entries (1024 bytes)
  rootBlock.writeUInt32BE(0x0800 | 11, p); // block 0: root bookkeeping (2048)
  rootBlock.writeUInt32BE(0x0020 | 5, p + 4); // block 1: DSDB superblock (32)
  rootBlock.writeUInt32BE(0x1000 | 12, p + 8); // block 2: B-tree leaf node (4096)
  p += 256 * 4;
  // Directory / TOC
  rootBlock.writeUInt32BE(1, p); // 1 TOC entry
  p += 4;
  rootBlock[p] = 4; // "DSDB".length
  p += 1;
  rootBlock.write("DSDB", p, 4, "ascii");
  p += 4;
  rootBlock.writeUInt32BE(1, p); // DSDB -> block 1
  p += 4;
  // 32 buddy free lists partitioning [0x0040..0x0800) cleanly:
  // 2^6 @ 0x0040, 2^7 @ 0x0080, 2^8 @ 0x0100, 2^9 @ 0x0200, 2^10 @ 0x0400
  for (let order = 0; order < 32; order += 1) {
    if (order >= 6 && order <= 10) {
      rootBlock.writeUInt32BE(1, p);
      p += 4;
      rootBlock.writeUInt32BE(1 << order, p);
      p += 4;
    } else {
      rootBlock.writeUInt32BE(0, p);
      p += 4;
    }
  }
  writeAlloc(0x0800, rootBlock);

  // 4. Block 2: B-tree Root Leaf Node at allocOffset 0x1000 (4096 bytes, 2^12 -> addr 0x100c)
  const leafNode = Buffer.alloc(pageSize);
  leafNode.writeUInt32BE(0, 0); // P = 0 (leaf)
  leafNode.writeUInt32BE(sorted.length, 4);
  recordsBytes.copy(leafNode, 8);
  writeAlloc(0x1000, leafNode);

  return file;
}

/**
 * Parses a macOS `.DS_Store` binary file (Buddy Allocator + B-tree) and
 * returns all records plus decoded `bwsp`, `icvp`, `Iloc`, `BKGD`, and `pict`.
 */
export function parseDsStore(buf) {
  if (buf.length < 36) {
    throw new Error(`Invalid .DS_Store: too short (${buf.length} bytes)`);
  }
  if (buf.readUInt32BE(0) !== 1 || buf.toString("ascii", 4, 8) !== "Bud1") {
    throw new Error("Invalid .DS_Store header magic");
  }
  const rootOffset = buf.readUInt32BE(8);
  const rootSize = buf.readUInt32BE(12);
  const rootOffsetCopy = buf.readUInt32BE(16);
  if (rootOffset !== rootOffsetCopy) {
    throw new Error("Corrupt .DS_Store: mismatched root block offsets");
  }

  const readAllocBlock = (offset, size) =>
    buf.subarray(4 + offset, 4 + offset + size);
  const rootBlock = readAllocBlock(rootOffset, rootSize);
  const blockCount = rootBlock.readUInt32BE(0);
  const addresses = [];
  for (let i = 0; i < blockCount; i += 1) {
    const raw = rootBlock.readUInt32BE(8 + i * 4);
    const size = 1 << (raw & 0x1f);
    const offset = raw & ~0x1f;
    addresses.push({ raw, offset, size });
  }

  const paddedEntries = Math.ceil(blockCount / 256) * 256;
  let pos = 8 + paddedEntries * 4;
  const tocCount = rootBlock.readUInt32BE(pos);
  pos += 4;
  const toc = {};
  for (let i = 0; i < tocCount; i += 1) {
    const nameLen = rootBlock[pos];
    pos += 1;
    const name = rootBlock.toString("ascii", pos, pos + nameLen);
    pos += nameLen;
    const blockNum = rootBlock.readUInt32BE(pos);
    pos += 4;
    toc[name] = blockNum;
  }

  if (toc.DSDB === undefined) {
    throw new Error(".DS_Store is missing DSDB superblock entry");
  }
  const dsdbAddr = addresses[toc.DSDB];
  const dsdb = readAllocBlock(dsdbAddr.offset, dsdbAddr.size);
  const rootNodeNum = dsdb.readUInt32BE(0);
  const height = dsdb.readUInt32BE(4);
  const expectedRecordCount = dsdb.readUInt32BE(8);
  const nodeCount = dsdb.readUInt32BE(12);
  const pageSize = dsdb.readUInt32BE(16);

  const records = [];

  function readRecordAt(nodeBuf, cursor) {
    const nameLen = nodeBuf.readUInt32BE(cursor);
    cursor += 4;
    const filename = decodeUtf16BE(
      nodeBuf.subarray(cursor, cursor + nameLen * 2),
    );
    cursor += nameLen * 2;
    const structureId = nodeBuf.toString("ascii", cursor, cursor + 4);
    cursor += 4;
    const dataType = nodeBuf.toString("ascii", cursor, cursor + 4);
    cursor += 4;
    let value;
    if (dataType === "long" || dataType === "shor") {
      value = nodeBuf.readUInt32BE(cursor);
      cursor += 4;
    } else if (dataType === "bool") {
      value = nodeBuf[cursor] !== 0;
      cursor += 1;
    } else if (dataType === "type") {
      value = nodeBuf.toString("ascii", cursor, cursor + 4);
      cursor += 4;
    } else if (dataType === "blob") {
      const len = nodeBuf.readUInt32BE(cursor);
      cursor += 4;
      value = Buffer.from(nodeBuf.subarray(cursor, cursor + len));
      cursor += len;
    } else if (dataType === "ustr") {
      const len = nodeBuf.readUInt32BE(cursor);
      cursor += 4;
      value = decodeUtf16BE(nodeBuf.subarray(cursor, cursor + len * 2));
      cursor += len * 2;
    } else {
      throw new Error(`Unsupported .DS_Store record type: ${dataType}`);
    }
    records.push({ filename, structureId, dataType, value });
    return cursor;
  }

  function walkNode(blockNum) {
    const addr = addresses[blockNum];
    const node = readAllocBlock(addr.offset, addr.size);
    const mode = node.readUInt32BE(0);
    const count = node.readUInt32BE(4);
    let cursor = 8;
    if (mode === 0) {
      for (let i = 0; i < count; i += 1) {
        cursor = readRecordAt(node, cursor);
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        const childBlock = node.readUInt32BE(cursor);
        cursor += 4;
        walkNode(childBlock);
        cursor = readRecordAt(node, cursor);
      }
      walkNode(mode);
    }
  }

  walkNode(rootNodeNum);

  const byKey = new Map();
  for (const r of records) {
    byKey.set(`${r.filename}\0${r.structureId}`, r);
  }

  return {
    header: { rootOffset, rootSize, blockCount, toc },
    dsdb: {
      rootNodeNum,
      height,
      recordCount: expectedRecordCount,
      nodeCount,
      pageSize,
    },
    records,
    get(filename, structureId) {
      return byKey.get(`${filename}\0${structureId}`);
    },
  };
}

export function encodeIlocBlob(x, y) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(x >>> 0, 0);
  buf.writeUInt32BE(y >>> 0, 4);
  buf.writeUInt32BE(0xffffffff, 8);
  buf.writeUInt32BE(0xffff0000, 12);
  return buf;
}

export function decodeIlocBlob(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 16) {
    throw new Error(`Invalid Iloc blob length: ${buf?.length}`);
  }
  return { x: buf.readUInt32BE(0), y: buf.readUInt32BE(4) };
}

/**
 * Builds the complete deterministic `.DS_Store` for Open Artifacts' macOS DMG
 * matching Design of Record v2 (`gradient_horizon`, 600x400 content + 28pt
 * titlebar, 128pt icons, 13pt labels, (168,190) and (432,190)).
 */
export function buildBrandedDmgDsStore(opts = {}) {
  const layout = { ...DMG_LAYOUT, ...opts };
  const alias = encodeMacAlias({
    volumeName: layout.volumeName,
    folderName: layout.backgroundDir,
    fileName: layout.backgroundFile,
    folderCnid: opts.folderCnid ?? 16,
    targetCnid: opts.targetCnid ?? 17,
    volumeCreationMs: opts.volumeCreationMs ?? DEFAULT_CREATION_MS,
    targetCreationMs: opts.targetCreationMs ?? DEFAULT_CREATION_MS,
    volumeMountPoint: opts.volumeMountPoint ?? `/Volumes/${layout.volumeName}`,
  });

  const bwsp = encodeBinaryPlist({
    ContainerShowSidebar: false,
    ShowPathbar: false,
    ShowSidebar: false,
    ShowStatusBar: false,
    ShowTabView: false,
    ShowToolbar: false,
    SidebarWidth: 0,
    WindowBounds: `{{${layout.windowX}, ${layout.windowY}}, {${layout.windowWidth}, ${layout.windowHeight}}}`,
  });

  const icvp = encodeBinaryPlist({
    arrangeBy: "none",
    backgroundColorBlue: { __bplistReal: 1.0 },
    backgroundColorGreen: { __bplistReal: 1.0 },
    backgroundColorRed: { __bplistReal: 1.0 },
    backgroundImageAlias: alias,
    backgroundType: 2,
    gridOffsetX: { __bplistReal: 0.0 },
    gridOffsetY: { __bplistReal: 0.0 },
    gridSpacing: { __bplistReal: layout.gridSpacing },
    iconSize: { __bplistReal: layout.iconSize },
    labelOnBottom: true,
    showIconPreview: true,
    showItemInfo: false,
    textSize: { __bplistReal: layout.textSize },
    viewOptionsVersion: 1,
  });

  const bkgd = Buffer.alloc(12);
  bkgd.write("PctB", 0, 4, "ascii");
  bkgd.writeUInt32BE(alias.length, 4);

  return encodeDsStore([
    { filename: ".", structureId: "BKGD", dataType: "blob", value: bkgd },
    { filename: ".", structureId: "bwsp", dataType: "blob", value: bwsp },
    { filename: ".", structureId: "icvp", dataType: "blob", value: icvp },
    { filename: ".", structureId: "pict", dataType: "blob", value: alias },
    { filename: ".", structureId: "vSrn", dataType: "long", value: 1 },
    { filename: ".", structureId: "vstl", dataType: "type", value: "icnv" },
    {
      filename: layout.applicationsName,
      structureId: "Iloc",
      dataType: "blob",
      value: encodeIlocBlob(
        layout.applicationsPosition.x,
        layout.applicationsPosition.y,
      ),
    },
    {
      filename: layout.appName,
      structureId: "Iloc",
      dataType: "blob",
      value: encodeIlocBlob(layout.appPosition.x, layout.appPosition.y),
    },
  ]);
}

// ---------------------------------------------------------------------------
// Multi-resolution Retina TIFF parser & fallback encoder (Linux + macOS)
// ---------------------------------------------------------------------------

/**
 * Decodes an uncompressed 8-bit RGB/RGBA PNG (such as our generated DMG
 * background PNGs) into `{ width, height, rgb }`.
 */
export function decodePngToRgb(pngBuf) {
  const sig = "89504e470d0a1a0a";
  if (pngBuf.length < 33 || pngBuf.toString("hex", 0, 8) !== sig) {
    throw new Error("Invalid PNG signature");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats = [];

  while (pos + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(pos);
    const type = pngBuf.toString("ascii", pos + 4, pos + 8);
    const data = pngBuf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`,
    );
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idats));
  const recon = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const x = raw[srcOff + i];
      const a = i >= bpp ? recon[dstOff + i - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + i] : 0;
      const c = y > 0 && i >= bpp ? recon[dstOff - stride + i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = x + a;
      else if (filter === 2) val = x + b;
      else if (filter === 3) val = x + Math.floor((a + b) / 2);
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = x + pr;
      } else {
        throw new Error(`Unsupported PNG filter ${filter}`);
      }
      recon[dstOff + i] = val & 0xff;
    }
  }

  if (bpp === 3) return { width, height, rgb: recon };
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    rgb[i * 3] = recon[i * 4];
    rgb[i * 3 + 1] = recon[i * 4 + 1];
    rgb[i * 3 + 2] = recon[i * 4 + 2];
  }
  return { width, height, rgb };
}

/**
 * Encodes a multi-page uncompressed RGB TIFF (Little-Endian) containing the
 * `@1x` (72 DPI) and `@2x` (144 DPI) images. Used as a deterministic
 * cross-platform fallback when `/usr/bin/tiffutil` is unavailable (e.g. Linux
 * unit tests); on macOS `stageDmgBackground` invokes `tiffutil -cathidpicheck`.
 */
export function encodeMultiResTiff(pages) {
  const header = Buffer.alloc(8);
  header.write("II", 0, 2, "ascii");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4); // first IFD at offset 8

  const chunks = [header];
  let cursor = 8;

  for (let idx = 0; idx < pages.length; idx += 1) {
    const { width, height, rgb, dpi } = pages[idx];
    const numEntries = 12;
    const ifdSize = 2 + numEntries * 12 + 4;
    const bitsOffset = cursor + ifdSize; // 6 bytes (3 x uint16)
    const xResOffset = bitsOffset + 6; // 8 bytes (rational)
    const yResOffset = xResOffset + 8; // 8 bytes (rational)
    const dataOffset = yResOffset + 8;
    const nextIfdOffset = idx + 1 < pages.length ? dataOffset + rgb.length : 0;

    const ifd = Buffer.alloc(ifdSize);
    ifd.writeUInt16LE(numEntries, 0);
    let e = 2;
    const writeEntry = (tag, type, count, valOrOff) => {
      ifd.writeUInt16LE(tag, e);
      ifd.writeUInt16LE(type, e + 2);
      ifd.writeUInt32LE(count, e + 4);
      ifd.writeUInt32LE(valOrOff, e + 8);
      e += 12;
    };

    writeEntry(256, 4, 1, width); // ImageWidth
    writeEntry(257, 4, 1, height); // ImageLength
    writeEntry(258, 3, 3, bitsOffset); // BitsPerSample (8,8,8)
    writeEntry(259, 3, 1, 1); // Compression = None
    writeEntry(262, 3, 1, 2); // PhotometricInterpretation = RGB
    writeEntry(273, 4, 1, dataOffset); // StripOffsets
    writeEntry(277, 3, 1, 3); // SamplesPerPixel = 3
    writeEntry(278, 4, 1, height); // RowsPerStrip
    writeEntry(279, 4, 1, rgb.length); // StripByteCounts
    writeEntry(282, 5, 1, xResOffset); // XResolution
    writeEntry(283, 5, 1, yResOffset); // YResolution
    writeEntry(296, 3, 1, 2); // ResolutionUnit = inches
    ifd.writeUInt32LE(nextIfdOffset, e);

    const extra = Buffer.alloc(22);
    extra.writeUInt16LE(8, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeUInt16LE(8, 4);
    extra.writeUInt32LE(dpi * 1000, 6);
    extra.writeUInt32LE(1000, 10);
    extra.writeUInt32LE(dpi * 1000, 14);
    extra.writeUInt32LE(1000, 18);

    chunks.push(ifd, extra, rgb);
    cursor = dataOffset + rgb.length;
  }

  return Buffer.concat(chunks);
}

/**
 * Parses IFD page metadata (dimensions and DPI) from any classic Little-Endian
 * or Big-Endian multi-page TIFF (including `tiffutil -cathidpicheck` output).
 */
export function parseTiffPages(buf) {
  if (buf.length < 8) {
    throw new Error("Invalid TIFF: file too short");
  }
  const order = buf.toString("ascii", 0, 2);
  if (order !== "II" && order !== "MM") {
    throw new Error(`Invalid TIFF byte order: ${JSON.stringify(order)}`);
  }
  const le = order === "II";
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(2) !== 42) {
    throw new Error(`Invalid TIFF magic version: ${u16(2)}`);
  }

  const pages = [];
  let ifdOffset = u32(4);
  const visited = new Set();

  while (ifdOffset !== 0) {
    if (visited.has(ifdOffset) || ifdOffset + 2 > buf.length) {
      throw new Error(`Corrupt TIFF IFD offset: ${ifdOffset}`);
    }
    visited.add(ifdOffset);
    const count = u16(ifdOffset);
    let pos = ifdOffset + 2;
    const page = {
      width: 0,
      height: 0,
      xResolution: 0,
      yResolution: 0,
      resolutionUnit: 2,
    };

    for (let i = 0; i < count; i += 1) {
      const tag = u16(pos);
      const type = u16(pos + 2);
      const valOff = pos + 8;
      const readScalar = () => (type === 3 ? u16(valOff) : u32(valOff));
      const readRational = () => {
        const ptr = u32(valOff);
        const num = u32(ptr);
        const den = u32(ptr + 4);
        return den ? num / den : 0;
      };
      if (tag === 256) page.width = readScalar();
      else if (tag === 257) page.height = readScalar();
      else if (tag === 282) page.xResolution = readRational();
      else if (tag === 283) page.yResolution = readRational();
      else if (tag === 296) page.resolutionUnit = readScalar();
      pos += 12;
    }

    pages.push(page);
    ifdOffset = u32(pos);
  }

  return pages;
}

// ---------------------------------------------------------------------------
// Headless macOS DMG staging, packaging & layout verification
// ---------------------------------------------------------------------------

export function resolveDmgBackgroundSources(desktopRoot = DESKTOP_ROOT) {
  const dir = join(desktopRoot, "packaging", "dmg");
  return {
    svgPath: join(dir, "dmg-bg.svg"),
    png1xPath: join(dir, "dmg-bg@1x.png"),
    png2xPath: join(dir, "dmg-bg@2x.png"),
  };
}

export function buildRetinaBackgroundTiff(
  png1xPath,
  png2xPath,
  tiffOutPath,
  { useTiffutil = process.platform === "darwin" } = {},
) {
  mkdirSync(dirname(tiffOutPath), { recursive: true });
  if (useTiffutil) {
    execFileSync(
      "/usr/bin/tiffutil",
      ["-cathidpicheck", png1xPath, png2xPath, "-out", tiffOutPath],
      { stdio: "pipe" },
    );
    return tiffOutPath;
  }
  const p1 = decodePngToRgb(readFileSync(png1xPath));
  const p2 = decodePngToRgb(readFileSync(png2xPath));
  const tiff = encodeMultiResTiff([
    { ...p1, dpi: 72 },
    { ...p2, dpi: 144 },
  ]);
  writeFileSync(tiffOutPath, tiff);
  return tiffOutPath;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function parseWindowBounds(boundsStr) {
  const match =
    /^\{\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\},\s*\{(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)\}\}$/.exec(
      boundsStr,
    );
  if (!match) return null;
  return {
    x: Number(match[1]),
    y: Number(match[2]),
    width: Number(match[3]),
    height: Number(match[4]),
  };
}

/**
 * Stages a branded DMG folder layout (works on Linux for unit testing and on
 * macOS for real `.dmg` assembly).
 * @param {{
 *   stageDir: string;
 *   appBundlePath: string;
 *   volumeIconIcnsPath: string;
 *   desktopRoot?: string;
 *   volumeName?: string;
 *   useTiffutil?: boolean;
 *   copyApp?: ((src: string, dest: string) => void) | null;
 * }} opts
 */
export function stageBrandedDmgContents({
  stageDir,
  appBundlePath,
  volumeIconIcnsPath,
  desktopRoot = DESKTOP_ROOT,
  volumeName = DMG_LAYOUT.volumeName,
  useTiffutil = process.platform === "darwin",
  copyApp = undefined,
}) {
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const destApp = join(stageDir, DMG_LAYOUT.appName);
  if (copyApp) {
    copyApp(appBundlePath, destApp);
  } else if (process.platform === "darwin") {
    execFileSync("/usr/bin/ditto", [appBundlePath, destApp], {
      stdio: "inherit",
    });
  } else {
    throw new Error("copyApp callback is required when staging off macOS");
  }

  symlinkSync("/Applications", join(stageDir, DMG_LAYOUT.applicationsName));

  const { png1xPath, png2xPath } = resolveDmgBackgroundSources(desktopRoot);
  const bgDir = join(stageDir, DMG_LAYOUT.backgroundDir);
  const bgTiffPath = join(bgDir, DMG_LAYOUT.backgroundFile);
  buildRetinaBackgroundTiff(png1xPath, png2xPath, bgTiffPath, { useTiffutil });

  if (!volumeIconIcnsPath || !existsSync(volumeIconIcnsPath)) {
    throw new Error(
      `Missing volume icon .icns for DMG packaging: ${volumeIconIcnsPath}`,
    );
  }
  copyFileSync(volumeIconIcnsPath, join(stageDir, DMG_LAYOUT.volumeIconFile));

  // Pre-seed .DS_Store with exact size so hdiutil allocates space for it.
  const dsStoreBytes = buildBrandedDmgDsStore({ volumeName });
  writeFileSync(join(stageDir, ".DS_Store"), dsStoreBytes);

  return { stageDir, bgTiffPath, dsStorePath: join(stageDir, ".DS_Store") };
}

/**
 * Creates a deterministic, headless-safe, branded macOS `.dmg` installer
 * without Finder AppleScript UI scripting:
 *  1. Stages `Open Artifacts.app`, `/Applications` symlink, Retina
 *     `.background/background.tiff`, `.VolumeIcon.icns`, and placeholder `.DS_Store`.
 *  2. Creates a temporary HFS+ `UDRW` image and mounts it privately (`-nobrowse -noautoopen`).
 *  3. Reads the live HFS+ CNIDs and timestamps of `.background/background.tiff`
 *     and writes the final `.DS_Store` (with exact `bwsp`, `icvp`, `Iloc`, `BKGD`,
 *     `pict`, `vSrn`, `vstl` records and Alias v2 pointing to `.background/background.tiff`).
 *  4. Sets `kHasCustomIcon` (`0x0400`) in `com.apple.FinderInfo` on the volume root
 *     and hides `.background` and `.VolumeIcon.icns`.
 *  5. Converts the detached image to compressed `UDZO` (`zlib-level=9`).
 */
export function createBrandedMacDmg({
  appBundlePath,
  dmgPath,
  volumeIconIcnsPath,
  workDir,
  desktopRoot = DESKTOP_ROOT,
  volumeName = DMG_LAYOUT.volumeName,
}) {
  if (process.platform !== "darwin") {
    throw new Error("createBrandedMacDmg must be run on macOS (darwin)");
  }

  const stageDir = join(workDir, ".dmg-stage");
  const rwDmgPath = join(workDir, ".dmg-rw.dmg");
  const rwMountPoint = join(workDir, ".dmg-rw-mount");

  rmSync(stageDir, { recursive: true, force: true });
  rmSync(rwDmgPath, { force: true });
  rmSync(rwMountPoint, { recursive: true, force: true });

  try {
    stageBrandedDmgContents({
      stageDir,
      appBundlePath,
      volumeIconIcnsPath,
      desktopRoot,
      volumeName,
      useTiffutil: true,
    });

    execFileSync(
      "/usr/bin/hdiutil",
      [
        "create",
        "-volname",
        volumeName,
        "-srcfolder",
        stageDir,
        "-fs",
        "HFS+",
        "-fsargs",
        "-c c=64,a=16,e=16",
        "-format",
        "UDRW",
        "-ov",
        rwDmgPath,
      ],
      { stdio: "inherit" },
    );

    mkdirSync(rwMountPoint, { recursive: true });
    execFileSync(
      "/usr/bin/hdiutil",
      [
        "attach",
        rwDmgPath,
        "-readwrite",
        "-noverify",
        "-nobrowse",
        "-noautoopen",
        "-mountpoint",
        rwMountPoint,
      ],
      { stdio: "pipe" },
    );

    try {
      const mountStat = statSync(rwMountPoint);
      const bgDirPath = join(rwMountPoint, DMG_LAYOUT.backgroundDir);
      const bgFilePath = join(bgDirPath, DMG_LAYOUT.backgroundFile);
      const volIconPath = join(rwMountPoint, DMG_LAYOUT.volumeIconFile);
      const bgDirStat = statSync(bgDirPath);
      const bgFileStat = statSync(bgFilePath);

      const dsStore = buildBrandedDmgDsStore({
        volumeName,
        folderCnid: bgDirStat.ino,
        targetCnid: bgFileStat.ino,
        volumeCreationMs: mountStat.birthtimeMs || mountStat.mtimeMs,
        targetCreationMs: bgFileStat.birthtimeMs || bgFileStat.mtimeMs,
        volumeMountPoint: `/Volumes/${volumeName}`,
      });
      writeFileSync(join(rwMountPoint, ".DS_Store"), dsStore);

      // Set kHasCustomIcon (0x0400) on the HFS+ volume root directory so Finder
      // displays .VolumeIcon.icns for the mounted disk volume.
      execFileSync(
        "/usr/bin/xattr",
        [
          "-wx",
          "com.apple.FinderInfo",
          FINDER_INFO_CUSTOM_ICON_HEX,
          rwMountPoint,
        ],
        { stdio: "pipe" },
      );

      // Mark auxiliary files hidden at the filesystem flag level too.
      execFileSync("/usr/bin/chflags", ["hidden", bgDirPath, volIconPath], {
        stdio: "pipe",
      });
    } finally {
      try {
        execFileSync("/usr/bin/hdiutil", ["detach", rwMountPoint], {
          stdio: "pipe",
        });
      } catch {
        execFileSync("/usr/bin/hdiutil", ["detach", rwMountPoint, "-force"], {
          stdio: "pipe",
        });
      }
    }

    rmSync(dmgPath, { force: true });
    execFileSync(
      "/usr/bin/hdiutil",
      [
        "convert",
        rwDmgPath,
        "-format",
        "UDZO",
        "-imagekey",
        "zlib-level=9",
        "-ov",
        "-o",
        dmgPath,
      ],
      { stdio: "inherit" },
    );
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(rwDmgPath, { force: true });
    rmSync(rwMountPoint, { recursive: true, force: true });
  }

  return dmgPath;
}

/**
 * Verifies every branded DMG layout invariant against a mounted volume or
 * staged directory (cross-platform: runs on Linux unit tests and macOS CI).
 * @param {string} rootDir
 * @param {{
 *   expectedVolumeIconPath?: string | null;
 *   volumeName?: string;
 *   checkFinderInfo?: boolean;
 * }} [opts]
 */
export function assertMacDmgLayout(
  rootDir,
  {
    expectedVolumeIconPath = undefined,
    volumeName = DMG_LAYOUT.volumeName,
    checkFinderInfo = process.platform === "darwin",
  } = {},
) {
  const appPath = join(rootDir, DMG_LAYOUT.appName);
  if (!existsSync(appPath)) {
    throw new Error(`DMG is missing ${DMG_LAYOUT.appName}`);
  }

  const appsLink = join(rootDir, DMG_LAYOUT.applicationsName);
  const linkStat = lstatSync(appsLink);
  if (
    !linkStat.isSymbolicLink() ||
    readlinkSync(appsLink) !== "/Applications"
  ) {
    throw new Error(
      `DMG ${DMG_LAYOUT.applicationsName} must be a symlink to /Applications`,
    );
  }

  const volIconPath = join(rootDir, DMG_LAYOUT.volumeIconFile);
  if (!existsSync(volIconPath)) {
    throw new Error(`DMG is missing ${DMG_LAYOUT.volumeIconFile}`);
  }
  const volIconBytes = readFileSync(volIconPath);
  if (
    volIconBytes.length <= 8 ||
    volIconBytes.toString("ascii", 0, 4) !== "icns" ||
    volIconBytes.readUInt32BE(4) !== volIconBytes.length
  ) {
    throw new Error(`Invalid DMG volume icon: ${volIconPath}`);
  }
  if (
    expectedVolumeIconPath &&
    sha256File(volIconPath) !== sha256File(expectedVolumeIconPath)
  ) {
    throw new Error("DMG .VolumeIcon.icns differs from the signed app icon");
  }

  if (checkFinderInfo) {
    const rawHex = execFileSync(
      "/usr/bin/xattr",
      ["-px", "com.apple.FinderInfo", rootDir],
      { encoding: "utf8" },
    ).replace(/\s+/g, "");
    const infoBytes = Buffer.from(rawHex, "hex");
    if (infoBytes.length !== 32 || (infoBytes.readUInt16BE(8) & 0x0400) === 0) {
      throw new Error(
        `DMG root is missing kHasCustomIcon flag in com.apple.FinderInfo (${rawHex})`,
      );
    }
  }

  const bgPath = join(
    rootDir,
    DMG_LAYOUT.backgroundDir,
    DMG_LAYOUT.backgroundFile,
  );
  if (!existsSync(bgPath)) {
    throw new Error(
      `DMG is missing ${DMG_LAYOUT.backgroundDir}/${DMG_LAYOUT.backgroundFile}`,
    );
  }
  const tiffPages = parseTiffPages(readFileSync(bgPath));
  const dpiOf = (p) =>
    p.resolutionUnit === 3 ? p.xResolution * 2.54 : p.xResolution;
  const has1x = tiffPages.some(
    (p) =>
      p.width === DMG_LAYOUT.contentWidth &&
      p.height === DMG_LAYOUT.contentHeight &&
      Math.abs(dpiOf(p) - 72) < 1,
  );
  const has2x = tiffPages.some(
    (p) =>
      p.width === DMG_LAYOUT.contentWidth * 2 &&
      p.height === DMG_LAYOUT.contentHeight * 2 &&
      Math.abs(dpiOf(p) - 144) < 1,
  );
  if (!has1x || !has2x) {
    throw new Error(
      `DMG background TIFF must contain 600x400@72dpi and 1200x800@144dpi pages (found ${JSON.stringify(tiffPages)})`,
    );
  }

  const dsStorePath = join(rootDir, ".DS_Store");
  if (!existsSync(dsStorePath)) {
    throw new Error("DMG is missing .DS_Store");
  }
  const parsed = parseDsStore(readFileSync(dsStorePath));

  const vSrn = parsed.get(".", "vSrn");
  if (vSrn?.value !== 1) {
    throw new Error(`Expected .DS_Store vSrn=1, got ${vSrn?.value}`);
  }
  const vstl = parsed.get(".", "vstl");
  if (vstl?.value !== "icnv") {
    throw new Error(`Expected .DS_Store vstl='icnv', got ${vstl?.value}`);
  }

  const bwspRec = parsed.get(".", "bwsp");
  if (!bwspRec) throw new Error("DMG .DS_Store is missing bwsp record");
  const bwsp = decodeBinaryPlist(bwspRec.value);
  const bounds = parseWindowBounds(bwsp.WindowBounds);
  if (
    !bounds ||
    bounds.width !== DMG_LAYOUT.windowWidth ||
    bounds.height !== DMG_LAYOUT.windowHeight
  ) {
    throw new Error(
      `Expected bwsp WindowBounds ${DMG_LAYOUT.windowWidth}x${DMG_LAYOUT.windowHeight}, got ${bwsp.WindowBounds}`,
    );
  }
  for (const hiddenFlag of [
    "ShowToolbar",
    "ShowSidebar",
    "ContainerShowSidebar",
    "ShowPathbar",
    "ShowStatusBar",
    "ShowTabView",
  ]) {
    if (bwsp[hiddenFlag] !== false) {
      throw new Error(
        `Expected bwsp.${hiddenFlag}=false, got ${bwsp[hiddenFlag]}`,
      );
    }
  }

  const icvpRec = parsed.get(".", "icvp");
  if (!icvpRec) throw new Error("DMG .DS_Store is missing icvp record");
  const icvp = decodeBinaryPlist(icvpRec.value);
  if (
    icvp.iconSize !== DMG_LAYOUT.iconSize ||
    icvp.textSize !== DMG_LAYOUT.textSize ||
    icvp.gridSpacing !== DMG_LAYOUT.gridSpacing ||
    icvp.arrangeBy !== "none" ||
    icvp.backgroundType !== 2 ||
    icvp.labelOnBottom !== true
  ) {
    throw new Error(`Unexpected icvp layout settings: ${JSON.stringify(icvp)}`);
  }
  if (!Buffer.isBuffer(icvp.backgroundImageAlias)) {
    throw new Error("DMG .DS_Store icvp is missing backgroundImageAlias");
  }
  const alias = decodeMacAlias(icvp.backgroundImageAlias);
  if (
    alias.volumeName !== volumeName ||
    alias.fileName !== DMG_LAYOUT.backgroundFile ||
    alias.tags.posixPath !==
      `/${DMG_LAYOUT.backgroundDir}/${DMG_LAYOUT.backgroundFile}` ||
    alias.tags.volumeMountPoint !== `/Volumes/${volumeName}`
  ) {
    throw new Error(
      `Unexpected backgroundImageAlias target: ${JSON.stringify(alias)}`,
    );
  }

  const bkgdRec = parsed.get(".", "BKGD");
  const pictRec = parsed.get(".", "pict");
  if (
    !bkgdRec ||
    !pictRec ||
    bkgdRec.value.toString("ascii", 0, 4) !== "PctB" ||
    bkgdRec.value.readUInt32BE(4) !== pictRec.value.length ||
    !pictRec.value.equals(icvp.backgroundImageAlias)
  ) {
    throw new Error("DMG .DS_Store BKGD/pict does not match icvp alias");
  }

  const appIloc = decodeIlocBlob(parsed.get(DMG_LAYOUT.appName, "Iloc")?.value);
  if (
    appIloc.x !== DMG_LAYOUT.appPosition.x ||
    appIloc.y !== DMG_LAYOUT.appPosition.y
  ) {
    throw new Error(
      `Expected ${DMG_LAYOUT.appName} at (${DMG_LAYOUT.appPosition.x}, ${DMG_LAYOUT.appPosition.y}), got (${appIloc.x}, ${appIloc.y})`,
    );
  }

  const appsIloc = decodeIlocBlob(
    parsed.get(DMG_LAYOUT.applicationsName, "Iloc")?.value,
  );
  if (
    appsIloc.x !== DMG_LAYOUT.applicationsPosition.x ||
    appsIloc.y !== DMG_LAYOUT.applicationsPosition.y
  ) {
    throw new Error(
      `Expected ${DMG_LAYOUT.applicationsName} at (${DMG_LAYOUT.applicationsPosition.x}, ${DMG_LAYOUT.applicationsPosition.y}), got (${appsIloc.x}, ${appsIloc.y})`,
    );
  }

  return { tiffPages, bwsp, icvp, alias, appIloc, appsIloc };
}

// CLI entrypoint so shell packagers (e.g. apps/desktop-rune/scripts/package-macos.sh)
// can reuse the exact same branded DMG builder without duplicating logic.
function parseCliArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`${key} requires a value`);
    }
    args[key.slice(2)] = val;
    i += 1;
  }
  return args;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const cli = parseCliArgs(process.argv);
  if (!cli.app || !cli.out || !cli.icon || !cli["work-dir"]) {
    throw new Error(
      "Usage: node macos-dmg.mjs --app <Open Artifacts.app> --out <out.dmg> --icon <icon.icns> --work-dir <tmp> [--volname <name>]",
    );
  }
  createBrandedMacDmg({
    appBundlePath: cli.app,
    dmgPath: cli.out,
    volumeIconIcnsPath: cli.icon,
    workDir: cli["work-dir"],
    volumeName: cli.volname || DMG_LAYOUT.volumeName,
  });
}
