/**
 * One limit of an account: how many, and in which period. The usual periods have a name.
 * Another period, for example from an older version, stays possible in seconds.
 */
import { useId, useState } from "react";
import { NativeSelect, NumberInput, Text } from "@mantine/core";

const PERIODS = [{ value: "60", label: "per minute" }, { value: "3600", label: "per hour" }, { value: "86400", label: "per 24 hours" }] as const;
const OTHER = "other";

export function AccountLimit({ name, description, limit, seconds, maxSeconds, onLimit, onSeconds }: {
  /** For example "Search". The labels are "Search limit" and "Search period". */
  readonly name: string;
  readonly description: string;
  readonly limit: number;
  readonly seconds: number;
  readonly maxSeconds?: number;
  readonly onLimit: (limit: number) => void;
  readonly onSeconds: (seconds: number) => void;
}) {
  const describedBy = useId();
  const [other, setOther] = useState(() => !PERIODS.some(({ value }) => Number(value) === seconds));
  return (
    <div role="group" aria-label={`${name} limit and period`} className="tantalar-account-limit">
      <NumberInput label={`${name} limit`} aria-describedby={describedBy} min={0} max={1_000_000} allowDecimal={false} allowNegative={false}
        value={limit} onChange={(value) => onLimit(Number(value) || 0)} />
      <NativeSelect label={`${name} period`} value={other ? OTHER : String(seconds)} data={[...PERIODS, { value: OTHER, label: "Other period" }]}
        onChange={(event) => {
          const { value } = event.currentTarget;
          setOther(value === OTHER);
          if (value !== OTHER) onSeconds(Number(value));
        }} />
      {other ? <NumberInput label={`${name} period in seconds`} min={1} max={maxSeconds} allowDecimal={false} allowNegative={false}
        value={seconds} onChange={(value) => onSeconds(Number(value) || 0)} /> : null}
      <Text id={describedBy} size="xs" c="var(--tantalar-color-text-dimmed)">{description}</Text>
    </div>
  );
}
