import type { JsonObj } from "./skeleton-types.js";

// ═══════════════════════════════════════════════════════════════════════════
// Pure TypeScript OpenXML (.xlsx / .xlsm) & ZIP/DEFLATE Engine
// Zero node:* imports — runs identically in Node 24, RuleLibrary selfTests,
// VerificationSuite, and Serverless In-Browser Studio.
// ═══════════════════════════════════════════════════════════════════════════

const DEFAULT_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_MEMBER_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 1024;
const DEFAULT_MAX_ROW = 50_000;
const DEFAULT_MAX_COL = 256;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

export function decodeBase64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/^data:[^;]+;base64,/i, "").replace(/[\s=]+/g, "");
  const outLen = Math.floor((clean.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    const val = code < 256 ? BASE64_LOOKUP[code]! : -1;
    if (val < 0) throw new Error("Invalid base64 character in binary payload");
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx++] = (acc >>> bits) & 0xff;
    }
  }
  return outIdx === out.length ? out : out.subarray(0, outIdx);
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(n >>> 18) & 63];
    out += BASE64_ALPHABET[(n >>> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(n >>> 6) & 63] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[n & 63] : "=";
  }
  return out;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ── RFC 1951 Raw DEFLATE Decompressor with Live Output Budget ──

interface HuffmanTable {
  readonly maxBits: number;
  readonly counts: Int32Array;
  readonly symbols: Int32Array;
}

function buildHuffman(lengths: Int32Array, numSymbols: number): HuffmanTable {
  const counts = new Int32Array(16);
  let maxBits = 0;
  for (let i = 0; i < numSymbols; i++) {
    const len = lengths[i]!;
    if (len > 0) {
      counts[len]!++;
      if (len > maxBits) maxBits = len;
    }
  }
  const offsets = new Int32Array(16);
  let total = 0;
  for (let b = 1; b <= 15; b++) {
    offsets[b] = total;
    total += counts[b]!;
  }
  const symbols = new Int32Array(Math.max(1, total));
  for (let sym = 0; sym < numSymbols; sym++) {
    const len = lengths[sym]!;
    if (len > 0) {
      symbols[offsets[len]!] = sym;
      offsets[len]!++;
    }
  }
  return { maxBits: Math.max(1, maxBits), counts, symbols };
}

const FIXED_LIT_TABLE = (() => {
  const lens = new Int32Array(288);
  for (let i = 0; i <= 143; i++) lens[i] = 8;
  for (let i = 144; i <= 255; i++) lens[i] = 9;
  for (let i = 256; i <= 279; i++) lens[i] = 7;
  for (let i = 280; i <= 287; i++) lens[i] = 8;
  return buildHuffman(lens, 288);
})();

const FIXED_DIST_TABLE = (() => {
  const lens = new Int32Array(32).fill(5);
  return buildHuffman(lens, 32);
})();

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

export function inflateRawRfc1951(src: Uint8Array, maxOutputBytes: number): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCnt = 0;

  let out = new Uint8Array(Math.min(Math.max(256, src.length * 3), Math.max(256, maxOutputBytes)));
  let outLen = 0;

  const ensureCap = (need: number): void => {
    if (outLen + need > maxOutputBytes) {
      throw new Error(`Workbook ZIP entry exceeds decompressed size limit (${maxOutputBytes} bytes)`);
    }
    if (outLen + need <= out.length) return;
    let nextCap = out.length * 2;
    while (nextCap < outLen + need) nextCap *= 2;
    const grown = new Uint8Array(Math.min(nextCap, maxOutputBytes));
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  const readBits = (n: number): number => {
    while (bitCnt < n) {
      if (bytePos >= src.length) throw new Error("Unexpected EOF in DEFLATE stream");
      bitBuf |= src[bytePos++]! << bitCnt;
      bitCnt += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };

  const decodeSymbol = (tbl: HuffmanTable): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tbl.maxBits; len++) {
      code |= readBits(1);
      const count = tbl.counts[len]!;
      if (code - count < first) {
        return tbl.symbols[index + (code - first)]!;
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman code in DEFLATE stream");
  };

  let isFinal = 0;
  while (!isFinal) {
    isFinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0;
      bitCnt = 0;
      if (bytePos + 4 > src.length) throw new Error("Truncated stored DEFLATE block");
      const len = src[bytePos]! | (src[bytePos + 1]! << 8);
      const nlen = src[bytePos + 2]! | (src[bytePos + 3]! << 8);
      bytePos += 4;
      if (((len ^ 0xffff) & 0xffff) !== nlen) throw new Error("Corrupt stored DEFLATE block length");
      if (bytePos + len > src.length) throw new Error("Truncated stored DEFLATE payload");
      ensureCap(len);
      out.set(src.subarray(bytePos, bytePos + len), outLen);
      outLen += len;
      bytePos += len;
    } else if (btype === 1 || btype === 2) {
      let litTbl = FIXED_LIT_TABLE;
      let distTbl = FIXED_DIST_TABLE;
      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Int32Array(19);
        for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]!] = readBits(3);
        const clTbl = buildHuffman(clLens, 19);
        const allLens = new Int32Array(hlit + hdist);
        let idx = 0;
        while (idx < hlit + hdist) {
          const sym = decodeSymbol(clTbl);
          if (sym < 16) {
            allLens[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new Error("Invalid repeat in dynamic Huffman header");
            const rep = readBits(2) + 3;
            const prev = allLens[idx - 1]!;
            for (let r = 0; r < rep && idx < allLens.length; r++) allLens[idx++] = prev;
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            for (let r = 0; r < rep && idx < allLens.length; r++) allLens[idx++] = 0;
          } else {
            const rep = readBits(7) + 11;
            for (let r = 0; r < rep && idx < allLens.length; r++) allLens[idx++] = 0;
          }
        }
        litTbl = buildHuffman(allLens.subarray(0, hlit), hlit);
        distTbl = buildHuffman(allLens.subarray(hlit), hdist);
      }

      while (true) {
        const sym = decodeSymbol(litTbl);
        if (sym === 256) break;
        if (sym < 256) {
          ensureCap(1);
          out[outLen++] = sym;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) throw new Error("Invalid DEFLATE length symbol");
          const length = LEN_BASE[lenIdx]! + (LEN_EXTRA[lenIdx]! > 0 ? readBits(LEN_EXTRA[lenIdx]!) : 0);
          const distSym = decodeSymbol(distTbl);
          if (distSym < 0 || distSym >= DIST_BASE.length) throw new Error("Invalid DEFLATE distance symbol");
          const dist = DIST_BASE[distSym]! + (DIST_EXTRA[distSym]! > 0 ? readBits(DIST_EXTRA[distSym]!) : 0);
          if (dist > outLen) throw new Error("DEFLATE back-reference before start of buffer");
          ensureCap(length);
          for (let i = 0; i < length; i++) {
            out[outLen] = out[outLen - dist]!;
            outLen++;
          }
        }
      }
    } else {
      throw new Error("Invalid DEFLATE block type 3");
    }
  }
  return out.subarray(0, outLen);
}

// ── ZIP Archive Reader & Lossless In-Place Writer ──

export interface ZipEntryRecord {
  readonly name: string;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedBytes: Uint8Array;
  readonly uncompressedSize: number;
  readonly generalPurposeFlag: number;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly externalAttrs: number;
  data?: Uint8Array;
}

export interface ZipLimitOptions {
  readonly maxCompressedBytes?: number;
  readonly maxMemberBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxEntries?: number;
  readonly forbidVba?: boolean;
}

const utf8Decoder = new TextDecoder("utf-8");
const utf8Encoder = new TextEncoder();

function readU16(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}

function readU32(buf: Uint8Array, off: number): number {
  return (
    (buf[off]! |
      (buf[off + 1]! << 8) |
      (buf[off + 2]! << 16) |
      (buf[off + 3]! << 24)) >>>
    0
  );
}

function writeU16(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
}

function writeU32(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

export function readZipArchive(
  archiveBytes: Uint8Array,
  limits?: ZipLimitOptions
): ZipEntryRecord[] {
  const maxCompressed = limits?.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES;
  const maxMember = limits?.maxMemberBytes ?? DEFAULT_MAX_MEMBER_BYTES;
  const maxTotal = limits?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxEntries = limits?.maxEntries ?? DEFAULT_MAX_ENTRIES;

  if (archiveBytes.byteLength > maxCompressed) {
    throw new Error(`Archive exceeds maximum compressed size (${maxCompressed} bytes)`);
  }
  if (archiveBytes.byteLength < 22) {
    throw new Error("Invalid ZIP archive (too short)");
  }

  let eocdOffset = -1;
  const minSearch = Math.max(0, archiveBytes.byteLength - 65557);
  for (let i = archiveBytes.byteLength - 22; i >= minSearch; i--) {
    if (readU32(archiveBytes, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive (End of Central Directory not found)");
  }

  const totalEntries = readU16(archiveBytes, eocdOffset + 10);
  if (totalEntries > maxEntries) {
    throw new Error(`Archive contains ${totalEntries} files, exceeding limit of ${maxEntries}`);
  }
  const cdSize = readU32(archiveBytes, eocdOffset + 12);
  const cdOffset = readU32(archiveBytes, eocdOffset + 16);
  if (cdOffset + cdSize > archiveBytes.byteLength) {
    throw new Error("Corrupt ZIP Central Directory bounds");
  }

  const entries: ZipEntryRecord[] = [];
  let cursor = cdOffset;
  let runningUncompressedTotal = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > archiveBytes.byteLength || readU32(archiveBytes, cursor) !== 0x02014b50) {
      throw new Error("Corrupt ZIP Central Directory file header");
    }
    const gpFlag = readU16(archiveBytes, cursor + 8);
    const method = readU16(archiveBytes, cursor + 10);
    const dosTime = readU16(archiveBytes, cursor + 12);
    const dosDate = readU16(archiveBytes, cursor + 14);
    const crc32 = readU32(archiveBytes, cursor + 16);
    const compSize = readU32(archiveBytes, cursor + 20);
    const uncompSize = readU32(archiveBytes, cursor + 24);
    const nameLen = readU16(archiveBytes, cursor + 28);
    const extraLen = readU16(archiveBytes, cursor + 30);
    const commentLen = readU16(archiveBytes, cursor + 32);
    const externalAttrs = readU32(archiveBytes, cursor + 38);
    const localHeaderOffset = readU32(archiveBytes, cursor + 42);

    const name = utf8Decoder.decode(archiveBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (name.includes("..") || name.startsWith("/")) {
      throw new Error(`Unsafe ZIP entry path '${name}'`);
    }
    if (limits?.forbidVba && /vbaProject\.bin$/i.test(name)) {
      throw new Error("Active macro content (vbaProject.bin) is forbidden by workbook import policy");
    }

    if (
      localHeaderOffset + 30 > archiveBytes.byteLength ||
      readU32(archiveBytes, localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Corrupt ZIP local header for '${name}'`);
    }
    const localNameLen = readU16(archiveBytes, localHeaderOffset + 26);
    const localExtraLen = readU16(archiveBytes, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > archiveBytes.byteLength) {
      throw new Error(`Truncated ZIP entry payload for '${name}'`);
    }

    const compressedBytes = archiveBytes.subarray(dataStart, dataEnd);
    let data: Uint8Array | undefined;

    // Decompress XML / rels eagerly to enforce anti-Zip-Bomb & anti-XXE bounds!
    if (/\.(xml|rels)$/i.test(name)) {
      const remainingBudget = Math.min(maxMember, maxTotal - runningUncompressedTotal);
      if (remainingBudget <= 0) {
        throw new Error(`Archive exceeds total decompressed size limit (${maxTotal} bytes)`);
      }
      if (method === 0) {
        if (compressedBytes.byteLength > remainingBudget) {
          throw new Error(`Entry '${name}' exceeds decompressed size limit`);
        }
        data = new Uint8Array(compressedBytes);
      } else if (method === 8) {
        data = inflateRawRfc1951(compressedBytes, remainingBudget);
      } else {
        throw new Error(`Unsupported ZIP compression method ${method} on '${name}'`);
      }
      runningUncompressedTotal += data.byteLength;
      const xmlPreview = utf8Decoder.decode(data);
      if (/<!DOCTYPE|<!ENTITY/i.test(xmlPreview)) {
        throw new Error(`XML DTD / external entity declaration forbidden in '${name}'`);
      }
    }

    entries.push({
      name,
      compressionMethod: method,
      crc32,
      compressedBytes,
      uncompressedSize: data ? data.byteLength : uncompSize,
      generalPurposeFlag: gpFlag,
      dosTime,
      dosDate,
      externalAttrs,
      ...(data ? { data } : {})
    });
  }

  return entries;
}

export function writeZipArchive(
  entries: readonly {
    readonly name: string;
    readonly original?: ZipEntryRecord;
    readonly modifiedData?: Uint8Array;
  }[],
  deflateFn?: (raw: Uint8Array) => Uint8Array
): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let localOffset = 0;

  for (const item of entries) {
    const nameBytes = utf8Encoder.encode(item.name);
    let method: number;
    let crc: number;
    let compBytes: Uint8Array;
    let uncompSize: number;
    const dosTime = item.original?.dosTime ?? 0;
    const dosDate = item.original?.dosDate ?? 0x5921;
    const extAttrs = item.original?.externalAttrs ?? 0;
    // Clear bit 3 (data descriptor) since we always write exact CRC & sizes in the local header
    const gpFlag = ((item.original?.generalPurposeFlag ?? 0) & ~0x0008) | 0x0800;

    if (item.modifiedData !== undefined) {
      uncompSize = item.modifiedData.byteLength;
      crc = computeCrc32(item.modifiedData);
      if (deflateFn && uncompSize > 64) {
        method = 8;
        compBytes = deflateFn(item.modifiedData);
      } else {
        method = 0;
        compBytes = item.modifiedData;
      }
    } else if (item.original) {
      method = item.original.compressionMethod;
      crc = item.original.crc32;
      compBytes = item.original.compressedBytes;
      uncompSize = item.original.uncompressedSize;
    } else {
      throw new Error(`ZIP entry '${item.name}' has neither original nor modified data`);
    }

    const localHeader = new Uint8Array(30 + nameBytes.length + compBytes.length);
    writeU32(localHeader, 0, 0x04034b50);
    writeU16(localHeader, 4, 20);
    writeU16(localHeader, 6, gpFlag);
    writeU16(localHeader, 8, method);
    writeU16(localHeader, 10, dosTime);
    writeU16(localHeader, 12, dosDate);
    writeU32(localHeader, 14, crc);
    writeU32(localHeader, 18, compBytes.length);
    writeU32(localHeader, 22, uncompSize);
    writeU16(localHeader, 26, nameBytes.length);
    writeU16(localHeader, 28, 0);
    localHeader.set(nameBytes, 30);
    localHeader.set(compBytes, 30 + nameBytes.length);
    localChunks.push(localHeader);

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    writeU32(cdHeader, 0, 0x02014b50);
    writeU16(cdHeader, 4, 20);
    writeU16(cdHeader, 6, 20);
    writeU16(cdHeader, 8, gpFlag);
    writeU16(cdHeader, 10, method);
    writeU16(cdHeader, 12, dosTime);
    writeU16(cdHeader, 14, dosDate);
    writeU32(cdHeader, 16, crc);
    writeU32(cdHeader, 20, compBytes.length);
    writeU32(cdHeader, 24, uncompSize);
    writeU16(cdHeader, 28, nameBytes.length);
    writeU16(cdHeader, 30, 0);
    writeU16(cdHeader, 32, 0);
    writeU16(cdHeader, 34, 0);
    writeU16(cdHeader, 36, 0);
    writeU32(cdHeader, 38, extAttrs);
    writeU32(cdHeader, 42, localOffset);
    cdHeader.set(nameBytes, 46);
    cdChunks.push(cdHeader);

    localOffset += localHeader.byteLength;
  }

  const cdSize = cdChunks.reduce((acc, c) => acc + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  writeU32(eocd, 0, 0x06054b50);
  writeU16(eocd, 4, 0);
  writeU16(eocd, 6, 0);
  writeU16(eocd, 8, entries.length);
  writeU16(eocd, 10, entries.length);
  writeU32(eocd, 12, cdSize);
  writeU32(eocd, 16, localOffset);
  writeU16(eocd, 20, 0);

  const out = new Uint8Array(localOffset + cdSize + 22);
  let pos = 0;
  for (const c of localChunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  for (const c of cdChunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

// ── OpenXML Spreadsheet Coordinate & XML Utilities ──

export function columnLettersToNumber(letters: string): number {
  const upper = letters.trim().toUpperCase();
  if (!/^[A-Z]+$/.test(upper)) throw new Error(`Invalid spreadsheet column '${letters}'`);
  let n = 0;
  for (let i = 0; i < upper.length; i++) {
    n = n * 26 + (upper.charCodeAt(i) - 64);
  }
  return n;
}

export function columnNumberToLetters(colNum: number): string {
  let n = Math.trunc(colNum);
  if (n < 1) return "A";
  let out = "";
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function escapeOpenXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function unescapeOpenXmlText(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const ROW_REGEX = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
const CELL_REGEX = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

function getXmlAttr(attrs: string, attrName: string): string | undefined {
  return new RegExp(`\\b${attrName}="([^"]*)"`).exec(attrs)?.[1];
}

function splitCellAddress(address: string): { readonly column: string; readonly row: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(address);
  if (!m) throw new Error(`Invalid spreadsheet cell address '${address}'`);
  return { column: m[1]!, row: Number(m[2]) };
}

export function readOpenXmlSharedStrings(xml: string): string[] {
  if (!xml) return [];
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((item) =>
    unescapeOpenXmlText(
      [...item[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]!).join("")
    )
  );
}

export function readOpenXmlUnlockedStyles(stylesXml: string): Set<string> {
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? "";
  const unlocked = new Set<string>();
  [...cellXfs.matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)].forEach((xf, idx) => {
    if (/<protection\b[^>]*\blocked="0"/.test(xf[0])) {
      unlocked.add(String(idx));
    }
  });
  return unlocked;
}

function readOpenXmlDateStyleSet(stylesXml: string): Set<string> {
  const customDateFmtIds = new Set<number>();
  const numFmts = /<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/.exec(stylesXml)?.[1] ?? "";
  for (const m of numFmts.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const id = Number(getXmlAttr(m[1]!, "numFmtId") ?? "-1");
    const code = (getXmlAttr(m[1]!, "formatCode") ?? "").replace(/\[[^\]]*\]/g, "");
    if (id >= 0 && /[dmy]/i.test(code) && !/[#0]/.test(code)) {
      customDateFmtIds.add(id);
    }
  }
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? "";
  const dateStyles = new Set<string>();
  [...cellXfs.matchAll(/<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g)].forEach((xf, idx) => {
    const fmtId = Number(getXmlAttr(xf[1]!, "numFmtId") ?? "0");
    const applyNum = getXmlAttr(xf[1]!, "applyNumberFormat");
    if (applyNum === "0") return;
    if ((fmtId >= 14 && fmtId <= 22) || (fmtId >= 45 && fmtId <= 47) || customDateFmtIds.has(fmtId)) {
      dateStyles.add(String(idx));
    }
  });
  return dateStyles;
}

function excelSerialToIsoDate(serial: number): string {
  const utcDays = Math.floor(serial) - 25569;
  const d = new Date(utcDays * 86_400_000);
  if (!Number.isFinite(d.getTime())) return String(serial);
  return d.toISOString().slice(0, 10);
}

function resolveWorkbookSheets(entriesByName: ReadonlyMap<string, ZipEntryRecord>): {
  readonly sheetOrder: string[];
  readonly pathBySheetName: Map<string, string>;
} {
  const wbEntry = entriesByName.get("xl/workbook.xml");
  const relEntry = entriesByName.get("xl/_rels/workbook.xml.rels");
  if (!wbEntry?.data || !relEntry?.data) {
    throw new Error("Workbook is missing xl/workbook.xml or xl/_rels/workbook.xml.rels");
  }
  const wbXml = utf8Decoder.decode(wbEntry.data);
  const relXml = utf8Decoder.decode(relEntry.data);

  const relTargets = new Map<string, string>();
  for (const r of relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = getXmlAttr(r[1]!, "Id") ?? "";
    const target = getXmlAttr(r[1]!, "Target") ?? "";
    if (id && target) {
      const normalized = target.startsWith("/")
        ? target.slice(1)
        : target.startsWith("xl/")
          ? target
          : `xl/${target.replace(/^\.\//, "")}`;
      relTargets.set(id, normalized);
    }
  }

  const sheetOrder: string[] = [];
  const pathBySheetName = new Map<string, string>();
  for (const s of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = unescapeOpenXmlText(getXmlAttr(s[1]!, "name") ?? "");
    const rId =
      getXmlAttr(s[1]!, "r:id") ??
      /\b[A-Za-z0-9_]+:id="([^"]*)"/.exec(s[1]!)?.[1] ??
      "";
    const path = relTargets.get(rId);
    if (name && path) {
      sheetOrder.push(name);
      pathBySheetName.set(name, path);
    }
  }
  return { sheetOrder, pathBySheetName };
}

export function readOpenXmlWorksheetCells(
  sheetXml: string,
  sharedStrings: readonly string[],
  options?: {
    readonly maxRow?: number;
    readonly maxColumn?: number;
    readonly dateStyleSet?: ReadonlySet<string>;
    readonly formatDatesAsIso?: boolean;
  }
): Map<string, string | number> {
  const maxRow = options?.maxRow ?? DEFAULT_MAX_ROW;
  const maxCol = options?.maxColumn ?? DEFAULT_MAX_COL;
  const cells = new Map<string, string | number>();

  for (const rowMatch of sheetXml.matchAll(ROW_REGEX)) {
    const rowAttrs = rowMatch[1] ?? "";
    const explicitRow = Number(getXmlAttr(rowAttrs, "r") ?? "0");
    if (explicitRow > maxRow) {
      throw new Error(`Worksheet row ${explicitRow} exceeds sparse coordinate limit (${maxRow})`);
    }
    const rowBody = rowMatch[2] ?? "";
    let autoCol = 0;
    for (const cellMatch of rowBody.matchAll(CELL_REGEX)) {
      autoCol += 1;
      const cellAttrs = cellMatch[1] ?? "";
      const inner = cellMatch[2] ?? "";
      const rawAddr = getXmlAttr(cellAttrs, "r");
      const addr =
        rawAddr && /^[A-Z]+\d+$/.test(rawAddr)
          ? rawAddr
          : `${columnNumberToLetters(autoCol)}${explicitRow || 1}`;
      const { column, row } = splitCellAddress(addr);
      const colNum = columnLettersToNumber(column);
      if (row > maxRow || colNum > maxCol) {
        throw new Error(`Worksheet cell '${addr}' exceeds coordinate bounds (${maxCol}x${maxRow})`);
      }
      autoCol = colNum;

      const tAttr = getXmlAttr(cellAttrs, "t");
      const sAttr = getXmlAttr(cellAttrs, "s");
      const vText = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];

      if (tAttr === "inlineStr") {
        const inlineVal = unescapeOpenXmlText(
          [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]!).join("")
        );
        cells.set(addr, inlineVal);
      } else if (vText === undefined) {
        continue;
      } else if (tAttr === "s") {
        cells.set(addr, sharedStrings[Number(vText)] ?? "");
      } else if (tAttr === "str" || tAttr === "e") {
        cells.set(addr, unescapeOpenXmlText(vText));
      } else if (tAttr === "b") {
        cells.set(addr, vText === "1" || vText.toLowerCase() === "true" ? "true" : "false");
      } else {
        const num = Number(vText);
        if (
          options?.formatDatesAsIso &&
          sAttr &&
          options.dateStyleSet?.has(sAttr) &&
          Number.isFinite(num) &&
          num > 1000 &&
          num < 100000
        ) {
          cells.set(addr, excelSerialToIsoDate(num));
        } else {
          cells.set(addr, Number.isFinite(num) ? num : unescapeOpenXmlText(vText));
        }
      }
    }
  }
  return cells;
}

// ── Inbound Generic Tabular XLSX Parser & Workbook Inspector ──

export function parseOpenXmlWorkbookTables(
  input: Uint8Array | string,
  options?: {
    readonly forbidVba?: boolean;
    readonly maxRow?: number;
    readonly maxColumn?: number;
  }
): JsonObj {
  try {
    const bytes = typeof input === "string" ? decodeBase64ToBytes(input) : input;
    const entries = readZipArchive(bytes, {
      forbidVba: options?.forbidVba !== false
    });
    const byName = new Map(entries.map((e) => [e.name, e]));
    const { sheetOrder, pathBySheetName } = resolveWorkbookSheets(byName);
    const sharedStrings = readOpenXmlSharedStrings(
      byName.get("xl/sharedStrings.xml")?.data
        ? utf8Decoder.decode(byName.get("xl/sharedStrings.xml")!.data!)
        : ""
    );
    const dateStyleSet = readOpenXmlDateStyleSet(
      byName.get("xl/styles.xml")?.data
        ? utf8Decoder.decode(byName.get("xl/styles.xml")!.data!)
        : ""
    );

    const sheetsOut: Record<string, JsonObj> = {};
    for (const sheetName of sheetOrder) {
      const path = pathBySheetName.get(sheetName)!;
      const sheetEntry = byName.get(path);
      if (!sheetEntry?.data) continue;
      const cellMap = readOpenXmlWorksheetCells(
        utf8Decoder.decode(sheetEntry.data),
        sharedStrings,
        {
          maxRow: options?.maxRow,
          maxColumn: options?.maxColumn,
          dateStyleSet,
          formatDatesAsIso: true
        }
      );

      const rowsByNum = new Map<number, Map<number, string>>();
      let maxColSeen = 0;
      for (const [addr, val] of cellMap.entries()) {
        const { column, row } = splitCellAddress(addr);
        const colIdx = columnLettersToNumber(column);
        if (colIdx > maxColSeen) maxColSeen = colIdx;
        let rowBucket = rowsByNum.get(row);
        if (!rowBucket) {
          rowBucket = new Map();
          rowsByNum.set(row, rowBucket);
        }
        rowBucket.set(colIdx, String(val));
      }

      const sortedRowNums = [...rowsByNum.keys()].sort((a, b) => a - b);
      if (sortedRowNums.length === 0) {
        sheetsOut[sheetName] = { headers: [], rows: [], rawRows: [] };
        continue;
      }

      let headerRowNum = sortedRowNums[0]!;
      if (maxColSeen >= 2) {
        for (const candidateRow of sortedRowNums.slice(0, 10)) {
          const b = rowsByNum.get(candidateRow)!;
          let nonEmptyCols = 0;
          for (const v of b.values()) {
            if (v.trim() !== "") nonEmptyCols += 1;
          }
          if (nonEmptyCols >= 2) {
            headerRowNum = candidateRow;
            break;
          }
        }
      }
      const headerBucket = rowsByNum.get(headerRowNum)!;
      const headers: string[] = [];
      for (let c = 1; c <= maxColSeen; c++) {
        headers.push((headerBucket.get(c) ?? "").trim());
      }
      while (headers.length > 0 && headers[headers.length - 1] === "") {
        headers.pop();
      }

      const rows: JsonObj[] = [];
      const rawRows: string[][] = [];
      for (const rNum of sortedRowNums) {
        const bucket = rowsByNum.get(rNum)!;
        const rawLine: string[] = [];
        for (let c = 1; c <= maxColSeen; c++) {
          rawLine.push(bucket.get(c) ?? "");
        }
        rawRows.push(rawLine);
        if (rNum <= headerRowNum) continue;

        const values: Record<string, string> = {};
        let nonEmpty = false;
        for (let i = 0; i < headers.length; i++) {
          const h = headers[i]!;
          const cellStr = (bucket.get(i + 1) ?? "").trim();
          if (cellStr !== "") nonEmpty = true;
          if (h) values[h] = cellStr;
        }
        if (nonEmpty) {
          rows.push({ lineNumber: rNum, values });
        }
      }

      sheetsOut[sheetName] = { headers, rows, rawRows };
    }

    return {
      ok: true,
      sheetOrder,
      sheets: sheetsOut
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      sheetOrder: [],
      sheets: {}
    };
  }
}

export function inspectOpenXmlWorkbook(
  input: Uint8Array | string,
  options?: {
    readonly forbidVba?: boolean;
    readonly includeSheets?: readonly string[];
  }
): JsonObj {
  try {
    const bytes = typeof input === "string" ? decodeBase64ToBytes(input) : input;
    const entries = readZipArchive(bytes, {
      forbidVba: options?.forbidVba === true
    });
    const byName = new Map(entries.map((e) => [e.name, e]));
    const hasVbaProject = entries.some((e) => /vbaProject\.bin$/i.test(e.name));
    const { sheetOrder, pathBySheetName } = resolveWorkbookSheets(byName);
    const sharedStrings = readOpenXmlSharedStrings(
      byName.get("xl/sharedStrings.xml")?.data
        ? utf8Decoder.decode(byName.get("xl/sharedStrings.xml")!.data!)
        : ""
    );

    let detectedVersion: string | null = null;
    for (const s of sharedStrings) {
      const m = /Version\s+(\d+\.\d+)/.exec(s);
      if (m) {
        detectedVersion = m[1]!;
        break;
      }
    }

    const filterSet =
      options?.includeSheets && options.includeSheets.length > 0
        ? new Set(options.includeSheets)
        : undefined;

    const sheets: Record<string, Record<string, string | number>> = {};
    for (const sheetName of sheetOrder) {
      if (filterSet && !filterSet.has(sheetName)) continue;
      const path = pathBySheetName.get(sheetName)!;
      const entry = byName.get(path);
      if (!entry?.data) continue;
      const cellMap = readOpenXmlWorksheetCells(utf8Decoder.decode(entry.data), sharedStrings);
      sheets[sheetName] = Object.fromEntries(cellMap.entries());
    }

    return {
      ok: true,
      hasVbaProject,
      version: detectedVersion,
      sheetOrder,
      sheets
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      hasVbaProject: false,
      version: null,
      sheetOrder: [],
      sheets: {}
    };
  }
}

// ── Outbound In-Place OpenXML (.xlsm / .xlsx) Form-Template Patcher ──

export class WorkbookTemplatePatchError extends Error {
  constructor(
    message: string,
    public readonly refusedCells: readonly string[] = []
  ) {
    super(message);
    this.name = "WorkbookTemplatePatchError";
  }
}

export interface OpenXmlWorkbookPatchSpec {
  readonly sheets: Readonly<Record<string, Readonly<Record<string, string | number>>>>;
  readonly forceCells?: Readonly<Record<string, readonly string[]>>;
  readonly unlockedOnly?: boolean;
  readonly forbidFormulaOverwrite?: boolean;
  readonly fullCalcOnLoad?: boolean;
  readonly formulaSafeStrings?: boolean;
}

function sanitizeFormulaString(text: string, safe: boolean): string {
  if (!safe) return text;
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function renderPatchedCellXml(
  address: string,
  style: string | undefined,
  value: string | number,
  formulaSafeStrings: boolean
): string {
  const s = style ? ` s="${style}"` : "";
  if (typeof value === "number") {
    return `<c r="${address}"${s}><v>${value}</v></c>`;
  }
  const safeVal = sanitizeFormulaString(value, formulaSafeStrings);
  return `<c r="${address}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeOpenXmlText(safeVal)}</t></is></c>`;
}

export function patchOpenXmlWorksheetXml(
  sheetXml: string,
  cells: ReadonlyMap<string, string | number>,
  options?: {
    readonly unlockedStyles?: ReadonlySet<string>;
    readonly forceCells?: ReadonlySet<string>;
    readonly forbidFormulaOverwrite?: boolean;
    readonly allowCreateMissingCells?: boolean;
    readonly formulaSafeStrings?: boolean;
  }
): {
  readonly xml: string;
  readonly written: string[];
  readonly formulaCells: string[];
  readonly lockedCells: string[];
} {
  const force = options?.forceCells ?? new Set<string>();
  const forbidFormula = options?.forbidFormulaOverwrite !== false;
  const formulaSafe = options?.formulaSafeStrings !== false;
  const allowCreate = options?.allowCreateMissingCells === true;

  const byRow = new Map<number, Map<string, string | number>>();
  for (const [address, value] of cells.entries()) {
    if (value === "" || value === undefined || value === null) continue;
    const { row } = splitCellAddress(address);
    let rowMap = byRow.get(row);
    if (!rowMap) {
      rowMap = new Map();
      byRow.set(row, rowMap);
    }
    rowMap.set(address, value);
  }

  const written: string[] = [];
  const formulaCells: string[] = [];
  const lockedCells: string[] = [];

  const patchedXml = sheetXml.replace(
    ROW_REGEX,
    (whole: string, attributes: string, content: string | undefined) => {
      const rowNum = Number(getXmlAttr(attributes, "r") ?? "0");
      const targets = byRow.get(rowNum);
      if (!targets) return whole;
      byRow.delete(rowNum);

      const pending = new Map(targets);
      const pieces: { column: number; xml: string }[] = [];

      for (const match of (content ?? "").matchAll(CELL_REGEX)) {
        const address = getXmlAttr(match[1] ?? "", "r") ?? "";
        const value = pending.get(address);
        let xml = match[0];
        if (value !== undefined) {
          pending.delete(address);
          const style = getXmlAttr(match[1] ?? "", "s");
          const hasFormula = (match[2] ?? "").includes("<f");
          if (forbidFormula && hasFormula && !force.has(address)) {
            formulaCells.push(address);
          } else if (
            options?.unlockedStyles &&
            !options.unlockedStyles.has(style ?? "") &&
            !force.has(address)
          ) {
            lockedCells.push(address);
          } else {
            xml = renderPatchedCellXml(address, style, value, formulaSafe);
            written.push(address);
          }
        }
        if (address) {
          pieces.push({ column: columnLettersToNumber(splitCellAddress(address).column), xml });
        }
      }

      for (const [address, value] of pending.entries()) {
        if (!options?.unlockedStyles && (allowCreate || force.has(address))) {
          pieces.push({
            column: columnLettersToNumber(splitCellAddress(address).column),
            xml: renderPatchedCellXml(address, undefined, value, formulaSafe)
          });
          written.push(address);
        } else if (force.has(address)) {
          pieces.push({
            column: columnLettersToNumber(splitCellAddress(address).column),
            xml: renderPatchedCellXml(address, undefined, value, formulaSafe)
          });
          written.push(address);
        } else {
          lockedCells.push(address);
        }
      }

      pieces.sort((a, b) => a.column - b.column);
      return `<row${attributes}>${pieces.map((p) => p.xml).join("")}</row>`;
    }
  );

  for (const remaining of byRow.values()) {
    lockedCells.push(...remaining.keys());
  }

  return {
    xml: patchedXml,
    written,
    formulaCells,
    lockedCells
  };
}

export function patchOpenXmlWorkbook(
  templateBytes: Uint8Array,
  spec: OpenXmlWorkbookPatchSpec,
  deflateFn?: (raw: Uint8Array) => Uint8Array
): {
  readonly bytes: Uint8Array;
  readonly writtenBySheet: Record<string, string[]>;
} {
  const entries = readZipArchive(templateBytes, { forbidVba: false });
  const byName = new Map(entries.map((e) => [e.name, e]));
  const { sheetOrder, pathBySheetName } = resolveWorkbookSheets(byName);

  const unlockedStyles = spec.unlockedOnly
    ? readOpenXmlUnlockedStyles(
        byName.get("xl/styles.xml")?.data
          ? utf8Decoder.decode(byName.get("xl/styles.xml")!.data!)
          : ""
      )
    : undefined;

  const modifiedByZipPath = new Map<string, Uint8Array>();
  const writtenBySheet: Record<string, string[]> = {};
  const refused: string[] = [];

  for (const [rawSheetKey, rawCellsObj] of Object.entries(spec.sheets ?? {})) {
    const resolvedSheetName =
      rawSheetKey === "$first" ? (sheetOrder[0] ?? "") : rawSheetKey;
    const sheetZipPath = pathBySheetName.get(resolvedSheetName);
    if (!sheetZipPath) {
      throw new WorkbookTemplatePatchError(
        `Workbook template does not contain worksheet '${rawSheetKey}' (available: ${sheetOrder.join(", ")})`
      );
    }
    const entry = byName.get(sheetZipPath);
    if (!entry?.data) {
      throw new WorkbookTemplatePatchError(`Worksheet entry '${sheetZipPath}' could not be read`);
    }

    const cellMap = new Map<string, string | number>();
    for (const [addr, val] of Object.entries(rawCellsObj ?? {})) {
      if (typeof val === "number" || typeof val === "string") {
        cellMap.set(addr, val);
      }
    }
    const forceList =
      spec.forceCells?.[rawSheetKey] ?? spec.forceCells?.[resolvedSheetName] ?? [];

    const outcome = patchOpenXmlWorksheetXml(utf8Decoder.decode(entry.data), cellMap, {
      unlockedStyles,
      forceCells: new Set(forceList),
      forbidFormulaOverwrite: spec.forbidFormulaOverwrite !== false,
      allowCreateMissingCells: !spec.unlockedOnly,
      formulaSafeStrings: spec.formulaSafeStrings !== false
    });

    for (const fAddr of outcome.formulaCells) {
      refused.push(`${resolvedSheetName}!${fAddr} (formula)`);
    }
    for (const lAddr of outcome.lockedCells) {
      refused.push(`${resolvedSheetName}!${lAddr} (locked)`);
    }

    modifiedByZipPath.set(sheetZipPath, utf8Encoder.encode(outcome.xml));
    writtenBySheet[resolvedSheetName] = outcome.written;
  }

  if (refused.length > 0) {
    throw new WorkbookTemplatePatchError(
      `Workbook template protection refused writing to non-input cell(s): ${refused.join(", ")}`,
      refused
    );
  }

  if (spec.fullCalcOnLoad !== false) {
    const wbEntry = byName.get("xl/workbook.xml");
    if (wbEntry?.data) {
      const wbXml = utf8Decoder.decode(wbEntry.data);
      const updatedWbXml = /<calcPr\b/.test(wbXml)
        ? /fullCalcOnLoad=/.test(wbXml)
          ? wbXml.replace(/fullCalcOnLoad="[^"]*"/, 'fullCalcOnLoad="1"')
          : wbXml.replace(/<calcPr\b/, '<calcPr fullCalcOnLoad="1"')
        : wbXml.replace("</workbook>", '<calcPr fullCalcOnLoad="1"/></workbook>');
      modifiedByZipPath.set("xl/workbook.xml", utf8Encoder.encode(updatedWbXml));
    }
  }

  const outBytes = writeZipArchive(
    entries.map((orig) => ({
      name: orig.name,
      original: orig,
      ...(modifiedByZipPath.has(orig.name)
        ? { modifiedData: modifiedByZipPath.get(orig.name)! }
        : {})
    })),
    deflateFn
  );

  return {
    bytes: outBytes,
    writtenBySheet
  };
}
