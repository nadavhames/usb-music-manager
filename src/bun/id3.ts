/**
 * Minimal ID3 reader: title, artist and album, nothing else.
 *
 * Reads ID3v2.2/2.3/2.4 (all four text encodings, unsynchronisation,
 * extended headers) from the bytes the health check already read from the
 * start of the file, and ID3v1 from the end. It never throws and never
 * allocates more than the tag it was given; a truncated buffer yields what
 * fits (frames past the end are ignored), so callers can parse a 4 KB head
 * first and read more only when needed.
 */

import type { SongTags } from '../shared/types';

const V3_FRAMES: Record<string, keyof SongTags> = { TIT2: 'title', TPE1: 'artist', TALB: 'album' };
const V2_FRAMES: Record<string, keyof SongTags> = { TT2: 'title', TP1: 'artist', TAL: 'album' };
const MAX_LEN = 200;

const syncsafe = (b: Uint8Array, o: number) =>
  ((b[o]! & 0x7f) << 21) | ((b[o + 1]! & 0x7f) << 14) | ((b[o + 2]! & 0x7f) << 7) | (b[o + 3]! & 0x7f);

/** Total size of the ID3v2 tag at the start of `head` (header, body, footer), or 0 if there is none. */
export function id3v2Size(head: Buffer): number {
  if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return 0;
  return 10 + syncsafe(head, 6) + ((head[5]! & 0x10) ? 10 : 0);
}

/** Undo ID3 unsynchronisation (0xFF 0x00 → 0xFF). */
function unsync(b: Buffer): Buffer {
  const out = Buffer.alloc(b.length);
  let j = 0;
  for (let i = 0; i < b.length; i++) {
    out[j++] = b[i]!;
    if (b[i] === 0xff && b[i + 1] === 0x00) i++;
  }
  return out.subarray(0, j);
}

function utf16be(b: Buffer): string {
  const even = b.subarray(0, b.length & ~1);
  const swapped = Buffer.from(even);
  swapped.swap16();
  return swapped.toString('utf16le');
}

function clean(s: string): string | undefined {
  // v2.4 separates multiple values with NUL; each UTF-16 value may carry a BOM.
  const v = s.split('\u0000').map(x => x.replace(/^﻿/, '').replace(/[\u0000-\u001f]/g, '').trim()).filter(Boolean).join(', ');
  return v ? v.slice(0, MAX_LEN) : undefined;
}

/** A text frame's value: encoding byte, then the text. */
function decodeText(b: Buffer): string | undefined {
  if (b.length < 2) return undefined;
  const body = b.subarray(1);
  switch (b[0]) {
    case 0: return clean(body.toString('latin1'));
    case 1: // UTF-16 with BOM
      if (body[0] === 0xfe && body[1] === 0xff) return clean(utf16be(body.subarray(2)));
      if (body[0] === 0xff && body[1] === 0xfe) return clean(body.subarray(2, 2 + ((body.length - 2) & ~1)).toString('utf16le'));
      return clean(body.subarray(0, body.length & ~1).toString('utf16le'));
    case 2: return clean(utf16be(body));
    case 3: return clean(body.toString('utf8'));
    default: return undefined;
  }
}

/** Title/artist/album from an ID3v2 tag at the start of `buf` (may be truncated). Null if there's no tag. */
export function parseId3v2(buf: Buffer): SongTags | null {
  const total = id3v2Size(buf);
  if (!total) return null;
  const ver = buf[3]!;
  const flags = buf[5]!;
  if (ver < 2 || ver > 4) return null;
  if (ver === 2 && (flags & 0x40)) return null; // v2.2 compression: never used in practice
  let body = buf.subarray(10, Math.min(buf.length, 10 + syncsafe(buf, 6)));
  if ((flags & 0x80) && ver < 4) body = unsync(body); // tag-level unsynchronisation (v2.2/2.3)

  let pos = 0;
  if (ver >= 3 && (flags & 0x40) && body.length >= 4) {
    // Extended header: v2.4 size includes itself, v2.3 size excludes its 4 size bytes.
    pos = ver === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4;
  }

  const want = ver === 2 ? V2_FRAMES : V3_FRAMES;
  const idLen = ver === 2 ? 3 : 4;
  const hdrLen = ver === 2 ? 6 : 10;
  const tags: SongTags = {};
  while (pos + hdrLen <= body.length) {
    const id = body.toString('latin1', pos, pos + idLen);
    if (!/^[A-Z0-9]+$/.test(id)) break; // padding
    const size = ver === 2 ? (body[pos + 3]! << 16) | (body[pos + 4]! << 8) | body[pos + 5]!
      : ver === 4 ? syncsafe(body, pos + 4) : body.readUInt32BE(pos + 4);
    const fflags = ver === 2 ? 0 : body.readUInt16BE(pos + 8);
    const start = pos + hdrLen;
    const end = start + size;
    if (size <= 0 || end > body.length) break; // truncated buffer: keep what we have
    const key = want[id];
    if (key && !tags[key]) {
      let data: Buffer | null = body.subarray(start, end);
      if (ver === 4) {
        if (fflags & 0x000c) data = null;                    // compressed / encrypted
        else {
          if (fflags & 0x0040) data = data.subarray(1);      // grouping id
          if (fflags & 0x0001) data = data.subarray(4);      // data length indicator
          if ((fflags & 0x0002) || (flags & 0x80)) data = unsync(data);
        }
      } else if (ver === 3 && (fflags & 0x00c0)) data = null; // compressed / encrypted
      const v = data ? decodeText(data) : undefined;
      if (v) tags[key] = v;
    }
    if (tags.title && tags.artist && tags.album) break;
    pos = end;
  }
  return tags;
}

/** Title/artist/album from an ID3v1 tag in the last 128 bytes of `tail`. */
export function parseId3v1(tail: Buffer): SongTags | null {
  if (tail.length < 128) return null;
  const t = tail.subarray(tail.length - 128);
  if (t.toString('latin1', 0, 3) !== 'TAG') return null;
  const field = (o: number) => clean(t.subarray(o, o + 30).toString('latin1'));
  const tags: SongTags = {};
  const title = field(3), artist = field(33), album = field(63);
  if (title) tags.title = title;
  if (artist) tags.artist = artist;
  if (album) tags.album = album;
  return tags;
}

/** ID3v2 values win; ID3v1 fills gaps (it's often truncated to 30 characters). */
export function mergeTags(v2: SongTags | null, v1: SongTags | null): SongTags | undefined {
  const t: SongTags = { ...v1, ...Object.fromEntries(Object.entries(v2 ?? {}).filter(([, v]) => v)) };
  return t.title || t.artist || t.album ? t : undefined;
}
