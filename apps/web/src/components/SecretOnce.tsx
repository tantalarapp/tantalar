/** A new API key, shown once. The caller holds the value in memory only and drops it on Done. */
import { Alert, Button, Group, Text } from "@mantine/core";

export function SecretOnce({
  secret,
  onCopied,
  onCopyError,
  onDone,
}: {
  readonly secret: string;
  readonly onCopied: () => void;
  readonly onCopyError: (error: Error) => void;
  readonly onDone: () => void;
}) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      onCopied();
    } catch (error) {
      onCopyError(error as Error);
    }
  };
  return (
    <Alert role="alert" title="Copy this key before you leave this tab. You cannot see it again." color="yellow" data-testid="apikey-secret-once">
      <Text size="sm" ff="monospace" style={{ wordBreak: "break-all" }}>{secret}</Text>
      <Group gap="xs" mt="xs">
        <Button size="compact-xs" variant="default" onClick={() => void copy()}>Copy key</Button>
        <Button size="compact-xs" variant="default" onClick={onDone}>Done</Button>
      </Group>
    </Alert>
  );
}
