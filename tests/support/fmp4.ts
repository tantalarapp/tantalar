/** Reads the picture and sound times of fMP4 files as a browser does: from each fragment, and without an edit list. */
interface Box { type: string; start: number; end: number }

function children(bytes: Buffer, { start, end }: Pick<Box, "start" | "end">): Box[] {
  const boxes: Box[] = [];
  for (let at = start; at + 8 <= end;) {
    const size = bytes.readUInt32BE(at);
    if (size < 8) throw new Error(`box of ${size} bytes at ${at}`);
    boxes.push({ type: bytes.toString("latin1", at + 4, at + 8), start: at + 8, end: at + size });
    at += size;
  }
  return boxes;
}
function find(bytes: Buffer, path: string, from: Pick<Box, "start" | "end"> = { start: 0, end: bytes.length }): Box[] {
  return path.split("/").reduce<Array<Pick<Box, "start" | "end">>>((parents, type) =>
    parents.flatMap(parent => children(bytes, parent).filter(box => box.type === type)), [from]) as Box[];
}

export interface Fmp4Track {
  /** Four letters that name the codec, for example hvc1. */
  codec: string;
  /** Decode time in seconds at the start of each fragment. */
  fragments: number[];
  /** Time in seconds of each picture or sound packet, in file order. */
  times: number[];
}

export function readFmp4(init: Buffer, segments: readonly Buffer[]): { video?: Fmp4Track; audio?: Fmp4Track; editLists: number } {
  const tracks = new Map<number, Fmp4Track & { kind: string; scale: number; duration: number }>();
  let editLists = 0;
  for (const trak of find(init, "moov/trak")) {
    const wide = (box: Box) => init[box.start] === 1;
    const [header] = find(init, "tkhd", trak), [media] = find(init, "mdia/mdhd", trak), [handler] = find(init, "mdia/hdlr", trak);
    const [description] = find(init, "mdia/minf/stbl/stsd", trak);
    editLists += find(init, "edts/elst", trak).length;
    tracks.set(init.readUInt32BE(header!.start + (wide(header!) ? 20 : 12)), {
      kind: init.toString("latin1", handler!.start + 8, handler!.start + 12), scale: init.readUInt32BE(media!.start + (wide(media!) ? 20 : 12)),
      codec: init.toString("latin1", description!.start + 12, description!.start + 16), duration: 0, fragments: [], times: [],
    });
  }
  for (const trex of find(init, "moov/mvex/trex")) tracks.get(init.readUInt32BE(trex.start + 4))!.duration = init.readUInt32BE(trex.start + 12);
  for (const bytes of segments) for (const traf of find(bytes, "moof/traf")) {
    const [header] = find(bytes, "tfhd", traf), [decode] = find(bytes, "tfdt", traf);
    const flags = bytes.readUInt32BE(header!.start) & 0xffffff;
    const track = tracks.get(bytes.readUInt32BE(header!.start + 4))!;
    let at = header!.start + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
    const usual = flags & 8 ? bytes.readUInt32BE(at) : track.duration;
    let time = bytes[decode!.start] === 1 ? Number(bytes.readBigUInt64BE(decode!.start + 4)) : bytes.readUInt32BE(decode!.start + 4);
    track.fragments.push(time / track.scale);
    for (const run of find(bytes, "trun", traf)) {
      const has = bytes.readUInt32BE(run.start) & 0xffffff;
      at = run.start + 8 + (has & 1 ? 4 : 0) + (has & 4 ? 4 : 0);
      for (let left = bytes.readUInt32BE(run.start + 4); left > 0; left--) {
        let duration = usual, offset = 0;
        if (has & 0x100) { duration = bytes.readUInt32BE(at); at += 4; }
        if (has & 0x200) at += 4;
        if (has & 0x400) at += 4;
        if (has & 0x800) { offset = bytes.readInt32BE(at); at += 4; }
        track.times.push((time + offset) / track.scale);
        time += duration;
      }
    }
  }
  const kind = (name: string) => [...tracks.values()].find(track => track.kind === name);
  return { video: kind("vide"), audio: kind("soun"), editLists };
}
