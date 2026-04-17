/* eslint-disable func-style -- box parsers are mutually recursive, need hoisting */
/**
 * MP4 remuxer — combines separate video-only and audio-only MP4 files.
 *
 * Handles both standard MP4 and fragmented MP4 (fMP4) from Bilibili DASH.
 *
 * For fMP4 the key steps beyond standard MP4 are:
 *   - Add audio's trex to the merged moov's mvex box
 *   - Fix track_id in every audio moof → traf → tfhd
 *   - Skip sidx boxes (byte offsets become invalid after reordering)
 */

function readU32(d: Uint8Array, o: number): number {
  return ((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0;
}
function writeU32(d: Uint8Array, o: number, v: number) {
  d[o] = (v >>> 24) & 0xff;
  d[o + 1] = (v >>> 16) & 0xff;
  d[o + 2] = (v >>> 8) & 0xff;
  d[o + 3] = v & 0xff;
}
function readU64(d: Uint8Array, o: number): number {
  return readU32(d, o) * 0x1_0000_0000 + readU32(d, o + 4);
}

interface Box {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

function parseBoxes(data: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size = readU32(data, pos);
    const type = String.fromCharCode(data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]);
    let boxSize = size,
      headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      boxSize = readU64(data, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      boxSize = end - pos;
    }
    if (boxSize < headerSize || pos + boxSize > end) break;
    boxes.push({ type, offset: pos, size: boxSize, headerSize });
    pos += boxSize;
  }
  return boxes;
}

function findBox(data: Uint8Array, start: number, end: number, type: string): Box | null {
  return parseBoxes(data, start, end).find(b => b.type === type) ?? null;
}

// ---- stco / co64 ----

function findChunkOffsetBox(data: Uint8Array, trakOff: number, trakSize: number) {
  const end = trakOff + trakSize;
  const mdia = findBox(data, trakOff + 8, end, 'mdia');
  if (!mdia) return null;
  const minf = findBox(data, mdia.offset + mdia.headerSize, mdia.offset + mdia.size, 'minf');
  if (!minf) return null;
  const stbl = findBox(data, minf.offset + minf.headerSize, minf.offset + minf.size, 'stbl');
  if (!stbl) return null;
  const co64 = findBox(data, stbl.offset + stbl.headerSize, stbl.offset + stbl.size, 'co64');
  if (co64) return { offset: co64.offset, is64: true };
  const stco = findBox(data, stbl.offset + stbl.headerSize, stbl.offset + stbl.size, 'stco');
  if (stco) return { offset: stco.offset, is64: false };
  return null;
}

function adjustChunkOffsets(data: Uint8Array, boxOff: number, is64: boolean, delta: number) {
  const n = readU32(data, boxOff + 12);
  if (n === 0) return;
  if (is64) {
    for (let i = 0; i < n; i++) {
      const p = boxOff + 16 + i * 8;
      const v = readU64(data, p) + delta;
      writeU32(data, p, (v / 0x1_0000_0000) >>> 0);
      writeU32(data, p + 4, v >>> 0);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const p = boxOff + 16 + i * 4;
      writeU32(data, p, readU32(data, p) + delta);
    }
  }
}

// ---- Track ID fixups ----

function fixMvhd(data: Uint8Array, s: number, e: number, nextId: number) {
  const b = findBox(data, s, e, 'mvhd');
  if (!b) return;
  writeU32(data, b.offset + (data[b.offset + 8] === 1 ? 116 : 104), nextId);
}
function fixTkhd(data: Uint8Array, trakOff: number, trakSize: number, id: number) {
  const b = findBox(data, trakOff + 8, trakOff + trakSize, 'tkhd');
  if (!b) return;
  writeU32(data, b.offset + (data[b.offset + 8] === 1 ? 28 : 20), id);
}
function fixMoofTrackId(data: Uint8Array, moofOff: number, moofSize: number, id: number) {
  const traf = findBox(data, moofOff + 8, moofOff + moofSize, 'traf');
  if (!traf) return;
  const tfhd = findBox(data, traf.offset + 8, traf.offset + traf.size, 'tfhd');
  if (!tfhd) return;
  writeU32(data, tfhd.offset + 12, id);
}

// ==================== Main ====================

export function remuxMp4(videoData: Uint8Array, audioData: Uint8Array): Uint8Array {
  const vAll = parseBoxes(videoData, 0, videoData.length);
  const aAll = parseBoxes(audioData, 0, audioData.length);

  const vFtyp = vAll.find(b => b.type === 'ftyp');
  const vMoov = vAll.find(b => b.type === 'moov');
  const aMoov = aAll.find(b => b.type === 'moov');
  if (!vFtyp || !vMoov || !aMoov) throw new Error('Missing ftyp/moov');

  // ---- Parse moov children ----
  const vKids = parseBoxes(videoData, vMoov.offset + vMoov.headerSize, vMoov.offset + vMoov.size);
  const aKids = parseBoxes(audioData, aMoov.offset + aMoov.headerSize, aMoov.offset + aMoov.size);

  const aTrak = aKids.find(b => b.type === 'trak');
  if (!aTrak) throw new Error('No audio trak');
  const aTrakBytes = audioData.slice(aTrak.offset, aTrak.offset + aTrak.size);

  // Extract audio trex from audio mvex (for fMP4)
  let aTrexBytes: Uint8Array | null = null;
  const aMvex = aKids.find(b => b.type === 'mvex');
  if (aMvex) {
    const trex = findBox(audioData, aMvex.offset + aMvex.headerSize, aMvex.offset + aMvex.size, 'trex');
    if (trex) {
      aTrexBytes = audioData.slice(trex.offset, trex.offset + trex.size);
      writeU32(aTrexBytes, 12, 2); // track_id = 2
    }
  }

  // ---- Calculate merged moov size ----
  let moovContent = 0;
  for (const c of vKids) {
    if (c.type === 'mvex' && aTrexBytes) {
      moovContent += c.size + aTrexBytes.length; // expanded mvex
    } else {
      moovContent += c.size;
    }
  }
  moovContent += aTrakBytes.length;

  const mergedMoovSize = 8 + moovContent;
  const mergedMoov = new Uint8Array(mergedMoovSize);
  writeU32(mergedMoov, 0, mergedMoovSize);
  mergedMoov[4] = 0x6d;
  mergedMoov[5] = 0x6f;
  mergedMoov[6] = 0x6f;
  mergedMoov[7] = 0x76;

  let wp = 8;
  for (const c of vKids) {
    if (c.type === 'mvex' && aTrexBytes) {
      // Write expanded mvex: original content + audio trex
      const newMvexSize = c.size + aTrexBytes.length;
      writeU32(mergedMoov, wp, newMvexSize);
      mergedMoov[wp + 4] = 0x6d;
      mergedMoov[wp + 5] = 0x76;
      mergedMoov[wp + 6] = 0x65;
      mergedMoov[wp + 7] = 0x78; // 'mvex'
      wp += 8;
      // Copy original mvex children
      const origContent = videoData.subarray(c.offset + c.headerSize, c.offset + c.size);
      mergedMoov.set(origContent, wp);
      wp += origContent.length;
      // Append audio trex
      mergedMoov.set(aTrexBytes, wp);
      wp += aTrexBytes.length;
    } else {
      mergedMoov.set(videoData.subarray(c.offset, c.offset + c.size), wp);
      wp += c.size;
    }
  }
  const audioTrakOff = wp;
  mergedMoov.set(aTrakBytes, wp);
  wp += aTrakBytes.length;

  // Fix IDs
  fixTkhd(mergedMoov, audioTrakOff, aTrakBytes.length, 2);
  fixMvhd(mergedMoov, 8, mergedMoovSize, 3);

  // ---- Collect media boxes (skip ftyp, moov, free, skip, sidx) ----
  // sidx is skipped because its byte-range offsets are invalidated
  const drop = new Set(['ftyp', 'moov', 'free', 'skip', 'sidx']);
  const vMedia = vAll.filter(b => !drop.has(b.type));
  const aMedia = aAll.filter(b => !drop.has(b.type));

  // ---- Pre-calculate mdat positions for stco adjustment (standard MP4) ----
  const vMdat = vAll.find(b => b.type === 'mdat');
  const aMdat = aAll.find(b => b.type === 'mdat');
  let vMdatNew = -1,
    aMdatNew = -1;
  {
    let p = vFtyp.size + mergedMoovSize;
    for (const b of vMedia) {
      if (b.type === 'mdat' && vMdatNew < 0) vMdatNew = p;
      p += b.size;
    }
    for (const b of aMedia) {
      if (b.type === 'mdat' && aMdatNew < 0) aMdatNew = p;
      p += b.size;
    }
  }

  // Adjust stco in merged moov
  if (vMdat && vMdatNew >= 0) {
    const d = vMdatNew - vMdat.offset;
    for (const t of parseBoxes(mergedMoov, 8, audioTrakOff).filter(b => b.type === 'trak')) {
      const info = findChunkOffsetBox(mergedMoov, t.offset, t.size);
      if (info) adjustChunkOffsets(mergedMoov, info.offset, info.is64, d);
    }
  }
  if (aMdat && aMdatNew >= 0) {
    const d = aMdatNew - aMdat.offset;
    const info = findChunkOffsetBox(mergedMoov, audioTrakOff, aTrakBytes.length);
    if (info) adjustChunkOffsets(mergedMoov, info.offset, info.is64, d);
  }

  // ---- Assemble output ----
  let total = vFtyp.size + mergedMoovSize;
  for (const b of vMedia) total += b.size;
  for (const b of aMedia) total += b.size;

  const out = new Uint8Array(total);
  let op = 0;
  out.set(videoData.subarray(vFtyp.offset, vFtyp.offset + vFtyp.size), op);
  op += vFtyp.size;
  out.set(mergedMoov, op);
  op += mergedMoovSize;

  for (const b of vMedia) {
    out.set(videoData.subarray(b.offset, b.offset + b.size), op);
    op += b.size;
  }
  for (const b of aMedia) {
    out.set(audioData.subarray(b.offset, b.offset + b.size), op);
    if (b.type === 'moof') fixMoofTrackId(out, op, b.size, 2);
    op += b.size;
  }

  return out;
}
