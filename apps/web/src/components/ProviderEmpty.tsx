import { Button } from "@mantine/core";

/**
 * Empty state for a provider list in Control: one plain line ("No indexers
 * added") and the action that adds the first one. No help paragraph: the
 * editor that opens explains each field.
 */
export function ProviderEmpty({
  title,
  actionLabel,
  onAdd,
  disabled = false,
  testId,
}: {
  /** For example "No indexers added". */
  readonly title: string;
  /** For example "Add indexer". */
  readonly actionLabel: string;
  readonly onAdd: () => void;
  readonly disabled?: boolean;
  readonly testId?: string;
}) {
  return (
    <div className="tantalar-provider-empty" data-testid={testId}>
      <p className="tantalar-provider-empty__title">{title}</p>
      <Button variant="default" onClick={onAdd} disabled={disabled}>{actionLabel}</Button>
    </div>
  );
}
