/** Metadata step: built-in TMDB access by default, or the user's own key. Only saving a key contacts TMDB. */
import { useEffect, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Group, PasswordInput, Stack, Text } from "@mantine/core";
import { api } from "../../api";
import { SetupChoice, SetupResult } from "./SetupParts";

type Source = "builtin" | "own";
type Outcome = { readonly tone: "success" | "error"; readonly text: string } | null;

/** `onBlocked` receives the reason that Continue must wait, or null. */
export function SetupMetadata({ onBlocked }: { readonly onBlocked: (reason: string | null) => void }) {
  const status = useQuery({ queryKey: ["admin", "media", "metadata"], queryFn: api.metadataStatus, retry: false });
  const [source, setSource] = useState<Source | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const keySaved = status.data?.directKeyConfigured === true;
  const chosen: Source = source ?? (keySaved ? "own" : "builtin");

  useEffect(() => {
    if (status.isPending) onBlocked("Loading metadata settings…");
    else if (status.isError) onBlocked("Metadata settings did not load. Retry, or skip this step.");
    else if (chosen === "own" && !keySaved) onBlocked("Save your key, or choose built-in metadata.");
    else if (chosen === "builtin" && keySaved) onBlocked("Select Use built-in metadata to stop using your key.");
    else onBlocked(null);
  }, [status.isPending, status.isError, chosen, keySaved, onBlocked]);
  useEffect(() => () => onBlocked(null), [onBlocked]);

  const configure = async (key: string) => {
    setBusy(true); setOutcome(null);
    try {
      await api.configureMetadata(key);
      setApiKey("");
      setOutcome({ tone: "success", text: key ? "Key saved. TMDB accepted it." : "Built-in metadata is in use. Your key was removed." });
      await status.refetch();
    } catch (error) {
      setOutcome({ tone: "error", text: (error as Error).message });
    } finally { setBusy(false); }
  };

  if (status.isPending) return <Text size="sm" aria-busy="true">Loading metadata settings…</Text>;
  if (status.isError) return <Group gap="sm" wrap="nowrap" align="flex-start">
    <SetupResult tone="error">{(status.error as Error).message}</SetupResult>
    <Button size="compact-sm" variant="default" onClick={() => void status.refetch()}>Retry</Button>
  </Group>;

  return <Stack gap="lg">
    <SetupChoice label="Get metadata from" value={chosen} disabled={busy} onChange={next => { setSource(next); setOutcome(null); }} options={[
      { value: "builtin", label: "Built-in (recommended)", description: "No key needed. Searches go to TMDB through the Tantalar metadata service, which sees the search and your IP address." },
      { value: "own", label: "Your own TMDB key", description: "Searches go straight to TMDB with your key." },
    ]} />
    {status.data.mode === "fixture" ? <Text size="sm" c="dimmed">This server uses test metadata, so no request leaves it.</Text> : null}
    {chosen === "own" ? <form onSubmit={(event: FormEvent) => { event.preventDefault(); void configure(apiKey.trim()); }}>
      <Group align="flex-end" gap="sm" wrap="nowrap">
        <PasswordInput label={keySaved ? "Replace your TMDB key" : "TMDB API key"} description="Tantalar stores the key on the server and never shows it again."
          value={apiKey} onChange={event => setApiKey(event.currentTarget.value)} autoComplete="off" style={{ flex: 1 }} />
        <Button type="submit" loading={busy} disabled={!apiKey.trim()}>Save and check</Button>
      </Group>
    </form> : null}
    {chosen === "own" && keySaved && !outcome ? <SetupResult tone="success">Your key is saved.</SetupResult> : null}
    {chosen === "builtin" && keySaved ? <Group gap="sm">
      <Button variant="default" loading={busy} onClick={() => void configure("")}>Use built-in metadata</Button>
      <Text size="sm" c="dimmed">This removes your saved key.</Text>
    </Group> : null}
    {outcome ? <SetupResult tone={outcome.tone}>{outcome.text}</SetupResult> : null}
    <Text size="xs" c="dimmed">
      Metadata from <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">TMDB</a>. Tantalar is not endorsed or certified by TMDB.
    </Text>
  </Stack>;
}
