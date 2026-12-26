import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, NativeSelect, Paper, Text, Title } from "@mantine/core";
import { api, type DestinationChoice, type LibraryDefaultsState } from "../api";
import { ActionNotice, useActionFeedback } from "./ActionNotice";
import "./library-defaults.css";

export const LIBRARY_DEFAULTS_KEY = ["settings", "library-defaults"] as const;

type Kind = "movie" | "series";
const NOUN: Record<Kind, string> = { movie: "movies", series: "series" };
const LABEL: Record<Kind, string> = { movie: "Movies", series: "Series" };

/** Text under the destination select of the Discover add form. */
export function destinationHint(choice: DestinationChoice, kind: Kind, selectedId: string | undefined): string | undefined {
  const noun = NOUN[kind];
  if (choice.libraries.length === 0) return undefined;
  if (choice.unavailableDefault) {
    const name = choice.unavailableDefault.name;
    const lead = `The default library for new ${noun}${name ? `, ${name},` : ""} cannot take new titles.`;
    return choice.libraries.length === 1 ? `${lead} Tantalar selected the only writable library.` : `${lead} Choose a library for this title.`;
  }
  if (choice.libraries.length === 1) return undefined;
  if (!choice.defaultLibraryId) return `Choose a library for this title. To skip this step, set a default for new ${noun} in Libraries.`;
  return selectedId === choice.defaultLibraryId ? `The default for new ${noun}. You can choose another library for this title.` : undefined;
}

/** Text under one select of the setting. Each select has a description, so the two selects stay level. */
function settingHint(choice: DestinationChoice, kind: Kind): { text: string; problem?: string } {
  const noun = NOUN[kind];
  if (choice.unavailableDefault) {
    if (choice.libraries.length === 0) {
      return { text: `No enabled, writable library accepts ${noun}.`, problem: "Check library access or clear the default." };
    }
    const name = choice.unavailableDefault.name ?? "The saved library";
    return { text: `${name} cannot take new ${noun}. Choose another library.`, problem: "It is disabled, removed, read-only or for another media type." };
  }
  if (choice.libraries.length === 0) return { text: `No enabled, writable library accepts ${noun}.` };
  if (choice.defaultLibraryId) return { text: `New ${noun} start in this library.` };
  if (choice.libraries.length === 1) return { text: `Only one library can take new ${noun}, so Tantalar selects it.` };
  return { text: `Tantalar asks for a library each time you add ${kind === "movie" ? "a movie" : "a series"}.` };
}

function options(choice: DestinationChoice, kind: Kind) {
  if (choice.libraries.length === 0 && !choice.unavailableDefault) return [{ value: "", label: `No writable ${kind === "movie" ? "movie" : "series"} library` }];
  return [
    { value: "", label: "No default" },
    ...(choice.unavailableDefault
      ? [{ value: choice.unavailableDefault.id, label: `${choice.unavailableDefault.name ?? "Removed library"} (unavailable)`, disabled: true }]
      : []),
    ...choice.libraries.map(library => ({ value: library.id, label: library.name })),
  ];
}

function savedMessage(kind: Kind, choice: DestinationChoice) {
  const name = choice.libraries.find(library => library.id === choice.defaultLibraryId)?.name;
  return name ? `Saved. New ${NOUN[kind]} start in ${name}.` : `Saved. New ${NOUN[kind]} have no default library.`;
}

/** Administrator default library for new movies and new series. */
export function LibraryDefaultsSetting() {
  const qc = useQueryClient();
  const state = useQuery({ queryKey: LIBRARY_DEFAULTS_KEY, queryFn: ({ signal }) => api.libraryDefaults(signal), retry: false });
  // One save at a time, so an older reply cannot replace a newer choice. The selects stay
  // focusable (aria-disabled, not disabled) and show the choice that is being saved.
  const [pending, setPending] = useState<{ kind: Kind; value: string } | null>(null);
  const pendingRef = useRef(false);
  // The result of the latest save, beside the fields. Errors also show in the notice below.
  const [status, setStatus] = useState<Partial<Record<Kind, "Saving…" | "Not saved" | { savedId: string | null }>>>({});
  const [note, setNote, severity, revision] = useActionFeedback();

  const save = async (kind: Kind, libraryId: string) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending({ kind, value: libraryId });
    setStatus(current => ({ ...current, [kind]: "Saving…" }));
    setNote(null);
    try {
      const saved = await api.saveLibraryDefaults({ [kind]: libraryId || null });
      await qc.cancelQueries({ queryKey: LIBRARY_DEFAULTS_KEY });
      qc.setQueryData<LibraryDefaultsState>(LIBRARY_DEFAULTS_KEY, { movie: saved.movie, series: saved.series });
      const message = savedMessage(kind, saved[kind]);
      setStatus(current => ({ ...current, [kind]: { savedId: saved[kind].defaultLibraryId } }));
      setNote(message);
    } catch (error) {
      setStatus(current => ({ ...current, [kind]: "Not saved" }));
      setNote(`Not saved: ${(error as Error).message}`, "error");
      void state.refetch();
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };

  return (
    <Paper withBorder p="md" className="tantalar-task-width" data-testid="library-defaults">
      {/* The page title is the h1, so this section is an h2 at the size of the other setting panels. */}
      <Title order={2} size="h5">Default libraries for new titles</Title>
      <Text size="sm" c="dimmed" mt={4} maw="65ch">
        Discover adds new titles to these libraries. You can choose another library when you add a title. Existing titles and version profiles keep their libraries.
      </Text>
      {state.isError ? (
        <Alert role="alert" color="red" mt="sm" title="Default libraries are unavailable">
          <Group gap="sm">
            <Text size="sm">{(state.error as Error).message}</Text>
            <Button variant="light" size="xs" onClick={() => void state.refetch()}>Retry</Button>
          </Group>
        </Alert>
      ) : (
        <div className="tantalar-library-defaults__fields">
          {(["movie", "series"] as const).map(kind => {
            const choice = state.data?.[kind];
            const hint = choice ? settingHint(choice, kind) : null;
            const result = status[kind];
            const feedback = typeof result === "object"
              ? choice && !choice.unavailableDefault && choice.defaultLibraryId === result.savedId && savedMessage(kind, choice)
              : result;
            return (
              <div key={kind} className="tantalar-library-defaults__field">
              <NativeSelect
                label={LABEL[kind]}
                name={`library-default-${kind}`}
                data-testid={`library-default-${kind}`}
                value={pending?.kind === kind ? pending.value : choice?.defaultLibraryId ?? ""}
                data={choice ? options(choice, kind) : [{ value: "", label: "Loading…" }]}
                disabled={!choice || (choice.libraries.length === 0 && !choice.unavailableDefault)}
                aria-disabled={pending !== null || undefined}
                aria-busy={pending?.kind === kind || undefined}
                description={hint?.text}
                error={hint?.problem}
                onChange={event => void save(kind, event.currentTarget.value)}
              />
              <Text size="sm" c={status[kind] === "Not saved" ? "red" : "dimmed"} role="status" aria-live="polite"
                className="tantalar-library-defaults__status" data-testid={`library-default-${kind}-status`}>
                {feedback}
              </Text>
              </div>
            );
          })}
        </div>
      )}
      <ActionNotice message={note} title="Default libraries" severity={severity} revision={revision} />
    </Paper>
  );
}
