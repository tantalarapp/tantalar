import { DenseGrid } from "../admin/DenseGrid";
import { ActionNotice, useActionFeedback } from "./ActionNotice";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { LIBRARY_DEFAULTS_KEY } from "./LibraryDefaultsSetting";
import { IconCheckmark, IconExclamationmarkTriangle, IconMagnifyingglass } from "symbols-react";
import {
  Alert,
  Button,
  Code,
  Group,
  List,
  Loader,
  NativeSelect,
  Paper,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { api, type LibraryFolderListing, type LibraryRecord, type LibraryScanStatus, type LibraryValidation } from "../api";
import { useLibraryScans, useMergeLibraryScan } from "../library-scans";
import { ConfirmDialog } from "./ConfirmDialog";
import { RowActions } from "./RowActions";
import { PaneFooter, SidePane } from "./SidePane";
import { isInsideRoots, LibraryFolderPicker, rootList } from "./LibraryFolderPicker";
import "./library-list.css";

const KIND_OPTIONS = [
  { value: "movie", label: "Movies" },
  { value: "series", label: "Series" },
  { value: "mixed", label: "Mixed media" },
];
const kindLabel = (kind: LibraryRecord["kind"]) => KIND_OPTIONS.find((option) => option.value === kind)?.label ?? kind;

/** The compact list shows a filter from this count of libraries. */
const LIST_FILTER_FROM = 7;

/** Suggest a library name from the last folder of a path: "/media/tv_shows" -> "Tv shows". */
export function nameFromPath(path: string): string {
  const base = path.trim().replace(/\/+$/, "").split("/").pop() ?? "";
  const words = base.replace(/[._-]+/g, " ").trim();
  return words ? words.charAt(0).toLocaleUpperCase() + words.slice(1) : "";
}

/** Turn a server root error into the condition and the next step. */
export function rootErrorMessage(message: string, path: string, roots: LibraryFolderListing["roots"]): string {
  if (!/does not exist/i.test(message)) return message;
  const mounted = roots.some((root) => root.available);
  if (mounted && !isInsideRoots(path, roots)) {
    const list = rootList(roots);
    return `${path} does not exist inside the Tantalar container. Tantalar sees host folders only through its mounts, such as ${list}. ` +
      `Choose the same folder under ${list}, or map its share into the container and restart.`;
  }
  return `${path} does not exist on the Tantalar server. Check the path, or choose a folder from the list.`;
}

/** Keep spaces in folder names. Remove leading whitespace and trailing slashes. */
function trimPath(path: string): string {
  return path.trimStart().replace(/(.)\/+$/, "$1");
}

const plural = (count: number, one: string, many: string) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
const timeOf = (value: string | null) =>
  value ? new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

/** Short failure reason. The row already shows the folder, so the reason does not repeat it. */
function failureReason(scan: LibraryScanStatus, rootPath?: string): string {
  const raw = scan.error ?? scan.outcome ?? "";
  if (/does not exist/i.test(raw)) return "the folder does not exist. Check the folder, then scan again";
  if (/not a directory/i.test(raw)) return "the path is not a folder. Choose a folder, then scan again";
  if (/symlink/i.test(raw)) return "the folder is a link. Choose the real folder, then scan again";
  if (/already running/i.test(raw)) return "other file work was running. Scan again";
  const text = rootPath ? raw.split(rootPath).join("the folder") : raw;
  return text || "unknown error";
}

/** The scan kept the records of missing files. Its outcome says why, and what to do. */
const diskAbsent = (scan: LibraryScanStatus) => /disk can be absent/.test(scan.outcome ?? "");

/** One line that says where the latest scan of a library is. */
export function scanLine(scan: LibraryScanStatus | undefined, rootPath?: string): { text: string; tone: "muted" | "error" } {
  if (!scan || scan.state === "idle") return { text: "Not scanned yet", tone: "muted" };
  const counts = scan.counts;
  switch (scan.state) {
    case "running": {
      const p = scan.progress;
      if (!p) return { text: "Scanning", tone: "muted" };
      return p.phase === "discovering" || p.total === null
        ? { text: `Scanning · ${plural(p.found, "file", "files")} found`, tone: "muted" }
        : { text: `Scanning · ${p.checked.toLocaleString()} of ${plural(p.total, "file", "files")}`, tone: "muted" };
    }
    case "succeeded":
      return counts
        ? { text: `${plural(counts.checked, "file", "files")} · ${counts.discovered.toLocaleString()} new · ${timeOf(scan.finishedAt)}`, tone: "muted" }
        : { text: `Scanned ${timeOf(scan.finishedAt)}`, tone: "muted" };
    case "partial":
      if (scan.missing) return { text: `${plural(scan.missing.titles, "title", "titles")} lost files, the records were kept · ${timeOf(scan.finishedAt)}`, tone: "error" };
      if (diskAbsent(scan)) return { text: `Files are missing, their records were kept · ${timeOf(scan.finishedAt)}`, tone: "error" };
      return { text: `${counts ? `${plural(counts.checked, "file", "files")} · ` : ""}Some files could not be read · ${timeOf(scan.finishedAt)}`, tone: "error" };
    case "skipped":
      return { text: "Not scanned: the library is disabled", tone: "muted" };
    case "blocked":
      return { text: "Not scanned: other file work was running. Scan again", tone: "error" };
    case "interrupted":
      return { text: "Scan stopped when the server restarted. Scan again", tone: "error" };
    default:
      return { text: `Scan failed: ${failureReason(scan, rootPath)}`, tone: "error" };
  }
}

function ScanStatus({ scan, library: { name, rootPath }, unavailable, disabled, onRemoveMissing }: {
  scan: LibraryScanStatus | undefined;
  library: LibraryRecord;
  unavailable: boolean;
  disabled: boolean;
  onRemoveMissing: () => void;
}) {
  const line = unavailable ? { text: "Scan status unavailable", tone: "error" } : scanLine(scan, rootPath);
  return (
    <Stack gap={4} align="flex-start">
      <Group gap={8} wrap="nowrap" data-testid="library-scan-status" aria-live="polite">
        {!unavailable && scan?.state === "running" ? <Loader size={12} aria-hidden="true" /> : null}
        <Text size="sm" c={line.tone === "error" ? "light-dark(var(--mantine-color-red-9), var(--mantine-color-red-4))" : "dimmed"} className="tantalar-tabular">
          {line.text}
        </Text>
      </Group>
      {!unavailable && scan?.missing ? (
        <Button variant="default" size="compact-sm" disabled={disabled} onClick={onRemoveMissing} aria-label={`Remove missing titles of ${name}`}>
          Remove missing titles
        </Button>
      ) : null}
    </Stack>
  );
}

/** Notice text for a scan that finished while this page was open. */
function finishedNotice(name: string, rootPath: string, scan: LibraryScanStatus): [string, "success" | "warning" | "error"] {
  const counts = scan.counts;
  if (scan.state === "succeeded" && counts) {
    return [`${name}: scan complete. ${plural(counts.discovered, "new file", "new files")} found, ` +
      `${counts.existing.toLocaleString()} already catalogued, ${plural(counts.missingRemoved, "missing entry", "missing entries")} removed.`, "success"];
  }
  if (scan.state === "skipped") return [`${name}: ${scanLine(scan).text}.`, "warning"];
  if (scan.state === "succeeded") return [`${name}: ${scan.outcome ?? "scan complete."}`, "success"];
  if (scan.state === "partial" && diskAbsent(scan)) return [`${name}: ${scan.outcome}`, "warning"];
  if (scan.state === "partial") return [`${name}: scan complete with errors. ${scan.outcome ?? ""}`.trim(), "warning"];
  return [`${name}: ${scanLine(scan, rootPath).text}.`, "error"];
}

type ValidationResult = Pick<LibraryValidation, "ok" | "issues" | "access">;

const readOnly = (check: ValidationResult) => check.ok && check.access?.write === false;

/** The condition of the folder and the next step. The row already shows its path. */
function issueMessage({ code, detail }: LibraryValidation["issues"][number]): string {
  switch (code) {
    case "root_missing":
      return "Tantalar cannot find this folder. Connect its disk or network share. In Docker, check that the folder is mounted into the Tantalar container, then restart the container. If the folder moved, edit the library and choose the new folder.";
    case "root_not_directory":
      return "This path is not a folder. Edit the library and choose a folder.";
    case "root_symlink":
      return `This folder is a link to ${detail.split(" -> ")[1] ?? "another folder"}. Edit the library and choose that folder.`;
    case "root_unreadable":
      return "Tantalar cannot read this folder. On the server, give the PUID and PGID user of Tantalar permission to read it.";
    default:
      return detail || code;
  }
}

/** Result of an access check, with the steps to allow imports into a read-only folder. */
function AccessResult({ check }: { check: ValidationResult }) {
  if (!check.ok) {
    return <Alert color="yellow" title="Folder needs attention">{check.issues.map(issueMessage).join(" ")}</Alert>;
  }
  if (!readOnly(check)) {
    // A healthy folder stays quiet, so that a read-only row stands out.
    return (
      <Text size="sm" c="dimmed" data-testid="library-access-ok">
        <Text span size="sm" fw={600} c="light-dark(var(--mantine-color-green-8), var(--mantine-color-green-4))">
          {check.access ? "Read and write access." : "Path is ready."}
        </Text>
        {check.access ? " Tantalar can play files here and import downloads into this folder." : " Tantalar can use this library root."}
      </Text>
    );
  }
  const mount = check.access?.writeBlockedBy === "read_only_mount";
  return (
    <Alert color="yellow" title="Read-only: playback only" data-testid="library-access-read-only">
      <Stack gap="xs">
        <Text size="sm">
          {mount ? "The container mounts this folder read-only." : "The user that runs Tantalar cannot write to this folder."}
          {" "}Tantalar can play its files, but it cannot import downloads into it.
        </Text>
        <Text size="sm">To allow imports:</Text>
        <List type="ordered" size="sm" spacing={4}>
          {mount ? (
            <>
              <List.Item>In the container settings, set this folder to read and write. In Docker Compose, remove <Code>:ro</Code> or <Code style={{ whiteSpace: "nowrap" }}>read_only: true</Code> from its volume.</List.Item>
              <List.Item>Recreate the Tantalar container.</List.Item>
            </>
          ) : (
            <>
              <List.Item>On the server, give the <Code>PUID</Code> and <Code>PGID</Code> user of Tantalar write permission on this folder.</List.Item>
              <List.Item>If you changed <Code>PUID</Code> or <Code>PGID</Code>, recreate the Tantalar container.</List.Item>
            </>
          )}
          <List.Item>Check the access again.</List.Item>
        </List>
        <Text size="sm" c="dimmed">For playback only, no change is necessary.</Text>
      </Stack>
    </Alert>
  );
}

/** Notice text for a check of one library. */
function checkNotice(name: string, check: ValidationResult): [string, "success" | "warning"] {
  if (!check.ok) return [`${name} needs attention.`, "warning"];
  if (readOnly(check)) return [`${name} is read-only. Playback works, but Tantalar cannot import downloads into it.`, "warning"];
  return [check.access ? `${name}: Tantalar can read and write this folder.` : `${name} is ready.`, "success"];
}

/** One short access state for a row of the compact list. The full guidance shows under the row only when it needs action. */
function AccessSummary({ check, checking }: { check: ValidationResult | undefined; checking: boolean }) {
  if (checking) {
    return <span className="tantalar-library-list__access" aria-busy="true"><Loader size={12} aria-hidden="true" />Checking access…</span>;
  }
  if (!check) return <span className="tantalar-library-list__access">Access not checked</span>;
  if (!check.ok) {
    return <span className="tantalar-library-list__access" data-tone="error"><IconExclamationmarkTriangle aria-hidden="true" />Needs attention</span>;
  }
  if (readOnly(check)) {
    return <span className="tantalar-library-list__access" data-tone="warning"><IconExclamationmarkTriangle aria-hidden="true" />Read-only</span>;
  }
  return (
    <span className="tantalar-library-list__access" data-tone="success" data-testid="library-access-ok">
      <IconCheckmark aria-hidden="true" />{check.access ? "Read and write" : "Path is ready"}
    </span>
  );
}

export function LibraryManager({
  defaultFormOpen = false,
  duringSetup = false,
  checkOnOpen = false,
  compact = false,
  onConfigured,
}: {
  defaultFormOpen?: boolean;
  /** Setup: a compact list in place of the full management grid. Control keeps the grid. */
  compact?: boolean;
  /** Setup: check the access of each saved library root once, when the list loads. */
  checkOnOpen?: boolean;
  /** Setup: say that setup can end while the scan of a new library runs. */
  duringSetup?: boolean;
  onConfigured?: (libraries: ReadonlyArray<LibraryRecord>) => void | Promise<void>;
}) {
  const [libraries, setLibraries] = useState<ReadonlyArray<LibraryRecord>>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [kind, setKind] = useState<LibraryRecord["kind"]>("movie");
  const [nameTouched, setNameTouched] = useState(false);
  const [mediaRoots, setMediaRoots] = useState<LibraryFolderListing["roots"]>([]);
  const [formOpen, setFormOpen] = useState(defaultFormOpen);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  /** The missing titles that the open confirmation shows. A new scan status does not change them. */
  const [confirmMissing, setConfirmMissing] = useState<{ library: LibraryRecord; missing: NonNullable<LibraryScanStatus["missing"]> } | null>(null);
  const [validation, setValidation] = useState<Record<string, ValidationResult>>({});
  const [editing, setEditing] = useState<LibraryRecord | null>(null);
  const [editName, setEditName] = useState("");
  const [editRootPath, setEditRootPath] = useState("");
  const [editKind, setEditKind] = useState<LibraryRecord["kind"]>("movie");
  const [editEnabled, setEditEnabled] = useState(true);
  const [editError, setEditError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const scansQuery = useLibraryScans();
  const queryClient = useQueryClient();
  // A new, changed or removed library can change which default libraries are valid.
  const refreshDefaults = () => void queryClient.invalidateQueries({ queryKey: LIBRARY_DEFAULTS_KEY });
  const mergeScan = useMergeLibraryScan();
  const scanOf = (libraryId: string) => scansQuery.data?.find((scan) => scan.libraryId === libraryId);
  const scanning = (libraryId: string) => scanOf(libraryId)?.state === "running";
  const removing = libraries.find((library) => library.id === confirmRemove) ?? null;
  const anyScanning = libraries.some((library) => scanning(library.id));
  const hasVerifiedLibrary = libraries.some((library) => validation[library.id]?.ok === true);
  const hasLibraries = libraries.length > 0;
  const showFilter = compact && libraries.length >= LIST_FILTER_FROM;
  const query = showFilter ? filter.trim().toLocaleLowerCase() : "";
  const listed = query
    ? libraries.filter((library) => `${library.name} ${library.rootPath} ${kindLabel(library.kind)}`.toLocaleLowerCase().includes(query))
    : libraries;

  const load = async (): Promise<ReadonlyArray<LibraryRecord>> => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await api.libraries();
      setLibraries(result.libraries);
      return result.libraries;
    } catch (error) {
      setLoadError((error as Error).message);
      return [];
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load().then((loaded) => {
      if (checkOnOpen && loaded.length > 0) void checkAll(true);
    });
  }, []);

  const lastStates = useRef(new Map<string, string>());
  useEffect(() => {
    for (const scan of scansQuery.data ?? []) {
      const before = lastStates.current.get(scan.libraryId);
      lastStates.current.set(scan.libraryId, `${scan.runId}:${scan.state}`);
      if (scan.state === "running" || before !== `${scan.runId}:running`) continue;
      const library = libraries.find((candidate) => candidate.id === scan.libraryId);
      if (!library) continue;
      const [message, severity] = finishedNotice(library.name, library.rootPath, scan);
      setNotice(message, severity);
    }
  }, [scansQuery.data, libraries, setNotice]);

  // Each check is an explicit action: it reads the root folders only, never each media file.
  const validate = async (library: LibraryRecord) => {
    setBusy(`validate:${library.id}`);
    setNotice(null);
    try {
      const result = await api.validateLibrary(library.id);
      const row = result.results.find((candidate) => candidate.library.id === library.id);
      if (!row) throw new Error("The server did not return a validation result for this library.");
      setValidation((current) => ({ ...current, [library.id]: row }));
      refreshDefaults();
      setNotice(...checkNotice(library.name, row));
    } catch (error) {
      setNotice(`Could not check ${library.name}: ${(error as Error).message}`, "error");
    } finally {
      setBusy(null);
    }
  };

  /** Check every library. `quiet`: show the result in each row only, without a notice. */
  const checkAll = async (quiet = false) => {
    setBusy("validate:all");
    if (!quiet) setNotice(null);
    try {
      const { results } = await api.validateLibrary();
      setValidation((current) => ({ ...current, ...Object.fromEntries(results.map((row) => [row.library.id, row])) }));
      refreshDefaults();
      if (quiet) return;
      const attention = results.filter((row) => !row.ok).length;
      const limited = results.filter(readOnly).length;
      const parts = [
        attention ? `${plural(attention, "library needs", "libraries need")} attention.` : "",
        limited ? `${plural(limited, "library is", "libraries are")} read-only: playback works, but imports into ${limited === 1 ? "it" : "them"} fail.` : "",
      ].filter(Boolean);
      setNotice(
        parts.length ? `Checked ${plural(results.length, "library", "libraries")}. ${parts.join(" ")}` : `Checked ${plural(results.length, "library", "libraries")}. Tantalar can read and write each folder.`,
        parts.length ? "warning" : "success",
      );
    } catch (error) {
      if (!quiet) setNotice(`Could not check the libraries: ${(error as Error).message}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    const cleanName = name.trim();
    const cleanPath = trimPath(rootPath);
    setFormError(null);
    setNotice(null);
    if (!cleanName || !cleanPath) {
      setFormError("Choose a folder and enter a name.");
      return;
    }
    setBusy("create");
    try {
      const result = await api.createLibrary({ name: cleanName, rootPath: cleanPath, kind, scan: true });
      setLibraries((current) => [...current.filter((library) => library.id !== result.library.id), result.library]);
      refreshDefaults();
      if (result.scan) mergeScan(result.scan);
      setName("");
      setNameTouched(false);
      setRootPath("");
      setFormOpen(false);
      setNotice(
        result.scan
          ? `${result.library.name} was created. Tantalar is scanning it now. You can leave this page; the scan continues.`
          : result.scanError
            ? `${result.library.name} was created. ${result.scanError}`
            : `${result.library.name} was created. Tantalar verified its root path.`,
        result.scanError ? "warning" : "success",
      );
      try {
        const check = await api.validateLibrary(result.library.id);
        const row = check.results.find((candidate) => candidate.library.id === result.library.id);
        if (row) setValidation((current) => ({ ...current, [result.library.id]: row }));
      } catch {
        setNotice(`${result.library.name} was created, but the follow-up validation could not run.`, "warning");
      }
    } catch (error) {
      setFormError(rootErrorMessage((error as Error).message, cleanPath, mediaRoots));
    } finally {
      setBusy(null);
    }
  };

  const startScan = async (library: LibraryRecord) => {
    setBusy(`scan:${library.id}`);
    setNotice(null);
    try {
      const result = await api.startLibraryScan(library.id);
      mergeScan(result.scan);
      setNotice(
        result.started
          ? `${library.name}: scan started. You can leave this page; the scan continues.`
          : `${library.name}: a scan is already running.`,
      );
    } catch (error) {
      setNotice(`Could not start a scan of ${library.name}: ${(error as Error).message}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const removeMissing = async ({ library, missing }: NonNullable<typeof confirmMissing>) => {
    setBusy(`missing:${library.id}`);
    setNotice(null);
    try {
      const result = await api.startLibraryScan(library.id, missing.list);
      mergeScan(result.scan);
      setConfirmMissing(null);
      if (result.started) setNotice(`${library.name}: scan started. It removes the records of the missing titles.`);
      else setNotice(`${library.name}: a scan is already running. Remove the missing titles after it.`, "warning");
    } catch (error) {
      // Another scan can have found other titles. The person confirms the list that is on the screen.
      const latest = (await scansQuery.refetch()).data?.find((scan) => scan.libraryId === library.id)?.missing;
      setConfirmMissing(latest ? { library, missing: latest } : null);
      setNotice(`Could not remove the missing titles of ${library.name}: ${(error as Error).message}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const openEditor = (library: LibraryRecord) => {
    setFormOpen(false);
    setEditing(library);
    setEditName(library.name);
    setEditRootPath(library.rootPath);
    setEditKind(library.kind);
    setEditEnabled(library.enabled);
    setEditError(null);
  };

  const saveEdit = async () => {
    if (!editing) return;
    const cleanName = editName.trim();
    const cleanPath = trimPath(editRootPath);
    setEditError(null);
    if (!cleanName || !cleanPath) {
      setEditError("Choose a folder and enter a name.");
      return;
    }

    const rootChanged = cleanPath !== editing.rootPath;
    const changes = {
      ...(cleanName !== editing.name ? { name: cleanName } : {}),
      ...(rootChanged ? { rootPath: cleanPath } : {}),
      ...(editKind !== editing.kind ? { kind: editKind } : {}),
    };
    setBusy(`edit:${editing.id}`);
    try {
      let updated = editing;
      if (Object.keys(changes).length > 0) {
        updated = (await api.updateLibrary(editing.id, changes)).library;
      }
      if (editEnabled !== updated.enabled) {
        updated = (await api.setLibraryEnabled(editing.id, editEnabled)).library;
      }
      setLibraries((current) => current.map((library) => library.id === updated.id ? updated : library));
      refreshDefaults();
      if (rootChanged) {
        setValidation((current) => {
          const next = { ...current };
          delete next[updated.id];
          return next;
        });
      }
      setEditing(null);
      setNotice(
        rootChanged
          ? `${updated.name} was updated. Scan the library to reconcile its catalog with the new root.`
          : `${updated.name} was updated.`,
      );
    } catch (error) {
      setEditError(`Could not save changes: ${rootErrorMessage((error as Error).message, cleanPath, mediaRoots)}`);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (library: LibraryRecord) => {
    setBusy(`remove:${library.id}`);
    setNotice(null);
    try {
      await api.removeLibrary(library.id);
      setLibraries((current) => current.filter((candidate) => candidate.id !== library.id));
      refreshDefaults();
      setValidation((current) => {
        const next = { ...current };
        delete next[library.id];
        return next;
      });
      setConfirmRemove(null);
      setNotice(`${library.name} was removed. Media files were not deleted.`);
    } catch (error) {
      setNotice(`Could not remove ${library.name}: ${(error as Error).message}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const scanStatus = (library: LibraryRecord) => {
    const scan = scanOf(library.id);
    return { scan, library, unavailable: scansQuery.isError, disabled: busy !== null,
      onRemoveMissing: () => { setNotice(null); if (scan?.missing) setConfirmMissing({ library, missing: scan.missing }); } };
  };

  const addButton = (
    <Button
      aria-expanded={formOpen}
      aria-controls="library-create-form"
      onClick={() => {
        setFormError(null);
        setFormOpen(true);
      }}
    >
      Add library
    </Button>
  );

  return (
    <Stack gap="lg" className="tantalar-task-width" data-testid="library-manager">
      {hasLibraries && !formOpen ? (
        <Group justify="space-between" align="center">
          <Text component="span" size="sm" c="dimmed" className="tantalar-tabular" aria-live="polite">
            {query ? `${listed.length} of ` : ""}{libraries.length} {libraries.length === 1 ? "library" : "libraries"}
          </Text>
          <Group gap="xs">
            <Button
              variant="default"
              loading={busy === "validate:all"}
              disabled={busy !== null}
              onClick={() => void checkAll()}
            >
              Check all
            </Button>
            {addButton}
          </Group>
        </Group>
      ) : null}

      <SidePane
        opened={editing !== null}
        onClose={() => {
          if (busy?.startsWith("edit:")) return;
          setEditing(null);
          setEditError(null);
        }}
        closeDisabled={busy?.startsWith("edit:") ?? false}
        closeLabel="Close library editor"
        title={editing ? `Edit ${editing.name}` : "Edit library"}
      >
        {editing ? (
          <form
            aria-label={`Edit ${editing.name}`}
            onSubmit={(event) => {
              event.preventDefault();
              void saveEdit();
            }}
          >
            <Stack gap="md">
              <Text size="sm" c="dimmed">
                This changes the library definition only. Tantalar never moves or deletes media files here.
              </Text>
              <TextInput
                label="Library name"
                maxLength={120}
                required
                value={editName}
                onChange={(event) => setEditName(event.currentTarget.value)}
              />
              {scanning(editing.id) ? (
                <Text size="sm" c="dimmed" data-testid="library-edit-scan-lock">
                  A scan of this library is running. You can change the name and the enabled state now. Change the folder or the media type after the scan.
                </Text>
              ) : null}
              <NativeSelect
                label="Media type"
                disabled={scanning(editing.id)}
                value={editKind}
                onChange={(event) => setEditKind(event.currentTarget.value as LibraryRecord["kind"])}
                data={KIND_OPTIONS}
              />
              <LibraryFolderPicker
                label="Folder"
                required
                disabled={scanning(editing.id)}
                value={editRootPath}
                onChange={setEditRootPath}
                onRoots={setMediaRoots}
              />
              {trimPath(editRootPath) !== editing.rootPath ? (
                <Alert color="yellow" title="Scan required after saving">
                  The new root must already exist. After saving, scan this library to reconcile its catalog safely.
                </Alert>
              ) : null}
              <Switch
                label="Library enabled"
                description="Disabled libraries stay configured but are unavailable to viewers."
                checked={editEnabled}
                onChange={(event) => setEditEnabled(event.currentTarget.checked)}
              />
              {editError ? <Alert color="red" role="alert">{editError}</Alert> : null}
              <PaneFooter>
                <Button variant="default" disabled={busy !== null} onClick={() => setEditing(null)}>Cancel</Button>
                <Button type="submit" loading={busy === `edit:${editing.id}`} disabled={busy !== null && busy !== `edit:${editing.id}`}>
                  Save changes
                </Button>
              </PaneFooter>
            </Stack>
          </form>
        ) : null}
      </SidePane>
      <ConfirmDialog
        opened={removing !== null}
        title={`Remove ${removing?.name ?? "library"} from Tantalar?`}
        confirmLabel="Remove library"
        busy={removing !== null && busy === `remove:${removing.id}`}
        confirmDisabled={removing !== null && scanning(removing.id)}
        error={noticeSeverity === "error" ? notice : undefined}
        onCancel={() => setConfirmRemove(null)}
        onConfirm={() => { if (removing) void remove(removing); }}
      >
        This removes the library and its catalogue records. Your media files stay on disk.
      </ConfirmDialog>
      <ConfirmDialog
        opened={confirmMissing !== null}
        title={confirmMissing ? `Remove the missing files of ${plural(confirmMissing.missing.titles, "title", "titles")}?` : "Remove missing titles?"}
        confirmLabel="Remove missing titles"
        busy={confirmMissing !== null && busy === `missing:${confirmMissing.library.id}`}
        error={noticeSeverity === "error" ? notice : undefined}
        onCancel={() => setConfirmMissing(null)}
        onConfirm={() => { if (confirmMissing) void removeMissing(confirmMissing); }}
      >
        {confirmMissing ? (
          <>
            <Text size="sm">Connect every disk of <strong>{confirmMissing.library.name}</strong> first. Tantalar cannot tell a deleted file from an absent disk.</Text>
            <List size="sm" spacing={4}>
              {confirmMissing.missing.names.map((title, index) => <List.Item key={index}>{title}</List.Item>)}
              {confirmMissing.missing.titles > confirmMissing.missing.names.length
                ? <List.Item style={{ listStyle: "none" }}>and {(confirmMissing.missing.titles - confirmMissing.missing.names.length).toLocaleString()} more</List.Item> : null}
            </List>
            <Text size="sm">This removes only the records and matches of the missing files. Nothing is deleted from a disk, and Tantalar does not search for these files again.</Text>
          </>
        ) : null}
      </ConfirmDialog>

      {formOpen ? (
        <form
          id="library-create-form"
          aria-label="Add a media library"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Paper p="md" radius="md" withBorder>
            <Stack gap="md">
              <Title order={4}>Add a library</Title>
              <LibraryFolderPicker
                label="Folder"
                name="library-root-path"
                required
                value={rootPath}
                onRoots={setMediaRoots}
                onChange={(next) => {
                  setRootPath(next);
                  if (!nameTouched) setName(nameFromPath(next));
                }}
              />
              <div className="tantalar-library-form__row">
                <TextInput
                  label="Library name"
                  name="library-name"
                  placeholder="Movies"
                  maxLength={120}
                  required
                  value={name}
                  onChange={(event) => {
                    setNameTouched(true);
                    setName(event.currentTarget.value);
                  }}
                />
                <NativeSelect
                  label="Media type"
                  name="library-kind"
                  value={kind}
                  onChange={(event) => setKind(event.currentTarget.value as LibraryRecord["kind"])}
                  data={KIND_OPTIONS}
                />
              </div>
              {formError ? <Alert color="red" role="alert">{formError}</Alert> : null}
              <Group justify="flex-end" gap="sm">
                <Button
                  variant="default"
                  disabled={busy === "create"}
                  onClick={() => {
                    setFormError(null);
                    setFormOpen(false);
                  }}
                >
                  Cancel
                </Button>
                <Button type="submit" loading={busy === "create"} disabled={busy !== null && busy !== "create"}>Save library</Button>
              </Group>
            </Stack>
          </Paper>
        </form>
      ) : null}

      <Stack gap="sm">
        {loading ? <Text aria-busy="true">Loading libraries…</Text> : null}
        {loadError ? (
          <Alert color="red" role="alert" title="Library connection failed">
            <Stack gap="xs">
              <Text size="sm">Tantalar could not load library settings. Check that the server is running, then retry.</Text>
              <Text size="xs" c="dimmed">{loadError}</Text>
              <Group><Button size="xs" variant="light" onClick={() => void load()}>Retry connection</Button></Group>
            </Stack>
          </Alert>
        ) : null}
        {!loading && !loadError && !hasLibraries && !formOpen ? (
          <Paper p="md" radius="md" withBorder>
            <Group justify="space-between" align="center" gap="md">
              <Text size="sm" c="dimmed">No libraries yet. Add a server folder to make its media available.</Text>
              {addButton}
            </Group>
          </Paper>
        ) : null}
        {hasLibraries && compact ? (
          <>
            {showFilter ? (
              <TextInput
                aria-label="Filter libraries"
                name="library-filter"
                autoComplete="off"
                spellCheck={false}
                placeholder="Filter by name or folder…"
                leftSection={<IconMagnifyingglass aria-hidden="true" width={14} height={14} fill="currentColor" />}
                value={filter}
                onChange={(event) => setFilter(event.currentTarget.value)}
                className="tantalar-library-list__filter"
              />
            ) : null}
            {listed.length === 0 ? (
              <Text size="sm" c="dimmed" className="tantalar-library-list__empty">No library matches “{filter.trim()}”.</Text>
            ) : (
              <ul className="tantalar-library-list" aria-label="Libraries" data-testid="libraries-list">
                {listed.map((library) => {
                  const check = validation[library.id];
                  const running = scanning(library.id);
                  const nameId = `library-name-${library.id}`;
                  const needsAction = check !== undefined && (!check.ok || readOnly(check));
                  // The type repeats nothing: a library named "Movies" does not also say "Movies".
                  const kind = kindLabel(library.kind);
                  const meta = [library.name.trim().toLocaleLowerCase() === kind.toLocaleLowerCase() ? "" : kind, library.enabled ? "" : "Disabled"]
                    .filter(Boolean).join(" · ");
                  return (
                    <li key={library.id} className="tantalar-library-list__row" aria-labelledby={nameId} data-testid={`library-${library.id}`}>
                      <div className="tantalar-library-list__main">
                        <div className="tantalar-library-list__title">
                          <Text component="span" fw={600} id={nameId}>{library.name}</Text>
                          {meta ? <Text component="span" size="sm" c="dimmed">{meta}</Text> : null}
                        </div>
                        <code className="tantalar-library-list__path">{library.rootPath}</code>
                        <div className="tantalar-library-list__status">
                          <AccessSummary check={check} checking={busy === `validate:${library.id}` || busy === "validate:all"} />
                          <ScanStatus {...scanStatus(library)} />
                        </div>
                      </div>
                      <div className="tantalar-library-list__actions">
                        <Button
                          variant="subtle"
                          color="gray"
                          className="tantalar-library-list__action"
                          size="compact-sm"
                          loading={busy === `validate:${library.id}`}
                          disabled={busy !== null}
                          onClick={() => void validate(library)}
                          aria-label={`Check access of ${library.name}`}
                        >
                          Check access
                        </Button>
                        <Button
                          variant="subtle"
                          color="gray"
                          className="tantalar-library-list__action"
                          size="compact-sm"
                          loading={busy === `scan:${library.id}`}
                          disabled={busy !== null || running}
                          onClick={() => void startScan(library)}
                          aria-label={`${running ? "Scanning" : "Scan"} ${library.name}`}
                        >
                          {running ? "Scanning" : "Scan"}
                        </Button>
                        <Button variant="subtle" color="gray" size="compact-sm" className="tantalar-library-list__action" disabled={busy !== null} onClick={() => openEditor(library)} aria-label={`Edit ${library.name}`}>
                          Edit
                        </Button>
                        <Button
                          color="red"
                          variant="subtle"
                          size="compact-sm"
                          className="tantalar-library-list__remove"
                          disabled={busy !== null || running}
                          title={running ? "Wait for the scan to finish, then remove the library" : undefined}
                          onClick={() => { setNotice(null); setConfirmRemove(library.id); }}
                          aria-label={`Remove ${library.name}`}
                        >
                          Remove
                        </Button>
                      </div>
                      {needsAction ? <div className="tantalar-library-list__detail"><AccessResult check={check} /></div> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : null}
        {hasLibraries && !compact ? <DenseGrid testId="libraries-grid" ariaLabel="libraries" data={libraries} defaultView="list" loading={loading} rowTestId={library => `library-${library.id}`}
          rowDetail={library => { const check = validation[library.id]; return check ? <AccessResult check={check} /> : null; }}
          filters={[{ id: "kind", label: "Types", options: ["movie", "series", "mixed"].map(value => ({ value, label: value })) }]}
          columns={[
            { id: "name", header: "Name", accessorKey: "name", size: 140 },
            { id: "kind", header: "Type", accessorKey: "kind", size: 80, meta: { fold: 1 } },
            { id: "rootPath", header: "Path", accessorKey: "rootPath", size: 200, meta: { fold: 2 } },
            { id: "enabled", header: "State", accessorFn: library => library.enabled ? "Enabled" : "Disabled", size: 92, meta: { fold: 3 } },
            { id: "scan", header: "Last scan", enableSorting: false, accessorFn: library => scanLine(scanOf(library.id), library.rootPath).text, size: 256, meta: { fold: 4 }, cell: ({ row }) => <ScanStatus {...scanStatus(row.original)} /> },
            { id: "actions", header: "Actions", enableHiding: false, enableSorting: false, enableResizing: false, size: 204, cell: ({ row }) => {
              const library = row.original;
              const running = scanning(library.id);
              return <RowActions
                name={library.name}
                busy={busy === `validate:${library.id}`}
                primary={<Button
                  variant="default"
                  size="compact-sm"
                  loading={busy === `scan:${library.id}`}
                  disabled={busy !== null || running}
                  onClick={() => void startScan(library)}
                >
                  {running ? "Scanning" : "Scan library"}
                </Button>}
                more={[
                  { label: "Edit", disabled: busy !== null, onClick: () => openEditor(library) },
                  { label: "Check access", disabled: busy !== null, onClick: () => void validate(library) },
                  { label: "Remove", danger: true, disabled: busy !== null || running, title: running ? "Wait for the scan to finish, then remove the library" : undefined,
                    onClick: () => { setNotice(null); setConfirmRemove(library.id); } },
                ]}
              />;
            } },
          ]}
        /> : null}
      </Stack>

      <ActionNotice message={notice} title="Libraries" severity={noticeSeverity} revision={noticeRevision} />
      {duringSetup && anyScanning && !onConfigured ? (
        <Text size="sm" c="dimmed">You can finish setup while Tantalar scans your files.</Text>
      ) : null}
      {onConfigured && libraries.length > 0 ? (
        <Stack gap="xs">
          {!hasVerifiedLibrary ? (
            <Text size="sm" c="dimmed">
              Check the access of at least one saved library successfully to continue setup.
            </Text>
          ) : anyScanning ? (
            <Text size="sm" c="dimmed">
              Scans continue on the server while you finish setup.
            </Text>
          ) : null}
          <Group justify="flex-end">
            <Button
              loading={busy === "continue"}
              disabled={busy !== null || !hasVerifiedLibrary}
              onClick={() => {
                if (!hasVerifiedLibrary) return;
                setBusy("continue");
                Promise.resolve(onConfigured(libraries)).finally(() => setBusy(null));
              }}
            >
              Continue with {libraries.length === 1 ? "this library" : "these libraries"}
            </Button>
          </Group>
        </Stack>
      ) : null}
    </Stack>
  );
}
