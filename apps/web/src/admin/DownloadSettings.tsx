import { useEffect, useId, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, NativeSelect, Skeleton, Text, TextInput, Title } from "@mantine/core";
import { api, type DownloadLimits, type DownloadSettingsEngine, type DownloadSettingsEngineId, type DownloadSpeedLimit } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import "./download-settings.css";

const KEY = ["admin", "download-settings"] as const;
const SPEED_KEY = ["admin", "download-speed-limits"] as const;

/** Decimal units, the same ones the engines use in their free-space messages. */
const UNITS = [
  { value: "MB", exponent: 6 },
  { value: "GB", exponent: 9 },
  { value: "TB", exponent: 12 },
] as const;
type Unit = (typeof UNITS)[number]["value"];
const exponentOf = (unit: Unit) => UNITS.find((candidate) => candidate.value === unit)!.exponent;

interface SizeDraft { readonly text: string; readonly unit: Unit }
interface Draft { readonly maxConcurrent: string; readonly minFree: SizeDraft; readonly maxJob: SizeDraft }

const integerFormat = new Intl.NumberFormat("en-GB");
const megabitFormat = new Intl.NumberFormat("en-GB", { maximumSignificantDigits: 3 });

const saveStatus = (valid: boolean, dirty: boolean) =>
  !valid ? "Fix the highlighted values to save." : dirty ? "Unsaved changes" : "Saved";

/** The browser asks before it closes or reloads a page with unsaved edits. */
function useUnsavedWarning(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}

/** Exact decimal text for a byte count in one unit. No rounding. */
function bytesToText(bytes: number, unit: Unit): string {
  const digits = String(bytes).padStart(exponentOf(unit) + 1, "0");
  const whole = digits.slice(0, digits.length - exponentOf(unit));
  const fraction = digits.slice(digits.length - exponentOf(unit)).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** The largest unit that shows the value as one or more, so 500 GB stays 500 GB. */
function sizeDraft(bytes: number): SizeDraft {
  const unit = [...UNITS].reverse().find((candidate) => bytes >= 10 ** candidate.exponent)?.value ?? "GB";
  return { text: bytesToText(bytes, unit), unit };
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Text to exact bytes with integer arithmetic. A value that is not whole bytes is refused, not rounded. */
export function parseSize(draft: SizeDraft): Parsed<number> {
  let text = draft.text.trim();
  if (text === "") return { ok: false, error: "Enter a size. Use 0 for none." };
  // A comma is a decimal mark only when it cannot be a thousands separator:
  // "0,5" is 0.5, but "1,000" could mean 1000 or 1.0, so it is refused.
  if (text.includes(",")) {
    const comma = /^(\d+),(\d+)$/.exec(text);
    if (!comma || comma[2]!.length === 3) {
      return { ok: false, error: "Use a dot for decimals, for example 2.5, and no thousands separators." };
    }
    text = `${comma[1]}.${comma[2]}`;
  }
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return { ok: false, error: "Enter a number, for example 50 or 2.5." };
  const exponent = exponentOf(draft.unit);
  const fraction = match[2] ?? "";
  if (fraction.length > exponent && /[1-9]/.test(fraction.slice(exponent))) {
    return { ok: false, error: `That is not a whole number of bytes. Use at most ${exponent} decimal places for ${draft.unit}.` };
  }
  const bytes = BigInt(match[1]!) * 10n ** BigInt(exponent) + BigInt(fraction.slice(0, exponent).padEnd(exponent, "0") || "0");
  if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, error: "That size is too large." };
  return { ok: true, value: Number(bytes) };
}

function parseCount(text: string, min: number, max: number): Parsed<number> {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: `Enter a whole number from ${min} to ${integerFormat.format(max)}.` };
  const value = Number(trimmed);
  if (value < min || value > max) return { ok: false, error: `Enter a whole number from ${min} to ${integerFormat.format(max)}.` };
  return { ok: true, value };
}

const draftFor = (settings: DownloadLimits): Draft => ({
  maxConcurrent: String(settings.maxConcurrent),
  minFree: sizeDraft(settings.minFreeBytes),
  maxJob: sizeDraft(settings.maxJobBytes),
});

const sameLimits = (a: DownloadLimits, b: DownloadLimits) =>
  a.maxConcurrent === b.maxConcurrent && a.minFreeBytes === b.minFreeBytes && a.maxJobBytes === b.maxJobBytes;

/** The unit of the live speed graph: a limit of 20 is the 20 line there. */
const MEGABYTE = 1024 * 1024;
const speedText = (bytesPerSecond: number) => String(Number((bytesPerSecond / MEGABYTE).toFixed(2)));

/** Text in MB/s to bytes per second. 0 is no limit. */
export function parseSpeed(text: string): Parsed<number> {
  const match = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (!match) return { ok: false, error: "Enter a speed, for example 20 or 2.5. Use 0 for no limit." };
  const speed = Number(`${match[1]}.${match[2] ?? 0}`);
  if (speed > 0 && speed < 0.1) return { ok: false, error: "The lowest limit is 0.1 MB/s. Use 0 for no limit." };
  return { ok: true, value: Math.round(speed * MEGABYTE) };
}

const providerKey = ({ engine, id }: DownloadSpeedLimit) => `${engine}:${id}`;

/** One speed limit for each provider. Each one saves on its own, so a stopped engine does not block the others. */
function SpeedLimits() {
  const queryClient = useQueryClient();
  const id = useId();
  const query = useQuery({ queryKey: SPEED_KEY, queryFn: api.downloadSpeedLimits, retry: false, refetchOnWindowFocus: false });
  // Only the fields that were edited. The others show the saved value.
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [note, setNote, severity, revision] = useActionFeedback();

  const fields = (query.data?.providers ?? []).map((limit) => {
    const text = drafts[providerKey(limit)] ?? speedText(limit.bytesPerSecond);
    const parsed = parseSpeed(text);
    const saved = parseSpeed(speedText(limit.bytesPerSecond));
    return { limit, text, parsed, changed: !parsed.ok || !saved.ok || parsed.value !== saved.value };
  });
  const valid = fields.every(({ parsed }) => parsed.ok);
  const dirty = fields.some(({ changed }) => changed);
  useUnsavedWarning(dirty);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || !dirty || saving) return;
    setSaving(true);
    const failures: string[] = [];
    await queryClient.cancelQueries({ queryKey: SPEED_KEY });
    for (const { limit, parsed, changed } of fields) {
      if (!changed || !parsed.ok) continue;
      try {
        const saved = await api.saveDownloadSpeedLimit({ ...limit, bytesPerSecond: parsed.value });
        const key = providerKey(limit);
        queryClient.setQueryData<{ providers: DownloadSpeedLimit[] }>(SPEED_KEY, (data) => data && {
          providers: data.providers.map((entry) => providerKey(entry) === key ? saved : entry),
        });
        setDrafts(({ [key]: _saved, ...rest }) => rest);
      } catch (error) {
        failures.push(`${limit.name}: ${(error as Error).message}`);
      }
    }
    if (failures.length > 0) setNote(failures.join(" "), "error");
    else setNote("Speed limits saved. They apply now, also to downloads that run.");
    setSaving(false);
  };

  if (query.isPending) return <Skeleton className="tantalar-download-settings__wide" height={236} radius="md" />;
  if (query.data === undefined) {
    return (
      <div className="tantalar-download-settings__engine tantalar-download-settings__wide">
        <div className="tantalar-download-settings__unavailable" role="alert">
          <Text size="sm">Speed limits could not load. {(query.error as Error).message}</Text>
          <Button type="button" variant="default" loading={query.isFetching} onClick={() => void query.refetch()}>Retry</Button>
        </div>
      </div>
    );
  }
  if (fields.length === 0) return null;
  return (
    <form className="tantalar-download-settings__engine tantalar-download-settings__wide" aria-labelledby={`${id}-title`} onSubmit={(event) => void save(event)} noValidate>
      <header>
        <Title order={2} id={`${id}-title`} className="tantalar-download-settings__title">Speed limits</Title>
        <Text size="sm" c="dimmed">The highest download speed of each provider, in binary MB/s (1 MB = 1,024 KB) to match the live speed chart. Use 0 for no limit.</Text>
      </header>
      <div className="tantalar-download-settings__fields">
        <div className="tantalar-download-settings__speeds">
          {fields.map(({ limit, text, parsed }) => {
            const key = providerKey(limit);
            return (
              <div key={key} className="tantalar-download-settings__field">
                <TextInput
                  id={`${id}-${key}`}
                  name={`speed.${key}`}
                  label={limit.name}
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
                  value={text}
                  error={parsed.ok ? null : parsed.error}
                  disabled={saving}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    // The saved value again is not an edit. The field then follows the server.
                    setDrafts(({ [key]: _previous, ...rest }) => value === speedText(limit.bytesPerSecond) ? rest : { ...rest, [key]: value });
                  }}
                  rightSection={<Text size="sm" c="dimmed">MB/s</Text>}
                  rightSectionWidth={56}
                  classNames={{ input: "tantalar-download-settings__number" }}
                />
                {parsed.ok ? (
                  <Text size="xs" c="dimmed" className="tantalar-download-settings__readout" aria-live="polite">
                    {parsed.value === 0 ? "No limit" : `About ${megabitFormat.format(parsed.value * 8 / 1e6)} Mbit/s`}
                  </Text>
                ) : null}
              </div>
            );
          })}
        </div>
        <ActionNotice message={note} title="Speed limits" severity={severity} revision={revision} />
      </div>
      <footer className="tantalar-download-settings__savebar" data-dirty={dirty || undefined}>
        <Text size="sm" c={valid ? "dimmed" : undefined} aria-live="polite">{saveStatus(valid, dirty)}</Text>
        <div className="tantalar-download-settings__actions">
          <Button type="button" variant="default" disabled={!dirty || saving} onClick={() => { setDrafts({}); setNote(null); }}>Reset</Button>
          <Button type="submit" loading={saving} disabled={!dirty || !valid}>Save limits</Button>
        </div>
      </footer>
    </form>
  );
}

function SizeField({ id, name, label, description, zeroMeaning, draft, error, disabled, onChange }: {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly zeroMeaning: string;
  readonly draft: SizeDraft;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly onChange: (draft: SizeDraft) => void;
}) {
  const parsed = parseSize(draft);
  const readout = parsed.ok
    ? parsed.value === 0 ? zeroMeaning : `${integerFormat.format(parsed.value)} bytes`
    : null;
  return (
    <div className="tantalar-download-settings__field">
      <div className="tantalar-download-settings__size">
        <TextInput
          id={id}
          name={name}
          label={label}
          description={description}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={draft.text}
          error={error}
          disabled={disabled}
          onChange={(event) => onChange({ ...draft, text: event.currentTarget.value })}
          classNames={{ input: "tantalar-download-settings__number" }}
        />
        <NativeSelect
          aria-label={`${label} unit`}
          name={`${name}Unit`}
          data={UNITS.map((unit) => unit.value)}
          value={draft.unit}
          disabled={disabled}
          onChange={(event) => {
            const unit = event.currentTarget.value as Unit;
            // Keep the byte count when the unit changes. Only the way it is written changes.
            onChange(parsed.ok ? { text: bytesToText(parsed.value, unit), unit } : { ...draft, unit });
          }}
          className="tantalar-download-settings__unit"
        />
      </div>
      {readout ? <Text size="xs" c="dimmed" className="tantalar-download-settings__readout" aria-live="polite">{readout}</Text> : null}
    </div>
  );
}

function EngineForm({ engine, settings, maxLimit, onOpenSetup }: {
  readonly engine: DownloadSettingsEngineId;
  readonly settings: DownloadLimits;
  readonly maxLimit: { readonly min: number; readonly max: number };
  readonly onOpenSetup?: () => void;
}) {
  const queryClient = useQueryClient();
  const id = useId();
  const label = engine === "usenet" ? "Usenet" : "Torrents";
  // The values this form loaded. The server refuses the save if the engine has changed since.
  const [baseline, setBaseline] = useState<DownloadLimits>(settings);
  const [draft, setDraft] = useState<Draft>(() => draftFor(settings));
  const [saving, setSaving] = useState(false);
  const [note, setNote, severity, revision] = useActionFeedback();

  const count = parseCount(draft.maxConcurrent, maxLimit.min, maxLimit.max);
  const minFree = parseSize(draft.minFree);
  const maxJob = parseSize(draft.maxJob);
  const valid = count.ok && minFree.ok && maxJob.ok;
  const next = valid ? { maxConcurrent: count.value, minFreeBytes: minFree.value, maxJobBytes: maxJob.value } : null;
  const dirty = next === null || !sameLimits(next, baseline);

  // A refresh replaces the values only while there are no unsaved edits.
  useEffect(() => {
    if (dirty || sameLimits(settings, baseline)) return;
    setBaseline(settings);
    setDraft(draftFor(settings));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  useUnsavedWarning(dirty);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!next || !dirty || saving) return;
    setSaving(true);
    try {
      const saved = await api.saveDownloadSettings(engine, next, baseline);
      setBaseline(saved.settings);
      setDraft(draftFor(saved.settings));
      await queryClient.cancelQueries({ queryKey: KEY });
      queryClient.setQueryData<{ engines: DownloadSettingsEngine[] }>(KEY, (data) => data && {
        engines: data.engines.map((entry) => entry.engine === engine ? { ...entry, status: "ready", settings: saved.settings } : entry),
      });
      setNote(`${label} settings saved. They apply to the next download that starts.`);
    } catch (error) {
      const failure = error as Error & { status?: number; code?: string; current?: DownloadLimits };
      if (failure.current && failure.code === "stale") {
        const current = failure.current;
        // Keep only deliberate edits. A second save must preserve another
        // administrator's changes to fields this form never touched.
        const merged = {
          maxConcurrent: next.maxConcurrent === baseline.maxConcurrent ? current.maxConcurrent : next.maxConcurrent,
          minFreeBytes: next.minFreeBytes === baseline.minFreeBytes ? current.minFreeBytes : next.minFreeBytes,
          maxJobBytes: next.maxJobBytes === baseline.maxJobBytes ? current.maxJobBytes : next.maxJobBytes,
        };
        setBaseline(current);
        setDraft(draftFor(merged));
        queryClient.setQueryData<{ engines: DownloadSettingsEngine[] }>(KEY, (data) => data && {
          engines: data.engines.map((entry) => entry.engine === engine ? { ...entry, status: "ready", settings: current } : entry),
        });
        if (sameLimits(merged, current)) {
          setNote("These settings are already saved.");
        } else {
          const values = draftFor(current);
          const size = (value: SizeDraft) => `${value.text} ${value.unit}`;
          setNote(`Settings changed elsewhere. Current limits are ${current.maxConcurrent} simultaneous downloads, ${size(values.minFree)} minimum free and ${current.maxJobBytes ? size(values.maxJob) : "no size limit"}. Review your edits before saving again.`, "error");
        }
        return;
      } else if (failure.current && failure.code === "mismatch") {
        setBaseline(failure.current);
        setDraft(draftFor(failure.current));
      }
      setNote(failure.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const reset = () => {
    setDraft(draftFor(baseline));
    setNote(null);
  };

  return (
    <form className="tantalar-download-settings__engine" aria-labelledby={`${id}-title`} onSubmit={(event) => void save(event)} noValidate>
      <header className="tantalar-download-settings__head">
        <Title order={2} id={`${id}-title`} className="tantalar-download-settings__title">{label}</Title>
        {onOpenSetup ? <Button type="button" variant="subtle" size="compact-sm" onClick={onOpenSetup}>{label} setup</Button> : null}
      </header>
      <div className="tantalar-download-settings__fields">
        <div className="tantalar-download-settings__field">
          <TextInput
            id={`${id}-concurrent`}
            name={`${engine}.maxConcurrent`}
            label="Simultaneous downloads"
            description={`From ${maxLimit.min} to ${integerFormat.format(maxLimit.max)}. Extra downloads wait in the queue.`}
            inputMode="numeric"
            autoComplete="off"
            value={draft.maxConcurrent}
            error={count.ok ? null : count.error}
            disabled={saving}
            onChange={(event) => setDraft({ ...draft, maxConcurrent: event.currentTarget.value })}
            classNames={{ input: "tantalar-download-settings__number" }}
          />
        </div>
        <SizeField
          id={`${id}-free`}
          name={`${engine}.minFreeBytes`}
          label="Minimum free space"
          description="A download does not start when the download folder has less free space than this. Sizes use decimal units (1 GB = 1,000 MB)."
          zeroMeaning="0 bytes: no reserve"
          draft={draft.minFree}
          error={minFree.ok ? null : minFree.error}
          disabled={saving}
          onChange={(value) => setDraft({ ...draft, minFree: value })}
        />
        <SizeField
          id={`${id}-job`}
          name={`${engine}.maxJobBytes`}
          label="Maximum download size"
          description="Releases larger than this are refused."
          zeroMeaning="0 bytes: no size limit"
          draft={draft.maxJob}
          error={maxJob.ok ? null : maxJob.error}
          disabled={saving}
          onChange={(value) => setDraft({ ...draft, maxJob: value })}
        />
        <ActionNotice message={note} title={`${label} download settings`} severity={severity} revision={revision} />
      </div>
      <footer className="tantalar-download-settings__savebar" data-dirty={dirty || undefined}>
        <Text size="sm" c={valid ? "dimmed" : undefined} aria-live="polite">{saveStatus(valid, dirty)}</Text>
        <div className="tantalar-download-settings__actions">
          <Button type="button" variant="default" disabled={!dirty || saving} onClick={reset}>Reset</Button>
          <Button type="submit" loading={saving} disabled={!dirty || !valid}>Save {label}</Button>
        </div>
      </footer>
    </form>
  );
}

function UnavailableEngine({ engine, onRetry, onOpenSetup, retrying }: {
  readonly engine: Extract<DownloadSettingsEngine, { status: "unavailable" }>;
  readonly onRetry: () => void;
  readonly onOpenSetup?: () => void;
  readonly retrying: boolean;
}) {
  const id = useId();
  return (
    <section className="tantalar-download-settings__engine" aria-labelledby={`${id}-title`} data-unavailable="">
      <header className="tantalar-download-settings__head">
        <Title order={2} id={`${id}-title`} className="tantalar-download-settings__title">{engine.label}</Title>
      </header>
      <div className="tantalar-download-settings__unavailable" role="status">
        <Text size="sm">{engine.error} Nothing was changed. If you use an external download client, set its limits in that app.</Text>
        <div className="tantalar-download-settings__actions">
          {onOpenSetup ? <Button type="button" variant="default" onClick={onOpenSetup}>{engine.label} setup</Button> : null}
          <Button type="button" variant="default" loading={retrying} onClick={onRetry}>Retry</Button>
        </div>
      </div>
    </section>
  );
}

/** Downloads > Settings: speed limits by provider, then the limits of the native Usenet and torrent engines. */
export function DownloadSettings({ onOpenSetup }: { readonly onOpenSetup?: (engine: DownloadSettingsEngineId) => void }) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: KEY, queryFn: api.downloadSettings, retry: false, refetchOnWindowFocus: false });
  // An engine that starts again also brings its speed limits back.
  const retryEngine = () => { void query.refetch(); void queryClient.invalidateQueries({ queryKey: SPEED_KEY }); };

  if (query.isPending) {
    return (
      <div className="tantalar-download-settings" aria-busy="true" aria-label="Loading download settings">
        {[0, 1].map((index) => <Skeleton key={index} height={292} radius="md" />)}
      </div>
    );
  }
  if (query.data === undefined) {
    return (
      <div className="tantalar-download-settings">
        <div className="tantalar-download-settings__engine">
          <div className="tantalar-download-settings__unavailable" role="alert">
            <Text size="sm">Download settings could not load. {(query.error as Error).message}</Text>
            <Button type="button" variant="default" loading={query.isFetching} onClick={() => void query.refetch()}>Retry</Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="tantalar-download-settings" data-testid="download-settings">
      <SpeedLimits />
      {query.data.engines.map((engine) => engine.status === "ready"
        ? <EngineForm key={engine.engine} engine={engine.engine} settings={engine.settings} maxLimit={engine.limits.maxConcurrent}
            {...(onOpenSetup ? { onOpenSetup: () => onOpenSetup(engine.engine) } : {})} />
        : <UnavailableEngine key={engine.engine} engine={engine} retrying={query.isFetching} onRetry={retryEngine}
            {...(onOpenSetup ? { onOpenSetup: () => onOpenSetup(engine.engine) } : {})} />)}
    </div>
  );
}
