import { useEffect, useRef, useState, type ReactNode } from "react";
import { Combobox, Loader, Text, TextInput, useCombobox } from "@mantine/core";
import { IconArrowTurnLeftUp, IconCheckmark, IconFolder } from "symbols-react";
import { api, type LibraryFolderListing } from "../api";
import "./library-folder-picker.css";

type Roots = LibraryFolderListing["roots"];
const UP = "\u0000up";
const USE = "\u0000use";
const DEBOUNCE_MS = 150;

/** Split a typed path into the folder to list and the name filter after the last slash. */
export function folderQuery(value: string, roots: Roots): { dir: string | undefined; filter: string } {
  const trimmed = value.trimStart();
  if (trimmed === "") return { dir: undefined, filter: "" };
  if (roots.some((root) => root.path === trimmed.replace(/(.)\/+$/, "$1"))) {
    return { dir: trimmed.replace(/(.)\/+$/, "$1"), filter: "" };
  }
  const slash = trimmed.lastIndexOf("/");
  if (slash < 0) return { dir: undefined, filter: trimmed };
  return { dir: slash === 0 ? "/" : trimmed.slice(0, slash), filter: trimmed.slice(slash + 1) };
}

export function isInsideRoots(path: string, roots: Roots): boolean {
  const clean = path.trim().replace(/(.)\/+$/, "$1");
  return roots.some((root) => root.available && (clean === root.path || clean.startsWith(`${root.path}/`)));
}

export function rootList(roots: Roots): string {
  const paths = roots.filter((root) => root.available).map((root) => root.path);
  return paths.length > 0 ? paths.join(", ") : roots.map((root) => root.path).join(", ") || "/media";
}

/** Explain why a typed folder cannot be used, with the next step. */
export function folderProblem(code: string | undefined, path: string, roots: Roots): { title: string; detail: string } {
  const mounted = rootList(roots);
  switch (code) {
    case "outside_roots":
      return {
        title: `${path} is outside ${mounted}`,
        detail: `Tantalar can browse only ${mounted}. Host paths, such as Unraid /mnt/user shares, do not exist inside the container. Choose the same folder under ${mounted}, or map its share into the container and restart.`,
      };
    case "not_found":
      return {
        title: `${path} does not exist`,
        detail: `Check the spelling, or go up and choose a listed folder. If ${mounted} is empty, check the container volume mapping.`,
      };
    case "access_denied":
      return {
        title: `Tantalar cannot read ${path}`,
        detail: "Give the user that runs Tantalar read access to this folder. On Unraid that is PUID 99 and PGID 100.",
      };
    case "symlink":
      return { title: `${path} is a link`, detail: "Library folders cannot be links. Choose the folder that the link points to." };
    case "not_directory":
      return { title: `${path} is a file`, detail: "Choose a folder." };
    case "invalid_path":
      return { title: "Enter an absolute path", detail: `For example ${mounted}/library/movies.` };
    default:
      return { title: "Folders could not be listed", detail: "Check that the server is running, then open the list again. You can still type a path." };
  }
}

interface ListingState {
  readonly key: string;
  readonly listing?: LibraryFolderListing;
  readonly error?: { code?: string; path: string };
}

/**
 * Searchable folder dropdown for a library root. Type a path, or open the
 * list to browse folders under the trusted media roots. Enter or a click
 * on a folder opens it; "Use this folder" chooses the folder being shown.
 * Any typed path stays valid input: the server checks it when saving.
 */
export function LibraryFolderPicker({
  label,
  value,
  onChange,
  onRoots,
  error,
  name,
  required,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onRoots?: (roots: Roots) => void;
  error?: ReactNode;
  name?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const combobox = useCombobox({
    onDropdownClose: () => {
      combobox.resetSelectedOption();
      // Reopening lists the folder again, which is also the retry path.
      setState(null);
    },
  });
  const [roots, setRoots] = useState<Roots>([]);
  const [state, setState] = useState<ListingState | null>(null);
  const onRootsRef = useRef(onRoots);
  onRootsRef.current = onRoots;
  const { dir, filter } = folderQuery(value, roots);
  const key = `${dir ?? ""}\u0000${filter}`;
  const opened = combobox.dropdownOpened;
  // Offer only configured roots while typing a prefix like "/me". Never list their parent.
  const prefix = value.trimStart();
  const matchingRoots = prefix.startsWith("/") && !isInsideRoots(prefix, roots)
    ? roots.filter(root => root.available && root.path.startsWith(prefix)) : [];
  const choosingRoot = matchingRoots.length > 0;

  // Learn the roots once so the field can explain host paths before saving.
  useEffect(() => {
    const controller = new AbortController();
    api.libraryFolders({}, { signal: controller.signal }).then(
      (listing) => {
        setRoots(listing.roots);
        onRootsRef.current?.(listing.roots);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!opened || choosingRoot) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api.libraryFolders({ ...(dir ? { path: dir } : {}), ...(filter ? { q: filter } : {}) }, { signal: controller.signal }).then(
        (listing) => {
          setRoots(listing.roots);
          setState({ key, listing });
        },
        (err: { code?: string; name?: string }) => {
          if (controller.signal.aborted) return;
          setState({ key, error: { ...(err.code ? { code: err.code } : {}), path: dir ?? "" } });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [opened, choosingRoot, key, dir, filter]);

  const current = !choosingRoot && state?.key === key ? state : null;
  // Keep matching options visible during the debounce, only within the same directory.
  const previous = state?.listing;
  const filtering = !choosingRoot && !current && previous && state.key.split("\u0000")[0] === (dir ?? "");
  const listing = current?.listing ?? (filtering ? {
    ...previous, folders: previous.folders.filter(folder => folder.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase())),
  } : undefined);
  const loading = opened && !choosingRoot && !current && !listing?.folders.length;
  const showUse = listing?.path != null && filter === "";

  useEffect(() => {
    combobox.updateSelectedOptionIndex();
  }, [current, key, combobox]);

  const open = (path: string) => {
    onChange(path === "/" ? "/" : `${path}/`);
    combobox.resetSelectedOption();
  };

  const submit = (option: string) => {
    if (option === USE && listing?.path) {
      onChange(listing.path);
      combobox.closeDropdown();
      return;
    }
    if (option === UP && listing?.parent) return open(listing.parent);
    open(option);
  };

  let status: ReactNode = null;
  if (loading) {
    status = (
      <div className="tantalar-folder-picker__status" role="status">
        <Loader size={14} aria-hidden="true" />
        <Text size="sm" c="dimmed">Loading folders</Text>
      </div>
    );
  } else if (current?.error) {
    const problem = folderProblem(current.error.code, current.error.path, roots);
    status = (
      <div className="tantalar-folder-picker__status tantalar-folder-picker__status--problem" role="status">
        <Text size="sm" fw={500}>{problem.title}</Text>
        <Text size="sm" c="dimmed">{problem.detail}</Text>
      </div>
    );
  } else if (listing && listing.folders.length === 0) {
    const nothingMounted = listing.path === null && listing.roots.every((root) => !root.available);
    status = (
      <div className="tantalar-folder-picker__status" role="status">
        {nothingMounted ? (
          <>
            <Text size="sm" fw={500}>No media folder is mounted</Text>
            <Text size="sm" c="dimmed">
              Map your media share to {rootList(listing.roots)} and restart the container. You can still type a server path.
            </Text>
          </>
        ) : !filter && listing.path && !listing.parent ? (
          <Text size="sm" c="dimmed">
            No subfolders here. If you expected more folders, check the container volume mapping for {listing.path}.
          </Text>
        ) : (
          <Text size="sm" c="dimmed">
            {filter ? `No folder here matches "${filter}"` : "No subfolders. Use this folder or go up."}
          </Text>
        )}
      </div>
    );
  }

  return (
    <Combobox store={combobox} onOptionSubmit={submit} position="bottom-start" middlewares={{ flip: false, shift: true }}>
      <Combobox.Target>
        <TextInput
          label={label}
          name={name}
          required={required}
          disabled={disabled}
          description={`Search ${rootList(roots)} or enter a server path.`}
          placeholder={`${rootList(roots).split(", ")[0]}/library/movies`}
          value={value}
          error={error}
          autoComplete="off"
          spellCheck={false}
          rightSection={<Combobox.Chevron />}
          rightSectionPointerEvents="none"
          onChange={(event) => {
            onChange(event.currentTarget.value);
            combobox.openDropdown();
            combobox.resetSelectedOption();
          }}
          onClick={() => combobox.openDropdown()}
          onFocus={() => combobox.openDropdown()}
          onBlur={() => combobox.closeDropdown()}
        />
      </Combobox.Target>

      <Combobox.Dropdown className="tantalar-folder-picker__dropdown">
        {listing?.path ? (
          <Combobox.Header className="tantalar-folder-picker__header">
            <span className="tantalar-folder-picker__path" title={listing.path}>{listing.path}</span>
          </Combobox.Header>
        ) : null}
        <Combobox.Options className="tantalar-folder-picker__options" aria-label="Server folders">
          {showUse ? (
            <Combobox.Option value={USE} className="tantalar-folder-picker__option">
              <IconCheckmark className="tantalar-folder-picker__icon" fill="currentColor" aria-hidden="true" />
              <span>Use this folder</span>
            </Combobox.Option>
          ) : null}
          {listing?.parent ? (
            <Combobox.Option value={UP} className="tantalar-folder-picker__option">
              <IconArrowTurnLeftUp className="tantalar-folder-picker__icon" fill="currentColor" aria-hidden="true" />
              <span>Up to {listing.parent}</span>
            </Combobox.Option>
          ) : null}
          {(choosingRoot ? matchingRoots.map(root => ({ name: root.path, path: root.path })) : listing?.folders)?.map((folder) => (
            <Combobox.Option key={folder.path} value={folder.path} className="tantalar-folder-picker__option">
              <IconFolder className="tantalar-folder-picker__icon" fill="currentColor" aria-hidden="true" />
              <span className="tantalar-folder-picker__name">{folder.name}</span>
            </Combobox.Option>
          ))}
        </Combobox.Options>
        {status}
        {listing?.truncated ? (
          <Combobox.Footer className="tantalar-folder-picker__footer">
            <Text size="xs" c="dimmed">Showing the first {listing.folders.length} folders. Type to narrow the list.</Text>
          </Combobox.Footer>
        ) : null}
      </Combobox.Dropdown>
    </Combobox>
  );
}
