/**
 * Focused confirmation step for removals and other actions that cannot be
 * undone. The item name, the consequences, Cancel and the
 * action stay together and fully visible, outside any table row.
 * Cancel takes focus first, so Enter never confirms by accident.
 */
import type { ReactNode } from "react";
import { Button, Group, Modal, Stack, Text } from "@mantine/core";

export function ConfirmDialog({
  opened,
  title,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  onConfirm,
  onCancel,
  busy = false,
  confirmDisabled = false,
  error,
  destructive = true,
}: {
  readonly opened: boolean;
  readonly title: string;
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly busy?: boolean;
  readonly confirmDisabled?: boolean;
  readonly error?: ReactNode;
  readonly destructive?: boolean;
}) {
  return (
    <Modal
      opened={opened}
      zIndex={220} // Above the full-screen mobile side pane (210).
      onClose={() => { if (!busy) onCancel(); }}
      title={title}
      centered
      size="sm"
      closeOnClickOutside={!busy}
      closeOnEscape={!busy}
      closeButtonProps={{ "aria-label": "Close confirmation", disabled: busy }}
      classNames={{ title: "tantalar-confirm__title" }}
    >
      <Stack gap="md">
        {typeof children === "string" ? <Text size="sm">{children}</Text> : children}
        {error ? <Text size="sm" role="alert" c="var(--tantalar-color-danger)">{error}</Text> : null}
        <Group justify="flex-end" gap="xs">
          <Button variant="default" data-autofocus disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
          <Button color={destructive ? "red.9" : undefined} className={destructive ? "tantalar-confirm__danger" : undefined} loading={busy} disabled={confirmDisabled} onClick={onConfirm}>{confirmLabel}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}
