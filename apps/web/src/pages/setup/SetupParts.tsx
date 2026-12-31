/** Small building blocks shared by the setup steps. */
import { useId, type ReactNode } from "react";
import { Group, Radio, Stack, Text } from "@mantine/core";
import { IconCheckmark, IconExclamationmarkTriangle } from "symbols-react";

export interface ChoiceOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly description: string;
}

/** One-of-many choice. Each option is one full button; the selected one changes colour. */
export function SetupChoice<T extends string>({ label, value, options, onChange, disabled = false }: {
  readonly label: string;
  readonly value: T | "";
  readonly options: ReadonlyArray<ChoiceOption<T>>;
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean;
}) {
  return <Radio.Group label={label} value={value} onChange={next => onChange(next as T)}>
    <div className="tantalar-setup__choices" data-count={options.length}>
      {options.map(option => <Radio.Card key={option.value} value={option.value} disabled={disabled} className="tantalar-setup__choice">
        <Text fw={600} className="tantalar-setup__choice-label">{option.label}</Text>
        <Text size="sm" c="dimmed">{option.description}</Text>
      </Radio.Card>)}
    </div>
  </Radio.Group>;
}

/** The result of a save or a check, shown next to the control that caused it. */
export function SetupResult({ tone, children }: { readonly tone: "success" | "error" | "neutral"; readonly children: ReactNode }) {
  return <p className="tantalar-setup__result" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
    {tone === "success" ? <IconCheckmark aria-hidden="true" /> : tone === "error" ? <IconExclamationmarkTriangle aria-hidden="true" /> : null}
    <span>{children}</span>
  </p>;
}

export type SetupOutcome = { readonly tone: "success" | "error" | "neutral"; readonly text: string } | null;

/** Progress and the lasting result of one action. The status region stays mounted, so screen readers announce each change. */
export function SetupFeedback({ outcome }: { readonly outcome: SetupOutcome | undefined }) {
  const failed = outcome?.tone === "error";
  return <>
    <div role="status" aria-atomic="true" className="tantalar-setup__live">
      {outcome && !failed ? <p className="tantalar-setup__result" data-tone={outcome.tone}>
        {outcome.tone === "success" ? <IconCheckmark aria-hidden="true" /> : null}
        <span>{outcome.text}</span>
      </p> : null}
    </div>
    {outcome && failed ? <SetupResult tone="error">{outcome.text}</SetupResult> : null}
  </>;
}

/** A titled group inside a step. */
export function SetupSection({ title, icon, description, children, aside }: {
  readonly title: string;
  readonly icon: ReactNode;
  readonly description: string;
  readonly children: ReactNode;
  readonly aside?: ReactNode;
}) {
  const titleId = useId();
  return <Stack gap="xs" component="section" aria-labelledby={titleId} className="tantalar-setup__section">
    <header>
      <Group justify="space-between" gap="xs">
        <Text component="h2" id={titleId} fw={600} className="tantalar-setup__section-title">{icon}{title}</Text>
        {aside}
      </Group>
      <Text size="sm" c="dimmed" mt={4}>{description}</Text>
    </header>
    {children}
  </Stack>;
}
