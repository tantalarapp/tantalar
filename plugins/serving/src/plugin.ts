/**
 * Serving plugin.
 *
 * Provides `dev.tantalar.capability.serving`:
 *  - library browsing with collections and continue-watching;
 *  - viewer accounts with per-library visibility (fail-closed);
 *  - browser capability negotiation → direct play vs HLS session decision;
 *  - resume points + watch history per viewer, last-write-wins with
 *    monotonic guard against out-of-order progress races;
 *  - subtitle inventory (embedded + external), never serving unregistered
 *    paths;
 *  - transcode-session orchestration over BOUNDED ffmpeg HLS workers:
 *    global worker cap, per-session idle timeout, hang watchdog kill,
 *    explicit cancel, and startup cleanup of orphaned workers.
 *
 * The plugin NEVER touches media bytes; core HTTP serves bytes after an
 * authorization check against this capability's `authorize` operation.
 * All synthetic fixtures: no real copyrighted media is parsed or shipped.
 */
import { runPlugin, definePlugin, revisionAnswer, revisionChanged, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  EventTypes,
  ServingError,
  isDirectPlayable,
  parsePlaybackPreferences,
  uuidv7,
  formatEpisodeKey,
  isEpisodeItemKey,
  languageCode,
  seriesOfItemKey,
  trackInLanguage,
  type LibraryEntry,
  type BrowserCapabilities,
  type PlaybackDecision,
  type PlaybackPolicy,
  type PlaybackPreferences,
  type ResumePoint as PlaybackPosition,
  type PlaybackTrackPreferences,
  type SubtitleTrack,
} from "@tantalar/contracts";

import { isDeepStrictEqual } from "node:util";
import { makeRoom, segmentNumber } from "./segment-store.js";
import { stopWorker } from "./worker-stop.js";
import {
  buildHlsArgs,
  hardwareEncoderFor,
  HLS_SEGMENT_SECONDS,
  isHardwareEncoder,
  plainSound,
  planTranscode,
  SOFTWARE_H264_ENCODER,
  templateVideoEncoder,
  type TranscodePlan,
} from "./transcode-plan.js";
import { filterPath, TONE_MAP_FILE, toneMapTable } from "./tone-map.js";
import { COPY_PLAYLIST_LIMIT_MS, copyInputArgs, copyStartMs, FIRST_COPY_PLAYLIST_LIMIT_MS } from "./copy-start.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DIRECT_PLAY_CONTAINERS as DIRECT_CONTAINERS } from "@tantalar/contracts";

const SERVING_CAPABILITY = "dev.tantalar.capability.serving";
const PLUGIN_ID = "dev.tantalar.plugin.serving";

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [SERVING_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

// ---- In-process state ----------------------------------------------------------

let entries = new Map<string, LibraryEntry>(); // fileId -> entry
let restoring: Map<string, LibraryEntry> | undefined;
let nextEntryOrder = 0;
let libraryOrderDirty = false;
const entryOrder = new Map<string, number>(); // fileId -> monotonic insertion order
const entriesByLibrary = new Map<string, Set<string>>(); // libraryId -> Set<fileId>
const entriesByItemKey = new Map<string, Set<string>>(); // itemKey -> Set<fileId>
const entriesByTitleKey = new Map<string, Set<string>>(); // titleKey -> Set<fileId>
const movieFilesByItemKey = new Map<string, Set<string>>(); // movie itemKey -> Set<fileId>
const entriesByWatchedIdentity = new Map<string, Set<string>>(); // watchedIdentity -> Set<fileId>
const unmanagedSeriesFiles = new Set<string>(); // series fileIds whose itemKey is not managed SxxEyy
const MANAGED_SERIES_KEY_RE = /^series-[^:]*:S\d{1,3}E\d{1,4}(?:-E\d{1,4})?$/i;

/**
 * `set-viewer` returns a revision. While it is the same, `browse` lists the
 * same rows for that viewer. Each change below moves a counter in the same
 * step, before any answer or save. A new process never repeats a revision.
 */
const revisionEpoch = uuidv7();
let entriesRevision = 0;
const viewerRevisions = new Map<string, number>(); // userId -> grant and watched changes
let changes = 0; // every change of both counters, and of anything else that `lookup`, `browse` and `history` read
const changed = () => { changes++; revisionChanged(); };
const touchEntries = () => { entriesRevision++; changed(); };
const touchViewer = (userId: string) => { viewerRevisions.set(userId, (viewerRevisions.get(userId) ?? 0) + 1); changed(); };
const browseRevision = (userId: string) => `${revisionEpoch}:${entriesRevision}:${viewerRevisions.get(userId) ?? 0}`;

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) map.set(key, set = new Set());
  set.add(value);
}

function removeFromSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

const EPISODE_SUFFIX_RE = /:(S\d{1,3}E\d{1,4}(?:-E\d{1,4})?)$/i;

/** Include the episode code on series history rows so episodes of one show are distinct even without metadata enrichment. */
function historyTitle(entry: LibraryEntry): string {
  if (entry.kind !== "series") return entry.title;
  const code = EPISODE_SUFFIX_RE.exec(entry.itemKey)?.[1]?.toUpperCase();
  if (code && !entry.title.toUpperCase().includes(code)) {
    return `${entry.title} · ${code}`;
  }
  return entry.title;
}

const isSeriesEntry = (entry: LibraryEntry): boolean =>
  entry.kind === "series" || entry.itemKey.startsWith("series-");

function indexEntry(entry: LibraryEntry): void {
  addToSetMap(entriesByLibrary, entry.libraryId, entry.fileId);
  addToSetMap(entriesByItemKey, entry.itemKey, entry.fileId);
  addToSetMap(entriesByTitleKey, titleKey(entry), entry.fileId);
  if (entry.kind === "movie") addToSetMap(movieFilesByItemKey, entry.itemKey, entry.fileId);
  if (isSeriesEntry(entry) && !MANAGED_SERIES_KEY_RE.test(entry.itemKey)) unmanagedSeriesFiles.add(entry.fileId);
  addToSetMap(entriesByWatchedIdentity, watchedIdentity(entry), entry.fileId);
}

function unindexEntry(entry: LibraryEntry): void {
  removeFromSetMap(entriesByLibrary, entry.libraryId, entry.fileId);
  removeFromSetMap(entriesByItemKey, entry.itemKey, entry.fileId);
  removeFromSetMap(entriesByTitleKey, titleKey(entry), entry.fileId);
  if (entry.kind === "movie") removeFromSetMap(movieFilesByItemKey, entry.itemKey, entry.fileId);
  unmanagedSeriesFiles.delete(entry.fileId);
  removeFromSetMap(entriesByWatchedIdentity, watchedIdentity(entry), entry.fileId);
}

function setEntry(entry: LibraryEntry): void {
  touchEntries();
  const previous = entries.get(entry.fileId);
  if (previous) {
    // Preserve Set insertion order in entriesByLibrary when libraryId did not change.
    if (previous.libraryId !== entry.libraryId) {
      removeFromSetMap(entriesByLibrary, previous.libraryId, previous.fileId);
      addToSetMap(entriesByLibrary, entry.libraryId, entry.fileId);
      libraryOrderDirty = true;
    }
    if (previous.itemKey !== entry.itemKey) {
      removeFromSetMap(entriesByItemKey, previous.itemKey, previous.fileId);
      addToSetMap(entriesByItemKey, entry.itemKey, entry.fileId);
    }
    const prevTitle = titleKey(previous);
    const nextTitle = titleKey(entry);
    if (prevTitle !== nextTitle) {
      removeFromSetMap(entriesByTitleKey, prevTitle, previous.fileId);
      addToSetMap(entriesByTitleKey, nextTitle, entry.fileId);
    }
    if (previous.kind === "movie" && (entry.kind !== "movie" || previous.itemKey !== entry.itemKey)) {
      removeFromSetMap(movieFilesByItemKey, previous.itemKey, previous.fileId);
    }
    if (entry.kind === "movie" && (previous.kind !== "movie" || previous.itemKey !== entry.itemKey)) {
      addToSetMap(movieFilesByItemKey, entry.itemKey, entry.fileId);
    }
    if (isSeriesEntry(entry) && !MANAGED_SERIES_KEY_RE.test(entry.itemKey)) unmanagedSeriesFiles.add(entry.fileId);
    else unmanagedSeriesFiles.delete(entry.fileId);
    const prevWatched = watchedIdentity(previous);
    const nextWatched = watchedIdentity(entry);
    if (prevWatched !== nextWatched) {
      removeFromSetMap(entriesByWatchedIdentity, prevWatched, previous.fileId);
      addToSetMap(entriesByWatchedIdentity, nextWatched, entry.fileId);
    }
    entries.set(entry.fileId, entry);
    return;
  }
  entryOrder.set(entry.fileId, ++nextEntryOrder);
  entries.set(entry.fileId, entry);
  indexEntry(entry);
}

function deleteEntry(fileId: string): boolean {
  const existing = entries.get(fileId);
  if (!existing) return false;
  touchEntries();
  unindexEntry(existing);
  entries.delete(fileId);
  entryOrder.delete(fileId);
  return true;
}

function rebuildEntryIndexes(): void {
  touchEntries();
  entriesByLibrary.clear();
  entriesByItemKey.clear();
  entriesByTitleKey.clear();
  movieFilesByItemKey.clear();
  entriesByWatchedIdentity.clear();
  unmanagedSeriesFiles.clear();
  entryOrder.clear();
  nextEntryOrder = 0;
  libraryOrderDirty = false;
  for (const entry of entries.values()) {
    entryOrder.set(entry.fileId, ++nextEntryOrder);
    indexEntry(entry);
  }
}

function withMediaFacts(entry: LibraryEntry, facts: LibraryEntry): LibraryEntry {
  const { height, width, videoPixelFormat, hdr, hdrKind, bitrateKbps, durationMs, videoCodec, audioCodec, audioTracks, sizeBytes } = facts;
  return { ...entry, height, width, videoPixelFormat, hdr, hdrKind, bitrateKbps, durationMs, videoCodec, audioCodec, audioTracks, sizeBytes };
}
function sameSource(entry: LibraryEntry, other: LibraryEntry): boolean {
  return entry.libraryId === other.libraryId && entry.itemKey === other.itemKey
    && entry.versionId === other.versionId && entry.container === other.container;
}
const viewers = new Map<string, Set<string>>(); // userId -> visible libraryIds
// A player can report zero before its first frame. Only an explicit reset dismisses a suggestion.
type ResumePoint = PlaybackPosition & { dismissedAt?: string };
const resumes = new Map<string, ResumePoint>(); // Viewer/file keys, or viewer/movie/item keys after versioning.
const resumesByUser = new Map<string, Map<string, ResumePoint>>(); // userId -> (resumeKey -> point)
/** Watch history uses the same identity as resume state, newest first. */
const history = new Map<string, Array<{ startedAt: string; positionMs: number; completed: boolean }>>();
const externalSubtitles = new Map<string, Array<{ trackId: string; lang: string; format: SubtitleTrack["format"] }>>();
/** Keys of the resume, history and watched records that changed after the last full document. */
const watchChanges = { resumes: new Set<string>(), history: new Set<string>(), watched: new Set<string>() };
const watchChangeCount = () => watchChanges.resumes.size + watchChanges.history.size + watchChanges.watched.size;
const clearWatchChanges = () => { for (const keys of Object.values(watchChanges)) keys.clear(); };

function setResume(key: string, point: ResumePoint): void {
  const prev = resumes.get(key);
  const completedNow = isComplete(point.positionMs, point.durationMs);
  const completedBefore = Boolean(prev && isComplete(prev.positionMs, prev.durationMs));
  const dismissedChanged = prev?.dismissedAt !== point.dismissedAt;
  const resetToStart = Boolean(prev && prev.positionMs > 0 && point.positionMs === 0);
  // Advance viewer revision when completion, dismissal, or explicit reset changes so
  // Show, Home and Favourites invalidate promptly without busting kept lists on mid-playback ticks.
  if (completedNow !== completedBefore || dismissedChanged || resetToStart) {
    touchViewer(point.userId);
  } else {
    changed();
  }
  if (prev && prev.userId !== point.userId) {
    const prevBucket = resumesByUser.get(prev.userId);
    prevBucket?.delete(key);
    if (prevBucket && prevBucket.size === 0) resumesByUser.delete(prev.userId);
  }
  resumes.set(key, point);
  watchChanges.resumes.add(key);
  let bucket = resumesByUser.get(point.userId);
  if (!bucket) resumesByUser.set(point.userId, bucket = new Map());
  bucket.set(key, point);
}

function deleteResume(key: string): void {
  const prev = resumes.get(key);
  if (!prev) return;
  touchViewer(prev.userId);
  resumes.delete(key);
  watchChanges.resumes.add(key);
  const bucket = resumesByUser.get(prev.userId);
  bucket?.delete(key);
  if (bucket && bucket.size === 0) resumesByUser.delete(prev.userId);
}

/**
 * Explicit watched state per viewer and title: one movie (every version) or
 * one episode (every file of it). Playback completion and the manual toggle
 * write it. Without a record, completed legacy progress still reads as watched.
 * `watchedAt` is the last completion; `unwatchedAt` is a manual unwatch.
 */
interface WatchedRecord {
  userId: string;
  identity: string;
  watched: boolean;
  watchedAt?: string;
  unwatchedAt?: string;
}
const watchedRecords = new Map<string, WatchedRecord>(); // `${userId}:${identity}`
const watchedByUser = new Map<string, Map<string, WatchedRecord>>(); // userId -> (identity -> record)
const watchedByIdentity = new Map<string, Map<string, WatchedRecord>>(); // identity -> (userId -> record)

function setWatchedRecord(record: WatchedRecord): void {
  const key = `${record.userId}:${record.identity}`;
  touchViewer(record.userId);
  watchedRecords.set(key, record);
  watchChanges.watched.add(key);
  let byUser = watchedByUser.get(record.userId);
  if (!byUser) watchedByUser.set(record.userId, byUser = new Map());
  byUser.set(record.identity, record);
  let byIdentity = watchedByIdentity.get(record.identity);
  if (!byIdentity) watchedByIdentity.set(record.identity, byIdentity = new Map());
  byIdentity.set(record.userId, record);
}

function deleteWatchedRecord(userId: string, identity: string): void {
  const key = `${userId}:${identity}`;
  if (!watchedRecords.delete(key)) return;
  touchViewer(userId);
  watchChanges.watched.add(key);
  const byUser = watchedByUser.get(userId);
  byUser?.delete(identity);
  if (byUser && byUser.size === 0) watchedByUser.delete(userId);
  const byIdentity = watchedByIdentity.get(identity);
  byIdentity?.delete(userId);
  if (byIdentity && byIdentity.size === 0) watchedByIdentity.delete(identity);
}

/**
 * External subtitle CONTENT keyed by trackId. Content is supplied at
 * registration (upload) and served back by the `subtitle-content` operation;
 * only registered tracks are ever readable.
 */
const externalSubtitleContent = new Map<string, { fileId: string; content: string }>();
/** Embedded subtitle content declared at registration: trackId -> content. */
const embeddedSubtitleContent = new Map<string, { fileId: string; content: string }>();

const DEFAULT_PLAYBACK_POLICY: PlaybackPolicy = {
  preferDirectPlay: true,
  localBitrateKbps: 40_000,
  remoteBitrateKbps: 8_000,
  maxConcurrentTranscodes: 2,
  hardwareAcceleration: "auto",
  defaultAudioLanguage: "und",
  defaultSubtitleLanguage: "und",
  subtitleMode: "manual",
  transcodeCacheMaxBytes: 10 * 1024 * 1024 * 1024,
  idleTimeoutMs: 60_000,
};
let playbackPolicy: PlaybackPolicy = { ...DEFAULT_PLAYBACK_POLICY };
/**
 * The bitrate ceilings that an administrator changed. The others limit only
 * converted streams, so an update, or a save of another setting, does not
 * start to convert large files.
 */
let changedCeilings = { local: false, remote: false };
const differentCeilings = (policy: PlaybackPolicy, from: PlaybackPolicy) =>
  ({ local: policy.localBitrateKbps !== from.localBitrateKbps, remote: policy.remoteBitrateKbps !== from.remoteBitrateKbps });

/**
 * Optional JSON snapshot file for catalog/viewer state. The plugin owns no
 * database (SDK rule), so a remount after a crash restores its catalog,
 * viewer visibility, resume points, history and subtitle inventory from this
 * file when the operator configures `stateFile`.
 */
let stateFile: string | null = null;

/**
 * Durable storage bridge. When core provides one, catalog
 * state lands in the server database (survives restarts without a shared
 * filesystem path). The legacy JSON `stateFile` remains as a fallback for
 * mounts without a document store.
 */
type StorageBridge = {
  get(key: string): Promise<{ doc: unknown; updatedAt: string } | null>;
  put(key: string, doc: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
};
const STATE_DOC_KEY = "state";
/** The watch records that changed after the full document with the same `revision`. */
const JOURNAL_DOC_KEY = "watch-journal";
/**
 * Each save writes the complete journal. A title has up to three records, and
 * its history has at most 100 rows (about 8 kB). So the journal stays below
 * about 1 MB, and about 43 titles share the cost of one full document.
 */
const JOURNAL_LIMIT = 128;
/**
 * A release without the journal reads only the full document. After a sudden
 * stop it misses at most the positions that were saved in this time.
 */
const JOURNAL_MAX_AGE_MS = 60 * 60 * 1000;
let storeBridge: StorageBridge | null = null;
let startupPromise: Promise<void> | null = null;
const buildSnapshot = () => ({
  entries: [...entries.values()],
  viewers: [...viewers].map(([userId, libs]) => ({ userId, libraries: [...libs] })),
  resumes: [...resumes.values()],
  history: [...history].map(([key, list]) => ({ key, list })),
  externalSubtitles: [...externalSubtitles].map(([fileId, tracks]) => ({ fileId, tracks })),
  externalSubtitleContent: [...externalSubtitleContent].map(([trackId, v]) => ({ trackId, ...v })),
  embeddedSubtitleContent: [...embeddedSubtitleContent].map(([trackId, v]) => ({ trackId, ...v })),
  workers: [...durableWorkers].map(([sessionId, pid]) => ({ sessionId, pid })),
  playbackPolicy,
  changedCeilings,
  watched: [...watchedRecords.values()],
});

function applySnapshot(snap: Record<string, unknown>): void {
  const s = snap as {
    entries?: LibraryEntry[];
    viewers?: Array<{ userId: string; libraries: string[] }>;
    resumes?: ResumePoint[];
    history?: Array<{ key: string; list: Array<{ startedAt: string; positionMs: number; completed: boolean }> }>;
    externalSubtitles?: Array<{ fileId: string; tracks: Array<{ trackId: string; lang: string; format: SubtitleTrack["format"] }> }>;
    externalSubtitleContent?: Array<{ trackId: string; fileId: string; content: string }>;
    embeddedSubtitleContent?: Array<{ trackId: string; fileId: string; content: string }>;
    workers?: Array<{ sessionId: string; pid: number }>;
    playbackPolicy?: PlaybackPolicy;
    changedCeilings?: typeof changedCeilings;
    watched?: WatchedRecord[];
  };
  for (const e of s.entries ?? []) setEntry({ ...e, versionId: e.versionId ?? "default" });
  for (const v of s.viewers ?? []) viewers.set(v.userId, new Set(v.libraries));
  for (const r of s.resumes ?? []) setResume(r.itemKey ? `${r.userId}:movie:${r.itemKey}` : `${r.userId}:${r.fileId}`, r);
  for (const h of s.history ?? []) history.set(h.key, h.list);
  for (const w of s.watched ?? []) {
    if (typeof w?.userId === "string" && typeof w.identity === "string" && typeof w.watched === "boolean")
      setWatchedRecord(w);
  }
  for (const x of s.externalSubtitles ?? []) externalSubtitles.set(x.fileId, x.tracks);
  for (const c of s.externalSubtitleContent ?? []) externalSubtitleContent.set(c.trackId, { fileId: c.fileId, content: c.content });
  for (const c of s.embeddedSubtitleContent ?? []) embeddedSubtitleContent.set(c.trackId, { fileId: c.fileId, content: c.content });
  // Worker records restore BEFORE cleanupOrphans runs at mount, so pids
  // recorded by a crashed instance are killed during startup.
  for (const w of s.workers ?? []) durableWorkers.set(w.sessionId, w.pid);
  if (s.playbackPolicy) {
    setPlaybackPolicy(s.playbackPolicy, false);
    // Earlier releases kept no marks. A ceiling with another value than the default was changed.
    changedCeilings = s.changedCeilings ?? differentCeilings(playbackPolicy, DEFAULT_PLAYBACK_POLICY);
  }
}

/** Present values, not steps: `null` is a removed record. The same journal can be applied again. */
function buildJournal(revision: string) {
  const rows = <T>(keys: Set<string>, records: Map<string, T>) => [...keys].map((key): [string, T | null] => [key, records.get(key) ?? null]);
  return {
    revision,
    resumes: rows(watchChanges.resumes, resumes),
    history: rows(watchChanges.history, history),
    watched: rows(watchChanges.watched, watchedRecords),
  };
}

function applyJournal(journal: ReturnType<typeof buildJournal>): void {
  for (const [key, point] of journal.resumes) {
    if (point) setResume(key, point);
    else deleteResume(key);
  }
  for (const [key, list] of journal.history) {
    if (list) history.set(key, list);
    else history.delete(key);
    watchChanges.history.add(key);
  }
  for (const [key, record] of journal.watched) {
    const old = watchedRecords.get(key);
    if (record) setWatchedRecord(record);
    else if (old) deleteWatchedRecord(old.userId, old.identity);
  }
}

// Core persists each file and its probe separately. Publish changes in memory
// at once, but copy the full catalog only at checkpoints and when a scan ends.
// All writes of the full document and of its journal are serialized through
// `persistChain` so older writes can never overwrite newer mutations or outlive unmount.
const SCAN_CHECKPOINT = 100;
let pendingScanEntries = 0;
let stateWriteGen = 0;
let statePersistedGen = 0;
let persistChain: Promise<void> = Promise.resolve();
/** Something outside the watch records changed, for example a scan row. Only a full document can save it. */
let stateChanged = false;
/**
 * Revision of the full document that this process wrote and that the store
 * confirmed. Null means that the next write must be a full document: after each
 * start, and after a write that failed or that has no known result.
 */
let savedRevision: string | null = null;
/** Time of that full document, from the clock that never steps back. */
let savedAtMs = 0;

function writeLegacyStateFile(): void {
  if (!stateFile) return;
  try {
    writeFileSync(stateFile, JSON.stringify(buildSnapshot()));
  } catch {
    /* best-effort persistence; serving continues from memory */
  }
}

function enqueuePersist(targetGen: number): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    if (statePersistedGen >= targetGen) return true;
    const capturedGen = stateWriteGen;
    writeLegacyStateFile();
    if (!storeBridge) {
      stateChanged = false;
      clearWatchChanges();
      if (capturedGen > statePersistedGen) statePersistedGen = capturedGen;
      return true;
    }
    const base = savedRevision;
    savedRevision = null;
    try {
      if (base && !stateChanged && !stateFile && watchChangeCount() <= JOURNAL_LIMIT && performance.now() - savedAtMs < JOURNAL_MAX_AGE_MS) {
        await storeBridge.put(JOURNAL_DOC_KEY, buildJournal(base));
        savedRevision = base;
      } else {
        // Changes that arrive during this write belong to the next one.
        const revision = uuidv7();
        const snapshot = { ...buildSnapshot(), revision };
        stateChanged = false;
        clearWatchChanges();
        await storeBridge.put(STATE_DOC_KEY, snapshot);
        savedRevision = revision;
        savedAtMs = performance.now();
      }
      if (capturedGen > statePersistedGen) statePersistedGen = capturedGen;
      return true;
    } catch (err) {
      // When mounted with a legacy stateFile and no durable document store, the file write above is the persisted state.
      if (stateFile && err instanceof Error && err.message.includes("durable storage unavailable")) {
        storeBridge = null;
        stateChanged = false;
        clearWatchChanges();
        if (capturedGen > statePersistedGen) statePersistedGen = capturedGen;
        return true;
      }
      return false;
    }
  };
  const promise = persistChain.then(run, run);
  persistChain = promise.then(() => undefined, () => undefined);
  return promise;
}

function markStateChanged(): void {
  stateChanged = true;
  stateWriteGen++;
}

function persistState(): void {
  void persistStateAsync();
}

async function persistStateAsync(): Promise<boolean> {
  pendingScanEntries = 0;
  markStateChanged();
  return enqueuePersist(stateWriteGen);
}

/** Save changed watch records, together with every other change that is not saved yet. */
function persistWatch(): void {
  if (stateChanged) persistState();
  else void enqueuePersist(++stateWriteGen);
}

async function restoreState(): Promise<void> {
  // Durable document store wins when present; fall back to the file.
  // A failed read must stop the start: an empty start would replace the saved document at the next save.
  const hit = await storeBridge?.get(STATE_DOC_KEY);
  const state = hit?.doc && typeof hit.doc === "object" ? hit.doc as Record<string, unknown> : null;
  const journal = typeof state?.revision === "string"
    ? (await storeBridge?.get(JOURNAL_DOC_KEY))?.doc as ReturnType<typeof buildJournal> | null | undefined : null;
  let restored = false;
  if (state) {
    try {
      applySnapshot(state);
      restored = true;
    } catch {
      /* an old playback policy can fail validation: keep the restored state and the default policy */
    }
  }
  if (!restored) restoreFromFile();
  clearWatchChanges();
  // A journal of another full document is older than this one, or not from this database.
  if (journal && journal.revision === state?.revision) applyJournal(journal);
}

function restoreFromFile(): void {
  if (!stateFile || !existsSync(stateFile)) return;
  try {
    const snap = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    applySnapshot(snap);
  } catch {
    /* corrupt snapshot: start clean rather than fail the mount */
  }
}

let emitFn:
  | ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>)
  | null = null;

// ---- Transcode worker pool -------------------------------------------------------

interface Worker {
  readonly sessionId: string;
  readonly child: ChildProcess;
  startedAt: number;
  lastProgressAt: number;
  /** Another worker takes its place, so its exit is not a failure. */
  replaced?: boolean;
  /** Stopped with SIGSTOP until the viewer needs more: the output folder is full. */
  paused?: boolean;
  /** The next look at a folder that a fast disk can fill before the watchdog comes again. */
  roomCheck?: ReturnType<typeof setTimeout>;
}

interface TranscodeConfig {
  /** Max concurrent ffmpeg workers across ALL sessions. */
  maxWorkers: number;
  /** Idle sessions are reaped after this many ms without segment requests. */
  idleTimeoutMs: number;
  /** A worker making no progress for this long is killed by the watchdog. */
  hangTimeoutMs: number;
  /** Command to spawn; tests substitute a fixture worker. */
  ffmpegCommand: string;
  ffmpegArgs: readonly string[];
  qualityLadder: readonly string[];
  /**
   * Directory where workers write their HLS output. When set together with
   * ffmpegArgs containing "{{sessionIdPlaceholder}}", a REAL ffmpeg process is spawned
   * per session and the HTTP surface serves its produced segment files.
   * {{sessionIdPlaceholder}} inside an arg expands to
   * <segmentsDir>/<sessionId>.
   */
  segmentsDir: string | null;
  /**
   * Hardware H.264 encoders that passed a test encode on this host, in
   * preference order. A runtime failure removes an encoder from the list.
   */
  hardwareEncoders: string[];
  /** Those of them that also passed a test with pictures in the memory of the graphics card. */
  gpuPictures: string[];
  /** The host passed a test of the filters that change HDR to SDR. */
  toneMap: boolean;
  /** This FFmpeg has the initial read burst. */
  readBurst: boolean;
}

let config: TranscodeConfig = {
  maxWorkers: 2,
  idleTimeoutMs: 60_000,
  hangTimeoutMs: 15_000,
  ffmpegCommand: "ffmpeg",
  ffmpegArgs: [],
  qualityLadder: ["1080p", "720p", "480p"],
  segmentsDir: null,
  hardwareEncoders: [],
  gpuPictures: [],
  toneMap: false,
  readBurst: false,
};

/**
 * Without operator FFmpeg arguments, the plugin builds the arguments of each
 * session from its plan. Operator arguments are a template and stay verbatim.
 */
function adaptivePipeline(): boolean {
  return config.ffmpegArgs.length === 0;
}

/** True when the worker reads the source file, so a start offset can apply. */
function workerReadsInput(): boolean {
  return adaptivePipeline() || config.ffmpegArgs.includes("-i");
}

interface CopyStart {
  readonly positionMs: number;
  readonly encode: TranscodePlan;
}

interface Session {
  viewerPaused?: boolean;
  readonly sessionId: string;
  readonly fileId: string;
  readonly userId: string;
  readonly mode: "direct" | "hls";
  readonly reason: string;
  readonly client: string;
  readonly network: "local" | "remote";
  maxBitrateKbps: number;
  readonly qualities: readonly string[];
  /** Title milliseconds where the worker starts. A full-timeline session moves it. */
  streamOffsetMs: number;
  /**
   * The caller lists every segment of the title and names the segment where a
   * worker starts. Segment numbers and timestamps then count from the title start.
   */
  readonly fullTimeline: boolean;
  /** Plan of the built-in pipeline; null for direct play and operator templates. */
  plan: TranscodePlan | null;
  /** Set for a copy that starts at a keyframe before the asked position: that position, and the plan if the copy fails. */
  copyStart?: CopyStart;
  /** The player takes a stream without its oldest parts. */
  readonly sliding: boolean;
  /** The part that the player asked for last. */
  viewerSegment: number;
  /** The first part that the output folder still has. */
  firstSegment: number;
  /** Source path of the running worker, kept for a software fallback restart. */
  inputPath?: string;
  /** The worker exited after it wrote the complete stream. Its slot is free. */
  outputComplete: boolean;
  /** The playback event of the first worker is sent. */
  announced?: boolean;
  readonly audioStreamIndex: number | null;
  readonly audioLanguage: string | null;
  readonly subtitleTrackId: string | null;
  createdAt: number;
  lastActivityAt: number;
  positionMs: number;
  durationMs: number;
  closed: boolean;
  closeReason?: string;
  endedAt?: number;
}

const SEGMENT_MS = HLS_SEGMENT_SECONDS * 1000;
const sessions = new Map<string, Session>();
const workers = new Map<string, Worker>(); // sessionId -> worker
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

function requireEntry(fileId: string): LibraryEntry {
  const e = entries.get(fileId);
  if (!e) throw new ServingError("not_found", `unknown fileId ${fileId}`);
  return e;
}

/** Fail-closed visibility check. Admin callers pass "*" implicitly upstream. */
function assertVisible(userId: string, libraryId: string): void {
  const libs = viewers.get(userId);
  if (!libs || !(libs.has("*") || libs.has(libraryId)))
    throw new ServingError("forbidden", `viewer may not access library ${libraryId}`);
}

/** Fail-closed: a viewer without a grant sees no entry. */
function visibility(userId: string): (entry: LibraryEntry) => boolean {
  const libs = viewers.get(userId);
  if (!libs) return () => false;
  return libs.has("*") ? () => true : entry => libs.has(entry.libraryId);
}

/** The entries of an index bucket that the viewer sees, in catalog order. */
function visibleOf(fileIds: Iterable<string> | undefined, isVisible: (entry: LibraryEntry) => boolean): LibraryEntry[] {
  return [...fileIds ?? []].map(fileId => entries.get(fileId)!).filter(isVisible)
    .sort((a, b) => entryOrder.get(a.fileId)! - entryOrder.get(b.fileId)!);
}

function visibleEntries(userId: string): LibraryEntry[] {
  const libs = viewers.get(userId);
  if (!libs || libs.size === 0) return [];
  if (libs.has("*")) return [...entries.values()];
  if (libs.size === 1) {
    const [only] = libs;
    const ids = entriesByLibrary.get(only!);
    if (!ids) return [];
    const out: LibraryEntry[] = [];
    for (const fileId of ids) {
      const entry = entries.get(fileId);
      if (entry) out.push(entry);
    }
    if (libraryOrderDirty) out.sort((a, b) => (entryOrder.get(a.fileId) ?? 0) - (entryOrder.get(b.fileId) ?? 0));
    return out;
  }
  const out: LibraryEntry[] = [];
  for (const entry of entries.values()) {
    if (libs.has(entry.libraryId)) out.push(entry);
  }
  return out;
}

function allSubtitles(entry: LibraryEntry) {
  return [...entry.subtitles, ...(externalSubtitles.get(entry.fileId) ?? []).map(track => ({ ...track, source: "external" as const }))];
}

function resolution(entry: LibraryEntry): number {
  return entry.height ?? Number(entry.quality?.match(/(480|576|720|1080|2160|4320)p/i)?.[1] ?? 0);
}

/**
 * What a viewer can choose for a film: each file. Files of the same version have their own ID.
 * Files with the same name and quality also get their format. Core adds the folder or file name when that is the same too.
 */
function versionChoices(files: readonly LibraryEntry[], names?: Record<string, string>) {
  const choices = files.map(entry => ({
    id: files.some(other => other !== entry && other.versionId === entry.versionId) ? entry.fileId : entry.versionId,
    fileId: entry.fileId,
    profileName: names?.[entry.versionId] ?? entry.versionName ?? (entry.versionId === "default" ? "Default" : "Unavailable version"),
    quality: entry.quality && entry.quality !== "unknown" ? entry.quality : (resolution(entry) ? `${resolution(entry)}p` : "Unknown quality"),
    ...(entry.hdr ? { hdr: true } : {}),
  }));
  return choices.map((choice, index) => {
    if (!choices.some(other => other !== choice && other.profileName === choice.profileName && other.quality === choice.quality)) return choice;
    const { container, videoCodec, hdr } = files[index]!;
    return { ...choice, detail: [container.toUpperCase(), ...(videoCodec === "unknown" ? [] : [videoCodec.toUpperCase()]), ...(hdr ? ["HDR"] : [])].join(" · ") };
  });
}

function fitsCapabilities(entry: LibraryEntry, caps: BrowserCapabilities): boolean {
  if (!caps) return false;
  return !(caps.maxVideoHeight && (resolution(entry) === 0 || resolution(entry) > caps.maxVideoHeight))
    && !(caps.maxBitrateKbps && (!entry.bitrateKbps || entry.bitrateKbps > caps.maxBitrateKbps))
    && (!entry.hdr || caps.supportsHdr === true);
}

function transcodeCost(entry: LibraryEntry): number {
  const height = resolution(entry);
  // The worker outputs at most 720p. Prefer the smallest source that meets it.
  return height === 0 ? Number.MAX_SAFE_INTEGER : height >= 720 ? height : 10_000 + (720 - height);
}

function sameTitle(userId: string, entry: LibraryEntry, point: ResumePoint): boolean {
  if (point.userId !== userId) return false;
  if (point.fileId === entry.fileId) return true;
  return entry.kind === "movie" && (point.itemKey === entry.itemKey
    || (entries.get(point.fileId)?.kind === "movie" && entries.get(point.fileId)?.itemKey === entry.itemKey));
}

function watchKey(userId: string, entry: LibraryEntry): string {
  if (entry.kind !== "movie") return `${userId}:${entry.fileId}`;
  const files = movieFilesByItemKey.get(entry.itemKey);
  const hasOtherFile = files ? (files.size > 1 || (files.size === 1 && !files.has(entry.fileId))) : false;
  return hasOtherFile || resumes.has(`${userId}:movie:${entry.itemKey}`)
    ? `${userId}:movie:${entry.itemKey}` : `${userId}:${entry.fileId}`;
}

function resumeFor(userId: string, entry: LibraryEntry): ResumePoint | undefined {
  const userResumes = resumesByUser.get(userId);
  if (!userResumes || userResumes.size === 0) return undefined;
  let latest: ResumePoint | undefined;
  for (const point of userResumes.values()) {
    if (!sameTitle(userId, entry, point)) continue;
    if (!latest || point.updatedAt > latest.updatedAt) latest = point;
  }
  // Return only the authorized requested file identifier, even for legacy hidden-file progress.
  return latest ? { ...latest, fileId: entry.fileId } : undefined;
}

/** The newest saved position of each visible title that has one. The indexes give its file, so a large library costs nothing. */
function visibleProgress(userId: string): ResumePoint[] {
  const isVisible = visibility(userId);
  const points = new Map<string, ResumePoint>();
  for (const point of resumesByUser.get(userId)?.values() ?? []) {
    const source = entries.get(point.fileId);
    const movie = point.itemKey || (source?.kind === "movie" ? source.itemKey : undefined);
    const entry = movie === undefined ? source : visibleOf(movieFilesByItemKey.get(movie), isVisible).at(-1);
    if (!entry || !isVisible(entry)) continue;
    const previous = points.get(entry.fileId);
    if (!previous || point.updatedAt > previous.updatedAt) points.set(entry.fileId, { ...point, fileId: entry.fileId });
  }
  return [...points.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.fileId.localeCompare(b.fileId));
}

/** Playback at or past this share of the duration counts as complete. */
const COMPLETE_RATIO = 0.95;
const isComplete = (positionMs: number, durationMs: number) => durationMs > 0 && positionMs >= durationMs * COMPLETE_RATIO;

/** Home can continue a show from the beginning of a new episode. Other views list actual progress only. */
function continueWatchingFor(userId: string, homeStates?: ReadonlyMap<string, WatchedState>) {
  const points = visibleProgress(userId);
  const rows: Array<{ fileId: string; positionMs: number; durationMs: number; updatedAt: string; nextEpisode?: string }> = points
    .filter(r => r.positionMs > 0 && r.positionMs < r.durationMs * COMPLETE_RATIO)
    .map(({ fileId, positionMs, durationMs, updatedAt }) => ({ fileId, positionMs, durationMs, updatedAt }));
  if (homeStates?.size) {
    const active = new Set(rows.map(row => titleKey(entries.get(row.fileId)!)));
    const resets = new Map<string, string>();
    for (const point of resumesByUser.get(userId)?.values() ?? []) {
      if (!point.dismissedAt) continue;
      const source = entries.get(point.fileId);
      if (!source) continue;
      const id = watchedIdentity(source);
      if (point.dismissedAt > (resets.get(id) ?? "")) resets.set(id, point.dismissedAt);
    }
    for (const { entry, key, at } of nextEpisodes(visibility(userId), homeStates, active, resets)) {
      rows.push({ fileId: entry.fileId, positionMs: 0, durationMs: entry.durationMs ?? 0, updatedAt: at, nextEpisode: key });
    }
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.fileId.localeCompare(b.fileId));
  }
  return rows.slice(0, 20).map(({ updatedAt: _, ...row }) => row);
}

/** The title that watched state applies to: a movie with all its versions, or one episode with all its files. */
function watchedIdentity(entry: LibraryEntry): string {
  if (entry.kind === "movie") return `movie:${entry.itemKey}`;
  return isEpisodeItemKey(entry.itemKey) ? `episode:${entry.itemKey}` : `file:${entry.fileId}`;
}

interface WatchedState { watched: boolean; watchedAt?: string; unwatchedAt?: string }

/** A legacy Jellyfin unplay wrote zero after the completion. That last position then wins over the completion. */
const historyWatched = (list: ReadonlyArray<{ positionMs: number; completed: boolean }>) =>
  list[0]?.positionMs !== 0 && list.some(row => row.completed);

/**
 * Watched state of every title for one viewer. Explicit records win. Titles
 * without a record are watched when saved progress completed, so state from
 * releases before explicit records, and Jellyfin played marks, stay watched.
 */
function watchedStates(userId: string): Map<string, WatchedState> {
  const states = new Map<string, WatchedState>();
  const prefix = `${userId}:`;
  const identityOfFile = (fileId: string) => {
    const entry = entries.get(fileId);
    return entry ? watchedIdentity(entry) : `file:${fileId}`;
  };
  const legacy = (identity: string, at?: string) => {
    const current = states.get(identity);
    if (!current) states.set(identity, { watched: true, ...(at ? { watchedAt: at } : {}) });
    else if (at && (!current.watchedAt || at > current.watchedAt)) current.watchedAt = at;
  };
  const userResumes = resumesByUser.get(userId);
  if (userResumes) {
    for (const point of userResumes.values()) {
      if (!isComplete(point.positionMs, point.durationMs)) continue;
      legacy(point.itemKey ? `movie:${point.itemKey}` : identityOfFile(point.fileId), point.updatedAt);
    }
  }
  for (const [key, list] of history) {
    if (!key.startsWith(prefix) || !historyWatched(list)) continue;
    const rest = key.slice(prefix.length);
    legacy(rest.startsWith("movie:") ? rest : identityOfFile(rest));
  }
  const userWatched = watchedByUser.get(userId);
  if (userWatched) {
    for (const record of userWatched.values()) {
      states.set(record.identity, {
        watched: record.watched,
        ...(record.watchedAt ? { watchedAt: record.watchedAt } : {}),
        ...(record.unwatchedAt ? { unwatchedAt: record.unwatchedAt } : {}),
      });
    }
  }
  return states;
}

function watchedStateOf(userId: string, entry: LibraryEntry): WatchedState {
  const identity = watchedIdentity(entry);
  const explicit = watchedByUser.get(userId)?.get(identity);
  if (explicit) {
    return {
      watched: explicit.watched,
      ...(explicit.watchedAt ? { watchedAt: explicit.watchedAt } : {}),
      ...(explicit.unwatchedAt ? { unwatchedAt: explicit.unwatchedAt } : {}),
    };
  }
  return watchedStates(userId).get(identity) ?? { watched: false };
}

/** Record a completion or a manual change. A manual watch keeps an earlier completion time. */
function writeWatched(userId: string, entry: LibraryEntry, watched: boolean, at: string, completion: boolean): void {
  const identity = watchedIdentity(entry);
  const previous = watchedStateOf(userId, entry);
  setWatchedRecord(watched
    ? { userId, identity, watched: true, watchedAt: completion || !previous.watched || !previous.watchedAt ? at : previous.watchedAt }
    : { userId, identity, watched: false, ...(previous.watchedAt ? { watchedAt: previous.watchedAt } : {}), unwatchedAt: at });
}

/** An identification changes the title key but keeps the same file.
 * Keep the old mark for any other versions. The latest viewer action wins.
 * When `deferredRemovals` is provided (batch restore), old marks are copied
 * first and pruned only after all files in the batch have transferred. */
function transferWatched(previous: LibraryEntry, entry: LibraryEntry, deferredRemovals?: Set<string>): boolean {
  const from = watchedIdentity(previous);
  const identity = watchedIdentity(entry);
  if (from === identity) return false;
  const byIdentity = watchedByIdentity.get(from);
  if (!byIdentity || byIdentity.size === 0) return false;
  const marks = [...byIdentity.values()];
  const holders = entriesByWatchedIdentity.get(from);
  const shared = holders ? (holders.size > 1 || (holders.size === 1 && !holders.has(entry.fileId))) : false;
  const changedAt = (record: WatchedRecord) => record.unwatchedAt ?? record.watchedAt ?? "";
  for (const mark of marks) {
    const key = `${mark.userId}:${identity}`;
    const current = watchedRecords.get(key);
    if (!current || changedAt(mark) > changedAt(current)) setWatchedRecord({ ...mark, identity });
    if (!deferredRemovals && !shared) deleteWatchedRecord(mark.userId, from);
  }
  if (deferredRemovals && !shared) deferredRemovals.add(from);
  return true;
}

/**
 * A removed file, for example after an upgrade, leaves its saved positions and
 * their history to another file of the same movie or episode. Movies use the
 * shared title key. A newer position on the other file wins.
 */
function moveProgress(removed: LibraryEntry): void {
  const holders = [...entriesByWatchedIdentity.get(watchedIdentity(removed)) ?? []].map(fileId => entries.get(fileId)!);
  // The newest file is the replacement. Prefer the same library: its viewers are the same.
  const target = holders.filter(entry => entry.libraryId === removed.libraryId).at(-1) ?? holders.at(-1);
  if (!target) return;
  const suffix = `:${removed.fileId}`;
  const userIds = new Set([...resumesByUser.keys(), ...[...history.keys()].filter(key => key.endsWith(suffix)).map(key => key.slice(0, -suffix.length))]);
  for (const userId of userIds) {
    const from = `${userId}${suffix}`;
    const to = removed.kind === "movie" ? `${userId}:movie:${removed.itemKey}` : `${userId}:${target.fileId}`;
    const point = resumes.get(from), current = resumes.get(to);
    const newer = point !== undefined && (!current || point.updatedAt > current.updatedAt);
    if (point) {
      deleteResume(from);
      if (newer) setResume(to, { ...point, fileId: target.fileId, ...(removed.kind === "movie" ? { itemKey: removed.itemKey } : {}) });
    }
    const rows = history.get(from);
    if (rows) {
      history.delete(from);
      const kept = history.get(to) ?? [];
      history.set(to, (newer ? [...rows, ...kept] : [...kept, ...rows]).slice(0, 100));
    }
  }
}

function browseItem(e: LibraryEntry, states: ReadonlyMap<string, WatchedState>) {
  const state = states.get(watchedIdentity(e));
  return {
    fileId: e.fileId, itemKey: e.itemKey, versionId: e.versionId, title: e.title, kind: e.kind, libraryId: e.libraryId,
    watched: state?.watched === true,
    ...(state?.watchedAt ? { watchedAt: state.watchedAt } : {}),
    ...(state?.unwatchedAt ? { unwatchedAt: state.unwatchedAt } : {}),
  };
}

/** One card per title: every version of a movie, every episode of a series. Matches the web client's grouping. */
function titleKey(entry: LibraryEntry): string {
  return entry.kind === "series"
    ? `series:${seriesOfItemKey(entry.itemKey)}`
    : `movie:${entry.itemKey}`;
}

/** Numbered episodes in the same order as the player. Specials do not advance a season. */
function episodeOrder(entry: LibraryEntry) {
  const match = /[:/]S(\d{1,3})E(\d{1,4})(?:-E(\d{1,4}))?$/i.exec(entry.itemKey);
  if (!match) return;
  const season = Number(match[1]), first = Number(match[2]), last = Number(match[3] ?? first);
  if (!season || !first || last < first) return;
  return { first: season * 10_000 + first, last: season * 10_000 + last, key: formatEpisodeKey(season, first, last) };
}

/** Find the last completion, then the first available unwatched episode after it, regardless of scan order. */
function nextEpisodes(isVisible: (entry: LibraryEntry) => boolean, states: ReadonlyMap<string, WatchedState>,
  active: ReadonlySet<string>, resets: ReadonlyMap<string, string>) {
  type Candidate = { entry: LibraryEntry; first: number; key: string };
  const shows = new Map<string, { last: number; at: string; next?: Candidate }>();
  for (const [identity, state] of states) {
    if (!state.watched || identity.startsWith("movie:")) continue;
    for (const entry of visibleOf(entriesByWatchedIdentity.get(identity), isVisible)) {
      const id = titleKey(entry);
      if (entry.kind !== "series" || active.has(id)) continue;
      const episode = episodeOrder(entry);
      if (!episode) continue;
      const at = state.watchedAt ?? "";
      const previous = shows.get(id);
      if (!previous || at > previous.at || (at === previous.at && episode.last > previous.last))
        shows.set(id, { last: episode.last, at });
    }
  }
  for (const [id, show] of shows) {
    for (const entry of visibleOf(entriesByTitleKey.get(id), isVisible)) {
      if (states.get(watchedIdentity(entry))?.watched) continue;
      const episode = episodeOrder(entry);
      if (!episode || episode.last <= show.last) continue;
      const next = show.next;
      if (!next || episode.first < next.first || (episode.first === next.first && entry.fileId < next.entry.fileId))
        show.next = { entry, first: episode.first, key: episode.key };
    }
  }
  const result = [];
  for (const { next, at } of shows.values()) {
    if (!next) continue;
    // A reset dismisses this suggestion. Do not skip ahead to a later episode in its place.
    const reset = resets.get(watchedIdentity(next.entry));
    if (reset === undefined || reset < at) result.push({ entry: next.entry, key: next.key, at });
  }
  return result;
}

/** The file that Play on a title starts: for a matched show, the first episode that is not watched, as on the Series page. */
function playsFirst(title: LibraryEntry, isVisible: (entry: LibraryEntry) => boolean, states: ReadonlyMap<string, WatchedState>): LibraryEntry {
  if (!MANAGED_SERIES_KEY_RE.test(title.itemKey)) return title;
  let first: { entry: LibraryEntry; order: number } | undefined;
  for (const fileId of entriesByTitleKey.get(titleKey(title)) ?? []) {
    const entry = entries.get(fileId)!;
    if (!MANAGED_SERIES_KEY_RE.test(entry.itemKey) || !isVisible(entry)) continue;
    // Watched episodes last. Seasons in order, then specials (season 0).
    const [, season, episode] = /:S(\d+)E(\d+)/i.exec(entry.itemKey)!;
    const order = (states.get(watchedIdentity(entry))?.watched ? 1e9 : 0) + (Number(season) || 1_000) * 10_000 + Number(episode);
    if (!first || order < first.order || (order === first.order && entry.fileId.localeCompare(first.entry.fileId) < 0)) first = { entry, order };
  }
  return first?.entry ?? title;
}

/** The visible titles in catalog order: one file for each. Viewers with the same grants share them until an entry changes. */
interface HomeTitles { readonly revision: number; readonly files: number; readonly all: readonly string[]; readonly movies: readonly string[]; readonly series: readonly string[]; readonly versioned: ReadonlySet<string> }
const homeTitles = new Map<string, HomeTitles>(); // grants -> titles

function homeTitlesFor(userId: string): HomeTitles {
  const grants = [...viewers.get(userId) ?? []].sort().join("\n");
  const known = homeTitles.get(grants);
  if (known?.revision === entriesRevision) return known;
  const visible = visibleEntries(userId);
  const all = new Map<string, LibraryEntry>();
  const versioned = new Set<string>();
  for (const entry of visible) {
    if ((entry.versionId ?? "default") !== "default") versioned.add(entry.itemKey);
    const key = titleKey(entry);
    if (!all.has(key)) all.set(key, entry);
  }
  const filesOf = (kind?: string) => [...all.values()].filter(entry => !kind || entry.kind === kind).map(entry => entry.fileId);
  const titles = { revision: entriesRevision, files: visible.length, all: filesOf(), movies: filesOf("movie"), series: filesOf("series"), versioned };
  if (homeTitles.size >= 8) homeTitles.clear();
  homeTitles.set(grants, titles);
  return titles;
}

/**
 * Bounded Home data from the in-memory catalog. `shelves` names the file that plays for
 * the first `limit` titles (In your library) and, when both kinds are visible, for
 * the first `shelfLimit` movies and series. `titleTotals` counts distinct visible
 * titles per kind. `items` holds only those files and the Continue watching files.
 */
function homeView(userId: string, limit: number, shelfLimit = 18) {
  const titles = homeTitlesFor(userId);
  const isVisible = visibility(userId);
  const states = watchedStates(userId);
  const continueWatching = continueWatchingFor(userId, states);
  // With one kind only, a kind shelf repeats In your library. The web client hides it.
  const bothKinds = titles.movies.length > 0 && titles.series.length > 0;
  const plays = (fileId: string) => playsFirst(entries.get(fileId)!, isVisible, states).fileId;
  const shelves = {
    library: titles.all.slice(0, limit).map(plays),
    movies: bothKinds ? titles.movies.slice(0, shelfLimit) : [],
    series: bothKinds ? titles.series.slice(0, shelfLimit).map(plays) : [],
  };
  const picked = new Map<string, LibraryEntry>();
  for (const fileId of [...shelves.library, ...shelves.movies, ...shelves.series]) picked.set(fileId, entries.get(fileId)!);
  for (const row of continueWatching) {
    const entry = entries.get(row.fileId);
    if (entry && !picked.has(entry.fileId)) picked.set(entry.fileId, entry);
  }
  const items = [...picked.values()].map(entry => browseItem(entry, states));
  return {
    items,
    total: titles.files,
    // An empty library and a viewer without a library look the same in the counts.
    ...(viewers.get(userId)?.size ? {} : { noAccess: true }),
    titleTotals: { movie: titles.movies.length, series: titles.series.length },
    shelves,
    collections: [],
    continueWatching,
    // Version badges depend on every visible file of an item, not only the page.
    versionBadgeItemKeys: [...new Set(items.filter(item => titles.versioned.has(item.itemKey)).map(item => item.itemKey))],
  };
}

// ---- Negotiation ------------------------------------------------------------------

interface TrackSelection {
  audioStreamIndex: number | null;
  audioLanguage: string | null;
  subtitleTrackId: string | null;
}

function selectTracks(entry: LibraryEntry, caps: BrowserCapabilities, preferences?: PlaybackTrackPreferences): TrackSelection {
  const audioTracks = entry.audioTracks ?? [];
  const defaultAudio = audioTracks.find((track) => track.default) ?? audioTracks[0];
  let audio = playbackPolicy.defaultAudioLanguage === "und"
    ? defaultAudio
    : trackInLanguage(audioTracks, playbackPolicy.defaultAudioLanguage) ?? defaultAudio;
  const directSubtitles = caps?.canDirectSubtitles ?? [];
  let subtitle = playbackPolicy.subtitleMode === "always"
    ? trackInLanguage(allSubtitles(entry).filter((track) => directSubtitles.includes(track.format)), playbackPolicy.defaultSubtitleLanguage)
      ?? entry.subtitles.find((track) => track.default && directSubtitles.includes(track.format))
    : undefined;
  if (preferences?.audio) {
    audio = (preferences.audio.streamIndex === undefined ? undefined
      : audioTracks.find(track => track.streamIndex === preferences.audio!.streamIndex))
      ?? trackInLanguage(audioTracks.filter(track => track.codec === preferences.audio!.codec), String(preferences.audio.lang ?? ""))
      ?? trackInLanguage(audioTracks, String(preferences.audio.lang ?? "")) ?? audio;
  }
  if (preferences?.subtitle === null) subtitle = undefined;
  else if (preferences?.subtitle) {
    subtitle = trackInLanguage(allSubtitles(entry).filter(track => track.format === preferences.subtitle!.format
      && track.source === preferences.subtitle!.source && directSubtitles.includes(track.format)), String(preferences.subtitle.lang ?? "")) ?? subtitle;
  }
  return {
    audioStreamIndex: audio?.streamIndex ?? null,
    audioLanguage: audio?.lang ?? null,
    subtitleTrackId: subtitle?.trackId ?? null,
  };
}

function directPlayEligible(entry: LibraryEntry, caps: BrowserCapabilities, selection: TrackSelection): boolean {
  const defaultAudio = entry.audioTracks?.find((track) => track.default) ?? entry.audioTracks?.[0];
  return Boolean(
    caps &&
    typeof caps === "object" &&
    Array.isArray(caps.canPlayContainers) &&
    Array.isArray(caps.canPlayVideo) && Array.isArray(caps.canPlayAudio) &&
    isDirectPlayable(entry, caps)
    && (selection.audioStreamIndex === null || selection.audioStreamIndex === defaultAudio?.streamIndex)
  );
}

/** Viewer choices from BrowserCapabilities.playback. Invalid values are a request error. */
function playbackPreferences(caps: BrowserCapabilities | undefined): PlaybackPreferences {
  return parsePlaybackPreferences(caps && typeof caps === "object" ? caps.playback : undefined);
}

/** The viewer chose an output height below the file's known height. */
function viewerLowersQuality(entry: LibraryEntry, preferences: PlaybackPreferences): boolean {
  return preferences.height !== undefined && resolution(entry) > preferences.height;
}

const policyCeilingKbps = (network: "local" | "remote") => network === "local" ? playbackPolicy.localBitrateKbps : playbackPolicy.remoteBitrateKbps;

/** The file's known bitrate is above the ceiling that an administrator changed for this network. */
function aboveCeiling(entry: LibraryEntry, network: "local" | "remote"): boolean {
  return changedCeilings[network] && (entry.bitrateKbps ?? 0) > policyCeilingKbps(network);
}

/**
 * Direct play needs the policy, the viewer choice and the browser to allow it.
 * "direct" ignores a lower height choice, but not the policy; "transcode" always uses HLS.
 */
function directAllowed(entry: LibraryEntry, caps: BrowserCapabilities, selection: TrackSelection, preferences: PlaybackPreferences, network: "local" | "remote"): boolean {
  if (!playbackPolicy.preferDirectPlay || preferences.mode === "transcode" || aboveCeiling(entry, network)) return false;
  if (preferences.mode !== "direct" && viewerLowersQuality(entry, preferences)) return false;
  return directPlayEligible(entry, caps, selection);
}

/** Windows cannot stop and continue a process, so each stream keeps all its parts there. */
function takesSlidingStream(caps: BrowserCapabilities | undefined): boolean {
  return process.platform !== "win32" && Boolean(caps) && typeof caps === "object" && caps.slidingHls === true;
}

/** A stream that only the browser of the viewer is known to play, and not each AirPlay receiver. */
const browserOnly = (plan: TranscodePlan | null) => Boolean(plan?.fmp4 || plan?.encodeLimits);

/** The built-in pipeline plan of one HLS session, or null for an operator template. */
function planFor(
  entry: LibraryEntry,
  caps: BrowserCapabilities | undefined,
  selection: TrackSelection,
  network: "local" | "remote",
  preferences: PlaybackPreferences,
  startOffsetMs: number,
): TranscodePlan | null {
  if (!adaptivePipeline()) return null;
  const audio = entry.audioTracks?.find(track => track.streamIndex === selection.audioStreamIndex);
  return planTranscode({
    entry,
    audioCodec: audio?.codec ?? entry.audioCodec,
    preferences,
    policy: playbackPolicy,
    network,
    clientMaxHeight: caps && typeof caps === "object" ? caps.maxVideoHeight : undefined,
    clientMaxBitrateKbps: caps && typeof caps === "object" ? caps.maxBitrateKbps : undefined,
    clientHevcFormats: Array.isArray(caps?.hlsHevcFormats) ? caps.hlsHevcFormats : undefined,
    clientFmp4: caps?.hlsFmp4 === true,
    clientAv1Formats: Array.isArray(caps?.hlsAv1Formats) ? caps.hlsAv1Formats : undefined,
    clientAudioCodecs: Array.isArray(caps?.hlsAudioCodecs) ? caps.hlsAudioCodecs : undefined,
    slidingStream: takesSlidingStream(caps),
    hardwareEncoders: config.hardwareEncoders,
    gpuPictures: config.gpuPictures,
    toneMap: config.toneMap,
    readBurst: config.readBurst,
    startOffsetMs,
    forceEncode: preferences.mode === "transcode",
  });
}

function playbackReason(
  entry: LibraryEntry,
  caps: BrowserCapabilities,
  mode: "direct" | "hls",
  preferences: PlaybackPreferences,
  network: "local" | "remote",
): string {
  if (mode === "direct") return "The browser supports the file container, video codec and audio codec.";
  if (!playbackPolicy.preferDirectPlay) return "Playback policy prefers transcoding.";
  if (preferences.mode === "transcode") return "The viewer chose transcoding.";
  if (preferences.mode !== "direct" && viewerLowersQuality(entry, preferences))
    return `The viewer chose ${preferences.height}p, which is below the ${resolution(entry)}p file.`;
  if (aboveCeiling(entry, network)) return `The file has ${entry.bitrateKbps} kbps, which is above the ${network} limit of ${policyCeilingKbps(network)} kbps.`;
  if (!caps?.canPlayContainers?.includes(entry.container)) return `The browser does not support the ${entry.container} container.`;
  if (!caps?.canPlayVideo?.includes(entry.videoCodec)) return `The browser does not support ${entry.videoCodec} video.`;
  const silent = entry.audioCodec === "unknown" && entry.audioTracks?.length === 0;
  if (!silent && !caps?.canPlayAudio?.includes(entry.audioCodec)) return `The browser does not support ${entry.audioCodec} audio.`;
  if (!DIRECT_CONTAINERS.has(entry.container)) return `The ${entry.container} container cannot play directly in a browser.`;
  return "The file requires a browser-compatible HLS rendition.";
}

async function negotiate(
  entry: LibraryEntry,
  caps: BrowserCapabilities,
  userId: string,
  client: string,
  network: "local" | "remote",
  selection = selectTracks(entry, caps),
  fitsClient = true,
  startPositionMs?: unknown,
  inputPath?: string,
  /** An AirPlay receiver can get this stream, and it does not know the position. */
  forReceiver = false,
): Promise<PlaybackDecision> {
  const start = validateStartPosition(entry, startPositionMs);
  const preferences = playbackPreferences(caps);
  const direct = fitsClient && directAllowed(entry, caps, selection, preferences, network);
  const reason = fitsClient ? playbackReason(entry, caps, direct ? "direct" : "hls", preferences, network) : "The version exceeds the client resolution, HDR or bitrate capabilities.";
  if (direct) {
    const session = openSession(entry.fileId, "direct", reason, [], userId, client, network, selection);
    void emitFn?.(EventTypes.PlaybackStarted, {
      sessionId: session.sessionId,
      userId,
      fileId: entry.fileId,
      mode: "direct",
    }, { correlationId: session.sessionId });
    return session;
  }
  const encode = planFor(entry, caps, selection, network, preferences, start);
  const copy = start > 0 && inputPath ? planFor(entry, caps, selection, network, preferences, 0) : null;
  const effectiveLadder = (plan: TranscodePlan | null): readonly string[] => {
    if (!plan?.heightLimitReason) return config.qualityLadder;
    // Do not offer misleading higher quality tiers (e.g. 2160p/1080p) when software
    // HDR tone mapping caps the transcoded output at maxHeight (720p).
    const filtered = config.qualityLadder.filter((label) => {
      const parsed = Number(/(?:^|x)(\d{3,4})p?$/i.exec(label)?.[1]);
      return !Number.isFinite(parsed) || parsed <= plan.maxHeight;
    });
    return filtered.length > 0 ? filtered : [`${plan.maxHeight}p`];
  };
  const finalReason = encode?.heightLimitReason ? `${reason} ${encode.heightLimitReason}` : reason;
  if (encode && inputPath && copy?.videoEncoder === "copy" && !(forReceiver && !browserOnly(copy))) {
    const audioMap = selection.audioStreamIndex === null ? "0:a:0?" : `0:${selection.audioStreamIndex}?`;
    const startMs = await copyStartMs(config.ffmpegCommand, inputPath, entry.videoCodec, audioMap, start, config.maxWorkers, copy.fmp4);
    // The file or the viewer's access can change while FFmpeg reads.
    assertVisible(userId, requireEntry(entry.fileId).libraryId);
    if (startMs !== null)
      return openSession(entry.fileId, "hls", reason, config.qualityLadder, userId, client, network, selection, startMs, copy, false,
        { positionMs: start, encode }, takesSlidingStream(caps));
  }
  return openSession(entry.fileId, "hls", finalReason, effectiveLadder(encode), userId, client, network, selection, start, encode, false, undefined, takesSlidingStream(caps));
}

/** Unknown duration cannot validate an upper bound, so retain the zero-start fallback. */
function validateStartPosition(entry: LibraryEntry, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new ServingError("invalid_request", "startPositionMs must be a non-negative integer");
  const duration = requireEntryDuration(entry.fileId);
  return duration > 0 && value <= duration ? value : 0;
}

// ---- Transcode lifecycle ------------------------------------------------------------

function requireWorkerPlace(): void {
  if (workers.size >= config.maxWorkers)
    throw new ServingError("session_limit", `worker cap reached (${config.maxWorkers})`);
}

function spawnWorker(session: Session, inputPath?: string): void {
  if (workers.has(session.sessionId)) return;
  requireWorkerPlace();
  const dir = config.segmentsDir ? `${config.segmentsDir}/${session.sessionId}` : null;
  if (dir) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* worker output will fail visibly if this cannot be created */
    }
  }
  const template = session.plan ? buildHlsArgs(session.plan) : config.ffmpegArgs;
  if (dir && session.plan?.toneMap) {
    try {
      writeFileSync(`${dir}/${TONE_MAP_FILE}`, toneMapTable());
    } catch {
      /* FFmpeg fails without the table, and the next worker does not need it. */
    }
  }
  if (template.some((arg) => arg.includes("{{inputPath}}")) && !inputPath) {
    throw new ServingError("no_worker", "transcoder input path was not supplied");
  }
  if (inputPath) session.inputPath = inputPath;
  const args = template.map((arg, index) => {
    let resolved = arg;
    if (dir) resolved = resolved.replaceAll("{{sessionIdPlaceholder}}", dir).replaceAll("{{filterDirPlaceholder}}", () => filterPath(dir));
    if (inputPath) resolved = resolved.replaceAll("{{inputPath}}", inputPath);
    if (resolved === "0:a:0?" && session.audioStreamIndex !== null) resolved = `0:${session.audioStreamIndex}?`;
    if (template[index - 1] === "-maxrate") resolved = `${session.maxBitrateKbps}k`;
    if (template[index - 1] === "-bufsize") resolved = `${session.maxBitrateKbps * 2}k`;
    return resolved === "{{sessionId}}" ? session.sessionId : resolved;
  });
  const inputIndex = args.indexOf("-i");
  if (inputIndex >= 0) {
    const inputOptions: string[] = [];
    if (session.plan?.videoEncoder === "copy") inputOptions.push(...copyInputArgs(session.copyStart?.positionMs ?? 0));
    else if (session.streamOffsetMs > 0) inputOptions.push("-ss", String(session.streamOffsetMs / 1000));
    // Software plans must work when the policy names a missing GPU. Keep operator templates unchanged.
    const accelerate = !session.plan || (isHardwareEncoder(session.plan.videoEncoder) && !session.plan.gpuPictures);
    if (accelerate && playbackPolicy.hardwareAcceleration !== "software") inputOptions.push("-hwaccel", playbackPolicy.hardwareAcceleration);
    args.splice(inputIndex, 0, ...inputOptions);
  }
  if (args.includes("hls")) {
    // The HLS muxer ignores -fs for its segment files; the watchdog enforces the disk limit.
    const outputIndex = Math.max(0, args.length - 1);
    args.splice(outputIndex, 0, "-fs", String(playbackPolicy.transcodeCacheMaxBytes));
    if (session.fullTimeline) {
      // One second more keeps the first decode times above zero. The muxer would otherwise
      // move the timestamps of a worker that starts at 0, and only of that worker.
      args.splice(outputIndex, 0, "-output_ts_offset", String(session.streamOffsetMs / 1000 + 1),
        "-start_number", String(session.streamOffsetMs / SEGMENT_MS));
    }
  }
  let child: ChildProcess;
  try {
    child = spawn(config.ffmpegCommand, args, { stdio: "ignore" });
  } catch (err) {
    throw new ServingError("no_worker", `failed to spawn worker: ${(err as Error).message}`);
  }
  // Durable worker record: survives a kill -9 of the server so the next
  // mount can SIGKILL the orphaned pid (stateFile snapshot).
  recordWorker({ sessionId: session.sessionId, pid: child.pid ?? 0 });
  child.on("error", () => {
    // Spawn failure surfaces asynchronously on some platforms.
    void closeSession(session.sessionId, "worker_error").catch(() => undefined);
  });
  child.once("exit", (code) => workerExited(session, child, code, dir));
  workers.set(session.sessionId, {
    sessionId: session.sessionId,
    child,
    startedAt: Date.now(),
    lastProgressAt: Date.now(),
  });
  if (session.plan?.videoEncoder === "copy" && dir) {
    // A copied segment ends only at a keyframe. When the next one is far away, the player would wait too long, so
    // the exit of this worker starts the encoder.
    setTimeout(() => { if (!existsSync(`${dir}/playlist.m3u8`)) child.kill("SIGKILL"); },
      session.copyStart ? COPY_PLAYLIST_LIMIT_MS : FIRST_COPY_PLAYLIST_LIMIT_MS).unref();
  }
}

/**
 * A worker exit that the session did not request. A complete stream frees
 * the slot and keeps the session; an early failure of a copy restarts once
 * with an encoder at the same stream offset; an early hardware
 * failure restarts once with the software encoder; tone mapping that fails
 * restarts once without it; other failures close the session.
 */
function workerExited(session: Session, child: ChildProcess, code: number | null, dir: string | null): void {
  const worker = workers.get(session.sessionId);
  if (session.closed || worker?.child !== child || worker.replaced) return;
  workers.delete(session.sessionId);
  forgetWorker(session.sessionId);
  if (code === 0) {
    session.outputComplete = true;
    return;
  }
  const plan = session.plan;
  const playlistWritten = dir !== null && existsSync(`${dir}/playlist.m3u8`);
  if (plan && (plan.videoEncoder === "copy" || plan.fmp4 || isHardwareEncoder(plan.videoEncoder) || plan.toneMap) && !playlistWritten) {
    const failed = plan.videoEncoder;
    if (session.copyStart) {
      session.plan = plan.fmp4 ? plainSound(session.copyStart.encode) : session.copyStart.encode;
      delete session.copyStart;
    } else if (failed === "copy") {
      const { encodeLimits, fallbackEncoder, ...rest } = plainSound(plan);
      // The encoder can fail for another film after this plan was made.
      const encoder = fallbackEncoder && config.hardwareEncoders.includes(fallbackEncoder) ? fallbackEncoder : SOFTWARE_H264_ENCODER;
      session.plan = { ...rest, ...encodeLimits, videoEncoder: encoder, ...(config.gpuPictures.includes(encoder) ? { gpuPictures: true } : {}) };
    } else if (plan.fmp4) {
      // The copied sound can be the cause.
      session.plan = plainSound(plan);
    } else if (plan.gpuPictures) {
      // Only this film can be the cause. The same encoder takes pictures from main memory too.
      session.plan = { ...plan, gpuPictures: false };
    } else if (plan.toneMap) {
      // The filters work on this host, so this film is the likely cause. It plays with the colours of the file.
      session.plan = { ...plan, toneMap: false };
    } else {
      config.hardwareEncoders = config.hardwareEncoders.filter(encoder => encoder !== failed);
      // The encoder was the cause, not the tone mapping.
      session.plan = { ...plan, videoEncoder: SOFTWARE_H264_ENCODER, ...(plan.toneMap === false ? { toneMap: true } : {}) };
    }
    // The next worker writes other files, and it must not find the init segment of this one.
    if (plan.fmp4 && dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* No playlist names a file that stays. */ }
    session.maxBitrateKbps = session.plan.maxBitrateKbps;
    const pictures = plan.gpuPictures ? " with pictures on the graphics card" : plan.toneMap ? " with tone mapping" : "";
    logWorkerError?.(`session ${session.sessionId}: ${failed} failed${pictures} (exit ${code}); restarted with ${session.plan.videoEncoder}`);
    try {
      spawnWorker(session, session.inputPath);
      return;
    } catch (error) {
      logWorkerError?.(`session ${session.sessionId}: restart failed: ${String(error)}`);
    }
  }
  void closeSession(session.sessionId, "worker_failed").catch(() => undefined);
}

/** Stop the worker of a full-timeline session and remove its output, so that the next one starts at another segment. */
async function moveWorker(session: Session, startPositionMs: number): Promise<void> {
  const { sessionId } = session;
  const worker = workers.get(sessionId);
  if (worker) {
    worker.replaced = true;
    await stopWorker(worker.child, () => {
      if (workers.get(sessionId) !== worker) return;
      workers.delete(sessionId);
      forgetWorker(sessionId);
    }, message => logWorkerError?.(`session ${sessionId}: ${message}`));
    if (session.closed) throw new ServingError("not_found", `session ${sessionId} not active`);
  }
  // Without a free place the output stays, so the app can still play what is there. Another session can take the
  // place while the old worker stops.
  requireWorkerPlace();
  if (config.segmentsDir) {
    try {
      rmSync(`${config.segmentsDir}/${sessionId}`, { recursive: true, force: true });
    } catch {
      /* The next worker replaces a file that stays. */
    }
  }
  session.streamOffsetMs = startPositionMs;
  session.outputComplete = false;
}

function openSession(
  fileId: string,
  mode: "direct" | "hls",
  reason: string,
  qualities: readonly string[],
  userId: string,
  client = "Unknown web client",
  network: "local" | "remote" = "remote",
  selection: TrackSelection = { audioStreamIndex: null, audioLanguage: null, subtitleTrackId: null },
  startPositionMs = 0,
  plan: TranscodePlan | null = null,
  fullTimeline = false,
  copyStart?: CopyStart,
  sliding = false,
): PlaybackDecision & { reason: string } {
  const sessionId = uuidv7();
  if (!userId) throw new ServingError("invalid_request", "userId required to open a session");
  const streamOffsetMs = mode === "hls" && workerReadsInput() ? startPositionMs : 0;
  // One session produces one rendition. The built-in pipeline names its real size.
  if (plan) {
    qualities = [plan.outputWidth && plan.outputHeight ? `${plan.outputWidth}x${plan.outputHeight}` : `${plan.maxHeight}p`];
  }
  const durationMs = requireEntryDuration(fileId);
  const session: Session = {
    sessionId,
    fileId,
    userId,
    mode,
    reason,
    client: client.slice(0, 160),
    network,
    maxBitrateKbps: plan?.maxBitrateKbps ?? policyCeilingKbps(network),
    qualities,
    streamOffsetMs,
    fullTimeline,
    plan: mode === "hls" ? plan : null,
    ...(copyStart ? { copyStart } : {}),
    sliding,
    viewerSegment: 0,
    firstSegment: 0,
    outputComplete: false,
    audioStreamIndex: selection.audioStreamIndex,
    audioLanguage: selection.audioLanguage,
    subtitleTrackId: selection.subtitleTrackId,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    positionMs: copyStart?.positionMs ?? streamOffsetMs,
    durationMs,
    closed: false,
  };
  sessions.set(sessionId, session);
  if (mode === "hls") {
    void emitFn?.(EventTypes.TranscodeSessionOpened, {
      sessionId,
      fileId,
      reason,
      qualities: [...qualities],
      activeSessions: countActiveSessions(),
    }, { correlationId: sessionId });
  }
  ensureWatchdog();
  const selected = {
    ...(selection.audioLanguage ? { audioLanguage: selection.audioLanguage } : {}),
    ...(selection.subtitleTrackId ? { subtitleTrackId: selection.subtitleTrackId } : {}),
  };
  if (mode === "direct") return { mode: "direct", sessionId, streamUrl: `/api/v1/stream/${fileId}?sessionId=${encodeURIComponent(sessionId)}`, reason, ...selected };
  return {
    mode: "hls",
    sessionId,
    streamOffsetMs,
    durationMs,
    ...(fullTimeline ? { segmentMs: SEGMENT_MS } : {}),
    manifestUrl: `/api/v1/hls/${sessionId}/manifest.m3u8`,
    qualities: [...qualities],
    reason,
    ...selected,
    ...renditionFacts(session),
  };
}

/** Encoder, height and bitrate limits of an HLS session, as far as the server knows them. */
function renditionFacts(session: Session): {
  videoEncoder?: string;
  maxHeight?: number;
  maxBitrateKbps?: number;
  heightLimitReason?: string;
  bitrateLimitReason?: string;
  browserOnly?: boolean;
} {
  if (session.mode !== "hls") return {};
  if (session.plan) {
    return {
      videoEncoder: session.plan.videoEncoder,
      maxHeight: session.plan.maxHeight,
      maxBitrateKbps: session.plan.maxBitrateKbps,
      ...(session.plan.heightLimitReason ? { heightLimitReason: session.plan.heightLimitReason } : {}),
      ...(session.plan.bitrateLimitReason ? { bitrateLimitReason: session.plan.bitrateLimitReason } : {}),
      ...(browserOnly(session.plan) ? { browserOnly: true } : {}),
    };
  }
  const encoder = templateVideoEncoder(config.ffmpegArgs);
  return {
    ...(encoder ? { videoEncoder: encoder } : {}),
    ...(config.ffmpegArgs.includes("-maxrate") ? { maxBitrateKbps: session.maxBitrateKbps } : {}),
  };
}

function countActiveSessions(): number {
  let n = 0;
  for (const s of sessions.values()) if (!s.closed) n++;
  return n;
}

/** Durable worker records: sessionId -> pid, persisted in the state file. */
const durableWorkers = new Map<string, number>();

function recordWorker(rec: { sessionId: string; pid: number }): void {
  durableWorkers.set(rec.sessionId, rec.pid);
  persistState();
}

function forgetWorker(sessionId: string): void {
  if (durableWorkers.delete(sessionId)) persistState();
}

const closingSessions = new Map<string, Promise<{ closed: boolean }>>();
let logWorkerError: ((message: string) => void) | null = null;

function closeSession(sessionId: string, reason: string): Promise<{ closed: boolean }> {
  const session = sessions.get(sessionId);
  if (!session) return Promise.reject(new ServingError("not_found", `unknown session ${sessionId}`));
  if (session.closed && !workers.has(sessionId)) return Promise.resolve({ closed: true });
  const existing = closingSessions.get(sessionId);
  if (existing) return existing;
  const closing = Promise.resolve().then(() => closeSessionOnce(sessionId, reason));
  closingSessions.set(sessionId, closing);
  return closing;
}

async function closeSessionOnce(sessionId: string, reason: string): Promise<{ closed: boolean }> {
  const session = sessions.get(sessionId);
  if (!session) throw new ServingError("not_found", `unknown session ${sessionId}`);
  if (session.closed) return { closed: true };
  session.closed = true;
  session.closeReason = reason;
  session.endedAt = Date.now();
  session.lastActivityAt = session.endedAt;
  const worker = workers.get(sessionId);
  const removeOutput = () => {
    if (!config.segmentsDir) return;
    try {
      rmSync(`${config.segmentsDir}/${sessionId}`, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup after the worker exits */
    }
  };
  let completion: Promise<void> | undefined;
  const release = () => {
    if (completion) return;
    workers.delete(sessionId);
    removeOutput();
    forgetWorker(sessionId);
    closingSessions.delete(sessionId);
    completion = (async () => {
      if (session.mode === "hls") {
        await emitFn?.(EventTypes.TranscodeSessionClosed, {
          sessionId, fileId: session.fileId, reason, lifetimeMs: Date.now() - session.createdAt,
        }, { correlationId: sessionId });
      }
      await emitFn?.(EventTypes.PlaybackEnded, {
        sessionId, fileId: session.fileId, userId: session.userId, mode: session.mode, reason,
        positionMs: session.positionMs, durationMs: session.durationMs,
      }, { correlationId: sessionId });
    })();
    // Late exit can occur after the original close promise rejected.
    void completion.catch(cause => logWorkerError?.(`session ${sessionId}: ${String(cause)}`));
  };
  if (worker) {
    if (worker.paused) worker.child.kill("SIGCONT");
    await stopWorker(worker.child, release, message => logWorkerError?.(`session ${sessionId}: ${message}`));
  } else {
    release();
  }
  await completion;
  return { closed: true };
}

function assertPolicy(input: PlaybackPolicy): PlaybackPolicy {
  const integer = (value: number, min: number, max: number, name: string) => {
    if (!Number.isInteger(value) || value < min || value > max) throw new ServingError("invalid_request", `${name} is out of range`);
    return value;
  };
  const language = (value: string, name: string) => {
    if (!/^(?:und|[a-z]{2,3}(?:-[A-Z]{2})?)$/.test(value)) throw new ServingError("invalid_request", `${name} is invalid`);
    return value;
  };
  if (!["manual", "always", "off"].includes(input.subtitleMode)) throw new ServingError("invalid_request", "subtitleMode is invalid");
  if (!/^[a-z0-9_-]{2,32}$/i.test(input.hardwareAcceleration)) throw new ServingError("invalid_request", "hardwareAcceleration is invalid");
  return {
    preferDirectPlay: input.preferDirectPlay === true,
    localBitrateKbps: integer(input.localBitrateKbps, 500, 200_000, "localBitrateKbps"),
    remoteBitrateKbps: integer(input.remoteBitrateKbps, 500, 200_000, "remoteBitrateKbps"),
    maxConcurrentTranscodes: integer(input.maxConcurrentTranscodes, 1, 32, "maxConcurrentTranscodes"),
    hardwareAcceleration: input.hardwareAcceleration,
    defaultAudioLanguage: language(input.defaultAudioLanguage, "defaultAudioLanguage"),
    defaultSubtitleLanguage: language(input.defaultSubtitleLanguage, "defaultSubtitleLanguage"),
    subtitleMode: input.subtitleMode,
    transcodeCacheMaxBytes: integer(input.transcodeCacheMaxBytes, 256 * 1024 * 1024, 1024 * 1024 * 1024 * 1024, "transcodeCacheMaxBytes"),
    idleTimeoutMs: integer(input.idleTimeoutMs, 10_000, 24 * 60 * 60 * 1000, "idleTimeoutMs"),
  };
}

function setPlaybackPolicy(input: PlaybackPolicy, persist = true): PlaybackPolicy {
  const previous = playbackPolicy;
  playbackPolicy = assertPolicy(input);
  config.maxWorkers = playbackPolicy.maxConcurrentTranscodes;
  config.idleTimeoutMs = playbackPolicy.idleTimeoutMs;
  if (persist) {
    const changed = differentCeilings(playbackPolicy, previous);
    changedCeilings = { local: changedCeilings.local || changed.local, remote: changedCeilings.remote || changed.remote };
    persistState();
  }
  return playbackPolicy;
}

function sessionRecord(session: Session) {
  const entry = entries.get(session.fileId);
  return {
    sessionId: session.sessionId,
    fileId: session.fileId,
    title: entry?.title ?? "Unknown title",
    userId: session.userId,
    client: session.client,
    network: session.network,
    mode: session.mode,
    state: session.closed ? "ended" : session.viewerPaused ? "paused" : workers.has(session.sessionId) ? "transcoding"
      : session.mode === "hls" && !session.outputComplete ? "waiting" : "playing",
    positionMs: session.positionMs,
    durationMs: session.durationMs,
    startedAt: new Date(session.createdAt).toISOString(),
    endedAt: session.endedAt ? new Date(session.endedAt).toISOString() : null,
    closeReason: session.closeReason ?? null,
    workerAlive: workers.has(session.sessionId),
    maxBitrateKbps: session.maxBitrateKbps,
    ...(renditionFacts(session).videoEncoder ? { videoEncoder: renditionFacts(session).videoEncoder } : {}),
    audioLanguage: session.audioLanguage,
    subtitleTrackId: session.subtitleTrackId,
  };
}

/** Kill -9 recovery: at boot every recorded worker is presumed orphaned. */
async function cleanupOrphans(): Promise<number> {
  let killed = 0;
  for (const [sessionId, worker] of [...workers]) {
    try {
      worker.child.kill("SIGKILL");
    } catch {
      /* best effort */
    }
    workers.delete(sessionId);
    killed++;
  }
  // Durable records: pids written to the state file by a PREVIOUS (crashed)
  // instance. SIGKILL each recorded pid so no orphaned ffmpeg survives a
  // kill -9 of the server itself.
  let clearedDurable = 0;
  for (const [sessionId, pid] of [...durableWorkers]) {
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
        killed++;
      } catch {
        /* already gone — still drop the stale record */
      }
    }
    durableWorkers.delete(sessionId);
    clearedDurable++;
  }
  if (clearedDurable > 0) await persistStateAsync();
  // Sessions with no live worker but stale activity are also swept once at
  // mount so a crashed server never leaves phantom sessions behind.
  for (const s of [...sessions.values()]) {
    if (!s.closed && !workers.has(s.sessionId)) {
      s.closed = true;
      s.closeReason = "startup_cleanup";
      await emitFn?.(EventTypes.TranscodeSessionClosed, {
        sessionId: s.sessionId,
        fileId: s.fileId,
        reason: "startup_cleanup",
      });
    }
  }
  return killed;
}

const DISK_CHECK_INTERVAL_MS = 5_000;
const lastDiskCheck = new Map<string, number>();

/**
 * The HLS muxer does not apply -fs to its segment files, so the watchdog
 * measures each running session's output folder against the policy limit.
 */
function overDiskLimit(sessionId: string, now: number): boolean {
  if (!config.segmentsDir) return false;
  if (now - (lastDiskCheck.get(sessionId) ?? 0) < DISK_CHECK_INTERVAL_MS) return false;
  lastDiskCheck.set(sessionId, now);
  const dir = `${config.segmentsDir}/${sessionId}`;
  let total = 0;
  try {
    for (const name of readdirSync(dir)) {
      try { total += statSync(`${dir}/${name}`).size; } catch { /* A temporary file can disappear. */ }
    }
  } catch {
    return false;
  }
  return total > playbackPolicy.transcodeCacheMaxBytes;
}

/** No copy writes faster than this. After a pause, FFmpeg reads at full speed until it is back on its own clock. */
const MAX_WRITE_BYTES_PER_MS = 2_000_000;

let endsWorkersOnExit = false;
/** The server ends this process without an unmount. A running FFmpeg ends alone, but a stopped one would stay for ever. */
function endWorkersOnExit(): void {
  if (endsWorkersOnExit) return;
  endsWorkersOnExit = true;
  process.on("exit", () => { for (const worker of workers.values()) worker.child.kill("SIGKILL"); });
  process.once("SIGTERM", () => process.exit(143));
  process.once("SIGINT", () => process.exit(130));
}

/** Delete stored parts behind the viewer, and stop the worker while there is no room for more. */
function slideStream(session: Session, worker: Worker): void {
  const dir = `${config.segmentsDir}/${session.sessionId}`;
  let room: ReturnType<typeof makeRoom>;
  try { room = makeRoom(dir, playbackPolicy.transcodeCacheMaxBytes, session.viewerSegment); } catch { return; /* No output yet. */ }
  if (room.firstSegment !== null) session.firstSegment = room.firstSegment;
  if (room.full) endWorkersOnExit();
  if (room.full !== (worker.paused === true) && worker.child.kill(room.full ? "SIGSTOP" : "SIGCONT")) worker.paused = room.full;
  clearTimeout(worker.roomCheck);
  const fullAfterMs = room.freeBytes / MAX_WRITE_BYTES_PER_MS;
  if (worker.paused || fullAfterMs > 1000) return;
  worker.roomCheck = setTimeout(() => { if (!session.closed && workers.get(session.sessionId) === worker) slideStream(session, worker); }, Math.max(20, fullAfterMs));
  worker.roomCheck.unref();
}

/** When the encoder of a session last wrote output, or 0 when it wrote nothing that can be seen. */
function lastOutputAt(sessionId: string): number {
  if (!config.segmentsDir) return 0;
  const dir = `${config.segmentsDir}/${sessionId}`;
  let latest = 0;
  try {
    for (const name of readdirSync(dir)) {
      try { latest = Math.max(latest, statSync(`${dir}/${name}`).mtimeMs); } catch { /* A temporary file can disappear. */ }
    }
  } catch { /* No output yet. */ }
  return latest;
}

function ensureWatchdog(): void {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    const now = Date.now();
    for (const s of [...sessions.values()]) {
      if (s.closed) {
        // Keep closed sessions queryable for a grace period so clients can
        // observe WHY their session ended (idle/hang/cancel); prune only
        // long-stale ones.
        if (!workers.has(s.sessionId) && now - s.lastActivityAt > config.idleTimeoutMs * 10 + 60_000) {
          sessions.delete(s.sessionId);
          closingSessions.delete(s.sessionId);
          lastDiskCheck.delete(s.sessionId);
        }
        continue;
      }
      if (now - s.lastActivityAt > config.idleTimeoutMs) {
        void closeSession(s.sessionId, "idle_timeout").catch(() => undefined);
        continue;
      }
      const w = workers.get(s.sessionId);
      if (w && s.sliding && config.segmentsDir) {
        slideStream(s, w);
        // It waits for the viewer, so it does not hang.
        if (w.paused) { w.lastProgressAt = now; continue; }
      }
      // A silent client is the case of the idle limit above. Only an encoder without output hangs.
      if (w && now - w.lastProgressAt > config.hangTimeoutMs) w.lastProgressAt = Math.max(w.lastProgressAt, Math.min(now, lastOutputAt(s.sessionId)));
      if (w && now - w.lastProgressAt > config.hangTimeoutMs) {
        void closeSession(s.sessionId, "hang_watchdog").catch(() => undefined);
        continue;
      }
      if (w && overDiskLimit(s.sessionId, now)) {
        void closeSession(s.sessionId, "cache_limit").catch(() => undefined);
      }
    }
  }, 1000);
  // Never hold the event loop open on shutdown.
  watchdogTimer.unref?.();
}

// ---- Handlers ------------------------------------------------------------------------

const plugin: PluginDefinition = definePlugin({
  manifest,
  async mount(ctx) {
    emitFn = async (type, payload, opts) => ctx.emit(type, payload, opts);
    logWorkerError = message => ctx.log("error", message);
    storeBridge = ctx.storage ?? null;
    ensureRoots(ctx.config);
    if (typeof ctx.config["stateFile"] === "string" && ctx.config["stateFile"]) {
      stateFile = ctx.config["stateFile"];
    }
    // Restore from the durable document store (preferred) or the legacy
    // snapshot file; orphan-worker cleanup runs AFTER restore so recorded
    // pids from a crashed instance are killed during startup.
    const startup = (async () => {
      await restoreState();
      const orphans = await cleanupOrphans();
      // During an update the old process still runs, and it can write a full document over this one. The first
      // request arrives after its end, so only a full document from then on can carry a journal.
      savedRevision = null;
      ctx.log("info", `serving mounted; cleaned ${orphans} orphaned worker record(s)`);
    })();
    startupPromise = startup;
    try {
      await startup;
    } finally {
      if (startupPromise === startup) startupPromise = null;
    }
  },
  async unmount(ctx) {
    try {
      await startupPromise;
      const results = await Promise.allSettled([...sessions.values()]
        .filter(session => !session.closed || workers.has(session.sessionId))
        .map(session => closeSession(session.sessionId, "unmount")));
      for (const result of results) {
        if (result.status === "rejected") ctx.log("error", `session close failed during unmount: ${String(result.reason)}`);
      }
    } finally {
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      await persistChain;
      if (statePersistedGen < stateWriteGen || pendingScanEntries > 0) {
        if (storeBridge) {
          await persistStateAsync();
        } else if (stateFile) {
          pendingScanEntries = 0;
          writeLegacyStateFile();
          statePersistedGen = stateWriteGen;
        }
      }
      emitFn = null;
      storeBridge = null;
      logWorkerError = null;
      ctx.log("info", "serving unmounted");
    }
  },
  handlers: {
    [SERVING_CAPABILITY]: async (operation, payload) => {
      switch (operation) {
        case "configure": {
          const c = payload as Partial<TranscodeConfig>;
          if (typeof c.maxWorkers === "number" && Number.isInteger(c.maxWorkers) && c.maxWorkers >= 1)
            config.maxWorkers = c.maxWorkers;
          if (typeof c.idleTimeoutMs === "number" && c.idleTimeoutMs > 0) config.idleTimeoutMs = c.idleTimeoutMs;
          if (typeof c.hangTimeoutMs === "number" && c.hangTimeoutMs > 0) config.hangTimeoutMs = c.hangTimeoutMs;
          if (typeof c.ffmpegCommand === "string" && c.ffmpegCommand.length > 0)
            config.ffmpegCommand = c.ffmpegCommand;
          if (Array.isArray(c.ffmpegArgs))
            config.ffmpegArgs = (c.ffmpegArgs as unknown[]).map((a) => String(a));
          if (Array.isArray(c.qualityLadder)) config.qualityLadder = (c.qualityLadder as unknown[]).map((a) => String(a));
          if (typeof c.segmentsDir === "string" && c.segmentsDir.length > 0) config.segmentsDir = c.segmentsDir;
          if (c.segmentsDir === null) config.segmentsDir = null;
          if (Array.isArray(c.hardwareEncoders))
            config.hardwareEncoders = (c.hardwareEncoders as unknown[]).filter((a): a is string => typeof a === "string" && isHardwareEncoder(a));
          if (Array.isArray(c.gpuPictures)) config.gpuPictures = config.hardwareEncoders.filter(encoder => (c.gpuPictures as unknown[]).includes(encoder));
          if (typeof c.toneMap === "boolean") config.toneMap = c.toneMap;
          if (typeof c.readBurst === "boolean") config.readBurst = c.readBurst;
          return { configured: true, maxWorkers: config.maxWorkers, batchRestore: true, scanSnapshots: true };
        }
        case "playback-policy":
          return {
            policy: playbackPolicy,
            hardwareEncoder: config.ffmpegArgs.length ? null : hardwareEncoderFor(playbackPolicy.hardwareAcceleration, config.hardwareEncoders, config.gpuPictures),
          };
        case "set-playback-policy": {
          const policy = setPlaybackPolicy(payload as unknown as PlaybackPolicy);
          await emitFn?.(EventTypes.PlaybackPolicyUpdated, {
            maxConcurrentTranscodes: policy.maxConcurrentTranscodes,
            preferDirectPlay: policy.preferDirectPlay,
            hardwareAcceleration: policy.hardwareAcceleration,
          });
          return { policy };
        }
        case "playback-sessions": {
          const recentCutoff = Date.now() - 60 * 60 * 1000;
          return {
            sessions: [...sessions.values()]
              .filter((session) => !session.closed || (session.endedAt ?? 0) >= recentCutoff)
              .sort((a, b) => b.createdAt - a.createdAt)
              .map(sessionRecord),
          };
        }
        case "preview-decision": {
          const entry = requireEntry(String(payload.fileId ?? ""));
          const rawCaps = payload.capabilities as BrowserCapabilities;
          // Fill in standard HLS copy formats when a compatibility preview declares
          // browser HEVC/AV1 support without listing per-pixel-format arrays explicitly.
          const canVideo = Array.isArray(rawCaps?.canPlayVideo) ? rawCaps.canPlayVideo : [];
          const supportsHevc = canVideo.includes("hevc");
          const supportsAv1 = canVideo.includes("av1");
          const caps: BrowserCapabilities = {
            ...rawCaps,
            ...(rawCaps?.hlsFmp4 === undefined && (supportsHevc || supportsAv1) ? { hlsFmp4: true } : {}),
            ...(rawCaps?.hlsHevcFormats === undefined && supportsHevc ? { hlsHevcFormats: ["yuv420p", "yuv420p10le", "yuv420p10le/hdr10", "yuv420p10le/hlg"] } : {}),
            ...(rawCaps?.hlsAv1Formats === undefined && supportsAv1 ? { hlsAv1Formats: ["yuv420p", "yuv420p10le", "yuv420p10le/hdr10", "yuv420p10le/hlg"] } : {}),
          };
          const network = payload.network === "local" ? "local" : "remote";
          const selection = selectTracks(entry, caps);
          const preferences = playbackPreferences(caps);
          const mode = directAllowed(entry, caps, selection, preferences, network) ? "direct" : "hls";
          const plan = mode === "hls" ? planFor(entry, caps, selection, network, preferences, 0) : null;
          const video = mode === "direct" ? `${entry.videoCodec} passthrough`
            : plan?.videoEncoder === "copy" ? `${entry.videoCodec} remux`
              : `${entry.videoCodec} to H.264${plan ? ` (${plan.videoEncoder})` : ""}`;
          const audio = mode === "direct" ? `${entry.audioCodec} passthrough`
            : plan?.audio === "copy" ? `${entry.audioCodec} remux` : `${entry.audioCodec} to AAC`;
          const baseReason = playbackReason(entry, caps, mode, preferences, network);
          const notes = [plan?.heightLimitReason, plan?.bitrateLimitReason].filter((note): note is string => Boolean(note));
          return {
            fileId: entry.fileId,
            title: entry.title,
            mode,
            reason: notes.length ? `${baseReason} ${notes.join(" ")}` : baseReason,
            video,
            audio: `${selection.audioLanguage ?? "default"} · ${audio}`,
            subtitles: selection.subtitleTrackId ?? playbackPolicy.subtitleMode,
            maxBitrateKbps: plan?.maxBitrateKbps ?? policyCeilingKbps(network),
            ...(plan?.bitrateLimitReason ? { bitrateLimitReason: plan.bitrateLimitReason } : {}),
            ...(plan?.heightLimitReason ? { heightLimitReason: plan.heightLimitReason } : {}),
            ...(plan ? { videoEncoder: plan.videoEncoder, maxHeight: plan.maxHeight } : {}),
            network,
          };
        }

        // ---- Catalog registration (synthetic fixtures in tests) ----
        case "restore-entries": {
          const batch = payload.entries as LibraryEntry[];
          if (!Array.isArray(batch)) throw new ServingError("invalid_request", "entries required");
          if (payload.reset) restoring = new Map();
          if (!restoring) throw new ServingError("invalid_request", "restore not started");
          const durations: Array<[string, number]> = [];
          for (const entry of batch) {
            // Previous releases saved the summary only in the serving snapshot.
            // Never restore its membership, titles or grants over the current catalog.
            const old = entries.get(entry.fileId);
            if (!entry.sizeBytes && old && sameSource(entry, old)) {
              restoring.set(entry.fileId, withMediaFacts(entry, old));
              if (old.durationMs) durations.push([entry.fileId, old.durationMs]);
            } else restoring.set(entry.fileId, entry);
          }
          if (payload.final) {
            // A crash can leave identification committed only in the catalogue.
            // Transfer marks after the complete replacement has arrived; defer
            // pruning old identities until every file in the batch has copied them.
            const previousEntries = entries;
            entries = restoring;
            restoring = undefined;
            rebuildEntryIndexes();
            const deferredRemovals = new Set<string>();
            for (const entry of entries.values()) {
              const old = previousEntries.get(entry.fileId);
              if (old) transferWatched(old, entry, deferredRemovals);
            }
            for (const oldIdentity of deferredRemovals) {
              if (entriesByWatchedIdentity.has(oldIdentity)) continue;
              const byId = watchedByIdentity.get(oldIdentity);
              if (!byId) continue;
              for (const userId of [...byId.keys()]) deleteWatchedRecord(userId, oldIdentity);
            }
            persistState();
          }
          return { restored: batch.length, durations };
        }
        case "update-media-facts": {
          const facts = payload as unknown as LibraryEntry;
          const current = entries.get(facts.fileId);
          if (!current || !sameSource(current, facts)) return { updated: false };
          const next = withMediaFacts(current, facts);
          entries.set(current.fileId, next);
          // Each playback start sends the facts again. The same facts need no full document.
          if (!isDeepStrictEqual(withMediaFacts(current, current), next)) {
            changed();
            markStateChanged();
          }
          return { updated: true };
        }
        case "flush-scan": {
          if (pendingScanEntries) persistState();
          return { flushed: true };
        }
        case "flush-watch": {
          // The server stops. One full document then holds everything, also for a release without the journal.
          const complete = watchChangeCount() === 0 && statePersistedGen >= stateWriteGen;
          return { flushed: complete || await persistStateAsync() };
        }
        case "register-scan-entry":
        case "register-entry": {
          const e = payload as unknown as LibraryEntry;
          if (!e || typeof e !== "object") throw new ServingError("invalid_request", "entry required");
          for (const k of ["fileId", "itemKey", "title", "libraryId"] as const)
            if (typeof e[k] !== "string" || !(e[k] as string).length)
              throw new ServingError("invalid_request", `${k} required`);
          const scanning = operation === "register-scan-entry";
          const previous = entries.get(e.fileId);
          let entry: LibraryEntry = { ...e, versionId: e.versionId ?? "default" };
          // An identification-only update can lack a probe on a legacy installation.
          // Preserve facts for the same file when only the catalog identity changes.
          if (!entry.sizeBytes && previous?.itemKey.startsWith("existing:") && !entry.itemKey.startsWith("existing:")
            && sameSource({ ...entry, itemKey: previous.itemKey }, previous)) {
            entry = withMediaFacts(entry, previous);
          }
          if (scanning && isDeepStrictEqual(previous, entry)) return { registered: e.fileId };
          setEntry(entry);
          if (previous) transferWatched(previous, entry);
          // Embedded subtitle content may be declared inline at registration:
          // each track with a `content` field becomes servable by trackId.
          for (const t of e.subtitles ?? []) {
            const content = (t as unknown as { content?: unknown }).content;
            if (typeof content === "string" && typeof t.trackId === "string")
              embeddedSubtitleContent.set(t.trackId, { fileId: e.fileId, content });
          }
          if (!scanning || ++pendingScanEntries >= SCAN_CHECKPOINT) {
            persistState();
          } else {
            markStateChanged();
          }
          return { registered: e.fileId };
        }
        case "remove-entry": {
          const fileId = String(payload.fileId ?? "");
          const removed = entries.get(fileId);
          if (!removed || !deleteEntry(fileId)) throw new ServingError("not_found", `unknown fileId ${fileId}`);
          moveProgress(removed);
          persistState();
          return { removed: fileId };
        }

        // ---- Viewer accounts / visibility ----
        /** While it is the same, `lookup`, `browse`, `history` and `set-viewer` with the same payload give the same answer. */
        case "revision":
          return revisionAnswer(`${revisionEpoch}:${changes}`);
        case "set-viewer": {
          const userId = String(payload.userId ?? "");
          if (!userId) throw new ServingError("invalid_request", "userId required");
          const libs = Array.isArray(payload.libraries) ? (payload.libraries as unknown[]).map(String) : [];
          const next = new Set(libs);
          const previous = viewers.get(userId);
          viewers.set(userId, next);
          // Every authenticated request refreshes grants. Persist only when they changed.
          if (!previous || previous.size !== next.size || [...next].some(lib => !previous.has(lib))) {
            touchViewer(userId);
            persistState();
          }
          return { userId, libraries: libs, revision: browseRevision(userId) };
        }

        case "lookup": {
          const userId = String(payload.userId ?? "");
          if (!userId) throw new ServingError("invalid_request", "userId required");
          const libs = viewers.get(userId);
          if (!libs || libs.size === 0) return { items: [], collections: [], continueWatching: [] };
          const isAll = libs.has("*");
          const isVisible = (entry: LibraryEntry) => isAll || libs.has(entry.libraryId);
          const picked = new Map<string, LibraryEntry>();
          const fileIds = Array.isArray(payload.fileIds) ? payload.fileIds : [];
          for (const raw of fileIds) {
            const entry = entries.get(String(raw ?? ""));
            if (entry && isVisible(entry)) picked.set(entry.fileId, entry);
          }
          const itemKeys = Array.isArray(payload.itemKeys) ? payload.itemKeys : [];
          for (const raw of itemKeys) {
            const ids = entriesByItemKey.get(String(raw ?? ""));
            if (!ids) continue;
            for (const fileId of ids) {
              const entry = entries.get(fileId);
              if (entry && isVisible(entry)) picked.set(entry.fileId, entry);
            }
          }
          const titleKeys = Array.isArray(payload.titleKeys) ? payload.titleKeys : [];
          for (const raw of titleKeys) {
            const ids = entriesByTitleKey.get(String(raw ?? ""));
            if (!ids) continue;
            // Pick the first visible entry in catalog insertion order for this saved title.
            let best: LibraryEntry | undefined;
            let bestOrder = Number.POSITIVE_INFINITY;
            for (const fileId of ids) {
              const entry = entries.get(fileId);
              if (!entry || !isVisible(entry)) continue;
              const ord = entryOrder.get(fileId) ?? Number.POSITIVE_INFINITY;
              if (ord < bestOrder) { best = entry; bestOrder = ord; }
            }
            if (best) picked.set(best.fileId, best);
          }
          const ordered = [...picked.values()].sort((a, b) => (entryOrder.get(a.fileId) ?? 0) - (entryOrder.get(b.fileId) ?? 0));
          const states = watchedStates(userId);
          const items = ordered.map((entry) => browseItem(entry, states));
          return { items, collections: [], continueWatching: [] };
        }

        case "browse": {
          const userId = String(payload.userId ?? "");
          if (!userId) throw new ServingError("invalid_request", "userId required");
          // Only what changes without a new revision, for a caller that kept the items.
          if (payload.view === "progress") return { items: [], collections: [], continueWatching: continueWatchingFor(userId) };
          if (payload.view === "home") return homeView(userId, Math.min(50, Math.max(1, Number(payload.limit) || 12)));
          const seriesOf = typeof payload.seriesOf === "string" ? payload.seriesOf : undefined;
          const kindFilter = payload.kind === "movie" || payload.kind === "series" ? payload.kind : undefined;
          if (seriesOf !== undefined) {
            const libs = viewers.get(userId);
            const target = entries.get(seriesOf);
            if (!libs || !target || !isSeriesEntry(target) || !(libs.has("*") || libs.has(target.libraryId))) {
              return { items: [], collections: [], continueWatching: [] };
            }
            if (MANAGED_SERIES_KEY_RE.test(target.itemKey) && unmanagedSeriesFiles.size === 0) {
              const isAll = libs.has("*");
              const ids = entriesByTitleKey.get(titleKey(target));
              const matched: LibraryEntry[] = [];
              if (ids) {
                for (const fileId of ids) {
                  const entry = entries.get(fileId);
                  if (entry && (isAll || libs.has(entry.libraryId))) matched.push(entry);
                }
              }
              matched.sort((a, b) => (entryOrder.get(a.fileId) ?? 0) - (entryOrder.get(b.fileId) ?? 0));
              const states = watchedStates(userId);
              const items = matched.map((entry) => browseItem(entry, states));
              return { items, collections: [], continueWatching: [] };
            }
          }
          const visible = visibleEntries(userId);
          const effectiveKind = seriesOf !== undefined ? "series" : kindFilter;
          const filtered = effectiveKind
            ? visible.filter((entry) => effectiveKind === "series" ? isSeriesEntry(entry) : entry.kind === effectiveKind)
            : visible;
          const states = watchedStates(userId);
          const items = new Array<ReturnType<typeof browseItem>>(filtered.length);
          if (effectiveKind) {
            for (let i = 0; i < filtered.length; i++) items[i] = browseItem(filtered[i]!, states);
            return { items, collections: [], continueWatching: [] };
          }
          const byKind = new Map<string, string[]>();
          for (let i = 0; i < visible.length; i++) {
            const entry = visible[i]!;
            items[i] = browseItem(entry, states);
            let list = byKind.get(entry.kind);
            if (!list) byKind.set(entry.kind, list = []);
            list.push(entry.fileId);
          }
          const collections = [...byKind.entries()].map(([kind, fileIds]) => ({
            name: kind === "series" ? "Series" : "Movies",
            fileIds,
          }));
          return { items, collections, continueWatching: continueWatchingFor(userId) };
        }

        case "authorize": {
          // Single choke point used by core HTTP before ANY byte leaves:
          // metadata, media, subtitles, playlists, segments, WS updates.
          const userId = String(payload.userId ?? "");
          const fileId = String(payload.fileId ?? "");
          if (!fileId) throw new ServingError("invalid_request", "fileId required");
          const entry = requireEntry(fileId);
          if (!userId) throw new ServingError("invalid_request", "userId required");
          assertVisible(userId, entry.libraryId);
          return { allowed: true, libraryId: entry.libraryId };
        }

        // ---- Negotiation ----
        case "playback-candidates":
        case "playback-versions":
        case "playback-choice":
        case "negotiate": {
          const userId = String(payload.userId ?? "");
          const requested = requireEntry(String(payload.fileId ?? ""));
          assertVisible(userId, requested.libraryId);
          const libs = viewers.get(userId);
          let visible: LibraryEntry[];
          if (requested.kind === "movie") {
            const ids = movieFilesByItemKey.get(requested.itemKey);
            visible = [];
            if (ids && libs) {
              const isAll = libs.has("*");
              for (const fileId of ids) {
                const entry = entries.get(fileId);
                if (entry && (isAll || libs.has(entry.libraryId))) visible.push(entry);
              }
            }
          } else {
            visible = [requested];
          }
          if (operation === "playback-candidates") return visible.map(entry => entry.fileId);
          const names = payload.versionNames as Record<string, string> | undefined;
          if (operation === "playback-versions") return versionChoices(visible.sort((a, b) => resolution(b) - resolution(a)
            || (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0) || a.fileId.localeCompare(b.fileId)), names);
          // Use only current, authorized candidates, even if the viewer's grants
          // or catalog changed while the server inspected the files.
          const prepared = payload.prepared as string[] | undefined;
          const candidates = prepared ? visible.filter(entry => prepared.includes(entry.fileId)) : visible;
          if (!candidates.length) throw new ServingError("not_found", "no playable file");
          const caps = payload.capabilities as BrowserCapabilities;
          const preferences = payload.trackPreferences as PlaybackTrackPreferences | undefined;
          if (preferences?.audio?.streamIndex !== undefined
            && (!Number.isSafeInteger(preferences.audio.streamIndex) || preferences.audio.streamIndex < 0))
            throw new ServingError("invalid_request", "audio streamIndex must be a non-negative integer");
          const viewerChoices = playbackPreferences(caps);
          const network = payload.network === "local" ? "local" : "remote";
          const rankedFiles = candidates.map(entry => {
            const selection = selectTracks(entry, caps, preferences);
            return { entry, selection, direct: fitsCapabilities(entry, caps)
              && directAllowed(entry, caps, selection, viewerChoices, network) };
          }).sort((a, b) => Number(b.direct) - Number(a.direct)
            || (a.direct ? resolution(b.entry) - resolution(a.entry) : transcodeCost(a.entry) - transcodeCost(b.entry))
            || (a.direct ? (b.entry.bitrateKbps ?? 0) - (a.entry.bitrateKbps ?? 0) : a.entry.sizeBytes - b.entry.sizeBytes)
            || a.entry.fileId.localeCompare(b.entry.fileId));
          // Without a choice, each version plays its best visible file.
          const seenVersions = new Set<string>();
          const ranked = rankedFiles.filter(({ entry }) => {
            if (seenVersions.has(entry.versionId)) return false;
            seenVersions.add(entry.versionId);
            return true;
          });
          const explicit = payload.versionId;
          if (explicit !== undefined && (typeof explicit !== "string" || !explicit.length))
            throw new ServingError("invalid_request", "versionId must be a non-empty string");
          // The version that the person opened wins, unless they opened a card for the whole film. Another one starts when only that one plays directly,
          // or when the saved limit or the chosen quality is lower than the opened version.
          const opened = ranked.find(row => row.entry.versionId === requested.versionId);
          const opens = payload.anyVersion !== true && opened !== undefined && (opened.direct || (!ranked[0]!.direct
            && !aboveCeiling(opened.entry, network) && !viewerLowersQuality(opened.entry, viewerChoices)));
          const chosen = explicit !== undefined
            ? ranked.find(row => row.entry.versionId === explicit) ?? rankedFiles.find(row => row.entry.fileId === explicit)
            : opens ? opened : ranked[0]!;
          if (!chosen) throw new ServingError("forbidden", "version is not available to this viewer");
          // The title page wakes the disk of this file. It opens no session.
          if (operation === "playback-choice") return { fileId: chosen.entry.fileId };
          const multi = candidates.length > 1;
          const inputPaths = payload.inputPaths as Record<string, string> | undefined;
          const decision = await negotiate(chosen.entry, caps, userId,
            typeof payload.client === "string" ? payload.client : "Unknown web client",
            network, chosen.selection,
            !multi || fitsCapabilities(chosen.entry, caps), payload.startPositionMs, inputPaths?.[chosen.entry.fileId],
            payload.forReceiver === true);
          const audioTracks = chosen.entry.audioTracks ?? [];
          const selectedAudioTrack = audioTracks.find(track => track.streamIndex === chosen.selection.audioStreamIndex);
          // Core knows the subtitles on disk. It selects one when the policy wants a subtitle and none is chosen here.
          const wanted = playbackPolicy.subtitleMode === "always" && preferences?.subtitle === undefined && !chosen.selection.subtitleTrackId
            ? { policySubtitleLanguage: playbackPolicy.defaultSubtitleLanguage } : {};
          const mediaInfo = { videoCodec: chosen.entry.videoCodec, audioCodec: selectedAudioTrack?.codec ?? chosen.entry.audioCodec, height: chosen.entry.height,
            ...(chosen.entry.hdr ? { hdr: true, hdrKind: chosen.entry.hdrKind } : {}) };
          if (!multi && explicit === undefined) return { decision, audioTracks, selectedAudioTrack, mediaInfo, ...wanted };
          const versions = versionChoices(rankedFiles.map(row => row.entry), names);
          const subtitle = allSubtitles(chosen.entry).find(track => track.trackId === chosen.selection.subtitleTrackId);
          const trackFallbacks: string[] = [];
          if (preferences?.audio && (!selectedAudioTrack || languageCode(selectedAudioTrack.lang) !== languageCode(String(preferences.audio.lang ?? ""))
            || selectedAudioTrack.codec !== preferences.audio.codec)) trackFallbacks.push("audio");
          if (preferences?.subtitle && (!subtitle || languageCode(subtitle.lang) !== languageCode(String(preferences.subtitle.lang ?? ""))
            || subtitle.format !== preferences.subtitle.format || subtitle.source !== preferences.subtitle.source)) trackFallbacks.push("subtitle");
          return { decision, fileId: chosen.entry.fileId, versionId: versions.find(version => version.fileId === chosen.entry.fileId)!.id,
            selectionReason: explicit !== undefined || chosen !== ranked[0] ? "Selected by the viewer."
              : chosen.direct ? "Highest-quality direct-play version within the client capabilities."
                : "Selected the lowest-cost source for HLS playback.",
            versions: versions.map((version, index) => ({ ...version, directPlay: rankedFiles[index]!.direct })),
            audioTracks, mediaInfo, ...wanted, ...(selectedAudioTrack ? { selectedAudioTrack } : {}), trackFallbacks,
          };
        }

        // ---- Watch state ----
        case "resume-point": {
          const userId = String(payload.userId ?? "");
          const fileId = String(payload.fileId ?? "");
          const entry = requireEntry(fileId);
          assertVisible(userId, entry.libraryId);
          const existing = resumeFor(userId, entry);
          return {
            resumePoint: existing ?? null,
          };
        }
        case "set-resume": {
          const userId = String(payload.userId ?? "");
          const fileId = String(payload.fileId ?? "");
          const entry = requireEntry(fileId);
          assertVisible(userId, entry.libraryId);
          const positionMs = Number(payload.positionMs);
          if (!Number.isFinite(positionMs) || positionMs < 0)
            throw new ServingError("invalid_request", "positionMs must be >= 0");
          const key = watchKey(userId, entry);
          const prev = resumeFor(userId, entry);
          const durationMs =
            payload.durationMs !== undefined
              ? Number(payload.durationMs)
              : // Fall back to the duration already recorded for this item so
                // progress updates that omit it stay comparable.
                prev?.durationMs && prev.durationMs > 0
                ? prev.durationMs
                : requireEntryDuration(fileId);
          if (!Number.isFinite(durationMs) || durationMs < 0)
            throw new ServingError("invalid_request", "durationMs must be >= 0");
          // Monotonic guard EXCEPT explicit rewind (user seeked back):
          // a late-arriving older progress event must not clobber newer.
          const isRewind = payload.allowRewind === true;
          if (prev && !isRewind && positionMs < prev.positionMs - 1000) {
            return { accepted: false, resumePoint: prev };
          }
          // Older versions saved no record of a watched title: its completed
          // point or history row marks it. A rewind (a second viewing, Play
          // again, Remove from Continue watching) replaces or hides that point.
          // Keep the inferred mark before the resume and history change.
          // An explicit mark, including an unwatch, stays as it is.
          const identity = watchedIdentity(entry);
          if (isRewind && prev && prev.positionMs > 0 && !watchedByUser.get(userId)?.get(identity)) {
            const inferred = watchedStates(userId).get(identity);
            if (inferred?.watched)
              setWatchedRecord({ userId, identity, watched: true, ...(inferred.watchedAt ? { watchedAt: inferred.watchedAt } : {}) });
          }
          const updatedAt = new Date().toISOString();
          const dismissedAt = entry.kind === "series" && positionMs === 0 ? (isRewind ? updatedAt : prev?.dismissedAt) : undefined;
          const point: ResumePoint = {
            userId,
            fileId,
            ...(key !== `${userId}:${fileId}` ? { itemKey: entry.itemKey } : {}),
            positionMs,
            durationMs,
            updatedAt,
            ...(dismissedAt ? { dismissedAt } : {}),
          };
          // Keep legacy rows readable, but remove superseded points for this movie.
          if (point.itemKey) {
            const userResumes = resumesByUser.get(userId);
            if (userResumes) {
              for (const [oldKey, oldPoint] of [...userResumes.entries()]) {
                if (oldKey !== key && sameTitle(userId, entry, oldPoint)) deleteResume(oldKey);
              }
            }
          }
          setResume(key, point);
          for (const session of sessions.values()) {
            if (!session.closed && session.userId === userId && session.fileId === fileId) {
              session.positionMs = positionMs;
              session.durationMs = durationMs;
              session.lastActivityAt = Date.now();
            }
          }
          const completed = isComplete(positionMs, durationMs);
          // Completion marks the title watched. A rewatch that stops early keeps it watched.
          if (completed) writeWatched(userId, entry, true, point.updatedAt, true);
          const list = history.get(key) ?? [];
          // Removing or opening an unplayed episode is not a playback start.
          if (entry.kind === "series" && positionMs === 0 && !list.length) {
            persistWatch();
            return { accepted: true, resumePoint: point };
          }
          const wasWatched = historyWatched(list);
          if (point.itemKey) {
            const movieFiles = movieFilesByItemKey.get(entry.itemKey);
            if (movieFiles) {
              for (const otherFileId of movieFiles) {
                const oldKey = `${userId}:${otherFileId}`;
                if (oldKey === key) continue;
                const oldList = history.get(oldKey);
                if (oldList) {
                  if (historyWatched(oldList)) touchViewer(userId);
                  list.push(...oldList);
                  history.delete(oldKey);
                  watchChanges.history.add(oldKey);
                }
              }
            }
            list.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
          }
          const startedAt = list[0]?.startedAt ?? new Date().toISOString();
          const firstProgress = list.length === 0;
          list.unshift({ startedAt, positionMs, completed });
          const kept = list.slice(0, 100);
          if (historyWatched(kept) !== wasWatched) touchViewer(userId);
          history.set(key, kept);
          watchChanges.history.add(key);
          persistWatch();
          if (firstProgress) await emitFn?.(EventTypes.PlaybackStarted, { userId, fileId, mode: "resume-store" });
          await emitFn?.(EventTypes.PlaybackProgress, { userId, fileId, positionMs, completed });
          return { accepted: true, resumePoint: point };
        }
        case "set-watched": {
          const userId = String(payload.userId ?? "");
          if (!userId) throw new ServingError("invalid_request", "userId required");
          const entry = requireEntry(String(payload.fileId ?? ""));
          assertVisible(userId, entry.libraryId);
          if (typeof payload.watched !== "boolean") throw new ServingError("invalid_request", "watched must be a boolean");
          const watched = payload.watched;
          const previous = watchedStateOf(userId, entry);
          // A sync can finish after a manual edit or a new playback session.
          // Preserve the actual completion date and any newer local changes.
          const imported = payload.importedWatchTime;
          if (imported !== undefined) {
            if (!watched || (imported !== null && (typeof imported !== "string" || !Number.isFinite(Date.parse(imported))))) {
              throw new ServingError("invalid_request", "invalid imported watch time");
            }
            if (previous.watched) return { watched: true };
            if (previous.unwatchedAt && (!imported || Date.parse(imported) <= Date.parse(previous.unwatchedAt))) {
              return { watched: false, keptUnwatched: true };
            }
          }
          if (previous.watched === watched) return { watched };
          writeWatched(userId, entry, watched, new Date(imported ?? Date.now()).toISOString(), false);
          // Mark watched leaves Continue watching: the next play starts at the
          // beginning and saves new progress, and the title stays watched.
          // Unwatch also starts at the beginning, but keeps an unfinished rewatch.
          const identity = watchedIdentity(entry);
          const userResumes = resumesByUser.get(userId);
          if (userResumes) {
            for (const [key, point] of [...userResumes.entries()]) {
              if (!watched && !isComplete(point.positionMs, point.durationMs)) continue;
              if (imported !== undefined && (!imported || Date.parse(point.updatedAt) >= Date.parse(imported))) continue;
              const source = entries.get(point.fileId);
              const pointIdentity = point.itemKey ? `movie:${point.itemKey}` : source ? watchedIdentity(source) : `file:${point.fileId}`;
              if (pointIdentity === identity) deleteResume(key);
            }
          }
          persistWatch();
          return { watched };
        }
        case "history": {
          const userId = String(payload.userId ?? "");
          if (!userId) throw new ServingError("invalid_request", "userId required");
          const fileId = payload.fileId !== undefined ? String(payload.fileId) : null;
          const isVisible = visibility(userId);
          const requested = fileId === null ? undefined : entries.get(fileId);
          if (fileId !== null && !(requested && isVisible(requested))) return { history: [] };
          const out = (requested ? [resumeFor(userId, requested)].filter((point): point is ResumePoint => point !== undefined)
            : visibleProgress(userId))
            // A reset rewatch has no progress. Let the original completion below
            // supply its History row, including the original watched date.
            .filter(point => {
              if (point.positionMs !== 0) return true;
              const entry = entries.get(point.fileId)!;
              if (entry.kind === "series" && !history.has(watchKey(userId, entry))) return false;
              const record = watchedByUser.get(userId)?.get(watchedIdentity(entry));
              return !(record?.watched && record.watchedAt);
            })
            .map((point) => {
              const entry = entries.get(point.fileId)!;
              return {
                fileId: point.fileId,
                // The server route uses itemKey to find poster artwork, then removes it.
                itemKey: entry.itemKey,
                title: historyTitle(entry),
                kind: entry.kind,
                positionMs: point.positionMs,
                durationMs: point.durationMs,
                completed: isComplete(point.positionMs, point.durationMs),
                lastWatchedAt: point.updatedAt,
                artworkUrl: null,
              };
            });
          // A manual or imported completion has no resume point. Show it
          // once in History, without making up a duration or saving progress.
          const listed = new Set(out.map(row => watchedIdentity(entries.get(row.fileId)!)));
          for (const { identity, watched, watchedAt } of watchedByUser.get(userId)?.values() ?? []) {
            if (!watched || !watchedAt || listed.has(identity) || (requested && identity !== watchedIdentity(requested))) continue;
            const entry = requested ?? visibleOf(entriesByWatchedIdentity.get(identity), isVisible)[0];
            if (!entry) continue;
            out.push({
              fileId: entry.fileId, itemKey: entry.itemKey, title: historyTitle(entry), kind: entry.kind,
              positionMs: 0, durationMs: 0, completed: true, lastWatchedAt: watchedAt, artworkUrl: null,
            });
          }
          return { history: out.sort((a, b) => b.lastWatchedAt.localeCompare(a.lastWatchedAt) || a.fileId.localeCompare(b.fileId)) };
        }

        // ---- Subtitles ----
        case "subtitle-inventory": {
          const userId = String(payload.userId ?? "");
          const entry = requireEntry(String(payload.fileId ?? ""));
          assertVisible(userId, entry.libraryId);
          const external = externalSubtitles.get(entry.fileId) ?? [];
          const tracks = [...entry.subtitles, ...external.map((t) => ({ ...t, source: "external" as const }))];
          return { tracks };
        }
        case "add-external-subtitle": {
          const fileId = String(payload.fileId ?? "");
          assertVisible(String(payload.userId ?? ""), requireEntry(fileId).libraryId);
          const lang = String(payload.lang ?? "");
          const format = String(payload.format ?? "") as SubtitleTrack["format"];
          if (!["srt", "ass", "pgs"].includes(format))
            throw new ServingError("invalid_request", "format must be srt|ass|pgs");
          if (!lang) throw new ServingError("invalid_request", "lang required");
          const trackId = uuidv7();
          // Optional inline content: when supplied, the route
          // /api/v1/library/subtitles/:trackId serves it back.
          const content = typeof payload.content === "string" ? payload.content : null;
          if (content !== null) externalSubtitleContent.set(trackId, { fileId, content });
          const list = externalSubtitles.get(fileId) ?? [];
          list.push({ trackId, lang, format });
          externalSubtitles.set(fileId, list);
          persistState();
          return { trackId };
        }
        case "subtitle-content": {
          // Serves the CONTENT of one registered subtitle track. Visibility is
          // enforced against the file the track belongs to (fail-closed).
          const userId = String(payload.userId ?? "");
          const trackId = String(payload.trackId ?? "");
          if (!trackId) throw new ServingError("invalid_request", "trackId required");
          const loc = externalSubtitleContent.get(trackId) ?? embeddedSubtitleContent.get(trackId);
          if (!loc) throw new ServingError("not_found", `unknown subtitle track ${trackId}`);
          const entry = requireEntry(loc.fileId);
          assertVisible(userId, entry.libraryId);
          return { trackId, format: "srt", content: loc.content };
        }

        // ---- Transcode sessions ----
        case "open-session": {
          const userId = String(payload.userId ?? "");
          const entry = requireEntry(String(payload.fileId ?? ""));
          assertVisible(userId, entry.libraryId);
          // `mode: "direct"` records a direct-play session (no worker), so
          // Playback Administration lists it and importers keep the file.
          if (payload.mode !== undefined && payload.mode !== "hls" && payload.mode !== "direct")
            throw new ServingError("invalid_request", "mode must be hls|direct");
          const direct = payload.mode === "direct";
          const qualities = direct ? []
            : Array.isArray(payload.qualities)
            ? (payload.qualities as unknown[]).map(String)
            : config.qualityLadder;
          const caps = payload.capabilities as BrowserCapabilities | undefined;
          const network = payload.network === "local" ? "local" : "remote";
          const chosenAudio = entry.audioTracks?.find((track) => track.streamIndex === payload.audioStreamIndex);
          const selection = { ...selectTracks(entry, caps as BrowserCapabilities),
            ...(chosenAudio ? { audioStreamIndex: chosenAudio.streamIndex, audioLanguage: chosenAudio.lang } : {}) };
          const start = direct ? 0 : validateStartPosition(entry, payload.startPositionMs);
          const plan = direct ? null : planFor(entry, caps, selection, network, playbackPreferences(caps), workerReadsInput() ? start : 0);
          // A copied video track has key frames at any time, so its segments have no fixed length.
          const fullTimeline = payload.fullTimeline === true && plan !== null && plan.videoEncoder !== "copy"
            && requireEntryDuration(entry.fileId) > 0;
          // Each worker of one timeline must write the same kind of sound.
          if (fullTimeline) Object.assign(plan, { audio: "aac", fmp4: false });
          const out = openSession(
            entry.fileId,
            direct ? "direct" : "hls",
            String(payload.reason ?? "manual"),
            qualities,
            userId,
            typeof payload.client === "string" ? payload.client : "Unknown web client",
            network,
            selection,
            fullTimeline ? 0 : start,
            plan,
            fullTimeline,
          );
          // The list of sessions shows the resume point until the app reports its position.
          if (fullTimeline) sessions.get(out.sessionId!)!.positionMs = start;
          // Explicit sessions stay lazy like negotiation placeholders; both
          // claim their bounded worker at first client contact (manifest or
          // segment fetch) via start-worker/session-touch.
          return out;
        }
        case "close-session":
          return closeSession(String(payload.sessionId ?? ""), String(payload.reason ?? "client_close"));
        case "session-touch": {
          // Segment/manifest request keeps the session alive + feeds watchdog.
          const sessionId = String(payload.sessionId ?? "");
          const s = sessions.get(sessionId);
          if (!s || s.closed) throw new ServingError("not_found", `session ${sessionId} not active`);
          s.lastActivityAt = Date.now();
          if (typeof payload.paused === "boolean") s.viewerPaused = payload.paused;
          s.viewerSegment = segmentNumber(payload.segment) ?? s.viewerSegment;
          if (payload.positionMs !== undefined) {
            const positionMs = Number(payload.positionMs);
            if (Number.isFinite(positionMs) && positionMs >= 0) s.positionMs = positionMs;
          }
          if (payload.durationMs !== undefined) {
            const durationMs = Number(payload.durationMs);
            if (Number.isFinite(durationMs) && durationMs >= 0) s.durationMs = durationMs;
          }
          const w = workers.get(sessionId);
          if (w) w.lastProgressAt = Date.now();
          return { touched: sessionId };
        }
        case "start-worker": {
          const sessionId = String(payload.sessionId ?? "");
          const s = sessions.get(sessionId);
          if (!s || s.closed) throw new ServingError("not_found", `session ${sessionId} not active`);
          if (s.fullTimeline) {
            const from = Number(payload.startPositionMs ?? 0);
            if (!Number.isSafeInteger(from) || from < 0 || from % SEGMENT_MS !== 0 || from >= s.durationMs)
              throw new ServingError("invalid_request", "startPositionMs must be the start of a segment");
            await moveWorker(s, from);
          }
          // A complete stream stays on disk for the session; never encode it again.
          if (s.outputComplete) return { started: sessionId, workers: workers.size, ...renditionFacts(s) };
          const inputPath = typeof payload.inputPath === "string" ? payload.inputPath : undefined;
          const alreadyStarted = workers.has(sessionId) || s.announced;
          // spawnWorker enforces the cap on running workers only.
          spawnWorker(s, inputPath);
          if (!alreadyStarted) {
            s.announced = true;
            await emitFn?.(EventTypes.PlaybackStarted, {
              sessionId,
              userId: s.userId,
              fileId: s.fileId,
              mode: "hls",
            }, { correlationId: sessionId });
          }
          return { started: sessionId, workers: workers.size, ...renditionFacts(s),
            ...(s.copyStart ? { leadMs: s.copyStart.positionMs - s.streamOffsetMs } : {}) };
        }
        case "cancel-session":
          return closeSession(String(payload.sessionId ?? ""), "cancelled");
        case "session-state": {
          const sessionId = String(payload.sessionId ?? "");
          const s = sessions.get(sessionId);
          if (!s) throw new ServingError("not_found", `unknown session ${sessionId}`);
          return {
            sessionId,
            fileId: s.fileId,
            closed: s.closed,
            closeReason: s.closeReason ?? null,
            workerAlive: workers.has(sessionId),
            transcodeComplete: s.outputComplete,
            ...(s.firstSegment ? { firstSegment: s.firstSegment } : {}),
            qualities: s.qualities,
            userId: s.userId,
            mode: s.mode,
            ...renditionFacts(s),
          };
        }

        case "conformance-probe":
          return { ok: true };

        default:
          throw new Error(`unknown operation ${operation}`);
      }
    },
  },
});

function requireEntryDuration(fileId: string): number {
  const stored = (entries.get(fileId) as unknown as { durationMs?: number })?.durationMs;
  return typeof stored === "number" && Number.isFinite(stored) && stored > 0 ? stored : 0;
}

function ensureRoots(cfg: Record<string, unknown>): void {
  const c = cfg as Partial<TranscodeConfig>;
  if (typeof c.maxWorkers === "number" && c.maxWorkers >= 1) config.maxWorkers = c.maxWorkers;
  if (typeof c.idleTimeoutMs === "number" && c.idleTimeoutMs > 0) config.idleTimeoutMs = c.idleTimeoutMs;
  if (typeof c.hangTimeoutMs === "number" && c.hangTimeoutMs > 0) config.hangTimeoutMs = c.hangTimeoutMs;
  if (typeof c.ffmpegCommand === "string") config.ffmpegCommand = c.ffmpegCommand;
  if (Array.isArray(c.ffmpegArgs)) config.ffmpegArgs = (c.ffmpegArgs as unknown[]).map((a) => String(a));
  if (typeof c.segmentsDir === "string" && c.segmentsDir.length > 0) config.segmentsDir = c.segmentsDir;
}

runPlugin(plugin);
