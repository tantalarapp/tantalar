/**
 * One text subtitle track of a Matroska file, found through the index of the file.
 *
 * FFmpeg reads a complete film to get its subtitles. But the common writers
 * (mkvmerge, FFmpeg) put the place of each subtitle block in the index, so some
 * hundred small reads are enough. The result is a small Matroska file with only
 * this track and its unchanged blocks, for FFmpeg to convert as before.
 *
 * An index can miss blocks, and then a line would be missing without an error.
 * So the number of found blocks must equal the number that the writer noted in
 * the statistics of the file. In every other case, and for each structure that
 * this code does not know, the answer is null and the caller reads the film.
 */
import { open, type FileHandle } from "node:fs/promises";

/** On a hard disk, one small read takes about as long as this many bytes in a row. */
const BYTES_PER_SEEK = 1024 * 1024;
/** Below this size, a full read from memory is faster than the extra steps for the index. */
export const MIN_INDEXED_BYTES = 256 * 1024 * 1024;
/** Largest header, index or tag element that is read. The index of a 12 GB film has about 0.1 MB. */
const MAX_ELEMENT_BYTES = 4 * 1024 * 1024;
/** Most bytes of all blocks together. */
const MAX_BLOCK_BYTES = 32 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
/** Read for one block. A line of text is smaller; a larger block is read again with its exact size. */
const WINDOW_BYTES = 4096;
const PARALLEL_READS = 8;

const ID = {
  ebml: 0x1a45dfa3, segment: 0x18538067, cluster: 0x1f43b675, clusterTime: 0xe7,
  seekHead: 0x114d9b74, seek: 0x4dbb, seekId: 0x53ab, seekPosition: 0x53ac,
  info: 0x1549a966, tracks: 0x1654ae6b, track: 0xae, trackNumber: 0xd7, trackUid: 0x73c5, trackType: 0x83, trackScale: 0x23314f,
  cues: 0x1c53bb6b, cuePoint: 0xbb, cueTime: 0xb3, cuePositions: 0xb7, cueTrack: 0xf7, cueCluster: 0xf1, cueRelative: 0xf0,
  tags: 0x1254c367, tag: 0x7373, targets: 0x63c0, targetTrack: 0x63c5, simpleTag: 0x67c8, tagName: 0x45a3, tagString: 0x4487,
  simpleBlock: 0xa3, blockGroup: 0xa0, block: 0xa1,
} as const;

interface Element { id: number; start: number; data: number; end: number }

/** A structure that this code does not read. The caller falls back to FFmpeg. */
class Unsupported extends Error {}

/** Variable-length number at `at`: an element ID keeps its length marker, a size does not. */
function vint(bytes: Buffer, at: number, marker: boolean): { value: number; next: number } {
  const first = bytes[at];
  if (!first) throw new Unsupported();
  const length = Math.clz32(first) - 23;
  if (at + length > bytes.length) throw new Unsupported();
  let value = marker ? first : first & (0xff >> length);
  let unknown = value === 0xff >> length;
  for (let index = 1; index < length; index++) {
    value = value * 256 + bytes[at + index]!;
    unknown &&= bytes[at + index] === 0xff;
  }
  if (!marker && unknown || !Number.isSafeInteger(value)) throw new Unsupported();
  return { value, next: at + length };
}

/** Header of the element at `at`. Its data can continue after the buffer. */
function element(bytes: Buffer, at: number): Element {
  const id = vint(bytes, at, true);
  const size = vint(bytes, id.next, false);
  return { id: id.value, start: at, data: size.next, end: size.next + size.value };
}

function* children(bytes: Buffer, parent: { data: number; end: number }): Generator<Element> {
  for (let at = parent.data; at < parent.end;) {
    const child = element(bytes, at);
    if (child.end > parent.end) throw new Unsupported();
    yield child;
    at = child.end;
  }
}

const slice = (bytes: Buffer, { data, end }: Element) => bytes.subarray(data, end);
const whole = (bytes: Buffer) => element(bytes, 0);

function unsigned(bytes: Buffer, item: Element): number {
  const value = slice(bytes, item);
  if (value.length > 8) throw new Unsupported();
  const number = value.length ? Number(BigInt(`0x${value.toString("hex")}`)) : 0;
  if (!Number.isSafeInteger(number)) throw new Unsupported();
  return number;
}

const child = (bytes: Buffer, parent: Element, id: number) => {
  for (const item of children(bytes, parent)) if (item.id === id) return item;
  return undefined;
};
const numberOf = (bytes: Buffer, parent: Element, id: number) => {
  const item = child(bytes, parent, id);
  return item ? unsigned(bytes, item) : undefined;
};

/** Element bytes for a new file. */
function encode(id: number, ...data: Buffer[]): Buffer {
  const body = Buffer.concat(data);
  const name = Buffer.from(id.toString(16), "hex");
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(body.length) | 1n << 56n);
  return Buffer.concat([name, size, body]);
}

function encodeNumber(id: number, value: number): Buffer {
  const data = Buffer.alloc(8);
  data.writeBigUInt64BE(BigInt(value));
  return encode(id, data);
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(bytes, done, length - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return bytes.subarray(0, done);
}

/** The complete element at a position of the file, which must have this ID. */
async function readElement(file: FileHandle, position: number, id: number): Promise<Buffer> {
  const header = element(await readAt(file, position, 12), 0);
  if (header.id !== id || header.end > MAX_ELEMENT_BYTES) throw new Unsupported();
  const bytes = await readAt(file, position, header.end);
  if (bytes.length !== header.end) throw new Unsupported();
  return bytes;
}

interface Header { segment: number; ebml: Buffer; info: Buffer; tracks: Buffer; cues: Buffer; tags: Buffer }

async function readHeader(file: FileHandle): Promise<Header> {
  const head = await readAt(file, 0, HEAD_BYTES);
  const ebml = element(head, 0);
  if (ebml.id !== ID.ebml || ebml.end > head.length) throw new Unsupported();
  const segment = element(head, ebml.end);
  if (segment.id !== ID.segment) throw new Unsupported();
  const at = new Map<number, number>();
  for (let next = segment.data; next < head.length - 12;) {
    const item = element(head, next);
    if (item.id === ID.cluster) break;
    if (!at.has(item.id)) at.set(item.id, item.start);
    if (item.id === ID.seekHead && item.end <= head.length) {
      for (const seek of children(head, item)) {
        if (seek.id !== ID.seek) continue;
        const id = numberOf(head, seek, ID.seekId), position = numberOf(head, seek, ID.seekPosition);
        if (id !== undefined && position !== undefined && !at.has(id)) at.set(id, segment.data + position);
      }
    }
    next = item.end;
  }
  const read = (id: number) => {
    const position = at.get(id);
    if (position === undefined) throw new Unsupported();
    return readElement(file, position, id);
  };
  return {
    segment: segment.data, ebml: head.subarray(0, ebml.end),
    info: await read(ID.info), tracks: await read(ID.tracks), cues: await read(ID.cues), tags: await read(ID.tags),
  };
}

/** The track that FFmpeg numbers `streamIndex`. */
function findTrack(tracks: Buffer, streamIndex: number): { entry: Buffer; number: number; uid: bigint } {
  const entries = [...children(tracks, whole(tracks))].filter(({ id }) => id === ID.track);
  // FFmpeg leaves out tracks of other types, so the numbers after them differ.
  const types = entries.slice(0, streamIndex + 1).map(entry => numberOf(tracks, entry, ID.trackType));
  if (types[streamIndex] !== 0x11 || types.some(type => type !== 1 && type !== 2 && type !== 0x11)) throw new Unsupported();
  const entry = entries[streamIndex]!;
  const number = numberOf(tracks, entry, ID.trackNumber), uid = child(tracks, entry, ID.trackUid);
  if (number === undefined || !uid || child(tracks, entry, ID.trackScale)) throw new Unsupported();
  return { entry: tracks.subarray(entry.start, entry.end), number, uid: uidOf(tracks, uid) };
}

/** A track UID uses all 64 bits. */
const uidOf = (bytes: Buffer, item: Element) => BigInt(`0x${slice(bytes, item).toString("hex") || "0"}`);

/** Number of blocks of a track, as its writer noted it. */
function blockCount(tags: Buffer, uid: bigint): number | undefined {
  for (const tag of children(tags, whole(tags))) {
    if (tag.id !== ID.tag) continue;
    const targets = child(tags, tag, ID.targets);
    const track = targets && child(tags, targets, ID.targetTrack);
    if (!track || uidOf(tags, track) !== uid) continue;
    for (const item of children(tags, tag)) {
      if (item.id !== ID.simpleTag) continue;
      const name = child(tags, item, ID.tagName), value = child(tags, item, ID.tagString);
      if (name && value && slice(tags, name).toString() === "NUMBER_OF_FRAMES") return Number(slice(tags, value).toString());
    }
  }
  return undefined;
}

interface Place { cluster: number; position: number; time: number }

/** Places of all blocks of a track, in file order. A position is four bytes after the start of its cluster too early, see `readBlock`. */
function findPlaces(cues: Buffer, segment: number, track: number): Place[] {
  const places = new Map<number, Place>();
  for (const point of children(cues, whole(cues))) {
    if (point.id !== ID.cuePoint) continue;
    const time = numberOf(cues, point, ID.cueTime);
    for (const positions of children(cues, point)) {
      if (positions.id !== ID.cuePositions || numberOf(cues, positions, ID.cueTrack) !== track) continue;
      const cluster = numberOf(cues, positions, ID.cueCluster), relative = numberOf(cues, positions, ID.cueRelative);
      if (time === undefined || cluster === undefined || relative === undefined) throw new Unsupported();
      const position = segment + cluster + relative;
      places.set(position, { cluster, position, time });
    }
  }
  return [...places.values()].sort((left, right) => left.position - right.position);
}

/** Relative time of a block element of this track, or null when the bytes are something else. */
function blockTime(bytes: Buffer, at: number, track: number): { item: Element; time: number } | null {
  try {
    const item = element(bytes, at);
    if (item.id !== ID.simpleBlock && item.id !== ID.blockGroup) return null;
    let block = item;
    // The block is not always the first child, but the ones before it are small.
    for (let next = item.data; item.id === ID.blockGroup; next = block.end) {
      if (next >= item.end) return null;
      block = element(bytes, next);
      if (block.end > item.end) return null;
      if (block.id === ID.block) break;
    }
    const number = vint(bytes, block.data, false);
    // Bits 0x06 of the flags put more than one frame in a block.
    if (number.value !== track || number.next + 3 > bytes.length || bytes[number.next + 2]! & 0x06) return null;
    return { item, time: bytes.readInt16BE(number.next) };
  } catch (error) {
    if (error instanceof Unsupported) return null;
    throw error;
  }
}

/**
 * The block at a place. The index counts from the first byte after the cluster
 * header. That header is an ID of four bytes and a size of one to eight bytes,
 * so the block starts at one of eight places. One read holds all of them, and
 * needs no seek to the cluster. Exactly one must be a block of this track.
 */
async function readBlock(file: FileHandle, { position, time }: Place, track: number): Promise<{ clusterTime: number; bytes: Buffer }> {
  const start = position + 4;
  const window = await readAt(file, start, WINDOW_BYTES);
  const found = [1, 2, 3, 4, 5, 6, 7, 8].flatMap(at => blockTime(window, at, track) ?? []);
  if (found.length !== 1) throw new Unsupported();
  const [{ item, time: relative }] = found as [{ item: Element; time: number }];
  const size = item.end - item.start;
  if (size > MAX_BLOCK_BYTES || time < relative) throw new Unsupported();
  const bytes = item.end <= window.length ? window.subarray(item.start, item.end) : await readAt(file, start + item.start, size);
  if (bytes.length !== size) throw new Unsupported();
  // The time of a block counts from the time of its cluster, and the index holds the sum.
  return { clusterTime: time - relative, bytes };
}

/** A Matroska file with only this track, or null when the index cannot give all its blocks with less work than a full read. */
export async function readIndexedTrack(path: string, streamIndex: number, signal?: AbortSignal): Promise<Buffer | null> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return null;
  try {
    const { size } = await file.stat();
    if (size < MIN_INDEXED_BYTES) return null;
    const header = await readHeader(file);
    const track = findTrack(header.tracks, streamIndex);
    const places = findPlaces(header.cues, header.segment, track.number);
    if (places.length !== blockCount(header.tags, track.uid) || places.length * BYTES_PER_SEEK > size) return null;
    const clusters = new Array<Buffer>(places.length), times = new Map<number, number>();
    let next = 0, total = 0, usable = true;
    await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
      while (usable && next < places.length) {
        signal?.throwIfAborted();
        const at = next++;
        const place = places[at]!;
        const { clusterTime, bytes } = await readBlock(file, place, track.number).catch((error: unknown) => {
          usable = false;
          throw error;
        });
        // Blocks of one cluster that do not agree about its time: the index has other times than the blocks.
        if ((times.get(place.cluster) ?? clusterTime) !== clusterTime) throw new Unsupported();
        times.set(place.cluster, clusterTime);
        if ((total += bytes.length) > MAX_BLOCK_BYTES) throw new Unsupported();
        // One new cluster for each block, so the bytes of the block stay as they are.
        clusters[at] = encode(ID.cluster, encodeNumber(ID.clusterTime, clusterTime), bytes);
      }
    }));
    return Buffer.concat([header.ebml, encode(ID.segment, header.info, encode(ID.tracks, track.entry), ...clusters)]);
  } catch (error) {
    // A damaged or changed file fails here too. The full read reports it.
    if (error instanceof Unsupported || (error as NodeJS.ErrnoException).code) return null;
    throw error;
  } finally {
    await file.close();
  }
}
