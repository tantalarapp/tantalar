/** Names the one record that a link opened, with the way back to the full list. */
import { useEffect, useRef } from "react";
import { Button, Group, Title } from "@mantine/core";

export function RecordBar({ title, detail, allLabel, onShowAll }: {
  readonly title: string;
  readonly detail?: string;
  readonly allLabel: string;
  readonly onShowAll?: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // The link that had the focus is gone, so the keyboard position moves to the record.
  useEffect(() => {
    heading.current?.scrollIntoView?.({ block: "center" });
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <Group justify="space-between" gap="xs" wrap="nowrap" data-testid="record-bar">
      <Title order={2} size="1rem" ref={heading} tabIndex={-1} style={{ minWidth: 0, outline: "none", overflowWrap: "anywhere" }}>
        {detail ? `${title} · ${detail}` : title}
      </Title>
      <Button variant="subtle" size="compact-sm" flex="none" onClick={onShowAll}>{allLabel}</Button>
    </Group>
  );
}
